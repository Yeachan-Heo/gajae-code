import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BROKER_HEARTBEAT_TTL_MS,
	BrokerHeartbeatObserver,
	type BrokerLivenessVerdict,
	describeBindHold,
	GlobalGjcClient,
	judgeBrokerLiveness,
	readBrokerDiscovery,
} from "../src/orchestrator/broker";
import { BIND_WEDGE_PROBE_STRIKES, PersonaSessionManager } from "../src/orchestrator/persona-session";
import {
	BrokerSessionPort,
	MAX_POISONED_CREATE_ROTATIONS,
	type SessionBindInput,
} from "../src/orchestrator/session-port";
import { TailRunner } from "../src/orchestrator/tail-runner";
import { Store } from "../src/store";
import { initializeTestBrokerAuthority, noRelay, ScriptedSessionPort } from "./session-port.fake";

const NOW = Date.parse("2026-09-18T00:00:00.000Z");
const REPO = "/tmp/gajaeway-broker-wedge-repo";
const ORIGIN = "discord/channel/broker-wedge";

const directories: string[] = [];
const databases: Store[] = [];

afterEach(async () => {
	for (const database of databases.splice(0)) database.close();
	await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function discovery(pid: number, heartbeatAt: number): Record<string, unknown> {
	return {
		protocolVersion: 3,
		host: "127.0.0.1",
		url: "ws://127.0.0.1:43123",
		token: "test-token",
		pid,
		heartbeatAt,
	};
}

async function discoveryFile(home: string, body: unknown): Promise<string> {
	const path = join(home, "sdk", "broker.json");
	await mkdir(join(home, "sdk"), { recursive: true });
	await writeFile(path, JSON.stringify(body));
	return path;
}

async function eventually(predicate: () => boolean, message: string, attempts = 200): Promise<void> {
	for (let index = 0; index < attempts; index++) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	expect(predicate(), message).toBe(true);
}

test("broker discovery liveness distinguishes dead owners, fresh owners, stale heartbeats, and absence", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-liveness-"));
	directories.push(home);
	const missing = join(home, "missing", "broker.json");
	expect(await judgeBrokerLiveness(missing, () => true, NOW)).toEqual({ state: "absent" });

	const corrupt = join(home, "corrupt.json");
	await writeFile(corrupt, "not-json");
	expect(await judgeBrokerLiveness(corrupt, () => true, NOW)).toEqual({ state: "absent" });

	const deadPath = await discoveryFile(home, discovery(7001, NOW));
	expect(await judgeBrokerLiveness(deadPath, () => false, NOW)).toEqual({
		state: "wedged",
		reason: "pid_dead",
		pid: 7001,
		heartbeatAt: NOW,
	});

	const stalePath = await discoveryFile(home, discovery(7002, NOW - BROKER_HEARTBEAT_TTL_MS - 1));
	expect(await judgeBrokerLiveness(stalePath, () => true, NOW)).toEqual({
		state: "wedged",
		reason: "heartbeat_stale",
		pid: 7002,
		heartbeatAt: NOW - BROKER_HEARTBEAT_TTL_MS - 1,
	});

	const livePath = await discoveryFile(home, discovery(7003, NOW));
	expect(await judgeBrokerLiveness(livePath, () => true, NOW)).toEqual({
		state: "live",
		pid: 7003,
		heartbeatAt: NOW,
	});
});

test("a heartbeat seen advancing is live while the reader's wall clock is stepped ahead", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-clock-step-"));
	directories.push(home);
	let monotonic = 0;
	const observer = new BrokerHeartbeatObserver(() => monotonic);
	const error = spyOn(console, "error").mockImplementation(() => {});
	try {
		// The reader samples once per TTL and every sample lands inside a wall-clock
		// step that makes the newest heartbeat look older than the TTL.
		const skewed = (heartbeatAt: number) => heartbeatAt + BROKER_HEARTBEAT_TTL_MS + 3_000;
		const path = await discoveryFile(home, discovery(7101, NOW));
		// The first read has nothing to compare with, so the wall clock decides.
		expect(await judgeBrokerLiveness(path, () => true, skewed(NOW), BROKER_HEARTBEAT_TTL_MS, observer)).toEqual({
			state: "wedged",
			reason: "heartbeat_stale",
			pid: 7101,
			heartbeatAt: NOW,
		});
		for (let tick = 1; tick <= 3; tick++) {
			monotonic += BROKER_HEARTBEAT_TTL_MS;
			const heartbeatAt = NOW + tick * BROKER_HEARTBEAT_TTL_MS;
			await discoveryFile(home, discovery(7101, heartbeatAt));
			const now = skewed(heartbeatAt);
			expect(await judgeBrokerLiveness(path, () => true, now, BROKER_HEARTBEAT_TTL_MS, observer)).toEqual({
				state: "live",
				pid: 7101,
				heartbeatAt,
			});
			expect((await readBrokerDiscovery(path, () => true, now, BROKER_HEARTBEAT_TTL_MS, observer))?.pid).toBe(7101);
			// Without the observer the same read is the false wedge.
			expect(await readBrokerDiscovery(path, () => true, now)).toBeUndefined();
		}
		// The operator is told once, not on every read.
		const steps = error.mock.calls.filter(([line]) => String(line).startsWith("broker_heartbeat_clock_step pid=7101"));
		expect(steps).toHaveLength(1);
	} finally {
		error.mockRestore();
	}
});

