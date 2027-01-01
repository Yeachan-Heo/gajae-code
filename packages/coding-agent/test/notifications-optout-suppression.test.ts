import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import { Settings } from "../src/config/settings";
import type { ExtensionAPI, ExtensionContext } from "../src/extensibility/extensions";
import { resolveSessionLocator, SessionIndex } from "../src/sdk/broker/session-index";
import { ChatDaemonRuntime } from "../src/sdk/bus/chat-daemon-runtime";
import { getNotificationConfig, tokenFingerprint } from "../src/sdk/bus/config";
import type { DiscordProvider, DiscordThread } from "../src/sdk/bus/discord-provider";
import { createNotificationsExtension } from "../src/sdk/bus/index";
import { NotificationSessionController, type NotificationSessionRuntime } from "../src/sdk/bus/session-control";
import type { SlackProviderClient } from "../src/sdk/bus/slack-provider";
import { acquireDaemonOwnership, type BotApi, TelegramNotificationDaemon } from "../src/sdk/bus/telegram-daemon";
import {
	CLIENT_PING_PONG_CAPABILITY,
	NOTIFICATION_ROUTER_CAPABILITY,
	POSITIONED_NOTIFICATION_EFFECTS_CAPABILITY,
	SESSION_HOST_OBSERVER_CAPABILITY,
	SUBSESSION_ROUTER_CAPABILITY,
	TOOL_ACTIVITY_CAPABILITY,
	TURN_STREAM_CAPABILITY,
} from "../src/sdk/host/host";
import { createSdkSessionRuntimeExtension } from "../src/sdk/host/session-runtime";
import { createSdkWebSocketTransport } from "../src/sdk/host/websocket-transport";
import { PROVIDER_HUMAN_REPLY_ATTESTATION_TYPE } from "../src/sdk/provider-human-reply-proof";
import { SessionRouter, type SessionRouterClient } from "../src/sdk/router";
import {
	attachLifecycleStartupCapability,
	SdkStartupCapability,
	SdkStartupRollbackTracker,
} from "../src/sdk/startup-capability";
import { cleanupFixtureRoot } from "./helpers/fixture-broker-cleanup";
import { createNotificationFixtureRoot, isolatedNotificationSettings } from "./helpers/notification-settings";
import { readTestSdkEndpoint } from "./helpers/sdk-endpoint";

const BOT_TOKEN = "1234567890:ABCDEFghijkLmnOpQrsTuvWxYz012345678";
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const waitFor = (pred: () => boolean, ms = 4_000, label = "condition"): Promise<void> =>
	waitForCondition(pred, ms, { intervalMs: 25, label, sleep });

const tempDirs: string[] = [];
const openSockets: WebSocket[] = [];

async function sendProviderAttestation(ws: WebSocket, frames: Array<Record<string, unknown>>): Promise<void> {
	await waitFor(
		() => frames.some(frame => frame.type === "hello" && typeof frame.connectionId === "string"),
		4_000,
		"server hello for provider attestation",
	);
	const hello = frames.find(frame => frame.type === "hello" && typeof frame.connectionId === "string");
	ws.send(
		JSON.stringify({
			type: PROVIDER_HUMAN_REPLY_ATTESTATION_TYPE,
			connectionId: hello?.connectionId,
			proof: "legacy-notification-adapter-test",
		}),
	);
}

