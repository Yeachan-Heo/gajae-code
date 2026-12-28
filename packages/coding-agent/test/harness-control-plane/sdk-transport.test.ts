import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createSdkSessionTransport, ownedHarnessSessionForTest } from "../../src/harness-control-plane/sdk-transport";
import { type SdkClient, SdkClientError } from "../../src/sdk/client";
import { TURN_PROMPT_CORRELATION_CAPABILITY } from "../../src/sdk/prompt-status";

type Responses = {
	metadata: unknown;
	context: unknown;
	replay: unknown;
	control: unknown;
	turnResult: unknown;
};

const page = (item: Record<string, unknown>): Record<string, unknown> => ({
	type: "query_response",
	id: "query-id",
	ok: true,
	page: { items: [item], complete: true, revision: "revision" },
});

const validResponses = (): Responses => ({
	metadata: page({ sessionId: "session", name: "Session", cwd: "/repo", kind: "main" }),
	context: page({ isStreaming: false, steeringQueueDepth: 0, followupQueueDepth: 0 }),
	replay: { type: "event_replay_result", id: "replay-id", ok: true, events: [], generation: 0, lastSeq: 0 },
	control: {
		type: "control_response",
		id: "control-id",
		ok: true,
		result: { commandId: "command-id", turnId: "turn-id", accepted: true, clientRef: "client-ref" },
	},
	turnResult: {
		type: "query_response",
		id: "query-id",
		ok: true,
		result: { status: "unknown", clientRef: "client-ref" },
	},
});

let responses = validResponses();
let frameListener: ((frame: Record<string, unknown>) => void) | null = null;
let hostCapabilities = new Set<string>([TURN_PROMPT_CORRELATION_CAPABILITY]);
let controlCalls: Array<{ operation: string; input: Record<string, unknown>; options?: unknown }> = [];
let queryCalls: Array<{ query: string; input: unknown }> = [];
let controlHandler: (() => Promise<unknown>) | null = null;
let reconnectHandlers = new Set<() => void>();
const client = {
	onFrame: (listener: (frame: Record<string, unknown>) => void): (() => void) => {
		frameListener = listener;
		return () => {
			if (frameListener === listener) frameListener = null;
		};
	},
	onReconnect: (listener: () => void): (() => void) => {
		reconnectHandlers.add(listener);
		return () => reconnectHandlers.delete(listener);
	},
	onReconnectFailed: (_listener: () => void): void => {},
	hasHostCapability: (capability: string): boolean => hostCapabilities.has(capability),
	request: async (): Promise<unknown> => responses.replay,
	query: async (query: string, input?: unknown): Promise<unknown> => {
		queryCalls.push({ query, input });
		if (query === "session.metadata") return responses.metadata;
		if (query === "context.get") return responses.context;
		if (query === "turn.result") return responses.turnResult;
		throw new Error(`unexpected query ${query}`);
	},
	control: async (operation: string, input: Record<string, unknown>, options?: unknown): Promise<unknown> => {
		controlCalls.push({ operation, input, options });
		return controlHandler ? await controlHandler() : responses.control;
	},
	close: async (): Promise<void> => {},
};
const emitFrame = (frame: Record<string, unknown>): void => {
	frameListener?.(frame);
};
const triggerReconnect = (): void => {
	for (const listener of [...reconnectHandlers]) listener();
};

beforeEach(() => {
	responses = validResponses();
	frameListener = null;
	hostCapabilities = new Set<string>([TURN_PROMPT_CORRELATION_CAPABILITY]);
	controlCalls = [];
	queryCalls = [];
	controlHandler = null;
	reconnectHandlers = new Set();
});

afterEach(() => {
	frameListener = null;
	hostCapabilities = new Set<string>();
	controlHandler = null;
	reconnectHandlers = new Set();
});

async function transport() {
	return await createSdkSessionTransport({
		repo: "/repo",
		sessionId: "session",
		connect: async () => client as unknown as SdkClient,
		readEndpoint: async () => ({ url: "ws://127.0.0.1:9", token: "token", pid: process.pid }),
	});
}

async function expectInvalidResponse(work: () => Promise<unknown>): Promise<void> {
	await expect(work()).rejects.toMatchObject({
		name: "HarnessSdkTransportError",
		code: "invalid_response",
	});
}