test("a heartbeat written inside a wall-clock step is live to a reader outside it", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-clock-future-"));
	directories.push(home);
	let monotonic = 0;
	const observer = new BrokerHeartbeatObserver(() => monotonic);
	const error = spyOn(console, "error").mockImplementation(() => {});
	try {
		const path = await discoveryFile(home, discovery(7102, NOW));
		expect((await judgeBrokerLiveness(path, () => true, NOW, BROKER_HEARTBEAT_TTL_MS, observer)).state).toBe("live");
		monotonic += 5_000;
		const future = NOW + 5_000 + BROKER_HEARTBEAT_TTL_MS + 3_000;
		await discoveryFile(home, discovery(7102, future));
		expect(await judgeBrokerLiveness(path, () => true, NOW + 5_000)).toEqual({ state: "absent" });
		expect(await judgeBrokerLiveness(path, () => true, NOW + 5_000, BROKER_HEARTBEAT_TTL_MS, observer)).toEqual({
			state: "live",
			pid: 7102,
			heartbeatAt: future,
		});
	} finally {
		error.mockRestore();
	}
});

test("a frozen heartbeat stays wedged under an observer, and advance evidence expires", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-clock-frozen-"));
	directories.push(home);
	let monotonic = 0;
	const observer = new BrokerHeartbeatObserver(() => monotonic);
	const error = spyOn(console, "error").mockImplementation(() => {});
	try {
		const stale = (heartbeatAt: number) => heartbeatAt + BROKER_HEARTBEAT_TTL_MS + 1;
		const judge = (path: string, heartbeatAt: number) =>
			judgeBrokerLiveness(path, () => true, stale(heartbeatAt), BROKER_HEARTBEAT_TTL_MS, observer);
		// Re-reading one unchanged heartbeat never proves a write.
		const path = await discoveryFile(home, discovery(7103, NOW));
		for (let read = 0; read < 3; read++) {
			expect((await judge(path, NOW)).state).toBe("wedged");
			monotonic += 1_000;
		}
		// One advance is evidence for two TTLs of monotonic time, then it is gone.
		await discoveryFile(home, discovery(7103, NOW + 1));
		expect((await judge(path, NOW + 1)).state).toBe("live");
		monotonic += BROKER_HEARTBEAT_TTL_MS;
		expect((await judge(path, NOW + 1)).state).toBe("live");
		monotonic += BROKER_HEARTBEAT_TTL_MS;
		expect(await judge(path, NOW + 1)).toEqual({
			state: "wedged",
			reason: "heartbeat_stale",
			pid: 7103,
			heartbeatAt: NOW + 1,
		});
		// A record from another pid is a new broker: its first read proves nothing,
		// and a dead owner is dead whatever the heartbeat did.
		await discoveryFile(home, discovery(7104, NOW + 2));
		expect((await judge(path, NOW + 2)).state).toBe("wedged");
		await discoveryFile(home, discovery(7104, NOW + 3));
		expect((await judge(path, NOW + 3)).state).toBe("live");
		await discoveryFile(home, discovery(7104, NOW + 4));
		expect(await judgeBrokerLiveness(path, () => false, stale(NOW + 4), BROKER_HEARTBEAT_TTL_MS, observer)).toEqual({
			state: "wedged",
			reason: "pid_dead",
			pid: 7104,
			heartbeatAt: NOW + 4,
		});
	} finally {
		error.mockRestore();
	}
});

