/**
 * The per-manager claim set and the release table of the single-owner design (§2.5), driven through
 * real SessionManager rotations and real claims in the test preload's isolated home.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileLockAcquireStatus, FileLockProbeState, probeFileLock, tryAcquireFileLock } from "@gajae-code/natives";
import { logger } from "@gajae-code/utils";
import {
	attemptSessionClaim,
	SessionClaimSet,
	SessionWriteWithoutClaimError,
	sessionClaimSetOf,
} from "../../src/session/internal/session-claim-set";
import { type SessionDestination, SessionManager } from "../../src/session/session-manager";
import {
	claimSessionOwner,
	probeSessionOwner,
	recordSessionTranscript,
	resetSessionOwnershipForTests,
	SESSION_OWNERSHIP_COUNTERS,
	SessionHeldError,
	type SessionOwnerClaim,
	SessionOwnershipTestHooks,
	sessionOwnersDirectory,
	sessionOwnershipCounters,
	sessionOwnershipFailOpenNotice,
	setSessionOwnershipNoticeSink,
} from "../../src/session/session-ownership";
import {
	FileSessionStorage,
	type SessionStorageWriter,
	type SessionStorageWriterOpenOptions,
	SessionStorageWriterRetryableCloseError,
} from "../../src/session/session-storage";

const supported = process.platform === "linux" || process.platform === "darwin";
const roots: string[] = [];
const managers: SessionManager[] = [];

afterEach(async () => {
	try {
		for (const manager of managers.splice(0)) await manager.close().catch(() => undefined);
		for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
	} finally {
		// Throws when a claim leaked, so a missed release fails the test that leaked it.
		resetSessionOwnershipForTests();
	}
});

function user(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

async function workspace(kind: "managed" | "explicit" = "managed") {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-claim-set-")));
	roots.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const destination: SessionDestination =
		kind === "managed"
			? SessionManager.managedDestination(cwd, agentDir)
			: SessionManager.explicitDestination(path.join(root, "sessions"));
	return { root, cwd, destination };
}

async function persisted(
	kind: "managed" | "explicit" = "managed",
	place?: { root: string; cwd: string; destination: SessionDestination },
) {
	const { root, cwd, destination } = place ?? (await workspace(kind));
	const manager = SessionManager.create(cwd, destination);
	managers.push(manager);
	manager.appendMessage(user("first"));
	manager.appendMessage(user("second"));
	await manager.ensureOnDisk();
	await manager.flush();
	return { root, cwd, destination, manager, claims: sessionClaimSetOf(manager) };
}

async function claim(sessionId: string): Promise<SessionOwnerClaim> {
	const result = await claimSessionOwner(sessionId, { surface: "terminal" });
	if (result.status !== "claimed") throw new Error(`expected a claim of ${sessionId}, got ${result.status}`);
	return result.claim;
}

async function held(sessionId: string): Promise<boolean> {
	return (await probeSessionOwner(sessionId)).state === "held";
}

describe.if(supported)("the claim set's release table (design §2.5)", () => {
	it("keeps a factory's claim until close() completes", async () => {
		const { manager, claims } = await persisted();
		const id = manager.getSessionId();
		const handed = await claim(id);
		claims.add(handed);
		expect(claims.has(id)).toBe(true);
		manager.appendMessage(user("third"));
		await manager.flush();
		expect(await held(id)).toBe(true);
		await manager.close();
		expect(handed.released).toBe(true);
		expect(await held(id)).toBe(false);
	});

	it("rotation: the target is claimed first, the predecessor is released only after the rotation commits", async () => {
		const { manager, claims } = await persisted();
		const predecessor = manager.getSessionId();
		claims.add(await claim(predecessor));
		const prepared = await manager.prepareNewSession();
		claims.add(await claim(prepared.sessionId));
		{
			// An enclosing transition (an AgentSession switch) is not committed until it ends.
			using _outer = claims.transition();
			manager.commitPreparedNewSession(prepared);
			expect(manager.getSessionId()).toBe(prepared.sessionId);
			expect(await held(predecessor)).toBe(true);
		}
		expect(await held(predecessor)).toBe(false);
		expect(await held(prepared.sessionId)).toBe(true);
		expect(claims.sessionIds).toEqual([prepared.sessionId]);
	});

	it("a target staged before its rotation survives until the commit, even when a hold ends first", async () => {
		const { manager, claims } = await persisted();
		const predecessor = manager.getSessionId();
		claims.add(await claim(predecessor));
		const finalization = Promise.withResolvers<void>();
		claims.holdUntil(predecessor, finalization.promise);
		const prepared = await manager.prepareNewSession();
		// Staged outside any transition: only the rotation that makes it current may settle it.
		claims.add(await claim(prepared.sessionId));
		finalization.resolve();
		await finalization.promise;
		expect(await held(prepared.sessionId)).toBe(true);
		expect(await held(predecessor)).toBe(true);
		manager.commitPreparedNewSession(prepared);
		expect(await held(prepared.sessionId)).toBe(true);
		expect(await held(predecessor)).toBe(false);
		expect(claims.sessionIds).toEqual([prepared.sessionId]);
	});

	it("hook cancel: a target claimed for the transition is released, the predecessor kept", async () => {
		const { manager, claims } = await persisted();
		const current = manager.getSessionId();
		claims.add(await claim(current));
		{
			using _transition = claims.transition();
			claims.add(await claim("cancelled-target"));
			// session_before_switch returned cancel: no rotation happens.
		}
		expect(await held("cancelled-target")).toBe(false);
		expect(await held(current)).toBe(true);
		expect(claims.sessionIds).toEqual([current]);
	});

	it("rollback of a failed switch: the target is released, the predecessor kept", async () => {
		const other = await persisted();
		const otherFile = other.manager.getSessionFile()!;
		const otherId = other.manager.getSessionId();
		await other.manager.close();
		const { manager, claims } = await persisted("managed", other);
		const current = manager.getSessionId();
		claims.add(await claim(current));
		const snapshot = manager.captureState();
		{
			using _switch = claims.transition();
			claims.add(await claim(otherId));
			await manager.setSessionFile(otherFile);
			expect(manager.getSessionId()).toBe(otherId);
			await manager.restoreRollbackState(snapshot);
		}
		expect(manager.getSessionId()).toBe(current);
		expect(await held(otherId)).toBe(false);
		expect(await held(current)).toBe(true);
	});

	it("two files carrying one copied id: one claim per id, kept across the switch", async () => {
		const { manager, claims, root } = await persisted("explicit");
		const id = manager.getSessionId();
		const copy = path.join(root, "copy.jsonl");
		await fs.copyFile(manager.getSessionFile()!, copy);
		claims.add(await claim(id));
		const duplicate = await claim(id);
		expect(duplicate.shared).toBe(true);
		claims.add(duplicate);
		expect(duplicate.released).toBe(true);
		await manager.setSessionFile(copy);
		expect(manager.getSessionId()).toBe(id);
		expect(await held(id)).toBe(true);
		await manager.close();
		expect(await held(id)).toBe(false);
	});

	it("deferred owner shutdown: the predecessor waits for finalization, at most the cap", async () => {
		const { manager, claims } = await persisted();
		const predecessor = manager.getSessionId();
		claims.add(await claim(predecessor));
		const finalization = Promise.withResolvers<void>();
		claims.holdUntil(predecessor, finalization.promise);
		const successor = await manager.prepareNewSession();
		{
			using _rotation = claims.transition();
			claims.add(await claim(successor.sessionId));
			manager.commitPreparedNewSession(successor);
		}
		expect(await held(predecessor)).toBe(true);
		finalization.resolve();
		await finalization.promise;
		expect(await held(predecessor)).toBe(false);
		expect(sessionOwnershipCounters().release_after_deferred_timeout).toBe(0);

		// A finalization that never settles holds only until the cap, and is counted.
		claims.holdUntil(successor.sessionId, new Promise<void>(() => {}), 20);
		const third = await manager.prepareNewSession();
		{
			using _rotation = claims.transition();
			claims.add(await claim(third.sessionId));
			manager.commitPreparedNewSession(third);
		}
		expect(await held(successor.sessionId)).toBe(true);
		await Bun.sleep(80);
		expect(await held(successor.sessionId)).toBe(false);
		expect(sessionOwnershipCounters().release_after_deferred_timeout).toBe(1);
	});

	it("close() during a deferred hold releases the held claim when the hold ends", async () => {
		const { manager, claims } = await persisted();
		const id = manager.getSessionId();
		claims.add(await claim(id));
		const finalization = Promise.withResolvers<void>();
		claims.holdUntil(id, finalization.promise);
		await manager.close();
		expect(await held(id)).toBe(true);
		finalization.resolve();
		await finalization.promise;
		expect(await held(id)).toBe(false);
	});
});

type CloseFault = "none" | "retryable_once" | "unknown";

/** Real file storage whose persist-writer close fails in a chosen, certified way. */
class CloseFaultStorage extends FileSessionStorage {
	fault: CloseFault = "none";

