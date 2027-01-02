import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Duplex } from "node:stream";
import type { DesktopFrame, RemoteStatus } from "../src/protocol";
import { RemoteManager } from "../src/remote/manager";
import { RemotePool } from "../src/remote/pool";

type ResponseFrame = Extract<DesktopFrame, { type: "response" }>;

const target = "snowy@example-host";
const directories: string[] = [];
const managers: (RemoteManager | RemotePool)[] = [];
let sequence = 0;

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("Timed out waiting for test condition");
		await Bun.sleep(5);
	}
}

function helloFrame(): Record<string, unknown> {
	return {
		type: "hello",
		protocol: 1,
		epoch: "remote-epoch",
		version: "1.2.3",
		home: "/home/snowy",
	};
}

class FakeRemote extends Duplex {
	readonly received: string[] = [];
	#lineBuffer = "";

	override _read(): void {}

	override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
		this.#lineBuffer += text;
		while (true) {
			const newline = this.#lineBuffer.indexOf("\n");
			if (newline < 0) break;
			const line = this.#lineBuffer.slice(0, newline);
			this.#lineBuffer = this.#lineBuffer.slice(newline + 1);
			if (line) this.received.push(line);
		}
		callback();
	}

	sendRaw(text: string): void {
		this.push(text);
	}

	send(frame: Record<string, unknown>): void {
		this.sendRaw(`${JSON.stringify(frame)}\n`);
	}
}

type Handshake = (remote: FakeRemote, attempt: number) => void;

function openDial(
	remotes: FakeRemote[],
	handshake?: Handshake,
): (target: string, signal: AbortSignal) => Promise<Duplex> {
	let attempt = 0;
	return async () => {
		const remote = new FakeRemote();
		remotes.push(remote);
		const index = attempt++;
		if (handshake) handshake(remote, index);
		else remote.send(helloFrame());
		return remote;
	};
}

function createManager(directory: string, remotes: FakeRemote[], handshake?: Handshake) {
	const frames: DesktopFrame[] = [];
	const manager = new RemoteManager(directory, frame => frames.push(frame), openDial(remotes, handshake));
	managers.push(manager);
	return { manager, frames };
}

async function tempDirectory(): Promise<string> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-remote-manager-"));
	directories.push(directory);
	return directory;
}

async function call(
	manager: RemoteManager | RemotePool,
	frames: DesktopFrame[],
	params: Record<string, unknown>,
): Promise<ResponseFrame> {
	const id = `client-${++sequence}`;
	await manager.handle({ id, method: "remote", params });
	const response = frames.find(frame => frame.type === "response" && frame.id === id);
	if (response?.type !== "response") throw new Error(`Missing response for ${id}`);
	return response;
}

function resultStatus(response: ResponseFrame): RemoteStatus {
	if (!response.ok) throw new Error(`Remote operation failed: ${response.error}`);
	return response.result as RemoteStatus;
}

async function connectRemote(
	manager: RemoteManager,
	frames: DesktopFrame[],
	autoReconnect = false,
): Promise<ResponseFrame> {
	return call(manager, frames, { action: "connect", target, autoReconnect });
}

afterEach(async () => {
	for (const manager of managers.splice(0)) await manager.close();
	for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});

