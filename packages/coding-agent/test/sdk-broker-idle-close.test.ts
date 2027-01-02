import { expect, type Mock, spyOn, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as native from "@gajae-code/natives";
import { Broker, type BrokerResponse } from "../src/sdk/broker/broker";
import { endpointIncarnation } from "../src/sdk/broker/endpoint-authority";
import { getBrokerIdentityKey } from "../src/sdk/broker/identity";
import {
	setLifecycleCommandResolverForTest,
	setLifecycleHostPlatformForTest,
	setProcessIncarnationForTest,
	writeEffectMarker,
} from "../src/sdk/broker/lifecycle";
import * as processIncarnationModule from "../src/sdk/broker/process-incarnation";
import { observeProcessIncarnation, processIncarnation } from "../src/sdk/broker/process-incarnation";
import type { IndexedSession } from "../src/sdk/broker/session-index";
import { SpawnAuthorityStore, type SpawnSubstrateProvider } from "../src/sdk/broker/spawn-authority";
import { createSpawnSubstrateProvider } from "../src/sdk/broker/spawn-substrate";
import { SdkClient } from "../src/sdk/client";
import { SdkClientError } from "../src/sdk/client/client";

interface FixtureState {
	turnEntered: boolean;
	providerCalls: number;
	streaming: boolean;
	queued: boolean;
	pending: number;
	runningJobs: number;
	work: boolean;
}
interface FixtureHost {
	root: string;
	agentDir: string;
	broker: Broker;
	client: SdkClient;
	sessionId: string;
	state: (action?: string) => Promise<FixtureState>;
	close: (ifIdle?: boolean, key?: string) => Promise<BrokerResponse>;
	provider: SpawnSubstrateProvider;
	originalSubstrateClose: SpawnSubstrateProvider["close"];
	substrateClose: Mock<SpawnSubstrateProvider["close"]>;
	idle: () => Promise<FixtureState>;
	cleanup: () => Promise<void>;
}
async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const value = await read();
		if (value !== undefined) return value;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${label}`);
}
async function fixture(spawned = false, managed = false, mismatchAfterExit = false): Promise<FixtureHost> {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-idle-close-"));
	const agentDir = path.join(root, "agent");
	let managedChild: Bun.Subprocess | undefined;
	const provider = createSpawnSubstrateProvider(
		managed
			? {
					selectMultiplexer: () => "tmux",
					launchManaged: (spec, env) => {
						managedChild = Bun.spawn([...spec.argv], {
							cwd: spec.cwd,
							env: { ...env, ...spec.env },
							stdin: "ignore",
							stdout: "ignore",
							stderr: "ignore",
						});
						return {
							name: "fixture-managed",
							nativeSessionId: "$fixture",
							serverPid: process.pid,
							serverStartTime: processIncarnation(process.pid)!,
							ownerGeneration: "fixture-owner",
							sessionId: spec.childSessionId,
							sessionStateFile: path.join(root, "managed-state.json"),
							pid: managedChild.pid,
							providerIdentity: "fixture-managed-provider",
						};
					},
					// Bun updates exitCode only when the exit event is delivered, which can lag the
					// kernel reaping the host; the provider sees a reaped pid as gone, so the fixture
					// must decide exit the same way or its mismatch verdict races.
					verifyManaged: () =>
						managedChild !== undefined &&
						managedChild.exitCode === null &&
						processIncarnation(managedChild.pid) !== undefined
							? "verified"
							: mismatchAfterExit
								? "mismatch"
								: "gone",
					closeManaged: async () => {
						throw new Error("Already-exited managed owner must not be signalled");
					},
				}
			: { selectMultiplexer: () => "none" },
	);
	if (managed)
		provider.resolveLifecycleOwner = async proof => ({
			ok: true,
			owner: { pid: proof.pid!, incarnation: processIncarnation(proof.pid!)! },
		});
	const originalSubstrateClose = provider.close.bind(provider);
	const substrateClose = spyOn(provider, "close");
	const broker = new Broker({
		agentDir,
		...(spawned
			? {
					spawnSubstrateProvider: provider,
					masterCapabilityVerifier: { verifyMasterCapability: async () => ({ allowed: true }) },
				}
			: {}),
	});
	setLifecycleCommandResolverForTest(broker, () => ({
		file: process.execPath,
		args: ["run", path.join(import.meta.dirname, "fixtures/sdk-idle-close-host.ts")],
	}));
	await broker.start();
	const created = await broker.handleRequest(
		spawned ? "session.spawn" : "session.create",
		{
			cwd: root,
			...(spawned
				? {
						task: "hold the seed turn",
						masterCapability: "fixture-capability",
						ownerSessionId: "fixture-master",
						attestationEpoch: "fixture-epoch",
					}
				: { env: { ANTHROPIC_API_KEY: "fixture-key" } }),
			...(spawned ? {} : { readinessTimeoutMs: 20_000 }),
		},
		"create",
	);
	if (!created.ok) {
		await broker.stop();
		substrateClose.mockRestore();
		await fs.rm(root, { recursive: true, force: true });
		throw new Error(JSON.stringify(created));
	}
	const { sessionId } = created.result as { sessionId: string };
	const endpointResult = await broker.handleRequest("session.get_endpoint", { sessionId });
	if (!endpointResult.ok) throw new Error(endpointResult.error.message);
	const endpoint = endpointResult.result as { url: string; token: string };
	await broker.index.refresh();
	expect(
		broker.index.listSessions().sessions.find(row => row.sessionId === sessionId)?.lifecycleRequestId,
	).toBeString();
	const control = await waitFor(async () => {
		const file = Bun.file(path.join(root, "fixture-control.json"));
		return (await file.exists()) ? ((await file.json()) as { url: string }) : undefined;
	}, "fixture control");
	const client = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 3_000, reconnectAttempts: 0 });
	const state = async (action = "state"): Promise<FixtureState> =>
		(await (await fetch(`${control.url}/${action}`)).json()) as FixtureState;
	const close = (ifIdle = true, key = "close") =>
		broker.handleRequest("session.close", { sessionId, ...(ifIdle ? { ifIdle: true } : {}) }, key);
	return {
		root,
		agentDir,
		broker,
		client,
		sessionId,
		state,
		close,
		provider,
		originalSubstrateClose,
		substrateClose,
		idle: () =>
			waitFor(async () => {
				const value = await state();
				return !value.streaming && !value.queued && value.pending === 0 && !value.work && value.runningJobs === 0
					? value
					: undefined;
			}, "idle host"),
		cleanup: async () => {
			await state("release").catch(() => {});
			await client.close().catch(() => {});
			await close(false, "cleanup").catch(() => {});
			await broker.stop();
			substrateClose.mockRestore();
			await fs.rm(root, { recursive: true, force: true });
		},
	};
}

test("ifIdle closes a real idle host and rejects prompt and autonomous ingress before disposal", async () => {
	const host = await fixture();
	try {
		await host.idle();
		await host.state("race");
		expect(await host.close()).toMatchObject({ ok: true, result: { sessionId: host.sessionId } });
		const race = await Bun.file(path.join(host.root, "race-result.json")).json();
		expect(race).toEqual({ codes: ["busy", "busy", "busy"], providerCalls: 0 });
		expect(await host.broker.handleRequest("session.get_endpoint", { sessionId: host.sessionId })).toMatchObject({
			ok: false,
			error: { code: "resource_gone" },
		});
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("a running turn refuses busy, stays usable, and the same key succeeds after it becomes idle", async () => {
	const host = await fixture();
	try {
		expect(await host.client.control("turn.prompt", { text: "hold this turn" })).toMatchObject({ ok: true });
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "running provider");
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "busy" } });
		expect((await host.state()).streaming).toBe(true);
		expect(
			await host.broker.handleRequest("session.close", { sessionId: host.sessionId, ifIdle: false }, "close"),
		).toMatchObject({ ok: false, error: { code: "idempotency_conflict" } });
		expect(await host.client.query("context.get")).toMatchObject({ ok: true });
		await host.state("release");
		await host.idle();
		expect(await host.client.control("turn.prompt", { text: "still usable after busy" })).toMatchObject({ ok: true });
		expect((await host.idle()).providerCalls).toBe(2);
		// Reopen the ledger through a broker restart to prove the refusal is not a terminal replay.
		await host.broker.stop();
		await host.broker.start();
		expect(await host.close()).toMatchObject({ ok: true, result: { sessionId: host.sessionId } });
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("a queued prompt refuses idle retirement without dropping queued work", async () => {
	const host = await fixture();
	try {
		await host.client.control("turn.prompt", { text: "hold" });
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "running provider");
		expect((await host.state("queue")).queued).toBe(true);
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "busy" } });
		expect((await host.state()).queued).toBe(true);
		await host.state("release");
		const idle = await host.idle();
		expect(idle.providerCalls).toBe(2);
		expect(await host.close()).toMatchObject({ ok: true });
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("concurrent same-key busy closes retain conflicts across restart and retry once idle", async () => {
	const host = await fixture();
	try {
		await host.client.control("turn.prompt", { text: "held" });
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "held turn");
		const results = await Promise.all(Array.from({ length: 8 }, () => host.close()));
		for (const result of results) expect(result).toMatchObject({ ok: false, error: { code: "busy" } });
		await host.broker.stop();
		await host.broker.start();
		expect(
			await host.broker.handleRequest("session.close", { sessionId: host.sessionId, ifIdle: false }, "close"),
		).toMatchObject({ ok: false, error: { code: "idempotency_conflict" } });
		await host.state("release");
		await host.idle();
		expect(await host.close()).toMatchObject({ ok: true });
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("a running owned async job refuses busy and its real completion can drain before retry", async () => {
	const host = await fixture();
	try {
		const running = await host.state("job");
		expect(running.runningJobs).toBe(1);
		expect(running.streaming).toBe(false);
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "busy" } });
		expect((await host.state()).runningJobs).toBe(1);
		await host.state("release");
		await host.idle();
		expect(await host.close()).toMatchObject({ ok: true });
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("a live broker btw.ask refuses idle close until its actual side provider settles", async () => {
	const host = await fixture();
	const pending = host.client.control("btw.ask", { question: "hold the side question" });
	try {
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "side provider");
		expect((await host.state()).streaming).toBe(false);
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "busy" } });
		await host.state("release");
		expect(await pending).toMatchObject({ ok: true });
		expect(await host.close()).toMatchObject({ ok: true });
	} finally {
		await host.state("release").catch(() => {});
		await pending.catch(() => {});
		await host.cleanup();
	}
}, 30_000);

test("pending autonomous input refuses busy even with no streaming turn or running job", async () => {
	const host = await fixture();
	try {
		expect(await host.state("pending")).toMatchObject({
			streaming: false,
			pending: 1,
			runningJobs: 0,
			providerCalls: 0,
		});
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "busy" } });
		expect(await host.state()).toMatchObject({ streaming: false, pending: 1 });
		await host.state("release");
		await host.client.control("turn.prompt", { text: "consume deferred input" });
		expect((await host.idle()).providerCalls).toBe(1);
		expect(await host.close()).toMatchObject({ ok: true });
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("default close still force-closes a running host", async () => {
	const host = await fixture();
	try {
		await host.client.control("turn.prompt", { text: "hold" });
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "running provider");
		expect(await host.close(false)).toMatchObject({ ok: true, result: { sessionId: host.sessionId } });
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("idle close rejects malformed and incompatible options without retiring anything", async () => {
	const host = await fixture();
	try {
		for (const input of [
			{ ifIdle: "yes" },
			{ ifIdle: true, forceRetireStale: true },
			{ ifIdle: true, forceReleaseStaleWorktree: true },
		]) {
			expect(
				await host.broker.handleRequest(
					"session.close",
					{ sessionId: host.sessionId, ...input },
					JSON.stringify(input),
				),
			).toMatchObject({ ok: false, error: { code: "invalid_input" } });
			expect(await host.client.query("context.get")).toMatchObject({ ok: true });
		}
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("an unsupported idle executor refuses without falling back to signals", async () => {
	const host = await fixture();
	try {
		await host.state("unsupported");
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "close_refused" } });
		expect(await host.client.query("context.get")).toMatchObject({ ok: true });
		expect(await host.client.control("turn.prompt", { text: "host survived" })).toMatchObject({ ok: true });
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "surviving provider");
	} finally {
		await host.cleanup();
	}
}, 30_000);

function terminatingSignals(kill: { mock: { calls: unknown[][] } }): unknown[][] {
	return kill.mock.calls.filter(([, signal]) => signal === "SIGTERM" || signal === "SIGKILL");
}

async function waitForProcessAbsent(pid: number): Promise<void> {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		if (observeProcessIncarnation(pid).status === "absent") return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for process ${pid} to exit`);
}