	override openWriter(file: string, options?: SessionStorageWriterOpenOptions): SessionStorageWriter {
		return super.openWriter(file, {
			...options,
			closeAdapter: {
				close: fd => {
					if (this.fault === "retryable_once") {
						this.fault = "none";
						throw new SessionStorageWriterRetryableCloseError();
					}
					fsSync.closeSync(fd);
					if (this.fault === "unknown") throw new Error("close outcome unknown");
				},
			},
		});
	}
}

async function explicitWithFault(fault: CloseFault) {
	const { root, cwd } = await workspace("explicit");
	const storage = new CloseFaultStorage();
	const manager = SessionManager.create(cwd, SessionManager.explicitDestination(path.join(root, "sessions")), storage);
	managers.push(manager);
	manager.appendMessage(user("first"));
	await manager.ensureOnDisk();
	// An append opens the persist writer whose close the fault targets.
	manager.appendMessage(user("second"));
	await manager.flush();
	const id = manager.getSessionId();
	sessionClaimSetOf(manager).add(await claim(id));
	storage.fault = fault;
	return { manager, id };
}

describe.if(supported)("the claim set on every close path", () => {
	it("a manager dropped after a retryable close failure keeps its claim until its retry owner closes it", async () => {
		const { manager, id } = await explicitWithFault("retryable_once");
		await expect(manager.close()).rejects.toThrow();
		expect(await held(id)).toBe(true);
		manager.retryCloseInBackground();
		const deadline = Date.now() + 10_000;
		while ((await held(id)) && Date.now() < deadline) await Bun.sleep(20);
		expect(await held(id)).toBe(false);
	});

	for (const method of ["closeStrict", "flushAndCloseStrict"] as const) {
		it(`${method}: closed and close_unknown release the claims`, async () => {
			const closed = await explicitWithFault("none");
			expect((await closed.manager[method]()).kind).toBe("closed");
			expect(await held(closed.id)).toBe(false);
			const unknown = await explicitWithFault("unknown");
			expect((await unknown.manager[method]()).kind).toBe("close_unknown");
			expect(await held(unknown.id)).toBe(false);
		});

		it(`${method}: close_failed_retryable keeps the claims until the retry closes`, async () => {
			const { manager, id } = await explicitWithFault("retryable_once");
			expect((await manager[method]()).kind).toBe("close_failed_retryable");
			expect(await held(id)).toBe(true);
			expect((await manager[method]()).kind).toBe("closed");
			expect(await held(id)).toBe(false);
		});
	}

	it("close(): a failed close keeps the claims, and the retry that completes releases them", async () => {
		const { manager, id } = await explicitWithFault("retryable_once");
		await expect(manager.close()).rejects.toThrow();
		expect(await held(id)).toBe(true);
		await manager.close();
		expect(await held(id)).toBe(false);
	});
});

