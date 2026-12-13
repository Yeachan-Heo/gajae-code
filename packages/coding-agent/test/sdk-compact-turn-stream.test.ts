import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import { mapAgentWireEventPayloadToAcpSessionUpdates } from "../src/modes/acp/acp-event-mapper";
import type {
	AgentWireMappableEventPayload,
	AgentWireTurnStreamCompactEventPayload,
	AgentWireTurnStreamCompactMessageUpdatePayload,
} from "../src/modes/shared/agent-wire/event-contract";
import {
	toAgentWireEventPayload,
	toCompactTurnStreamEventPayload,
} from "../src/modes/shared/agent-wire/event-envelope";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import { SessionIndex } from "../src/sdk/broker/session-index";
import { getNotificationConfig } from "../src/sdk/bus/config";
import { createNotificationsExtension } from "../src/sdk/bus/index";
import { NotificationSessionController } from "../src/sdk/bus/session-control";
import { TURN_STREAM_CAPABILITY, TURN_STREAM_COMPACT_CAPABILITY } from "../src/sdk/host/host";
import { SessionSdkSessionRuntime } from "../src/sdk/host/session-runtime";
import { createSdkWebSocketTransport } from "../src/sdk/host/websocket-transport";
import { SessionRouter } from "../src/sdk/router/session-router";
import type { AgentSessionEvent } from "../src/session/agent-session";
import {
	cleanupFixtureRoots,
	createNotificationFixtureRoot,
	type FixtureRootCleanup,
	isolatedNotificationSettings,
	registerNotificationRuntime,
} from "./helpers/notification-settings";
import { readTestSdkEndpoint } from "./helpers/sdk-endpoint";
import { withTelegramOrchestrationProvenance } from "./helpers/telegram-topic-test";

type Handler = (event: unknown, ctx: unknown) => unknown;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const waitFor = (pred: () => boolean, ms: number, label: string): Promise<void> =>
	waitForCondition(pred, ms, { intervalMs: 20, label, sleep });

const cleanupRoots: FixtureRootCleanup[] = [];
const openSockets: WebSocket[] = [];
const tempDirs: string[] = [];
const envKeys = ["GJC_NOTIFICATIONS", "GJC_NOTIFICATIONS_STREAM"] as const;
let savedEnv: Record<string, string | undefined> = {};

afterEach(async () => {
	for (const ws of openSockets.splice(0)) ws.close();
	await cleanupFixtureRoots(cleanupRoots);
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	for (const key of envKeys) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	savedEnv = {};
});