describe("SDK harness transport response validation", () => {
	it("rejects metadata missing required SDK fields", async () => {
		responses = validResponses();
		responses.metadata = page({ sessionId: "session", name: "Session", cwd: "/repo" });
		const sdkTransport = await transport();
		await expectInvalidResponse(() => sdkTransport.getState());
	});

	it("rejects malformed context and replay responses", async () => {
		responses = validResponses();
		responses.context = page({ isStreaming: false, steeringQueueDepth: 0 });
		const sdkTransport = await transport();
		await expectInvalidResponse(() => sdkTransport.getState());

		responses = validResponses();
		responses.replay = { type: "event_replay_result", id: "replay-id", ok: true, generation: 0, lastSeq: 0 };
		await expectInvalidResponse(transport);
	});

	it("rejects a non-boolean control acknowledgement and absent command id", async () => {
		responses = validResponses();
		const sdkTransport = await transport();
		responses.control = {
			type: "control_response",
			id: "control-id",
			ok: "true",
			result: { commandId: "command-id" },
		};
		await expectInvalidResponse(() => sdkTransport.sendPrompt("hello", { clientRef: "client-ref" }));

		responses.control = { type: "control_response", id: "control-id", ok: true, result: {} };
		await expectInvalidResponse(() => sdkTransport.sendPrompt("hello", { clientRef: "client-ref" }));
	});

	it("rejects a control result whose accepted field is false, missing, or non-boolean", async () => {
		responses = validResponses();
		const sdkTransport = await transport();
		responses.control = {
			type: "control_response",
			id: "control-id",
			ok: true,
			result: { commandId: "command-id", accepted: false },
		};
		await expectInvalidResponse(() => sdkTransport.sendPrompt("hello", { clientRef: "client-ref" }));

		responses.control = { type: "control_response", id: "control-id", ok: true, result: { commandId: "command-id" } };
		await expectInvalidResponse(() => sdkTransport.sendPrompt("hello", { clientRef: "client-ref" }));

		responses.control = {
			type: "control_response",
			id: "control-id",
			ok: true,
			result: { commandId: "command-id", accepted: "true" },
		};
		await expectInvalidResponse(() => sdkTransport.sendPrompt("hello", { clientRef: "client-ref" }));
	});

	it("accepts well-formed SDK state and control responses", async () => {
		responses = validResponses();
		const sdkTransport = await transport();
		await expect(sdkTransport.getState()).resolves.toEqual({
			isStreaming: false,
			steeringQueueDepth: 0,
			followupQueueDepth: 0,
		});
		await expect(sdkTransport.sendPrompt("hello", { clientRef: "client-ref" })).resolves.toEqual({
			commandId: "command-id",
			turnId: "turn-id",
			clientRef: "client-ref",
			ack: true,
		});
		const control = controlCalls[0];
		expect(control.operation).toBe("turn.prompt");
		expect(control.input).toEqual({ text: "hello", clientRef: "client-ref" });
		expect(control.options).toBeUndefined();
	});

	it("rejects a host without the prompt-correlation capability before dispatch", async () => {
		hostCapabilities = new Set();
		const sdkTransport = await transport();
		expect(sdkTransport.supportsPromptCorrelation?.()).toBe(false);
		await expect(sdkTransport.sendPrompt("hello", { clientRef: "client-ref" })).rejects.toMatchObject({
			name: "HarnessSdkTransportError",
			code: "unsupported_host",
			admitted: false,
		});
		expect(controlCalls).toHaveLength(0);
		await expect(sdkTransport.reconcilePrompt?.("client-ref")).resolves.toEqual({ status: "unsupported" });
	});

	it("marks capability loss before control dispatch as non-admitted", async () => {
		const sdkTransport = await transport();
		hostCapabilities = new Set();
		await expect(sdkTransport.sendPrompt("hello", { clientRef: "client-ref" })).rejects.toMatchObject({
			name: "HarnessSdkTransportError",
			code: "unsupported_host",
			admitted: false,
		});
		expect(controlCalls).toHaveLength(0);
	});

	it("propagates a synchronous SDK send failure as an explicit no-handoff rejection", async () => {
		const sdkTransport = await transport();
		controlHandler = async () => {
			throw new SdkClientError("unavailable", "SDK WebSocket send failed", new Error("EPIPE"), undefined, {
				transport: true,
				admitted: false,
			});
		};
		await expect(sdkTransport.sendPrompt("hello", { clientRef: "client-ref" })).rejects.toMatchObject({
			name: "SdkClientError",
			code: "unavailable",
			transport: true,
			admitted: false,
		});
	});

	it("requires the accepted commandId on a live agent_start and ignores unrelated turns", async () => {
		const sdkTransport = await transport();
		await sdkTransport.sendPrompt("hello", { clientRef: "client-ref" });
		const afterCursor = sdkTransport.eventCursor();
		emitFrame({ type: "event", payload: { type: "agent_start", sessionId: "session" } });
		emitFrame({
			type: "event",
			payload: { type: "agent_start", sessionId: "session", commandId: "other-command" },
		});
		// clientRef is never inferred to equal the SDK commandId.
		emitFrame({
			type: "event",
			payload: { type: "agent_start", sessionId: "session", commandId: "client-ref" },
		});
		await expect(sdkTransport.waitForAgentStart(afterCursor, 20, "command-id")).resolves.toBeNull();

		emitFrame({
			type: "event",
			payload: { type: "agent_start", sessionId: "session", commandId: "command-id" },
		});
		await expect(sdkTransport.waitForAgentStart(afterCursor, 20, "command-id")).resolves.toEqual({
			cursor: afterCursor + 4,
		});
	});

	it("does not accept a mixed-version uncorrelated start after a valid ACK", async () => {
		const sdkTransport = await transport();
		await sdkTransport.sendPrompt("hello", { clientRef: "client-ref" });
		const afterCursor = sdkTransport.eventCursor();
		emitFrame({ type: "event", payload: { type: "agent_start", sessionId: "session" } });
		emitFrame({ type: "event", payload: { type: "agent_end", sessionId: "session" } });
		await expect(sdkTransport.waitForAgentStart(afterCursor, 20, "command-id")).resolves.toBeNull();
	});

	it("captures a correlated start that arrives before waitForAgentStart is called", async () => {
		const sdkTransport = await transport();
		controlHandler = async () => {
			emitFrame({
				type: "event",
				payload: { type: "agent_start", sessionId: "session", commandId: "command-id" },
			});
			return responses.control;
		};
		const afterCursor = sdkTransport.eventCursor();
		await sdkTransport.sendPrompt("hello", { clientRef: "client-ref" });
		await expect(sdkTransport.waitForAgentStart(afterCursor, 20, "command-id")).resolves.toEqual({
			cursor: afterCursor + 1,
		});
	});

	it("reconciles a durable prompt record through turn.result by clientRef", async () => {
		responses.turnResult = {
			type: "query_response",
			id: "query-id",
			ok: true,
			result: {
				status: "in_flight",
				commandId: "command-id",
				turnId: "turn-id",
				clientRef: "client-ref",
			},
		};
		const sdkTransport = await transport();
		await expect(sdkTransport.reconcilePrompt?.("client-ref")).resolves.toEqual({
			status: "in_flight",
			commandId: "command-id",
			turnId: "turn-id",
		});
		expect(queryCalls).toContainEqual({ query: "turn.result", input: { kind: "prompt", clientRef: "client-ref" } });

		responses.turnResult = {
			type: "query_response",
			id: "query-id",
			ok: true,
			result: {
				status: "admitted",
				commandId: "command-id",
				turnId: "turn-id",
				clientRef: "client-ref",
			},
		};
		await expect(sdkTransport.reconcilePrompt?.("client-ref")).resolves.toEqual({
			status: "admitted",
			commandId: "command-id",
			turnId: "turn-id",
		});

		responses.turnResult = {
			type: "query_response",
			id: "query-id",
			ok: true,
			result: {
				status: "failed",
				commandId: "command-id",
				clientRef: "client-ref",
				error: { code: "busy", admitted: false },
			},
		};
		await expect(sdkTransport.reconcilePrompt?.("client-ref")).resolves.toEqual({
			status: "failed",
			commandId: "command-id",
			errorCode: "busy",
			refusalNotAdmitted: true,
		});

		responses.turnResult = {
			type: "query_response",
			id: "query-id",
			ok: true,
			result: { status: "unknown", clientRef: "client-ref" },
		};
		await expect(sdkTransport.reconcilePrompt?.("client-ref")).resolves.toEqual({ status: "unknown" });
	});

	it("forwards host reconnects to transport subscribers", async () => {
		const sdkTransport = await transport();
		let reconnects = 0;
		const unsubscribe = sdkTransport.onReconnect?.(() => {
			reconnects += 1;
		});
		triggerReconnect();
		expect(reconnects).toBe(1);
		unsubscribe?.();
		triggerReconnect();
		expect(reconnects).toBe(1);
	});

	it("returns an agent_start observed while sendPrompt was awaiting its deferred control response", async () => {
		let frameListener: ((frame: Record<string, unknown>) => void) | undefined;
		const baseline = validResponses();
		const localClient = {
			onFrame: (listener: (frame: Record<string, unknown>) => void): (() => void) => {
				frameListener = listener;
				return () => {};
			},
			onReconnectFailed: (_listener: () => void): void => {},
			hasHostCapability: (capability: string): boolean => capability === TURN_PROMPT_CORRELATION_CAPABILITY,
			request: async (): Promise<unknown> => baseline.replay,
			query: async (query: string): Promise<unknown> =>
				query === "session.metadata" ? baseline.metadata : baseline.context,
			control: async (_operation: string, input: Record<string, unknown>): Promise<unknown> => {
				// SdkClient settles requests on a macrotask, so frames delivered in the same
				// tick as the control response reach onFrame before sendPrompt resolves.
				frameListener?.({
					type: "event",
					payload: { type: "agent_start", commandId: "command-id" },
				});
				const response = baseline.control as Record<string, unknown>;
				const result = response.result as Record<string, unknown>;
				return { ...response, result: { ...result, clientRef: input.clientRef } };
			},
			close: async (): Promise<void> => {},
		};
		const sdkTransport = await createSdkSessionTransport({
			repo: "/repo",
			sessionId: "session",
			connect: async () => localClient as unknown as SdkClient,
			readEndpoint: async () => ({ url: "ws://127.0.0.1:9", token: "token", pid: process.pid }),
		});
		const preSubmitCursor = sdkTransport.eventCursor();
		await expect(sdkTransport.sendPrompt("hello")).resolves.toMatchObject({
			commandId: "command-id",
			ack: true,
		});
		await expect(sdkTransport.waitForAgentStart(preSubmitCursor, 50, "command-id")).resolves.toEqual({
			cursor: preSubmitCursor + 1,
		});
	});
});
describe("SDK harness child lifecycle", () => {
	it("awaits spawned-child cleanup before reporting discovery failure", async () => {
		const releaseStop = Promise.withResolvers<void>();
		let stopStarted = false;
		let settled = false;
		const pending = createSdkSessionTransport({
			repo: "/repo",
			sessionId: "missing",
			discoveryTimeoutMs: 0,
			readEndpoint: async () => null,
			spawn: () => ({
				async stop() {
					stopStarted = true;
					await releaseStop.promise;
				},
			}),
		});
		const outcome = pending.then(
			() => undefined,
			error => error,
		);
		void outcome.then(() => {
			settled = true;
		});

		await Bun.sleep(0);
		expect(stopStarted).toBe(true);
		expect(settled).toBe(false);
		releaseStop.resolve();
		const error = await outcome;
		expect(error).toMatchObject({ name: "HarnessSdkTransportError", code: "endpoint_unavailable" });
	});

	it("awaits spawned-child cleanup when the connected transport closes", async () => {
		responses = validResponses();
		const releaseStop = Promise.withResolvers<void>();
		let endpointReads = 0;
		let stopStarted = false;
		const sdkTransport = await createSdkSessionTransport({
			repo: "/repo",
			sessionId: "session",
			discoveryTimeoutMs: 1_000,
			readEndpoint: async () =>
				endpointReads++ === 0 ? null : { url: "ws://127.0.0.1:9", token: "token", pid: process.pid },
			spawn: () => ({
				async stop() {
					stopStarted = true;
					await releaseStop.promise;
				},
			}),
			connect: async () => client as unknown as SdkClient,
		});
		let closed = false;
		const close = sdkTransport.close().then(() => {
			closed = true;
		});

		await Bun.sleep(0);
		expect(stopStarted).toBe(true);
		expect(closed).toBe(false);
		releaseStop.resolve();
		await close;
		expect(closed).toBe(true);
	});

	it("preserves client and spawned-child close failures", async () => {
		responses = validResponses();
		const clientCloseError = new Error("SDK client close failed");
		const childStopError = new Error("exact child did not exit");
		let endpointReads = 0;
		const sdkTransport = await createSdkSessionTransport({
			repo: "/repo",
			sessionId: "close-failures",
			discoveryTimeoutMs: 1_000,
			readEndpoint: async () =>
				endpointReads++ === 0 ? null : { url: "ws://127.0.0.1:9", token: "token", pid: process.pid },
			spawn: () => ({
				async stop() {
					throw childStopError;
				},
			}),
			connect: async () =>
				({
					...client,
					async close(): Promise<void> {
						throw clientCloseError;
					},
				}) as unknown as SdkClient,
		});

		const error = await sdkTransport.close().then(
			() => undefined,
			failure => failure,
		);

		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors).toEqual([clientCloseError, childStopError]);
	});

	it("preserves discovery timeout and spawned-child cleanup failures", async () => {
		const cleanupError = new Error("exact child did not exit");
		const error = await createSdkSessionTransport({
			repo: "/repo",
			sessionId: "missing",
			discoveryTimeoutMs: 0,
			readEndpoint: async () => null,
			spawn: () => ({
				async stop() {
					throw cleanupError;
				},
			}),
		}).then(
			() => undefined,
			failure => failure,
		);

		expect(error).toBeInstanceOf(AggregateError);
		const causes = (error as AggregateError).errors;
		expect(causes[0]).toMatchObject({ name: "HarnessSdkTransportError", code: "endpoint_unavailable" });
		expect(causes[1]).toBe(cleanupError);
	});

	it("awaits spawned-child stop exactly once when a post-spawn discovery read throws", async () => {
		const releaseStop = Promise.withResolvers<void>();
		let reads = 0;
		let stopCalls = 0;
		let stopStarted = false;
		let settled = false;
		const discoveryError = new Error("endpoint read became unreadable");
		const pending = createSdkSessionTransport({
			repo: "/repo",
			sessionId: "throws",
			discoveryTimeoutMs: 1_000,
			readEndpoint: async () => {
				reads += 1;
				// First read (before spawn) reports no endpoint; the second read, inside the
				// post-spawn discovery loop, throws — reproducing the orphaned-child path.
				if (reads === 1) return null;
				throw discoveryError;
			},
			spawn: () => ({
				async stop() {
					stopCalls += 1;
					stopStarted = true;
					await releaseStop.promise;
				},
			}),
		});
		const outcome = pending.then(
			() => undefined,
			error => error,
		);
		void outcome.then(() => {
			settled = true;
		});

		// The discovery loop sleeps DISCOVERY_POLL_MS before its first post-spawn read.
		await Bun.sleep(80);
		expect(stopStarted).toBe(true);
		expect(stopCalls).toBe(1);
		expect(settled).toBe(false);

		releaseStop.resolve();
		const error = await outcome;
		expect(stopCalls).toBe(1);
		expect(settled).toBe(true);
		expect(error).toBe(discoveryError);
	});

	it("aggregates discovery and cleanup causes when both fail after spawn", async () => {
		const discoveryError = new Error("endpoint discovery read failed");
		const cleanupError = new Error("exact child did not exit");
		let reads = 0;
		let stopCalls = 0;
		const error = await createSdkSessionTransport({
			repo: "/repo",
			sessionId: "throws-and-cleanup-fails",
			discoveryTimeoutMs: 1_000,
			readEndpoint: async () => {
				reads += 1;
				if (reads === 1) return null;
				throw discoveryError;
			},
			spawn: () => ({
				async stop() {
					stopCalls += 1;
					throw cleanupError;
				},
			}),
		}).then(
			() => undefined,
			failure => failure,
		);

		expect(stopCalls).toBe(1);
		expect(error).toBeInstanceOf(AggregateError);
		expect((error as AggregateError).errors).toEqual([discoveryError, cleanupError]);
	});
	it("does not signal an already-exited exact child and memoizes verified cleanup", async () => {
		const signals: NodeJS.Signals[] = [];
		const child = {
			exitCode: 0,
			exited: Promise.resolve(0),
			kill(signal: number | NodeJS.Signals = "SIGTERM") {
				if (typeof signal === "string") signals.push(signal);
			},
		};
		const session = ownedHarnessSessionForTest(child, { termGraceMs: 1, killVerifyMs: 1 });

		const first = session.stop();
		const concurrent = session.stop();
		expect(concurrent).toBe(first);
		await first;
		expect(signals).toEqual([]);
		expect(session.stop()).toBe(first);
	});

	it("allows exact-child cleanup to retry after unverified termination", async () => {
		const exit = Promise.withResolvers<number>();
		const signals: NodeJS.Signals[] = [];
		const child = {
			exitCode: null as number | null,
			exited: exit.promise,
			kill(signal: number | NodeJS.Signals = "SIGTERM") {
				if (typeof signal === "string") signals.push(signal);
			},
		};
		const session = ownedHarnessSessionForTest(child, { termGraceMs: 1, killVerifyMs: 1 });

		const first = session.stop();
		await expect(first).rejects.toMatchObject({
			name: "HarnessSdkTransportError",
			code: "endpoint_unavailable",
		});
		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);

		child.exitCode = 0;
		exit.resolve(0);
		const retry = session.stop();
		expect(retry).not.toBe(first);
		await retry;
		expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
		expect(session.stop()).toBe(retry);
	});
});