describe.if(supported)("claim-set guards and the rotating methods' settle", () => {
	it("a hold for an id the set does not hold protects nothing added later", async () => {
		const { manager, claims } = await persisted();
		claims.add(await claim(manager.getSessionId()));
		claims.holdUntil("not-yet-held", new Promise<void>(() => {}));
		{
			using _transition = claims.transition();
			claims.add(await claim("not-yet-held"));
		}
		expect(await held("not-yet-held")).toBe(false);
	});

	it("a hold that ends inside a transition keeps its id for that transition to decide", async () => {
		const set = new SessionClaimSet();
		set.bind("held-a");
		set.add(await claim("held-a"));
		const finalization = Promise.withResolvers<void>();
		set.holdUntil("held-a", finalization.promise);
		{
			using _transition = set.transition();
			set.add(await claim("target-b"));
			set.bind("target-b");
			finalization.resolve();
			await finalization.promise;
			// The transition is still open, so its outcome is not known yet.
			expect(await held("held-a")).toBe(true);
			// It rotates back to the held id, which must still be claimed when it settles.
			set.bind("held-a");
		}
		expect(await held("held-a")).toBe(true);
		expect(await held("target-b")).toBe(false);
		set.releaseAll();
		expect(await held("held-a")).toBe(false);
	});

	it("refuses a released claim, and releases a claim handed to a closed manager", async () => {
		const { manager, claims } = await persisted();
		const released = await claim("released-first");
		released.release();
		expect(() => claims.add(released)).toThrow("session_claim_released");
		await manager.close();
		const late = await claim("after-close");
		claims.add(late);
		expect(late.released).toBe(true);
		expect(await held("after-close")).toBe(false);
		expect(claims.sessionIds).toEqual([]);
	});

	it("a re-attempt that lands after the manager left its session releases it and records no claim", async () => {
		SessionOwnershipTestHooks.mode = "enforce";
		const gate = Promise.withResolvers<void>();
		SessionOwnershipTestHooks.lockBackend = {
			tryAcquire: async (sidecar, timeoutMs) => {
				await gate.promise;
				return tryAcquireFileLock(sidecar, timeoutMs);
			},
			probe: probeFileLock,
		};
		const set = new SessionClaimSet();
		try {
			set.bind("left-a");
			// Enforce re-attempts a held session at every turn, with no backoff.
			set.noteOutcome("left-a", { status: "held" });
			const reclaim = set.reclaimCurrent();
			set.bind("current-b");
			gate.resolve();
			expect(await reclaim).toEqual({ status: "none" });
			expect(await held("left-a")).toBe(false);
			set.bind("left-a");
			expect(await set.settled()).toBeUndefined();
		} finally {
			gate.resolve();
			set.releaseAll();
			delete SessionOwnershipTestHooks.mode;
			delete SessionOwnershipTestHooks.lockBackend;
		}
	});

	it("setSessionFile settles on its own: the predecessor is released once the switch returns", async () => {
		const other = await persisted();
		const otherFile = other.manager.getSessionFile()!;
		await other.manager.close();
		const { manager, claims } = await persisted("managed", other);
		const predecessor = manager.getSessionId();
		claims.add(await claim(predecessor));
		await manager.setSessionFile(otherFile);
		expect(await held(predecessor)).toBe(false);
	});

	it("fork settles on its own: the predecessor is released once the fork returns", async () => {
		const { manager, claims } = await persisted();
		const predecessor = manager.getSessionId();
		claims.add(await claim(predecessor));
		await manager.fork();
		expect(manager.getSessionId()).not.toBe(predecessor);
		expect(await held(predecessor)).toBe(false);
	});
});

