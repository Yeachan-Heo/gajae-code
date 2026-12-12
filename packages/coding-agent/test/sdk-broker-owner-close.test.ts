/**
 * A Broker close of a session whose in-process owner answers it in place (an application
 * embedding the SDK, serving several sessions from one process): the Broker reaches the
 * owner only through the session's endpoint and never signals the process. The owner's
 * process is a separate child here, so a signal sent to the row's pid would end it.
 */
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Broker } from "../src/sdk/broker/broker";
import { readBrokerDiscovery } from "../src/sdk/broker/discovery";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import {
	publishableRuntimeCloseCapability,
	publishedRuntimeCloseCapability,
	registerOwnerRoutedSession,
} from "../src/sdk/broker/runtime-close-capability";
import {
	BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD,
	hasBrokerLifecycleCloseCapability,
	hasBrokerRuntimeCloseCapability,
} from "../src/sdk/host/control/runtime-gate";

const LEGACY_BROKER_ENV = "GJC_SDK_TEST_BROKER_WITHOUT_OWNER_CLOSE";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	delete process.env[LEGACY_BROKER_ENV];
	while (cleanups.length) await cleanups.pop()?.();
});

async function tempAgentDir(prefix: string): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

/** The owner's process: a separate child, alive until the test ends unless something signals it. */
function spawnOwnerProcess() {
	const child = Bun.spawn(["sleep", "120"], { stdio: ["ignore", "ignore", "ignore"] });
	cleanups.push(async () => {
		child.kill("SIGKILL");
		await child.exited;
	});
	return child;
}

/** Whether the child is still running a moment after the close was answered. */
async function stillAlive(child: Bun.Subprocess): Promise<boolean> {
	await Promise.race([child.exited, Bun.sleep(300)]);
	// A signalled child has no exit code, only a signal code.
	return child.exitCode === null && child.signalCode === null;
}

type OwnerRowOptions = {
	/** The close marker the row carries, as the owner's process published it. */
	closeCapability?: string;
	/** The durable process identity a signal would be verified against. */
	withProcessIncarnation: boolean;
};

/** A broker, the owner's process, and a fake endpoint for one session that process registered. */
async function ownerRow(
	sessionId: string,
	options: OwnerRowOptions,
	answer: (frame: Record<string, unknown>) => Record<string, unknown>,
) {
	const dir = await tempAgentDir("gjc-owner-close-");
	const owner = spawnOwnerProcess();
	const stateRoot = path.join(dir, ".gjc", "state");
	const endpointPath = path.join(stateRoot, "sdk", `${sessionId}.json`);
	const broker = new Broker({ agentDir: dir });
	const requests: Array<Record<string, unknown>> = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, httpServer) {
			if (httpServer.upgrade(request)) return;
			return new Response("WebSocket required", { status: 426 });
		},
		websocket: {
			open(ws) {
				ws.send(JSON.stringify({ type: "hello" }));
			},
			message(ws, message) {
				const frame = JSON.parse(String(message)) as Record<string, unknown>;
				requests.push(frame);
				if (typeof frame.id === "string") ws.send(JSON.stringify({ id: frame.id, ...answer(frame) }));
			},
		},
	});
	await broker.start();
	cleanups.push(async () => {
		server.stop(true);
		await broker.stop();
	});
	await fs.mkdir(path.dirname(endpointPath), { recursive: true });
	await fs.writeFile(
		endpointPath,
		JSON.stringify({ sessionId, pid: owner.pid, url: `ws://127.0.0.1:${server.port}`, token: "owner-token" }),
	);
	const locator = { cwd: dir, worktreeRoot: null, stateRoot };
	const incarnation = processIncarnation(owner.pid);
	if (incarnation === undefined) throw new Error("the owner's process incarnation is unreadable");
	const row = await broker.index.append({
		type: "host_registered",
		sessionId,
		locator,
		endpointGeneration: 1,
		pid: owner.pid,
		hostIncarnation: incarnation,
		...(options.withProcessIncarnation ? { processIncarnation: incarnation } : {}),
		...(options.closeCapability === undefined ? {} : { closeCapability: options.closeCapability }),
		endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
	});
	await broker.index.append({
		type: "host_heartbeat",
		sessionId,
		locator,
		endpointGeneration: 1,
		pid: owner.pid,
		hostIncarnation: incarnation,
	});
	/** The owner lets go of the session: it unregisters and removes its endpoint. */
	const letGo = async () => {
		await broker.index.unregisterIfCurrent(row);
		await fs.rm(endpointPath, { force: true });
	};
	return { broker, owner, row, requests, server, letGo };
}