async function seedBaseFailedCloseRow(
	host: FixtureHost,
	options: { omitIncarnation?: boolean; forcedStaleRelease?: boolean } = {},
) {
	await host.broker.index.refresh();
	const registered = host.broker.index.listSessions().sessions.find(row => row.sessionId === host.sessionId);
	if (!registered) throw new Error("Missing indexed row");
	const includeIncarnation = options.omitIncarnation !== true;
	await host.broker.index.append({
		type: "lifecycle_terminal",
		sessionId: registered.sessionId,
		locator: registered.locator,
		endpointGeneration: registered.endpointGeneration,
		pid: registered.pid,
		...(includeIncarnation && registered.processIncarnation !== undefined
			? { processIncarnation: registered.processIncarnation }
			: {}),
		...(includeIncarnation && registered.hostIncarnation !== undefined
			? { hostIncarnation: registered.hostIncarnation }
			: {}),
		...(registered.endpointMtimeMs === undefined ? {} : { endpointMtimeMs: registered.endpointMtimeMs }),
		...(options.forcedStaleRelease === true && registered.endpointFileId !== undefined
			? { endpointFileId: registered.endpointFileId }
			: {}),
		...(registered.lifecycleRequestId === undefined ? {} : { lifecycleRequestId: registered.lifecycleRequestId }),
		terminalUncertain: true,
		...(options.forcedStaleRelease === true ? { forcedStaleRelease: true } : {}),
	});
	await host.broker.index.refresh();
	return registered;
}

async function seedBaseFailedCloseLedger(broker: Broker, sessionId: string, key: string): Promise<string> {
	const identity = `base-failed-close-${key}`;
	await broker.ledger.begin(identity, `base-close-request-${key}`, {
		operationKey: `session.close\u0000${key}`,
		fingerprint: `base-close-fingerprint-${key}`,
		intendedSessionId: sessionId,
	});
	await broker.ledger.transition(identity, "effect_started", {
		intendedSessionId: sessionId,
		effectMarker: `base-close-marker-${key}`,
	});
	await broker.ledger.transition(identity, "terminal_uncertain", {
		response: {
			ok: false,
			error: {
				code: "terminal_uncertain",
				message: "Session did not unregister, remove its endpoint, and exit after bounded shutdown escalation.",
			},
		},
	});
	return identity;
}

async function seedBaseRefusedDeleteLedger(broker: Broker, sessionId: string, key: string): Promise<string> {
	const identity = `base-refused-delete-${key}`;
	await broker.ledger.begin(identity, `base-delete-request-${key}`, {
		operationKey: `session.delete\u0000${key}`,
		fingerprint: `base-delete-fingerprint-${key}`,
	});
	await broker.ledger.transition(identity, "terminal_uncertain", {
		intendedSessionId: sessionId,
		response: {
			ok: false,
			error: {
				code: "terminal_uncertain",
				message: "Prior cleanup authority for this session is corrupt or incomplete.",
			},
		},
	});
	return identity;
}

async function seedBaseEffectStartedDeleteLedger(
	broker: Broker,
	sessionId: string,
	root: string,
	transcriptPath: string,
	key: string,
): Promise<string> {
	const identity = `base-effect-delete-${key}`;
	await broker.ledger.begin(identity, `base-effect-delete-request-${key}`, {
		operationKey: `session.delete\u0000${key}`,
		fingerprint: `base-effect-delete-fingerprint-${key}`,
	});
	await broker.ledger.transition(identity, "effect_started", {
		intendedSessionId: sessionId,
		response: {
			ok: false,
			error: {
				code: "cleanup_pending",
				message: "Saved session cleanup is preauthorized for durable reconciliation.",
				cleanup: {
					cleanupReceiptVersion: 1,
					phase: "artifacts",
					sessionId,
					sessionsRoot: root,
					transcriptPath,
					cwd: root,
					retainedArtifactsSideAuthority: "none",
				},
			},
		},
	});
	await broker.ledger.transition(identity, "terminal_uncertain", {
		response: {
			ok: false,
			error: {
				code: "terminal_uncertain",
				message: "Session cleanup authority is incomplete or corrupt.",
			},
		},
	});
	return identity;
}

async function findSessionTranscript(dir: string, sessionId: string): Promise<string | undefined> {
	let entries: string[];
	try {
		entries = await fs.readdir(dir);
	} catch {
		return undefined;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry);
		if (entry === `${sessionId}.jsonl` || entry.endsWith(`_${sessionId}.jsonl`)) return full;
		const stat = await fs.stat(full).catch(() => undefined);
		if (stat?.isDirectory()) {
			const found = await findSessionTranscript(full, sessionId);
			if (found) return found;
		}
	}
	return undefined;
}

test("an indexed host without a lifecycle request id refuses idle close without signalling", async () => {
	const host = await fixture();
	const listSessions = host.broker.index.listSessions.bind(host.broker.index);
	const listSpy = spyOn(host.broker.index, "listSessions").mockImplementation(() => {
		const listed = listSessions();
		return {
			...listed,
			sessions: listed.sessions.map(row =>
				row.sessionId === host.sessionId ? { ...row, lifecycleRequestId: undefined } : row,
			),
		};
	});
	const kill = spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill);
	try {
		await host.idle();
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "close_refused" } });
		expect(terminatingSignals(kill)).toEqual([]);
		expect(await host.client.query("context.get")).toMatchObject({ ok: true });
	} finally {
		kill.mockRestore();
		listSpy.mockRestore();
		await host.cleanup();
	}
}, 30_000);

test("a missing endpoint refuses idle close without signalling the still-running host", async () => {
	const host = await fixture();
	const handleRequest = host.broker.handleRequest.bind(host.broker);
	const requestSpy = spyOn(host.broker, "handleRequest").mockImplementation(async (operation, input, key) =>
		operation === "session.get_endpoint"
			? { ok: false, error: { code: "resource_gone", message: "endpoint record is gone" } }
			: await handleRequest(operation, input, key),
	);
	const kill = spyOn(process, "kill");
	try {
		await host.idle();
		// Nothing reached the endpoint, so the refusal carries the not-dispatched marker (#8207).
		expect(await host.close()).toMatchObject({
			ok: false,
			error: { code: "close_refused", details: { closeDispatched: false } },
		});
		expect(terminatingSignals(kill)).toEqual([]);
		expect(await host.client.query("context.get")).toMatchObject({ ok: true });
	} finally {
		kill.mockRestore();
		requestSpy.mockRestore();
		await host.cleanup();
	}
}, 30_000);

test("an idle-fenced close whose dispatch itself failed in transport is not marked as unsent", async () => {
	const host = await fixture();
	let failingCode = "connection_closed";
	const control = SdkClient.prototype.control;
	const controlSpy = spyOn(SdkClient.prototype, "control").mockImplementation(async function (
		this: SdkClient,
		operation: string,
		...rest: unknown[]
	) {
		if (operation === "session.close")
			throw new SdkClientError(failingCode, "socket failed mid-request", undefined, undefined, {
				transport: true,
			});
		return await (control as (...args: unknown[]) => Promise<unknown>).call(this, operation, ...rest);
	} as typeof control);
	const kill = spyOn(process, "kill");
	try {
		await host.idle();
		for (const code of [
			"connection_closed",
			"host_unreachable",
			"dns_failure",
			"network_timeout",
			"connection_reset",
		] as const) {
			failingCode = code;
			// The request may have reached the host before the socket dropped: no definite proof.
			expect(await host.close(true, `close-${code}`)).toMatchObject({
				ok: false,
				error: { code: "close_refused", details: { closeDispatched: true } },
			});
		}
		expect(terminatingSignals(kill)).toEqual([]);
	} finally {
		kill.mockRestore();
		controlSpy.mockRestore();
		await host.cleanup();
	}
}, 30_000);

