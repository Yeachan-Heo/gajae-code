import { afterEach, expect, jest, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAttempt, type CliResult, createLaneJobRecord } from "@gajae-gateway/subsession";
import { GjcCommandQueueTimeoutError, GlobalGjcClient } from "../src/orchestrator/broker";
import { DEAD_SWEEP_PROBE_QUEUE_MS, LaneGovernor, laneJobIdentity } from "../src/orchestrator/lane-governor";
import { BrokerSessionPort } from "../src/orchestrator/session-port";
import { TailRunner } from "../src/orchestrator/tail-runner";
import { Store } from "../src/store";
import {
	createOwnedSessionFixture,
	initializeTestBrokerAuthority,
	noRelay,
	ScriptedSessionPort,
} from "./session-port.fake";

const POOL_SIZE = 4;
const PROBE_TIMEOUT_MS = 10_000;
const SESSION_ID = "0f1e2d3c-4b5a-4678-8796-a5b4c3d2e1f0";
const SESSION_KEY = "work/task/a";

let home = "";
let database: Store | undefined;
let gjc: GlobalGjcClient | undefined;
afterEach(async () => {
	jest.useRealTimers();
	await gjc?.stop();
	gjc = undefined;
	database?.close();
	database = undefined;
	if (home) await rm(home, { recursive: true, force: true });
	home = "";
});

const ok = (result: unknown): CliResult => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, result }), stderr: "" });

/** Lets promise chains that do not wait on a timer run to their next timer or held command. */
async function settle(): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

/**
 * One bound work lane on the real command pool, the real session port and the
 * real governor. `inspect` answers the lane's liveness probe; every other
 * command is a held one that keeps its pool slot until `release()`.
 */
async function fixture(inspect: () => Promise<CliResult>) {
	home = await mkdtemp(join(tmpdir(), "gajaeway-dead-sweep-budget-"));
	database = await Store.open(join(home, "gateway.db"));
	const agentDir = join(home, "agent");
	const repo = join(home, "workspace");
	const authority = initializeTestBrokerAuthority(database, agentDir);
	await createOwnedSessionFixture(database, authority, {
		sessionId: SESSION_ID,
		originKey: SESSION_KEY,
		epoch: 0,
		repo,
	});
	database.transaction((tx) => database!.bindings.touch(tx, SESSION_KEY, "{}"));

	const held: Array<() => void> = [];
	let probes = 0;
	gjc = new GlobalGjcClient({
		executable: "/fake/nondefault/bin/gjc",
		agentDir,
		maxPoolSize: POOL_SIZE,
		command: async (args) => {
			if (args.includes("inspect")) {
				probes++;
				return await inspect();
			}
			await new Promise<void>((resolve) => held.push(resolve));
			return ok({ sessions: [] });
		},
		discovery: async () => undefined,
		healthProbe: async () => true,
		log: () => {},
	});
	const broker = new BrokerSessionPort({
		database,
		authority,
		cli: gjc.cli,
		tailRunner: new TailRunner({ stream: noRelay, repo }),
	});
	// The governor's close goes to the scripted port; its liveness proof goes through the real one.
	const port = new ScriptedSessionPort();
	port.setSessionState(SESSION_ID, { repo, live: false });
	port.liveness = async (input) => await broker.liveness(input);
	const governor = new LaneGovernor({ database, sessionPort: port, log: () => {} });

	const fill = async (): Promise<Array<Promise<CliResult>>> => {
		const commands = Array.from({ length: POOL_SIZE }, () =>
			gjc!.cli(["sdk", "session", "list"], { timeoutMs: 10 * 60_000 }),
		);
		await settle();
		expect(held).toHaveLength(POOL_SIZE);
		return commands;
	};
	const release = (): void => {
		for (const resolve of held.splice(0)) resolve();
	};
	const bound = (): string | undefined => database!.bindings.getSessionRecord(SESSION_KEY)?.sessionId;
	return { governor, port, repo, fill, release, bound, probes: () => probes };
}

const session = (live: boolean) => ok({ session: { sessionId: SESSION_ID, live, deleted: false } });