/** The marker an owner-routed session of this process publishes. */
function ownerMarker(sessionId: string): string {
	const unregister = registerOwnerRoutedSession(() => sessionId);
	cleanups.push(async () => unregister());
	const marker = publishableRuntimeCloseCapability(sessionId);
	if (marker === undefined) throw new Error("an owner-routed session publishes a close marker");
	return marker;
}

test("only a registered session's own row carries the close marker, and that row carries no process incarnation", async () => {
	const dir = await tempAgentDir("gjc-owner-close-self-");
	const broker = new Broker({ agentDir: dir });
	await broker.start();
	cleanups.push(() => broker.stop());
	ownerMarker("owner-self");
	const stateRoot = path.join(dir, ".gjc", "state");
	const locator = { cwd: dir, worktreeRoot: null, stateRoot };
	const register = (sessionId: string) =>
		broker.index.append({
			type: "host_registered",
			sessionId,
			locator,
			endpointGeneration: 1,
			pid: process.pid,
			processIncarnation: processIncarnation(process.pid),
		});
	const routed = await register("owner-self");
	expect(routed.closeCapability).toMatch(/^[A-Za-z0-9_-]{43}$/u);
	expect(routed.closeCapability).toBe(publishedRuntimeCloseCapability());
	// No broker, of any version, can verify this process from the row to signal it.
	expect(routed.processIncarnation).toBeUndefined();
	// Its liveness still reads the host's own incarnation.
	expect(routed.hostIncarnation).toBe(processIncarnation(process.pid));
	// Another session of the same process, whose owner registered nothing, keeps the plain row.
	const plain = await register("not-owner-routed");
	expect(plain.closeCapability).toBeUndefined();
	expect(plain.processIncarnation).toBe(processIncarnation(process.pid));
	const listed = await broker.handleRequest("session.list", {}, "owner-list-key");
	expect(listed).toMatchObject({ ok: true });
	expect(JSON.stringify(listed)).toContain("owner-self");
	expect(JSON.stringify(listed)).not.toContain(routed.closeCapability!);
});

test("the marker passes the owner's close gate but never the lifecycle host's idle-close gate", () => {
	const marker = ownerMarker("owner-gate");
	const input = { [BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD]: marker, ifIdle: true };
	expect(hasBrokerRuntimeCloseCapability(input)).toBe(true);
	expect(hasBrokerLifecycleCloseCapability(input)).toBe(false);
});

test("a Broker close reaches the owner through the endpoint with the marker, and completes once it lets go", async () => {
	let letGo: (() => Promise<void>) | undefined;
	const marker = ownerMarker("owner-close");
	const h = await ownerRow("owner-close", { closeCapability: marker, withProcessIncarnation: true }, () => {
		// The owner commits the close, then lets go of the session (it keeps running).
		setTimeout(() => void letGo?.(), 50);
		return { ok: true, result: { closing: true } };
	});
	letGo = h.letGo;
	const closed = await h.broker.handleRequest("session.close", { sessionId: "owner-close" }, "owner-close-key");
	expect(closed.ok).toBe(true);
	const close = h.requests.find(frame => frame.operation === "session.close");
	expect(close?.input).toMatchObject({ [BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD]: marker });
	expect(await stillAlive(h.owner)).toBe(true);
});

test("an owner that refuses an idle close as busy is answered busy, and its process is not signalled", async () => {
	const h = await ownerRow(
		"owner-busy",
		{ closeCapability: ownerMarker("owner-busy"), withProcessIncarnation: true },
		() => ({ ok: false, error: { code: "busy", message: "Session is not idle." } }),
	);
	const refused = await h.broker.handleRequest(
		"session.close",
		{ sessionId: "owner-busy", ifIdle: true },
		"owner-busy-key",
	);
	expect(refused).toMatchObject({ ok: false, error: { code: "busy" } });
	expect(await stillAlive(h.owner)).toBe(true);
});

