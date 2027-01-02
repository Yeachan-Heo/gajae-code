import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { DesktopActivityGate } from "../src/activity-protocol";
import type { DesktopGatePresentation } from "../src/gate-presentation-protocol";
import type { DesktopFrame, DesktopRequest } from "../src/protocol";
import { RemoteServer, type RemoteServerOptions } from "../src/remote/server";
import type { ProtocolHost } from "../src/transport";

type Responder = (request: DesktopRequest, send: (frame: DesktopFrame) => void) => void | Promise<void>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function delay(milliseconds: number): Promise<void> {
	return Bun.sleep(milliseconds);
}

async function waitFor(condition: () => boolean, timeoutMs = 1000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for test condition");
		await delay(5);
	}
}

function gatePresentation(id: string): DesktopGatePresentation {
	const gate: DesktopActivityGate = {
		ref: { sessionGeneration: "session-gen", connectionGeneration: "connection-gen", key: `ref:${id}` },
		kind: "approval",
		stage: "before",
		createdAt: "2026-01-01T00:00:00.000Z",
		answerable: true,
		content: { title: `Approve ${id}` },
		artifacts: [],
		schemaJson: "{}",
		choices: [],
		optionLabels: [],
		truncated: false,
		maxAnswerBytes: 1024,
	};
	return { id, gate };
}

class FakeHost implements ProtocolHost {
	readonly handled: DesktopRequest[] = [];
	respond: Responder;
	#emit: ((frame: DesktopFrame) => void) | undefined;

	constructor() {
		this.respond = (request, send) => {
			if (request.method === "bootstrap") {
				send({ type: "response", id: request.id, ok: true, result: { sessions: [] } });
				return;
			}
			send({ type: "response", id: request.id, ok: true, result: null });
		};
	}

	attach(emit: (frame: DesktopFrame) => void): void {
		this.#emit = emit;
	}

	emit(frame: DesktopFrame): void {
		if (!this.#emit) throw new Error("Fake host is not attached");
		this.#emit(frame);
	}

	async handle(request: DesktopRequest): Promise<void> {
		this.handled.push(request);
		const emit = this.#emit;
		if (!emit) throw new Error("Fake host is not attached");
		await this.respond(request, frame => emit(frame));
	}

	async close(): Promise<void> {}
}

interface TestClient {
	readonly socket: net.Socket;
	readonly closed: Promise<void>;
	nextFrame(): Promise<Record<string, unknown>>;
	send(request: Record<string, unknown>): void;
}

async function connectClient(socketPath: string): Promise<TestClient> {
	const socket = net.createConnection(socketPath);
	const connected = Promise.withResolvers<void>();
	const onConnect = () => {
		socket.removeListener("error", onError);
		connected.resolve();
	};
	const onError = (error: Error) => {
		socket.removeListener("connect", onConnect);
		connected.reject(error);
	};
	socket.once("connect", onConnect);
	socket.once("error", onError);
	await connected.promise;
	const closedWait = Promise.withResolvers<void>();
	const closed = closedWait.promise;
	socket.once("close", () => closedWait.resolve());
	socket.on("error", () => {});
	const decoder = new TextDecoder();
	let buffer = "";
	const queued: string[] = [];
	const waiters: Array<(line: string) => void> = [];
	socket.on("data", chunk => {
		buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
		while (true) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) break;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			const waiter = waiters.shift();
			if (waiter) waiter(line);
			else queued.push(line);
		}
	});
	const nextLine = (): Promise<string> => {
		const line = queued.shift();
		if (line !== undefined) return Promise.resolve(line);
		const { promise, resolve } = Promise.withResolvers<string>();
		waiters.push(resolve);
		return promise;
	};
	return {
		socket,
		closed,
		async nextFrame() {
			const line = await nextLine();
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				throw new Error("Server emitted invalid frame JSON");
			}
			if (!isRecord(value)) throw new Error("Server emitted a non-object frame");
			return value;
		},
		send(request) {
			socket.write(`${JSON.stringify(request)}\n`);
		},
	};
}