test("an authority-targeted close completes when a graceful host retires behind a handover fence and exits slowly", async () => {
	const host = await fixture();
	const fenceIncarnation = processIncarnation(process.pid);
	const fence = {
		sessionId: host.sessionId,
		locator: { cwd: host.root, worktreeRoot: null, stateRoot: host.agentDir },
		endpointGeneration: 0,
		pid: process.pid,
		...(fenceIncarnation === undefined ? {} : { processIncarnation: fenceIncarnation }),
	};
	try {
		await host.idle();
		await host.state("slow-close");
		await host.broker.index.refresh();
		const row = host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId);
		if (!row) throw new Error("Missing indexed row");
		const incarnation = endpointIncarnation(row, host.sessionId);
		if (!incarnation) throw new Error("Missing endpoint incarnation");
		// Continue here fences the gap with a generation-0 row before closing the host.
		await host.broker.index.append({ type: "host_registered", ...fence });
		// The handover close names the endpoint authority it observed before the host retired.
		const closed = await host.broker.handleRequest(
			"session.close",
			{
				sessionId: host.sessionId,
				ifIdle: true,
				endpointGeneration: row.endpointGeneration,
				endpointIncarnation: incarnation,
			},
			"slow-exit",
		);
		expect(closed).toMatchObject({
			ok: true,
			result: { sessionId: host.sessionId, note: expect.stringContaining("sent SIGTERM") },
		});
	} finally {
		await host.broker.index.append({ type: "host_unregistered", ...fence }).catch(() => undefined);
		await host.cleanup();
	}
}, 20_000);

test("a graceful retired-target close on Darwin escalates through a rechecked raw signal", async () => {
	const host = await fixture();
	const kill = spyOn(process, "kill");
	const signalRoot = spyOn(native.Process.prototype, "signalRoot");
	const fenceIncarnation = processIncarnation(process.pid);
	const fence = {
		sessionId: host.sessionId,
		locator: { cwd: host.root, worktreeRoot: null, stateRoot: host.agentDir },
		endpointGeneration: 0,
		pid: process.pid,
		...(fenceIncarnation === undefined ? {} : { processIncarnation: fenceIncarnation }),
	};
	try {
		await host.idle();
		await host.state("slow-close");
		await host.broker.index.refresh();
		const row = host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId);
		if (!row) throw new Error("Missing indexed row");
		const hostPid = row.pid;
		const incarnation = endpointIncarnation(row, host.sessionId);
		if (!incarnation) throw new Error("Missing endpoint incarnation");
		await host.broker.index.append({ type: "host_registered", ...fence });
		setLifecycleHostPlatformForTest("darwin");
		const closed = await host.broker.handleRequest(
			"session.close",
			{
				sessionId: host.sessionId,
				ifIdle: true,
				endpointGeneration: row.endpointGeneration,
				endpointIncarnation: incarnation,
			},
			"slow-exit-darwin",
		);
		expect(closed).toMatchObject({
			ok: true,
			result: { sessionId: host.sessionId, note: expect.stringContaining("sent SIGTERM") },
		});
		expect(terminatingSignals(kill)).toEqual([[hostPid, "SIGTERM"]]);
		expect(signalRoot).not.toHaveBeenCalled();
	} finally {
		setLifecycleHostPlatformForTest(undefined);
		kill.mockRestore();
		signalRoot.mockRestore();
		await host.broker.index.append({ type: "host_unregistered", ...fence }).catch(() => undefined);
		await host.cleanup();
	}
}, 20_000);

for (const badIncarnation of ["changed", "unreadable"] as const) {
	test(`a Darwin close sends no terminating signal when the final recheck finds the incarnation ${badIncarnation}`, async () => {
		const host = await fixture();
		const realKill = process.kill;
		const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
			if (signal === "SIGTERM" || signal === "SIGKILL") return true;
			return realKill(candidate, signal);
		});
		const signalRoot = spyOn(native.Process.prototype, "signalRoot");
		const fenceIncarnation = processIncarnation(process.pid);
		const fence = {
			sessionId: host.sessionId,
			locator: { cwd: host.root, worktreeRoot: null, stateRoot: host.agentDir },
			endpointGeneration: 0,
			pid: process.pid,
			...(fenceIncarnation === undefined ? {} : { processIncarnation: fenceIncarnation }),
		};
		try {
			await host.idle();
			await host.state("slow-close");
			await host.broker.index.refresh();
			const row = host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId);
			if (!row) throw new Error("Missing indexed row");
			const hostPid = row.pid;
			const incarnation = endpointIncarnation(row, host.sessionId);
			if (!incarnation) throw new Error("Missing endpoint incarnation");
			await host.broker.index.append({ type: "host_registered", ...fence });
			setLifecycleHostPlatformForTest("darwin");
			setProcessIncarnationForTest(host.broker, candidate =>
				candidate === hostPid
					? badIncarnation === "unreadable"
						? undefined
						: "linux:replacement-incarnation"
					: processIncarnation(candidate),
			);
			const closed = await host.broker.handleRequest(
				"session.close",
				{
					sessionId: host.sessionId,
					ifIdle: true,
					endpointGeneration: row.endpointGeneration,
					endpointIncarnation: incarnation,
				},
				`slow-exit-darwin-${badIncarnation}`,
			);
			expect(terminatingSignals(kill)).toEqual([]);
			expect(signalRoot).not.toHaveBeenCalled();
			expect(closed).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			await waitFor(async () => {
				try {
					realKill(hostPid, 0);
					return undefined;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code === "ESRCH" ? true : undefined;
				}
			}, "graceful host exit " + badIncarnation);
		} finally {
			setProcessIncarnationForTest(host.broker, undefined);
			setLifecycleHostPlatformForTest(undefined);
			kill.mockRestore();
			signalRoot.mockRestore();
			await host.broker.index.append({ type: "host_unregistered", ...fence }).catch(() => undefined);
			await host.cleanup();
		}
	}, 25_000);
}

test("a Darwin close treats a host that exits before the final recheck as absent and allows deletion", async () => {
	const host = await fixture();
	const realKill = process.kill;
	const kill = spyOn(process, "kill");
	const signalRoot = spyOn(native.Process.prototype, "signalRoot");
	const fenceIncarnation = processIncarnation(process.pid);
	const fence = {
		sessionId: host.sessionId,
		locator: { cwd: host.root, worktreeRoot: null, stateRoot: host.agentDir },
		endpointGeneration: 0,
		pid: process.pid,
		...(fenceIncarnation === undefined ? {} : { processIncarnation: fenceIncarnation }),
	};
	let hostPid = 0;
	let recheckReached = false;
	try {
		await host.idle();
		await host.state("slow-close");
		await host.broker.index.refresh();
		const row = host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId);
		if (!row) throw new Error("Missing indexed row");
		hostPid = row.pid;
		const incarnation = endpointIncarnation(row, host.sessionId);
		if (!incarnation) throw new Error("Missing endpoint incarnation");
		const locator = row.locator;
		await host.broker.index.append({ type: "host_registered", ...fence });
		setLifecycleHostPlatformForTest("darwin");
		setProcessIncarnationForTest(host.broker, candidate => {
			if (candidate !== hostPid) return processIncarnation(candidate);
			recheckReached = true;
			realKill(hostPid, "SIGKILL");
			const deadline = Date.now() + 2_000;
			while (processIncarnation(hostPid) !== undefined && Date.now() < deadline) {}
			return undefined;
		});
		const closed = await host.broker.handleRequest(
			"session.close",
			{
				sessionId: host.sessionId,
				ifIdle: true,
				endpointGeneration: row.endpointGeneration,
				endpointIncarnation: incarnation,
			},
			"slow-exit-darwin-gone",
		);
		expect(recheckReached).toBe(true);
		expect(terminatingSignals(kill)).toEqual([]);
		expect(signalRoot).not.toHaveBeenCalled();
		expect(closed).toEqual({ ok: true, result: { sessionId: host.sessionId } });
		setProcessIncarnationForTest(host.broker, undefined);
		await host.broker.index.append({ type: "host_unregistered", ...fence });
		await host.broker.index.refresh();
		const sessionPath = await findSessionTranscript(host.root, host.sessionId);
		if (!sessionPath) throw new Error("Missing session transcript");
		const deleted = await host.broker.handleRequest(
			"session.delete",
			{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
			"delete-after-darwin-exit-recheck",
		);
		expect(deleted).toEqual({ ok: true, result: { sessionId: host.sessionId } });
	} finally {
		setProcessIncarnationForTest(host.broker, undefined);
		setLifecycleHostPlatformForTest(undefined);
		kill.mockRestore();
		signalRoot.mockRestore();
		await host.broker.index.append({ type: "host_unregistered", ...fence }).catch(() => undefined);
		await host.cleanup();
	}
}, 25_000);

test("a base failed-close uncertain row recovers a live host on both signal paths and allows deletion", async () => {
	for (const platform of ["darwin", "linux"] as const) {
		const host = await fixture();
		const realKill = process.kill;
		const kill = spyOn(process, "kill");
		const signalRoot = spyOn(native.Process.prototype, "signalRoot");
		let hostPid = 0;
		try {
			await host.idle();
			const row = await seedBaseFailedCloseRow(host);
			hostPid = row.pid;
			const locator = row.locator;
			await seedBaseFailedCloseLedger(host.broker, host.sessionId, `live-${platform}`);
			if (platform === "darwin") setLifecycleHostPlatformForTest("darwin");
			await host.broker.stop();
			await host.broker.start();
			await host.broker.index.refresh();
			expect(
				host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId),
			).toMatchObject({
				terminalUncertain: true,
			});
			const closed = await host.broker.handleRequest(
				"session.close",
				{ sessionId: host.sessionId },
				`recover-live-${platform}`,
			);
			expect(closed).toMatchObject({
				ok: true,
				result: { sessionId: host.sessionId, note: expect.stringContaining("sent SIGTERM") },
			});
			if (platform === "darwin") {
				expect(terminatingSignals(kill)).toEqual([[hostPid, "SIGTERM"]]);
				expect(signalRoot).not.toHaveBeenCalled();
			} else {
				expect(signalRoot).toHaveBeenCalled();
				expect(terminatingSignals(kill)).toEqual([]);
			}
			const sessionPath = await findSessionTranscript(host.root, host.sessionId);
			if (!sessionPath) throw new Error("Missing session transcript");
			const deleted = await host.broker.handleRequest(
				"session.delete",
				{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
				`delete-recover-live-${platform}`,
			);
			expect(deleted).toEqual({ ok: true, result: { sessionId: host.sessionId } });
		} finally {
			setLifecycleHostPlatformForTest(undefined);
			kill.mockRestore();
			signalRoot.mockRestore();
			if (hostPid) {
				try {
					realKill(hostPid, "SIGKILL");
				} catch {}
				await waitForProcessAbsent(hostPid).catch(() => undefined);
			}
			await host.cleanup();
		}
	}
}, 45_000);