describe("missed-release signals", () => {
	it("counts an id change outside any transition, only when ownership is on", () => {
		const count = () => sessionOwnershipCounters().bind_outside_transition;
		SessionOwnershipTestHooks.mode = "off";
		const off = new SessionClaimSet();
		off.bind("a");
		off.bind("b");
		expect(count()).toBe(0);
		SessionOwnershipTestHooks.mode = "observe";
		try {
			const set = new SessionClaimSet();
			set.bind("a");
			set.bind("a");
			{
				using _transition = set.transition();
				set.bind("b");
			}
			expect(count()).toBe(0);
			set.bind("c");
			expect(count()).toBe(1);
		} finally {
			delete SessionOwnershipTestHooks.mode;
		}
	});

	it.if(supported)("counts a target staged outside any transition, only when ownership is on", async () => {
		const count = () => sessionOwnershipCounters().target_staged_outside_transition;
		SessionOwnershipTestHooks.mode = "off";
		const off = new SessionClaimSet();
		off.bind("staged-current");
		off.add(await claim("staged-off"));
		expect(count()).toBe(0);
		off.releaseAll();
		SessionOwnershipTestHooks.mode = "observe";
		const set = new SessionClaimSet();
		try {
			set.add(await claim("unbound"));
			set.bind("staged-current");
			set.add(await claim("staged-current"));
			{
				using _transition = set.transition();
				set.add(await claim("staged-inside"));
			}
			expect(count()).toBe(0);
			set.add(await claim("staged-outside"));
			expect(count()).toBe(1);
		} finally {
			delete SessionOwnershipTestHooks.mode;
			set.releaseAll();
		}
	});

	it.if(supported)("counts only the unreleased claims left on a claim set that was garbage-collected", async () => {
		let kept: SessionOwnerClaim | undefined;
		await (async () => {
			const set = new SessionClaimSet();
			set.bind("abandoned");
			kept = await claim("abandoned");
			set.add(kept);
			// Released directly, so the set still lists it: it is not a missed release.
			const done = await claim("abandoned-but-released");
			set.add(done);
			done.release();
		})();
		for (let attempt = 0; attempt < 100 && sessionOwnershipCounters().claims_abandoned === 0; attempt++) {
			Bun.gc(true);
			await Bun.sleep(10);
		}
		expect(sessionOwnershipCounters().claims_abandoned).toBe(1);
		// The lock stays until the process exits; release it here for the next test.
		kept?.release();
	});
});