test("the broker supervisor exposes a discovery-file liveness seam with an injected pid probe", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-supervisor-"));
	directories.push(home);
	const agentDir = join(home, "agent");
	const now = Date.now();
	const discoveryPath = await discoveryFile(agentDir, discovery(8123, now));
	const broker = new GlobalGjcClient({
		executable: "/fake/gjc",
		agentDir,
		cwd: home,
		isPidAlive: (pid) => pid === 8123,
	});
	// realpath: macOS resolves the temp dir through /private, so the raw strings differ.
	expect(await realpath(broker.discoveryPath)).toBe(await realpath(discoveryPath));
	expect(await broker.judgeLiveness()).toEqual({ state: "live", pid: 8123, heartbeatAt: now });
	await writeFile(discoveryPath, JSON.stringify(discovery(8123, now - BROKER_HEARTBEAT_TTL_MS - 1)));
	expect(await broker.judgeLiveness()).toMatchObject({ state: "wedged", reason: "heartbeat_stale" });
});

test("bind hold descriptions identify the wedge cause instead of reporting a bare prompt failure", async () => {
	const verdict: BrokerLivenessVerdict = {
		state: "wedged",
		reason: "pid_dead",
		pid: 9123,
		heartbeatAt: Date.parse("2026-09-17T21:30:00.000Z"),
	};
	const hold = await describeBindHold(verdict, "gjc sdk request failed: unavailable", BIND_WEDGE_PROBE_STRIKES);
	expect(hold.reason).toBe("broker_wedged");
	expect(hold.notice).toContain("sdk unavailable / broker wedged since 2026-09-17T21:30:00.000Z");
	expect(hold.notice).toContain("pid 9123 is dead");
	expect(hold.notice).not.toContain("Prompt submission failed");
});

test("bind hold notices explicitly identify broker index lock blocks from exit records", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-exit-"));
	directories.push(agentDir);
	const sdkDir = join(agentDir, "sdk");
	await mkdir(sdkDir, { recursive: true });
	const exitPath = join(sdkDir, "broker.exit.json");
	const verdict: BrokerLivenessVerdict = { state: "absent" };

	for (const record of [
		{ reason: "startup-lock-blocked" },
		{ reason: "startup-error", detail: "retained removal transition" },
	]) {
		await writeFile(exitPath, JSON.stringify(record));
		const hold = await describeBindHold(verdict, "sdk bind failed", 2, agentDir);
		expect(hold.notice).toContain("broker index lock blocked");
		expect(hold.notice).toContain("broker exit:");
	}

	for (const record of [
		{ reason: "normal-exit", detail: "clean shutdown" },
		{ reason: { toString: null }, detail: { includes: "retained removal transition" } },
	]) {
		await writeFile(exitPath, JSON.stringify(record));
		const hold = await describeBindHold(verdict, "sdk bind failed", 2, agentDir);
		expect(hold.notice).not.toContain("broker index lock blocked");
	}
});

test("poisoned create-key rotation stops at exactly three rotations and rethrows on the fourth", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-rotation-"));
	directories.push(home);
	const database = await Store.open(join(home, "gateway.db"));
	databases.push(database);
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	const errorSpy = spyOn(console, "error").mockImplementation(() => {});
	const run = async (args: readonly string[]) => {
		if (args.includes("session.create"))
			return {
				exitCode: 1,
				stdout: JSON.stringify({ ok: false, error: { code: "terminal_uncertain", message: "startup pending" } }),
				stderr: "",
			};
		if (args.includes("inspect"))
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { session: { live: true } } }), stderr: "" };
		throw new Error(`unexpected command: ${args.join(" ")}`);
	};
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo: REPO }),
		sleep: async () => {},
	});
	try {
		for (let rotation = 0; rotation < MAX_POISONED_CREATE_ROTATIONS; rotation++) {
			const epoch = database.bindings.getSessionRecord(ORIGIN)?.epoch ?? 0;
			await expect(port.bind({ originKey: ORIGIN, epoch, repo: REPO })).rejects.toThrow("terminal_uncertain");
		}
		const cappedEpoch = database.bindings.getSessionRecord(ORIGIN)?.epoch ?? 0;
		await expect(port.bind({ originKey: ORIGIN, epoch: cappedEpoch, repo: REPO })).rejects.toThrow(
			"terminal_uncertain",
		);
		expect(database.bindings.getSessionRecord(ORIGIN)?.epoch).toBe(cappedEpoch);
		expect(
			errorSpy.mock.calls.filter(([line]) => String(line).includes("session_create_rotation_capped")),
		).toHaveLength(1);
		expect(String(errorSpy.mock.calls.at(-1)?.[0])).toContain("reason=poisoned_create_key_capped");
	} finally {
		errorSpy.mockRestore();
	}
});