test("a base failed-close uncertain row closes an already-exited host without a signal and allows deletion", async () => {
	for (const platform of ["darwin", "linux"] as const) {
		const host = await fixture();
		const realKill = process.kill;
		const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
			if (signal === "SIGTERM" || signal === "SIGKILL") {
				throw new Error("An exited host must not be signalled");
			}
			return realKill(candidate, signal);
		});
		let signalRootCalls = 0;
		const signalRoot = spyOn(native.Process.prototype, "signalRoot").mockImplementation(() => {
			signalRootCalls += 1;
			return true;
		});
		let hostPid = 0;
		try {
			await host.idle();
			const row = await seedBaseFailedCloseRow(host);
			hostPid = row.pid;
			const locator = row.locator;
			await seedBaseFailedCloseLedger(host.broker, host.sessionId, `exited-${platform}`);
			realKill(hostPid, "SIGKILL");
			await waitForProcessAbsent(hostPid);
			if (platform === "darwin") setLifecycleHostPlatformForTest("darwin");
			await host.broker.stop();
			await host.broker.start();
			const closed = await host.broker.handleRequest(
				"session.close",
				{ sessionId: host.sessionId },
				`recover-exited-${platform}`,
			);
			expect(closed).toEqual({ ok: true, result: { sessionId: host.sessionId } });
			expect(terminatingSignals(kill)).toEqual([]);
			expect(signalRootCalls).toBe(0);
			const sessionPath = await findSessionTranscript(host.root, host.sessionId);
			if (!sessionPath) throw new Error("Missing session transcript");
			const deleted = await host.broker.handleRequest(
				"session.delete",
				{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
				`delete-recover-exited-${platform}`,
			);
			expect(deleted).toEqual({ ok: true, result: { sessionId: host.sessionId } });
		} finally {
			setLifecycleHostPlatformForTest(undefined);
			kill.mockRestore();
			signalRoot.mockRestore();
			if (hostPid) {
				try {
					realKill(hostPid, "SIGKILL");
				} catch {}
				await waitForProcessAbsent(hostPid).catch(() => undefined);
			}
			await host.cleanup();
		}
	}
}, 45_000);

