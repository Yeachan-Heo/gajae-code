import { expect, test } from "bun:test";
import { SdkClient, type SdkClientError } from "../../src/sdk/client/client";

type FakeListener = ((event: Event) => void) | { handleEvent(event: Event): void };

class FakeWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static instances: FakeWebSocket[] = [];
	readonly listeners = new Map<string, Set<FakeListener>>();
	readyState = FakeWebSocket.CONNECTING;

	constructor(readonly url: string | URL) {
		FakeWebSocket.instances.push(this);
	}

	addEventListener(type: string, listener: FakeListener): void {
		const listeners = this.listeners.get(type) ?? new Set<FakeListener>();
		listeners.add(listener);
		this.listeners.set(type, listeners);
	}

	removeEventListener(type: string, listener: FakeListener): void {
		this.listeners.get(type)?.delete(listener);
	}

	send(): void {}

	close(): void {
		this.readyState = FakeWebSocket.CLOSED;
	}

	emit(type: string, event = new Event(type)): void {
		for (const listener of [...(this.listeners.get(type) ?? [])]) {
			if (typeof listener === "function") listener.call(this, event);
			else listener.handleEvent(event);
		}
	}
}

async function withFakeTransport(run: () => Promise<void>): Promise<void> {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
	FakeWebSocket.instances = [];
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FakeWebSocket });
	try {
		await run();
	} finally {
		if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor);
		else Reflect.deleteProperty(globalThis, "WebSocket");
	}
}

async function connectFailure(errno: string, message = `connect ${errno}`): Promise<SdkClientError> {
	let failure: SdkClientError | undefined;
	await withFakeTransport(async () => {
		const client = new SdkClient("ws://sdk.test", "token", { reconnectAttempts: 0 });
		const connecting = client.connect();
		const socket = FakeWebSocket.instances[0]!;
		const error = Object.assign(new Error(message), { code: errno });
		socket.emit("error", Object.assign(new Event("error"), { error }));
		try {
			await connecting;
		} catch (caught) {
			failure = caught as SdkClientError;
		}
		await client.close();
	});
	if (!failure) throw new Error("expected connection failure");
	return failure;
}

test("SDK WebSocket connection failures expose typed transport codes", async () => {
	const cases = [
		["ECONNREFUSED", "host_unreachable"],
		["ENOTFOUND", "dns_failure"],
		["ETIMEDOUT", "network_timeout"],
		["ECONNRESET", "connection_reset"],
	] as const;
	for (const [errno, expected] of cases) {
		const failure = await connectFailure(errno);
		expect(failure).toMatchObject({
			code: expected,
			transport: true,
			reconnect: { attemptsConsumed: 0, attemptBudget: 0, reason: "attempts_exhausted" },
		});
	}
});

test("SDK WebSocket reconnect exhaustion preserves the typed transport code", async () => {
	await withFakeTransport(async () => {
		const client = new SdkClient("ws://sdk.test", "token", { reconnectAttempts: 1, reconnectBackoffMs: 1 });
		const connecting = client.connect();
		const emitDnsFailure = (socket: FakeWebSocket) => {
			const error = Object.assign(new Error("getaddrinfo ENOTFOUND sdk.invalid"), { code: "ENOTFOUND" });
			socket.emit("error", Object.assign(new Event("error"), { error }));
		};
		emitDnsFailure(FakeWebSocket.instances[0]!);
		const deadline = Date.now() + 1_000;
		while (FakeWebSocket.instances.length < 2 && Date.now() < deadline) await Bun.sleep(1);
		emitDnsFailure(FakeWebSocket.instances[1]!);
		let failure: SdkClientError | undefined;
		try {
			await connecting;
		} catch (caught) {
			failure = caught as SdkClientError;
		}
		await client.close();
		expect(failure).toMatchObject({
			code: "dns_failure",
			transport: true,
			reconnect: { attemptsConsumed: 1, attemptBudget: 1, reason: "attempts_exhausted" },
		});
	});
});

test("SDK WebSocket classifies transport errno carried only in the error message", async () => {
	let failure: SdkClientError | undefined;
	await withFakeTransport(async () => {
		const client = new SdkClient("ws://sdk.test", "token", { reconnectAttempts: 0 });
		const connecting = client.connect();
		const socket = FakeWebSocket.instances[0]!;
		socket.emit(
			"error",
			Object.assign(new Event("error"), {
				message: "getaddrinfo ENOTFOUND sdk.invalid",
			}),
		);
		try {
			await connecting;
		} catch (caught) {
			failure = caught as SdkClientError;
		}
		await client.close();
	});
	expect(failure).toMatchObject({ code: "dns_failure", transport: true });
});