test("two live targets keep independent writes and receipts across inspection, disconnect and restart", async () => {
	const remotes: FakeRemote[] = [];
	const directory = await tempDirectory();
	const frames: DesktopFrame[] = [];
	const open = () => {
		const pool = new RemotePool(directory, frame => frames.push(frame), openDial(remotes));
		managers.push(pool);
		return pool;
	};
	let pool = open();
	const status = async (action: string, params: Record<string, unknown> = {}) =>
		resultStatus(await call(pool, frames, { action, ...params }));
	const a = await status("connect", { target, autoReconnect: false });
	const b = await status("connect", { target: "other", autoReconnect: false });
	expect(b.peers?.[0]).toMatchObject({ target, status: "connected", generation: a.generation });
	const request = { id: "same", method: "session.create", params: { projectId: "test" } };
	const writes = [a, b].map(({ target, generation }) =>
		call(pool, frames, { action: "request", target, generation, request }),
	);
	await waitFor(() => remotes.every(link => link.received.length === 1));
	remotes[1]!.send({ type: "response", id: "same", ok: true, result: "from B" });
	expect(await writes[1]).toMatchObject({ ok: true, result: { result: "from B" } });
	expect(await call(pool, frames, { action: "disconnect", target, generation: b.generation })).toMatchObject({
		ok: false,
	});
	await status("disconnect", { target, generation: a.generation });
	expect(await writes[0]).toMatchObject({ ok: true, result: { deliveryDisposition: "unknown" } });
	expect((await status("status")).status).toBe("connected");
	expect(remotes[1]!.destroyed).toBe(false);
	await pool.close();
	pool = open();
	const restored = await status("inspect", { target });
	expect(restored.unknown).toEqual([{ id: "same", method: "session.create" }]);
	expect(restored.peers?.[0]?.unknown).toEqual([]);
	expect(remotes).toHaveLength(2);
});

test("media bytes and host-issued upload IDs stay on the original connection when inspecting another host", async () => {
	const frames: DesktopFrame[] = [];
	const links: FakeRemote[] = [];
	const pool = new RemotePool(await tempDirectory(), frame => frames.push(frame), openDial(links));
	managers.push(pool);
	const a = resultStatus(await call(pool, frames, { action: "connect", target, autoReconnect: false }));
	const data = Buffer.alloc(512 * 1024, 91).toString("base64");
	const upload = (id: string, offset: number, uploadId?: string) =>
		call(pool, frames, {
			action: "request",
			target,
			generation: a.generation,
			request: {
				id,
				method: "media.upload",
				params: {
					sessionId: "chat",
					writerId: "writer",
					sessionGeneration: 3,
					name: "sample.webm",
					kind: "video",
					size: 1024 * 1024,
					offset,
					data,
					uploadId,
				},
			},
		});
	const first = upload("first", 0);
	await waitFor(() => links[0]?.received.length === 1);
	const id = crypto.randomUUID();
	links[0]!.send({ type: "response", id: "first", ok: true, result: { uploadId: id } });
	expect(await first).toMatchObject({ ok: true, result: { ok: true, result: { uploadId: id } } });
	await call(pool, frames, { action: "connect", target: "another", autoReconnect: false });
	const second = upload("second", 512 * 1024, id);
	await waitFor(() => links[0]?.received.length === 2);
	const chunk = JSON.parse(links[0]!.received[1]!);
	expect(chunk.params.uploadId).toBe(id);
	expect(chunk.params.offset).toBe(512 * 1024);
	expect(chunk.params.data === data).toBe(true);
	expect(links[1]!.received).toEqual([]);
	links[0]!.send({ type: "response", id: "second", ok: true, result: { uploadId: id } });
	expect(await second).toMatchObject({ ok: true, result: { ok: true, result: { uploadId: id } } });
});