test("an endpoint that cannot take the close is refused, and its process is not signalled even with a verifiable identity", async () => {
	const h = await ownerRow(
		"owner-unreachable",
		{ closeCapability: ownerMarker("owner-unreachable"), withProcessIncarnation: true },
		() => ({ ok: false, error: { code: "operation_prohibited", message: "no owner" } }),
	);
	const refused = await h.broker.handleRequest("session.close", { sessionId: "owner-unreachable" }, "owner-gone-key");
	expect(refused).toMatchObject({ ok: false, error: { code: "close_refused" } });
	expect(await stillAlive(h.owner)).toBe(true);
});

test("an endpoint that is gone (its server stopped) is refused too, and its process is not signalled", async () => {
	const h = await ownerRow(
		"owner-dead",
		{ closeCapability: ownerMarker("owner-dead"), withProcessIncarnation: true },
		() => ({ ok: true, result: { closing: true } }),
	);
	h.server.stop(true);
	const refused = await h.broker.handleRequest("session.close", { sessionId: "owner-dead" }, "owner-dead-key");
	expect(refused).toMatchObject({ ok: false, error: { code: "close_refused" } });
	expect(await stillAlive(h.owner)).toBe(true);
});

test("an owner that accepts but never lets go is refused after the bounded wait, without escalation", async () => {
	const h = await ownerRow(
		"owner-stuck",
		{ closeCapability: ownerMarker("owner-stuck"), withProcessIncarnation: true },
		() => ({ ok: true, result: { closing: true } }),
	);
	const refused = await h.broker.handleRequest("session.close", { sessionId: "owner-stuck" }, "owner-stuck-key");
	expect(refused).toMatchObject({ ok: false, error: { code: "close_refused" } });
	expect(await stillAlive(h.owner)).toBe(true);
}, 20_000);

test("a broker that predates the marker refuses the close of an owner's row as published, and signals nothing", async () => {
	process.env[LEGACY_BROKER_ENV] = "1";
	const h = await ownerRow(
		"owner-legacy",
		// As the owner's process publishes it: the marker, and no process incarnation.
		{ closeCapability: ownerMarker("owner-legacy"), withProcessIncarnation: false },
		() => ({ ok: true, result: { closing: true } }),
	);
	const refused = await h.broker.handleRequest("session.close", { sessionId: "owner-legacy" }, "owner-legacy-key");
	expect(refused).toMatchObject({ ok: false, error: { code: "close_refused" } });
	expect(h.requests.some(frame => frame.operation === "session.close")).toBe(false);
	expect(await stillAlive(h.owner)).toBe(true);
});

test("the same broker does signal a row that carries the process incarnation (why the owner's row omits it)", async () => {
	process.env[LEGACY_BROKER_ENV] = "1";
	const h = await ownerRow(
		"owner-legacy-identity",
		{ closeCapability: ownerMarker("owner-legacy-identity"), withProcessIncarnation: true },
		() => ({ ok: true, result: { closing: true } }),
	);
	const answer = await h.broker.handleRequest(
		"session.close",
		{ sessionId: "owner-legacy-identity" },
		"owner-legacy-identity-key",
	);
	expect(answer).toMatchObject({ ok: true, result: { note: expect.stringContaining("sent SIGTERM") } });
	expect(await stillAlive(h.owner)).toBe(false);
	expect(h.owner.signalCode).toBe("SIGTERM");
}, 20_000);

test("a broker advertises owner-routed close in its discovery; one that predates it does not", async () => {
	for (const predates of [false, true]) {
		const dir = await tempAgentDir("gjc-owner-close-cap-");
		if (predates) process.env[LEGACY_BROKER_ENV] = "1";
		const broker = new Broker({ agentDir: dir });
		try {
			await broker.start();
			expect((await readBrokerDiscovery(dir))?.ownerSessionClose).toBe(predates ? undefined : 1);
		} finally {
			delete process.env[LEGACY_BROKER_ENV];
			await broker.stop();
		}
	}
});
