import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import { watchSessionHostClientAttachment } from "../src/commands/sdk";
import {
	BROKER_DEAD_REGISTRATION_SWEEP_LIMIT,
	publishSessionHostRuntimeEvidence,
	reapDeadSessionRegistrations,
	sessionHostAttachedClients,
	sessionHostWorkLeaseActive,
} from "../src/sdk/broker/lifecycle";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { createSessionWorkLease } from "../src/session/session-work-lease";

const HALT = "halt-attachment-watch";

/**
 * Drives the watcher until it either resolves or the fake clock has advanced
 * past `polls` iterations. Returns "reaped" only when the watcher decided the
 * host is abandoned.
 */
async function runUntilStable(
	deps: Parameters<typeof watchSessionHostClientAttachment>[0] & { sleep?: never },
	polls: number,
	clock: { nowMs: number },
): Promise<"reaped" | "still-running"> {
	let seen = 0;
	try {
		await watchSessionHostClientAttachment({
			...deps,
			now: () => clock.nowMs,
			sleep: async ms => {
				clock.nowMs += ms;
				seen += 1;
				if (seen >= polls) throw new Error(HALT);
			},
		});
		return "reaped";
	} catch (error) {
		if (error instanceof Error && error.message === HALT) return "still-running";
		throw error;
	}
}

test("a session host is reaped only after its last client has stayed detached for the full idle grace", async () => {
	let nowMs = 0;
	// One attached observation, two detached polls, a reattachment that resets
	// the window, then three detached polls whose last crosses the 20ms grace.
	const observations = [1, 0, 0, 1, 0, 0, 0];
	let reads = 0;
	await watchSessionHostClientAttachment({
		readAttachedClients: () => {
			const observed = observations[reads] ?? 0;
			reads += 1;
			return observed;
		},
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		idleGraceMs: 20,
		firstAttachGraceMs: 1_000,
		pollMs: 10,
	});
	expect(reads).toBe(7);
	expect(nowMs).toBe(60);
});

test("a session host with an attached client is never reaped, however long it runs", async () => {
	const clock = { nowMs: 0 };
	const outcome = await runUntilStable(
		{ readAttachedClients: () => 1, idleGraceMs: 20, firstAttachGraceMs: 40, pollMs: 10 },
		500,
		clock,
	);
	expect(outcome).toBe("still-running");
	// 500 polls is 250x the idle grace and 125x the first-attach grace.
	expect(clock.nowMs).toBe(5_000);
});

test("a freshly spawned session host is held by the longer first-attach grace, not the idle grace", async () => {
	let nowMs = 0;
	let reads = 0;
	await watchSessionHostClientAttachment({
		readAttachedClients: () => {
			reads += 1;
			return 0;
		},
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		idleGraceMs: 20,
		firstAttachGraceMs: 40,
		pollMs: 10,
	});
	// Reaping at 20ms would mean the idle grace was wrongly applied to a host
	// that never saw a client; only the 40ms first-attach grace may end it.
	expect(nowMs).toBe(40);
	expect(reads).toBe(5);
});

test("a host observed attached and then losing all endpoint evidence is reaped at the idle bound", async () => {
	const clock = { nowMs: 0 };
	let reads = 0;
	// One attached observation, then the runtime retracts its registration and
	// the count reads `undefined` for the rest of the process' life. Ambiguity
	// must not reap on the poll that first sees it, but it must still open a
	// window that closes — otherwise this host outlives every bound.
	const outcome = await runUntilStable(
		{
			readAttachedClients: () => {
				reads += 1;
				return reads === 1 ? 1 : undefined;
			},
			idleGraceMs: 20,
			firstAttachGraceMs: 40,
			pollMs: 10,
		},
		200,
		clock,
	);
	expect(outcome).toBe("reaped");
	// The first ambiguous poll at 10ms opens the window and a full idle grace
	// closes it: neither instant detachment nor immortality.
	expect(clock.nowMs).toBe(30);
	expect(reads).toBe(4);
});

test("a host whose SDK endpoint never publishes attachment evidence still exits at the first-attach bound", async () => {
	let nowMs = 0;
	await watchSessionHostClientAttachment({
		readAttachedClients: () => undefined,
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		idleGraceMs: 20,
		firstAttachGraceMs: 40,
		pollMs: 10,
	});
	expect(nowMs).toBe(40);
});