test("a lost session.create acknowledgement settles unknown and stays visible until acknowledged", async () => {
	const directory = await tempDirectory();
	const remotes: FakeRemote[] = [];
	const { manager, frames } = createManager(directory, remotes);
	const connected = resultStatus(await connectRemote(manager, frames));
	expect(connected.status).toBe("connected");

	const remoteId = "session-create-lost";
	const pending = call(manager, frames, {
		action: "request",
		target,
		generation: connected.generation,
		request: { id: remoteId, method: "session.create", params: { projectId: "project-1" } },
	});
	await waitFor(() => remotes[0]!.received.length === 1);
	expect(JSON.parse(remotes[0]!.received[0]!)).toEqual({
		id: remoteId,
		method: "session.create",
		params: { projectId: "project-1" },
	});
	remotes[0]!.destroy();

	const reply = await pending;
	expect(reply).toMatchObject({
		type: "response",
		ok: true,
		result: {
			type: "response",
			id: remoteId,
			ok: false,
			error: "Remote connection unavailable",
			deliveryDisposition: "unknown",
		},
	});
	const unacknowledged = resultStatus(await call(manager, frames, { action: "status" }));
	expect(unacknowledged.unknown).toEqual([{ id: remoteId, method: "session.create" }]);

	expect(
		await call(manager, frames, { action: "acknowledge", target, generation: "stale", id: remoteId }),
	).toMatchObject({ ok: false });
	const acknowledged = resultStatus(
		await call(manager, frames, { action: "acknowledge", target, generation: connected.generation, id: remoteId }),
	);
	expect(acknowledged.unknown).toEqual([]);
	const after = resultStatus(await call(manager, frames, { action: "status" }));
	expect(after.unknown).toEqual([]);
});

test("replacing an SSH attempt waiting for hello never returns the stale connecting state", async () => {
	const remotes: FakeRemote[] = [];
	const { manager, frames } = createManager(await tempDirectory(), remotes, (link, attempt) => {
		if (attempt === 1) link.send(helloFrame());
	});
	const first = connectRemote(manager, frames);
	await waitFor(() => remotes.length === 1);
	const next = connectRemote(manager, frames);
	expect((await first).ok).toBe(false);
	expect(resultStatus(await next).status).toBe("connected");
	expect(remotes[0]?.destroyed).toBe(true);
});

test("overlapping connections to the same target start just the latest SSH link", async () => {
	const remotes: FakeRemote[] = [];
	const { manager, frames } = createManager(await tempDirectory(), remotes);
	const [first, second] = await Promise.all([connectRemote(manager, frames), connectRemote(manager, frames)]);
	expect(first.ok).toBe(false);
	expect(resultStatus(second).status).toBe("connected");
	expect(remotes).toHaveLength(1);
});

test("disconnect before the journal flush refuses rather than sending or exposing an uncertain write", async () => {
	const remotes: FakeRemote[] = [];
	const { manager, frames } = createManager(await tempDirectory(), remotes);
	const { generation } = resultStatus(await connectRemote(manager, frames));
	const [write, state, disconnected] = await Promise.all([
		call(manager, frames, {
			action: "request",
			target,
			generation,
			request: { id: "prepared", method: "session.create", params: { projectId: "project" } },
		}),
		call(manager, frames, { action: "status" }),
		call(manager, frames, { action: "disconnect" }),
	]);
	expect(resultStatus(state).unknown).toEqual([]);
	expect(resultStatus(disconnected).unknown).toEqual([]);
	expect(write).toMatchObject({ ok: true, result: { ok: false, id: "prepared", deliveryDisposition: "refused" } });
	expect(remotes[0]?.received).toEqual([]);
});

test("restart does not resend an unconfirmed session.create or accept its id again", async () => {
	const directory = await tempDirectory();
	const firstRemotes: FakeRemote[] = [];
	const first = createManager(directory, firstRemotes);
	const connected = resultStatus(await connectRemote(first.manager, first.frames, true));
	expect(connected.status).toBe("connected");

	const remoteId = "session-create-restart";
	const pending = call(first.manager, first.frames, {
		action: "request",
		target,
		generation: connected.generation,
		request: { id: remoteId, method: "session.create", params: { projectId: "project-2" } },
	});
	await waitFor(() => firstRemotes[0]!.received.length === 1);
	firstRemotes[0]!.destroy();
	const reply = await pending;
	expect(reply).toMatchObject({
		ok: true,
		result: { id: remoteId, ok: false, deliveryDisposition: "unknown" },
	});
	await first.manager.close();

	const restartedRemotes: FakeRemote[] = [];
	const restarted = createManager(directory, restartedRemotes);
	await call(restarted.manager, restarted.frames, { action: "status" });
	await waitFor(() => restartedRemotes.length === 1);
	await waitFor(() =>
		restarted.frames.some(frame => frame.type === "remote-status" && frame.state.status === "connected"),
	);
	const status = resultStatus(await call(restarted.manager, restarted.frames, { action: "status" }));
	expect(status.status).toBe("connected");
	expect(status.unknown).toEqual([{ id: remoteId, method: "session.create" }]);
	expect(restartedRemotes[0]!.received).toEqual([]);

	const reused = await call(restarted.manager, restarted.frames, {
		action: "request",
		target,
		generation: status.generation,
		request: { id: remoteId, method: "session.create", params: { projectId: "project-2" } },
	});
	expect(reused).toMatchObject({
		type: "response",
		ok: false,
		error: "Request already submitted",
	});
	expect(restartedRemotes[0]!.received).toEqual([]);
});