test("a successful bind resets the durable poisoned-create rotation counter", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-reset-"));
	directories.push(home);
	const database = await Store.open(join(home, "gateway.db"));
	databases.push(database);
	const authority = initializeTestBrokerAuthority(database, join(home, "agent"));
	let fail = true;
	let live = true;
	const run = async (args: readonly string[]) => {
		if (args.includes("session.create"))
			return fail
				? {
						exitCode: 1,
						stdout: JSON.stringify({ ok: false, error: { code: "terminal_uncertain", message: "startup pending" } }),
						stderr: "",
					}
				: { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { sessionId: "recovered" } }), stderr: "" };
		if (args.includes("session.resume")) {
			live = true;
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" };
		}
		if (args.includes("inspect"))
			return {
				exitCode: 0,
				stdout: JSON.stringify({
					ok: true,
					result: { session: { sessionId: "recovered", live, deleted: false, locator: { cwd: REPO } } },
				}),
				stderr: "",
			};
		throw new Error(`unexpected command: ${args.join(" ")}`);
	};
	const port = new BrokerSessionPort({
		database,
		authority,
		cli: run,
		tailRunner: new TailRunner({ stream: noRelay, repo: REPO }),
		sleep: async () => {},
	});
	await expect(port.bind({ originKey: ORIGIN, epoch: 0, repo: REPO })).rejects.toThrow();
	expect(database.core.metaGet(`create_rotation:${ORIGIN}`)).toBe("1");
	fail = false;
	const recoveredEpoch = database.bindings.getSessionRecord(ORIGIN)?.epoch ?? 0;
	await expect(port.bind({ originKey: ORIGIN, epoch: recoveredEpoch, repo: REPO })).resolves.toMatchObject({
		sessionId: "recovered",
	});
	expect(database.core.metaGet(`create_rotation:${ORIGIN}`)).toBe("0");
	database.core.metaSet(`create_rotation:${ORIGIN}`, String(MAX_POISONED_CREATE_ROTATIONS));
	live = false;
	// resume needs the saved transcript gjc kept for the session.
	await mkdir(join(home, "agent", "sessions", "v2-scope"), { recursive: true });
	await writeFile(join(home, "agent", "sessions", "v2-scope", "2026-10-01T00-00-00-000Z_recovered.jsonl"), "{}\n");
	await expect(
		port.resume({ sessionId: "recovered", repo: REPO, originKey: ORIGIN, epoch: recoveredEpoch }),
	).resolves.toMatchObject({ sessionId: "recovered" });
	expect(database.core.metaGet(`create_rotation:${ORIGIN}`)).toBe("0");
	fail = true;
	const laterEpoch = database.transaction((tx) => database.bindings.rotateEpoch(tx, ORIGIN));
	await expect(port.bind({ originKey: ORIGIN, epoch: laterEpoch, repo: REPO })).rejects.toThrow();
	expect(database.core.metaGet(`create_rotation:${ORIGIN}`)).toBe("1");
});

class FailingBindPort extends ScriptedSessionPort {
	bindAttempts = 0;
	failure = true;

	override async bind(input: SessionBindInput) {
		this.bindAttempts += 1;
		if (this.failure) throw new Error("gjc sdk request failed: broker unavailable");
		return await super.bind(input);
	}
}