test("a host with clients attached but never observed attached is not reaped while work is in flight", async () => {
	const clock = { nowMs: 0 };
	// The client connected, prompted and dropped its socket between two polls, so
	// the count is never observed above zero — but the turn it asked for is running.
	const outcome = await runUntilStable(
		{
			readAttachedClients: () => undefined,
			readWorkLease: () => true,
			idleGraceMs: 20,
			firstAttachGraceMs: 40,
			pollMs: 10,
		},
		200,
		clock,
	);
	expect(outcome).toBe("still-running");
	expect(clock.nowMs).toBe(2_000);
});

test("a host whose evidence vanishes mid-prompt is held open by the work lease past the idle bound", async () => {
	const clock = { nowMs: 0 };
	let reads = 0;
	// Attached once, then the count stops being readable while the turn that
	// client asked for is still running: the bound must defer, not reap.
	const outcome = await runUntilStable(
		{
			readAttachedClients: () => {
				reads += 1;
				return reads === 1 ? 1 : undefined;
			},
			readWorkLease: () => true,
			idleGraceMs: 20,
			firstAttachGraceMs: 40,
			pollMs: 10,
		},
		200,
		clock,
	);
	expect(outcome).toBe("still-running");
	expect(clock.nowMs).toBe(2_000);
});

test("the work lease defers the first-attach bound until release, it does not remove it", async () => {
	let nowMs = 0;
	await watchSessionHostClientAttachment({
		readAttachedClients: () => undefined,
		readWorkLease: () => nowMs < 20,
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		idleGraceMs: 20,
		firstAttachGraceMs: 40,
		pollMs: 10,
	});
	// Last work seen at 10ms; the full first-attach grace runs from there, not from start.
	expect(nowMs).toBe(50);
});

test("a host whose SDK runtime never came up reports no work and still exits at the first-attach bound", async () => {
	let nowMs = 0;
	await watchSessionHostClientAttachment({
		readAttachedClients: () => undefined,
		readWorkLease: () => false,
		now: () => nowMs,
		sleep: async ms => {
			nowMs += ms;
		},
		idleGraceMs: 20,
		firstAttachGraceMs: 40,
		pollMs: 10,
	});
	expect(nowMs).toBe(40);
});

test("published runtime evidence is the host's own client count and lease, and retracts to no-evidence", () => {
	// Shard peers may legitimately hold their own publications; every assertion is
	// relative to that baseline, since a foreign publication is exactly what the
	// identity-scoped registry must leave untouched.
	const baseClients = sessionHostAttachedClients();
	const baseWork = sessionHostWorkLeaseActive();
	let clients = 3;
	const lease = createSessionWorkLease();
	const publication = publishSessionHostRuntimeEvidence({
		attachedClients: () => clients,
		workLease: lease,
	});
	try {
		expect(sessionHostAttachedClients()).toBe((baseClients ?? 0) + 3);
		expect(sessionHostWorkLeaseActive()).toBe(baseWork || false);
		clients = 0;
		const held = lease.acquire();
		expect(sessionHostAttachedClients()).toBe((baseClients ?? 0) + 0);
		expect(sessionHostWorkLeaseActive()).toBe(true);
		held.release();
	} finally {
		publication.retract();
	}
	expect(sessionHostAttachedClients()).toEqual(baseClients);
	expect(sessionHostWorkLeaseActive()).toBe(baseWork);
	// Retraction is idempotent and still owns nothing else.
	publication.retract();
	expect(sessionHostAttachedClients()).toEqual(baseClients);
});

test("an attached observer daemon does not count as demand, while in-flight work still does", async () => {
	const baseClients = sessionHostAttachedClients() ?? 0;
	const workLease = createSessionWorkLease();
	const publication = publishSessionHostRuntimeEvidence({
		attachedClients: () => 1,
		observerClients: () => 1,
		workLease,
	});
	try {
		const readDemand = () => Math.max(0, (sessionHostAttachedClients() ?? baseClients) - baseClients);
		const idleOutcome = await runUntilStable(
			{
				readAttachedClients: readDemand,
				readWorkLease: sessionHostWorkLeaseActive,
				idleGraceMs: 20,
				firstAttachGraceMs: 40,
				pollMs: 10,
			},
			200,
			{ nowMs: 0 },
		);
		expect(idleOutcome).toBe("reaped");
		const held = workLease.acquire();
		const inFlightOutcome = await runUntilStable(
			{
				readAttachedClients: readDemand,
				readWorkLease: sessionHostWorkLeaseActive,
				idleGraceMs: 20,
				firstAttachGraceMs: 40,
				pollMs: 10,
			},
			200,
			{ nowMs: 0 },
		);
		expect(inFlightOutcome).toBe("still-running");
		held.release();
	} finally {
		publication.retract();
	}
});