describe("the detector uses the mode its factory read", () => {
	it("checks a named id before the first bind and the bound id after it, under one mode", () => {
		// No claim was attempted for these ids, so nothing explains the writes.
		const count = () => sessionOwnershipCounters().write_without_claim;
		// Ownership off: nothing is counted, bound or not, whatever the mode is later.
		SessionOwnershipTestHooks.mode = "off";
		const off = new SessionClaimSet();
		SessionOwnershipTestHooks.mode = "observe";
		try {
			off.checkWrite("pre-bind", "fork-id");
			expect(count()).toBe(0);
			const set = new SessionClaimSet();
			set.checkWrite("no id");
			expect(count()).toBe(0);
			set.checkWrite("pre-bind", "fork-id");
			expect(count()).toBe(1);
			SessionOwnershipTestHooks.strictWriteDetection = true;
			expect(() => set.checkWrite("pre-bind", "fork-id")).toThrow(SessionWriteWithoutClaimError);
			delete SessionOwnershipTestHooks.strictWriteDetection;
			// A settings change after the factory does not change the manager's mode.
			set.bind("fork-id");
			SessionOwnershipTestHooks.mode = "off";
			set.checkWrite("bound");
			expect(count()).toBe(3);
		} finally {
			delete SessionOwnershipTestHooks.mode;
			delete SessionOwnershipTestHooks.strictWriteDetection;
		}
	});
});

describe("enforce's write gate inside a transition", () => {
	const enforce = { surface: "terminal", mode: "enforce" } as const;

	it("refuses the id that was current when the outermost transition opened; the rotation's target passes", () => {
		SessionOwnershipTestHooks.mode = "enforce";
		const set = new SessionClaimSet(enforce);
		try {
			set.bind("entry");
			set.noteOutcome("entry", { status: "held" });
			{
				using _outer = set.transition();
				using _inner = set.transition();
				expect(() => set.refuseWriteIfRefused()).toThrow(SessionHeldError);
				expect(() => set.checkWrite("compaction")).toThrow(SessionHeldError);
				// The target's claim lands held inside the transition: the transition's own, as before.
				set.noteOutcome("target", { status: "held" });
				expect(set.refuseWriteIfRefused("target")).toBeUndefined();
				set.bind("target");
				expect(set.refuseWriteIfRefused()).toBeUndefined();
				expect(() => set.refuseWriteIfRefused("entry")).toThrow(SessionHeldError);
			}
			// Once the transition ends the target's outcome is refused like any other.
			expect(() => set.refuseWriteIfRefused()).toThrow(SessionHeldError);
		} finally {
			// Synchronously, so the refusals' queued re-attempts find the set closed and claim nothing.
			set.releaseAll();
			delete SessionOwnershipTestHooks.mode;
		}
	});

	it("refuses the entry id when its outcome turns held after the transition opened", () => {
		SessionOwnershipTestHooks.mode = "enforce";
		const set = new SessionClaimSet(enforce);
		try {
			set.bind("entry");
			set.noteOutcome("entry", { status: "none", skipped: "timed_out" });
			using _transition = set.transition();
			expect(set.refuseWriteIfRefused()).toBeUndefined();
			// A re-attempt already in flight when the transition opened lands held.
			set.noteOutcome("entry", { status: "held" });
			expect(() => set.refuseWriteIfRefused()).toThrow(SessionHeldError);
		} finally {
			set.releaseAll();
			delete SessionOwnershipTestHooks.mode;
		}
	});

	it("observe refuses nothing, inside a transition or outside it", () => {
		SessionOwnershipTestHooks.mode = "observe";
		const set = new SessionClaimSet({ surface: "terminal", mode: "observe" });
		try {
			set.bind("entry");
			set.noteOutcome("entry", { status: "held" });
			expect(set.refuseWriteIfRefused()).toBeUndefined();
			using _transition = set.transition();
			expect(set.refuseWriteIfRefused()).toBeUndefined();
		} finally {
			set.releaseAll();
			delete SessionOwnershipTestHooks.mode;
		}
	});
});