test("a response-less uncertain close ledger row stays valid after recovery and broker restart", async () => {
	const host = await fixture();
	const realKill = process.kill;
	const kill = spyOn(process, "kill");
	const signalRoot = spyOn(native.Process.prototype, "signalRoot");
	let hostPid = 0;
	try {
		await host.idle();
		const row = await seedBaseFailedCloseRow(host);
		hostPid = row.pid;
		const locator = row.locator;
		const identity = "base-crash-close-live";
		await host.broker.ledger.begin(identity, "base-crash-close-request", {
			operationKey: "session.close\u0000base-crash-close-key",
			fingerprint: "base-crash-close-fingerprint",
			intendedSessionId: host.sessionId,
		});
		await host.broker.ledger.transition(identity, "effect_started", {
			intendedSessionId: host.sessionId,
			effectMarker: "base-crash-close-marker",
		});
		await host.broker.stop();
		await host.broker.start();
		expect(host.broker.ledger.get(identity)).toMatchObject({ state: "terminal_uncertain" });
		expect(host.broker.ledger.get(identity)?.response).toBeUndefined();
		const closed = await host.broker.handleRequest(
			"session.close",
			{ sessionId: host.sessionId },
			"recover-response-less-close",
		);
		expect(closed).toMatchObject({ ok: true, result: { sessionId: host.sessionId } });
		await host.broker.stop();
		await host.broker.start();
		const settled = host.broker.ledger.get(identity);
		expect(settled).toMatchObject({ state: "terminal_error" });
		expect(settled?.response).toBeObject();
		expect(settled?.responseDigest).toBeString();
		const sessionPath = await findSessionTranscript(host.root, host.sessionId);
		if (!sessionPath) throw new Error("Missing session transcript");
		const deleted = await host.broker.handleRequest(
			"session.delete",
			{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
			"delete-after-response-less-recovery",
		);
		expect(deleted).toEqual({ ok: true, result: { sessionId: host.sessionId } });
	} finally {
		kill.mockRestore();
		signalRoot.mockRestore();
		if (hostPid) {
			try {
				realKill(hostPid, "SIGKILL");
			} catch {}
			await waitForProcessAbsent(hostPid).catch(() => undefined);
		}
		await host.cleanup();
	}
}, 30_000);

test("a base refused delete is settled by close recovery and delete is accepted", async () => {
	const host = await fixture();
	const realKill = process.kill;
	let hostPid = 0;
	try {
		await host.idle();
		const row = await seedBaseFailedCloseRow(host);
		hostPid = row.pid;
		const locator = row.locator;
		const closeIdentity = await seedBaseFailedCloseLedger(host.broker, host.sessionId, "refused-delete-close");
		const deleteIdentity = await seedBaseRefusedDeleteLedger(host.broker, host.sessionId, "refused-delete");
		realKill(hostPid, "SIGKILL");
		await waitForProcessAbsent(hostPid);
		await host.broker.stop();
		await host.broker.start();
		expect(host.broker.ledger.get(deleteIdentity)).toMatchObject({ state: "terminal_uncertain" });
		const closed = await host.broker.handleRequest(
			"session.close",
			{ sessionId: host.sessionId },
			"recover-with-refused-delete",
		);
		expect(closed).toEqual({ ok: true, result: { sessionId: host.sessionId } });
		expect(host.broker.ledger.get(closeIdentity)).toMatchObject({ state: "terminal_error" });
		expect(host.broker.ledger.get(deleteIdentity)).toMatchObject({ state: "terminal_error" });
		const sessionPath = await findSessionTranscript(host.root, host.sessionId);
		if (!sessionPath) throw new Error("Missing session transcript");
		const deleted = await host.broker.handleRequest(
			"session.delete",
			{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
			"delete-after-refused-delete-recovery",
		);
		expect(deleted).toEqual({ ok: true, result: { sessionId: host.sessionId } });
	} finally {
		if (hostPid) {
			try {
				realKill(hostPid, "SIGKILL");
			} catch {}
			await waitForProcessAbsent(hostPid).catch(() => undefined);
		}
		await host.cleanup();
	}
}, 30_000);

test("a delete that may have removed files stays fenced after close recovery", async () => {
	const host = await fixture();
	const realKill = process.kill;
	let hostPid = 0;
	try {
		await host.idle();
		const row = await seedBaseFailedCloseRow(host);
		hostPid = row.pid;
		const locator = row.locator;
		await seedBaseFailedCloseLedger(host.broker, host.sessionId, "effect-delete-close");
		const sessionPath = await findSessionTranscript(host.root, host.sessionId);
		if (!sessionPath) throw new Error("Missing session transcript");
		const deleteIdentity = await seedBaseEffectStartedDeleteLedger(
			host.broker,
			host.sessionId,
			host.root,
			sessionPath,
			"effect-delete",
		);
		realKill(hostPid, "SIGKILL");
		await waitForProcessAbsent(hostPid);
		await host.broker.stop();
		await host.broker.start();
		expect(host.broker.ledger.get(deleteIdentity)).toMatchObject({ state: "terminal_uncertain" });
		const closed = await host.broker.handleRequest(
			"session.close",
			{ sessionId: host.sessionId },
			"recover-with-effect-delete",
		);
		expect(closed).toEqual({ ok: true, result: { sessionId: host.sessionId } });
		expect(host.broker.ledger.get(deleteIdentity)).toMatchObject({ state: "terminal_uncertain" });
		const deleted = await host.broker.handleRequest(
			"session.delete",
			{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
			"delete-stays-fenced",
		);
		expect(deleted).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
	} finally {
		if (hostPid) {
			try {
				realKill(hostPid, "SIGKILL");
			} catch {}
			await waitForProcessAbsent(hostPid).catch(() => undefined);
		}
		await host.cleanup();
	}
}, 30_000);

test("close recovery settles after a broker restart between index close and ledger settlement", async () => {
	for (const retry of ["close", "delete"] as const) {
		const host = await fixture();
		const realKill = process.kill;
		let hostPid = 0;
		try {
			await host.idle();
			const row = await seedBaseFailedCloseRow(host);
			hostPid = row.pid;
			const locator = row.locator;
			const closeIdentity = await seedBaseFailedCloseLedger(host.broker, host.sessionId, `restart-${retry}`);
			realKill(hostPid, "SIGKILL");
			await waitForProcessAbsent(hostPid);
			await host.broker.stop();
			await host.broker.start();
			const originalTransition = host.broker.ledger.transition.bind(host.broker.ledger);
			const failedSettlement = spyOn(host.broker.ledger, "transition").mockImplementation(async (...args) => {
				if (args[0] === closeIdentity && args[1] === "terminal_error")
					throw new Error("simulated crash before ledger settlement");
				return await originalTransition(...args);
			});
			try {
				await host.broker
					.handleRequest("session.close", { sessionId: host.sessionId }, `crash-between-index-close-${retry}`)
					.catch(() => undefined);
			} finally {
				failedSettlement.mockRestore();
			}
			expect(host.broker.ledger.get(closeIdentity)).toMatchObject({ state: "terminal_uncertain" });
			await host.broker.stop();
			await host.broker.start();
			if (retry === "close") {
				const reclosed = await host.broker.handleRequest(
					"session.close",
					{ sessionId: host.sessionId },
					"reclose-after-crash-settlement",
				);
				expect(reclosed).toEqual({ ok: true, result: { sessionId: host.sessionId } });
			}
			const sessionPath = await findSessionTranscript(host.root, host.sessionId);
			if (!sessionPath) throw new Error("Missing session transcript");
			const deleted = await host.broker.handleRequest(
				"session.delete",
				{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
				`delete-after-crash-settlement-${retry}`,
			);
			expect(deleted).toEqual({ ok: true, result: { sessionId: host.sessionId } });
			expect(host.broker.ledger.get(closeIdentity)).toMatchObject({ state: "terminal_error" });
		} finally {
			if (hostPid) {
				try {
					realKill(hostPid, "SIGKILL");
				} catch {}
				await waitForProcessAbsent(hostPid).catch(() => undefined);
			}
			await host.cleanup();
		}
	}
}, 45_000);

test("session.list omits the recovered-close marker and recovery survives a broker restart", async () => {
	const host = await fixture();
	const realKill = process.kill;
	let hostPid = 0;
	try {
		await host.idle();
		const row = await seedBaseFailedCloseRow(host);
		hostPid = row.pid;
		const locator = row.locator;
		const closeIdentity = await seedBaseFailedCloseLedger(host.broker, host.sessionId, "marker-restart");
		realKill(hostPid, "SIGKILL");
		await waitForProcessAbsent(hostPid);
		await host.broker.stop();
		await host.broker.start();
		const originalTransition = host.broker.ledger.transition.bind(host.broker.ledger);
		const failedSettlement = spyOn(host.broker.ledger, "transition").mockImplementation(async (...args) => {
			if (args[0] === closeIdentity && args[1] === "terminal_error")
				throw new Error("simulated crash before ledger settlement");
			return await originalTransition(...args);
		});
		try {
			await host.broker
				.handleRequest("session.close", { sessionId: host.sessionId }, "crash-before-list")
				.catch(() => undefined);
		} finally {
			failedSettlement.mockRestore();
		}
		const listed = await host.broker.handleRequest(
			"session.list",
			{ resolveSessionId: host.sessionId },
			"list-recovered-row",
		);
		expect(listed).toMatchObject({ ok: true });
		if (!listed.ok) throw new Error("Expected session.list to succeed");
		const sessions = (listed.result as { sessions?: Array<Record<string, unknown>> }).sessions;
		const listedRow = sessions?.find(session => session.sessionId === host.sessionId);
		expect(listedRow).toBeDefined();
		expect(listedRow).toMatchObject({ sessionId: host.sessionId, terminal: true });
		expect(listedRow).not.toHaveProperty("terminalUncertainRecovered");
		expect(host.broker.ledger.get(closeIdentity)).toMatchObject({ state: "terminal_uncertain" });
		await host.broker.stop();
		await host.broker.start();
		const reclosed = await host.broker.handleRequest(
			"session.close",
			{ sessionId: host.sessionId },
			"reclose-after-marker-restart",
		);
		expect(reclosed).toEqual({ ok: true, result: { sessionId: host.sessionId } });
		expect(host.broker.ledger.get(closeIdentity)).toMatchObject({ state: "terminal_error" });
		const sessionPath = await findSessionTranscript(host.root, host.sessionId);
		if (!sessionPath) throw new Error("Missing session transcript");
		const deleted = await host.broker.handleRequest(
			"session.delete",
			{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
			"delete-after-marker-restart",
		);
		expect(deleted).toEqual({ ok: true, result: { sessionId: host.sessionId } });
	} finally {
		if (hostPid) {
			try {
				realKill(hostPid, "SIGKILL");
			} catch {}
			await waitForProcessAbsent(hostPid).catch(() => undefined);
		}
		await host.cleanup();
	}
}, 45_000);

test("two concurrent closes recover one exact uncertain row and allow deletion", async () => {
	const host = await fixture();
	const realKill = process.kill;
	let hostPid = 0;
	try {
		await host.idle();
		const row = await seedBaseFailedCloseRow(host);
		hostPid = row.pid;
		const locator = row.locator;
		await seedBaseFailedCloseLedger(host.broker, host.sessionId, "concurrent-close");
		await host.broker.index.refresh();
		const recorded = host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId);
		const incarnation = recorded ? endpointIncarnation(recorded, host.sessionId) : undefined;
		if (!incarnation) throw new Error("Missing endpoint incarnation");
		realKill(hostPid, "SIGKILL");
		await waitForProcessAbsent(hostPid);
		await host.broker.stop();
		await host.broker.start();
		const originalClose = host.broker.index.closeTerminalUncertainIfCurrent.bind(host.broker.index);
		const gate = Promise.withResolvers<void>();
		let arrivals = 0;
		const barrier = spyOn(host.broker.index, "closeTerminalUncertainIfCurrent").mockImplementation(async expected => {
			arrivals += 1;
			if (arrivals === 2) gate.resolve();
			await gate.promise;
			return await originalClose(expected);
		});
		try {
			const responses = await Promise.all([
				host.broker.handleRequest("session.close", { sessionId: host.sessionId }, "concurrent-close-a"),
				host.broker.handleRequest(
					"session.close",
					{
						sessionId: host.sessionId,
						endpointGeneration: row.endpointGeneration,
						endpointIncarnation: incarnation,
					},
					"concurrent-close-b",
				),
			]);
			for (const response of responses)
				expect(response).toEqual({ ok: true, result: { sessionId: host.sessionId } });
		} finally {
			barrier.mockRestore();
		}
		expect(arrivals).toBe(2);
		const sessionPath = await findSessionTranscript(host.root, host.sessionId);
		if (!sessionPath) throw new Error("Missing session transcript");
		const deleted = await host.broker.handleRequest(
			"session.delete",
			{ sessionId: host.sessionId, sessionPath, cwd: locator.cwd },
			"delete-after-concurrent-close",
		);
		expect(deleted).toEqual({ ok: true, result: { sessionId: host.sessionId } });
	} finally {
		if (hostPid) {
			try {
				realKill(hostPid, "SIGKILL");
			} catch {}
			await waitForProcessAbsent(hostPid).catch(() => undefined);
		}
		await host.cleanup();
	}
}, 30_000);

test("already-exited close cleanup failure does not claim shutdown escalation", async () => {
	const host = await fixture();
	const realKill = process.kill;
	let hostPid = 0;
	try {
		await host.idle();
		const row = await seedBaseFailedCloseRow(host);
		hostPid = row.pid;
		await seedBaseFailedCloseLedger(host.broker, host.sessionId, "exited-cleanup-failure");
		realKill(hostPid, "SIGKILL");
		await waitForProcessAbsent(hostPid);
		await host.broker.stop();
		await host.broker.start();
		const release = spyOn(host.broker.index, "closeTerminalUncertainIfCurrent").mockResolvedValue(false);
		try {
			const closed = await host.broker.handleRequest(
				"session.close",
				{ sessionId: host.sessionId },
				"exited-cleanup-failure",
			);
			expect(closed).toMatchObject({
				ok: false,
				error: { code: "terminal_uncertain" },
			});
			const rendered = JSON.stringify(closed);
			expect(rendered).toContain("already exited");
			expect(rendered).not.toContain("shutdown escalation");
		} finally {
			release.mockRestore();
		}
	} finally {
		if (hostPid) {
			try {
				realKill(hostPid, "SIGKILL");
			} catch {}
			await waitForProcessAbsent(hostPid).catch(() => undefined);
		}
		await host.cleanup();
	}
}, 30_000);

test("a base failed-close uncertain row refuses reused, unreadable, and missing incarnations without signalling", async () => {
	for (const variant of ["reused", "unreadable", "missing"] as const) {
		const host = await fixture();
		const realKill = process.kill;
		const signals: unknown[] = [];
		const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
			if (signal === "SIGTERM" || signal === "SIGKILL") {
				signals.push([candidate, signal]);
				return true;
			}
			return realKill(candidate, signal);
		});
		const signalRoot = spyOn(native.Process.prototype, "signalRoot").mockImplementation(() => {
			signals.push("signalRoot");
			return true;
		});
		let hostPid = 0;
		try {
			await host.idle();
			const row = await seedBaseFailedCloseRow(host, { omitIncarnation: variant === "missing" });
			hostPid = row.pid;
			await seedBaseFailedCloseLedger(host.broker, host.sessionId, `mismatch-${variant}`);
			await host.broker.stop();
			await host.broker.start();
			if (variant === "reused")
				setProcessIncarnationForTest(host.broker, candidate =>
					candidate === hostPid ? "linux:replacement-incarnation" : processIncarnation(candidate),
				);
			if (variant === "unreadable")
				setProcessIncarnationForTest(host.broker, candidate =>
					candidate === hostPid ? undefined : processIncarnation(candidate),
				);
			const response = await host.broker.handleRequest(
				"session.close",
				{ sessionId: host.sessionId },
				`recover-mismatch-${variant}`,
			);
			expect(response).toMatchObject({
				ok: false,
				error: {
					code: "terminal_uncertain",
					message: "Session ownership is uncertain and cannot be closed safely.",
				},
			});
			expect(signals).toEqual([]);
			await host.broker.index.refresh();
			expect(
				host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId),
			).toMatchObject({ terminalUncertain: true });
			const sessionPath = await findSessionTranscript(host.root, host.sessionId);
			if (!sessionPath) throw new Error("Missing session transcript");
			const deleted = await host.broker.handleRequest(
				"session.delete",
				{ sessionId: host.sessionId, sessionPath, cwd: host.root },
				`delete-recover-mismatch-${variant}`,
			);
			expect(deleted).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		} finally {
			setProcessIncarnationForTest(host.broker, undefined);
			kill.mockRestore();
			signalRoot.mockRestore();
			if (hostPid) {
				try {
					realKill(hostPid, "SIGKILL");
				} catch {}
				await waitForProcessAbsent(hostPid).catch(() => undefined);
			}
			await host.cleanup();
		}
	}
}, 45_000);

test("a close retry preserves an uncertain create row and its refusal", async () => {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-uncertain-create-close-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const stateRoot = path.join(root, "state");
	const sessionId = "uncertain-create-close";
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	const broker = new Broker({ agentDir });
	const realKill = process.kill;
	const signals: unknown[] = [];
	const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
		if (signal === "SIGTERM" || signal === "SIGKILL") {
			signals.push([candidate, signal]);
			return true;
		}
		return realKill(candidate, signal);
	});
	const signalRoot = spyOn(native.Process.prototype, "signalRoot").mockImplementation(() => {
		signals.push("signalRoot");
		return true;
	});
	try {
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true });
		const pid = child.pid;
		if (!pid) throw new Error("Missing child pid");
		const incarnation = processIncarnation(pid);
		if (!incarnation) throw new Error("Missing child incarnation");
		await broker.start();
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd, worktreeRoot: null, stateRoot },
			endpointGeneration: 2,
			pid,
			hostIncarnation: incarnation,
			endpointMtimeMs: 1_000_000,
			lifecycleRequestId: "uncertain-create-effect",
		});
		await broker.index.append({
			type: "lifecycle_terminal",
			sessionId,
			locator: { cwd, worktreeRoot: null, stateRoot },
			endpointGeneration: 2,
			pid,
			hostIncarnation: incarnation,
			endpointMtimeMs: 1_000_000,
			lifecycleRequestId: "uncertain-create-effect",
			terminalUncertain: true,
		});
		const createIdentity = "uncertain-create-identity";
		await broker.ledger.begin(createIdentity, "uncertain-create-request", {
			operationKey: "session.create\u0000uncertain-create-key",
			fingerprint: "uncertain-create-fingerprint",
		});
		await broker.ledger.transition(createIdentity, "effect_started", {
			intendedSessionId: sessionId,
			effectMarker: "uncertain-create-effect",
			effectIntent: { sessionId, stateRoot, childOwnershipEstablished: true },
		});
		await broker.ledger.transition(createIdentity, "terminal_uncertain", {
			response: { ok: false, error: { code: "terminal_uncertain", message: "fixture" } },
		});
		await broker.stop();
		await broker.start();
		const response = await broker.handleRequest("session.close", { sessionId }, "retry-uncertain-create");
		expect(response).toMatchObject({
			ok: false,
			error: { code: "terminal_uncertain", message: "Session ownership is uncertain and cannot be closed safely." },
		});
		expect(signals).toEqual([]);
		await broker.index.refresh();
		expect(broker.index.listSessions().sessions.find(session => session.sessionId === sessionId)).toMatchObject({
			terminalUncertain: true,
		});
		const deleted = await broker.handleRequest("session.delete", { sessionId }, "delete-uncertain-create");
		expect(deleted).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
	} finally {
		kill.mockRestore();
		signalRoot.mockRestore();
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop().catch(() => undefined);
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("an uncertain forced stale release or idle-fenced close keeps the existing refusal", async () => {
	for (const scenario of ["forced-stale", "if-idle"] as const) {
		const host = await fixture();
		const realKill = process.kill;
		const signals: unknown[] = [];
		const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
			if (signal === "SIGTERM" || signal === "SIGKILL") {
				signals.push([candidate, signal]);
				return true;
			}
			return realKill(candidate, signal);
		});
		const signalRoot = spyOn(native.Process.prototype, "signalRoot").mockImplementation(() => {
			signals.push("signalRoot");
			return true;
		});
		let hostPid = 0;
		try {
			await host.idle();
			const row = await seedBaseFailedCloseRow(host, { forcedStaleRelease: scenario === "forced-stale" });
			hostPid = row.pid;
			await seedBaseFailedCloseLedger(host.broker, host.sessionId, `unchanged-${scenario}`);
			await host.broker.stop();
			await host.broker.start();
			const response = await host.broker.handleRequest(
				"session.close",
				{ sessionId: host.sessionId, ...(scenario === "if-idle" ? { ifIdle: true } : {}) },
				`recover-unchanged-${scenario}`,
			);
			expect(response).toMatchObject({
				ok: false,
				error: {
					code: "terminal_uncertain",
					message: "Session ownership is uncertain and cannot be closed safely.",
				},
			});
			expect(signals).toEqual([]);
			await host.broker.index.refresh();
			const current = host.broker.index
				.listSessions()
				.sessions.find(session => session.sessionId === host.sessionId);
			expect(current).toMatchObject({ terminalUncertain: true });
			if (scenario === "forced-stale") expect(current?.forcedStaleRelease).toBe(true);
			const sessionPath = await findSessionTranscript(host.root, host.sessionId);
			if (!sessionPath) throw new Error("Missing session transcript");
			const deleted = await host.broker.handleRequest(
				"session.delete",
				{ sessionId: host.sessionId, sessionPath, cwd: host.root },
				`delete-unchanged-${scenario}`,
			);
			expect(deleted).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		} finally {
			kill.mockRestore();
			signalRoot.mockRestore();
			if (hostPid) {
				try {
					realKill(hostPid, "SIGKILL");
				} catch {}
				await waitForProcessAbsent(hostPid).catch(() => undefined);
			}
			await host.cleanup();
		}
	}
}, 45_000);