function makeAssistantMessage(text: string, thinking = "prior reasoning"): Record<string, unknown> {
	return {
		id: "msg-compact-1",
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content: [
			{ type: "thinking", thinking },
			{ type: "text", text },
		],
		usage: {
			input: 100,
			output: 200,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 300,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1_700_000_000_000,
	};
}

describe("toCompactTurnStreamEventPayload", () => {
	test("maps every AssistantMessageEvent variant identically through ACP without mutating source events", () => {
		const bigText = "A".repeat(65_536);
		const bigThinking = "T".repeat(16_384);
		const fullMsg = Object.freeze(makeAssistantMessage(bigText, bigThinking));
		const partialMsg = Object.freeze(makeAssistantMessage(bigText, bigThinking));
		const toolCall = Object.freeze({ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } });

		const variants: Array<Record<string, unknown>> = [
			{ type: "start", partial: partialMsg },
			{ type: "text_start", contentIndex: 1, partial: partialMsg },
			{ type: "text_delta", contentIndex: 1, delta: "hello ", partial: partialMsg },
			{ type: "text_end", contentIndex: 1, content: bigText, partial: partialMsg },
			{ type: "thinking_start", contentIndex: 0, partial: partialMsg },
			{ type: "thinking_delta", contentIndex: 0, delta: "ponder ", partial: partialMsg },
			{ type: "thinking_end", contentIndex: 0, content: bigThinking, partial: partialMsg },
			{ type: "reasoning_summary_start", contentIndex: 0, partial: partialMsg },
			{ type: "reasoning_summary_delta", contentIndex: 0, delta: "summary ", partial: partialMsg },
			{ type: "reasoning_summary_end", contentIndex: 0, content: "final summary", partial: partialMsg },
			{ type: "toolcall_start", contentIndex: 2, partial: partialMsg },
			{ type: "toolcall_delta", contentIndex: 2, delta: '{"path":', partial: partialMsg },
			{ type: "toolcall_end", contentIndex: 2, toolCall, partial: partialMsg },
			{ type: "done", reason: "stop", message: fullMsg },
			{ type: "error", reason: "error", error: { ...fullMsg, stopReason: "error", errorMessage: "rate limited" } },
		];

		for (const assistantMessageEvent of variants) {
			const frozenInner = Object.freeze(assistantMessageEvent);
			const sourceEvent = Object.freeze({
				type: "message_update",
				message: fullMsg,
				assistantMessageEvent: frozenInner,
			}) as unknown as AgentSessionEvent;

			const fullPayload = toAgentWireEventPayload(sourceEvent);
			const compactPayload: AgentWireTurnStreamCompactEventPayload = toCompactTurnStreamEventPayload(sourceEvent);
			expect(compactPayload.event_type).toBe("message_update");
			const compactMessageUpdatePayload = compactPayload as AgentWireTurnStreamCompactMessageUpdatePayload;

			// Compact payload carries minimal message shell without accumulated content or partial.
			const compactEvent = compactMessageUpdatePayload.event;
			expect(compactEvent.message).toEqual({
				role: "assistant",
				id: "msg-compact-1",
				timestamp: 1_700_000_000_000,
				content: [],
			});
			expect("partial" in compactEvent.assistantMessageEvent).toBe(false);
			if (assistantMessageEvent.type === "done" && compactEvent.assistantMessageEvent.type === "done") {
				expect<unknown>(compactEvent.assistantMessageEvent.message).toBe(fullMsg);
			}
			if (assistantMessageEvent.type === "error" && compactEvent.assistantMessageEvent.type === "error") {
				expect(compactEvent.assistantMessageEvent.error.errorMessage).toBe("rate limited");
			}

			// ACP notification output is byte-identical with fresh progress tracking (covering
			// both streaming deltas and non-streaming done / reasoning_summary_end fallbacks).
			const fullProgress = { textEmitted: false, thoughtEmitted: false };
			const compactProgress = { textEmitted: false, thoughtEmitted: false };
			const getMessageId = (message: unknown) => (message as { id?: string } | null)?.id;
			const fullMapped = mapAgentWireEventPayloadToAcpSessionUpdates(fullPayload, "sess-1", {
				getMessageId,
				getMessageProgress: () => fullProgress,
			});
			const compactMapped = mapAgentWireEventPayloadToAcpSessionUpdates(compactPayload, "sess-1", {
				getMessageId,
				getMessageProgress: () => compactProgress,
			});
			expect(compactMapped).toEqual(fullMapped);
			expect(compactProgress).toEqual(fullProgress);

			// Source event was never mutated.
			expect((sourceEvent as unknown as { message: unknown }).message).toBe(fullMsg);
			expect((sourceEvent as unknown as { assistantMessageEvent: unknown }).assistantMessageEvent).toBe(frozenInner);
		}

		// Dramatic wire reduction on a streaming delta over a 64 KiB accumulated message.
		const deltaEvent = {
			type: "message_update",
			message: fullMsg,
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "chunk", partial: partialMsg },
		} as unknown as AgentSessionEvent;
		const fullBytes = Buffer.byteLength(JSON.stringify(toAgentWireEventPayload(deltaEvent)));
		const compactBytes = Buffer.byteLength(JSON.stringify(toCompactTurnStreamEventPayload(deltaEvent)));
		expect(fullBytes).toBeGreaterThan(150_000);
		expect(compactBytes).toBeLessThan(400);
	});

	test("preserves non-assistant message roles and passes non-message_update events verbatim", () => {
		for (const rawMessage of [{ role: "user", content: [{ type: "text", text: "hi" }] }, {}, null]) {
			const event = {
				type: "message_update",
				message: rawMessage,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ignored" },
			} as unknown as AgentSessionEvent;
			const fullMapped = mapAgentWireEventPayloadToAcpSessionUpdates(toAgentWireEventPayload(event), "sess-1");
			const compactPayload = toCompactTurnStreamEventPayload(event);
			const compactMapped = mapAgentWireEventPayloadToAcpSessionUpdates(compactPayload, "sess-1");
			expect(compactMapped).toEqual([]);
			expect(compactMapped).toEqual(fullMapped);
		}

		const messageEnd = {
			type: "message_end",
			message: makeAssistantMessage("final authoritative answer"),
		} as unknown as AgentSessionEvent;
		expect<AgentWireMappableEventPayload>(toCompactTurnStreamEventPayload(messageEnd)).toEqual(
			toAgentWireEventPayload(messageEnd),
		);

		const toolEnd = {
			type: "tool_execution_end",
			toolCallId: "call-1",
			toolName: "read",
			result: { content: [{ type: "text", text: "file contents" }] },
			isError: false,
		} as unknown as AgentSessionEvent;
		expect<AgentWireMappableEventPayload>(toCompactTurnStreamEventPayload(toolEnd)).toEqual(
			toAgentWireEventPayload(toolEnd),
		);
	});
});

