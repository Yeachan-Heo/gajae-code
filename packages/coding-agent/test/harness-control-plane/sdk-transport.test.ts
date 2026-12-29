import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { callEndpoint } from "../../src/harness-control-plane/control-endpoint";
import { RuntimeOwner } from "../../src/harness-control-plane/owner";
import { createSdkSessionTransport, ownedHarnessSessionForTest } from "../../src/harness-control-plane/sdk-transport";
import { PromptNotAdmittedError, singleFlightAccept } from "../../src/harness-control-plane/session-transport";
import {
	readEvents,
	readReceiptIndex,
	readSessionState,
	writeSessionState,
} from "../../src/harness-control-plane/storage";
import { SESSION_SCHEMA_VERSION, type SessionHandle } from "../../src/harness-control-plane/types";
import type { SdkClient } from "../../src/sdk/client";
import { SdkClientError, SdkPreparedDispatchError } from "../../src/sdk/client/client";
import { SessionEventStream } from "../../src/sdk/host/events";
import { TURN_PROMPT_CORRELATION_CAPABILITY } from "../../src/sdk/prompt-status";
import { MODEL_NOT_SELECTED_CODE, MODEL_NOT_SELECTED_PUBLIC_MESSAGE } from "../../src/setup/model-onboarding-guidance";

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

const withEchoedClientRef = (response: unknown, input: Record<string, unknown>): unknown => {
	if (!response || typeof response !== "object" || Array.isArray(response)) return response;
	const record = response as Record<string, unknown>;
	if (!record.result || typeof record.result !== "object" || Array.isArray(record.result)) return response;
	return { ...record, result: { ...(record.result as Record<string, unknown>), clientRef: input.clientRef } };
};