test("a retired target with a reused pid never signals an unregistered successor marker", async () => {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-retired-pid-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const stateRoot = path.join(root, "state");
	const sessionId = "reused-pid-successor";
	const pid = process.pid;
	const currentIncarnation = processIncarnation(pid);
	if (!currentIncarnation) throw new Error("Missing current process incarnation");
	const retiredIncarnation = "linux:1";
	const broker = new Broker({ agentDir });
	const signals: NodeJS.Signals[] = [];
	try {
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true });
		// Simulate the OS reusing the retired pid: the broker observes the current
		// process incarnation at that pid while the retired row keeps its old one.
		setProcessIncarnationForTest(broker, candidate =>
			candidate === pid ? currentIncarnation : processIncarnation(candidate),
		);
		const endpointGeneration = 3;
		const endpointMtimeMs = 1_000_000;
		const locator = { cwd, worktreeRoot: null, stateRoot };
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator,
			endpointGeneration,
			pid,
			hostIncarnation: retiredIncarnation,
			endpointMtimeMs,
			lifecycleRequestId: "retired-request",
		});
		await broker.index.append({
			type: "host_unregistered",
			sessionId,
			locator,
			endpointGeneration,
			pid,
			hostIncarnation: retiredIncarnation,
			endpointMtimeMs,
			lifecycleRequestId: "retired-request",
		});
		// The resumed successor publishes its marker before its registration is visible.
		await writeEffectMarker(stateRoot, sessionId, {
			pid,
			effectMarker: "successor-request",
			incarnation: currentIncarnation,
		});
		const handleRequest = broker.handleRequest.bind(broker);
		const requestSpy = spyOn(broker, "handleRequest").mockImplementation(async (operation, ...rest) =>
			operation === "session.get_endpoint"
				? { ok: false, error: { code: "resource_gone", message: "session endpoint is gone" } }
				: await handleRequest(operation, ...rest),
		);
		const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
			if (signal === "SIGTERM" || signal === "SIGKILL") {
				if (candidate === pid) signals.push(signal);
				throw new Error("Test blocked process signal");
			}
			return true;
		});
		try {
			await broker.index.refresh();
			const row = broker.index.listSessions().sessions.find(session => session.sessionId === sessionId);
			if (!row) throw new Error("Missing retired row");
			const incarnation = endpointIncarnation(row, sessionId);
			if (!incarnation) throw new Error("Missing endpoint incarnation");
			const response = await broker.handleRequest(
				"session.close",
				{
					sessionId,
					endpointGeneration,
					endpointIncarnation: incarnation,
				},
				"retired-reused-pid",
			);
			expect(signals).toEqual([]);
			expect(response).toMatchObject({ ok: false, error: { code: "close_refused" } });
		} finally {
			kill.mockRestore();
			requestSpy.mockRestore();
		}
	} finally {
		setProcessIncarnationForTest(broker, undefined);
		await broker.stop().catch(() => undefined);
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("a row without a lifecycle request id signals when its pinned incarnation and marker match the live process", async () => {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-marker-signal-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const stateRoot = path.join(root, "state");
	const sessionId = "legacy-marker-signal";
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	const broker = new Broker({ agentDir });
	try {
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true });
		const pid = child.pid;
		if (!pid) throw new Error("Missing child pid");
		const incarnation = processIncarnation(pid);
		if (!incarnation) throw new Error("Missing child process incarnation");
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd, worktreeRoot: null, stateRoot },
			endpointGeneration: 2,
			pid,
			hostIncarnation: incarnation,
			endpointMtimeMs: 1_000_000,
		});
		await writeEffectMarker(stateRoot, sessionId, {
			pid,
			effectMarker: "legacy-marker",
			incarnation,
		});
		const handleRequest = broker.handleRequest.bind(broker);
		const requestSpy = spyOn(broker, "handleRequest").mockImplementation(async (operation, ...rest) =>
			operation === "session.get_endpoint"
				? { ok: false, error: { code: "resource_gone", message: "session endpoint is gone" } }
				: await handleRequest(operation, ...rest),
		);
		const realKill = process.kill;
		const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
			if (process.platform !== "darwin" && (signal === "SIGTERM" || signal === "SIGKILL"))
				throw new Error("Test requires identity-bound signal delivery");
			return realKill(candidate, signal);
		});
		const signalRoot = spyOn(native.Process.prototype, "signalRoot");
		try {
			const response = await broker.handleRequest("session.close", { sessionId }, "legacy-marker-signal");
			expect(response).toMatchObject({
				ok: true,
				result: { sessionId, note: expect.stringContaining("sent SIGTERM") },
			});
			if (process.platform !== "darwin") expect(signalRoot).toHaveBeenCalled();
		} finally {
			signalRoot.mockRestore();
			kill.mockRestore();
			requestSpy.mockRestore();
		}
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop().catch(() => undefined);
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("a retired row without a lifecycle request id refuses a successor marker after PID reuse", async () => {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-reused-pid-marker-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const stateRoot = path.join(root, "state");
	const sessionId = "reused-pid-without-request";
	const pid = process.pid;
	const currentIncarnation = processIncarnation(pid);
	if (!currentIncarnation) throw new Error("Missing current process incarnation");
	const retiredIncarnation = "linux:1";
	const broker = new Broker({ agentDir });
	const signals: NodeJS.Signals[] = [];
	try {
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true });
		const locator = { cwd, worktreeRoot: null, stateRoot };
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator,
			endpointGeneration: 3,
			pid,
			hostIncarnation: retiredIncarnation,
			endpointMtimeMs: 1_000_000,
		});
		await broker.index.append({
			type: "host_unregistered",
			sessionId,
			locator,
			endpointGeneration: 3,
			pid,
			hostIncarnation: retiredIncarnation,
			endpointMtimeMs: 1_000_000,
		});
		await writeEffectMarker(stateRoot, sessionId, {
			pid,
			effectMarker: "successor-marker",
			incarnation: currentIncarnation,
		});
		const handleRequest = broker.handleRequest.bind(broker);
		const requestSpy = spyOn(broker, "handleRequest").mockImplementation(async (operation, ...rest) =>
			operation === "session.get_endpoint"
				? { ok: false, error: { code: "resource_gone", message: "session endpoint is gone" } }
				: await handleRequest(operation, ...rest),
		);
		const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
			if (signal === "SIGTERM" || signal === "SIGKILL") {
				if (candidate === pid) signals.push(signal);
				throw new Error("Test blocked process signal");
			}
			return true;
		});
		try {
			const response = await broker.handleRequest("session.close", { sessionId }, "reused-pid-without-request");
			expect(signals).toEqual([]);
			expect(response).toMatchObject({ ok: false, error: { code: "close_refused" } });
		} finally {
			kill.mockRestore();
			requestSpy.mockRestore();
		}
	} finally {
		await broker.stop().catch(() => undefined);
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

test("a retired row without a lifecycle request id or pinned incarnation refuses its marker", async () => {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-unpinned-marker-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const stateRoot = path.join(root, "state");
	const sessionId = "unpinned-without-request";
	const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
		stdio: ["ignore", "ignore", "ignore"],
	});
	const broker = new Broker({ agentDir });
	const signals: NodeJS.Signals[] = [];
	try {
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true });
		const pid = child.pid;
		if (!pid) throw new Error("Missing child pid");
		const currentIncarnation = processIncarnation(pid);
		if (!currentIncarnation) throw new Error("Missing child process incarnation");
		const locator = { cwd, worktreeRoot: null, stateRoot };
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator,
			endpointGeneration: 3,
			pid,
			endpointMtimeMs: 1_000_000,
		});
		await broker.index.append({
			type: "host_unregistered",
			sessionId,
			locator,
			endpointGeneration: 3,
			pid,
			endpointMtimeMs: 1_000_000,
		});
		await writeEffectMarker(stateRoot, sessionId, {
			pid,
			effectMarker: "successor-marker",
			incarnation: currentIncarnation,
		});
		const handleRequest = broker.handleRequest.bind(broker);
		const requestSpy = spyOn(broker, "handleRequest").mockImplementation(async (operation, ...rest) =>
			operation === "session.get_endpoint"
				? { ok: false, error: { code: "resource_gone", message: "session endpoint is gone" } }
				: await handleRequest(operation, ...rest),
		);
		const kill = spyOn(process, "kill").mockImplementation((candidate, signal) => {
			if (signal === "SIGTERM" || signal === "SIGKILL") {
				if (candidate === pid) signals.push(signal);
				throw new Error("Test blocked process signal");
			}
			return true;
		});
		try {
			const response = await broker.handleRequest("session.close", { sessionId }, "unpinned-without-request");
			expect(signals).toEqual([]);
			expect(response).toMatchObject({ ok: false, error: { code: "close_refused" } });
		} finally {
			kill.mockRestore();
			requestSpy.mockRestore();
		}
	} finally {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
		await broker.stop().catch(() => undefined);
		await fs.rm(root, { recursive: true, force: true });
	}
}, 20_000);