async function bootBusHost() {
	for (const key of envKeys) savedEnv[key] = process.env[key];
	process.env.GJC_NOTIFICATIONS = "1";
	process.env.GJC_NOTIFICATIONS_STREAM = "0";
	const handlers = new Map<string, Handler>();
	const api = {
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		registerCommand: () => {},
		sendUserMessage: () => {},
	} as never;
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-bus-compact-stream-"));
	const agentDir = path.join(cwd, ".gjc", "agent");
	const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
	cleanupRoots.push(cleanup);
	const settings = isolatedNotificationSettings(agentDir, {
		"notifications.verbosity": "lean",
		"notifications.redact": false,
	});
	const controller = new NotificationSessionController({
		eligible: true,
		getConfig: () => getNotificationConfig(settings),
	});
	withTelegramOrchestrationProvenance(() =>
		createNotificationsExtension(api, { settings, controller, ensureTelegramDaemon: async () => "attached" }),
	);
	const sid = `bus-compact-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
	const ctx = {
		cwd,
		sessionManager: {
			getSessionId: () => sid,
			getSessionName: () => "Bus Compact Stream",
			getArtifactsDir: () => cwd,
			getCwd: () => cwd,
		},
		getContextUsage: () => undefined,
		getModel: () => undefined,
		getActivePromptHandle: () => undefined,
	};
	registerNotificationRuntime(cleanup, {
		key: `notification-session:${sid}`,
		shutdown: async () => {
			await handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
		},
	});
	await handlers.get("session_start")!({ type: "session_start" }, ctx);
	await handlers.get("turn_start")!({ type: "turn_start", turnIndex: 0 }, ctx);
	const endpointFile = path.join(cwd, ".gjc", "state", "sdk", `${sid}.json`);
	await waitFor(() => fs.existsSync(endpointFile), 5000, "endpoint file");
	const { url, token } = readTestSdkEndpoint(endpointFile);
	return { handlers, ctx, url, token, sid };
}

async function connectWithCapabilities(url: string, token: string, capabilities: string[]) {
	const ws = new WebSocket(`${url}?token=${encodeURIComponent(token)}`);
	openSockets.push(ws);
	const frames: Array<Record<string, unknown>> = [];
	let serverHello: Record<string, unknown> | undefined;
	let negotiated = false;
	ws.addEventListener("message", event => {
		const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
		frames.push(frame);
		if (frame.type === "hello" && !negotiated) {
			serverHello = frame;
			negotiated = true;
			ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, capabilities }));
		}
	});
	await waitFor(() => negotiated, 5000, "hello handshake");
	return { ws, frames, serverHello: serverHello! };
}

describe("turn_stream_compact_v1 bus delivery and negotiation", () => {
	test("advertises turn_stream_compact_v1 in bus server hello, partitions compact vs legacy observers, serializes compact fan-out once, and enforces turn_stream gate", async () => {
		const { handlers, ctx, url, token } = await bootBusHost();
		const compactA = await connectWithCapabilities(url, token, [
			TURN_STREAM_CAPABILITY,
			TURN_STREAM_COMPACT_CAPABILITY,
		]);
		const compactB = await connectWithCapabilities(url, token, [
			TURN_STREAM_CAPABILITY,
			TURN_STREAM_COMPACT_CAPABILITY,
		]);
		const legacy = await connectWithCapabilities(url, token, [TURN_STREAM_CAPABILITY]);
		const compactOnlyNoStream = await connectWithCapabilities(url, token, [TURN_STREAM_COMPACT_CAPABILITY]);
		// Broker-created bus (NotificationServer) must advertise turn_stream_compact_v1 in server hello.
		expect(compactA.serverHello.capabilities).toContain(TURN_STREAM_COMPACT_CAPABILITY);
		expect(legacy.serverHello.capabilities).toContain(TURN_STREAM_COMPACT_CAPABILITY);
		// Allow capability updates to settle on the Rust/TS bridge before emitting.
		await sleep(80);

		const bigText = "X".repeat(32_768);
		const fullMsg = makeAssistantMessage(bigText);
		const updateEvent = {
			type: "message_update",
			message: fullMsg,
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 1,
				delta: "hello-compact",
				partial: fullMsg,
			},
		};
		const endEvent = {
			type: "message_end",
			message: fullMsg,
		};

		const stringifySpy = spyOn(JSON, "stringify");
		try {
			await handlers.get("message_update")!(updateEvent, ctx);
			await handlers.get("message_end")!(endEvent, ctx);

			const updatesOf = (frames: Array<Record<string, unknown>>) =>
				frames.filter(frame => frame.type === "event" && frame.kind === "message_update");
			const endsOf = (frames: Array<Record<string, unknown>>) =>
				frames.filter(frame => frame.type === "event" && frame.kind === "message_end");

			await waitFor(
				() =>
					updatesOf(compactA.frames).length === 1 &&
					updatesOf(compactB.frames).length === 1 &&
					updatesOf(legacy.frames).length === 1 &&
					endsOf(compactA.frames).length === 1 &&
					endsOf(compactB.frames).length === 1 &&
					endsOf(legacy.frames).length === 1,
				5000,
				"compact and legacy frames delivered",
			);

			// Both compact observers receive compact message_update (empty content, no partial, delta intact).
			for (const observer of [compactA, compactB]) {
				const updateFrames = updatesOf(observer.frames);
				expect(updateFrames).toHaveLength(1);
				const ev = (updateFrames[0]!.payload as { event: Record<string, unknown> }).event;
				expect(ev.message).toEqual({
					role: "assistant",
					id: "msg-compact-1",
					timestamp: 1_700_000_000_000,
					content: [],
				});
				expect(ev.assistantMessageEvent).toEqual({
					type: "text_delta",
					contentIndex: 1,
					delta: "hello-compact",
				});
				// Full authoritative message_end is still delivered intact.
				const endEv = (endsOf(observer.frames)[0]!.payload as { event: { message: { content: unknown[] } } }).event;
				expect(endEv.message.content).toHaveLength(2);
			}

			// Legacy observer still receives full cumulative message_update.
			const legacyUpdate = updatesOf(legacy.frames)[0]!;
			const legacyEv = (legacyUpdate.payload as { event: { message: { content: unknown[] } } }).event;
			expect(legacyEv.message.content).toHaveLength(2);

			// A connection with only turn_stream_compact_v1 (no turn_stream) must NOT receive unowned turns.
			expect(updatesOf(compactOnlyNoStream.frames)).toHaveLength(0);
			expect(endsOf(compactOnlyNoStream.frames)).toHaveLength(0);

			// Compact message_update fan-out across compactA + compactB was serialized once (not twice).
			const compactSerializeCalls = stringifySpy.mock.calls.filter(([value]) => {
				const frame = value as { kind?: unknown; payload?: { event?: { message?: { content?: unknown[] } } } };
				return frame?.kind === "message_update" && frame.payload?.event?.message?.content?.length === 0;
			});
			expect(compactSerializeCalls).toHaveLength(1);
		} finally {
			stringifySpy.mockRestore();
		}
	}, 20_000);

	test("SessionSdkSessionRuntime tracks compact capability and serializes partitioned deliveries once", () => {
		const sentDirect: Array<{ connectionId: string; frame: Record<string, unknown> }> = [];
		const sentSerialized: Array<{ connectionId: string; serialized: string }> = [];
		const capsByConn = new Map<string, ReadonlySet<string>>([
			["compact-1", new Set([TURN_STREAM_CAPABILITY, TURN_STREAM_COMPACT_CAPABILITY])],
			["compact-2", new Set([TURN_STREAM_CAPABILITY, TURN_STREAM_COMPACT_CAPABILITY])],
			["legacy-1", new Set([TURN_STREAM_CAPABILITY])],
		]);
		const runtime = new SessionSdkSessionRuntime({
			connectionCapabilities: connectionId => capsByConn.get(connectionId),
			transport: {
				sessionId: "runtime-compact",
				stateRoot: "/tmp/runtime-compact",
				token: "token",
				start: async () => ({ url: "ws://127.0.0.1:0" }),
				stop: async () => {},
				sendFrame: (connectionId, frame) => {
					sentDirect.push({ connectionId, frame });
					return "written";
				},
				sendSerializedFrame: (connectionId, serialized) => {
					sentSerialized.push({ connectionId, serialized });
				},
				broadcastFrame: () => {},
				onFrame: () => () => {},
			},
		});
		expect(runtime.hasConnectionCapability("compact-1", TURN_STREAM_COMPACT_CAPABILITY)).toBe(true);
		expect(runtime.hasConnectionCapability("legacy-1", TURN_STREAM_COMPACT_CAPABILITY)).toBe(false);
		expect(runtime.hasConnectionCapability("unknown", TURN_STREAM_COMPACT_CAPABILITY)).toBe(false);

		const compactFrame = {
			type: "event",
			kind: "message_update",
			payload: toCompactTurnStreamEventPayload({
				type: "message_update",
				message: makeAssistantMessage("A".repeat(4096)),
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 1,
					delta: "hi",
					partial: makeAssistantMessage("A"),
				},
			} as unknown as AgentSessionEvent),
		};
		runtime.sendFrameToConnections(["compact-1", "compact-2"], compactFrame);
		expect(sentDirect).toHaveLength(0);
		expect(sentSerialized).toHaveLength(2);
		expect(sentSerialized[0]!.serialized).toBe(sentSerialized[1]!.serialized);
		expect(Buffer.byteLength(sentSerialized[0]!.serialized)).toBeLessThan(400);
	});

	test("WebSocket transport advertises turn_stream_compact_v1 and SessionRouter negotiates it only when opted in", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-compact-cap-negotiate-"));
		tempDirs.push(dir);
		const agentDir = path.join(dir, ".gjc", "agent");
		const stateRoot = path.join(dir, ".gjc", "state");
		const endpointFile = path.join(stateRoot, "sdk", "sess-compact.json");
		const negotiatedByConn = new Map<string, string[]>();
		const transport = await createSdkWebSocketTransport({
			sessionId: "sess-compact",
			stateRoot,
			token: "secret-token",
		});
		transport.onNegotiatedCapabilities?.((connectionId, capabilities) => {
			negotiatedByConn.set(connectionId, [...capabilities]);
		});
		const { url } = await transport.start();
		try {
			// 1. Server hello advertises TURN_STREAM_COMPACT_CAPABILITY.
			const helloReceived = Promise.withResolvers<Record<string, unknown>>();
			const probeWs = new WebSocket(`${url}?token=secret-token`);
			openSockets.push(probeWs);
			probeWs.addEventListener("message", event => {
				helloReceived.resolve(JSON.parse(String(event.data)) as Record<string, unknown>);
			});
			const hello = await helloReceived.promise;
			expect(hello.capabilities).toContain(TURN_STREAM_COMPACT_CAPABILITY);
			probeWs.close();

			// 2. SessionRouter negotiates compact capability only when compactTurnStream: true.
			const endpointMtimeMs = fs.statSync(endpointFile).mtimeMs;
			const hostIncarnation = processIncarnation(process.pid);
			if (!hostIncarnation) throw new Error("Current process incarnation is unavailable.");
			const index = await new SessionIndex(agentDir).open();
			await index.append({
				type: "host_registered",
				sessionId: "sess-compact",
				locator: { cwd: dir, worktreeRoot: null, stateRoot },
				pid: process.pid,
				endpointGeneration: 1,
				endpointMtimeMs,
				hostIncarnation,
			});

			const defaultRouter = new SessionRouter({ agentDir, turnStream: true, compactTurnStream: false });
			await defaultRouter.start();
			let defaultConnId!: string;
			try {
				await waitFor(() => negotiatedByConn.size >= 1, 5000, "default router capabilities");
				defaultConnId = [...negotiatedByConn.keys()][0]!;
				expect(negotiatedByConn.get(defaultConnId)).toContain(TURN_STREAM_CAPABILITY);
				expect(negotiatedByConn.get(defaultConnId)).not.toContain(TURN_STREAM_COMPACT_CAPABILITY);
			} finally {
				await defaultRouter.stop();
			}

			const compactRouter = new SessionRouter({ agentDir, turnStream: true, compactTurnStream: true });
			await compactRouter.start();
			try {
				await waitFor(() => negotiatedByConn.size >= 2, 5000, "compact router capabilities");
				const compactConnId = [...negotiatedByConn.keys()].find(id => id !== defaultConnId)!;
				expect(negotiatedByConn.get(compactConnId)).toContain(TURN_STREAM_CAPABILITY);
				expect(negotiatedByConn.get(compactConnId)).toContain(TURN_STREAM_COMPACT_CAPABILITY);
			} finally {
				await compactRouter.stop();
			}
		} finally {
			await transport.stop();
		}
	}, 20_000);
});