/** Gives the fixture's lane an open attempt, so a retirement has something to settle. */
function openAttempt(repo: string): void {
	const identity = laneJobIdentity("a");
	const startedAt = new Date(Date.now() - 120_000);
	const record = appendAttempt(
		createLaneJobRecord({
			jobId: identity.jobId,
			branch: "work/test",
			worktreePath: repo,
			sessionId: SESSION_ID,
			now: () => startedAt,
		}),
		{ opRef: "op-a-1", sessionId: SESSION_ID, startedAt: startedAt.toISOString() },
	);
	database!.transaction((tx) =>
		database!.work.putLaneJob(tx, { ...record, laneKey: identity.laneKey, json: JSON.stringify(record) }),
	);
}

for (const [name, row] of [
	["names another session", { sessionId: "9a8b7c6d-5e4f-4321-8765-0f1e2d3c4b5a" }],
	["names no session", {}],
	["is flagged ambiguous", { sessionId: SESSION_ID, ambiguous: true }],
] as const) {
	test(`a dead inspect row that ${name} is not proof that the lane's session is dead`, async () => {
		const f = await fixture(async () => ok({ session: { ...row, live: false, deleted: false } }));
		openAttempt(f.repo);
		const settled: string[] = [];
		f.governor.setForceRetireSettlement((_name, _opRef, reason) => {
			settled.push(reason);
			return true;
		});
		const before = database!.bindings.getSessionRecord(SESSION_KEY);

		expect(await f.governor.retireAllDead()).toEqual({ count: 0, names: [] });
		expect(f.probes()).toBe(1);
		expect(f.port.closes).toEqual([]);
		expect(settled).toEqual([]);
		expect(database!.bindings.getSessionRecord(SESSION_KEY)).toEqual(before);
	});
}

test("a dead inspect row that names the lane's session alone retires the lane and settles its open attempt", async () => {
	const f = await fixture(async () => ok({ session: { sessionId: SESSION_ID, ambiguous: false, live: false } }));
	openAttempt(f.repo);
	const settled: string[] = [];
	f.governor.setForceRetireSettlement((_name, _opRef, reason) => {
		settled.push(reason);
		return true;
	});
	const before = database!.bindings.getSessionRecord(SESSION_KEY);

	expect(await f.governor.retireAllDead()).toEqual({ count: 1, names: ["a"] });
	expect(f.port.closes.map((close) => close.sessionId)).toEqual([SESSION_ID]);
	expect(settled).toEqual(["session_dead"]);
	expect(database!.bindings.getSessionRecord(SESSION_KEY)).toEqual({ sessionId: "", epoch: before!.epoch + 1 });
});

test("a dead lane is retired when its probe waits in a full pool for longer than the probe timeout", async () => {
	const f = await fixture(async () => session(false));
	jest.useFakeTimers();
	const commands = await f.fill();
	const sweep = f.governor.retireAllDead();
	await settle();
	jest.advanceTimersByTime(PROBE_TIMEOUT_MS + 1_000);
	await settle();
	// Still queued: the pool never asked the broker, and nothing was decided.
	expect(f.probes()).toBe(0);
	expect(f.bound()).toBe(SESSION_ID);

	f.release();
	expect(await sweep).toEqual({ count: 1, names: ["a"] });
	expect(f.bound()).toBe("");
	expect(f.port.closes.map((close) => close.sessionId)).toEqual([SESSION_ID]);
	await Promise.all(commands);
});

test("a live lane whose probe waited in a full pool is not retired", async () => {
	const f = await fixture(async () => session(true));
	jest.useFakeTimers();
	const commands = await f.fill();
	const sweep = f.governor.retireAllDead();
	await settle();
	jest.advanceTimersByTime(PROBE_TIMEOUT_MS + 1_000);
	await settle();
	f.release();
	expect(await sweep).toEqual({ count: 0, names: [] });
	expect(f.probes()).toBe(1);
	expect(f.bound()).toBe(SESSION_ID);
	expect(f.port.closes).toEqual([]);
	await Promise.all(commands);
});

test("a probe that never gets a slot within the sweep's queue budget leaves the lane bound", async () => {
	const f = await fixture(async () => session(false));
	jest.useFakeTimers();
	const commands = await f.fill();
	const sweep = f.governor.retireAllDead();
	await settle();
	jest.advanceTimersByTime(DEAD_SWEEP_PROBE_QUEUE_MS + 1);
	expect(await sweep).toEqual({ count: 0, names: [] });
	expect(f.probes()).toBe(0);
	expect(f.bound()).toBe(SESSION_ID);
	expect(f.port.closes).toEqual([]);
	f.release();
	await Promise.all(commands);
});