async function startServer(overrides: Partial<Omit<RemoteServerOptions, "hostFactory">> = {}) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-remote-server-"));
	const socketPath = path.join(root, "remote.sock");
	const fake = new FakeHost();
	const server = new RemoteServer({
		hostFactory: emit => {
			fake.attach(emit);
			return fake;
		},
		version: "test-version",
		home: root,
		...overrides,
	});
	const listener = net.createServer(socket => server.accept(socket));
	const listening = Promise.withResolvers<void>();
	const onError = (error: Error) => {
		listener.removeListener("listening", onListening);
		listening.reject(error);
	};
	const onListening = () => {
		listener.removeListener("error", onError);
		listening.resolve();
	};
	listener.once("error", onError);
	listener.once("listening", onListening);
	listener.listen(socketPath);
	await listening.promise;
	const clients: TestClient[] = [];
	const close = async () => {
		for (const client of clients) client.socket.destroy();
		const closed = Promise.withResolvers<void>();
		listener.close(() => closed.resolve());
		await closed.promise;
		await server.close();
		await fs.rm(root, { recursive: true, force: true });
	};
	return {
		root,
		socketPath,
		fake,
		server,
		async connect(): Promise<TestClient> {
			const client = await connectClient(socketPath);
			clients.push(client);
			return client;
		},
		close,
	};
}