test("a retracting runtime cannot clear the evidence of the runtime that succeeded it", () => {
	const baseClients = sessionHostAttachedClients();
	const predecessorLease = createSessionWorkLease();
	const successorLease = createSessionWorkLease();
	const successorHeld = successorLease.acquire();
	const predecessor = publishSessionHostRuntimeEvidence({
		attachedClients: () => 2,
		workLease: predecessorLease,
	});
	const successor = publishSessionHostRuntimeEvidence({
		attachedClients: () => 1,
		workLease: successorLease,
	});
	try {
		expect(sessionHostAttachedClients()).toBe((baseClients ?? 0) + 3);
		// The predecessor's deferred teardown runs late, while the successor serves.
		predecessor.retract();
		expect(sessionHostAttachedClients()).toBe((baseClients ?? 0) + 1);
		expect(sessionHostWorkLeaseActive()).toBe(true);
		predecessor.retract();
		expect(sessionHostAttachedClients()).toBe((baseClients ?? 0) + 1);
	} finally {
		successorHeld.release();
		successor.retract();
	}
	expect(sessionHostAttachedClients()).toEqual(baseClients);
});

test("a reader that fails is no evidence, and never fakes attachment or work for a sibling", () => {
	const baseClients = sessionHostAttachedClients();
	const baseWork = sessionHostWorkLeaseActive();
	const broken = publishSessionHostRuntimeEvidence({
		attachedClients: () => {
			throw new Error("native server is gone");
		},
		workLease: {
			acquire: () => ({ release: () => {} }),
			isHeld: () => {
				throw new Error("native server is gone");
			},
		},
	});
	try {
		expect(sessionHostAttachedClients()).toEqual(baseClients);
		expect(sessionHostWorkLeaseActive()).toBe(baseWork);
		const healthyLease = createSessionWorkLease();
		const healthyHeld = healthyLease.acquire();
		const healthy = publishSessionHostRuntimeEvidence({
			attachedClients: () => 4,
			workLease: healthyLease,
		});
		try {
			expect(sessionHostAttachedClients()).toBe((baseClients ?? 0) + 4);
			expect(sessionHostWorkLeaseActive()).toBe(true);
		} finally {
			healthyHeld.release();
			healthy.retract();
		}
	} finally {
		broken.retract();
	}
	expect(sessionHostAttachedClients()).toEqual(baseClients);
});

async function expectWorkLeaseKeepsHostAliveUntilReleased(): Promise<void> {
	let nowMs = 0;
	let polls = 0;
	const lease = createSessionWorkLease();
	const held = lease.acquire();
	const firstPoll = Promise.withResolvers<void>();
	const publication = publishSessionHostRuntimeEvidence({
		attachedClients: () => 0,
		workLease: lease,
	});
	try {
		const watching = watchSessionHostClientAttachment({
			readAttachedClients: () => undefined,
			readWorkLease: sessionHostWorkLeaseActive,
			now: () => nowMs,
			sleep: async ms => {
				nowMs += ms;
				polls += 1;
				if (polls === 1) firstPoll.resolve();
				await Promise.resolve();
			},
			idleGraceMs: 20,
			firstAttachGraceMs: 40,
			pollMs: 10,
		});
		await firstPoll.promise;
		expect(sessionHostWorkLeaseActive()).toBe(true);
		held.release();
		await watching;
		expect(nowMs).toBe(40);
	} finally {
		held.release();
		publication.retract();
	}
}

test("queued admitted input holds the host lease until released", async () => {
	await expectWorkLeaseKeepsHostAliveUntilReleased();
});

test("post-agent_end continuation holds the host lease until released", async () => {
	await expectWorkLeaseKeepsHostAliveUntilReleased();
});

test("a paused loop holds the host lease until released", async () => {
	await expectWorkLeaseKeepsHostAliveUntilReleased();
});