test("a probe that holds a slot and is not answered within its timeout leaves the lane bound", async () => {
	const f = await fixture(() => new Promise<CliResult>(() => {}));
	jest.useFakeTimers();
	const sweep = f.governor.retireAllDead();
	await settle();
	expect(f.probes()).toBe(1);
	jest.advanceTimersByTime(PROBE_TIMEOUT_MS + 1);
	expect(await sweep).toEqual({ count: 0, names: [] });
	expect(f.bound()).toBe(SESSION_ID);
	expect(f.port.closes).toEqual([]);
});

test("a command with its own queue budget gets its whole timeout once it holds a slot", async () => {
	const held: Array<() => void> = [];
	const executionBudgets: number[] = [];
	gjc = new GlobalGjcClient({
		executable: "/fake/nondefault/bin/gjc",
		agentDir: "/fake/global/agent",
		maxPoolSize: POOL_SIZE,
		command: async (args, options) => {
			if (args.includes("inspect")) {
				executionBudgets.push(options?.timeoutMs ?? -1);
				return session(true);
			}
			await new Promise<void>((resolve) => held.push(resolve));
			return ok({ sessions: [] });
		},
		discovery: async () => undefined,
		healthProbe: async () => true,
		log: () => {},
	});
	jest.useFakeTimers();
	const commands = Array.from({ length: POOL_SIZE }, () =>
		gjc!.cli(["sdk", "session", "list"], { timeoutMs: 10 * 60_000 }),
	);
	await settle();
	const inspect = ["sdk", "session", "inspect", SESSION_ID];
	const ownBudget = gjc.cli(inspect, { timeoutMs: 10_000, queueTimeoutMs: 60_000 });
	const sharedBudget = gjc.cli(inspect, { timeoutMs: 10_000 });
	const shortQueue = gjc.cli(inspect, { timeoutMs: 10_000, queueTimeoutMs: 5_000 });
	const outcomes = Promise.allSettled([sharedBudget, shortQueue]);
	await settle();
	jest.advanceTimersByTime(11_000);
	const [shared, short] = await outcomes;
	// Without a queue budget the wait is charged to the command's timeout, as before.
	expect(shared).toMatchObject({ status: "rejected", reason: new GjcCommandQueueTimeoutError(10_000) });
	expect(short).toMatchObject({ status: "rejected", reason: new GjcCommandQueueTimeoutError(5_000) });
	expect(executionBudgets).toEqual([]);

	for (const resolve of held.splice(0)) resolve();
	expect(await ownBudget).toEqual(session(true));
	expect(executionBudgets).toEqual([10_000]);
	await Promise.all(commands);
});

test("stop rejects a command waiting for a slot while every slot is still held", async () => {
	const held: Array<() => void> = [];
	gjc = new GlobalGjcClient({
		executable: "/fake/nondefault/bin/gjc",
		agentDir: "/fake/global/agent",
		maxPoolSize: POOL_SIZE,
		command: async () => {
			await new Promise<void>((resolve) => held.push(resolve));
			return ok({ sessions: [] });
		},
		discovery: async () => undefined,
		healthProbe: async () => true,
		log: () => {},
	});
	jest.useFakeTimers();
	const commands = Array.from({ length: POOL_SIZE }, () =>
		gjc!.cli(["sdk", "session", "list"], { timeoutMs: 10 * 60_000 }),
	);
	await settle();
	expect(held).toHaveLength(POOL_SIZE);
	let outcome: "pending" | "resolved" | "rejected" = "pending";
	const waiter = gjc.cli(["sdk", "session", "inspect", SESSION_ID], { timeoutMs: 10_000, queueTimeoutMs: 60_000 });
	void waiter.then(
		() => {
			outcome = "resolved";
		},
		() => {
			outcome = "rejected";
		},
	);
	await settle();
	await gjc.stop();
	await settle();
	// No timer has advanced: the waiter must end on the stop, not on its queue budget.
	expect<string>(outcome).toBe("rejected");
	await expect(waiter).rejects.not.toBeInstanceOf(GjcCommandQueueTimeoutError);
	expect(held).toHaveLength(POOL_SIZE);
	for (const resolve of held.splice(0)) resolve();
	await Promise.allSettled(commands);
});