describe.if(supported)("the detector after a claim that did not lock", () => {
	it("is quiet for a fail-open or failed claim, and still counts a session held elsewhere", async () => {
		const count = () => sessionOwnershipCounters().write_while_held + sessionOwnershipCounters().write_without_claim;
		// A failed claim first: an `unavailable` answer latches, and later claims would not ask again.
		const answers = [FileLockAcquireStatus.Failed, FileLockAcquireStatus.Unavailable];
		SessionOwnershipTestHooks.mode = "observe";
		SessionOwnershipTestHooks.lockBackend = {
			tryAcquire: async () => ({ status: answers.shift() ?? FileLockAcquireStatus.Held, code: "ENOLCK" }),
			probe: async () => ({ state: FileLockProbeState.Free }),
		};
		try {
			const outcomes: string[] = [];
			for (const id of ["failed", "fail-open"]) {
				const set = new SessionClaimSet();
				outcomes.push(await set.claim(id));
				set.bind(id);
				set.checkWrite("managed append");
				set.checkWrite("rewrite", id);
			}
			expect(outcomes).toEqual(["failed", "none"]);
			expect(count()).toBe(0);
			// A session another process holds is the case the detector exists for: still counted.
			resetSessionOwnershipForTests();
			answers.splice(0, answers.length, FileLockAcquireStatus.Held);
			const held = new SessionClaimSet();
			expect(await held.claim("held")).toBe("held");
			held.bind("held");
			held.checkWrite("managed append");
			expect(sessionOwnershipCounters()).toMatchObject({ write_while_held: 1, write_without_claim: 0 });
		} finally {
			delete SessionOwnershipTestHooks.mode;
			delete SessionOwnershipTestHooks.lockBackend;
		}
	});
});

describe.if(supported)("the sidecar's transcript record", () => {
	it("names the transcript a claimed write goes to, so a prune can tell when it is gone", async () => {
		const { manager } = await persisted();
		const sidecar = path.join(sessionOwnersDirectory(), `${manager.getSessionId()}.session-owner`);
		expect(await sessionClaimSetOf(manager).settled()).toBe("claimed");
		manager.appendMessage(user("third"));
		await manager.flush();
		expect(await fs.readFile(sidecar, "utf8")).toBe(manager.getSessionFile()!);
	});

	// The first write creates the transcript after its own pre-write check, which can only record a
	// file that already names the session: the record must land once that write is on disk.
	it.each(["managed", "explicit"] as const)("is written after a %s session's one and only write", async kind => {
		const { cwd, destination } = await workspace(kind);
		const manager = SessionManager.create(cwd, destination);
		managers.push(manager);
		expect(await sessionClaimSetOf(manager).settled()).toBe("claimed");
		const sidecar = path.join(sessionOwnersDirectory(), `${manager.getSessionId()}.session-owner`);
		manager.appendMessage(user("only"));
		await manager.ensureOnDisk();
		expect(await fs.readFile(sidecar, "utf8")).toBe(manager.getSessionFile()!);
	});

	it("follows a move at once, with no write after it", async () => {
		const { manager, cwd } = await persisted();
		const sidecar = path.join(sessionOwnersDirectory(), `${manager.getSessionId()}.session-owner`);
		expect(await sessionClaimSetOf(manager).settled()).toBe("claimed");
		manager.appendMessage(user("recorded"));
		await manager.flush();
		const before = manager.getSessionFile()!;
		expect(await fs.readFile(sidecar, "utf8")).toBe(before);
		await fs.mkdir(path.join(cwd, "moved"));
		await manager.moveTo(path.join(cwd, "moved"));
		expect(manager.getSessionFile()).not.toBe(before);
		expect(await fs.readFile(sidecar, "utf8")).toBe(manager.getSessionFile()!);
	});

	it("records only a file whose header names the session, and tries a failing path once", async () => {
		const { manager, root } = await persisted();
		const id = manager.getSessionId();
		const sidecar = path.join(sessionOwnersDirectory(), `${id}.session-owner`);
		const claim = await claimSessionOwner(id, { surface: "terminal" });
		if (claim.status !== "claimed") throw new Error("expected a shared claim");
		const header = (sessionId: string) => `${JSON.stringify({ type: "session", id: sessionId })}\n`;
		const other = path.join(root, "other.jsonl");
		await fs.writeFile(other, header("another-session"));
		const before = await fs.readFile(sidecar, "utf8");
		recordSessionTranscript(claim.claim, other);
		expect(await fs.readFile(sidecar, "utf8")).toBe(before);

		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const elsewhere = path.join(root, "elsewhere.jsonl");
		await fs.writeFile(elsewhere, header(id));
		await fs.chmod(sidecar, 0o400);
		try {
			recordSessionTranscript(claim.claim, elsewhere);
			recordSessionTranscript(claim.claim, elsewhere);
		} finally {
			await fs.chmod(sidecar, 0o600);
			claim.claim.release();
		}
		expect(warn.mock.calls.filter(([message]) => String(message).includes("record its transcript"))).toHaveLength(1);
		warn.mockRestore();
	});
});