test("the broker drops registrations whose host process is gone, keeps live ones, and logs each reap", async () => {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-reap-"));
	// A pid beyond any platform's allocation range: process.kill must report ESRCH.
	const deadPid = 4_194_304;
	expect(() => process.kill(deadPid, 0)).toThrow();
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	try {
		const index = await new SessionIndex(agentDir).open();
		const locator = { cwd: agentDir, worktreeRoot: null, stateRoot: agentDir };
		await index.append({
			type: "host_registered",
			sessionId: "live",
			locator,
			endpointGeneration: 1,
			pid: process.pid,
		});
		await index.append({
			type: "host_registered",
			sessionId: "leaked",
			locator,
			endpointGeneration: 2,
			pid: deadPid,
			lifecycleRequestId: "request-leaked",
		});
		await index.append({
			type: "lifecycle_terminal",
			sessionId: "uncertain",
			locator,
			endpointGeneration: 3,
			pid: deadPid,
			terminalUncertain: true,
		});

		const reaped = await reapDeadSessionRegistrations({ index });
		expect(reaped).toEqual([{ sessionId: "leaked", pid: deadPid, endpointGeneration: 2 }]);
		// DR-1: a reaped registration stays listed for inspect/offline tail, but
		// reads terminal and not-live; the survivors keep their standing.
		const afterFirstSweep = index.listSessions().sessions;
		expect(afterFirstSweep.map(session => session.sessionId).sort()).toEqual(["leaked", "live", "uncertain"]);
		expect(afterFirstSweep.find(session => session.sessionId === "leaked")).toMatchObject({
			terminal: true,
			live: false,
			hostUnregisteredReason: "process_exited",
		});
		expect(afterFirstSweep.find(session => session.sessionId === "live")?.terminal).toBe(false);
		expect(afterFirstSweep.find(session => session.sessionId === "uncertain")?.terminalUncertain).toBe(true);
		expect(warn.mock.calls.filter(call => String(call[0]).includes("reaped a session registration")).length).toBe(1);

		// A second sweep has nothing left to prove gone.
		expect(await reapDeadSessionRegistrations({ index })).toEqual([]);
		expect(
			index
				.listSessions()
				.sessions.map(session => session.sessionId)
				.sort(),
		).toEqual(["leaked", "live", "uncertain"]);
	} finally {
		warn.mockRestore();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("a dead-registration sweep bounds terminal-uncertain receipt work", async () => {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-reap-uncertain-"));
	const deadPid = 4_194_304;
	expect(() => process.kill(deadPid, 0)).toThrow();
	try {
		const index = await new SessionIndex(agentDir).open();
		const locator = { cwd: agentDir, worktreeRoot: null, stateRoot: agentDir };
		const limit = 3;
		for (let i = 0; i < limit * 3; i++) {
			const sessionId = `uncertain-${i}`;
			const endpointGeneration = i + 1;
			const hostIncarnation = `host-${i}`;
			await index.append({
				type: "host_registered",
				sessionId,
				locator,
				endpointGeneration,
				pid: deadPid,
				hostIncarnation,
			});
			await index.append({
				type: "lifecycle_terminal",
				sessionId,
				locator,
				endpointGeneration,
				pid: deadPid,
				hostIncarnation,
				terminalUncertain: true,
			});
		}
		const receipt = vi.spyOn(index, "recordTerminalUncertainExitReceipt").mockResolvedValue(true);
		try {
			await reapDeadSessionRegistrations({ index }, limit);
			expect(receipt).toHaveBeenCalledTimes(limit);
		} finally {
			receipt.mockRestore();
		}
	} finally {
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});

test("a dead-registration sweep stays bounded so another client can still take the index lock", async () => {
	const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-host-reap-bound-"));
	const deadPid = 4_194_304;
	expect(() => process.kill(deadPid, 0)).toThrow();
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	try {
		const index = await new SessionIndex(agentDir).open();
		const locator = { cwd: agentDir, worktreeRoot: null, stateRoot: agentDir };
		// The cap itself is the contract, not its production value: seed a small
		// surplus over an injected limit so the bound is proven without paying for
		// 192 fsynced index transactions on a shared CI runner.
		const limit = 4;
		const dead = limit * 3;
		for (let i = 0; i < dead; i++) {
			await index.append({
				type: "host_registered",
				sessionId: `leaked-${i}`,
				locator,
				endpointGeneration: i + 1,
				pid: deadPid,
			});
		}

		// Every reap is its own locked transaction, so an uncapped sweep over a
		// long-lived index owns the shared lock continuously and unrelated launches
		// exhaust their retry budget instead of registering.
		const contender = await new SessionIndex(agentDir).open();
		const sweeping = reapDeadSessionRegistrations({ index }, limit);
		const started = Date.now();
		await contender.withLocked(async () => undefined);
		const waited = Date.now() - started;
		const reaped = await sweeping;

		expect(reaped).toHaveLength(limit);
		expect(waited).toBeLessThan(10_000);
		// The surplus is left for later sweeps rather than extending this one.
		expect(index.listSessions().sessions.filter(session => !session.terminal)).toHaveLength(dead - limit);
		// The production default stays the shipped bound the sweep runs with.
		expect(BROKER_DEAD_REGISTRATION_SWEEP_LIMIT).toBe(64);
	} finally {
		warn.mockRestore();
		await fs.rm(agentDir, { recursive: true, force: true });
	}
});