describe("remote desktop server", () => {
	test("sends hello, serves unwrapped desktop frames and folder listings, and rejects remote control methods", async () => {
		const harness = await startServer();
		try {
			await fs.mkdir(path.join(harness.root, "beta"));
			await fs.mkdir(path.join(harness.root, "alpha"));
			await fs.writeFile(path.join(harness.root, "plain.txt"), "not a folder\n");
			const client = await harness.connect();

			expect(await client.nextFrame()).toEqual({
				type: "hello",
				protocol: 1,
				epoch: harness.server.epoch,
				version: "test-version",
				home: harness.root,
			});

			client.send({ id: "shutdown-1", method: "shutdown", params: {} });
			expect(await client.nextFrame()).toEqual({
				type: "response",
				id: "shutdown-1",
				ok: false,
				error: "Shutdown is not available over a remote connection",
			});
			expect(harness.fake.handled).toHaveLength(0);

			client.send({ id: "remote-1", method: "remote", params: { action: "folders" } });
			expect(await client.nextFrame()).toEqual({
				type: "response",
				id: "remote-1",
				ok: false,
				error: "Remote control method is not available",
			});
			expect(harness.fake.handled).toHaveLength(0);

			harness.fake.respond = (request, send) => {
				send({
					type: "response",
					id: request.id,
					ok: true,
					result: { method: request.method, params: request.params },
				});
			};
			client.send({ id: "boot-1", method: "bootstrap", params: {} });
			expect(await client.nextFrame()).toEqual({
				type: "response",
				id: "boot-1",
				ok: true,
				result: { method: "bootstrap", params: {} },
			});

			client.send({ id: "folders-1", method: "remote.folders", params: {} });
			expect(await client.nextFrame()).toEqual({
				type: "response",
				id: "folders-1",
				ok: true,
				result: {
					path: harness.root,
					parent: path.dirname(harness.root),
					folders: [path.join(harness.root, "alpha"), path.join(harness.root, "beta")],
				},
			});

			client.send({
				id: "folders-2",
				method: "remote.folders",
				params: { path: path.join(harness.root, "alpha") },
			});
			expect(await client.nextFrame()).toEqual({
				type: "response",
				id: "folders-2",
				ok: true,
				result: { path: path.join(harness.root, "alpha"), parent: harness.root, folders: [] },
			});
			expect(harness.fake.handled.map(request => request.method)).toEqual(["bootstrap"]);
		} finally {
			await harness.close();
		}
	});

	test("a handler exception after dispatch cannot prove that a mutation failed", async () => {
		const harness = await startServer();
		try {
			const client = await harness.connect();
			await client.nextFrame();
			harness.fake.respond = () => {
				throw new Error("after publication");
			};
			client.send({ id: "create", method: "session.create", params: { projectId: "one" } });
			expect(await client.nextFrame()).toMatchObject({ id: "create", ok: false, deliveryDisposition: "unknown" });
		} finally {
			await harness.close();
		}
	});

	test("replaces the active link immediately and never routes the old link's late response to its successor", async () => {
		const harness = await startServer();
		try {
			let finishOld: (() => void) | undefined;
			harness.fake.respond = (request, send) => {
				if (request.id === "old-1") {
					finishOld = () => send({ type: "response", id: request.id, ok: true, result: { from: "old" } });
					return;
				}
				send({ type: "response", id: request.id, ok: true, result: { from: "new" } });
			};
			const first = await harness.connect();
			await first.nextFrame();
			first.send({ id: "old-1", method: "bootstrap", params: {} });
			await waitFor(() => finishOld !== undefined);

			const second = await harness.connect();
			const secondHello = await second.nextFrame();
			expect(secondHello.epoch).toBe(harness.server.epoch);
			expect(await first.nextFrame()).toEqual({ type: "fatal", error: "connection_replaced" });
			await first.closed;

			finishOld?.();
			second.send({ id: "new-1", method: "bootstrap", params: {} });
			expect(await second.nextFrame()).toEqual({
				type: "response",
				id: "new-1",
				ok: true,
				result: { from: "new" },
			});

			const handledBefore = harness.fake.handled.length;
			second.send({ id: "old-1", method: "bootstrap", params: {} });
			expect(await second.nextFrame()).toEqual({
				type: "response",
				id: "old-1",
				ok: false,
				error: "Request ID already accepted",
			});
			expect(harness.fake.handled).toHaveLength(handledBefore);
		} finally {
			await harness.close();
		}
	});

	test("continues past 65536 requests without forgetting old IDs across reconnect", async () => {
		const harness = await startServer({});
		try {
			harness.fake.respond = (request, send) => {
				send({ type: "response", id: request.id, ok: true, result: request.method });
			};
			const client = await harness.connect();
			await client.nextFrame();

			client.send({ id: "accepted-a", method: "bootstrap", params: {} });
			expect(await client.nextFrame()).toMatchObject({ id: "accepted-a", ok: true });
			client.send({ id: "accepted-b", method: "bootstrap", params: {} });
			expect(await client.nextFrame()).toMatchObject({ id: "accepted-b", ok: true });

			client.send({ id: "accepted-a", method: "bootstrap", params: {} });
			expect(await client.nextFrame()).toEqual({
				type: "response",
				id: "accepted-a",
				ok: false,
				error: "Request ID already accepted",
			});

			for (let batch = 0; batch < 256; batch++) {
				for (let i = 0; i < 256; i++)
					client.send({ id: crypto.randomUUID(), method: "session.info", params: { sessionId: "chat" } });
				for (let i = 0; i < 256; i++)
					if (!(await client.nextFrame()).ok) throw new Error(`Refusal in batch ${batch}`);
			}
			const next = await harness.connect();
			await next.nextFrame();
			next.send({ id: "fresh", method: "bootstrap", params: {} });
			expect(await next.nextFrame()).toMatchObject({ id: "fresh", ok: true });
			next.send({ id: "accepted-b", method: "bootstrap", params: {} });
			expect(await next.nextFrame()).toEqual({
				type: "response",
				id: "accepted-b",
				ok: false,
				error: "Request ID already accepted",
			});
			expect(harness.fake.handled).toHaveLength(65_539);
		} finally {
			await harness.close();
		}
	}, 30_000);

	test("replays active gates and unacknowledged retirements only after bootstrap, excluding resolved and expired entries", async () => {
		let now = 10_000;
		const harness = await startServer({ now: () => now, gateRetirementTimeoutMs: 100 });
		try {
			harness.fake.respond = (request, send) => {
				if (request.method === "bootstrap") {
					send({ type: "response", id: request.id, ok: true, result: { sessions: [] } });
					return;
				}
				send({ type: "response", id: request.id, ok: true, result: null });
			};

			const active = gatePresentation("presentation-active");
			const retiring = gatePresentation("presentation-retiring");
			harness.fake.emit({
				type: "gate",
				sessionId: "session-1",
				event: { type: "presented", presentation: active },
			});
			harness.fake.emit({
				type: "gate",
				sessionId: "session-1",
				event: { type: "presented", presentation: retiring },
			});
			harness.fake.emit({
				type: "gate",
				sessionId: "session-1",
				event: { type: "retire", presentationId: retiring.id, nonce: "retire-nonce-1" },
			});

			const first = await harness.connect();
			await first.nextFrame();
			first.send({ id: "boot-1", method: "bootstrap", params: {} });
			expect(await first.nextFrame()).toEqual({
				type: "response",
				id: "boot-1",
				ok: true,
				result: { sessions: [] },
			});
			expect(await first.nextFrame()).toEqual({
				type: "gate",
				sessionId: "session-1",
				event: { type: "presented", presentation: active },
			});
			expect(await first.nextFrame()).toEqual({
				type: "gate",
				sessionId: "session-1",
				event: { type: "retire", presentationId: retiring.id, nonce: "retire-nonce-1" },
			});

			first.send({
				id: "retire-ack-1",
				method: "gate.retired",
				params: { sessionId: "session-1", presentationId: retiring.id, nonce: "retire-nonce-1" },
			});
			expect(await first.nextFrame()).toEqual({
				type: "response",
				id: "retire-ack-1",
				ok: true,
				result: null,
			});

			const second = await harness.connect();
			await second.nextFrame();
			await first.closed;
			second.send({ id: "boot-2", method: "bootstrap", params: {} });
			expect(await second.nextFrame()).toEqual({
				type: "response",
				id: "boot-2",
				ok: true,
				result: { sessions: [] },
			});
			expect(await second.nextFrame()).toEqual({
				type: "gate",
				sessionId: "session-1",
				event: { type: "presented", presentation: active },
			});

			const expired = gatePresentation("presentation-expired");
			harness.fake.emit({
				type: "gate",
				sessionId: "session-1",
				event: { type: "presented", presentation: expired },
			});
			harness.fake.emit({
				type: "gate",
				sessionId: "session-1",
				event: { type: "retire", presentationId: expired.id, nonce: "retire-nonce-expired" },
			});
			now += 100;

			const third = await harness.connect();
			await third.nextFrame();
			await second.closed;
			third.send({ id: "boot-3", method: "bootstrap", params: {} });
			expect(await third.nextFrame()).toEqual({
				type: "response",
				id: "boot-3",
				ok: true,
				result: { sessions: [] },
			});
			expect(await third.nextFrame()).toEqual({
				type: "gate",
				sessionId: "session-1",
				event: { type: "presented", presentation: active },
			});
			third.send({ id: "after-1", method: "bootstrap", params: {} });
			expect(await third.nextFrame()).toEqual({
				type: "response",
				id: "after-1",
				ok: true,
				result: { sessions: [] },
			});
		} finally {
			await harness.close();
		}
	});

	test("idles down after the last link drops only once an accepted request settles", async () => {
		let now = 1_000;
		const idleEvents: number[] = [];
		const harness = await startServer({
			now: () => now,
			idleShutdownMs: 40,
			onIdleShutdown: () => idleEvents.push(now),
		});
		try {
			let finishWork: (() => void) | undefined;
			harness.fake.respond = (request, send) => {
				if (request.id === "work-1") {
					finishWork = () => send({ type: "response", id: request.id, ok: true, result: null });
					return;
				}
				send({ type: "response", id: request.id, ok: true, result: null });
			};
			const client = await harness.connect();
			await client.nextFrame();
			client.send({ id: "work-1", method: "bootstrap", params: {} });
			await waitFor(() => finishWork !== undefined);
			client.socket.destroy();
			await client.closed;
			await delay(80);
			expect(idleEvents).toHaveLength(0);

			finishWork?.();
			now = 1_100;
			await waitFor(() => idleEvents.length > 0, 1000);
			expect(idleEvents).toEqual([1_100]);
		} finally {
			await harness.close();
		}
	});

	test("blocks idle shutdown while the authoritative snapshot has a busy session until it becomes idle", async () => {
		let now = 1_000;
		let idleCount = 0;
		const harness = await startServer({
			now: () => now,
			idleShutdownMs: 40,
			onIdleShutdown: () => {
				idleCount += 1;
			},
		});
		try {
			harness.fake.respond = (request, send) => {
				const sessions = request.id === "boot-busy" ? [{ id: "session-1", status: "running" }] : [];
				send({ type: "response", id: request.id, ok: true, result: { sessions } });
			};
			const first = await harness.connect();
			await first.nextFrame();
			first.send({ id: "boot-busy", method: "bootstrap", params: {} });
			expect(await first.nextFrame()).toMatchObject({ id: "boot-busy", ok: true });
			first.socket.destroy();
			await first.closed;
			await delay(80);
			expect(idleCount).toBe(0);

			const second = await harness.connect();
			await second.nextFrame();
			second.send({ id: "boot-idle", method: "bootstrap", params: {} });
			await second.nextFrame();
			second.socket.destroy();
			await second.closed;
			await waitFor(() => harness.server.idleSafe, 1000);
			now = 1_100;
			await waitFor(() => idleCount > 0, 1000);
			expect(idleCount).toBe(1);
		} finally {
			await harness.close();
		}
	});

	test("drops a link that exceeds its bounded frame backlog", async () => {
		const harness = await startServer({ maxLinkBacklogBytes: 64 });
		try {
			const client = await harness.connect();
			await client.nextFrame();
			harness.fake.emit({
				type: "gate",
				sessionId: "session-1",
				event: { type: "presented", presentation: gatePresentation("oversized-frame") },
			});
			await Promise.race([
				client.closed,
				delay(500).then(() => {
					throw new Error("Backlogged link was not closed");
				}),
			]);
			expect(client.socket.destroyed).toBe(true);
		} finally {
			await harness.close();
		}
	});
});
