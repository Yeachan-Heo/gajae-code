import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NotificationServer } from "@gajae-code/natives";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import { getNotificationConfig } from "../src/sdk/bus/config";
import { createNotificationsExtension } from "../src/sdk/bus/index";
import { NotificationSessionController } from "../src/sdk/bus/session-control";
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
const envKeys = ["GJC_NOTIFICATIONS", "GJC_NOTIFICATIONS_STREAM"] as const;
let savedEnv: Record<string, string | undefined> = {};

afterEach(async () => {
	for (const ws of openSockets.splice(0)) ws.close();
	await cleanupFixtureRoots(cleanupRoots);
	for (const key of envKeys) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	savedEnv = {};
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
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-bus-serialize-once-"));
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
	const sid = `bus-serialize-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
	const ctx = {
		cwd,
		sessionManager: {
			getSessionId: () => sid,
			getSessionName: () => "Bus Serialize Once",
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

async function connectStreamObserver(
	url: string,
	token: string,
): Promise<{ ws: WebSocket; frames: Record<string, unknown>[] }> {
	const frames: Record<string, unknown>[] = [];
	const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
	openSockets.push(ws);
	ws.addEventListener("message", event => {
		frames.push(JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>);
	});
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve(), { once: true });
		ws.addEventListener("error", () => reject(new Error("websocket error")), { once: true });
	});
	ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, capabilities: ["turn_stream"] }));
	await waitFor(() => frames.some(frame => frame.type === "hello"), 4000, "hello ack");
	return { ws, frames };
}

describe("notifications bus turn_stream fan-out serialization", () => {
	test("serializes a streamed message_update frame once across multiple turn_stream observers", async () => {
		const host = await bootBusHost();
		const observers = await Promise.all([
			connectStreamObserver(host.url, host.token),
			connectStreamObserver(host.url, host.token),
			connectStreamObserver(host.url, host.token),
			connectStreamObserver(host.url, host.token),
		]);
		// Wait until every connection's negotiated turn_stream capability is visible to the bus host.
		const onUpdate = host.handlers.get("message_update")!;
		await waitFor(
			() => {
				const probe = {
					type: "message_update",
					message: { role: "assistant", content: [{ type: "text", text: "warmup" }], timestamp: 1 },
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "warmup" },
				};
				onUpdate(probe, host.ctx);
				return observers.every(obs =>
					obs.frames.some(frame => frame.type === "event" && frame.kind === "message_update"),
				);
			},
			4000,
			"all 4 turn_stream observers registered",
		);
		for (const obs of observers) obs.frames.length = 0;

		const sentByConnection: Array<{ connectionId: string; json: string }> = [];
		const origSendTo = NotificationServer.prototype.sendTo;
		const sendSpy = spyOn(NotificationServer.prototype, "sendTo").mockImplementation(function (
			this: NotificationServer,
			connectionId: string,
			json: string,
		) {
			sentByConnection.push({ connectionId, json });
			return origSendTo.call(this, connectionId, json);
		});
		const stringifySpy = spyOn(JSON, "stringify");
		try {
			const partial = { role: "assistant", content: [{ type: "text", text: "hello streamed world" }], timestamp: 2 };
			onUpdate(
				{
					type: "message_update",
					message: partial,
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "world", partial },
				},
				host.ctx,
			);
			const messageUpdateStringifies = stringifySpy.mock.calls.filter(
				([value]) => (value as { kind?: unknown })?.kind === "message_update",
			);
			expect(messageUpdateStringifies).toHaveLength(1);
			expect(sentByConnection).toHaveLength(4);
			const uniquePayloads = new Set(sentByConnection.map(entry => entry.json));
			expect(uniquePayloads.size).toBe(1);
		} finally {
			stringifySpy.mockRestore();
			sendSpy.mockRestore();
		}

		await waitFor(
			() =>
				observers.every(obs =>
					obs.frames.some(
						frame =>
							frame.type === "event" &&
							frame.kind === "message_update" &&
							(frame.payload as { event?: { assistantMessageEvent?: { delta?: string } } })?.event
								?.assistantMessageEvent?.delta === "world",
					),
				),
			4000,
			"all 4 observers received message_update",
		);
	}, 20_000);

	test("keeps delivering to healthy observers when one observer send fails", async () => {
		const host = await bootBusHost();
		const observers = await Promise.all([
			connectStreamObserver(host.url, host.token),
			connectStreamObserver(host.url, host.token),
			connectStreamObserver(host.url, host.token),
		]);
		const onUpdate = host.handlers.get("message_update")!;
		await waitFor(
			() => {
				onUpdate(
					{
						type: "message_update",
						message: { role: "assistant", content: [{ type: "text", text: "init" }], timestamp: 1 },
						assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "init" },
					},
					host.ctx,
				);
				return observers.every(obs =>
					obs.frames.some(frame => frame.type === "event" && frame.kind === "message_update"),
				);
			},
			4000,
			"all 3 turn_stream observers registered",
		);
		for (const obs of observers) obs.frames.length = 0;

		const origSendTo = NotificationServer.prototype.sendTo;
		let failedOnce = false;
		const deliveredTo: string[] = [];
		const sendSpy = spyOn(NotificationServer.prototype, "sendTo").mockImplementation(function (
			this: NotificationServer,
			connectionId: string,
			json: string,
		) {
			if (!failedOnce) {
				failedOnce = true;
				throw new Error("simulated dead socket");
			}
			deliveredTo.push(connectionId);
			return origSendTo.call(this, connectionId, json);
		});
		const stringifySpy = spyOn(JSON, "stringify");
		try {
			expect(() =>
				onUpdate(
					{
						type: "message_update",
						message: { role: "assistant", content: [{ type: "text", text: "after-error" }], timestamp: 3 },
						assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "after-error" },
					},
					host.ctx,
				),
			).not.toThrow();
			const messageUpdateStringifies = stringifySpy.mock.calls.filter(
				([value]) => (value as { kind?: unknown })?.kind === "message_update",
			);
			expect(messageUpdateStringifies).toHaveLength(1);
			expect(deliveredTo).toHaveLength(2);
		} finally {
			stringifySpy.mockRestore();
			sendSpy.mockRestore();
		}

		await waitFor(
			() =>
				observers.filter(obs =>
					obs.frames.some(
						frame =>
							frame.type === "event" &&
							frame.kind === "message_update" &&
							(frame.payload as { event?: { assistantMessageEvent?: { delta?: string } } })?.event
								?.assistantMessageEvent?.delta === "after-error",
					),
				).length === 2,
			4000,
			"2 surviving observers received message_update",
		);
	}, 20_000);
});