test("admissionHold is broker_wedged after BIND_WEDGE_PROBE_STRIKES and clears after a successful bind", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-wedge-persona-"));
	directories.push(home);
	const database = await Store.open(join(home, "gateway.db"));
	databases.push(database);
	const port = new FailingBindPort({ onSend: (input, scripted) => scripted.complete(input.opRef, "recovered") });
	const timers: Array<{ readonly work: () => void; readonly delayMs: number }> = [];
	const holds: string[] = [];
	let probes = 0;
	const manager = new PersonaSessionManager({
		database,
		port,
		instanceId: "broker-wedge-persona",
		repo: REPO,
		setTimeout: (work, delayMs) => {
			const timer = { work, delayMs };
			timers.push(timer);
			return timer;
		},
		clearTimeout: () => {},
		brokerLiveness: async () => {
			probes += 1;
			return {
				state: "wedged",
				reason: "heartbeat_stale",
				pid: 999,
				heartbeatAt: NOW - BROKER_HEARTBEAT_TTL_MS - 1,
			};
		},
		onBindHold: ({ notice }) => {
			holds.push(notice);
		},
		log: () => {},
	});
	database.transaction((tx) =>
		database.inbox.enqueue(tx, {
			messageId: "m-broker-wedge",
			originKey: ORIGIN,
			originRefJson: JSON.stringify({ platform: "discord", kind: "channel", conversationId: "broker-wedge" }),
			body: "hello",
			receivedAt: new Date(NOW).toISOString(),
		}),
	);
	try {
		await manager.notifyInbound(ORIGIN);
		await eventually(() => port.bindAttempts === 1, "first bind did not run");
		for (let index = 1; index < BIND_WEDGE_PROBE_STRIKES; index++) {
			timers.at(-1)?.work();
			await eventually(() => port.bindAttempts === index + 1, `bind ${index + 1} did not run`);
		}
		expect(probes).toBe(1);
		expect(holds).toHaveLength(1);
		expect(holds[0]).toContain("sdk unavailable / broker wedged since");
		expect(holds[0]).toContain("stopped heartbeating");
		expect(holds[0]).not.toContain("Prompt submission failed");
		expect(manager.admissionHold(ORIGIN)).toBe("broker_wedged");
		port.failure = false;
		timers.at(-1)?.work();
		await eventually(() => port.bindAttempts === BIND_WEDGE_PROBE_STRIKES + 1, "successful bind did not retry");
		expect(manager.admissionHold(ORIGIN)).toBeUndefined();
	} finally {
		await manager.stop();
	}
});

test("admissionHold reflects an emitted non-wedged bind hold reason", async () => {
	const home = await mkdtemp(join(tmpdir(), "gajaeway-broker-hold-reason-"));
	directories.push(home);
	const database = await Store.open(join(home, "gateway.db"));
	databases.push(database);
	const port = new FailingBindPort();
	const timers: Array<{ readonly work: () => void; readonly delayMs: number }> = [];
	const holds: string[] = [];
	const manager = new PersonaSessionManager({
		database,
		port,
		instanceId: "broker-hold-reason",
		repo: REPO,
		setTimeout: (work, delayMs) => {
			const timer = { work, delayMs };
			timers.push(timer);
			return timer;
		},
		clearTimeout: () => {},
		brokerLiveness: async () => ({ state: "live", pid: 999, heartbeatAt: NOW }),
		onBindHold: ({ reason }) => {
			holds.push(reason);
		},
		log: () => {},
	});
	database.transaction((tx) =>
		database.inbox.enqueue(tx, {
			messageId: "m-sdk-hold",
			originKey: ORIGIN,
			originRefJson: JSON.stringify({ platform: "discord", kind: "channel", conversationId: "broker-wedge" }),
			body: "hello",
			receivedAt: new Date(NOW).toISOString(),
		}),
	);
	try {
		await manager.notifyInbound(ORIGIN);
		await eventually(() => port.bindAttempts === 1, "first bind did not run");
		for (let index = 1; index < BIND_WEDGE_PROBE_STRIKES; index++) {
			timers.at(-1)?.work();
			await eventually(() => port.bindAttempts === index + 1, `bind ${index + 1} did not run`);
		}
		expect(holds).toEqual(["sdk_unavailable"]);
		expect(manager.admissionHold(ORIGIN)).toBe("sdk_unavailable");
	} finally {
		await manager.stop();
	}
});
