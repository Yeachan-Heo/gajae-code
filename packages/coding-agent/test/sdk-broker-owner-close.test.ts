/**
 * A Broker close of a session whose in-process owner answers it in place (an application
 * embedding the SDK, serving several sessions from one process): the Broker reaches the
 * owner only through the session's endpoint and never signals the process. This test
 * process plays the owner, so a signal sent to the row's pid would end the test itself.
 */
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Broker } from "../src/sdk/broker/broker";
import { readBrokerDiscovery } from "../src/sdk/broker/discovery";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import {
	enableOwnerRoutedSessionClose,
	publishedRuntimeCloseCapability,
} from "../src/sdk/broker/runtime-close-capability";
import {
	BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD,
	hasBrokerRuntimeCloseCapability,
} from "../src/sdk/host/control/runtime-gate";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

/** A broker, and a fake endpoint for one session registered by this process. */
async function ownerRow(sessionId: string, answer: (frame: Record<string, unknown>) => Record<string, unknown>) {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-owner-close-")));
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
		await fs.rm(dir, { recursive: true, force: true });
	});
	await fs.mkdir(path.dirname(endpointPath), { recursive: true });
	await fs.writeFile(
		endpointPath,
		JSON.stringify({ sessionId, pid: process.pid, url: `ws://127.0.0.1:${server.port}`, token: "owner-token" }),
	);
	const locator = { cwd: dir, worktreeRoot: null, stateRoot };
	const row = await broker.index.append({
		type: "host_registered",
		sessionId,
		locator,
		endpointGeneration: 1,
		pid: process.pid,
		// The durable process identity a signal would be verified against, as a real host publishes it.
		processIncarnation: processIncarnation(process.pid),
		endpointMtimeMs: (await fs.stat(endpointPath)).mtimeMs,
	});
	await broker.index.append({ type: "host_heartbeat", sessionId, locator, endpointGeneration: 1, pid: process.pid });
	/** The owner lets go of the session: it unregisters and removes its endpoint. */
	const letGo = async () => {
		await broker.index.unregisterIfCurrent(row);
		await fs.rm(endpointPath, { force: true });
	};
	return { broker, row, requests, server, letGo };
}

enableOwnerRoutedSessionClose();

test("a process whose owner closes sessions in place publishes a close marker, kept out of session lists", async () => {
	const h = await ownerRow("owner-marker", () => ({ ok: true, result: { closing: true } }));
	expect(h.row.closeCapability).toMatch(/^[A-Za-z0-9_-]{43}$/u);
	expect(h.row.closeCapability).toBe(publishedRuntimeCloseCapability());
	const listed = await h.broker.handleRequest("session.list", {}, "owner-list-key");
	expect(listed).toMatchObject({ ok: true, result: { sessions: [{ sessionId: "owner-marker" }] } });
	expect(JSON.stringify(listed)).not.toContain(h.row.closeCapability!);
});

test("a Broker close reaches the owner through the endpoint with the marker, and completes once it lets go", async () => {
	let letGo: (() => Promise<void>) | undefined;
	const h = await ownerRow("owner-close", () => {
		// The owner commits the close, then lets go of the session (it keeps running).
		setTimeout(() => void letGo?.(), 50);
		return { ok: true, result: { closing: true } };
	});
	letGo = h.letGo;
	const closed = await h.broker.handleRequest("session.close", { sessionId: "owner-close" }, "owner-close-key");
	expect(closed.ok).toBe(true);
	const close = h.requests.find(frame => frame.operation === "session.close");
	expect(close?.input).toMatchObject({ [BROKER_RUNTIME_CLOSE_CAPABILITY_FIELD]: h.row.closeCapability });
	expect(hasBrokerRuntimeCloseCapability(close?.input)).toBe(true);
});

test("an owner that refuses an idle close as busy is answered busy, and nothing is signalled", async () => {
	const h = await ownerRow("owner-busy", () => ({
		ok: false,
		error: { code: "busy", message: "Session is not idle." },
	}));
	const refused = await h.broker.handleRequest(
		"session.close",
		{ sessionId: "owner-busy", ifIdle: true },
		"owner-busy-key",
	);
	expect(refused).toMatchObject({ ok: false, error: { code: "busy" } });
});

test("an endpoint that cannot take the close is refused, never answered with a signal", async () => {
	const h = await ownerRow("owner-unreachable", () => ({
		ok: false,
		error: { code: "operation_prohibited", message: "no owner" },
	}));
	const refused = await h.broker.handleRequest("session.close", { sessionId: "owner-unreachable" }, "owner-gone-key");
	expect(refused).toMatchObject({ ok: false, error: { code: "close_refused" } });
	// This process is the row's pid: it is still here to make the assertion.
	expect(process.pid).toBeGreaterThan(0);
});

test("an endpoint that is gone (its server stopped) is refused too, never answered with a signal", async () => {
	const h = await ownerRow("owner-dead", () => ({ ok: true, result: { closing: true } }));
	h.server.stop(true);
	const refused = await h.broker.handleRequest("session.close", { sessionId: "owner-dead" }, "owner-dead-key");
	expect(refused).toMatchObject({ ok: false, error: { code: "close_refused" } });
});

test("an owner that accepts but never lets go is refused after the bounded wait, without escalation", async () => {
	const h = await ownerRow("owner-stuck", () => ({ ok: true, result: { closing: true } }));
	const refused = await h.broker.handleRequest("session.close", { sessionId: "owner-stuck" }, "owner-stuck-key");
	expect(refused).toMatchObject({ ok: false, error: { code: "close_refused" } });
}, 20_000);

test("a broker advertises owner-routed close in its discovery; one that predates it does not", async () => {
	for (const predates of [false, true]) {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-owner-close-cap-")));
		if (predates) process.env.GJC_SDK_TEST_BROKER_WITHOUT_OWNER_CLOSE = "1";
		const broker = new Broker({ agentDir: dir });
		try {
			await broker.start();
			expect((await readBrokerDiscovery(dir))?.ownerSessionClose).toBe(predates ? undefined : 1);
		} finally {
			delete process.env.GJC_SDK_TEST_BROKER_WITHOUT_OWNER_CLOSE;
			await broker.stop();
			await fs.rm(dir, { recursive: true, force: true });
		}
	}
});