let responses = validResponses();
let frameListener: ((frame: Record<string, unknown>) => void) | null = null;
let hostCapabilities = new Set<string>([TURN_PROMPT_CORRELATION_CAPABILITY]);
let controlCalls: Array<{ operation: string; input: Record<string, unknown>; options?: unknown }> = [];
let queryCalls: Array<{ query: string; input: unknown }> = [];
let controlHandler: (() => Promise<unknown>) | null = null;
let reconnectHandlers = new Set<() => void>();
const client = {
	onFrame: (listener: (frame: Record<string, unknown>) => void): void => {
		frameListener = listener;
	},
	onReconnect: (listener: () => void): (() => void) => {
		reconnectHandlers.add(listener);
		return () => reconnectHandlers.delete(listener);
	},
	onDisconnect:
		(_listener: () => void): (() => void) =>
		() => {},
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
		return controlHandler ? await controlHandler() : withEchoedClientRef(responses.control, input);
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

async function transport(sdk = client) {
	return await createSdkSessionTransport({
		repo: "/repo",
		sessionId: "session",
		connect: async () => sdk as unknown as SdkClient,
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

	it("reports a prompt as not admitted only when the SDK proves it did not run", async () => {
		responses = validResponses();
		let failure!: Error;
		let controlCalls = 0;
		let options: unknown;
		const sdkTransport = await transport({
			...client,
			control: async (...args: unknown[]) => {
				controlCalls++;
				options = args[2];
				throw failure;
			},
		});
		for (const proven of [
			new SdkClientError(MODEL_NOT_SELECTED_CODE, MODEL_NOT_SELECTED_PUBLIC_MESSAGE, { admitted: false }),
			new SdkClientError("invalid_input", "refused", { admitted: false }),
			new SdkPreparedDispatchError(new SdkClientError("connection_closed", "not sent")),
		]) {
			failure = proven;
			const error = await sdkTransport.sendPrompt("hello").catch(e => e);
			expect(error).toBeInstanceOf(PromptNotAdmittedError);
			expect(error).toMatchObject({ message: proven.message, cause: proven });
		}
		expect(options).toMatchObject({ connectedOnly: true });
		for (const unproven of [
			new SdkClientError(MODEL_NOT_SELECTED_CODE, MODEL_NOT_SELECTED_PUBLIC_MESSAGE, {}),
			new SdkClientError("invalid_input", "refused without a marker", {}),
			new SdkClientError("uncertain_after_send", "reply lost"),
			new Error("socket failed"),
		]) {
			failure = unproven;
			const before = controlCalls;
			expect(await sdkTransport.sendPrompt("hello").catch(e => e)).toBe(unproven);
			expect(controlCalls - before).toBe(1);
		}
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
		expect(control.options).toMatchObject({ connectedOnly: true });
		expect(typeof (control.options as { idempotencyKey?: unknown }).idempotencyKey).toBe("string");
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
			name: "PromptNotAdmittedError",
			cause: {
				name: "SdkClientError",
				code: "unavailable",
				transport: true,
				admitted: false,
			},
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
		await expect(sdkTransport.waitForAgentStart(afterCursor, 20, "command-id")).resolves.toEqual({
			cursor: afterCursor + 1,
			commandIdMissing: true,
		});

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
		await expect(sdkTransport.waitForAgentStart(afterCursor, 20, "command-id")).resolves.toEqual({
			cursor: afterCursor + 1,
			commandIdMissing: true,
		});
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
		expect(sdkTransport.reconcilePrompt?.("client-ref")).resolves.toEqual({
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
				status: "terminal_ok",
				commandId: "command-id",
				turnId: "turn-id",
				clientRef: "client-ref",
				outcome: { kind: "stopped", reason: "cancelled", provenance: "client_cancel" },
			},
		};
		await expect(sdkTransport.reconcilePrompt?.("client-ref")).resolves.toEqual({
			status: "terminal_ok",
			commandId: "command-id",
			turnId: "turn-id",
			outcome: { kind: "stopped", reason: "cancelled", provenance: "client_cancel" },
		});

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
			...client,
			onFrame: (listener: (frame: Record<string, unknown>) => void): (() => void) => {
				frameListener = listener;
				return () => {};
			},
			onReconnect:
				(_listener: () => void): (() => void) =>
				() => {},
			onDisconnect:
				(_listener: () => void): (() => void) =>
				() => {},
			onReconnectFailed: (_listener: () => void): void => {},
			hasHostCapability: (capability: string): boolean => capability === TURN_PROMPT_CORRELATION_CAPABILITY,
			request: async (): Promise<unknown> => baseline.replay,
			query: async (query: string): Promise<unknown> =>
				query === "session.metadata" ? baseline.metadata : baseline.context,
			control: async (_operation: string, input: Record<string, unknown>): Promise<unknown> => {
				// SdkClient settles requests on a macrotask, so frames delivered in the same
				// tick as the control response reach onFrame before sendPrompt resolves.
				const frame = {
					type: "event",
					payload: { type: "agent_start", commandId: "command-id" },
				};
				frameListener?.(frame);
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

describe("SDK evidence for legacy finalizing recovery", () => {
	const correlation = { commandId: "previous", turnId: "turn-id" };
	const start = { type: "agent_start", ...correlation };
	const end = { type: "agent_end", ...correlation };
	const success = { ...end, outcome: { kind: "stopped", reason: "end_turn", provenance: "agent" } };
	const cancelled = { ...end, outcome: { kind: "stopped", reason: "cancelled", provenance: "client_cancel" } };
	// The SDK broadcasts turn boundaries without invocation correlation, even within a single command.
	const turn = [{ type: "turn_start" }, { type: "turn_end" }];
	const run = [start, ...turn, ...turn, success];

	async function restore(history: { type: string }[], generation = 0, ready = false) {
		const stream = new SessionEventStream({ generation });
		if (ready) stream.emit({ name: "session_ready", sessionId: "session" });
		const frame = (event: { type: string }) =>
			stream.emit({ kind: event.type, payload: { sessionId: "session", ...event } });
		for (const event of history) frame(event);
		responses = validResponses();
		responses.replay = {
			type: "event_replay_result",
			id: "replay-id",
			ok: true,
			generation,
			lastSeq: stream.sequence,
			...stream.replay(0, 0),
		};
		let emit!: (event: Record<string, unknown>) => void;
		let disconnect!: () => void;
		let reconnect!: () => void;
		const sdk = await transport({
			...client,
			onFrame: listener => {
				emit = listener;
			},
			onDisconnect: listener => {
				disconnect = listener;
				return () => {};
			},
			onReconnect: listener => {
				reconnect = listener;
				return () => {};
			},
		});
		// A legacy owner subscribes without a command ID. Historical frames are
		// evidence for recovery, not new live starts or completions.
		const received: Record<string, unknown>[] = [];
		sdk.onEventFrame?.(event => received.push(event));
		expect(received).toEqual([]);
		return { sdk, live: (event: { type: string }) => emit(frame(event)), disconnect, reconnect };
	}

	for (const interruption of ["disconnect", "later command"]) {
		it(`recognizes a single multi-turn command only until ${interruption}`, async () => {
			const { sdk, live, disconnect, reconnect } = await restore(run);
			expect(sdk.initialReplay).toBe("complete");
			expect(sdk.legacyCompletedCommandId).toBe(correlation.commandId);
			if (interruption === "disconnect") {
				disconnect();
				expect(sdk.legacyCompletedCommandId).toBeUndefined();
				reconnect();
			} else {
				const next = { commandId: "other", turnId: "other-turn" };
				live({ ...start, ...next });
				expect(sdk.legacyCompletedCommandId).toBeUndefined();
				live({ ...success, ...next });
			}
			expect(sdk.legacyCompletedCommandId).toBeUndefined();
		});
	}

	for (const [reason, history] of Object.entries({
		"foreign command": [start, ...turn, { ...success, commandId: "other" }],
		"foreign turn": [start, ...turn, { ...success, turnId: "other" }],
		"second command": [...run, { ...start, commandId: "other", turnId: "other-turn" }],
		cancelled: [start, ...turn, cancelled],
		"missing outcome": [start, ...turn, end],
		"missing start": [...turn, success],
		"maintenance checkpoint": [start, ...turn, { type: "agent_end" }],
		"host run": [{ type: "agent_start" }, ...turn, { type: "agent_end" }],
	})) {
		it(`withholds legacy completion evidence for ${reason}`, async () => {
			const { sdk } = await restore(history);
			expect(sdk.legacyCompletedCommandId).toBeUndefined();
		});
	}

	it("does not complete a partial initial replay with a matching live terminal", async () => {
		const { sdk, live } = await restore([start, ...turn]);
		expect(sdk.legacyCompletedCommandId).toBeUndefined();
		live(success);
		expect(sdk.legacyCompletedCommandId).toBeUndefined();
	});

	it("recognizes the original host's complete generation without clearing its reset signal", async () => {
		const generation = Date.now();
		const { sdk } = await restore(run, generation, true);
		expect(sdk.initialReplay).toBe("gap");
		expect(sdk.legacyReplayGeneration).toBe(generation);
		expect(sdk.legacyCompletedCommandId).toBe(correlation.commandId);
	});

	it("accepts an early internal turn before the SDK publishes the correlated start", async () => {
		const { sdk } = await restore([turn[0], start, turn[1], success], Date.now(), true);
		expect(sdk.legacyCompletedCommandId).toBe(correlation.commandId);
	});

	it("rejects a generation reset without the original ready frame", async () => {
		const { sdk } = await restore(run, 1);
		expect(sdk.initialReplay).toBe("gap");
		expect(sdk.legacyCompletedCommandId).toBeUndefined();
	});
});

describe("SDK harness prompt acceptance", () => {
	const event = (type: string) => ({ type: "event", payload: { type } });
	const promptStart = () => ({
		type: "event",
		payload: { type: "agent_start", sessionId: "session", commandId: "command-id", turnId: "turn-id" },
	});

	it("does not reopen a terminal already observed before the SDK ACK", async () => {
		responses = validResponses();
		let reconnect!: () => void;
		let emit!: (frame: Record<string, unknown>) => void;
		let requests = 0;
		const sdk = await transport({
			...client,
			onReconnect: listener => {
				reconnect = listener;
				return () => {};
			},
			onFrame: listener => {
				emit = listener;
			},
			request: async () => {
				requests++;
				return responses.replay;
			},
			control: async (_operation: string, input: Record<string, unknown>) => {
				emit(promptStart());
				emit({ type: "event", payload: { type: "agent_end", commandId: "command-id" } });
				return withEchoedClientRef(responses.control, input);
			},
		});
		try {
			expect(await sdk.sendPrompt("first")).toMatchObject({ ack: true });
			reconnect();
			expect(requests).toBe(1);
		} finally {
			await sdk.close?.();
		}
		reconnect();
		expect(sdk.isLive?.()).toBe(false);
	});

	for (const scenario of [
		"live ACK",
		"restored ACK",
		"restored ACK with rejected replay retried on observe",
		"failed turn after ACK",
		"exhausted reconnect",
	]) {
		it(`settles only the acknowledged command on successful SDK reconnect: ${scenario}`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
			const sessionId = "session";
			const commandId = "command-id";
			const retry = scenario === "restored ACK with rejected replay retried on observe";
			const restored = scenario === "restored ACK" || retry;
			const retryGate = Promise.withResolvers<void>();
			const failed = scenario === "failed turn after ACK";
			const input = { goal: "finish", prompt: "finish", maxIterations: 0 };
			let owner: RuntimeOwner | undefined;
			try {
				const now = new Date().toISOString();
				await writeSessionState(root, {
					schemaVersion: SESSION_SCHEMA_VERSION,
					sessionId,
					lifecycle: restored ? "submitted" : "observing",
					promptCommandId: restored ? commandId : null,
					...(restored ? { promptStartPending: true } : {}),
					harness: "gajae-code",
					handle: { sessionId, harness: "gajae-code", workspace: root, branch: "feat/test" } as SessionHandle,
					retries: {},
					blockers: [],
					createdAt: now,
					updatedAt: now,
				});
				responses = validResponses();
				let sends = 0;
				let requests = 0;
				let exhausted!: () => void;
				let reconnect!: () => void;
				let emit!: (frame: Record<string, unknown>) => void;
				const sdk = await transport({
					...client,
					onReconnectFailed: listener => {
						exhausted = listener;
					},
					onReconnect: listener => {
						reconnect = listener;
						return () => {};
					},
					onFrame: listener => {
						emit = listener;
					},
					request: async (...args: unknown[]) => {
						expect(args[0]).toMatchObject({ type: "event_replay" });
						requests++;
						if (retry && requests === 2) throw new Error("reconnect replay rejected");
						if (retry && requests === 3) await retryGate.promise;
						return responses.replay;
					},
					control: async (_operation: string, input: Record<string, unknown>) => {
						sends++;
						emit(promptStart());
						return withEchoedClientRef(responses.control, input);
					},
				});
				owner = new RuntimeOwner({ root, sessionId, transport: sdk, acceptanceTimeoutMs: 100 });
				const { socketPath } = await owner.start();
				if (!restored) {
					expect(await callEndpoint(socketPath, { verb: "submit", input })).toMatchObject({ ok: true });
				}
				expect((await readSessionState(root, sessionId))?.promptCommandId).toBe(commandId);
				const ends = async () =>
					(await readEvents(root, sessionId, 0)).filter(
						event => event.kind === "rpc_agent_completed" || event.kind === "rpc_agent_failed",
					);
				const observe = async () => {
					expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
				};
				const drainReplay = async () => {
					const turn = Promise.withResolvers<void>();
					setImmediate(turn.resolve);
					await turn.promise;
				};
				const replay = async (events: Record<string, unknown>[]) => {
					responses.replay = {
						type: "event_replay_result",
						id: "r",
						ok: true,
						generation: 0,
						lastSeq: events.length,
						events,
					};
					const before = requests;
					reconnect();
					// The SDK callback returns void. Let the in-memory replay resolve, then drain the owner's frame queue.
					await drainReplay();
					expect(requests).toBe(before + 1);
					await observe();
				};
				const foreign = { type: "event", payload: { type: "agent_end", sessionId, commandId: "other" } };
				for (const events of retry ? [] : [[], [foreign]]) {
					await replay(events);
					expect(await ends()).toHaveLength(0);
					for (const verb of ["submit", "operate"]) {
						expect(await callEndpoint(socketPath, { verb, input })).toMatchObject({ ok: false });
					}
					expect(sends).toBe(restored ? 0 : 1);
				}
				const end = {
					type: "event",
					payload: { type: "agent_end", sessionId, commandId, ...(failed ? { outcome: { kind: "failed" } } : {}) },
				};
				if (scenario === "exhausted reconnect") {
					exhausted();
					expect(sdk.isLive?.()).toBe(false);
				}
				if (retry) {
					// One reconnect rejects; only the owner's observe may start the next request.
					await replay([promptStart(), foreign, end, end]);
					expect(requests).toBe(3);
					expect(await ends()).toHaveLength(0);
					expect((await readSessionState(root, sessionId))?.promptStartPending).toBe(true);
					await observe();
					expect(requests).toBe(3);
					retryGate.resolve();
					await drainReplay();
					await observe();
					expect(requests).toBe(3);
					expect(await sdk.waitForAgentStart(0, 0, commandId)).toBeNull();
				} else {
					await replay([foreign, end, end]);
				}
				expect(sdk.isLive?.()).toBe(true);
				const settled = await ends();
				expect(settled).toHaveLength(1);
				expect(settled[0]).toMatchObject({
					kind: failed ? "rpc_agent_failed" : "rpc_agent_completed",
					evidence: { commandId },
				});
				const state = await readSessionState(root, sessionId);
				expect(state?.promptStartPending).toBeUndefined();
				if (failed) {
					expect(state?.lifecycle).toBe("blocked");
					expect(state?.completionEventId).toBeUndefined();
					expect(await callEndpoint(socketPath, { verb: "operate", input })).toMatchObject({
						ok: false,
						evidence: { reason: "prompt-terminal-failed" },
					});
				} else {
					expect(state).toMatchObject({ lifecycle: "finalizing", completionEventId: settled[0]?.eventId });
				}
				expect(await callEndpoint(socketPath, { verb: "submit", input })).toMatchObject({ ok: false });
				expect(await readReceiptIndex(root, sessionId, "completion")).toHaveLength(0);
				expect(sends).toBe(restored ? 0 : 1);
			} finally {
				try {
					await owner?.stop();
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			}
		});
	}

	for (const scenario of ["legacy submitted", "generation_reset", "sequence_gap", "empty replay"]) {
		it(`fences an unresolved prior command on idle restore: ${scenario}`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
			const sessionId = "session";
			const legacy = scenario === "legacy submitted";
			const now = new Date().toISOString();
			let owner: RuntimeOwner | undefined;
			try {
				await writeSessionState(root, {
					schemaVersion: SESSION_SCHEMA_VERSION,
					sessionId,
					...(legacy
						? { lifecycle: "submitted" as const }
						: { lifecycle: "observing" as const, promptCommandId: "previous" }),
					harness: "gajae-code",
					handle: { sessionId, harness: "gajae-code", workspace: root, branch: "feat/test" } as SessionHandle,
					retries: {},
					blockers: [],
					createdAt: now,
					updatedAt: now,
				});
				responses = validResponses();
				if (scenario === "generation_reset" || scenario === "sequence_gap") {
					const gap =
						scenario === "generation_reset"
							? { kind: scenario, fromGeneration: 0, toGeneration: 1 }
							: { kind: scenario, fromSeq: 1, toSeq: 5 };
					responses.replay = {
						type: "event_replay_result",
						id: "replay-id",
						ok: true,
						generation: scenario === "generation_reset" ? 1 : 0,
						lastSeq: 6,
						gap: { ...gap, resyncQueries: [] },
						events: [promptStart()],
					};
				}
				let sends = 0;
				let emit!: (frame: Record<string, unknown>) => void;
				const sdk = await transport({
					...client,
					onFrame: listener => {
						emit = listener;
					},
					control: async (_operation: string, input: Record<string, unknown>) => {
						sends++;
						return withEchoedClientRef(responses.control, input);
					},
				});
				owner = new RuntimeOwner({ root, sessionId, transport: sdk, acceptanceTimeoutMs: 5 });
				const { socketPath } = await owner.start();
				const reason = legacy
					? "prompt-identity-unknown"
					: scenario === "empty replay"
						? "prompt-terminal-pending"
						: "prompt-replay-gap";
				expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({
					evidence: { observation: { readyForSubmit: false, submitUnavailableReason: reason } },
					nextAllowedActions: expect.arrayContaining([
						...["submit", "recover", "validate", "finalize"].map(verb => ({ verb, available: false, reason })),
						{ verb: "retire", available: true },
					]),
				});
				for (const verb of ["operate", "submit", "validate", "finalize", "recover"]) {
					const result = await callEndpoint(socketPath, {
						verb,
						input: { goal: "finish", prompt: "finish", maxIterations: 0 },
					});
					expect(sends).toBe(0);
					expect(result).toMatchObject({ ok: false, evidence: { reason } });
				}
				emit({ type: "event", payload: { type: "agent_end", commandId: "previous" } });
				await callEndpoint(socketPath, { verb: "observe", input: {} });
				const state = await readSessionState(root, sessionId);
				expect(state?.lifecycle).toBe(legacy ? "submitted" : "finalizing");
				expect((await readEvents(root, sessionId, 0)).filter(e => e.kind === "rpc_agent_completed")).toHaveLength(
					legacy ? 0 : 1,
				);
			} finally {
				try {
					await owner?.stop();
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			}
		});
	}

	for (const scenario of ["matching", "displaced by validation", "empty", "foreign", "failed"]) {
		it(`restores finalizing without its durable completion event: ${scenario} replay`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
			const sessionId = "session";
			const commandId = "previous";
			const completionEventId = "missing-end";
			const input = { goal: "finish", prompt: "finish", maxIterations: 0 };
			let owner: RuntimeOwner | undefined;
			let sends = 0;
			let emit!: (frame: Record<string, unknown>) => void;
			const startOwner = async () => {
				const sdk = await transport({
					...client,
					onFrame: listener => {
						emit = listener;
					},
					control: async (_operation: string, input: Record<string, unknown>) => {
						sends++;
						return withEchoedClientRef(responses.control, input);
					},
				});
				owner = new RuntimeOwner({
					root,
					sessionId,
					transport: sdk,
					acceptanceTimeoutMs: 5,
					validationCommands: [{ name: "test", command: "fixture-test" }],
					finalizeChecks: {
						runValidation: async spec => ({ exactCommand: spec.command, cwd: ".", exitStatus: 0, pass: true }),
						resolveCommit: async () => "abc123",
						commitOnBranch: async () => true,
						prOrIssue: async () => ({ prUrl: "https://example.invalid/pr/1", issueArtifact: null }),
					},
				});
				return (await owner.start()).socketPath;
			};
			const ends = async () =>
				(await readEvents(root, sessionId, 0)).filter(
					event => event.kind === "rpc_agent_completed" || event.kind === "rpc_agent_failed",
				);
			try {
				const now = new Date().toISOString();
				await writeSessionState(root, {
					schemaVersion: SESSION_SCHEMA_VERSION,
					sessionId,
					lifecycle: scenario === "displaced by validation" ? "validating" : "finalizing",
					promptCommandId: commandId,
					completionEventId,
					harness: "gajae-code",
					handle: { sessionId, harness: "gajae-code", workspace: root, branch: "feat/test" } as SessionHandle,
					retries: {},
					blockers: [],
					createdAt: now,
					updatedAt: now,
				});
				const end = {
					type: "event",
					payload: {
						type: "agent_end",
						sessionId,
						commandId,
						...(scenario === "failed" ? { outcome: { kind: "failed" } } : {}),
					},
				};
				const foreign = { type: "event", payload: { type: "agent_end", sessionId, commandId: "other" } };
				const events = scenario === "empty" ? [] : scenario === "foreign" ? [foreign] : [end, end];
				responses = validResponses();
				responses.replay = {
					type: "event_replay_result",
					id: "r",
					ok: true,
					generation: 0,
					lastSeq: events.length,
					events,
				};
				let socketPath = await startOwner();
				if (scenario === "empty" || scenario === "foreign") {
					for (const verb of ["submit", "operate"]) {
						expect(await callEndpoint(socketPath, { verb, input })).toMatchObject({
							ok: false,
							evidence: { reason: "prompt-terminal-pending" },
						});
					}
					expect(sends).toBe(0);
					expect(await ends()).toHaveLength(0);
					expect(await readReceiptIndex(root, sessionId, "completion")).toHaveLength(0);
					emit(end);
					await callEndpoint(socketPath, { verb: "observe", input: {} });
				}
				if (scenario === "failed") {
					expect(await callEndpoint(socketPath, { verb: "operate", input })).toMatchObject({
						ok: false,
						evidence: { reason: "prompt-terminal-failed" },
					});
					expect((await readSessionState(root, sessionId))?.lifecycle).toBe("blocked");
					const failures = await ends();
					expect(failures).toHaveLength(1);
					expect(failures[0]).toMatchObject({ kind: "rpc_agent_failed", evidence: { commandId } });
					expect(await readReceiptIndex(root, sessionId, "completion")).toHaveLength(0);
					expect(sends).toBe(0);
					return;
				}
				const repaired = await ends();
				expect(repaired).toHaveLength(1);
				expect(repaired[0]).toMatchObject({
					kind: "rpc_agent_completed",
					eventId: completionEventId,
					evidence: { commandId },
				});
				if (scenario === "matching") {
					await owner?.stop();
					socketPath = await startOwner();
				}
				expect(await callEndpoint(socketPath, { verb: "operate", input })).toMatchObject({
					ok: true,
					evidence: { operate: { completed: true } },
				});
				expect((await readSessionState(root, sessionId))?.lifecycle).toBe("completed");
				expect(await readReceiptIndex(root, sessionId, "completion")).toHaveLength(1);
				expect(await ends()).toEqual(repaired);
				expect(sends).toBe(0);
			} finally {
				try {
					await owner?.stop();
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			}
		});
	}

	for (const scenario of [
		"replayed completion",
		"replayed failure",
		"early live completion",
		"foreign end only",
		"validation blocked",
	]) {
		it(`recovers a submitted ACK across owner attachment: ${scenario}`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
			const sessionId = "session";
			const commandId = "command-id";
			const failed = scenario === "replayed failure";
			let owner: RuntimeOwner | undefined;
			try {
				const now = new Date().toISOString();
				await writeSessionState(root, {
					schemaVersion: SESSION_SCHEMA_VERSION,
					sessionId,
					lifecycle: "submitted",
					promptStartPending: true,
					promptCommandId: commandId,
					harness: "gajae-code",
					handle: { sessionId, harness: "gajae-code", workspace: root, branch: "feat/test" } as SessionHandle,
					retries: {},
					blockers: [],
					createdAt: now,
					updatedAt: now,
				});
				const end = {
					type: "event",
					payload: { type: "agent_end", sessionId, commandId, ...(failed ? { outcome: { kind: "failed" } } : {}) },
				};
				const foreign = { type: "event", payload: { type: "agent_end", sessionId, commandId: "other" } };
				const events: Record<string, unknown>[] = [foreign, promptStart()];
				if (scenario === "replayed completion" || failed || scenario === "validation blocked")
					events.push(end, end);
				responses = validResponses();
				responses.replay = {
					type: "event_replay_result",
					id: "r",
					ok: true,
					generation: 0,
					lastSeq: events.length,
					events,
				};
				let sends = 0;
				let emit!: (frame: Record<string, unknown>) => void;
				const sdk = await transport({
					...client,
					onFrame: listener => {
						emit = listener;
					},
					control: async (_operation: string, input: Record<string, unknown>) => {
						sends++;
						return withEchoedClientRef(responses.control, input);
					},
				});
				if (scenario === "early live completion") emit(end);
				owner = new RuntimeOwner({ root, sessionId, transport: sdk });
				const { socketPath } = await owner.start();
				await expect(sdk.waitForAgentStart(0, 5, commandId)).resolves.toBeNull();
				await callEndpoint(socketPath, { verb: "observe", input: {} });
				expect(await callEndpoint(socketPath, { verb: "submit", input: { prompt: "finish" } })).toMatchObject({
					ok: false,
				});
				expect(sends).toBe(0);
				const state = await readSessionState(root, sessionId);
				expect(state?.promptCommandId).toBe(commandId);
				const ends = (await readEvents(root, sessionId, 0)).filter(
					event => event.kind === "rpc_agent_completed" || event.kind === "rpc_agent_failed",
				);
				if (scenario === "foreign end only") {
					expect(ends).toHaveLength(0);
					expect(state).toMatchObject({ lifecycle: "submitted", promptStartPending: true });
					return;
				}
				expect(ends).toHaveLength(1);
				expect(ends[0]).toMatchObject({
					kind: failed ? "rpc_agent_failed" : "rpc_agent_completed",
					evidence: { commandId },
				});
				expect(state?.promptStartPending).toBeUndefined();
				if (failed) {
					expect(state?.lifecycle).toBe("blocked");
					expect(state?.blockers).toContain("prompt-terminal-failed");
					expect(state?.completionEventId).toBeUndefined();
				} else {
					expect(state).toMatchObject({ lifecycle: "finalizing", completionEventId: ends[0]?.eventId });
					if (scenario === "validation blocked") {
						await callEndpoint(socketPath, { verb: "finalize", input: {} });
						const blocked = await readSessionState(root, sessionId);
						// Validation blocks completion, not the already acknowledged dispatch.
						expect(blocked).toMatchObject({
							lifecycle: "finalizing",
							promptCommandId: commandId,
							completionEventId: ends[0]?.eventId,
						});
						expect(blocked?.blockers.length).toBeGreaterThan(0);
						await owner.stop();
						owner = new RuntimeOwner({ root, sessionId, transport: await transport(client) });
						await owner.start();
						expect(await readSessionState(root, sessionId)).toEqual(blocked);
						expect((await readEvents(root, sessionId, 0)).filter(e => e.kind === "rpc_agent_completed")).toEqual(
							ends,
						);
					}
				}
			} finally {
				try {
					await owner?.stop();
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			}
		});
	}

	it("retains the live start cursor when the entire turn arrives before control resolves", async () => {
		responses = validResponses();
		let emit!: (frame: Record<string, unknown>) => void;
		const sdk = await transport({
			...client,
			onFrame: listener => {
				emit = listener;
			},
			control: async (_operation: string, input: Record<string, unknown>) => {
				emit(promptStart());
				emit(event("agent_start"));
				emit({ type: "event", payload: { type: "agent_start", commandId: "other-command" } });
				emit(event("tool_execution_start"));
				emit(event("agent_end"));
				return withEchoedClientRef(responses.control, input);
			},
		});
		await expect(singleFlightAccept(sdk, "hello", 50)).resolves.toMatchObject({
			accepted: true,
			preSubmitCursor: 0,
			agentStartCursor: 1,
		});
		expect(sdk.eventCursor()).toBe(5);
		await expect(sdk.waitForAgentStart(1, 5)).resolves.toBeNull();
	});

	it("does not share a start with an overlapping submission and releases the guard after errors", async () => {
		responses = validResponses();
		let emit!: (frame: Record<string, unknown>) => void;
		let calls = 0;
		const sent = Promise.withResolvers<void>();
		const ack = Promise.withResolvers<void>();
		const sdk = await transport({
			...client,
			onFrame: listener => {
				emit = listener;
			},
			control: async (_operation: string, input: Record<string, unknown>) => {
				calls++;
				if (calls === 1) {
					sent.resolve();
					await ack.promise;
				} else if (calls === 2) throw new Error("control failed");
				else if (calls === 4) emit(promptStart());
				return withEchoedClientRef(responses.control, input);
			},
		});
		const first = singleFlightAccept(sdk, "first", 100);
		await sent.promise;
		try {
			await expect(singleFlightAccept(sdk, "overlap", 100)).resolves.toMatchObject({
				accepted: false,
				commandId: null,
				reason: "pre-state-not-idle",
			});
			expect(calls).toBe(1);
		} finally {
			emit(promptStart());
			ack.resolve();
		}
		await expect(first).resolves.toMatchObject({ accepted: true, agentStartCursor: 1 });
		await expect(singleFlightAccept(sdk, "error", 100)).rejects.toThrow("control failed");
		await expect(singleFlightAccept(sdk, "timeout", 5)).resolves.toMatchObject({
			reason: "no-agent-start-within-timeout",
		});
		await expect(singleFlightAccept(sdk, "retry", 100)).resolves.toMatchObject({
			accepted: true,
			agentStartCursor: 2,
		});
	});

	it("does not credit a commandless host run that starts before the prompt ACK", async () => {
		responses = validResponses();
		let emit!: (frame: Record<string, unknown>) => void;
		const sdk = await transport({
			...client,
			onFrame: listener => {
				emit = listener;
			},
			control: async (_operation: string, input: Record<string, unknown>) => {
				emit(event("agent_start"));
				return withEchoedClientRef(responses.control, input);
			},
		});
		await expect(singleFlightAccept(sdk, "queued", 5)).resolves.toMatchObject({
			accepted: false,
			commandId: "command-id",
			reason: "no-agent-start-within-timeout",
			agentStartCursor: null,
		});
	});

	it("protects the matching start between ACK and wait, and ignores unrelated starts while waiting", async () => {
		responses = validResponses();
		let emit!: (frame: Record<string, unknown>) => void;
		const sdk = await transport({
			...client,
			onFrame: listener => {
				emit = listener;
			},
		});
		const { commandId } = await sdk.sendPrompt("hello");
		emit(promptStart());
		emit(event("agent_start"));
		await expect(sdk.waitForAgentStart(0, 5, commandId)).resolves.toEqual({ cursor: 1 });

		const waiting = sdk.waitForAgentStart(sdk.eventCursor(), 1000, commandId);
		emit({ ...event("agent_start"), commandId: "other-command" });
		emit(promptStart());
		await expect(waiting).resolves.toEqual({ cursor: 4 });

		const unrelated = sdk.waitForAgentStart(sdk.eventCursor(), 5, commandId);
		emit({ ...event("agent_start"), commandId: "other-command" });
		await expect(unrelated).resolves.toBeNull();
	});

	it("returns a defined result when the host starts without a commandId", async () => {
		responses = validResponses();
		let emit!: (frame: Record<string, unknown>) => void;
		const sdk = await transport({
			...client,
			onFrame: listener => {
				emit = listener;
			},
			control: async (_operation: string, input: Record<string, unknown>) => {
				setTimeout(() => emit(event("agent_start")), 0);
				return withEchoedClientRef(responses.control, input);
			},
		});
		const startedAt = Date.now();
		await expect(singleFlightAccept(sdk, "hello", 10_000)).resolves.toMatchObject({
			accepted: false,
			reason: "agent-start-without-command-id",
			commandId: "command-id",
			agentStartCursor: null,
		});
		expect(Date.now() - startedAt).toBeLessThan(1_000);
	});

	it("ignores a live start explicitly attributed to another command", async () => {
		responses = validResponses();
		let emit!: (frame: Record<string, unknown>) => void;
		const sdk = await transport({
			...client,
			onFrame: listener => {
				emit = listener;
			},
			control: async (_operation: string, input: Record<string, unknown>) => {
				emit({ ...event("agent_start"), commandId: "another-command" });
				emit({ type: "event", payload: { type: "agent_start", commandId: "another-command" } });
				return withEchoedClientRef(responses.control, input);
			},
		});
		await expect(singleFlightAccept(sdk, "hello", 5)).resolves.toMatchObject({
			accepted: false,
			agentStartCursor: null,
		});
	});

	it("requires a fresh live start, not replay, a previous start, or completion alone", async () => {
		responses = validResponses();
		responses.replay = {
			type: "event_replay_result",
			id: "r",
			ok: true,
			generation: 0,
			lastSeq: 1,
			events: [promptStart()],
		};
		let emit!: (frame: Record<string, unknown>) => void;
		const sdk = await transport({
			...client,
			onFrame: listener => {
				emit = listener;
			},
			control: async (_operation: string, input: Record<string, unknown>) => {
				emit(event("agent_end"));
				return withEchoedClientRef(responses.control, input);
			},
		});
		await expect(sdk.waitForAgentStart(0, 5)).resolves.toBeNull();
		emit(promptStart());
		await expect(singleFlightAccept(sdk, "hello", 5)).resolves.toMatchObject({
			accepted: false,
			reason: "no-agent-start-within-timeout",
			preSubmitCursor: 2,
			agentStartCursor: null,
		});
		const waiting = sdk.waitForAgentStart(sdk.eventCursor(), 1000);
		emit(event("agent_start"));
		await expect(waiting).resolves.toEqual({ cursor: 4 });
	});
});

describe("SDK harness terminal replay recovery", () => {
	const sessionId = "session";
	const commandId = "command-id";
	const tick = () => {
		const pending = Promise.withResolvers<void>();
		setImmediate(() => pending.resolve());
		return pending.promise;
	};
	const terminalEnd = (id = commandId) => ({
		type: "event",
		payload: { type: "agent_end", sessionId, commandId: id },
	});
	const foreignEnd = () => terminalEnd("other");
	const promptStart = () => ({
		type: "event",
		payload: { type: "agent_start", sessionId, commandId, turnId: "turn-id" },
	});
	const replayResponse = (events: Record<string, unknown>[], gap = false) => ({
		type: "event_replay_result",
		id: "r",
		ok: true,
		generation: 0,
		lastSeq: events.length,
		events,
		...(gap ? { gap: { kind: "sequence_gap", fromSeq: 0, toSeq: 1, resyncQueries: [] } } : {}),
	});
	const completionEvents = async (root: string) =>
		(await readEvents(root, sessionId, 0)).filter(
			event => event.kind === "rpc_agent_completed" || event.kind === "rpc_agent_failed",
		);
	const seedSubmitted = async (root: string) => {
		const now = new Date().toISOString();
		await writeSessionState(root, {
			schemaVersion: SESSION_SCHEMA_VERSION,
			sessionId,
			lifecycle: "submitted",
			promptStartPending: true,
			promptCommandId: commandId,
			harness: "gajae-code",
			handle: { sessionId, harness: "gajae-code", workspace: root, branch: "feat/test" } as SessionHandle,
			retries: {},
			blockers: [],
			createdAt: now,
			updatedAt: now,
		});
	};

	for (const replayState of ["empty", "gap"] as const) {
		it(`retries a successful reconnect replay without the terminal on a later observe: ${replayState}`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
			let owner: RuntimeOwner | undefined;
			try {
				await seedSubmitted(root);
				responses = validResponses();
				let requests = 0;
				let reconnect!: () => void;
				const sdk = await transport({
					...client,
					onReconnect: listener => {
						reconnect = listener;
						return () => {};
					},
					request: async () => {
						requests++;
						return responses.replay;
					},
				});
				owner = new RuntimeOwner({ root, sessionId, transport: sdk, acceptanceTimeoutMs: 100 });
				const { socketPath } = await owner.start();
				expect(requests).toBe(1);

				responses.replay = replayResponse([], replayState === "gap");
				reconnect();
				await tick();
				expect(requests).toBe(2);
				expect(await completionEvents(root)).toHaveLength(0);
				expect((await readSessionState(root, sessionId))?.promptStartPending).toBe(true);

				responses.replay = replayResponse([promptStart(), foreignEnd(), terminalEnd(), terminalEnd()]);
				expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
				await tick();
				expect(requests).toBe(3);
				expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
				const settled = await completionEvents(root);
				expect(settled).toHaveLength(1);
				expect(settled[0]).toMatchObject({ kind: "rpc_agent_completed", evidence: { commandId } });
			} finally {
				try {
					await owner?.stop();
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			}
		});
	}

	for (const replayState of ["empty", "gap"] as const) {
		it(`retries an initial replay without the terminal on a later observe: ${replayState}`, async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
			let owner: RuntimeOwner | undefined;
			try {
				await seedSubmitted(root);
				responses = validResponses();
				responses.replay = replayResponse([], replayState === "gap");
				let requests = 0;
				const sdk = await transport({
					...client,
					request: async () => {
						requests++;
						return responses.replay;
					},
				});
				owner = new RuntimeOwner({ root, sessionId, transport: sdk, acceptanceTimeoutMs: 100 });
				const { socketPath } = await owner.start();
				expect(requests).toBe(1);
				expect(await completionEvents(root)).toHaveLength(0);
				expect((await readSessionState(root, sessionId))?.promptStartPending).toBe(true);

				// The terminal lands in the retained event ring after attachment while
				// its live broadcast is dropped, so only observation retry can recover it.
				responses.replay = replayResponse([promptStart(), foreignEnd(), terminalEnd(), terminalEnd()]);
				expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
				await tick();
				expect(requests).toBe(2);
				expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
				const settled = await completionEvents(root);
				expect(settled).toHaveLength(1);
				expect(settled[0]).toMatchObject({ kind: "rpc_agent_completed", evidence: { commandId } });
			} finally {
				try {
					await owner?.stop();
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			}
		});
	}

	it("re-arms terminal replay retry after repeated failures", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
		let owner: RuntimeOwner | undefined;
		try {
			await seedSubmitted(root);
			responses = validResponses();
			let requests = 0;
			let reconnect!: () => void;
			const sdk = await transport({
				...client,
				onReconnect: listener => {
					reconnect = listener;
					return () => {};
				},
				request: async () => {
					requests++;
					if (requests >= 2 && requests <= 4) throw new Error("replay failed");
					return responses.replay;
				},
			});
			owner = new RuntimeOwner({ root, sessionId, transport: sdk, acceptanceTimeoutMs: 100 });
			const { socketPath } = await owner.start();
			const observe = async () => {
				expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
				await tick();
			};

			reconnect();
			await tick();
			expect(requests).toBe(2);
			expect(await completionEvents(root)).toHaveLength(0);

			responses.replay = replayResponse([promptStart(), terminalEnd(), terminalEnd()]);
			await observe();
			expect(requests).toBe(3);
			expect(await completionEvents(root)).toHaveLength(0);
			await observe();
			expect(requests).toBe(4);
			expect(await completionEvents(root)).toHaveLength(0);
			await observe();
			expect(requests).toBe(5);
			await observe();
			const settled = await completionEvents(root);
			expect(settled).toHaveLength(1);
			expect(settled[0]).toMatchObject({ kind: "rpc_agent_completed", evidence: { commandId } });
		} finally {
			try {
				await owner?.stop();
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	});

	it("starts only one replay when two observations race", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
		let owner: RuntimeOwner | undefined;
		try {
			await seedSubmitted(root);
			responses = validResponses();
			let requests = 0;
			let reconnect!: () => void;
			const replayStarted = Promise.withResolvers<void>();
			const replayGate = Promise.withResolvers<void>();
			const sdk = await transport({
				...client,
				onReconnect: listener => {
					reconnect = listener;
					return () => {};
				},
				request: async () => {
					requests++;
					if (requests === 2) throw new Error("reconnect replay rejected");
					if (requests === 3) {
						replayStarted.resolve();
						await replayGate.promise;
					}
					return responses.replay;
				},
			});
			owner = new RuntimeOwner({ root, sessionId, transport: sdk, acceptanceTimeoutMs: 100 });
			const { socketPath } = await owner.start();

			reconnect();
			await tick();
			expect(requests).toBe(2);
			responses.replay = replayResponse([terminalEnd(), terminalEnd()]);

			const first = callEndpoint(socketPath, { verb: "observe", input: {} });
			const second = callEndpoint(socketPath, { verb: "observe", input: {} });
			await replayStarted.promise;
			await Promise.all([first, second]);
			await tick();
			expect(requests).toBe(3);

			replayGate.resolve();
			await tick();
			expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
			const settled = await completionEvents(root);
			expect(settled).toHaveLength(1);
			expect(settled[0]).toMatchObject({ kind: "rpc_agent_completed", evidence: { commandId } });
			expect(requests).toBe(3);
		} finally {
			try {
				await owner?.stop();
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	});

	it("drops a replayed terminal from an older reconnect epoch", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "h"));
		let owner: RuntimeOwner | undefined;
		try {
			await seedSubmitted(root);
			responses = validResponses();
			let requests = 0;
			let reconnect!: () => void;
			const staleStarted = Promise.withResolvers<void>();
			const staleGate = Promise.withResolvers<void>();
			const sdk = await transport({
				...client,
				onReconnect: listener => {
					reconnect = listener;
					return () => {};
				},
				request: async () => {
					requests++;
					if (requests === 2) {
						staleStarted.resolve();
						await staleGate.promise;
						return replayResponse([terminalEnd()]);
					}
					if (requests === 3) return replayResponse([foreignEnd(), terminalEnd(), terminalEnd()]);
					return responses.replay;
				},
			});
			owner = new RuntimeOwner({ root, sessionId, transport: sdk, acceptanceTimeoutMs: 100 });
			const { socketPath } = await owner.start();

			reconnect();
			await staleStarted.promise;
			expect(requests).toBe(2);
			reconnect();
			await tick();
			expect(requests).toBe(3);
			expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
			expect(await completionEvents(root)).toHaveLength(1);

			staleGate.resolve();
			await tick();
			expect(await callEndpoint(socketPath, { verb: "observe", input: {} })).toMatchObject({ ok: true });
			const settled = await completionEvents(root);
			expect(settled).toHaveLength(1);
			expect(settled[0]).toMatchObject({ kind: "rpc_agent_completed", evidence: { commandId } });
			expect(requests).toBe(3);
		} finally {
			try {
				await owner?.stop();
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		}
	});

	for (const status of ["admitted", "accepted", "in_flight"] as const) {
		it(`arms terminal recovery when reconciliation discovers an ${status} command`, async () => {
			responses = validResponses();
			responses.turnResult = {
				type: "query_response",
				id: "query-id",
				ok: true,
				result: { status, commandId, turnId: "turn-id", clientRef: "client-ref" },
			};
			let disconnect: (() => void) | undefined;
			let reconnect: (() => void) | undefined;
			let connects = 0;
			const localClient = {
				...client,
				onDisconnect: (listener: () => void): (() => void) => {
					disconnect = listener;
					return () => {};
				},
				onReconnect: (listener: () => void): (() => void) => {
					reconnect = listener;
					return () => {};
				},
				connect: async (): Promise<void> => {
					connects += 1;
				},
			};
			const sdk = await transport(localClient);
			const delivered: Record<string, unknown>[] = [];
			sdk.onEventFrame?.(frame => delivered.push(frame));
			await expect(sdk.reconcilePrompt?.("client-ref")).resolves.toEqual({
				status,
				commandId,
				turnId: "turn-id",
			});

			responses.replay = replayResponse([promptStart(), terminalEnd()]);
			disconnect?.();
			expect(connects).toBe(1);
			reconnect?.();
			await tick();
			expect(delivered).toHaveLength(1);
			expect(delivered[0]).toMatchObject({
				type: "event",
				payload: { event_type: "agent_end", event: { commandId } },
			});
		});
	}

	it("preserves non-admission evidence in a cached startup terminal", async () => {
		const sdk = await transport();
		emitFrame({
			type: "event",
			payload: {
				type: "agent_end",
				sessionId,
				commandId,
				outcome: { kind: "failed", reason: "cancelled", admitted: false },
			},
		});
		const delivered: Record<string, unknown>[] = [];
		const unsubscribe = sdk.onEventFrame?.(frame => delivered.push(frame), commandId);
		expect(typeof unsubscribe).toBe("function");
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toMatchObject({
			type: "event",
			payload: {
				event_type: "agent_end",
				event: {
					commandId,
					outcome: { kind: "failed", reason: "cancelled", admitted: false },
				},
			},
		});
	});

	it("drops a replay that resolves after close", async () => {
		responses = validResponses();
		let requests = 0;
		let reconnect!: () => void;
		const replayStarted = Promise.withResolvers<void>();
		const replayGate = Promise.withResolvers<void>();
		const delivered: Record<string, unknown>[] = [];
		const sdk = await transport({
			...client,
			onReconnect: listener => {
				reconnect = listener;
				return () => {};
			},
			request: async () => {
				requests++;
				if (requests === 2) {
					replayStarted.resolve();
					await replayGate.promise;
					return replayResponse([terminalEnd()]);
				}
				return responses.replay;
			},
		});
		const unsubscribe = sdk.onEventFrame?.(frame => delivered.push(frame), commandId);
		expect(typeof unsubscribe).toBe("function");
		reconnect();
		await replayStarted.promise;
		expect(requests).toBe(2);

		await sdk.close();
		replayGate.resolve();
		await tick();
		expect(delivered).toEqual([]);
		await sdk.getState();
		await tick();
		expect(requests).toBe(2);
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