test("requests from a stale generation are refused without writing to the new stream", async () => {
	const directory = await tempDirectory();
	const remotes: FakeRemote[] = [];
	const { manager, frames } = createManager(directory, remotes);
	const first = resultStatus(await connectRemote(manager, frames));
	expect(first.status).toBe("connected");

	const offline = resultStatus(await call(manager, frames, { action: "disconnect" }));
	expect(offline.status).toBe("offline");
	const second = resultStatus(await connectRemote(manager, frames));
	expect(second.status).toBe("connected");
	expect(second.generation).not.toBe(first.generation);
	expect(remotes).toHaveLength(2);

	const stale = await call(manager, frames, {
		action: "request",
		target,
		generation: first.generation,
		request: { id: "stale-create", method: "session.create", params: {} },
	});
	expect(stale).toMatchObject({
		type: "response",
		ok: false,
		error: "Remote connection unavailable",
	});
	expect(remotes[1]!.received).toEqual([]);
	const status = resultStatus(await call(manager, frames, { action: "status" }));
	expect(status.unknown).toEqual([]);
});

test("a remote fatal stops only the remote connection and local control remains usable", async () => {
	const directory = await tempDirectory();
	const remotes: FakeRemote[] = [];
	const { manager, frames } = createManager(directory, remotes);
	const connected = resultStatus(await connectRemote(manager, frames));
	expect(connected.status).toBe("connected");

	remotes[0]!.send({ type: "fatal", error: "remote host stopped" });
	await waitFor(() => frames.some(frame => frame.type === "remote-status" && frame.state.status === "error"));
	expect(frames.some(frame => frame.type === "fatal")).toBe(false);
	expect(frames.some(frame => frame.type === "remote-frame" && frame.frame.type === "fatal")).toBe(false);

	const failed = resultStatus(await call(manager, frames, { action: "status" }));
	expect(failed.status).toBe("error");
	expect(failed.error).toBe("Invalid remote host response");

	const reconnected = resultStatus(await connectRemote(manager, frames));
	expect(reconnected.status).toBe("connected");
	expect(remotes).toHaveLength(2);
});

test("a malformed handshake fails the remote connection without stopping local control", async () => {
	const directory = await tempDirectory();
	const remotes: FakeRemote[] = [];
	const { manager, frames } = createManager(directory, remotes, (remote, attempt) => {
		if (attempt === 0) {
			remote.send({ ...helloFrame(), protocol: 2 });
			return;
		}
		remote.send(helloFrame());
	});

	const rejected = resultStatus(await connectRemote(manager, frames));
	expect(rejected.status).toBe("error");
	expect(rejected.error).toBe("Incompatible remote host");
	expect(frames.some(frame => frame.type === "fatal")).toBe(false);

	const local = resultStatus(await call(manager, frames, { action: "status" }));
	expect(local.status).toBe("error");
	expect(local.error).toBe("Incompatible remote host");

	const recovered = resultStatus(await connectRemote(manager, frames));
	expect(recovered.status).toBe("connected");
	expect(remotes).toHaveLength(2);
});