describe("the identity helper", () => {
	it("every session-id change reaches the claim set", async () => {
		const checks: string[] = [];
		const check = (manager: SessionManager, step: string) => {
			expect([step, sessionClaimSetOf(manager).currentSessionId]).toEqual([step, manager.getSessionId()]);
			checks.push(step);
		};
		for (const kind of ["managed", "explicit"] as const) {
			const { manager, destination, cwd } = await persisted(kind);
			check(manager, `${kind}: create`);
			const first = manager.getSessionFile()!;
			const leaf = manager.getLeafId()!;
			const firstState = manager.captureState();
			await manager.newSession();
			check(manager, `${kind}: newSession`);
			manager.appendMessage(user("on the new session"));
			await manager.flush();
			await manager.setSessionFile(first);
			check(manager, `${kind}: setSessionFile`);
			manager.restoreState(firstState);
			check(manager, `${kind}: restoreState`);
			const restored = manager.captureState();
			await manager.newSession();
			await manager.restoreRollbackState(restored);
			check(manager, `${kind}: restoreRollbackState`);
			await manager.fork();
			check(manager, `${kind}: fork`);
			await manager.setSessionFile(first);
			manager.createBranchedSession(leaf);
			check(manager, `${kind}: createBranchedSession`);
			const reopened = await SessionManager.open(first, destination);
			managers.push(reopened);
			check(reopened, `${kind}: open`);
			const forked = await SessionManager.forkFrom(first, cwd, destination);
			managers.push(forked);
			check(forked, `${kind}: forkFrom`);
		}
		// A missing explicit path is created as a new session.
		const { root, destination } = await workspace("explicit");
		const created = await SessionManager.open(path.join(root, "sessions", "missing.jsonl"), destination);
		managers.push(created);
		check(created, "explicit: open of a missing path");
		const memory = SessionManager.inMemory(root);
		managers.push(memory);
		memory.appendMessage(user("in memory"));
		memory.createBranchedSession(memory.getLeafId()!);
		check(memory, "in memory: createBranchedSession");
		expect(checks).toHaveLength(20);
	});
});

describe("with ownership off", () => {
	it("a full session lifecycle makes no claim, no lock call and no owners directory", async () => {
		const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-claim-set-off-")));
		roots.push(home);
		const preloadHome = SessionOwnershipTestHooks.homeOverride;
		const lockCalls: string[] = [];
		const exitListeners = process.listenerCount("exit");
		SessionOwnershipTestHooks.homeOverride = home;
		SessionOwnershipTestHooks.mode = "off";
		SessionOwnershipTestHooks.lockBackend = {
			tryAcquire: async sidecar => {
				lockCalls.push(`acquire ${sidecar}`);
				throw new Error("no lock call in off");
			},
			probe: async sidecar => {
				lockCalls.push(`probe ${sidecar}`);
				throw new Error("no lock call in off");
			},
		};
		try {
			for (const kind of ["managed", "explicit"] as const) {
				const { manager, destination, cwd } = await persisted(kind);
				const first = manager.getSessionFile()!;
				const leaf = manager.getLeafId()!;
				await manager.newSession();
				manager.appendMessage(user("new"));
				await manager.flush();
				await manager.setSessionFile(first);
				await manager.fork();
				await manager.setSessionFile(first);
				manager.createBranchedSession(leaf);
				const reopened = await SessionManager.open(first, destination);
				const forked = await SessionManager.forkFrom(first, cwd, destination);
				for (const each of [manager, reopened, forked]) {
					expect(sessionClaimSetOf(each).sessionIds).toEqual([]);
					await each.close();
				}
			}
			expect(lockCalls).toEqual([]);
			expect(await Bun.file(sessionOwnersDirectory()).exists()).toBe(false);
			expect(await fs.readdir(home)).toEqual([]);
			expect(Object.values(sessionOwnershipCounters())).toEqual(SESSION_OWNERSHIP_COUNTERS.map(() => 0));
			// Nothing counted, so no exit write was armed.
			expect(process.listenerCount("exit")).toBe(exitListeners);
		} finally {
			SessionOwnershipTestHooks.homeOverride = preloadHome;
			delete SessionOwnershipTestHooks.mode;
			delete SessionOwnershipTestHooks.lockBackend;
		}
	});
});