async function runIncarnationChangeDuringMarkerRead(signal: "SIGTERM" | "SIGKILL"): Promise<void> {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, `.tmp-incarnation-race-${signal.toLowerCase()}-`));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "workspace");
	const stateRoot = path.join(root, "state");
	const sessionId = `incarnation-race-${signal.toLowerCase()}`;
	const pid = process.pid;
	const realProcessIncarnation = processIncarnationModule.processIncarnation;
	const originalIncarnation = realProcessIncarnation(pid);
	if (!originalIncarnation) throw new Error("Missing current process incarnation");
	const replacementIncarnation = "linux:replacement-incarnation";
	const markerPath = path.join(stateRoot, "sdk", `${sessionId}.lifecycle.json`);
	let sampledIncarnation = originalIncarnation;
	let markerReads = 0;
	const flipOnMarkerRead = signal === "SIGTERM" ? 2 : 4;
	const signals: NodeJS.Signals[] = [];
	const broker = new Broker({ agentDir });
	const realProcessKill = process.kill;
	try {
		await fs.mkdir(cwd, { recursive: true });
		await fs.mkdir(path.join(stateRoot, "sdk"), { recursive: true });
		await broker.index.append({
			type: "host_registered",
			sessionId,
			locator: { cwd, worktreeRoot: null, stateRoot },
			endpointGeneration: 4,
			pid,
			hostIncarnation: originalIncarnation,
			endpointMtimeMs: 1_000_000,
			lifecycleRequestId: "incarnation-race-request",
		});
		await writeEffectMarker(stateRoot, sessionId, {
			pid,
			effectMarker: "incarnation-race-request",
			incarnation: originalIncarnation,
		});
		const incarnationSpy = spyOn(processIncarnationModule, "processIncarnation").mockImplementation(candidate =>
			candidate === pid ? sampledIncarnation : realProcessIncarnation(candidate),
		);
		const realOpenSync = fsSync.openSync;
		const openSpy = spyOn(fsSync, "openSync").mockImplementation((file, ...rest) => {
			const descriptor = realOpenSync(file, ...rest);
			if (typeof file === "string" && path.resolve(file) === markerPath) {
				markerReads += 1;
				if (markerReads === flipOnMarkerRead) sampledIncarnation = replacementIncarnation;
			}
			return descriptor;
		});
		const handleRequest = broker.handleRequest.bind(broker);
		const requestSpy = spyOn(broker, "handleRequest").mockImplementation(async (operation, ...rest) =>
			operation === "session.get_endpoint"
				? { ok: false, error: { code: "resource_gone", message: "session endpoint is gone" } }
				: await handleRequest(operation, ...rest),
		);
		const kill = spyOn(process, "kill").mockImplementation((candidate, delivered) => {
			if (candidate === pid && (delivered === "SIGTERM" || delivered === "SIGKILL")) {
				if (process.platform !== "darwin") throw new Error("Test requires identity-bound signal delivery");
				signals.push(delivered);
				return true;
			}
			return realProcessKill(candidate, delivered);
		});
		let signalRootCalls = 0;
		const signalRootSpy = spyOn(native.Process.prototype, "signalRoot").mockImplementation((delivered: number) => {
			signalRootCalls += 1;
			if (delivered === os.constants.signals.SIGTERM) signals.push("SIGTERM");
			else if (delivered === os.constants.signals.SIGKILL) signals.push("SIGKILL");
			return true;
		});
		try {
			const response = await broker.handleRequest("session.close", { sessionId }, `incarnation-race-${signal}`);
			if (signal === "SIGTERM") {
				expect(signals).toEqual([]);
				expect(response).toMatchObject({ ok: false, error: { code: "close_refused" } });
			} else {
				expect(signals).toEqual(["SIGTERM"]);
				expect(response).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
			}
			if (process.platform !== "darwin") expect(signalRootCalls).toBe(signal === "SIGTERM" ? 0 : 1);
		} finally {
			signalRootSpy.mockRestore();
			kill.mockRestore();
			requestSpy.mockRestore();
			openSpy.mockRestore();
			incarnationSpy.mockRestore();
		}
	} finally {
		await broker.stop().catch(() => undefined);
		await fs.rm(root, { recursive: true, force: true });
	}
}

test("an incarnation change during SIGTERM marker proof sends no terminating signal", async () => {
	await runIncarnationChangeDuringMarkerRead("SIGTERM");
}, 20_000);

test("an incarnation change during SIGKILL marker proof sends no escalation signal", async () => {
	await runIncarnationChangeDuringMarkerRead("SIGKILL");
}, 20_000);

test("a retired close refuses escalation when a successor lifecycle marker is valid only for the current PID owner", async () => {
	const host = await fixture();
	const fenceIncarnation = processIncarnation(process.pid);
	const fence = {
		sessionId: host.sessionId,
		locator: { cwd: host.root, worktreeRoot: null, stateRoot: host.agentDir },
		endpointGeneration: 0,
		pid: process.pid,
		...(fenceIncarnation === undefined ? {} : { processIncarnation: fenceIncarnation }),
	};
	let listSpy: Mock<typeof host.broker.index.listSessions> | undefined;
	let identitiesSpy: Mock<typeof host.broker.index.listSessionIdentities> | undefined;
	const kill = spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill);
	try {
		await host.idle();
		await host.state("slow-close");
		await host.broker.index.refresh();
		const rawRow = host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId);
		if (!rawRow) throw new Error("Missing indexed row");
		expect(rawRow.hostIncarnation).toBeString();
		const markerPath = path.join(rawRow.locator.stateRoot, "sdk", `${host.sessionId}.lifecycle.json`);
		const originalMarker = (await Bun.file(markerPath).json()) as {
			pid?: number;
			effectMarker?: string;
			incarnation?: string;
		};
		expect(originalMarker).toMatchObject({
			pid: rawRow.pid,
			effectMarker: rawRow.lifecycleRequestId,
			incarnation: rawRow.hostIncarnation,
		});
		// Broker-launched lifecycle authority is carried by hostIncarnation. Remove any
		// processIncarnation from the simulated row so only the effective host identity
		// remains; with PID reuse the current owner's incarnation differs from the
		// retired host's.
		const retiredIncarnation = "linux:retired-incarnation";
		const listSessions = host.broker.index.listSessions.bind(host.broker.index);
		const listSessionIdentities = host.broker.index.listSessionIdentities.bind(host.broker.index);
		const retiredRowShape = (rows: IndexedSession[]): IndexedSession[] =>
			rows.map(row => {
				if (row.sessionId !== host.sessionId) return row;
				const { processIncarnation: _ignored, ...rest } = row;
				return { ...rest, hostIncarnation: retiredIncarnation };
			});
		listSpy = spyOn(host.broker.index, "listSessions").mockImplementation(() => {
			const listed = listSessions();
			return { ...listed, sessions: retiredRowShape(listed.sessions) };
		});
		identitiesSpy = spyOn(host.broker.index, "listSessionIdentities").mockImplementation((probed, ids) =>
			retiredRowShape(listSessionIdentities(probed, ids)),
		);
		const row = host.broker.index.listSessions().sessions.find(session => session.sessionId === host.sessionId);
		if (!row) throw new Error("Missing retired indexed row");
		const incarnation = endpointIncarnation(row, host.sessionId);
		if (!incarnation) throw new Error("Missing endpoint incarnation");
		expect(row.hostIncarnation).toBe(retiredIncarnation);
		expect(row.processIncarnation).toBeUndefined();
		await host.broker.index.append({ type: "host_registered", ...fence });
		const closePromise = host.broker.handleRequest(
			"session.close",
			{
				sessionId: host.sessionId,
				ifIdle: true,
				endpointGeneration: row.endpointGeneration,
				endpointIncarnation: incarnation,
			},
			"pid-reuse",
		);
		await waitFor(async () => {
			await host.broker.index.refresh();
			const registration = host.broker.index.findHostRegistration(
				host.sessionId,
				row.endpointGeneration,
				row.pid,
				row.lifecycleRequestId,
			);
			if (!registration || !host.broker.index.hostUnregisteredAfter(registration)) return undefined;
			try {
				await fs.access(path.join(row.locator.stateRoot, "sdk", `${host.sessionId}.json`));
				return undefined;
			} catch {
				return true;
			}
		}, "retired host endpoint removal");
		// A concurrent resume publishes its replacement marker before its registration is
		// visible; with PID reuse it validates only against the current PID owner.
		const currentIncarnation = processIncarnation(row.pid);
		if (!currentIncarnation) throw new Error("Missing current process incarnation");
		expect(currentIncarnation).not.toBe(retiredIncarnation);
		await Bun.write(
			markerPath,
			JSON.stringify({
				pid: row.pid,
				effectMarker: "successor-lifecycle-request",
				incarnation: currentIncarnation,
			}),
		);
		expect(await closePromise).toMatchObject({ ok: false, error: { code: "terminal_uncertain" } });
		expect(terminatingSignals(kill)).toEqual([]);
	} finally {
		kill.mockRestore();
		identitiesSpy?.mockRestore();
		listSpy?.mockRestore();
		await host.broker.index.append({ type: "host_unregistered", ...fence }).catch(() => undefined);
		await host.cleanup();
	}
}, 20_000);

