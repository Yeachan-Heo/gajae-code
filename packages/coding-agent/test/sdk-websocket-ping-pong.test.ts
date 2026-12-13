import { expect, test } from "bun:test";
import { TempDir } from "@gajae-code/utils";
import { SessionSdkHost } from "../src/sdk/host/host";
import { createSdkWebSocketTransport } from "../src/sdk/host/websocket-transport";

function nextJsonMessage(
	queue: Record<string, unknown>[],
	waiters: Array<(frame: Record<string, unknown>) => void>,
	timeoutMs = 2_000,
): Promise<Record<string, unknown>> {
	const queued = queue.shift();
	if (queued) return Promise.resolve(queued);
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			const idx = waiters.indexOf(onFrame);
			if (idx >= 0) waiters.splice(idx, 1);
			reject(new Error(`Timed out waiting for WebSocket frame after ${timeoutMs}ms`));
		}, timeoutMs);
		const onFrame = (frame: Record<string, unknown>) => {
			clearTimeout(timer);
			resolve(frame);
		};
		waiters.push(onFrame);
	});
}

test("WebSocket transport advertises client_ping_pong and replies with matching pong frames", async () => {
	const tempDir = TempDir.createSync("@sdk-ws-ping-pong-");
	const token = "ws-ping-pong-token";
	const transport = await createSdkWebSocketTransport({
		sessionId: "ws-ping-pong",
		stateRoot: tempDir.path(),
		token,
	});
	const host = new SessionSdkHost({
		sessionId: "ws-ping-pong",
		stateRoot: tempDir.path(),
		token,
		sendFrame: async (connectionId, frame) => (await transport.sendFrame(connectionId, frame)) ?? "written",
		onFrame: handler => transport.onFrame(handler),
	});

	let socket: WebSocket | undefined;
	try {
		await host.start();
		const { url } = await transport.start();
		const queue: Record<string, unknown>[] = [];
		const waiters: Array<(frame: Record<string, unknown>) => void> = [];
		let closed = false;

		socket = new WebSocket(`${url}?token=${encodeURIComponent(token)}`);
		socket.addEventListener("close", () => {
			closed = true;
		});
		socket.addEventListener("message", event => {
			const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
			const waiter = waiters.shift();
			if (waiter) waiter(parsed);
			else queue.push(parsed);
		});
		await new Promise<void>((resolve, reject) => {
			socket?.addEventListener("open", () => resolve(), { once: true });
			socket?.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
		});

		const hello = await nextJsonMessage(queue, waiters);
		expect(hello.type).toBe("hello");
		expect(hello.capabilities).toContain("client_ping_pong");

		socket.send(JSON.stringify({ type: "ping", nonce: "n1" }));
		expect(await nextJsonMessage(queue, waiters)).toEqual({ type: "pong", nonce: "n1" });

		socket.send(JSON.stringify({ type: "ping", nonce: "" }));
		expect(await nextJsonMessage(queue, waiters)).toEqual({ type: "pong", nonce: "" });

		socket.send(JSON.stringify({ type: "ping", nonce: 123 }));
		expect(await nextJsonMessage(queue, waiters)).toEqual({
			type: "protocol_error",
			ok: false,
			error: { code: "invalid_frame", message: "ping nonce must be a string." },
		});
		expect(closed).toBe(false);

		socket.send(JSON.stringify({ type: "ping", nonce: "after-invalid" }));
		expect(await nextJsonMessage(queue, waiters)).toEqual({ type: "pong", nonce: "after-invalid" });
	} finally {
		socket?.close();
		await host.stop();
		await transport.stop();
		tempDir.removeSync();
	}
});