afterEach(() => {
	for (const ws of openSockets.splice(0)) ws.close();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function withNotificationEnv<T>(
	overrides: { GJC_NOTIFICATIONS?: string; GJC_NOTIFY?: string; GJC_NOTIFICATIONS_TOKEN?: string },
	fn: () => Promise<T>,
): Promise<T> {
	const previous = {
		GJC_NOTIFICATIONS: process.env.GJC_NOTIFICATIONS,
		GJC_NOTIFY: process.env.GJC_NOTIFY,
		GJC_NOTIFICATIONS_TOKEN: process.env.GJC_NOTIFICATIONS_TOKEN,
	};
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function telegramSettings(agentDir: string): Settings {
	const isolated = Settings.isolated({
		"notifications.enabled": true,
		"notifications.telegram.enabled": true,
		"notifications.telegram.botToken": BOT_TOKEN,
		"notifications.telegram.chatId": "42",
	}) as Settings;
	return new Proxy(isolated, {
		get(target, property) {
			if (property === "getAgentDir") return () => agentDir;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Settings;
}

async function seedEndpoint(
	cwd: string,
	sessionId: string,
	pid = process.pid,
): Promise<{
	endpointMtimeMs: number;
	endpointFileId: string;
}> {
	const endpointDir = path.join(cwd, ".gjc", "state", "sdk");
	fs.mkdirSync(endpointDir, { recursive: true });
	const endpointFile = path.join(endpointDir, `${sessionId}.json`);
	fs.writeFileSync(
		endpointFile,
		JSON.stringify({ sessionId, url: `ws://127.0.0.1:0/${sessionId}`, token: "secret", pid }),
	);
	const stat = fs.statSync(endpointFile, { bigint: true });
	return {
		endpointMtimeMs: fs.statSync(endpointFile).mtimeMs,
		endpointFileId: `${stat.dev}:${stat.ino}`,
	};
}

function createFakeRouterClient(sessionId: string, emitIdentityAndActivity = false): SessionRouterClient {
	let frameHandler: ((frame: Record<string, unknown>) => void) | undefined;
	return {
		onFrame(handler) {
			frameHandler = handler;
			return () => {
				frameHandler = undefined;
			};
		},
		onReconnect: () => () => {},
		async request(frame) {
			if (frame.type === "event_replay") {
				const events: Record<string, unknown>[] = [
					{ type: "event", name: "session_ready", sessionId, generation: 1, seq: 1 },
				];
				if (emitIdentityAndActivity) {
					events.push({
						type: "event",
						kind: "identity_header",
						sessionId,
						generation: 1,
						seq: 2,
						payload: {
							type: "identity_header",
							sessionId,
							repo: "repo",
							branch: "dev",
							machine: "host",
							title: "Opted-out session",
							telegramTopicsEnabled: true,
						},
					});
					events.push({
						type: "event",
						kind: "activity",
						sessionId,
						generation: 1,
						seq: 3,
						payload: {
							type: "activity",
							sessionId,
							state: "busy",
						},
					});
				}
				return { ok: true, generation: 1, lastSeq: events.length, events };
			}
			return { ok: true };
		},
		send: () => {
			frameHandler?.({ type: "activity", sessionId, state: "busy" });
		},
		close: async () => {},
	};
}

describe("notification opt-out suppression (#8383)", () => {
	test("SessionIndex persists and projects notificationsOptOut only when advertised", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-index-"));
		tempDirs.push(root);
		const agentDir = path.join(root, ".gjc", "agent");
		const stateRoot = path.join(root, ".gjc", "state");
		const locator = await resolveSessionLocator(root, stateRoot);

		const optedOutEndpoint = await seedEndpoint(root, "sess-opted-out");
		const normalEndpoint = await seedEndpoint(root, "sess-normal");

		const index = await new SessionIndex(agentDir).open();
		const registration = await index.append({
			type: "host_registered",
			sessionId: "sess-opted-out",
			locator,
			endpointGeneration: 1,
			pid: process.pid,
			...optedOutEndpoint,
			notificationsOptOut: true,
		});
		await index.append({
			type: "host_registered",
			sessionId: "sess-normal",
			locator,
			endpointGeneration: 1,
			pid: process.pid,
			...normalEndpoint,
			notificationsOptOut: false,
		});

		const reopened = await new SessionIndex(agentDir).open();
		const listed = reopened.listSessions().sessions;
		const optedOutRow = listed.find(row => row.sessionId === "sess-opted-out");
		const normalRow = listed.find(row => row.sessionId === "sess-normal");
		expect(optedOutRow?.notificationsOptOut).toBe(true);
		expect(normalRow?.notificationsOptOut).toBe(false);

		const regOptedOut = reopened.findHostRegistration("sess-opted-out", 1, process.pid);
		const regNormal = reopened.findHostRegistration("sess-normal", 1, process.pid);
		expect(regOptedOut?.notificationsOptOut).toBe(true);
		expect(registration.version).toBe(4);
		expect(regNormal?.notificationsOptOut).toBe(false);
	});

	test("only notification routers skip opted-out and legacy registrations", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-router-"));
		tempDirs.push(root);
		const agentDir = path.join(root, ".gjc", "agent");
		const stateRoot = path.join(root, ".gjc", "state");
		const locator = await resolveSessionLocator(root, stateRoot);

		const optedOutEndpoint = await seedEndpoint(root, "sess-opted-out");
		const normalEndpoint = await seedEndpoint(root, "sess-normal");
		const index = await new SessionIndex(agentDir).open();
		await index.append({
			type: "host_registered",
			sessionId: "sess-opted-out",
			locator,
			endpointGeneration: 1,
			pid: process.pid,
			...optedOutEndpoint,
			notificationsOptOut: true,
		});
		await index.append({
			type: "host_registered",
			sessionId: "sess-normal",
			locator,
			endpointGeneration: 1,
			pid: process.pid,
			...normalEndpoint,
			notificationsOptOut: false,
		});
		await index.append({
			type: "host_registered",
			sessionId: "sess-legacy",
			locator,
			endpointGeneration: 1,
			pid: process.pid,
			...(await seedEndpoint(root, "sess-legacy")),
		});

		const defaultAttached: string[] = [];
		const defaultRouter = new SessionRouter({
			agentDir,
			deps: {
				createClient: async authority => {
					defaultAttached.push(authority.sessionId);
					return createFakeRouterClient(authority.sessionId);
				},
			},
		});
		const notificationAttached: string[] = [];
		const notificationRouter = new SessionRouter({
			agentDir,
			observer: true,
			excludeNotificationsOptOut: true,
			deps: {
				createClient: async authority => {
					notificationAttached.push(authority.sessionId);
					return createFakeRouterClient(authority.sessionId);
				},
			},
		});

		try {
			await defaultRouter.start();
			await notificationRouter.start();
			expect([...defaultAttached].sort()).toEqual(["sess-legacy", "sess-normal", "sess-opted-out"]);
			expect(notificationAttached).toEqual(["sess-normal"]);
		} finally {
			await notificationRouter.stop();
			await defaultRouter.stop();
		}
	});

	test("revocation blocks activity on an existing attachment before the next reconciliation", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-revoke-"));
		tempDirs.push(root);
		const agentDir = path.join(root, ".gjc", "agent");
		const sessionId = "sess-revoke";
		const index = await new SessionIndex(agentDir).open();
		const registration = {
			type: "host_registered" as const,
			sessionId,
			locator: await resolveSessionLocator(root, path.join(root, ".gjc", "state")),
			endpointGeneration: 1,
			pid: process.pid,
			...(await seedEndpoint(root, sessionId)),
		};
		await index.append({ ...registration, notificationsOptOut: false });
		const client = createFakeRouterClient(sessionId);
		const deliveries: string[] = [];
		let removed = false;
		const router = new SessionRouter({
			agentDir,
			observer: true,
			excludeNotificationsOptOut: true,
			deps: {
				createClient: async () => client,
				onFrame: (_, frame) => {
					if (frame.body.type === "activity") deliveries.push("provider");
				},
				onNotificationFrame: (_, frame) => {
					if (frame.body.type === "activity") deliveries.push("notification");
				},
				onSessionRemoved: () => {
					removed = true;
				},
			},
		});
		try {
			await router.start();
			client.send({});
			await waitFor(() => deliveries.length === 2, 1000, "eligible activity");
			await index.append({ ...registration, notificationsOptOut: true });
			client.send({});
			await waitFor(() => removed, 1000, "revoked attachment retirement");
			expect(deliveries.sort()).toEqual(["notification", "provider"]);
		} finally {
			await router.stop();
		}
	});

	test("live revocation retires an attached notification router even while the persisted row stays eligible", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-live-revoke-"));
		tempDirs.push(root);
		const agentDir = path.join(root, ".gjc", "agent");
		const sessionId = "sess-live-revoke";
		const index = await new SessionIndex(agentDir).open();
		const registration = {
			type: "host_registered" as const,
			sessionId,
			locator: await resolveSessionLocator(root, path.join(root, ".gjc", "state")),
			endpointGeneration: 1,
			pid: process.pid,
			...(await seedEndpoint(root, sessionId)),
		};
		await index.append({ ...registration, notificationsOptOut: false });

		let emit: ((frame: Record<string, unknown>) => void) | undefined;
		const deliveries: string[] = [];
		let removed = false;
		let active = () => false;
		const router = new SessionRouter({
			agentDir,
			observer: true,
			excludeNotificationsOptOut: true,
			deps: {
				setInterval: (() => 0) as unknown as typeof setInterval,
				clearInterval: (() => {}) as unknown as typeof clearInterval,
				createClient: async () => ({
					...createFakeRouterClient(sessionId),
					onFrame(handler) {
						emit = handler;
						return () => {};
					},
				}),
				onNotificationSubscription: subscription => {
					active = () => subscription.isActive();
				},
				onNotificationFrame: (_, frame) => {
					if (frame.body.type === "activity") deliveries.push("notification");
				},
				onFrame: (_, frame) => {
					if (frame.body.type === "activity") deliveries.push("provider");
				},
				onSessionRemoved: () => {
					removed = true;
				},
			},
		});
		try {
			await router.start();
			expect(active()).toBe(true);
			emit?.({ type: "activity", sessionId, state: "busy" });
			await waitFor(() => deliveries.length === 2, 1000, "eligible activity");
			expect(deliveries.sort()).toEqual(["notification", "provider"]);

			// The host can revoke delivery live without rewriting the stale index row.
			emit?.({ type: "notifications_revoked", sessionId });
			await waitFor(() => removed, 1000, "live revocation retirement");
			expect(active()).toBe(false);
			deliveries.length = 0;
			emit?.({ type: "activity", sessionId, state: "busy" });
			await sleep(50);
			expect(deliveries).toEqual([]);

			await index.refresh();
			expect(index.listSessions().sessions.find(session => session.sessionId === sessionId)).toMatchObject({
				notificationsOptOut: false,
			});
		} finally {
			await router.stop();
		}
	});

	test("failed opt-out persistence revokes attached notification routers and still reports the error", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-persist-fail-"));
				tempDirs.push(cwd);
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const settings = isolatedNotificationSettings(agentDir, {
					"notifications.enabled": true,
					"notifications.telegram.enabled": true,
					"notifications.telegram.botToken": BOT_TOKEN,
					"notifications.telegram.chatId": "42",
				});
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
						commands.set(name, command);
					},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;
				const controller = new NotificationSessionController({
					eligible: true,
					getConfig: () => getNotificationConfig(settings),
				});
				createNotificationsExtension(api, {
					settings,
					notificationsOptOut: false,
					controller,
					ensureTelegramDaemon: async () => "attached",
				});

				const sessionId = `optout-persist-fail-${Date.now()}`;
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "Persistence failure",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
					ui: { notify: () => {} },
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);

				const originalAppend = SessionIndex.prototype.append;
				let failOptOutAppend = false;
				const appendSpy = spyOn(SessionIndex.prototype, "append").mockImplementation(function (
					this: SessionIndex,
					event,
					expected,
				) {
					if (failOptOutAppend && event.type === "host_registered" && event.notificationsOptOut === true) {
						return Promise.reject(new Error("consent append failed"));
					}
					return originalAppend.call(this, event, expected);
				});

				const openSocket = async (): Promise<{ ws: WebSocket; frames: Array<Record<string, unknown>> }> => {
					const { url, token } = readTestSdkEndpoint(endpointPath);
					const frames: Array<Record<string, unknown>> = [];
					const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(ws);
					ws.addEventListener("message", event => frames.push(JSON.parse(String((event as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						ws.addEventListener("open", () => resolve());
						ws.addEventListener("error", () => reject(new Error("ws error")));
					});
					return { ws, frames };
				};

				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "lifecycle endpoint file");
					const index = await new SessionIndex(agentDir).open();
					await index.refresh();
					expect(index.listSessions().sessions.find(session => session.sessionId === sessionId)).toMatchObject({
						notificationsOptOut: true,
					});

					await commands.get("notify")!.handler("on", ctx);
					await waitFor(() => controller.query(ctx).running, 4_000, "notifications runtime after opt-in");
					await index.refresh();
					expect(index.listSessions().sessions.find(session => session.sessionId === sessionId)).toMatchObject({
						notificationsOptOut: false,
					});

					const router = await openSocket();
					router.ws.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [NOTIFICATION_ROUTER_CAPABILITY],
						}),
					);
					router.ws.send(
						JSON.stringify({
							type: "event_replay",
							id: "router-replay",
							sinceSeq: 0,
							capabilities: [NOTIFICATION_ROUTER_CAPABILITY],
						}),
					);
					await waitFor(
						() =>
							router.frames.some(frame => frame.type === "event_replay_result" && frame.id === "router-replay"),
						4_000,
						"notification router replay",
					);

					// Legacy pre-router daemon: no router marker, but it advertises the
					// narrow observer+turn-stream signature base-version daemons negotiate
					// and proves its provider role with an attestation before any v3 frame.
					const legacyRouter = await openSocket();
					legacyRouter.ws.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [SESSION_HOST_OBSERVER_CAPABILITY, TURN_STREAM_CAPABILITY],
						}),
					);
					await sendProviderAttestation(legacyRouter.ws, legacyRouter.frames);
					legacyRouter.ws.send(
						JSON.stringify({
							type: "event_replay",
							id: "legacy-router-replay",
							sinceSeq: 0,
							capabilities: [SESSION_HOST_OBSERVER_CAPABILITY, TURN_STREAM_CAPABILITY],
						}),
					);
					await waitFor(
						() =>
							legacyRouter.frames.some(
								frame => frame.type === "event_replay_result" && frame.id === "legacy-router-replay",
							),
						4_000,
						"legacy router replay",
					);

					const sdk = await openSocket();
					sdk.ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, capabilities: [] }));
					sdk.ws.send(
						JSON.stringify({
							type: "event_replay",
							id: "sdk-replay",
							sinceSeq: 0,
							capabilities: [],
						}),
					);
					await waitFor(
						() => sdk.frames.some(frame => frame.type === "event_replay_result" && frame.id === "sdk-replay"),
						4_000,
						"sdk replay",
					);

					failOptOutAppend = true;
					await expect(commands.get("notify")!.handler("off", ctx)).rejects.toThrow("consent append failed");
					await waitFor(
						() => router.frames.some(frame => frame.type === "notifications_revoked"),
						4_000,
						"live router revocation notice",
					);
					await waitFor(
						() => legacyRouter.frames.some(frame => frame.type === "notifications_revoked"),
						4_000,
						"live legacy router revocation notice",
					);
					expect(controller.query(ctx).running).toBe(false);
					await index.refresh();
					expect(index.listSessions().sessions.find(session => session.sessionId === sessionId)).toMatchObject({
						notificationsOptOut: false,
					});

					const reattachedRouter = await openSocket();
					reattachedRouter.ws.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [NOTIFICATION_ROUTER_CAPABILITY],
						}),
					);
					reattachedRouter.ws.send(
						JSON.stringify({
							type: "event_replay",
							id: "router-replay-after-failure",
							sinceSeq: 0,
							capabilities: [NOTIFICATION_ROUTER_CAPABILITY],
						}),
					);
					await waitFor(
						() =>
							reattachedRouter.frames.some(
								frame => frame.type === "event_replay_result" && frame.id === "router-replay-after-failure",
							),
						4_000,
						"gated router replay after failed opt-out",
					);
					const blockedReplay = reattachedRouter.frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "router-replay-after-failure",
					);
					expect(blockedReplay?.events).toEqual([]);
					reattachedRouter.ws.send(
						JSON.stringify({
							type: "control_request",
							id: "router-control-after-failure",
							operation: "turn.prompt",
							input: { text: "should not dispatch after failed opt-out" },
						}),
					);
					reattachedRouter.ws.send(
						JSON.stringify({
							type: "query_request",
							id: "router-query-after-failure",
							query: "session.status",
							input: {},
						}),
					);
					await waitFor(
						() =>
							reattachedRouter.frames.some(
								frame => frame.type === "control_response" && frame.id === "router-control-after-failure",
							) &&
							reattachedRouter.frames.some(
								frame => frame.type === "query_response" && frame.id === "router-query-after-failure",
							),
						4_000,
						"re-attached adapter control rejection after failed opt-out",
					);
					const blockedControl = reattachedRouter.frames.find(
						frame => frame.type === "control_response" && frame.id === "router-control-after-failure",
					) as { ok?: boolean; error?: { code?: string } } | undefined;
					const blockedQuery = reattachedRouter.frames.find(
						frame => frame.type === "query_response" && frame.id === "router-query-after-failure",
					) as { ok?: boolean; error?: { code?: string } } | undefined;
					expect(blockedControl?.ok).toBe(false);
					expect(blockedControl?.error?.code).toBe("operation_prohibited");
					expect(blockedQuery?.ok).toBe(false);
					expect(blockedQuery?.error?.code).toBe("operation_prohibited");

					const reattachedLegacyRouter = await openSocket();
					reattachedLegacyRouter.ws.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [SESSION_HOST_OBSERVER_CAPABILITY, TURN_STREAM_CAPABILITY],
						}),
					);
					await sendProviderAttestation(reattachedLegacyRouter.ws, reattachedLegacyRouter.frames);
					reattachedLegacyRouter.ws.send(
						JSON.stringify({
							type: "event_replay",
							id: "legacy-router-replay-after-failure",
							sinceSeq: 0,
							capabilities: [SESSION_HOST_OBSERVER_CAPABILITY, TURN_STREAM_CAPABILITY],
						}),
					);
					await waitFor(
						() =>
							reattachedLegacyRouter.frames.some(
								frame =>
									frame.type === "event_replay_result" && frame.id === "legacy-router-replay-after-failure",
							),
						4_000,
						"gated legacy router replay after failed opt-out",
					);
					const blockedLegacyReplay = reattachedLegacyRouter.frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "legacy-router-replay-after-failure",
					);
					expect(blockedLegacyReplay?.events).toEqual([]);

					router.frames.length = 0;
					sdk.frames.length = 0;
					reattachedRouter.frames.length = 0;
					await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
					await waitFor(
						() => sdk.frames.some(frame => frame.type === "activity" && frame.state === "busy"),
						4_000,
						"sdk activity after failed opt-out",
					);
					await handlers.get("agent_end")!({ type: "agent_end", stopReason: "complete", messages: [] }, ctx);
					await waitFor(
						() => sdk.frames.some(frame => frame.type === "activity" && frame.state === "idle"),
						4_000,
						"sdk idle activity after failed opt-out",
					);
					await sleep(150);
					const leaksForbiddenFrame = (frame: Record<string, unknown>) => {
						const payload =
							frame.payload && typeof frame.payload === "object" && !Array.isArray(frame.payload)
								? (frame.payload as Record<string, unknown>)
								: undefined;
						const type = String(payload?.type ?? frame.type ?? frame.kind ?? "");
						return ["activity", "agent_start", "agent_end", "identity_header", "turn_stream"].includes(type);
					};
					expect(router.frames.filter(leaksForbiddenFrame)).toEqual([]);
					expect(reattachedRouter.frames.filter(leaksForbiddenFrame)).toEqual([]);
					expect(legacyRouter.frames.filter(leaksForbiddenFrame)).toEqual([]);
					expect(reattachedLegacyRouter.frames.filter(leaksForbiddenFrame)).toEqual([]);
				} finally {
					appendSpy.mockRestore();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("in-flight transcript query resolving after live opt-out does not leak to a notification router", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-inflight-q02-"));
				tempDirs.push(cwd);
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const settings = isolatedNotificationSettings(agentDir, {
					"notifications.enabled": true,
					"notifications.telegram.enabled": true,
					"notifications.telegram.botToken": BOT_TOKEN,
					"notifications.telegram.chatId": "42",
				});
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
						commands.set(name, command);
					},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;
				const controller = new NotificationSessionController({
					eligible: true,
					getConfig: () => getNotificationConfig(settings),
				});
				createNotificationsExtension(api, {
					settings,
					notificationsOptOut: false,
					controller,
					ensureTelegramDaemon: async () => "attached",
				});

				const transcriptRead = Promise.withResolvers<unknown[]>();
				let transcriptReadStarted = false;
				const sessionId = `optout-inflight-q02-${Date.now()}`;
				const ctx = {
					cwd,
					getTranscript: () => {
						transcriptReadStarted = true;
						return transcriptRead.promise;
					},
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "In-flight transcript query",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
					ui: { notify: () => {} },
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);

				const originalAppend = SessionIndex.prototype.append;
				const appendBlocked = Promise.withResolvers<void>();
				const releaseAppend = Promise.withResolvers<void>();
				let blockOptOutAppend = false;
				const appendSpy = spyOn(SessionIndex.prototype, "append").mockImplementation(async function (
					this: SessionIndex,
					event,
					expected,
				) {
					if (
						blockOptOutAppend &&
						event.type === "host_registered" &&
						event.sessionId === sessionId &&
						event.notificationsOptOut === true
					) {
						appendBlocked.resolve();
						await releaseAppend.promise;
					}
					return await originalAppend.call(this, event, expected);
				});

				let optOut: Promise<void> | undefined;
				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "lifecycle endpoint file");
					await commands.get("notify")!.handler("on", ctx);
					await waitFor(() => controller.query(ctx).running, 4_000, "notifications runtime after opt-in");

					const { url, token } = readTestSdkEndpoint(endpointPath);
					const frames: Array<Record<string, unknown>> = [];
					const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(ws);
					ws.addEventListener("message", event => frames.push(JSON.parse(String((event as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						ws.addEventListener("open", () => resolve());
						ws.addEventListener("error", () => reject(new Error("ws error")));
					});
					ws.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [NOTIFICATION_ROUTER_CAPABILITY],
						}),
					);
					ws.send(
						JSON.stringify({
							type: "event_replay",
							id: "router-inflight-replay",
							sinceSeq: 0,
							capabilities: [NOTIFICATION_ROUTER_CAPABILITY],
						}),
					);
					await waitFor(
						() =>
							frames.some(
								frame => frame.type === "event_replay_result" && frame.id === "router-inflight-replay",
							),
						4_000,
						"notification router replay before query",
					);

					ws.send(
						JSON.stringify({
							type: "query_request",
							id: "router-inflight-q02",
							query: "Q02",
							input: { entryId: "target" },
						}),
					);
					await waitFor(() => transcriptReadStarted, 4_000, "in-flight transcript body read");

					blockOptOutAppend = true;
					optOut = commands.get("notify")!.handler("off", ctx);
					await appendBlocked.promise;
					await waitFor(
						() => frames.some(frame => frame.type === "notifications_revoked"),
						4_000,
						"router revocation notice before persistence completes",
					);

					transcriptRead.resolve([{ id: "target", body: "secret transcript body" }]);
					await waitFor(
						() => frames.some(frame => frame.type === "query_response" && frame.id === "router-inflight-q02"),
						4_000,
						"post-revocation query response",
					);
					const response = frames.find(
						frame => frame.type === "query_response" && frame.id === "router-inflight-q02",
					) as { ok?: boolean; error?: { code?: string } } | undefined;
					expect(response?.ok).toBe(false);
					expect(response?.error?.code).toBe("operation_prohibited");
					expect(JSON.stringify(frames)).not.toContain("secret transcript body");

					releaseAppend.resolve();
					await optOut;
				} finally {
					transcriptRead.resolve([]);
					releaseAppend.resolve();
					await optOut?.catch(() => undefined);
					appendSpy.mockRestore();
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("consent revocation fences correlated prompt frames to a legacy notification adapter", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-correlated-legacy-"));
				tempDirs.push(cwd);
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const settings = isolatedNotificationSettings(agentDir, {
					"notifications.enabled": true,
					"notifications.telegram.enabled": true,
					"notifications.telegram.botToken": BOT_TOKEN,
					"notifications.telegram.chatId": "42",
				});
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
						commands.set(name, command);
					},
					sendUserMessage: async (
						_content: unknown,
						options?: { onPreflightAccepted?: () => void; onPreflightAcceptCommit?: () => void | Promise<void> },
					) => {
						if (options?.onPreflightAcceptCommit) await options.onPreflightAcceptCommit();
						else options?.onPreflightAccepted?.();
					},
				} as unknown as ExtensionAPI;
				const controller = new NotificationSessionController({
					eligible: true,
					getConfig: () => getNotificationConfig(settings),
				});
				createNotificationsExtension(api, {
					settings,
					notificationsOptOut: false,
					controller,
					ensureTelegramDaemon: async () => "attached",
				});

				const sessionId = `optout-correlated-legacy-${Date.now()}`;
				const ctx = {
					cwd,
					getActivePromptHandle: () => undefined,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "Correlated legacy adapter",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
					ui: { notify: () => {} },
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);

				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "lifecycle endpoint file");
					await commands.get("notify")!.handler("on", ctx);
					await waitFor(() => controller.query(ctx).running, 4_000, "notifications runtime after opt-in");

					const { url, token } = readTestSdkEndpoint(endpointPath);
					const frames: Array<Record<string, unknown>> = [];
					const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(ws);
					ws.addEventListener("message", event => frames.push(JSON.parse(String((event as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						ws.addEventListener("open", () => resolve());
						ws.addEventListener("error", () => reject(new Error("ws error")));
					});
					// Base-version ChatDaemonRuntime negotiates the observer +
					// turn-stream pair and positioned notification effects, identifying
					// it as a notification adapter without the newer router capability.
					ws.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [
								SESSION_HOST_OBSERVER_CAPABILITY,
								TURN_STREAM_CAPABILITY,
								POSITIONED_NOTIFICATION_EFFECTS_CAPABILITY,
							],
						}),
					);
					await waitFor(() => frames.some(frame => frame.type === "hello"), 4_000, "server hello");

					ws.send(
						JSON.stringify({
							type: "control_request",
							id: "legacy-prompt-before-revoke",
							operation: "turn.prompt",
							input: { text: "accepted before revocation" },
						}),
					);
					await waitFor(
						() =>
							frames.some(
								frame => frame.type === "control_response" && frame.id === "legacy-prompt-before-revoke",
							),
						4_000,
						"accepted legacy prompt response",
					);
					const acknowledgement = frames.find(
						frame => frame.type === "control_response" && frame.id === "legacy-prompt-before-revoke",
					) as { ok?: boolean; result?: { accepted?: boolean; commandId?: string; turnId?: string } } | undefined;
					expect(acknowledgement).toMatchObject({ ok: true, result: { accepted: true } });
					if (
						typeof acknowledgement?.result?.commandId !== "string" ||
						typeof acknowledgement.result.turnId !== "string"
					)
						throw new Error("missing accepted prompt correlation");

					await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
					await handlers.get("message_update")!(
						{
							type: "message_update",
							message: { role: "assistant", content: [{ type: "text", text: "pre-revocation" }] },
							assistantMessageEvent: { type: "text_delta", delta: "pre-revocation-secret" },
						},
						ctx,
					);
					await waitFor(
						() =>
							frames.some(
								frame =>
									frame.type === "event" &&
									frame.kind === "message_update" &&
									JSON.stringify(frame).includes("pre-revocation-secret"),
							),
						4_000,
						"pre-revocation correlated message_update",
					);

					await commands.get("notify")!.handler("off", ctx);
					await waitFor(
						() => frames.some(frame => frame.type === "notifications_revoked"),
						4_000,
						"revocation notice",
					);
					const boundary = frames.length;

					await handlers.get("message_update")!(
						{
							type: "message_update",
							message: { role: "assistant", content: [{ type: "text", text: "post-revocation" }] },
							assistantMessageEvent: { type: "text_delta", delta: "post-revocation-secret" },
						},
						ctx,
					);
					await handlers.get("message_end")!(
						{
							type: "message_end",
							message: { role: "assistant", content: "post-revocation-final-secret" },
						},
						ctx,
					);
					await handlers.get("agent_end")!({ type: "agent_end", stopReason: "complete", messages: [] }, ctx);
					await sleep(200);

					const leaked = frames.slice(boundary);
					expect(JSON.stringify(leaked)).not.toContain("post-revocation-secret");
					expect(JSON.stringify(leaked)).not.toContain("post-revocation-final-secret");
					expect(leaked.some(frame => frame.kind === "message_update" || frame.kind === "message_end")).toBe(
						false,
					);
				} finally {
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("eligible lifecycle notifications host advertises explicit admission and attaches to a notification router", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "1", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-eligible-lifecycle-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const settings = isolatedNotificationSettings(agentDir, {
					"notifications.enabled": true,
					"notifications.telegram.enabled": false,
					"notifications.discord.enabled": false,
					"notifications.slack.enabled": false,
				});
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;
				attachLifecycleStartupCapability(
					api,
					new SdkStartupCapability(new SdkStartupRollbackTracker(), "immediate", "eligible-lifecycle-req"),
				);
				createNotificationsExtension(api, {
					settings,
					notificationsOptOut: false,
					controller: new NotificationSessionController({
						eligible: true,
						getConfig: () => getNotificationConfig(settings),
					}),
				});
				const sessionId = `eligible-lifecycle-${Date.now()}`;
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "Eligible session",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;
				const attached: string[] = [];
				const router = new SessionRouter({
					agentDir,
					observer: true,
					excludeNotificationsOptOut: true,
					deps: {
						createClient: async authority => {
							attached.push(authority.sessionId);
							return createFakeRouterClient(authority.sessionId);
						},
					},
				});
				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					const index = await new SessionIndex(agentDir).open();
					const row = index.listSessions().sessions.find(session => session.sessionId === sessionId);
					expect(row).toBeDefined();
					expect(row?.notificationsOptOut).toBe(false);
					await router.start();
					expect(attached).toEqual([sessionId]);
				} finally {
					await router.stop();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup);
				}
			},
		);
	}, 20_000);

	for (const envCase of [
		{ label: "GJC_NOTIFICATIONS=0", env: { GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined } },
		{ label: "GJC_NOTIFY=off", env: { GJC_NOTIFICATIONS: undefined, GJC_NOTIFY: "off" } },
	] as const) {
		test(`lifecycle notifications host under ${envCase.label} replays authenticated identity and rename while advertising daemon opt-out`, async () => {
			await withNotificationEnv(envCase.env, async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-lifecycle-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const settings = isolatedNotificationSettings(agentDir, {
					"notifications.enabled": true,
					"notifications.telegram.enabled": true,
					"notifications.telegram.botToken": BOT_TOKEN,
					"notifications.telegram.chatId": "42",
				});
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const rollback = new SdkStartupRollbackTracker();
				const capability = new SdkStartupCapability(rollback, "immediate", "optout-lifecycle-req");
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;
				attachLifecycleStartupCapability(api, capability);
				createNotificationsExtension(api, {
					settings,
					notificationsOptOut: true,
					controller: new NotificationSessionController({
						eligible: false,
						getConfig: () => settings.getNotificationSettingsSnapshot() as never,
					}),
				});

				const sessionId = `optout-lifecycle-${Date.now()}`;
				let sessionName = "Initial secret title";
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => sessionName,
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;

				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);
				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "lifecycle endpoint file");

					// Verify broker registration recorded notificationsOptOut: true in SessionIndex.
					const index = await new SessionIndex(agentDir).open();
					const row = index.listSessions().sessions.find(session => session.sessionId === sessionId);
					expect(row?.notificationsOptOut).toBe(true);

					const { url, token } = readTestSdkEndpoint(endpointPath);
					const frames: Array<Record<string, unknown>> = [];
					const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(ws);
					ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						ws.addEventListener("open", () => resolve());
						ws.addEventListener("error", () => reject(new Error("ws error")));
					});

					// Replay from seq 0 to observe everything emitted since startup.
					ws.send(JSON.stringify({ type: "event_replay", id: "replay-optout", fromSeq: 0 }));
					await waitFor(
						() => frames.some(frame => frame.type === "event_replay_result" && frame.id === "replay-optout"),
						4_000,
						"event_replay_result",
					);

					// Authenticated SDK clients retain identity updates despite daemon opt-out.
					sessionName = "Renamed secret title";
					await waitFor(
						() => frames.some(frame => frame.type === "identity_header" && frame.title === sessionName),
						4_000,
						"renamed authenticated identity header",
					);

					// Trigger an agent turn start/end to verify SDK activity frames remain intact for ACP/SDK clients.
					await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
					await handlers.get("agent_end")!({ type: "agent_end", stopReason: "complete", messages: [] }, ctx);
					await waitFor(
						() => frames.some(frame => frame.type === "activity" && frame.state === "idle"),
						4_000,
						"idle activity frame",
					);

					const replay = frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "replay-optout",
					);
					const replayedEvents = (replay?.events ?? []) as Array<{
						kind?: string;
						name?: string;
						payload?: { type?: string; name?: string; sessionId?: string; title?: string };
					}>;
					expect(
						replayedEvents.some(
							ev =>
								ev.kind === "session_ready" ||
								ev.name === "session_ready" ||
								ev.payload?.name === "session_ready",
						),
					).toBe(true);
					expect(replayedEvents.map(ev => ev.payload)).toContainEqual(
						expect.objectContaining({
							type: "identity_header",
							sessionId,
							title: "Initial secret title",
						}),
					);
					expect(frames).toContainEqual(
						expect.objectContaining({ type: "identity_header", sessionId, title: "Renamed secret title" }),
					);
					expect(frames.some(frame => frame.type === "activity" && frame.state === "busy")).toBe(true);
					await index.refresh();
					expect(index.listSessions().sessions.find(session => session.sessionId === sessionId)).toMatchObject({
						notificationsOptOut: true,
					});
				} finally {
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			});
		}, 20_000);
	}

	test("opted-out lifecycle host keeps ordinary SDK clients negotiating shared capabilities accessible", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-shared-capabilities-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const settings = isolatedNotificationSettings(agentDir, {
					"notifications.enabled": true,
					"notifications.telegram.enabled": true,
					"notifications.telegram.botToken": BOT_TOKEN,
					"notifications.telegram.chatId": "42",
				});
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;
				attachLifecycleStartupCapability(
					api,
					new SdkStartupCapability(
						new SdkStartupRollbackTracker(),
						"immediate",
						"shared-capabilities-lifecycle-req",
					),
				);
				createNotificationsExtension(api, {
					settings,
					notificationsOptOut: true,
					controller: new NotificationSessionController({
						eligible: false,
						getConfig: () => settings.getNotificationSettingsSnapshot() as never,
					}),
				});
				const sessionId = `optout-shared-capabilities-${Date.now()}`;
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "Shared capability session",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);
				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "lifecycle endpoint file");
					const { url, token } = readTestSdkEndpoint(endpointPath);
					const frames: Array<Record<string, unknown>> = [];
					const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(ws);
					ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						ws.addEventListener("open", () => resolve());
						ws.addEventListener("error", () => reject(new Error("ws error")));
					});
					ws.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [TOOL_ACTIVITY_CAPABILITY, CLIENT_PING_PONG_CAPABILITY],
						}),
					);
					ws.send(
						JSON.stringify({
							type: "query_request",
							id: "shared-query",
							query: "session.status",
							input: {},
						}),
					);
					ws.send(JSON.stringify({ type: "event_replay", id: "shared-replay", fromSeq: 0 }));
					await waitFor(
						() =>
							frames.some(frame => frame.type === "query_response" && frame.id === "shared-query") &&
							frames.some(frame => frame.type === "event_replay_result" && frame.id === "shared-replay"),
						4_000,
						"ordinary shared-capability SDK responses",
					);
					const query = frames.find(frame => frame.type === "query_response" && frame.id === "shared-query") as
						| { error?: { code?: string } }
						| undefined;
					expect(query?.error?.code).not.toBe("operation_prohibited");
					const replay = frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "shared-replay",
					) as { ok?: boolean; events?: unknown[] } | undefined;
					expect(replay?.ok).toBe(true);
					expect((replay?.events ?? []).length).toBeGreaterThan(0);

					await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
					await handlers.get("agent_end")!({ type: "agent_end", stopReason: "complete", messages: [] }, ctx);
					await waitFor(
						() => frames.some(frame => frame.type === "activity" && frame.state === "idle"),
						4_000,
						"ordinary shared-capability SDK live activity",
					);
				} finally {
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("opted-out lifecycle host fences a resident pre-opt-out notification router from replay and live identity", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-legacy-router-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const settings = isolatedNotificationSettings(agentDir, {
					"notifications.enabled": true,
					"notifications.telegram.enabled": true,
					"notifications.telegram.botToken": BOT_TOKEN,
					"notifications.telegram.chatId": "42",
				});
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const rollback = new SdkStartupRollbackTracker();
				const capability = new SdkStartupCapability(rollback, "immediate", "optout-legacy-router-req");
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;
				attachLifecycleStartupCapability(api, capability);
				let ensureCalls = 0;
				createNotificationsExtension(api, {
					settings,
					notificationsOptOut: false,
					controller: new NotificationSessionController({
						eligible: true,
						getConfig: () => settings.getNotificationSettingsSnapshot() as never,
					}),
					ensureTelegramDaemon: async () => {
						ensureCalls++;
						return "attached";
					},
				});

				const sessionId = `optout-legacy-router-${Date.now()}`;
				let sessionName = "Initial secret title";
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => sessionName,
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);

				const legacyDelivered: Array<Record<string, unknown>> = [];
				let legacyAttached = false;
				// Base-version notification adapters read the additive v4 registration
				// with no opt-out filter and connect with the observer/turn-stream
				// legacy signature plus provider attestation (no explicit router role).
				const legacyRouter = new SessionRouter({
					agentDir,
					observer: true,
					providerHumanReplyCredential: "legacy-notification-adapter-test",
					deps: {
						onAttachmentReady: () => {
							legacyAttached = true;
						},
						onNotificationFrame: (_, frame) => {
							legacyDelivered.push(frame.body as Record<string, unknown>);
						},
						onFrame: (_, frame) => {
							legacyDelivered.push(frame.body as Record<string, unknown>);
						},
					},
				});
				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "lifecycle endpoint file");
					expect(ensureCalls).toBe(0);
					const index = await new SessionIndex(agentDir).open();
					await index.refresh();
					expect(
						index.listSessions().sessions.find(session => session.sessionId === sessionId)?.notificationsOptOut,
					).toBe(true);

					await legacyRouter.start();
					expect(legacyAttached).toBe(true);

					// A normal authenticated SDK connection still observes identity and
					// rename updates; it is used to synchronize the live rename timing.
					const { url, token } = readTestSdkEndpoint(endpointPath);
					const sdkFrames: Array<Record<string, unknown>> = [];
					const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(ws);
					ws.addEventListener("message", ev => sdkFrames.push(JSON.parse(String((ev as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						ws.addEventListener("open", () => resolve());
						ws.addEventListener("error", () => reject(new Error("ws error")));
					});
					ws.send(JSON.stringify({ type: "event_replay", id: "sdk-replay", fromSeq: 0 }));
					await waitFor(
						() => sdkFrames.some(frame => frame.type === "event_replay_result" && frame.id === "sdk-replay"),
						4_000,
						"sdk replay",
					);
					// A connection that has not negotiated capabilities yet models a legacy
					// observer daemon during the asynchronous capability-callback window.
					const unclassifiedFrames: Array<Record<string, unknown>> = [];
					const unclassified = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(unclassified);
					unclassified.addEventListener("message", ev =>
						unclassifiedFrames.push(JSON.parse(String((ev as MessageEvent).data))),
					);
					await new Promise<void>((resolve, reject) => {
						unclassified.addEventListener("open", () => resolve(), { once: true });
						unclassified.addEventListener("error", () => reject(new Error("ws error")), { once: true });
					});
					sessionName = "Renamed secret title";
					await waitFor(
						() => sdkFrames.some(frame => frame.type === "identity_header" && frame.title === sessionName),
						4_000,
						"renamed sdk identity header",
					);
					await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
					await handlers.get("agent_end")!({ type: "agent_end", stopReason: "complete", messages: [] }, ctx);
					await waitFor(
						() => sdkFrames.some(frame => frame.type === "activity" && frame.state === "idle"),
						4_000,
						"sdk idle activity",
					);
					await sleep(100);

					expect(legacyDelivered.filter(frame => frame.type === "identity_header")).toEqual([]);
					expect(legacyDelivered.some(frame => frame.type === "activity")).toBe(false);
					expect(unclassifiedFrames.filter(frame => frame.type === "identity_header")).toEqual([]);
					expect(
						unclassifiedFrames.some(frame => frame.type === "event" && frame.kind === "identity_header"),
					).toBe(false);
				} finally {
					await legacyRouter.stop();
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("same-ID transcript switch fences an attached notification router before queued consent reconciliation", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-same-id-transcript-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const settings = isolatedNotificationSettings(agentDir, {
					"notifications.enabled": true,
					"notifications.telegram.enabled": true,
					"notifications.telegram.botToken": BOT_TOKEN,
					"notifications.telegram.chatId": "42",
				});
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const rollback = new SdkStartupRollbackTracker();
				const capability = new SdkStartupCapability(rollback, "immediate", "optout-same-id-transcript-req");
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;
				attachLifecycleStartupCapability(api, capability);
				const controller = new NotificationSessionController({
					eligible: true,
					getConfig: () => getNotificationConfig(settings),
				});
				const attachSpy = spyOn(controller, "attachRuntime");
				createNotificationsExtension(api, {
					settings,
					notificationsOptOut: false,
					controller,
					ensureTelegramDaemon: async () => "attached",
				});
				const attachedRuntime = attachSpy.mock
					.calls[0]?.[0] as unknown as NotificationSessionRuntime<ExtensionContext>;
				if (!attachedRuntime) throw new Error("Missing attached notification runtime");

				const sessionId = `optout-same-id-transcript-${Date.now()}`;
				let sessionFile = path.join(cwd, ".gjc", "agent", "sessions", "transcript-a.jsonl");
				let sessionName = "Transcript A title";
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionFile: () => sessionFile,
						getSessionName: () => sessionName,
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);

				const delivered: Array<Record<string, unknown>> = [];
				let routerAttached = false;
				const router = new SessionRouter({
					agentDir,
					observer: true,
					excludeNotificationsOptOut: true,
					deps: {
						onAttachmentReady: () => {
							routerAttached = true;
						},
						onNotificationFrame: (_, frame) => {
							delivered.push(frame.body as Record<string, unknown>);
						},
						onFrame: (_, frame) => {
							delivered.push(frame.body as Record<string, unknown>);
						},
					},
				});
				const priorEntered = Promise.withResolvers<void>();
				const priorRelease = Promise.withResolvers<void>();
				let switchPromise: Promise<void> | undefined;
				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "lifecycle endpoint file");
					// Explicitly opt transcript A in after startup (GJC_NOTIFICATIONS=0).
					await controller.setLocalEnabled(ctx, true);
					const index = await new SessionIndex(agentDir).open();
					await waitFor(
						() => {
							void index.refresh();
							return (
								index.listSessions().sessions.find(session => session.sessionId === sessionId)
									?.notificationsOptOut === false
							);
						},
						8_000,
						"transcript A opted-in registration",
					);

					await router.start();
					await waitFor(() => routerAttached, 4_000, "notification router attachment");

					const { url, token } = readTestSdkEndpoint(endpointPath);
					const sdkFrames: Array<Record<string, unknown>> = [];
					const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(ws);
					ws.addEventListener("message", ev => sdkFrames.push(JSON.parse(String((ev as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						ws.addEventListener("open", () => resolve());
						ws.addEventListener("error", () => reject(new Error("ws error")));
					});
					ws.send(JSON.stringify({ type: "event_replay", id: "ordinary-pre-switch", fromSeq: 0 }));
					await waitFor(
						() =>
							sdkFrames.some(
								frame => frame.type === "event_replay_result" && frame.id === "ordinary-pre-switch",
							),
						4_000,
						"ordinary SDK ready",
					);

					// Hold a prior controller operation in flight so B's reconciliation and
					// its consent hook remain queued behind it.
					const originalReprove = attachedRuntime.reproveOwnership;
					attachedRuntime.reproveOwnership = async binding => {
						priorEntered.resolve();
						await priorRelease.promise;
						await originalReprove?.(binding);
					};
					const prior = controller.reconcileCurrentSession(ctx);
					await priorEntered.promise;

					const deliveredBeforeSwitch = delivered.length;
					sessionFile = path.join(cwd, ".gjc", "agent", "sessions", "transcript-b.jsonl");
					sessionName = "Transcript B changed title";
					switchPromise = Promise.resolve(
						handlers.get("session_switch")!(
							{
								type: "session_switch",
								previousSessionFile: path.join(cwd, ".gjc", "agent", "sessions", "transcript-a.jsonl"),
							},
							ctx,
						),
					);

					// The live identity observer publishes B's changed title to ordinary SDK
					// clients while the prior operation still blocks B's consent hook.
					await waitFor(
						() =>
							sdkFrames.some(
								frame => frame.type === "identity_header" && frame.title === "Transcript B changed title",
							),
						4_000,
						"successor identity header on ordinary SDK client",
					);
					await sleep(300);
					expect(
						delivered
							.slice(deliveredBeforeSwitch)
							.filter(frame => frame.type === "identity_header" && frame.title === "Transcript B changed title"),
					).toEqual([]);

					priorRelease.resolve();
					await prior;
					await switchPromise;
					await index.refresh();
					expect(
						index.listSessions().sessions.find(session => session.sessionId === sessionId)?.notificationsOptOut,
					).toBe(true);
					expect(
						delivered
							.slice(deliveredBeforeSwitch)
							.filter(frame => frame.type === "identity_header" && frame.title === "Transcript B changed title"),
					).toEqual([]);
				} finally {
					priorRelease.resolve();
					await switchPromise?.catch(() => undefined);
					await router.stop();
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("ChatDaemonRuntime (Discord and Slack, verbose) and TelegramNotificationDaemon ignore opted-out sessions", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-daemons-"));
		tempDirs.push(root);
		const agentDir = path.join(root, ".gjc", "agent");
		const stateRoot = path.join(root, ".gjc", "state");
		const locator = await resolveSessionLocator(root, stateRoot);

		const optedOutEndpoint = await seedEndpoint(root, "sess-opted-out");
		const normalEndpoint = await seedEndpoint(root, "sess-normal");

		const index = await new SessionIndex(agentDir).open();
		await index.append({
			type: "host_registered",
			sessionId: "sess-opted-out",
			locator,
			endpointGeneration: 1,
			pid: process.pid,
			...optedOutEndpoint,
			notificationsOptOut: true,
		});
		await index.append({
			type: "host_registered",
			sessionId: "sess-normal",
			locator,
			endpointGeneration: 1,
			pid: process.pid,
			...normalEndpoint,
			notificationsOptOut: false,
		});

		const discordThreads: DiscordThread[] = [];
		const discordMessages: Array<{ threadId: string; content: string }> = [];
		const fakeDiscord: DiscordProvider = {
			applicationId: "app",
			botUserId: "bot",
			async start() {},
			async stop() {},
			async createThread(input) {
				const thread = {
					id: `thread-${discordThreads.length + 1}`,
					guildId: input.guildId,
					parentId: input.parentId,
					archived: false,
				};
				discordThreads.push(thread);
				return thread;
			},
			async findThreadByNonce() {
				return null;
			},
			async findMessageByNonce() {
				return null;
			},
			async postMessage(input) {
				discordMessages.push({ threadId: input.threadId, content: input.content });
				return { id: String(discordMessages.length) };
			},
			async deferInteraction() {},
			async archiveThread() {},
			async unarchiveThread() {},
		};

		const slackPosts: Array<{ channel: string; text: string; threadTs?: string }> = [];
		const fakeSlack: SlackProviderClient = {
			async start() {},
			async stop() {},
			async ack() {},
			async postMessage(input) {
				slackPosts.push({ channel: input.channel, text: input.text, threadTs: input.threadTs });
				return { channel: input.channel, ts: `1.${slackPosts.length}`, client_msg_id: input.clientMsgId };
			},
			async findMessageByClientMsgId() {
				return null;
			},
		};

		const discordAttached: string[] = [];
		const discordRuntime = new ChatDaemonRuntime(
			{
				kind: "discord",
				agentDir,
				config: {
					identity: "test-discord-daemon",
					notifications: {
						discord: { botToken: "d-tok", applicationId: "app", guildId: "guild", parentChannelId: "parent" },
					},
					presentation: { redact: false, verbosity: "verbose" },
				},
			},
			{
				createDiscordProvider: () => fakeDiscord,
				routerDeps: {
					createClient: async authority => {
						discordAttached.push(authority.sessionId);
						return createFakeRouterClient(authority.sessionId, true);
					},
				},
			},
		);
		const slackAttached: string[] = [];
		const slackRuntime = new ChatDaemonRuntime(
			{
				kind: "slack",
				agentDir,
				config: {
					identity: "test-slack-daemon",
					notifications: {
						slack: { botToken: "xoxb-tok", appToken: "xapp-tok", workspaceId: "team", channelId: "chan" },
					},
					presentation: { redact: false, verbosity: "verbose" },
				},
			},
			{
				createSlackProvider: () => fakeSlack,
				routerDeps: {
					createClient: async authority => {
						slackAttached.push(authority.sessionId);
						return createFakeRouterClient(authority.sessionId, true);
					},
				},
			},
		);

		const optedOutTgRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-tg-only-"));
		tempDirs.push(optedOutTgRoot);
		const tgAgentDir = path.join(optedOutTgRoot, ".gjc", "agent");
		const tgStateRoot = path.join(optedOutTgRoot, ".gjc", "state");
		const tgLocator = await resolveSessionLocator(optedOutTgRoot, tgStateRoot);
		const tgOptedOutEp = await seedEndpoint(optedOutTgRoot, "sess-tg-opted-out");
		const tgNormalEp = await seedEndpoint(optedOutTgRoot, "sess-tg-normal");
		const tgIndex = await new SessionIndex(tgAgentDir).open();
		await tgIndex.append({
			type: "host_registered",
			sessionId: "sess-tg-opted-out",
			locator: tgLocator,
			endpointGeneration: 1,
			pid: process.pid,
			...tgOptedOutEp,
			notificationsOptOut: true,
		});
		await tgIndex.append({
			type: "host_registered",
			sessionId: "sess-tg-normal",
			locator: tgLocator,
			endpointGeneration: 1,
			pid: process.pid,
			...tgNormalEp,
			notificationsOptOut: false,
		});

		const tgSettings = telegramSettings(tgAgentDir);
		const ownership = await acquireDaemonOwnership({
			settings: tgSettings,
			tokenFingerprint: tokenFingerprint(BOT_TOKEN),
			chatId: "42",
		});
		expect(ownership.acquired).toBe(true);
		if (!ownership.acquired || !ownership.ownerId) throw new Error("Expected Telegram daemon ownership acquisition");

		const tgAttached: string[] = [];
		const tgBotCalls: Array<{ method: string; body: unknown }> = [];
		let tgReconciled = false;
		const fakeBotApi: BotApi = {
			call: async (method, body) => {
				tgBotCalls.push({ method, body });
				if (method === "getMe")
					return { ok: true, result: { id: 1, is_bot: true, first_name: "Bot", username: "bot" } };
				if (method === "getUpdates") return { ok: true, result: [] };
				if (method === "getChat") return { ok: true, result: { id: 42, type: "supergroup", is_forum: true } };
				if (method === "createForumTopic") return { ok: true, result: { message_thread_id: 777 } };
				if (method === "sendMessage") return { ok: true, result: { message_id: tgBotCalls.length } };
				return { ok: true, result: true };
			},
		};
		const tgDaemon = new TelegramNotificationDaemon({
			settings: tgSettings,
			botToken: BOT_TOKEN,
			chatId: "42",
			ownerId: ownership.ownerId,
			botApi: fakeBotApi,
			routerDeps: {
				onReconciled: () => {
					tgReconciled = true;
				},
				createClient: async authority => {
					tgAttached.push(authority.sessionId);
					return createFakeRouterClient(authority.sessionId, true);
				},
			},
		});

		try {
			await discordRuntime.start();
			await slackRuntime.start();
			await waitFor(() => discordMessages.length > 0 && slackPosts.length > 0, 4_000, "control session chat posts");

			expect(discordAttached).toEqual(["sess-normal"]);
			expect(slackAttached).toEqual(["sess-normal"]);
			expect(discordThreads).toHaveLength(1);
			expect(discordMessages.every(msg => !msg.content.includes("sess-opted-out"))).toBe(true);
			expect(slackPosts.every(post => !post.text.includes("sess-opted-out"))).toBe(true);

			const runPromise = tgDaemon.run();
			await waitFor(() => tgReconciled, 4_000, "telegram daemon initial router reconciliation");
			tgDaemon.requestStop();
			await runPromise;

			expect(tgAttached).toEqual(["sess-tg-normal"]);
			expect(tgBotCalls.some(call => JSON.stringify(call.body ?? "").includes("sess-tg-opted-out"))).toBe(false);
		} finally {
			await discordRuntime.stop();
			await slackRuntime.stop();
			tgDaemon.requestStop();
		}
	});

	test("SDK-only runtime extension advertises notificationsOptOut on broker registration when opted out", async () => {
		await withNotificationEnv({ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined }, async () => {
			const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-sdk-only-"));
			const agentDir = path.join(cwd, ".gjc", "agent");
			const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
			const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
			const api = {
				on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
					handlers.set(event, handler);
				},
				registerCommand: () => {},
				sendUserMessage: () => {},
			} as unknown as ExtensionAPI;

			// broker-seam-opt-out: uses the fixture broker started above and stopped in finally.
			createSdkSessionRuntimeExtension(api, {
				agentDir,
				notificationsOptOut: true,
				createTransport: input => createSdkWebSocketTransport(input),
			});

			const sessionId = `optout-sdk-only-${Date.now()}`;
			const ctx = {
				cwd,
				sessionManager: {
					getSessionId: () => sessionId,
					getSessionName: () => "Ordinary opted-out",
					getArtifactsDir: () => cwd,
					getCwd: () => cwd,
				},
			} as unknown as ExtensionContext;

			const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);
			try {
				await handlers.get("session_start")!({ type: "session_start" }, ctx);
				await waitFor(() => fs.existsSync(endpointPath), 8_000, "sdk-only endpoint file");
				const index = await new SessionIndex(agentDir).open();
				await waitFor(
					() => {
						void index.refresh();
						return index.listSessions().sessions.some(session => session.sessionId === sessionId);
					},
					8_000,
					"sdk-only broker registration in SessionIndex",
				);
				await index.refresh();
				const row = index.listSessions().sessions.find(session => session.sessionId === sessionId);
				expect(row?.notificationsOptOut).toBe(true);
			} finally {
				await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
				await cleanupFixtureRoot(cleanup).catch(() => undefined);
			}
		});
	}, 20_000);

	test("SDK-only opted-out host fences a resident legacy notification router from replay and live delivery", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFY: "off", GJC_NOTIFICATIONS: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-sdk-only-router-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;

				// broker-seam-opt-out: uses the fixture broker started above and stopped in finally.
				createSdkSessionRuntimeExtension(api, {
					agentDir,
					createTransport: input => createSdkWebSocketTransport(input),
				});

				const sessionId = `optout-sdk-only-router-${Date.now()}`;
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "Ordinary opted-out",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);

				const legacyDelivered: Array<Record<string, unknown>> = [];
				let legacyAttached = false;
				// Base-version notification routers have no opt-out filter and do not
				// advertise NOTIFICATION_ROUTER_CAPABILITY; they share the legacy
				// observer+turn-stream signature and prove provider provenance by
				// sending provider_human_reply_attestation before any v3 request.
				const legacyRouter = new SessionRouter({
					agentDir,
					observer: true,
					providerHumanReplyCredential: "legacy-notification-adapter-test",
					deps: {
						onAttachmentReady: () => {
							legacyAttached = true;
						},
						onNotificationFrame: (_, frame) => {
							legacyDelivered.push(frame.body as Record<string, unknown>);
						},
						onFrame: (_, frame) => {
							legacyDelivered.push(frame.body as Record<string, unknown>);
						},
					},
				});

				const sdkFrames: Array<Record<string, unknown>> = [];
				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "sdk-only endpoint file");
					const index = await new SessionIndex(agentDir).open();
					await waitFor(
						() => {
							void index.refresh();
							return index.listSessions().sessions.some(session => session.sessionId === sessionId);
						},
						8_000,
						"sdk-only broker registration in SessionIndex",
					);
					await index.refresh();
					expect(
						index.listSessions().sessions.find(session => session.sessionId === sessionId)?.notificationsOptOut,
					).toBe(true);

					await legacyRouter.start();
					await waitFor(() => legacyAttached, 4_000, "legacy router attachment");

					const { url, token } = readTestSdkEndpoint(endpointPath);
					const sdk = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(sdk);
					sdk.addEventListener("message", ev => sdkFrames.push(JSON.parse(String((ev as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						sdk.addEventListener("open", () => resolve());
						sdk.addEventListener("error", () => reject(new Error("ws error")));
					});
					sdk.send(JSON.stringify({ type: "hello", protocolVersion: 3, capabilities: [] }));
					sdk.send(JSON.stringify({ type: "event_replay", id: "sdk-only-replay", fromSeq: 0 }));
					await waitFor(
						() => sdkFrames.some(frame => frame.type === "event_replay_result" && frame.id === "sdk-only-replay"),
						4_000,
						"ordinary SDK replay",
					);
					const replay = sdkFrames.find(
						frame => frame.type === "event_replay_result" && frame.id === "sdk-only-replay",
					);
					const replayed = (replay?.events ?? []) as Array<{
						kind?: string;
						name?: string;
						payload?: { type?: string; name?: string };
					}>;
					expect(
						replayed.some(
							ev =>
								ev.kind === "session_ready" ||
								ev.name === "session_ready" ||
								ev.payload?.name === "session_ready",
						),
					).toBe(true);

					await sleep(100);
					await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
					await handlers.get("agent_end")!({ type: "agent_end", stopReason: "complete", messages: [] }, ctx);
					await waitFor(
						() =>
							sdkFrames.some(
								frame =>
									frame.kind === "agent_end" ||
									(frame.payload as { type?: string } | undefined)?.type === "agent_end",
							),
						4_000,
						"ordinary SDK live lifecycle",
					);
					await sleep(100);

					const leaked = JSON.stringify(legacyDelivered);
					expect(leaked).not.toContain("session_ready");
					expect(leaked).not.toContain("agent_start");
					expect(leaked).not.toContain("agent_end");
				} finally {
					await legacyRouter.stop();
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("SDK-only opted-out host withholds un-gated events from an unclassified authenticated socket", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFY: "off", GJC_NOTIFICATIONS: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-unclassified-socket-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;

				// broker-seam-opt-out: uses the fixture broker started above and stopped in finally.
				createSdkSessionRuntimeExtension(api, {
					agentDir,
					createTransport: input => createSdkWebSocketTransport(input),
				});

				const sessionId = `optout-unclassified-socket-${Date.now()}`;
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "Unclassified authenticated socket",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);
				const sdkFrames: Array<Record<string, unknown>> = [];
				const legacyFrames: Array<Record<string, unknown>> = [];

				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "sdk-only endpoint file");
					const index = await new SessionIndex(agentDir).open();
					await waitFor(
						() => {
							void index.refresh();
							return index.listSessions().sessions.some(session => session.sessionId === sessionId);
						},
						8_000,
						"sdk-only broker registration in SessionIndex",
					);

					const { url, token } = readTestSdkEndpoint(endpointPath);
					// Positive classification as an ordinary SDK client keeps the live event lane observable.
					const sdk = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(sdk);
					sdk.addEventListener("message", ev => sdkFrames.push(JSON.parse(String((ev as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						sdk.addEventListener("open", () => resolve(), { once: true });
						sdk.addEventListener("error", () => reject(new Error("ws error")), { once: true });
					});
					sdk.send(JSON.stringify({ type: "hello", protocolVersion: 3, capabilities: [] }));
					sdk.send(JSON.stringify({ type: "event_replay", id: "classified-sdk-replay", fromSeq: 0 }));
					await waitFor(
						() =>
							sdkFrames.some(
								frame => frame.type === "event_replay_result" && frame.id === "classified-sdk-replay",
							),
						4_000,
						"ordinary SDK replay",
					);

					// A base-version legacy adapter can authenticate with the endpoint token
					// and wait for events before sending any inbound frame that would let the
					// host classify and withhold delivery from it.
					const legacy = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(legacy);
					legacy.addEventListener("message", ev =>
						legacyFrames.push(JSON.parse(String((ev as MessageEvent).data))),
					);
					await new Promise<void>((resolve, reject) => {
						legacy.addEventListener("open", () => resolve(), { once: true });
						legacy.addEventListener("error", () => reject(new Error("ws error")), { once: true });
					});
					await waitFor(
						() => legacyFrames.some(frame => frame.type === "hello"),
						4_000,
						"unclassified socket server hello",
					);

					await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
					await handlers.get("turn_start")!({ type: "turn_start" }, ctx);
					await waitFor(
						() =>
							sdkFrames.some(
								frame =>
									frame.kind === "turn_start" ||
									(frame.payload as { type?: string } | undefined)?.type === "turn_start",
							),
						4_000,
						"ordinary SDK live turn_start",
					);
					await sleep(100);

					expect(
						legacyFrames.some(
							frame =>
								frame.kind === "turn_start" ||
								(frame.payload as { type?: string } | undefined)?.type === "turn_start",
						),
					).toBe(false);
				} finally {
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("observer-only non-notification SDK client retains replay and live events when opted out", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-observer-only-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;

				// broker-seam-opt-out: uses the fixture broker started above and stopped in finally.
				createSdkSessionRuntimeExtension(api, {
					agentDir,
					notificationsOptOut: true,
					createTransport: input => createSdkWebSocketTransport(input),
				});

				const sessionId = `optout-observer-only-${Date.now()}`;
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "Observer-only opted-out",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);
				const frames: Array<Record<string, unknown>> = [];

				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "observer-only endpoint file");
					const { url, token } = readTestSdkEndpoint(endpointPath);
					const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
					openSockets.push(ws);
					ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
					await new Promise<void>((resolve, reject) => {
						ws.addEventListener("open", () => resolve());
						ws.addEventListener("error", () => reject(new Error("ws error")));
					});
					ws.send(
						JSON.stringify({
							type: "hello",
							protocolVersion: 3,
							capabilities: [SESSION_HOST_OBSERVER_CAPABILITY],
						}),
					);
					ws.send(
						JSON.stringify({
							type: "event_replay",
							id: "observer-only-lifecycle-replay",
							fromSeq: 0,
							capabilities: [SESSION_HOST_OBSERVER_CAPABILITY],
						}),
					);
					await waitFor(
						() =>
							frames.some(
								frame => frame.type === "event_replay_result" && frame.id === "observer-only-lifecycle-replay",
							),
						4_000,
						"observer-only replay",
					);
					const replay = frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "observer-only-lifecycle-replay",
					);
					const replayed = (replay?.events ?? []) as Array<{
						kind?: string;
						name?: string;
						payload?: { type?: string; name?: string };
					}>;
					expect(replay?.ok).toBe(true);
					expect(
						replayed.some(
							ev =>
								ev.kind === "session_ready" ||
								ev.name === "session_ready" ||
								ev.payload?.name === "session_ready",
						),
					).toBe(true);

					await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
					await handlers.get("agent_end")!({ type: "agent_end", stopReason: "complete", messages: [] }, ctx);
					await waitFor(
						() =>
							frames.some(
								frame =>
									frame.kind === "agent_end" ||
									(frame.payload as { type?: string } | undefined)?.type === "agent_end",
							),
						4_000,
						"observer-only live agent_end",
					);
				} finally {
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);

	test("opted-out host rejects control and query dispatch from classified notification adapters", async () => {
		await withNotificationEnv(
			{ GJC_NOTIFICATIONS: "0", GJC_NOTIFY: undefined, GJC_NOTIFICATIONS_TOKEN: undefined },
			async () => {
				const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-optout-control-fence-"));
				const agentDir = path.join(cwd, ".gjc", "agent");
				const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
				const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void> | void>();
				const api = {
					on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) => {
						handlers.set(event, handler);
					},
					registerCommand: () => {},
					sendUserMessage: () => {},
				} as unknown as ExtensionAPI;

				// broker-seam-opt-out: uses the fixture broker started above and stopped in finally.
				createSdkSessionRuntimeExtension(api, {
					agentDir,
					notificationsOptOut: true,
					createTransport: input => createSdkWebSocketTransport(input),
				});

				const sessionId = `optout-control-fence-${Date.now()}`;
				const ctx = {
					cwd,
					sessionManager: {
						getSessionId: () => sessionId,
						getSessionName: () => "Ordinary opted-out",
						getArtifactsDir: () => cwd,
						getCwd: () => cwd,
					},
				} as unknown as ExtensionContext;
				const endpointPath = path.join(cwd, ".gjc", "state", "sdk", `${sessionId}.json`);

				try {
					await handlers.get("session_start")!({ type: "session_start" }, ctx);
					await waitFor(() => fs.existsSync(endpointPath), 8_000, "sdk-only endpoint file");
					const { url, token } = readTestSdkEndpoint(endpointPath);

					const connect = async (capabilities: string[], providerAttestation = false) => {
						const frames: Array<Record<string, unknown>> = [];
						const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
						openSockets.push(ws);
						ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
						await new Promise<void>((resolve, reject) => {
							ws.addEventListener("open", () => resolve());
							ws.addEventListener("error", () => reject(new Error("ws error")));
						});
						ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, capabilities }));
						if (providerAttestation) await sendProviderAttestation(ws, frames);
						return { ws, frames };
					};

					const legacy = await connect([SESSION_HOST_OBSERVER_CAPABILITY, TURN_STREAM_CAPABILITY], true);
					legacy.ws.send(
						JSON.stringify({
							type: "control_request",
							id: "legacy-control",
							operation: "turn.prompt",
							input: { text: "should not run" },
						}),
					);
					legacy.ws.send(
						JSON.stringify({
							type: "query_request",
							id: "legacy-query",
							query: "session.status",
							input: {},
						}),
					);
					await waitFor(
						() =>
							legacy.frames.some(frame => frame.type === "control_response" && frame.id === "legacy-control") &&
							legacy.frames.some(frame => frame.type === "query_response" && frame.id === "legacy-query"),
						4_000,
						"legacy adapter rejection responses",
					);
					const control = legacy.frames.find(
						frame => frame.type === "control_response" && frame.id === "legacy-control",
					) as { ok?: boolean; error?: { code?: string } } | undefined;
					const query = legacy.frames.find(
						frame => frame.type === "query_response" && frame.id === "legacy-query",
					) as { ok?: boolean; error?: { code?: string } } | undefined;
					expect(control?.ok).toBe(false);
					expect(control?.error?.code).toBe("operation_prohibited");
					expect(query?.ok).toBe(false);
					expect(query?.error?.code).toBe("operation_prohibited");

					// A base-version hosted-subsession router shares the observer+turn-stream
					// pair without the new subsession marker or provider attestation. Its
					// replay and control/query calls must stay admitted on an opted-out host.
					const legacySubsession = await connect([SESSION_HOST_OBSERVER_CAPABILITY, TURN_STREAM_CAPABILITY]);
					legacySubsession.ws.send(
						JSON.stringify({
							type: "event_replay",
							id: "legacy-subsession-replay",
							fromSeq: 0,
						}),
					);
					legacySubsession.ws.send(
						JSON.stringify({
							type: "query_request",
							id: "legacy-subsession-query",
							query: "session.status",
							input: {},
						}),
					);
					await waitFor(
						() =>
							legacySubsession.frames.some(
								frame => frame.type === "event_replay_result" && frame.id === "legacy-subsession-replay",
							) &&
							legacySubsession.frames.some(
								frame => frame.type === "query_response" && frame.id === "legacy-subsession-query",
							),
						4_000,
						"legacy hosted-subsession router responses",
					);
					const legacySubsessionReplay = legacySubsession.frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "legacy-subsession-replay",
					) as { ok?: boolean; events?: unknown[] } | undefined;
					expect(legacySubsessionReplay?.ok).toBe(true);
					expect((legacySubsessionReplay?.events ?? []).length).toBeGreaterThan(0);
					const legacySubsessionQuery = legacySubsession.frames.find(
						frame => frame.type === "query_response" && frame.id === "legacy-subsession-query",
					) as { error?: { code?: string } } | undefined;
					expect(legacySubsessionQuery?.error?.code).not.toBe("operation_prohibited");

					const ordinary = await connect([]);
					ordinary.ws.send(
						JSON.stringify({
							type: "query_request",
							id: "ordinary-query",
							query: "session.status",
							input: {},
						}),
					);
					await waitFor(
						() => ordinary.frames.some(frame => frame.type === "query_response" && frame.id === "ordinary-query"),
						4_000,
						"ordinary SDK query response",
					);
					const ordinaryResponse = ordinary.frames.find(
						frame => frame.type === "query_response" && frame.id === "ordinary-query",
					) as { error?: { code?: string } } | undefined;
					expect(ordinaryResponse?.error?.code).not.toBe("operation_prohibited");

					// An ordinary SDK client negotiating the shared tool-activity capability
					// is not a notification adapter: its replay and requests stay intact.
					const toolActivity = await connect([TOOL_ACTIVITY_CAPABILITY]);
					toolActivity.ws.send(JSON.stringify({ type: "event_replay", id: "tool-activity-replay", fromSeq: 0 }));
					toolActivity.ws.send(
						JSON.stringify({
							type: "query_request",
							id: "tool-activity-query",
							query: "session.status",
							input: {},
						}),
					);
					await waitFor(
						() =>
							toolActivity.frames.some(
								frame => frame.type === "event_replay_result" && frame.id === "tool-activity-replay",
							) &&
							toolActivity.frames.some(
								frame => frame.type === "query_response" && frame.id === "tool-activity-query",
							),
						4_000,
						"ordinary tool-activity SDK responses",
					);
					const toolActivityReplay = toolActivity.frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "tool-activity-replay",
					) as { ok?: boolean; events?: unknown[] } | undefined;
					expect(toolActivityReplay?.ok).toBe(true);
					expect((toolActivityReplay?.events ?? []).length).toBeGreaterThan(0);
					const toolActivityQuery = toolActivity.frames.find(
						frame => frame.type === "query_response" && frame.id === "tool-activity-query",
					) as { error?: { code?: string } } | undefined;
					expect(toolActivityQuery?.error?.code).not.toBe("operation_prohibited");

					// An observer-only SDK client (no turn stream) is not a legacy
					// notification adapter: its replay and requests stay intact.
					const observerOnly = await connect([SESSION_HOST_OBSERVER_CAPABILITY]);
					observerOnly.ws.send(JSON.stringify({ type: "event_replay", id: "observer-only-replay", fromSeq: 0 }));
					observerOnly.ws.send(
						JSON.stringify({
							type: "query_request",
							id: "observer-only-query",
							query: "session.status",
							input: {},
						}),
					);
					await waitFor(
						() =>
							observerOnly.frames.some(
								frame => frame.type === "event_replay_result" && frame.id === "observer-only-replay",
							) &&
							observerOnly.frames.some(
								frame => frame.type === "query_response" && frame.id === "observer-only-query",
							),
						4_000,
						"observer-only SDK responses",
					);
					const observerOnlyReplay = observerOnly.frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "observer-only-replay",
					) as { ok?: boolean; events?: unknown[] } | undefined;
					expect(observerOnlyReplay?.ok).toBe(true);
					expect((observerOnlyReplay?.events ?? []).length).toBeGreaterThan(0);
					const observerOnlyQuery = observerOnly.frames.find(
						frame => frame.type === "query_response" && frame.id === "observer-only-query",
					) as { error?: { code?: string } } | undefined;
					expect(observerOnlyQuery?.error?.code).not.toBe("operation_prohibited");

					// The internal parent-side subsession router shares observer +
					// turn_stream but is not a legacy notification adapter: its child
					// control and query RPCs must pass admission under opt-out.
					const subsessionRouter = await connect([
						SESSION_HOST_OBSERVER_CAPABILITY,
						TURN_STREAM_CAPABILITY,
						SUBSESSION_ROUTER_CAPABILITY,
					]);
					subsessionRouter.ws.send(JSON.stringify({ type: "event_replay", id: "subsession-replay", fromSeq: 0 }));
					subsessionRouter.ws.send(
						JSON.stringify({
							type: "control_request",
							id: "subsession-control",
							operation: "turn.prompt",
							input: { text: "parent authorized child prompt" },
						}),
					);
					subsessionRouter.ws.send(
						JSON.stringify({
							type: "query_request",
							id: "subsession-query",
							query: "session.status",
							input: {},
						}),
					);
					await waitFor(
						() =>
							subsessionRouter.frames.some(
								frame => frame.type === "event_replay_result" && frame.id === "subsession-replay",
							) &&
							subsessionRouter.frames.some(
								frame => frame.type === "control_response" && frame.id === "subsession-control",
							) &&
							subsessionRouter.frames.some(
								frame => frame.type === "query_response" && frame.id === "subsession-query",
							),
						4_000,
						"subsession router responses",
					);
					const subsessionReplay = subsessionRouter.frames.find(
						frame => frame.type === "event_replay_result" && frame.id === "subsession-replay",
					) as { ok?: boolean; events?: unknown[] } | undefined;
					expect(subsessionReplay?.ok).toBe(true);
					const subsessionControl = subsessionRouter.frames.find(
						frame => frame.type === "control_response" && frame.id === "subsession-control",
					) as { error?: { code?: string } } | undefined;
					const subsessionQuery = subsessionRouter.frames.find(
						frame => frame.type === "query_response" && frame.id === "subsession-query",
					) as { error?: { code?: string } } | undefined;
					expect(subsessionControl?.error?.code).not.toBe("operation_prohibited");
					expect(subsessionQuery?.error?.code).not.toBe("operation_prohibited");
				} finally {
					for (const ws of openSockets.splice(0)) ws.close();
					await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
					await cleanupFixtureRoot(cleanup).catch(() => undefined);
				}
			},
		);
	}, 30_000);
});