test("endpoint_stale stays terminal for its key while a new key can close the idle host", async () => {
	const host = await fixture();
	const handleRequest = host.broker.handleRequest.bind(host.broker);
	const requestSpy = spyOn(host.broker, "handleRequest").mockImplementation(async (operation, input, key) =>
		operation === "session.get_endpoint"
			? { ok: false, error: { code: "endpoint_stale", message: "session endpoint is stale" } }
			: await handleRequest(operation, input, key),
	);
	try {
		await host.idle();
		expect(await host.close(true, "stale")).toMatchObject({ ok: false, error: { code: "endpoint_stale" } });
		requestSpy.mockRestore();
		// Unlike busy, the stale refusal is not compacted: the same key replays it against a closable host.
		expect(await host.close(true, "stale")).toMatchObject({ ok: false, error: { code: "endpoint_stale" } });
		expect(await host.client.query("context.get")).toMatchObject({ ok: true });
		expect(await host.close(true, "fresh")).toMatchObject({ ok: true, result: { sessionId: host.sessionId } });
	} finally {
		requestSpy.mockRestore();
		await host.cleanup();
	}
}, 30_000);

test("notification runtime tears down an accepted close whose response write is rejected", async () => {
	const host = await fixture();
	try {
		await host.idle();
		await host.state("reject-close");
		expect(await host.close()).toMatchObject({ ok: false });
		expect(await Bun.file(path.join(host.root, "close-response-rejected.json")).json()).toEqual({ accepted: true });
		await waitFor(
			async () =>
				await host.state().then(
					() => undefined,
					() => true,
				),
			"accepted host shutdown despite failed write",
		);
		expect(await host.broker.handleRequest("session.get_endpoint", { sessionId: host.sessionId })).toMatchObject({
			ok: false,
		});
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("the source CLI forwards --if-idle and exposes a real broker busy refusal", async () => {
	const host = await fixture();
	const closeCli = async () => {
		const child = Bun.spawn(
			[
				process.execPath,
				"run",
				path.join(import.meta.dirname, "../src/cli.ts"),
				"sdk",
				"session",
				"close",
				host.sessionId,
				"--if-idle",
				"--json",
				"--agent-dir",
				host.agentDir,
			],
			{
				cwd: host.root,
				env: { ...process.env, HOME: host.root, GJC_AGENT_DIR: host.agentDir, GJC_CODING_AGENT_DIR: host.agentDir },
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return { code, response: JSON.parse(stdout), stderr };
	};
	try {
		await host.client.control("turn.prompt", { text: "hold" });
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "running provider");
		expect(await closeCli()).toMatchObject({
			code: 1,
			response: { ok: false, error: { code: "busy", outcomeCertainty: "not-applied", retryability: "yes" } },
			stderr: "",
		});
		await host.state("release");
		await host.idle();
		expect(await closeCli()).toMatchObject({
			code: 0,
			response: { ok: true, result: { sessionId: host.sessionId } },
			stderr: "",
		});
	} finally {
		await host.cleanup();
	}
}, 30_000);

test("spawn child busy refusal preserves authority, then idle close retires it without substrate signalling", async () => {
	const host = await fixture(true);
	try {
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "spawn seed turn");
		const claims = async () => {
			const store = new SpawnAuthorityStore(host.agentDir, await getBrokerIdentityKey(host.agentDir));
			await store.open();
			return store.claims();
		};
		const before = (await claims()).find(claim => claim.childId === host.sessionId)!;
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "busy" } });
		expect((await claims()).find(claim => claim.childId === host.sessionId)).toEqual(before);
		expect(host.substrateClose).not.toHaveBeenCalled();
		await host.state("release");
		await host.idle();
		expect(await host.close()).toMatchObject({ ok: true });
		expect((await claims()).find(claim => claim.childId === host.sessionId)).toMatchObject({ state: "closed" });
		const store = new SpawnAuthorityStore(host.agentDir, await getBrokerIdentityKey(host.agentDir));
		await store.open();
		expect(store.authority(before.lifecycleIdentity)).toMatchObject({ closeState: "closed" });
		expect(host.substrateClose).not.toHaveBeenCalled();
		const created = await host.broker.handleRequest(
			"session.create",
			{ cwd: host.root, env: { ANTHROPIC_API_KEY: "fixture-key" } },
			"after-spawn-close",
		);
		expect(created).toMatchObject({ ok: true });
		if (created.ok) {
			const { sessionId } = created.result as { sessionId: string };
			expect(await host.broker.handleRequest("session.close", { sessionId }, "close-after-spawn")).toMatchObject({
				ok: true,
			});
		}
	} finally {
		await host.cleanup();
	}
}, 30_000);

for (const mismatch of [false, true]) {
	test(`managed child idle close settles only the exactly exited owner (mismatch=${mismatch})`, async () => {
		const host = await fixture(true, true, mismatch);
		try {
			await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "managed seed turn");
			expect(await host.close()).toMatchObject({ ok: false, error: { code: "busy" } });
			expect(host.substrateClose).not.toHaveBeenCalled();
			await host.state("release");
			await host.idle();
			expect(await host.close()).toMatchObject(
				mismatch ? { ok: false, error: { code: "terminal_uncertain" } } : { ok: true },
			);
			const store = new SpawnAuthorityStore(host.agentDir, await getBrokerIdentityKey(host.agentDir));
			await store.open();
			const claim = store.claims().find(row => row.childId === host.sessionId)!;
			expect(store.authority(claim.lifecycleIdentity)).toMatchObject({
				closeState: mismatch ? "uncertain" : "closed",
			});
			if (!mismatch) expect(claim.state).toBe("closed");
			expect(host.substrateClose).not.toHaveBeenCalled();
		} finally {
			await host.cleanup();
		}
	}, 30_000);
}

for (const closeFailure of ["gone", "throws"] as const) {
	test(`managed idle cleanup reconciles verify-to-gone race when close ${closeFailure}`, async () => {
		const host = await fixture(true, true);
		let verifySpy: Mock<typeof host.provider.verify> | undefined;
		try {
			await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "managed seed turn");
			await host.state("release");
			await host.idle();
			const originalVerify = host.provider.verify.bind(host.provider);
			let emittedVerifiedBeforeGone = false;
			verifySpy = spyOn(host.provider, "verify").mockImplementation(async proof => {
				const verdict = await originalVerify(proof);
				if (verdict === "gone" && !emittedVerifiedBeforeGone) {
					emittedVerifiedBeforeGone = true;
					return "verified";
				}
				return verdict;
			});
			if (closeFailure === "throws") {
				host.substrateClose.mockImplementation(async proof => {
					const result = await host.originalSubstrateClose(proof);
					if (!result.ok && result.code === "substrate_gone") throw new Error("owner exited during close");
					return result;
				});
			}
			expect(await host.close()).toMatchObject({ ok: true });
			expect(emittedVerifiedBeforeGone).toBe(true);
			expect(host.substrateClose).toHaveBeenCalledTimes(1);
			const store = new SpawnAuthorityStore(host.agentDir, await getBrokerIdentityKey(host.agentDir));
			await store.open();
			const claim = store.claims().find(row => row.childId === host.sessionId)!;
			expect(claim.state).toBe("closed");
			expect(store.authority(claim.lifecycleIdentity)).toMatchObject({ closeState: "closed" });
		} finally {
			verifySpy?.mockRestore();
			await host.cleanup();
		}
	}, 30_000);
}

test("gone managed substrate cannot settle a complete host pin with a different incarnation", async () => {
	const host = await fixture(true, true);
	const originalAuthority = SpawnAuthorityStore.prototype.authority;
	let changedPin = false;
	const authoritySpy = spyOn(SpawnAuthorityStore.prototype, "authority").mockImplementation(function (
		this: SpawnAuthorityStore,
		identity,
	) {
		const authority = originalAuthority.call(this, identity);
		if (authority?.childId !== host.sessionId) return authority;
		changedPin = true;
		return { ...authority, endpointIncarnation: "different-host-incarnation" };
	});
	try {
		await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "managed seed turn");
		await host.state("release");
		await host.idle();
		expect(await host.close()).toMatchObject({ ok: false, error: { code: "close_refused" } });
		expect(changedPin).toBe(true);
		const store = new SpawnAuthorityStore(host.agentDir, await getBrokerIdentityKey(host.agentDir));
		await store.open();
		const claim = store.claims().find(row => row.childId === host.sessionId)!;
		expect(claim.state).not.toBe("closed");
		expect(store.authority(claim.lifecycleIdentity)?.closeState).not.toBe("closed");
	} finally {
		authoritySpy.mockRestore();
		await host.cleanup();
	}
}, 30_000);

for (const recheck of ["mismatch", "throws"] as const) {
	test(`managed idle cleanup refuses an unproven post-close recheck (${recheck})`, async () => {
		const host = await fixture(true, true);
		const originalVerify = host.provider.verify.bind(host.provider);
		let emittedVerifiedBeforeGone = false;
		let rechecked = false;
		const verifySpy = spyOn(host.provider, "verify").mockImplementation(async proof => {
			const verdict = await originalVerify(proof);
			if (verdict !== "gone") return verdict;
			if (!emittedVerifiedBeforeGone) {
				emittedVerifiedBeforeGone = true;
				return "verified";
			}
			rechecked = true;
			if (recheck === "throws") throw new Error("cannot prove managed owner identity");
			return "mismatch";
		});
		try {
			await waitFor(async () => ((await host.state()).turnEntered ? true : undefined), "managed seed turn");
			await host.state("release");
			await host.idle();
			expect(await host.close()).toMatchObject({ ok: false, error: { code: "close_refused" } });
			expect(rechecked).toBe(true);
			const store = new SpawnAuthorityStore(host.agentDir, await getBrokerIdentityKey(host.agentDir));
			await store.open();
			const claim = store.claims().find(row => row.childId === host.sessionId)!;
			expect(claim.state).not.toBe("closed");
			expect(store.authority(claim.lifecycleIdentity)?.closeState).not.toBe("closed");
		} finally {
			verifySpy.mockRestore();
			await host.cleanup();
		}
	}, 30_000);
}