describe("the fail-open notice", () => {
	const failing = (code: string, status = FileLockAcquireStatus.Unavailable) => ({
		tryAcquire: async () => ({ status, code }),
		probe: async () => ({ state: FileLockProbeState.Free }),
	});
	const enforce = { surface: "terminal", mode: "enforce" } as const;
	let preloadHome: string | undefined;
	let written: string[];

	beforeEach(async () => {
		const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-fail-open-notice-")));
		roots.push(home);
		preloadHome = SessionOwnershipTestHooks.homeOverride;
		SessionOwnershipTestHooks.homeOverride = home;
		written = [];
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			written.push(String(chunk));
			return true;
		});
	});

	afterEach(() => {
		SessionOwnershipTestHooks.homeOverride = preloadHome;
		delete SessionOwnershipTestHooks.lockBackend;
		delete SessionOwnershipTestHooks.mode;
		vi.restoreAllMocks();
	});

	it("is shown once per process under enforce, through the TUI's sink once it registers", async () => {
		SessionOwnershipTestHooks.lockBackend = failing("ENOLCK");
		const shown: string[] = [];
		expect(await attemptSessionClaim(enforce, "first")).toEqual({ status: "none", skipped: "unavailable" });
		await attemptSessionClaim(enforce, "second");
		// A terminal claim holds the notice for the TUI instead of writing over its screen.
		expect(written).toEqual([]);
		setSessionOwnershipNoticeSink(message => shown.push(message));
		await attemptSessionClaim(enforce, "third");
		expect(shown).toEqual([sessionOwnershipFailOpenNotice("unavailable", "ENOLCK")]);
		expect(shown[0]).toContain("Sessions open as before.");
	});

	it("goes to stderr on other surfaces, and is quiet in observe and off", async () => {
		SessionOwnershipTestHooks.lockBackend = failing("ENOLCK");
		await attemptSessionClaim({ surface: "print", mode: "observe" }, "observed");
		await attemptSessionClaim({ surface: "print", mode: "off" }, "off");
		expect(written).toEqual([]);
		await attemptSessionClaim({ surface: "print", mode: "enforce" }, "enforced");
		expect(written).toEqual([`warning: ${sessionOwnershipFailOpenNotice("unavailable", "ENOLCK")}\n`]);
	});

	it("is shown once per install on an unsupported platform", async () => {
		SessionOwnershipTestHooks.lockBackend = failing("unsupported_platform");
		const notice = `warning: ${sessionOwnershipFailOpenNotice("unavailable", "unsupported_platform")}\n`;
		await attemptSessionClaim({ surface: "print", mode: "enforce" }, "first-process");
		expect(written).toEqual([notice]);
		// A later process of the same install: its registry starts over, the marker stays.
		resetSessionOwnershipForTests();
		SessionOwnershipTestHooks.lockBackend = failing("unsupported_platform");
		await attemptSessionClaim({ surface: "print", mode: "enforce" }, "second-process");
		expect(written).toEqual([notice]);
	});

	it("leaves a turn start's timed-out re-attempt to the turn's own notice", async () => {
		SessionOwnershipTestHooks.lockBackend = failing("timed_out", FileLockAcquireStatus.TimedOut);
		const shown: string[] = [];
		setSessionOwnershipNoticeSink(message => shown.push(message));
		const again = await attemptSessionClaim(enforce, "stalled", { status: "none", skipped: "timed_out" });
		expect(again).toEqual({ status: "none", skipped: "timed_out" });
		expect(shown).toEqual([]);
		await attemptSessionClaim(enforce, "stalled-open");
		expect(shown).toEqual([sessionOwnershipFailOpenNotice("timed_out", "timed_out")]);
	});
});
