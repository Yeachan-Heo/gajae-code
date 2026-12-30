import { describe, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import { Settings } from "../src/config/settings";
import { allocateSessionEventGeneration } from "../src/sdk/broker/session-index";
import { tokenFingerprint } from "../src/sdk/bus/config";
import { daemonPaths } from "../src/sdk/bus/daemon-paths";
import { exactUnlinkNotificationFile, readNotificationEndpointFile } from "../src/sdk/bus/notification-service";
import type { NotificationOperatorRuntime } from "../src/sdk/bus/operator-runtime";
import { pendingTopicFilePath, TELEGRAM_ADOPTION_INTENT_VERSION } from "../src/sdk/bus/telegram-adoption-intent";
import {
	type AttachmentSession,
	acquireDaemonOwnership,
	type BotApi,
	DAEMON_GENERATION,
	DAEMON_VERSION,
	type DaemonState,
	ensureTelegramDaemonRunningDetailed,
	hasSafeDaemonStateShape,
	readDaemonState,
	readOwnerFreshnessSnapshot,
	reclaimDeadDaemonOwner,
	renewDaemonHeartbeat,
	renewOwnerHeartbeatSidecar,
	retireProvisionalDaemonOwnership,
	SERVING_EPOCH,
	spawnTelegramDaemonOwner,
	type TelegramDaemonFs,
	TelegramNotificationDaemon,
	TelegramUpdatePoller,
	waitForTelegramDaemonReady,
} from "../src/sdk/bus/telegram-daemon";
import { createDaemonControlHooks } from "../src/sdk/bus/telegram-daemon-cli";
import { TelegramDaemonController } from "../src/sdk/bus/telegram-daemon-control";
import { SessionSdkHost } from "../src/sdk/host";
import { RESPONSE_CEILING_BYTES } from "../src/sdk/host/query/handlers";
import type { NotificationSubscription } from "../src/sdk/router";

function notificationSubscription(
	sessionId: string,
	generation = 1,
	subscriptionId = `test:${sessionId}:${generation}`,
): NotificationSubscription {
	let active = true;
	const cursor = { generation, seq: 0 };
	return {
		sessionId,
		subscriptionId,
		cursor,
		isActive: () => active,
		send: () => undefined,
		advanceCursor: (nextGeneration, seq) => {
			cursor.generation = nextGeneration;
			cursor.seq = seq;
		},
		cancel: () => {
			active = false;
		},
	};
}

import type { AgentDirSessionLifecycleService } from "../src/sdk/lifecycle/client";

const BOT_TOKEN = "1234567890:ABCDEFghijkLmnOpQrsTuvWxYz012345678";
const CLEANUP_RECEIPT_LIMIT = 4_096;

function completedCleanupReceipts(count: number): Record<string, { sessionId: string; state: string }> {
	return Object.fromEntries(
		Array.from({ length: count }, (_, index) => [
			`seed:${index}`,
			{ sessionId: `session-${index}`, state: "completed" },
		]),
	);
}

function tempAgentDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "gjc-telegram-supervisor-test-"));
}

function settings(agentDir: string): Settings {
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
function topicAdmissionBot(): {
	bot: BotApi;
	calls: Array<{ method: string; body: unknown }>;
	updates: Array<Record<string, unknown>>;
} {
	const calls: Array<{ method: string; body: unknown }> = [];
	const updates: Array<Record<string, unknown>> = [];
	const bot: BotApi = {
		call: async (method, body) => {
			calls.push({ method, body });
			if (method === "getUpdates") return { ok: true, result: updates };
			if (method === "getChat")
				return { ok: true, result: { id: (body as { chat_id?: unknown }).chat_id, type: "private" } };
			if (method === "createForumTopic") return { ok: true, result: { message_thread_id: 555 } };
			if (method === "sendMessage") return { ok: true, result: { message_id: calls.length } };
			return { ok: true, result: true };
		},
	};
	return { bot, calls, updates };
}

function lifecycleSpy() {
	const calls: string[] = [];
	const service = {
		createExternal: async () => {
			calls.push("create");
			throw new Error("unexpected lifecycle create");
		},
		close: async () => {
			calls.push("close");
			throw new Error("unexpected lifecycle close");
		},
		resumeExternal: async () => {
			calls.push("resume");
			throw new Error("unexpected lifecycle resume");
		},
		listRecent: async () => ({ kind: "complete", entries: [], warnings: [] }),
	} as unknown as AgentDirSessionLifecycleService;
	return { calls, service };
}

async function writeDaemonOwner(agentDir: string, state: DaemonState): Promise<void> {
	const paths = daemonPaths(agentDir);
	await fs.promises.mkdir(paths.dir, { recursive: true });
	await Bun.write(paths.state, `${JSON.stringify(state)}\n`);
	await Bun.write(
		paths.lock,
		`${JSON.stringify({
			pid: state.pid,
			incarnation: state.incarnation,
			ownerId: state.ownerId,
			acquisitionId: state.acquisitionId,
			startedAt: state.startedAt,
		})}\n`,
	);
}

describe("Telegram provider supervisor ownership", () => {
	test("provider owner state contains transport authority but no session roots or credentials", () => {
		const state = {
			pid: 42,
			incarnation: "linux:100",
			ownerId: "owner",
			acquisitionId: "acquisition",
			ownershipPhase: "ready",
			tokenFingerprint: "account-fingerprint",
			chatId: "42",
			startedAt: 1,
			heartbeatAt: 2,
			version: 1,
			generation: DAEMON_GENERATION,
		};
		expect(hasSafeDaemonStateShape(state)).toBe(true);
		expect(state).not.toHaveProperty("roots");
		expect(JSON.stringify(state)).not.toContain(BOT_TOKEN);
	});

	test("constructing or restarting provider transport cannot mutate session lifecycle without an intent", () => {
		const agentDir = tempAgentDir();
		const lifecycle = lifecycleSpy();
		try {
			new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				createLifecycleService: () => lifecycle.service,
			});
			expect(lifecycle.calls).toEqual([]);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("durably suppresses ambiguous publication claims after provider restart", async () => {
		const agentDir = tempAgentDir();
		const makeHarness = () =>
			new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
			}).publicationReceiptHarnessForTest();
		try {
			const first = makeHarness();
			await first.claimPublication("session:60:1");
			expect(first.publicationShouldSuppress("session:60:1")).toBe(false);

			const restartedWithClaim = makeHarness();
			await restartedWithClaim.loadPresentationState();
			expect(restartedWithClaim.publicationShouldSuppress("session:60:1")).toBe(false);

			let attemptedSettlementResolved = false;
			const attemptedSettlement = first.publicationSettlement("session:60:1").promise.then(() => {
				attemptedSettlementResolved = true;
			});
			await first.markPublicationAttempted("session:60:1");
			await Bun.sleep(0);
			expect(attemptedSettlementResolved).toBe(false);
			first.settlePublication("session:60:1");
			await attemptedSettlement;
			const restartedAmbiguous = makeHarness();
			await restartedAmbiguous.loadPresentationState();
			expect(restartedAmbiguous.publicationShouldSuppress("session:60:1")).toBe(true);

			await first.markPublicationDelivered("session:60:1");
			const restartedDelivered = makeHarness();
			await restartedDelivered.loadPresentationState();
			expect(restartedDelivered.publicationShouldSuppress("session:60:1")).toBe(true);

			await first.claimPublication("session:60:2");
			await first.markPublicationRejected("session:60:2");
			const restartedRejected = makeHarness();
			await restartedRejected.loadPresentationState();
			expect(restartedRejected.publicationShouldSuppress("session:60:2")).toBe(true);

			fs.writeFileSync(
				path.join(daemonPaths(agentDir).dir, "telegram-presentation-state.json"),
				`${JSON.stringify({ version: 1, delivered: { "legacy:60:1": Date.now() } })}\n`,
			);
			const restartedLegacy = makeHarness();
			await restartedLegacy.loadPresentationState();
			expect(restartedLegacy.publicationShouldSuppress("legacy:60:1")).toBe(false);

			fs.writeFileSync(
				path.join(daemonPaths(agentDir).dir, "telegram-presentation-state.json"),
				`${JSON.stringify({ version: 3, delivered: { "legacy-v3:delivered": Date.now() }, claimed: {}, ambiguous: { "legacy-v3:ambiguous": Date.now() } })}\n`,
			);
			const restartedV3 = makeHarness();
			await restartedV3.loadPresentationState();
			expect(restartedV3.publicationShouldSuppress("legacy-v3:delivered")).toBe(true);
			expect(restartedV3.publicationShouldSuppress("legacy-v3:ambiguous")).toBe(true);

			const oversizedClaims = Object.fromEntries(
				Array.from({ length: 4_097 }, (_, index) => [`oversized:67:${index}`, Date.now() + index]),
			);
			fs.writeFileSync(
				path.join(daemonPaths(agentDir).dir, "telegram-presentation-state.json"),
				`${JSON.stringify({ version: 4, delivered: {}, claimed: oversizedClaims, ambiguous: {}, rejected: {} })}\n`,
			);
			const restartedOversized = makeHarness();
			await restartedOversized.loadPresentationState();
			expect(restartedOversized.publicationShouldSuppress("oversized:67:0")).toBe(false);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("replays an explicitly rejected publication after rejection persistence failure", async () => {
		const agentDir = tempAgentDir();
		let persistenceFailures = 0;
		const durableFs = {
			...fs.promises,
			writeFile: async (file: string, data: string, options?: fs.WriteFileOptions): Promise<void> => {
				if (persistenceFailures > 0 && file.includes("telegram-presentation-state.json.")) {
					persistenceFailures -= 1;
					throw new Error("injected presentation persistence failure");
				}
				await fs.promises.writeFile(file, data, options);
			},
		} as unknown as TelegramDaemonFs;
		type PublicationReceiptHarness = {
			claimPublication(publicationId: string): Promise<void>;
			markPublicationAttempted(publicationId: string): Promise<void>;
			markPublicationRejected(publicationId: string, definitiveProviderRejection?: boolean): Promise<void>;
			loadPresentationState(): Promise<void>;
			publicationShouldSuppress(publicationId: string): boolean;
		};
		const makeHarness = (): PublicationReceiptHarness =>
			new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				fs: durableFs,
			}).publicationReceiptHarnessForTest();
		const publicationId = "session:61:1";
		let providerAttempts = 0;
		const attempt = async (daemon: PublicationReceiptHarness): Promise<void> => {
			providerAttempts += 1;
			await daemon.markPublicationAttempted(publicationId);
		};
		try {
			const first = makeHarness();
			await first.claimPublication(publicationId);
			await attempt(first);
			persistenceFailures = 1;
			await expect(first.markPublicationRejected(publicationId, true)).rejects.toThrow(
				"injected presentation persistence failure",
			);

			const persisted = JSON.parse(
				fs.readFileSync(path.join(daemonPaths(agentDir).dir, "telegram-presentation-state.json"), "utf8"),
			) as {
				claimed?: Record<string, number>;
				ambiguous?: Record<string, number>;
				rejected?: Record<string, number>;
			};
			expect(persisted.claimed?.[publicationId]).toBeDefined();
			expect(persisted.ambiguous?.[publicationId]).toBeUndefined();
			expect(persisted.rejected?.[publicationId]).toBeUndefined();
			expect(providerAttempts).toBe(1);

			const restarted = makeHarness();
			await restarted.loadPresentationState();
			expect(restarted.publicationShouldSuppress(publicationId)).toBe(false);
			await restarted.claimPublication(publicationId);
			expect(providerAttempts).toBe(1);
			await attempt(restarted);
			expect(providerAttempts).toBe(2);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});
	test("local publication-attempt persistence does not run inside the paused provider-wait scope", async () => {
		const agentDir = tempAgentDir();
		const events: Array<{ kind: string; pauseDepth: number }> = [];
		let pauseDepth = 0;
		const control = {
			pauseTimeout: () => {
				pauseDepth += 1;
				let active = true;
				return () => {
					if (!active) return;
					active = false;
					pauseDepth -= 1;
				};
			},
		};
		const fsImpl = {
			...fs.promises,
			writeFile: async (file: string, data: string, options?: fs.WriteFileOptions): Promise<void> => {
				if (file.includes("telegram-presentation-state.json.")) events.push({ kind: "persist", pauseDepth });
				await fs.promises.writeFile(file, data, options);
			},
		} as unknown as TelegramDaemonFs;
		const botApi: BotApi = {
			call: async () => {
				events.push({ kind: "botApi", pauseDepth });
				return { ok: true, result: { message_id: 1 } };
			},
		};
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				fs: fsImpl,
				botApi,
			});
			const receipts = daemon.publicationReceiptHarnessForTest();
			const frames = daemon.notificationFrameHarnessForTest();
			await receipts.claimPublication("frame:pause:1");
			events.length = 0;
			const result = await frames.runWithControl(control, () =>
				frames.callPublicationBotApiClassified("frame:pause:1", "sendMessage", { chat_id: "42", text: "x" }),
			);
			expect(result.outcome.kind).toBe("accepted");
			expect(events.filter(event => event.kind === "persist").length).toBeGreaterThan(0);
			expect(events.filter(event => event.kind === "persist").every(event => event.pauseDepth === 0)).toBe(true);
			expect(events.filter(event => event.kind === "botApi")).toEqual([{ kind: "botApi", pauseDepth: 1 }]);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("notification-to-flush path keeps local receipt persistence inside the active timeout", async () => {
		const agentDir = tempAgentDir();
		const events: Array<{ kind: string; method?: string; pauseDepth: number }> = [];
		let pauseDepth = 0;
		const control = {
			pauseTimeout: () => {
				pauseDepth += 1;
				let active = true;
				return () => {
					if (!active) return;
					active = false;
					pauseDepth -= 1;
				};
			},
		};
		const fsImpl = {
			...fs.promises,
			writeFile: async (file: string, data: string, options?: fs.WriteFileOptions): Promise<void> => {
				if (file.includes("telegram-presentation-state.json.")) events.push({ kind: "persist", pauseDepth });
				await fs.promises.writeFile(file, data, options);
			},
		} as unknown as TelegramDaemonFs;
		const botApi: BotApi = {
			call: async method => {
				events.push({ kind: "botApi", method, pauseDepth });
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				return { ok: true, result: { message_id: 1 } };
			},
		};
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				fs: fsImpl,
				botApi,
			});
			const subscription = notificationSubscription("flush-pause-session");
			daemon.attachmentRoutingHarnessForTest().attach(subscription);
			const session = daemon.sessions.get(subscription.sessionId);
			if (!session) throw new Error("Expected routed attachment session.");
			session.replayPending = false;
			events.length = 0;
			await daemon.notificationFrameHarnessForTest().deliverFrame(
				subscription,
				{
					body: { type: "turn_stream", sessionId: subscription.sessionId, text: "hello", phase: "finalized" },
					name: "turn_stream",
					sessionId: subscription.sessionId,
					generation: 1,
					publicationId: "frame:pause:flush:1",
					seq: 1,
				},
				control,
			);
			const persists = events.filter(event => event.kind === "persist");
			expect(persists.length).toBeGreaterThan(0);
			expect(persists.every(event => event.pauseDepth === 0)).toBe(true);
			expect(
				events.some(event => event.kind === "botApi" && event.method === "sendMessage" && event.pauseDepth === 1),
			).toBe(true);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("notification-frame topic creation and identity rename pause provider waits but not local persistence", async () => {
		const agentDir = tempAgentDir();
		const events: Array<{ kind: string; method?: string; pauseDepth: number }> = [];
		let pauseDepth = 0;
		const control = {
			pauseTimeout: () => {
				pauseDepth += 1;
				let active = true;
				return () => {
					if (!active) return;
					active = false;
					pauseDepth -= 1;
				};
			},
		};
		const fsImpl = {
			...fs.promises,
			fsyncFile: async (file: string): Promise<void> => {
				const handle = await fs.promises.open(file, "r+");
				try {
					await handle.sync();
				} finally {
					await handle.close();
				}
			},
			fsyncDirectory: async (directory: string): Promise<void> => {
				const handle = await fs.promises.open(directory, "r");
				try {
					await handle.sync();
				} finally {
					await handle.close();
				}
			},
			writeFile: async (file: string, data: string, options?: fs.WriteFileOptions): Promise<void> => {
				if (file.includes("telegram-topics.json.") || file.includes("telegram-presentation-state.json."))
					events.push({ kind: "persist", pauseDepth });
				await fs.promises.writeFile(file, data, options);
			},
		} as unknown as TelegramDaemonFs;
		const botApi: BotApi = {
			call: async method => {
				events.push({ kind: "botApi", method, pauseDepth });
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				if (method === "createForumTopic") return { ok: true, result: { message_thread_id: 555 } };
				if (method === "sendMessage") return { ok: true, result: { message_id: 1 } };
				return { ok: true, result: true };
			},
		};
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				fs: fsImpl,
				botApi,
			});
			await daemon.loadTopics();
			const subscription = notificationSubscription("topic-pause-session");
			daemon.attachmentRoutingHarnessForTest().attach(subscription);
			const session = daemon.sessions.get(subscription.sessionId);
			if (!session) throw new Error("Expected routed attachment session.");
			session.replayPending = false;
			const frames = daemon.notificationFrameHarnessForTest();
			events.length = 0;
			await frames.runWithControl(control, () =>
				daemon.handleSessionMessage(session, {
					type: "identity_header",
					sessionId: subscription.sessionId,
					title: "Initial topic",
					telegramTopicsEnabled: true,
				}),
			);
			await frames.runWithControl(control, () =>
				daemon.handleSessionMessage(session, {
					type: "identity_header",
					sessionId: subscription.sessionId,
					title: "Renamed topic",
					telegramTopicsEnabled: true,
				}),
			);
			const methodDepths = (method: string): number[] =>
				events.filter(event => event.kind === "botApi" && event.method === method).map(event => event.pauseDepth);
			expect(methodDepths("createForumTopic")).toEqual([1]);
			expect(methodDepths("editForumTopic")).toEqual([1]);
			expect(events.filter(event => event.kind === "persist").length).toBeGreaterThan(0);
			expect(events.filter(event => event.kind === "persist").every(event => event.pauseDepth === 0)).toBe(true);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("callers awaiting a shared topic creation pause while the provider call is held", async () => {
		const agentDir = tempAgentDir();
		const createStarted = Promise.withResolvers<void>();
		const releaseCreate = Promise.withResolvers<void>();
		let createCalls = 0;
		const makeControl = () => {
			let depth = 0;
			return {
				get depth() {
					return depth;
				},
				control: {
					pauseTimeout: () => {
						depth += 1;
						let active = true;
						return () => {
							if (!active) return;
							active = false;
							depth -= 1;
						};
					},
				},
			};
		};
		const fsImpl = {
			...fs.promises,
			fsyncFile: async (file: string): Promise<void> => {
				const handle = await fs.promises.open(file, "r+");
				try {
					await handle.sync();
				} finally {
					await handle.close();
				}
			},
			fsyncDirectory: async (directory: string): Promise<void> => {
				const handle = await fs.promises.open(directory, "r");
				try {
					await handle.sync();
				} finally {
					await handle.close();
				}
			},
		} as unknown as TelegramDaemonFs;
		const botApi: BotApi = {
			call: async method => {
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				if (method === "createForumTopic") {
					createCalls += 1;
					createStarted.resolve();
					await releaseCreate.promise;
					return { ok: true, result: { message_thread_id: 555 } };
				}
				if (method === "sendMessage") return { ok: true, result: { message_id: 1 } };
				return { ok: true, result: true };
			},
		};
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				fs: fsImpl,
				botApi,
			});
			await daemon.loadTopics();
			const subscription = notificationSubscription("shared-topic-pause-session");
			daemon.attachmentRoutingHarnessForTest().attach(subscription);
			const session = daemon.sessions.get(subscription.sessionId);
			if (!session) throw new Error("Expected routed attachment session.");
			session.replayPending = false;
			const frames = daemon.notificationFrameHarnessForTest();
			const firstControl = makeControl();
			const secondControl = makeControl();
			const first = frames.runWithControl(firstControl.control, () =>
				daemon.handleSessionMessage(session, {
					type: "identity_header",
					sessionId: subscription.sessionId,
					title: "Shared topic",
					telegramTopicsEnabled: true,
				}),
			);
			await createStarted.promise;
			const second = frames.runWithControl(secondControl.control, () =>
				daemon.handleSessionMessage(session, {
					type: "identity_header",
					sessionId: subscription.sessionId,
					title: "Shared topic",
					telegramTopicsEnabled: true,
				}),
			);
			const deadline = Date.now() + 1_000;
			while (secondControl.depth !== 1) {
				if (Date.now() > deadline) throw new Error("Shared topic waiter did not pause during provider creation.");
				await Bun.sleep(5);
			}
			expect(firstControl.depth).toBe(1);
			expect(secondControl.depth).toBe(1);
			releaseCreate.resolve();
			await Promise.all([first, second]);
			expect(createCalls).toBe(1);
			expect(firstControl.depth).toBe(0);
			expect(secondControl.depth).toBe(0);
		} finally {
			releaseCreate.resolve();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("frames queued behind an active provider-paid flush pause their timeout until their own work starts", async () => {
		const agentDir = tempAgentDir();
		const held = Promise.withResolvers<void>();
		const heldStarted = Promise.withResolvers<void>();
		let holdFirstTurn = true;
		const botApi: BotApi = {
			call: async (method, body) => {
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				if (method === "sendMessage") {
					const text = String((body as { text?: unknown }).text ?? "");
					if (holdFirstTurn && text.startsWith("queued-")) {
						holdFirstTurn = false;
						heldStarted.resolve();
						await held.promise;
					}
					return { ok: true, result: { message_id: 1 } };
				}
				return { ok: true, result: true };
			},
		};
		const makeControl = () => {
			let depth = 0;
			return {
				get depth() {
					return depth;
				},
				control: {
					pauseTimeout: () => {
						depth += 1;
						let active = true;
						return () => {
							if (!active) return;
							active = false;
							depth -= 1;
						};
					},
				},
			};
		};
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				botApi,
			});
			const frames = daemon.notificationFrameHarnessForTest();
			const subscriptions: NotificationSubscription[] = [];
			for (let index = 0; index < 6; index++) {
				const subscription = notificationSubscription(`flush-contention-${index}`);
				subscriptions.push(subscription);
				daemon.attachmentRoutingHarnessForTest().attach(subscription);
				const session = daemon.sessions.get(subscription.sessionId);
				if (!session) throw new Error("Expected routed attachment session.");
				session.replayPending = false;
			}
			const makeFrame = (index: number) => ({
				body: {
					type: "turn_stream",
					sessionId: subscriptions[index]!.sessionId,
					text: `queued-${index}`,
					phase: "finalized",
				},
				name: "turn_stream",
				sessionId: subscriptions[index]!.sessionId,
				generation: 1,
				publicationId: `frame:contention:${index}`,
				seq: 1,
			});
			const firstControl = makeControl();
			const firstDelivery = frames.deliverFrame(subscriptions[0]!, makeFrame(0), firstControl.control);
			await heldStarted.promise;
			const queuedControls = Array.from({ length: 5 }, () => makeControl());
			const queuedDeliveries = queuedControls.map(({ control }, index) =>
				frames.deliverFrame(subscriptions[index + 1]!, makeFrame(index + 1), control),
			);
			const deadline = Date.now() + 1_000;
			while (!queuedControls.every(({ depth }) => depth === 1)) {
				if (Date.now() > deadline) throw new Error("Queued frame callbacks did not pause behind the active flush.");
				await Bun.sleep(5);
			}
			held.resolve();
			await Promise.all([firstDelivery, ...queuedDeliveries]);
			expect(firstControl.depth).toBe(0);
			expect(queuedControls.every(({ depth }) => depth === 0)).toBe(true);
		} finally {
			held.resolve();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("deferred continuation delivery resumes the timeout before durable receipt persistence", async () => {
		const agentDir = tempAgentDir();
		const publicationId = "frame:deferred:1";
		const events: Array<{ kind: string; method?: string; pauseDepth: number }> = [];
		const deliveredPersistStarted = Promise.withResolvers<void>();
		const releaseDeliveredPersist = Promise.withResolvers<void>();
		const secondProviderHeld = Promise.withResolvers<void>();
		const secondProviderStarted = Promise.withResolvers<void>();
		let sendCount = 0;
		let pauseDepth = 0;
		const control = {
			pauseTimeout: () => {
				pauseDepth += 1;
				let active = true;
				return () => {
					if (!active) return;
					active = false;
					pauseDepth -= 1;
				};
			},
		};
		const fsImpl = {
			...fs.promises,
			writeFile: async (file: string, data: string, options?: fs.WriteFileOptions): Promise<void> => {
				if (file.includes("telegram-presentation-state.json.")) {
					let delivered = false;
					try {
						const parsed = JSON.parse(String(data)) as { delivered?: Record<string, unknown> };
						delivered = parsed.delivered?.[publicationId] !== undefined;
					} catch {
						delivered = false;
					}
					if (delivered) {
						events.push({ kind: "delivered-persist", pauseDepth });
						deliveredPersistStarted.resolve();
						await releaseDeliveredPersist.promise;
					}
				}
				await fs.promises.writeFile(file, data, options);
			},
		} as unknown as TelegramDaemonFs;
		const botApi: BotApi = {
			call: async method => {
				events.push({ kind: "botApi", method, pauseDepth });
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				if (method === "sendMessage") {
					sendCount += 1;
					if (sendCount === 2) {
						secondProviderStarted.resolve();
						await secondProviderHeld.promise;
					}
					return { ok: true, result: { message_id: sendCount } };
				}
				return { ok: true, result: true };
			},
		};
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				fs: fsImpl,
				botApi,
			});
			const frames = daemon.notificationFrameHarnessForTest();
			const subscription = notificationSubscription("deferred-continuation-session");
			daemon.attachmentRoutingHarnessForTest().attach(subscription);
			const session = daemon.sessions.get(subscription.sessionId);
			if (!session) throw new Error("Expected routed attachment session.");
			session.replayPending = false;
			const delivery = frames.deliverFrame(
				subscription,
				{
					body: {
						type: "turn_stream",
						sessionId: subscription.sessionId,
						text: "chunked-text-".repeat(600),
						phase: "finalized",
					},
					name: "turn_stream",
					sessionId: subscription.sessionId,
					generation: 1,
					publicationId,
					seq: 1,
				},
				control,
			);
			const firstSendDeadline = Date.now() + 1_000;
			while (sendCount < 1) {
				if (Date.now() > firstSendDeadline) throw new Error("Initial publication chunk was not dispatched.");
				await Bun.sleep(5);
			}
			await Bun.sleep(20);
			const continuationFlush = frames.flushPool();
			await secondProviderStarted.promise;
			expect(events.filter(event => event.kind === "botApi" && event.method === "sendMessage")[1]?.pauseDepth).toBe(
				1,
			);
			secondProviderHeld.resolve();
			await deliveredPersistStarted.promise;
			expect(events.filter(event => event.kind === "delivered-persist").map(event => event.pauseDepth)).toEqual([0]);
			releaseDeliveredPersist.resolve();
			await Promise.all([delivery, continuationFlush]);
		} finally {
			secondProviderHeld.resolve();
			releaseDeliveredPersist.resolve();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("drops logical-session ownership when a router replacement retires its predecessor", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
			});
			const routing = daemon.attachmentRoutingHarnessForTest();
			const attachment = notificationSubscription("session");
			routing.attach(attachment);
			const session = daemon.sessions.get(attachment.sessionId);
			if (!session) throw new Error("Expected a routed Telegram attachment session.");
			await daemon.handleSessionMessage(session, {
				type: "event_replay_result",
				id: session.replayId,
				ok: true,
				generation: 1,
				lastSeq: 0,
				events: [],
			});
			expect(routing.ownsLogicalSession(attachment.sessionId)).toBe(true);

			await routing.remove(attachment, "replaced");

			expect(routing.ownsLogicalSession(attachment.sessionId)).toBe(false);
			expect(daemon.sessions.has(attachment.sessionId)).toBe(false);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});
	test("persists provider-local cleanup receipts without exposing SDK retirement authority", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
			});
			const routing = daemon.attachmentRoutingHarnessForTest();
			const subscription = notificationSubscription("cleanup-session");
			routing.attach(subscription);
			await routing.remove(subscription, "removed");
			await daemon.publicationReceiptHarnessForTest().drainPersistence();
			expect(routing.cleanupReceipts()).toEqual([
				expect.objectContaining({
					sessionId: "cleanup-session",
					subscriptionId: subscription.subscriptionId,
					state: "completed",
				}),
			]);

			const restarted = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner-restarted",
				botToken: BOT_TOKEN,
				chatId: "42",
			});
			await restarted.publicationReceiptHarnessForTest().loadPresentationState();
			expect(restarted.attachmentRoutingHarnessForTest().cleanupReceipts()).toEqual(routing.cleanupReceipts());
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});
	test("bounds completed cleanup receipts during session churn without evicting outstanding work", async () => {
		const agentDir = tempAgentDir();
		try {
			const statePath = path.join(daemonPaths(agentDir).dir, "telegram-presentation-state.json");
			await Bun.write(
				statePath,
				JSON.stringify({
					version: 4,
					delivered: {},
					cleanupReceipts: {
						...completedCleanupReceipts(CLEANUP_RECEIPT_LIMIT - 2),
						failed: { sessionId: "failed", state: "failed" },
						pending: { sessionId: "pending", state: "pending" },
					},
				}),
			);
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "churn",
				botToken: BOT_TOKEN,
				chatId: "42",
			});
			const receipts = daemon.publicationReceiptHarnessForTest();
			const routing = daemon.attachmentRoutingHarnessForTest();
			await receipts.loadPresentationState();
			for (let index = 0; index < 5; index++) {
				const subscription = notificationSubscription(`churn-${index}`);
				routing.attach(subscription);
				await routing.remove(subscription, index === 0 ? "removed" : "replaced");
				await receipts.drainPersistence();
			}
			const live = routing.cleanupReceipts();
			expect(live.filter(receipt => receipt.state === "completed")).toHaveLength(CLEANUP_RECEIPT_LIMIT);
			const ids = new Set(live.map(receipt => receipt.subscriptionId));
			for (const id of ["seed:0", "seed:1", "seed:2"]) expect(ids.has(id)).toBe(false);
			for (const id of ["seed:3", "failed", "pending", "test:churn-0:1", "test:churn-4:1"])
				expect(ids.has(id)).toBe(true);
			const persisted = await Bun.file(statePath).json();
			expect(Object.keys(persisted.cleanupReceipts)).toEqual(live.map(receipt => receipt.subscriptionId));
			expect(persisted.cleanupReceipts.failed.state).toBe("failed");
			expect(persisted.cleanupReceipts.pending.state).toBe("pending");
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});
	test("prunes oversized cleanup receipts on load and preserves publication suppression", async () => {
		const agentDir = tempAgentDir();
		try {
			const statePath = path.join(daemonPaths(agentDir).dir, "telegram-presentation-state.json");
			await Bun.write(
				statePath,
				JSON.stringify({
					version: 4,
					delivered: { delivered: 1 },
					rejected: { rejected: 2 },
					cleanupReceipts: {
						...completedCleanupReceipts(CLEANUP_RECEIPT_LIMIT + 3),
						failed: { sessionId: "failed", state: "failed" },
					},
				}),
			);
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "load",
				botToken: BOT_TOKEN,
				chatId: "42",
			});
			const receipts = daemon.publicationReceiptHarnessForTest();
			await receipts.loadPresentationState();
			const live = daemon.attachmentRoutingHarnessForTest().cleanupReceipts();
			expect(live.filter(receipt => receipt.state === "completed")).toHaveLength(CLEANUP_RECEIPT_LIMIT);
			expect(live.find(receipt => receipt.subscriptionId === "failed")?.state).toBe("failed");
			expect(live.some(receipt => receipt.subscriptionId === "seed:2")).toBe(false);
			expect(live.some(receipt => receipt.subscriptionId === "seed:3")).toBe(true);
			const persisted = await Bun.file(statePath).json();
			expect(Object.keys(persisted.cleanupReceipts)).toEqual(live.map(receipt => receipt.subscriptionId));
			expect(receipts.publicationShouldSuppress("delivered")).toBe(true);
			expect(receipts.publicationShouldSuppress("rejected")).toBe(true);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});
	test("loading cleanup receipts within the bound does not rewrite the state file", async () => {
		const agentDir = tempAgentDir();
		try {
			const statePath = path.join(daemonPaths(agentDir).dir, "telegram-presentation-state.json");
			await Bun.write(
				statePath,
				JSON.stringify({
					version: 4,
					delivered: {},
					cleanupReceipts: completedCleanupReceipts(CLEANUP_RECEIPT_LIMIT),
				}),
			);
			const before = fs.statSync(statePath);
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "unchanged",
				botToken: BOT_TOKEN,
				chatId: "42",
			});
			await daemon.publicationReceiptHarnessForTest().loadPresentationState();
			const after = fs.statSync(statePath);
			expect(after.ino).toBe(before.ino);
			expect(after.mtimeMs).toBe(before.mtimeMs);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});
	test("threaded mode admits an ordinary endpoint and keeps its topic", async () => {
		const agentDir = tempAgentDir();
		const now = 1_000;
		const calls: string[] = [];
		const botApi: BotApi = {
			call: async method => {
				calls.push(method);
				if (method === "closeForumTopic" || method === "deleteForumTopic") return { ok: true, result: true };
				return { ok: true, result: { id: 42, type: "private", message_thread_id: 100 } };
			},
		};
		const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi,
			now: () => now,
			installationHostId: "provider-owner",
			requireTelegramTopicEligibility: true,
			setTimeoutImpl: () => setTimeout(() => {}, 0),
		});
		try {
			fs.mkdirSync(path.dirname(statePath), { recursive: true });
			fs.writeFileSync(
				statePath,
				`${JSON.stringify({
					version: 2,
					installationHostId: "provider-owner",
					topics: {
						ordinary: {
							topicId: "100",
							topicOrigin: "daemon_created",
							sessionUuid: "ordinary-topic",
							identitySent: true,
							createdAt: now,
							authorityState: "active",
							chatId: "42",
							endpointKey: "ordinary-endpoint",
							endpointDigest: "ordinary-digest",
							endpointGeneration: 1,
							endpointIncarnation: 0,
							leaseOwner: "provider-owner",
							leaseHeartbeatAt: now,
							leaseExpiresAt: now + 60_000,
						},
					},
				})}\n`,
			);
			await daemon.loadTopics();
			const routing = daemon.attachmentRoutingHarnessForTest();
			const attachment = notificationSubscription("ordinary");
			routing.attach(attachment);
			const session = daemon.sessions.get(attachment.sessionId);
			if (!session) throw new Error("Expected a routed Telegram attachment session.");
			await daemon.handleSessionMessage(session, {
				type: "event_replay_result",
				id: session.replayId,
				ok: true,
				generation: 1,
				lastSeq: 0,
				events: [{ payload: { type: "identity_header", sessionId: "ordinary", telegramTopicsEnabled: false } }],
			});
			// Threaded mode always uses threads. A session that declares itself
			// topic-ineligible (every session still running an older build) must not
			// be retired, quarantined, or downgraded to flat chat-root delivery, and
			// its existing topic must stay active rather than being archived.
			expect(daemon.sessions.has("ordinary")).toBe(true);
			// The session is admitted, so normal topic reconciliation may run; what
			// must never happen is the topic being closed or orphaned.
			expect(calls).not.toContain("createForumTopic");
			const persisted = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
				topics: { ordinary: { authorityState: string; orphanedAt?: number } };
			};
			expect(persisted.topics.ordinary).toMatchObject({ authorityState: "active" });
			expect(persisted.topics.ordinary.orphanedAt).toBeUndefined();
			expect(calls).not.toContain("closeForumTopic");
		} finally {
			daemon.requestStop();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("the archive retry sweep drains a durable archive job through deleteForumTopic in a private chat", async () => {
		const agentDir = tempAgentDir();
		const now = 1_000;
		const calls: string[] = [];
		const botApi: BotApi = {
			call: async method => {
				calls.push(method);
				if (method === "deleteForumTopic" || method === "closeForumTopic") return { ok: true, result: true };
				return { ok: true, result: { id: 42, type: "private" } };
			},
		};
		const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi,
			now: () => now,
			installationHostId: "provider-owner",
		});
		try {
			fs.mkdirSync(path.dirname(statePath), { recursive: true });
			fs.writeFileSync(
				statePath,
				`${JSON.stringify({
					version: 2,
					installationHostId: "provider-owner",
					topics: {
						stuck: {
							topicId: "100",
							topicOrigin: "daemon_created",
							sessionUuid: "stuck-topic",
							identitySent: true,
							createdAt: now,
							authorityState: "archive_pending",
							archiveReason: "session_closed",
							authorityEpoch: 1,
							archiveLeaseEpoch: 1,
							archiveHostId: "provider-owner",
							chatId: "42",
						},
					},
					fences: { stuck: 1 },
					archiveJobs: {
						stuck: {
							sessionId: "stuck",
							topicId: "100",
							attempt: 1,
							firstAttemptAt: now - 1_000,
							backoffMs: 500,
							nextAttemptAt: now - 500,
						},
					},
				})}\n`,
			);
			await daemon.loadTopics();
			await daemon.archiveReconciliationHarnessForTest().reconcilePendingTopicDeletes();
			expect(calls).toContain("deleteForumTopic");
			expect(calls).not.toContain("closeForumTopic");
			const persisted = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
				topics: { stuck: { authorityState: string } };
				archiveJobs?: Record<string, unknown>;
			};
			expect(persisted.topics.stuck.authorityState).toBe("inactive");
			expect(persisted.archiveJobs?.stuck).toBeUndefined();
		} finally {
			daemon.requestStop();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("a private-chat archive settles when Telegram reports the topic id as already invalid", async () => {
		const agentDir = tempAgentDir();
		const now = 1_000;
		const calls: string[] = [];
		const botApi: BotApi = {
			call: async method => {
				calls.push(method);
				if (method === "deleteForumTopic")
					return { ok: false, error_code: 400, description: "Bad Request: TOPIC_ID_INVALID" };
				if (method === "closeForumTopic") return { ok: true, result: true };
				return { ok: true, result: { id: 42, type: "private" } };
			},
		};
		const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi,
			now: () => now,
			installationHostId: "provider-owner",
		});
		try {
			fs.mkdirSync(path.dirname(statePath), { recursive: true });
			fs.writeFileSync(
				statePath,
				`${JSON.stringify({
					version: 2,
					installationHostId: "provider-owner",
					topics: {
						gone: {
							topicId: "100",
							topicOrigin: "daemon_created",
							sessionUuid: "gone-topic",
							identitySent: true,
							createdAt: now,
							authorityState: "archive_pending",
							archiveReason: "session_closed",
							authorityEpoch: 1,
							archiveLeaseEpoch: 1,
							archiveHostId: "provider-owner",
							chatId: "42",
						},
					},
					fences: { gone: 1 },
					archiveJobs: {
						gone: {
							sessionId: "gone",
							topicId: "100",
							attempt: 1,
							firstAttemptAt: now - 1_000,
							backoffMs: 500,
							nextAttemptAt: now - 500,
						},
					},
				})}\n`,
			);
			await daemon.loadTopics();
			await daemon.archiveReconciliationHarnessForTest().reconcilePendingTopicDeletes();
			expect(calls).toContain("deleteForumTopic");
			const persisted = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
				topics: { gone: { authorityState: string } };
				archiveJobs?: Record<string, unknown>;
			};
			expect(persisted.topics.gone.authorityState).toBe("inactive");
			expect(persisted.archiveJobs?.gone).toBeUndefined();
		} finally {
			daemon.requestStop();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("the archive retry sweep never dispatches a destructive archive to a non-private paired chat", async () => {
		const agentDir = tempAgentDir();
		const now = 1_000;
		const calls: string[] = [];
		const botApi: BotApi = {
			call: async method => {
				calls.push(method);
				if (method === "deleteForumTopic" || method === "closeForumTopic") return { ok: true, result: true };
				return { ok: true, result: { id: 42, type: "supergroup", is_forum: true } };
			},
		};
		const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi,
			now: () => now,
			installationHostId: "provider-owner",
		});
		try {
			fs.mkdirSync(path.dirname(statePath), { recursive: true });
			fs.writeFileSync(
				statePath,
				`${JSON.stringify({
					version: 2,
					installationHostId: "provider-owner",
					topics: {
						stuck: {
							topicId: "100",
							topicOrigin: "daemon_created",
							sessionUuid: "stuck-topic",
							identitySent: true,
							createdAt: now,
							authorityState: "archive_pending",
							archiveReason: "session_closed",
							authorityEpoch: 1,
							archiveLeaseEpoch: 1,
							archiveHostId: "provider-owner",
							chatId: "42",
						},
					},
					fences: { stuck: 1 },
					archiveJobs: {
						stuck: {
							sessionId: "stuck",
							topicId: "100",
							attempt: 1,
							firstAttemptAt: now - 1_000,
							backoffMs: 500,
							nextAttemptAt: now - 500,
						},
					},
				})}\n`,
			);
			await daemon.loadTopics();
			await daemon.archiveReconciliationHarnessForTest().reconcilePendingTopicDeletes();
			// A non-private, non-validation chat never allows topics, so the sweep
			// must cancel before any remote archive dispatch.
			expect(calls).not.toContain("deleteForumTopic");
			expect(calls).not.toContain("closeForumTopic");
			const persisted = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
				topics: { stuck: { authorityState: string } };
			};
			expect(persisted.topics.stuck.authorityState).toBe("archive_pending");
		} finally {
			daemon.requestStop();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("strict topic admission requires a loaded registry and an eligible replay identity", async () => {
		const agentDir = tempAgentDir();
		const calls: string[] = [];
		const botApi: BotApi = {
			call: async method => {
				calls.push(method);
				return { ok: true, result: { id: 42, type: "private", message_thread_id: 100 } };
			},
		};
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi,
			requireTelegramTopicEligibility: true,
		});
		try {
			const routing = daemon.attachmentRoutingHarnessForTest();
			const unloadedAttachment = notificationSubscription("eligible");
			routing.attach(unloadedAttachment);
			const unloaded = daemon.sessions.get(unloadedAttachment.sessionId);
			if (!unloaded) throw new Error("Expected a routed Telegram attachment session.");
			unloaded.replayPending = false;
			await daemon.handleSessionMessage(unloaded, {
				type: "identity_header",
				sessionId: "eligible",
				telegramTopicsEnabled: true,
			});
			expect(calls).toEqual([]);

			await daemon.loadTopics();
			const attachment = notificationSubscription("eligible", 2);
			routing.attach(attachment);
			const session = daemon.sessions.get(attachment.sessionId);
			if (!session) throw new Error("Expected a routed Telegram attachment session.");
			await daemon.handleSessionMessage(session, {
				type: "event_replay_result",
				id: session.replayId,
				ok: true,
				generation: 1,
				lastSeq: 0,
				events: [{ payload: { type: "identity_header", sessionId: "eligible", telegramTopicsEnabled: true } }],
			});
			expect(calls.filter(method => method === "createForumTopic")).toHaveLength(1);
		} finally {
			daemon.requestStop();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});
});

describe("Telegram daemon retained owner lifecycle", () => {
	test("owner freshness accepts only a matching steady heartbeat sidecar", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const pid = 701;
			let now = 1_000;
			const pidIncarnation = (value: number): string | undefined =>
				value === pid || value === process.pid ? `linux:${value}` : undefined;
			expect(
				await acquireDaemonOwnership({
					settings: daemonSettings,
					tokenFingerprint: "owner-fingerprint",
					chatId: "42",
					pid,
					pidIncarnation,
					now: () => now,
					randomId: () => "owner-a",
				}),
			).toMatchObject({ acquired: true, ownerId: "owner-a" });
			expect(
				await renewDaemonHeartbeat({
					settings: daemonSettings,
					ownerId: "owner-a",
					acquisitionId: "owner-a",
					pid,
					pidIncarnation,
					now: () => now,
				}),
			).toBe(true);

			now = 1_001;
			expect(
				await renewOwnerHeartbeatSidecar({
					settings: daemonSettings,
					ownerId: "owner-a",
					acquisitionId: "owner-a",
					pid,
					pidIncarnation,
					now: () => now,
				}),
			).toBe("renewed");
			expect((await readDaemonState(daemonSettings))?.heartbeatAt).toBe(1_000);
			expect((await readOwnerFreshnessSnapshot({ settings: daemonSettings })).effectiveHeartbeatAt).toBe(1_001);
			expect(
				await renewOwnerHeartbeatSidecar({
					settings: daemonSettings,
					ownerId: "other-owner",
					acquisitionId: "other-owner",
					pid,
					pidIncarnation,
				}),
			).toBe("not_owner");
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("waits for a provisional owner to publish a ready heartbeat", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const pid = 702;
			const pidIncarnation = (value: number): string | undefined =>
				value === pid || value === process.pid ? `linux:${value}` : undefined;
			expect(
				await acquireDaemonOwnership({
					settings: daemonSettings,
					tokenFingerprint: "readiness-fingerprint",
					chatId: "42",
					pid,
					pidIncarnation,
					now: () => 2_000,
					randomId: () => "ready-owner",
				}),
			).toMatchObject({ acquired: true });

			let published = false;
			expect(
				await waitForTelegramDaemonReady({
					settings: daemonSettings,
					ownerId: "ready-owner",
					acquisitionId: "ready-owner",
					pid,
					tokenFingerprint: "readiness-fingerprint",
					chatId: "42",
					pidAlive: value => value === pid,
					pidIncarnation,
					now: () => 2_000,
					waitStepMs: 1,
					timeoutMs: 10,
					sleep: async () => {
						if (published) return;
						published = true;
						expect(
							await renewDaemonHeartbeat({
								settings: daemonSettings,
								ownerId: "ready-owner",
								acquisitionId: "ready-owner",
								pid,
								pidIncarnation,
								now: () => 2_000,
							}),
						).toBe(true);
					},
				}),
			).toBe(true);
			expect(published).toBe(true);
			expect((await readDaemonState(daemonSettings))?.ownershipPhase).toBe("ready");
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("renewal refuses ready ownership publication while a recovery intent is pending under the transition lock", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const paths = daemonPaths(agentDir);
			const pid = 720;
			const pidIncarnation = (value: number): string | undefined =>
				value === pid || value === process.pid ? `linux:${value}` : undefined;
			expect(
				await acquireDaemonOwnership({
					settings: daemonSettings,
					tokenFingerprint: "pending-intent-fingerprint",
					chatId: "42",
					pid,
					pidIncarnation,
					now: () => 6_000,
					randomId: () => "pending-intent-owner",
				}),
			).toMatchObject({ acquired: true });
			await Bun.write(
				paths.recoveryIntent,
				JSON.stringify({
					schema: "gjc.notification-recovery-intent.v1",
					version: "test",
					generation: "pending-generation",
					createdAt: "2026-12-30T00:00:00Z",
				}),
			);
			expect(
				await renewDaemonHeartbeat({
					settings: daemonSettings,
					ownerId: "pending-intent-owner",
					acquisitionId: "pending-intent-owner",
					pid,
					pidIncarnation,
					now: () => 6_000,
				}),
			).toBe(false);
			expect((await readDaemonState(daemonSettings))?.ownershipPhase).toBe("provisional");
			expect(fs.existsSync(paths.steal)).toBe(false);
			expect(
				await renewDaemonHeartbeat({
					settings: daemonSettings,
					ownerId: "pending-intent-owner",
					acquisitionId: "pending-intent-owner",
					pid,
					pidIncarnation,
					now: () => 6_000,
					recoveryRestartAuthorized: true,
				}),
			).toBe(true);
			expect((await readDaemonState(daemonSettings))?.ownershipPhase).toBe("ready");
		} finally {
			await fsp.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("ownership acquisition rechecks the recovery intent under the transition lock before publishing", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const paths = daemonPaths(agentDir);
			const baseFs = fs.promises as unknown as TelegramDaemonFs;
			let injected = false;
			const fsImpl: TelegramDaemonFs = {
				...baseFs,
				readEndpointFile: readNotificationEndpointFile,
				exactUnlink: async (file, identity) =>
					exactUnlinkNotificationFile(file, identity, `transition-test-${crypto.randomUUID()}`),
				writeFile: async (file, data, options) => {
					await baseFs.writeFile(file, data, options);
					if (!injected && path.resolve(String(file)) === path.resolve(paths.steal)) {
						injected = true;
						await Bun.write(
							paths.recoveryIntent,
							JSON.stringify({
								schema: "gjc.notification-recovery-intent.v1",
								version: "test",
								generation: "raced-generation",
								createdAt: "2026-12-30T00:00:00Z",
							}),
						);
					}
				},
			};
			const pid = 721;
			const result = await acquireDaemonOwnership({
				settings: daemonSettings,
				tokenFingerprint: "race-fingerprint",
				chatId: "42",
				pid,
				pidIncarnation: value => (value === pid || value === process.pid ? `linux:${value}` : undefined),
				now: () => 7_000,
				randomId: () => "race-owner",
				fs: fsImpl,
			});
			expect(injected).toBe(true);
			expect(result).toMatchObject({ acquired: false, blocked: true });
			expect(fs.existsSync(paths.steal)).toBe(false);
			expect(fs.existsSync(paths.lock)).toBe(false);
			expect(fs.existsSync(paths.state)).toBe(false);
		} finally {
			await fsp.rm(agentDir, { recursive: true, force: true });
		}
	});

	test("reclaims only a confirmed-dead owner lock", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const pid = 703;
			await writeDaemonOwner(agentDir, {
				pid,
				incarnation: "linux:703",
				ownerId: "dead-owner",
				acquisitionId: "dead-owner",
				ownershipPhase: "ready",
				tokenFingerprint: "dead-owner-fingerprint",
				chatId: "42",
				startedAt: 3_000,
				heartbeatAt: 3_000,
				version: DAEMON_VERSION,
				generation: DAEMON_GENERATION,
				servingEpoch: 1,
			});

			expect(
				await reclaimDeadDaemonOwner({
					settings: daemonSettings,
					now: () => 4_000,
					pidAlive: () => false,
					pidIncarnation: () => "linux:703",
				}),
			).toEqual({ recovered: true, reason: "cleared" });
			expect(await Bun.file(daemonPaths(agentDir).lock).exists()).toBe(false);
			expect((await readDaemonState(daemonSettings))?.ownerId).toBe("dead-owner");
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test.each([
		["an older serving epoch", 1, undefined, "reloaded", false],
		["the same serving epoch", SERVING_EPOCH, undefined, "reloaded", false],
		["a failed completion write", SERVING_EPOCH, undefined, "reloaded", true],
		["an abandoned reload reservation", SERVING_EPOCH, { requesterPid: 703 }, "reloaded", false],
		[
			"a reused requester PID",
			SERVING_EPOCH,
			{ requesterPid: 707, requesterIncarnation: "linux:799" },
			"reloaded",
			false,
		],
		["a live requester", SERVING_EPOCH, { requesterPid: 707 }, "blocked_identity", false],
		[
			"a live requester with matching incarnation",
			SERVING_EPOCH,
			{ requesterPid: 707, requesterIncarnation: "linux:707" },
			"blocked_identity",
			false,
		],
		["a completed attempt", SERVING_EPOCH, {}, "blocked_identity", false],
		["a different predecessor", SERVING_EPOCH, { requesterPid: 703, ownerId: "earlier" }, "blocked_identity", false],
	] as const)("reload handoff with %s", async (_description, servingEpoch, attempt, expected, failWrite) => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const predecessorPid = 704;
			const launcherPid = 705;
			const successorPid = 706;
			const alive = new Set([predecessorPid, 707]);
			const signals: Array<[number, NodeJS.Signals]> = [];
			let successorOwnerId: string | undefined;
			await writeDaemonOwner(agentDir, {
				pid: predecessorPid,
				incarnation: "linux:704",
				ownerId: "predecessor",
				acquisitionId: "predecessor",
				ownershipPhase: "ready",
				tokenFingerprint: tokenFingerprint(BOT_TOKEN),
				chatId: "42",
				startedAt: 5_000,
				heartbeatAt: 5_000,
				version: DAEMON_VERSION,
				generation: DAEMON_GENERATION - 1,
				servingEpoch,
			});

			const attemptPath = path.join(daemonPaths(agentDir).dir, "telegram-daemon.reload-attempt.json");
			if (attempt) {
				await Bun.write(
					attemptPath,
					JSON.stringify({
						lastReloadAt: 4_999,
						targetGeneration: DAEMON_GENERATION,
						ownerId: "predecessor",
						...attempt,
					}),
				);
			}
			const result = await ensureTelegramDaemonRunningDetailed(
				{ settings: daemonSettings },
				{
					pid: launcherPid,
					now: () => 5_000,
					pidAlive: value => alive.has(value),
					pidIncarnation: value => `linux:${value}`,
					sendSignal: (pid, signal) => {
						signals.push([pid, signal]);
						if (signal === "SIGTERM") alive.delete(pid);
					},
					spawn: (_command, args) => {
						const reservation = JSON.parse(fs.readFileSync(attemptPath, "utf8")) as Record<string, unknown>;
						expect(reservation.requesterPid).toBe(launcherPid);
						expect(reservation.requesterIncarnation).toBe(`linux:${launcherPid}`);
						if (failWrite) {
							// Fail the atomic rename only after the reservation succeeded.
							fs.unlinkSync(attemptPath);
							fs.mkdirSync(attemptPath);
						}
						successorOwnerId = args[args.indexOf("--owner-id") + 1];
						alive.add(successorPid);
						return { pid: successorPid, unref: () => {} };
					},
					sleep: async () => {
						const ownerId = successorOwnerId;
						if (!ownerId) return;
						await renewDaemonHeartbeat({
							settings: daemonSettings,
							ownerId,
							acquisitionId: ownerId,
							pid: successorPid,
							pidIncarnation: value => `linux:${value}`,
							now: () => 5_000,
						});
					},
					waitStepMs: 1,
					readinessTimeoutMs: 10,
				},
			);
			expect(result).toBe(expected);
			if (expected === "blocked_identity") {
				expect(signals).toEqual([]);
				return;
			}
			if (!failWrite) {
				const completed = await Bun.file(attemptPath).json();
				expect(completed).not.toHaveProperty("requesterPid");
				expect(completed).not.toHaveProperty("requesterIncarnation");
			}
			expect(signals).toEqual([[predecessorPid, "SIGTERM"]]);
			expect(await readDaemonState(daemonSettings)).toMatchObject({
				pid: successorPid,
				ownerId: successorOwnerId,
				ownershipPhase: "ready",
				generation: DAEMON_GENERATION,
			});
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("recovers an abandoned attested legacy generation-3 reload reservation", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const predecessorPid = 704;
			const launcherPid = 705;
			const successorPid = 706;
			const alive = new Set([predecessorPid]);
			const signals: Array<[number, NodeJS.Signals]> = [];
			let successorOwnerId: string | undefined;
			const legacyState = {
				pid: predecessorPid,
				ownerId: "legacy-predecessor",
				tokenFingerprint: tokenFingerprint(BOT_TOKEN),
				chatId: "42",
				startedAt: 5_000,
				heartbeatAt: 5_000,
				version: DAEMON_VERSION,
				generation: 3,
			};
			const paths = daemonPaths(agentDir);
			fs.mkdirSync(paths.dir, { recursive: true });
			fs.writeFileSync(paths.state, `${JSON.stringify(legacyState, null, 2)}\n`);
			fs.writeFileSync(paths.lock, "");
			const lockStat = fs.statSync(paths.lock);
			const stateDigest = crypto
				.createHash("sha256")
				.update(`${JSON.stringify({ ...legacyState, heartbeatAt: 0 }, null, 2)}\n`)
				.digest("hex");
			await Bun.write(
				`${paths.state}.legacy-migration.json`,
				JSON.stringify({
					stateDigest,
					lock: {
						size: 0,
						mtimeMs: lockStat.mtimeMs,
						dev: lockStat.dev,
						ino: lockStat.ino,
						ctimeMs: lockStat.ctimeMs,
					},
					pid: predecessorPid,
					incarnation: `linux:${predecessorPid}`,
					heartbeatAt: 4_999,
					observedAt: 4_999,
					tokenFingerprint: tokenFingerprint(BOT_TOKEN),
					chatId: "42",
				}),
			);
			const attemptPath = path.join(paths.dir, "telegram-daemon.reload-attempt.json");
			await Bun.write(
				attemptPath,
				JSON.stringify({
					lastReloadAt: 4_999,
					targetGeneration: DAEMON_GENERATION,
					ownerId: "legacy-predecessor",
					requesterPid: 703,
				}),
			);
			const result = await ensureTelegramDaemonRunningDetailed(
				{ settings: daemonSettings },
				{
					pid: launcherPid,
					now: () => 5_000,
					pidAlive: value => alive.has(value),
					pidIncarnation: value => `linux:${value}`,
					sendSignal: (pid, signal) => {
						signals.push([pid, signal]);
						if (signal === "SIGTERM") alive.delete(pid);
					},
					spawn: (_command, args) => {
						successorOwnerId = args[args.indexOf("--owner-id") + 1];
						alive.add(successorPid);
						return { pid: successorPid, unref: () => {} };
					},
					sleep: async () => {
						const ownerId = successorOwnerId;
						if (!ownerId) return;
						await renewDaemonHeartbeat({
							settings: daemonSettings,
							ownerId,
							acquisitionId: ownerId,
							pid: successorPid,
							pidIncarnation: value => `linux:${value}`,
							now: () => 5_000,
						});
					},
					waitStepMs: 1,
					readinessTimeoutMs: 10,
				},
			);
			expect(result).toBe("reloaded");
			expect(signals).toEqual([[predecessorPid, "SIGTERM"]]);
			expect(await readDaemonState(daemonSettings)).toMatchObject({
				pid: successorPid,
				ownerId: successorOwnerId,
				ownershipPhase: "ready",
				generation: DAEMON_GENERATION,
			});
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("attaches when a compatible replacement owns the daemon before automatic reload capture", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const predecessorPid = 704;
			const launcherPid = 705;
			const replacementPid = 708;
			const alive = new Set([predecessorPid, replacementPid]);
			const signals: Array<[number, NodeJS.Signals]> = [];
			let spawns = 0;
			let replaced = false;
			await writeDaemonOwner(agentDir, {
				pid: predecessorPid,
				incarnation: `linux:${predecessorPid}`,
				ownerId: "predecessor",
				acquisitionId: "predecessor",
				ownershipPhase: "ready",
				tokenFingerprint: tokenFingerprint(BOT_TOKEN),
				chatId: "42",
				startedAt: 5_000,
				heartbeatAt: 5_000,
				version: DAEMON_VERSION,
				generation: DAEMON_GENERATION - 1,
				servingEpoch: SERVING_EPOCH,
			});
			const attemptPath = path.join(daemonPaths(agentDir).dir, "telegram-daemon.reload-attempt.json");
			await Bun.write(
				attemptPath,
				JSON.stringify({
					lastReloadAt: 4_999,
					targetGeneration: DAEMON_GENERATION,
					ownerId: "predecessor",
					requesterPid: 703,
				}),
			);
			const baseFs = fs.promises as unknown as TelegramDaemonFs;
			const fsImpl: TelegramDaemonFs = {
				...baseFs,
				readEndpointFile: readNotificationEndpointFile,
				exactUnlink: async (file, identity) =>
					exactUnlinkNotificationFile(file, identity, `transition-test-${crypto.randomUUID()}`),
				rename: async (oldPath, newPath) => {
					await baseFs.rename(oldPath, newPath);
					if (replaced || path.resolve(String(newPath)) !== path.resolve(attemptPath)) return;
					replaced = true;
					await writeDaemonOwner(agentDir, {
						pid: replacementPid,
						incarnation: `linux:${replacementPid}`,
						ownerId: "manual-successor",
						acquisitionId: "manual-successor",
						ownershipPhase: "ready",
						tokenFingerprint: tokenFingerprint(BOT_TOKEN),
						chatId: "42",
						startedAt: 5_000,
						heartbeatAt: 5_000,
						version: DAEMON_VERSION,
						generation: DAEMON_GENERATION,
						servingEpoch: SERVING_EPOCH,
					});
				},
			};
			const result = await ensureTelegramDaemonRunningDetailed(
				{ settings: daemonSettings },
				{
					fs: fsImpl,
					pid: launcherPid,
					now: () => 5_000,
					pidAlive: value => alive.has(value),
					pidIncarnation: value => `linux:${value}`,
					sendSignal: (pid, signal) => signals.push([pid, signal]),
					spawn: () => {
						spawns++;
						return { pid: 709, unref: () => {} };
					},
					waitStepMs: 1,
					readinessTimeoutMs: 10,
				},
			);
			expect(result).toBe("attached");
			expect(signals).toEqual([]);
			expect(spawns).toBe(0);
			expect(await readDaemonState(daemonSettings)).toMatchObject({
				pid: replacementPid,
				ownerId: "manual-successor",
			});
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("attaches when a compatible replacement owns the daemon before automatic reload lock capture", async () => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const predecessorPid = 704;
			const launcherPid = 705;
			const replacementPid = 710;
			const alive = new Set([predecessorPid, replacementPid]);
			const signals: Array<[number, NodeJS.Signals]> = [];
			let spawns = 0;
			let replaced = false;
			const attemptPath = path.join(daemonPaths(agentDir).dir, "telegram-daemon.reload-attempt.json");
			const statePath = daemonPaths(agentDir).state;
			await writeDaemonOwner(agentDir, {
				pid: predecessorPid,
				incarnation: `linux:${predecessorPid}`,
				ownerId: "predecessor",
				acquisitionId: "predecessor",
				ownershipPhase: "ready",
				tokenFingerprint: tokenFingerprint(BOT_TOKEN),
				chatId: "42",
				startedAt: 5_000,
				heartbeatAt: 5_000,
				version: DAEMON_VERSION,
				generation: DAEMON_GENERATION - 1,
				servingEpoch: SERVING_EPOCH,
			});
			const baseFs = fs.promises as unknown as TelegramDaemonFs;
			const fsImpl: TelegramDaemonFs = {
				...baseFs,
				readEndpointFile: readNotificationEndpointFile,
				exactUnlink: async (file, identity) =>
					exactUnlinkNotificationFile(file, identity, `transition-test-${crypto.randomUUID()}`),
				readFile: async (file, encoding) => {
					if (
						!replaced &&
						path.resolve(String(file)) === path.resolve(statePath) &&
						fs.existsSync(`${attemptPath}.lock`)
					) {
						replaced = true;
						await writeDaemonOwner(agentDir, {
							pid: replacementPid,
							incarnation: `linux:${replacementPid}`,
							ownerId: "manual-successor",
							acquisitionId: "manual-successor",
							ownershipPhase: "ready",
							tokenFingerprint: tokenFingerprint(BOT_TOKEN),
							chatId: "42",
							startedAt: 5_000,
							heartbeatAt: 5_000,
							version: DAEMON_VERSION,
							generation: DAEMON_GENERATION,
							servingEpoch: SERVING_EPOCH,
						});
					}
					return baseFs.readFile(file, encoding);
				},
			};
			const result = await ensureTelegramDaemonRunningDetailed(
				{ settings: daemonSettings },
				{
					fs: fsImpl,
					pid: launcherPid,
					now: () => 5_000,
					pidAlive: value => alive.has(value),
					pidIncarnation: value => `linux:${value}`,
					sendSignal: (pid, signal) => signals.push([pid, signal]),
					spawn: () => {
						spawns++;
						return { pid: 709, unref: () => {} };
					},
					waitStepMs: 1,
					sleep: async () => {},
					readinessTimeoutMs: 10,
				},
			);
			expect(result).toBe("attached");
			expect(replaced).toBe(true);
			expect(signals).toEqual([]);
			expect(spawns).toBe(0);
			expect(await Bun.file(attemptPath).exists()).toBe(false);
			expect(await readDaemonState(daemonSettings)).toMatchObject({
				pid: replacementPid,
				ownerId: "manual-successor",
			});
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test.each([
		["atomic rename failure", false],
		["partial reservation overwrite hazard", true],
	] as const)("failed reload with a completion-write failure keeps the reservation and preserves cooldown after requester exit (%s)", async (_description, injectPartialOverwrite) => {
		const agentDir = tempAgentDir();
		try {
			const daemonSettings = settings(agentDir);
			const predecessorPid = 704;
			const launcherPid = 705;
			const alive = new Set([predecessorPid, launcherPid]);
			const signals: Array<[number, NodeJS.Signals]> = [];
			let spawns = 0;
			await writeDaemonOwner(agentDir, {
				pid: predecessorPid,
				incarnation: `linux:${predecessorPid}`,
				ownerId: "predecessor",
				acquisitionId: "predecessor",
				ownershipPhase: "ready",
				tokenFingerprint: tokenFingerprint(BOT_TOKEN),
				chatId: "42",
				startedAt: 5_000,
				heartbeatAt: 5_000,
				version: DAEMON_VERSION,
				generation: DAEMON_GENERATION - 1,
				servingEpoch: SERVING_EPOCH,
			});
			const attemptPath = path.join(daemonPaths(agentDir).dir, "telegram-daemon.reload-attempt.json");
			const completionPath = path.join(daemonPaths(agentDir).dir, "telegram-daemon.reload-attempt.completed.json");
			const baseFs = fs.promises as unknown as TelegramDaemonFs;
			let attemptRenames = 0;
			const fsImpl: TelegramDaemonFs = {
				...baseFs,
				readEndpointFile: readNotificationEndpointFile,
				exactUnlink: async (file, identity) =>
					exactUnlinkNotificationFile(file, identity, `transition-test-${crypto.randomUUID()}`),
				writeFile: async (file, data, options) => {
					if (injectPartialOverwrite && path.resolve(String(file)) === path.resolve(attemptPath)) {
						// Simulate the previous direct-write fallback truncating the reservation before failing.
						await baseFs.writeFile(file, String(data).slice(0, 12), options);
						throw new Error("injected partial completion write failure");
					}
					return baseFs.writeFile(file, data, options);
				},
				rename: async (oldPath, newPath) => {
					if (path.resolve(String(newPath)) === path.resolve(attemptPath)) {
						attemptRenames++;
						if (attemptRenames === 2) throw new Error("injected completion rename failure");
					}
					await baseFs.rename(oldPath, newPath);
				},
			};
			const deps = {
				fs: fsImpl,
				pid: launcherPid,
				now: () => 5_000,
				pidAlive: (value: number) => alive.has(value),
				pidIncarnation: (value: number) => `linux:${value}`,
				sendSignal: (pid: number, signal: NodeJS.Signals) => {
					signals.push([pid, signal]);
				},
				spawn: () => {
					spawns++;
					return { pid: 709, unref: () => {} };
				},
				sleep: async () => {},
				waitStepMs: 1,
				readinessTimeoutMs: 10,
			};
			await expect(ensureTelegramDaemonRunningDetailed({ settings: daemonSettings }, deps)).rejects.toThrow(
				"Unable to replace stale Telegram daemon",
			);
			expect(signals).toEqual([
				[predecessorPid, "SIGTERM"],
				[predecessorPid, "SIGKILL"],
			]);
			expect(spawns).toBe(0);
			const persisted = (await Bun.file(attemptPath).json()) as Record<string, unknown>;
			expect(persisted).toMatchObject({
				requesterPid: launcherPid,
				requesterIncarnation: `linux:${launcherPid}`,
			});
			expect(typeof persisted.attemptId).toBe("string");
			const completion = (await Bun.file(completionPath).json()) as Record<string, unknown>;
			expect(completion).toMatchObject({ attemptId: persisted.attemptId });
			signals.length = 0;
			alive.delete(launcherPid);
			const second = await ensureTelegramDaemonRunningDetailed({ settings: daemonSettings }, deps);
			expect(second).toBe("blocked_identity");
			expect(signals).toEqual([]);
			expect(spawns).toBe(0);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	test("spawn selection uses an opaque owner for detached launches", async () => {
		const sourceAgentDir = tempAgentDir();
		const compiledAgentDir = tempAgentDir();
		try {
			let sourceArgs: string[] | undefined;
			const source = await spawnTelegramDaemonOwner(
				{ settings: settings(sourceAgentDir), tokenFingerprint: "source-fingerprint", chatId: "42" },
				{
					execPath: "/usr/local/bin/bun",
					platform: "win32",
					pid: 707,
					pidIncarnation: () => "linux:707",
					randomId: () => "source-nonce",
					spawn: (_command, args) => {
						sourceArgs = args;
						return { unref: () => {} };
					},
				},
			);
			const compiled = await spawnTelegramDaemonOwner(
				{ settings: settings(compiledAgentDir), tokenFingerprint: "compiled-fingerprint", chatId: "42" },
				{
					execPath: "/opt/gjc/gjc",
					platform: "win32",
					pid: 708,
					pidIncarnation: () => "linux:708",
					randomId: () => "compiled-nonce",
					spawn: () => ({ unref: () => {} }),
				},
			);

			expect(source).toMatchObject({
				result: "owner_spawned",
				acquisition: { ownerId: "daemon-source-nonce", launcherPid: 707 },
				runtime: { mode: "source", reloadPicksUpSourceEdits: true },
			});
			expect(sourceArgs).toEqual(expect.arrayContaining(["--owner-id", "daemon-source-nonce"]));
			expect(compiled).toMatchObject({
				result: "owner_spawned",
				acquisition: { ownerId: "daemon-compiled-nonce", launcherPid: 708 },
				runtime: { mode: "compiled", reloadPicksUpSourceEdits: false },
			});
		} finally {
			fs.rmSync(sourceAgentDir, { recursive: true, force: true });
			fs.rmSync(compiledAgentDir, { recursive: true, force: true });
		}
	});
});

test("advances past a malformed-only getUpdates batch", async () => {
	const offsets: number[] = [];
	let calls = 0;
	const botApi: BotApi = {
		call: async (_method, body) => {
			offsets.push((body as { offset: number }).offset);
			calls++;
			return calls === 1 ? { ok: true, result: [{}] } : { ok: true, result: [{ update_id: 1 }] };
		},
	};
	const poller = new TelegramUpdatePoller({
		botApi,
		runtime: { sleep: async () => {} } as unknown as NotificationOperatorRuntime,
		backoff: { next: () => 1, reset: () => {} },
		processUpdate: async () => "consumed",
	});
	expect((await poller.pollOnceResult()).kind).toBe("api_failure");
	expect((await poller.pollOnceResult()).kind).toBe("success");
	expect(offsets).toEqual([0, 1]);
});

describe("deleted forum-topic adoption updates", () => {
	const missingDescriptions = [
		"Bad Request: FORUM_TOPIC_NOT_FOUND",
		"topic_not_found",
		"Bad Request: THREAD_NOT_FOUND",
		"Topic_Id_Invalid",
		"bAd ReQuEsT: MeSsAgE ThReAd NoT FoUnD",
	] as const;

	for (const description of missingDescriptions) {
		test(`consumes ordered update 7 and preserves later topic 8 for ${description}`, async () => {
			const agentDir = tempAgentDir();
			const expiresAt = Date.now() + 60_000;
			await Bun.write(
				pendingTopicFilePath(agentDir, 701),
				`${JSON.stringify({
					version: TELEGRAM_ADOPTION_INTENT_VERSION,
					pendingTopic: { topicId: 701, chatId: "42", createdAt: 1, expiresAt },
				})}\n`,
			);
			await Bun.write(
				pendingTopicFilePath(agentDir, 999),
				`${JSON.stringify({
					version: TELEGRAM_ADOPTION_INTENT_VERSION,
					pendingTopic: { topicId: 999, chatId: "42", createdAt: 1, expiresAt },
				})}\n`,
			);
			const calls: Array<{ method: string; body: unknown }> = [];
			const updates = [
				{
					update_id: 7,
					message: {
						chat: { id: 42, type: "private" },
						from: { id: 42, is_bot: false },
						message_thread_id: 701,
						forum_topic_created: { name: "deleted" },
					},
				},
				{
					update_id: 8,
					message: {
						chat: { id: 42, type: "private" },
						from: { id: 42, is_bot: false },
						message_thread_id: 802,
						forum_topic_created: { name: "survivor" },
					},
				},
			];
			const botApi: BotApi = {
				call: async (method, body) => {
					calls.push({ method, body });
					if (method === "getUpdates") {
						const offset = (body as { offset: number }).offset;
						return { ok: true, result: updates.filter(update => update.update_id >= offset) };
					}
					if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
					if (method === "sendMessage" && (body as { message_thread_id?: unknown }).message_thread_id === 701)
						return { ok: false, error_code: 400, description };
					if (method === "sendMessage") return { ok: true, result: { message_id: 1 } };
					return { ok: true, result: true };
				},
			};
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				botApi,
			});
			try {
				await daemon.loadTopics();
				await daemon.loadAdoptionIntents();
				expect(await daemon.pollOnce()).toBe(2);
				expect(fs.existsSync(pendingTopicFilePath(agentDir, 701))).toBe(false);
				expect(fs.existsSync(pendingTopicFilePath(agentDir, 802))).toBe(true);
				expect(fs.existsSync(pendingTopicFilePath(agentDir, 999))).toBe(true);
				expect(await daemon.pollOnce()).toBe(0);
				expect(
					calls.filter(call => call.method === "getUpdates").map(call => (call.body as { offset: number }).offset),
				).toEqual([0, 9]);
			} finally {
				daemon.requestStop();
				fs.rmSync(agentDir, { recursive: true, force: true });
			}
		});
	}

	test("consumes a missing current-chat topic without deleting a rehydrated same-id foreign-chat sidecar", async () => {
		const agentDir = tempAgentDir();
		const foreignSidecar = pendingTopicFilePath(agentDir, 701);
		await Bun.write(
			foreignSidecar,
			`${JSON.stringify({
				version: TELEGRAM_ADOPTION_INTENT_VERSION,
				pendingTopic: { topicId: 701, chatId: "99", createdAt: 1, expiresAt: Date.now() + 60_000 },
			})}\n`,
		);
		const offsets: number[] = [];
		const botApi: BotApi = {
			call: async (method, body) => {
				if (method === "getUpdates") {
					const offset = (body as { offset: number }).offset;
					offsets.push(offset);
					return {
						ok: true,
						result:
							offset <= 7
								? [
										{
											update_id: 7,
											message: {
												chat: { id: 42, type: "private" },
												from: { id: 42, is_bot: false },
												message_thread_id: 701,
												forum_topic_created: { name: "deleted" },
											},
										},
									]
								: [],
					};
				}
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				if (method === "sendMessage")
					return { ok: false, error_code: 400, description: "Bad Request: message thread not found" };
				return { ok: true, result: true };
			},
		};
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi,
		});
		try {
			await daemon.loadTopics();
			await daemon.loadAdoptionIntents();
			expect(await daemon.pollOnce()).toBe(1);
			expect(await daemon.pollOnce()).toBe(0);
			expect(offsets).toEqual([0, 8]);
			expect(fs.existsSync(foreignSidecar)).toBe(true);
		} finally {
			daemon.requestStop();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	const retryableFailures = [
		{ name: "rate limit", response: { ok: false, error_code: 429, description: "Too Many Requests" } },
		{ name: "server failure", response: { ok: false, error_code: 500, description: "Internal Server Error" } },
		{ name: "ambiguous 400", response: { ok: false, error_code: 400, description: "Bad Request: chat not found" } },
		{ name: "auth failure", response: { ok: false, error_code: 401, description: "Unauthorized" } },
		{ name: "network failure", error: Object.assign(new Error("connection reset"), { code: "ECONNRESET" }) },
	] as const;

	for (const scenario of retryableFailures) {
		test(`does not advance the ordered offset on ${scenario.name}`, async () => {
			const agentDir = tempAgentDir();
			const offsets: number[] = [];
			const update = {
				update_id: 7,
				message: {
					chat: { id: 42, type: "private" },
					from: { id: 42, is_bot: false },
					message_thread_id: 701,
					forum_topic_created: { name: "retry" },
				},
			};
			const botApi: BotApi = {
				call: async (method, body) => {
					if (method === "getUpdates") {
						offsets.push((body as { offset: number }).offset);
						return { ok: true, result: [update] };
					}
					if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
					if (method === "sendMessage") {
						if ("error" in scenario) throw scenario.error;
						return scenario.response;
					}
					return { ok: true, result: true };
				},
			};
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				botApi,
				setTimeoutImpl: ((callback: () => void) => {
					callback();
					return 0 as unknown as NodeJS.Timeout;
				}) as unknown as typeof setTimeout,
			});
			try {
				await daemon.loadTopics();
				expect(await daemon.pollOnce()).toBe(1);
				expect(await daemon.pollOnce()).toBe(1);
				expect(offsets).toEqual([0, 0]);
				expect(fs.existsSync(pendingTopicFilePath(agentDir, 701))).toBe(true);
			} finally {
				daemon.requestStop();
				fs.rmSync(agentDir, { recursive: true, force: true });
			}
		});
	}
});

test("standalone Telegram command polling survives a zero-session idle window until explicit stop", async () => {
	const agentDir = tempAgentDir();
	const nowState = { value: 0 };
	const timers = new Map<number, { callback: () => void; ms: number }>();
	let nextTimerId = 1;
	const firstPollEntered = Promise.withResolvers<void>();
	const secondPollEntered = Promise.withResolvers<void>();
	const releaseFirstPoll = Promise.withResolvers<void>();
	let pollCount = 0;
	let controlWatchTimers = 0;
	const pid = process.pid;
	const incarnation = "linux:4241";
	await writeDaemonOwner(agentDir, {
		pid,
		incarnation,
		ownerId: "standalone-owner",
		acquisitionId: "standalone-owner",
		ownershipPhase: "ready",
		tokenFingerprint: tokenFingerprint(BOT_TOKEN),
		chatId: "42",
		startedAt: 0,
		heartbeatAt: 0,
		version: DAEMON_VERSION,
		generation: DAEMON_GENERATION,
		servingEpoch: SERVING_EPOCH,
	});
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "standalone-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		idleTimeoutMs: 1,
		keepAliveWithoutAttachments: true,
		now: () => nowState.value,
		pid,
		pidIncarnation: () => incarnation,
		setTimeoutImpl: ((callback: () => void, ms = 0) => {
			if (ms === 750) controlWatchTimers++;
			return setTimeout(callback, ms);
		}) as typeof setTimeout,
		setIntervalImpl: ((callback: () => void, ms: number) => {
			const timer = nextTimerId++;
			timers.set(timer, { callback, ms });
			return timer as unknown as NodeJS.Timeout;
		}) as typeof setInterval,
		clearIntervalImpl: ((timer: NodeJS.Timeout) => {
			timers.delete(timer as unknown as number);
		}) as typeof clearInterval,
		botApi: {
			async call(method: string): Promise<unknown> {
				if (method === "getUpdates") {
					pollCount++;
					if (pollCount === 1) {
						firstPollEntered.resolve();
						await releaseFirstPoll.promise;
					}
					if (pollCount === 2) secondPollEntered.resolve();
					return { ok: true, result: [] };
				}
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				return { ok: true, result: true };
			},
		},
	});
	try {
		const runPromise = daemon.run();
		await firstPollEntered.promise;
		nowState.value = 100;
		releaseFirstPoll.resolve();
		await secondPollEntered.promise;
		expect(pollCount).toBeGreaterThan(1);
		expect(controlWatchTimers).toBe(0);

		daemon.requestStop();
		await runPromise;
		expect(timers.size).toBe(0);
	} finally {
		daemon.requestStop();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("Telegram control watcher aborts a blocked poll independently of the run loop", async () => {
	const agentDir = tempAgentDir();
	const timers = new Map<number, { callback: () => void; ms: number }>();
	let nextTimerId = 1;
	const pollEntered = Promise.withResolvers<void>();
	let shouldStop = false;
	let aborted = false;
	const pid = process.pid;
	const incarnation = "linux:4241";
	await writeDaemonOwner(agentDir, {
		pid,
		incarnation,
		ownerId: "watch-owner",
		acquisitionId: "watch-owner",
		ownershipPhase: "ready",
		tokenFingerprint: tokenFingerprint(BOT_TOKEN),
		chatId: "42",
		startedAt: 0,
		heartbeatAt: 0,
		version: DAEMON_VERSION,
		generation: DAEMON_GENERATION,
		servingEpoch: SERVING_EPOCH,
	});
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "watch-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		pid,
		pidIncarnation: () => incarnation,
		keepAliveWithoutAttachments: true,
		setTimeoutImpl: ((callback: () => void, ms = 0) => {
			if (ms !== 750) return setTimeout(callback, ms);
			const timer = nextTimerId++;
			timers.set(timer, { callback, ms });
			return timer as unknown as NodeJS.Timeout;
		}) as typeof setTimeout,
		clearTimeoutImpl: ((timer: NodeJS.Timeout) => {
			if (!timers.delete(timer as unknown as number)) clearTimeout(timer);
		}) as typeof clearTimeout,
		control: {
			shouldStop: async () => shouldStop,
			requestedAction: () => Promise.withResolvers<"reload" | "stop" | undefined>().promise,
		},
		botApi: {
			async call(method, _body, options) {
				if (method === "getUpdates") {
					pollEntered.resolve();
					await new Promise<void>(resolve => {
						if (options?.signal?.aborted) {
							aborted = true;
							resolve();
							return;
						}
						options?.signal?.addEventListener(
							"abort",
							() => {
								aborted = true;
								resolve();
							},
							{ once: true },
						);
					});
					return { ok: true, result: [] };
				}
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				return { ok: true, result: true };
			},
		},
	});
	try {
		const runPromise = daemon.run();
		await pollEntered.promise;
		shouldStop = true;
		const watcher = [...timers.entries()].find(([, timer]) => timer.ms === 750);
		expect(watcher).toBeDefined();
		if (watcher) {
			timers.delete(watcher[0]);
			watcher[1].callback();
		}
		await runPromise;
		expect(aborted).toBe(true);
		expect(timers.size).toBe(0);
	} finally {
		daemon.requestStop();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("a throwing run-loop heartbeat renewal is contained and the daemon keeps serving (#4200)", async () => {
	const runScenario = async (throwPath: "state" | "lock"): Promise<void> => {
		const agentDir = tempAgentDir();
		const daemonSettings = settings(agentDir);
		const paths = daemonPaths(agentDir);
		const now = 0;
		// The refactored daemon renews a ready ownership state in-process: write
		// the exact ready state + lock and inject the same fixed pid/incarnation
		// into the daemon so its startup ownership proof matches.
		const pid = process.pid;
		const incarnation = "linux:4241";
		await writeDaemonOwner(agentDir, {
			pid,
			incarnation,
			ownerId: "owner",
			acquisitionId: "owner",
			ownershipPhase: "ready",
			tokenFingerprint: tokenFingerprint(BOT_TOKEN),
			chatId: "42",
			startedAt: now,
			heartbeatAt: now,
			version: DAEMON_VERSION,
			generation: DAEMON_GENERATION,
			servingEpoch: SERVING_EPOCH,
		});

		const timers = new Map<number, { ms: number; callback: () => void }>();
		let nextTimerId = 1;
		let pollCount = 0;
		const pollGate = Promise.withResolvers<void>();
		const firstPollEntered = Promise.withResolvers<void>();
		const thirdPollEntered = Promise.withResolvers<void>();
		const thirdPollParked = Promise.withResolvers<void>();

		// Simulate a transient Windows EPERM on the ownership-state or
		// ownership-lock read: the renewal throws instead of returning
		// publish_failed, and the run loop's containment must keep the daemon
		// alive and serving.
		let armedRead = false;
		const failingPath = throwPath === "state" ? paths.state : paths.lock;
		const flakyFs: TelegramDaemonFs = {
			...(fs.promises as unknown as TelegramDaemonFs),
			// The daemon's startup ownership proof and the transition lock need the
			// identity-stable endpoint read/exact-unlink seams (same as nodeFs).
			readEndpointFile: readNotificationEndpointFile,
			exactUnlink: async (file, identity) =>
				exactUnlinkNotificationFile(file, identity, `transition-test-${crypto.randomUUID()}`),
			readFile: async (file, encoding) => {
				if (armedRead && String(file) === failingPath) {
					const error = new Error("EPERM: operation not permitted, read") as NodeJS.ErrnoException;
					error.code = "EPERM";
					throw error;
				}
				return await fs.promises.readFile(file as string, encoding as BufferEncoding);
			},
		};

		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		const escaped: unknown[] = [];
		const onEscape = (reason: unknown): void => void escaped.push(reason);
		process.on("unhandledRejection", onEscape);
		try {
			const daemon = new TelegramNotificationDaemon({
				settings: daemonSettings,
				ownerId: "owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				fs: flakyFs,
				now: () => now,
				pid,
				pidIncarnation: () => incarnation,
				idleTimeoutMs: 60_000,
				createLifecycleService: () => lifecycleSpy().service,
				botApi: {
					async call(method: string): Promise<unknown> {
						if (method === "getUpdates") {
							pollCount += 1;
							if (pollCount === 1) {
								// Synchronize on the first gated poll instead of sleeping: on
								// a slow or loaded runner daemon startup can outlast any fixed
								// delay, which would arm the read failure on the startup path
								// rather than the steady-state renewal under test.
								firstPollEntered.resolve();
								await pollGate.promise;
							} else if (pollCount === 3) {
								thirdPollEntered.resolve();
								// Park the loop between renewals so the staging-file assertion
								// below cannot race an in-flight renewal.
								await thirdPollParked.promise;
							}
						}
						return { ok: true, result: [] };
					},
				},
				setIntervalImpl: ((callback: () => void, ms: number) => {
					const id = nextTimerId++;
					timers.set(id, { ms, callback });
					return id as unknown as NodeJS.Timeout;
				}) as typeof setInterval,
				clearIntervalImpl: ((id: number) => {
					timers.delete(id);
				}) as unknown as typeof clearInterval,
			});

			const runPromise = daemon.run();
			// The daemon is now inside its first gated getUpdates; the startup
			// renewal already completed unarmed.
			await firstPollEntered.promise;

			// Arm the read EPERM and release the poll: the loop re-enters its
			// top, the renewal throws, and the containment must log + continue.
			armedRead = true;
			pollGate.resolve();
			for (let attempts = 0; attempts < 100; attempts++) {
				if (warn.mock.calls.some(call => String(call[0]).includes("ownership heartbeat renewal threw"))) break;
				await Bun.sleep(10);
			}
			expect(warn.mock.calls.some(call => String(call[0]).includes("ownership heartbeat renewal threw"))).toBe(true);
			expect((daemon as unknown as { running: boolean }).running).toBe(true);
			expect(escaped).toEqual([]);

			// Park at the third poll: the previous thrown renewals have fully
			// unwound, so any surviving staging file proves a leak. A thrown
			// ownership-lock read after the staging write must be unlinked by
			// the renewal helper; a thrown state read never writes a staging
			// file at all.
			await thirdPollEntered.promise;
			expect(fs.readdirSync(path.dirname(paths.heartbeat)).filter(name => name.endsWith(".tmp"))).toEqual([]);

			// The transient condition clears and the daemon is still serving.
			armedRead = false;
			thirdPollParked.resolve();
			expect((daemon as unknown as { running: boolean }).running).toBe(true);
			expect(escaped).toEqual([]);

			daemon.requestStop();
			await runPromise;
			expect(timers.size).toBe(0);
			if (fs.existsSync(paths.lock)) {
				expect(
					warn.mock.calls.some(
						call =>
							String(call[0]).includes("shutdown was not durably quiesced") ||
							String(call[0]).includes("heartbeat join timed out"),
					),
				).toBe(true);
			} else {
				expect(escaped).toEqual([]);
			}
		} finally {
			process.off("unhandledRejection", onEscape);
			warn.mockRestore();
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	};
	await runScenario("state");
	await runScenario("lock");
});
test("strict topic daemon retries updates before the durable registry is loaded", async () => {
	const agentDir = tempAgentDir();
	try {
		const { bot, calls, updates } = topicAdmissionBot();
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi: bot,
			requireTelegramTopicEligibility: true,
			setTimeoutImpl: ((callback: () => void) => {
				callback();
				return 0 as unknown as NodeJS.Timeout;
			}) as unknown as typeof setTimeout,
		});
		updates.push({ update_id: 7 });
		expect(await daemon.pollOnce()).toBe(1);
		updates.length = 0;
		expect(await daemon.pollOnce()).toBe(0);
		expect(
			calls.filter(call => call.method === "getUpdates").map(call => (call.body as { offset?: unknown }).offset),
		).toEqual([0, 0]);
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("strict topic daemon rejects malformed present registry state before topic service starts", async () => {
	const agentDir = tempAgentDir();
	try {
		const topicPath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
		fs.mkdirSync(path.dirname(topicPath), { recursive: true });
		fs.writeFileSync(topicPath, JSON.stringify({ version: 2 }));
		const { bot, calls, updates } = topicAdmissionBot();
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi: bot,
			requireTelegramTopicEligibility: true,
			setTimeoutImpl: ((callback: () => void) => {
				callback();
				return 0 as unknown as NodeJS.Timeout;
			}) as unknown as typeof setTimeout,
		});
		await expect(daemon.loadTopics()).rejects.toThrow("malformed Telegram topic state");
		updates.push({ update_id: 8 });
		expect(await daemon.pollOnce()).toBe(1);
		expect(calls.filter(call => call.method === "createForumTopic")).toHaveLength(0);
		expect(
			calls.filter(call => call.method === "getUpdates").map(call => (call.body as { offset?: unknown }).offset),
		).toEqual([0]);
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("official daemon status reports an unknown cause for a stopped legacy record", async () => {
	const agentDir = tempAgentDir();
	try {
		const state: DaemonState = {
			pid: process.pid,
			incarnation: "linux:100",
			ownerId: "owner",
			acquisitionId: "owner",
			ownershipPhase: "ready",
			tokenFingerprint: tokenFingerprint(BOT_TOKEN),
			chatId: "42",
			startedAt: 1,
			heartbeatAt: 1,
			stoppedAt: 2,
			version: DAEMON_VERSION,
			generation: DAEMON_GENERATION,
			servingEpoch: SERVING_EPOCH,
		};
		await writeDaemonOwner(agentDir, state);
		const status = await new TelegramDaemonController(settings(agentDir), {
			pidAlive: () => false,
		}).status();

		expect(status.health).toBe("stopped");
		expect(status.detail).toBe("stop cause: unknown");
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("official daemon status surfaces a persisted bounded stop cause", async () => {
	const agentDir = tempAgentDir();
	try {
		const state: DaemonState = {
			pid: process.pid,
			incarnation: "linux:100",
			ownerId: "owner",
			acquisitionId: "owner",
			ownershipPhase: "ready",
			tokenFingerprint: tokenFingerprint(BOT_TOKEN),
			chatId: "42",
			startedAt: 1,
			heartbeatAt: 1,
			stoppedAt: 2,
			stopCause: "reload",
			version: DAEMON_VERSION,
			generation: DAEMON_GENERATION,
			servingEpoch: SERVING_EPOCH,
		};
		await writeDaemonOwner(agentDir, state);
		const status = await new TelegramDaemonController(settings(agentDir), {
			pidAlive: () => false,
		}).status();

		expect(status.detail).toBe("stop cause: reload");
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test.each([
	["owner", { ownerId: "owner-b" }],
	["acquisition", { acquisitionId: "acquisition-b" }],
	["pid", { pid: process.pid + 1 }],
	["incarnation", { incarnation: "linux:4242" }],
] as const)("provisional retirement rejects a foreign %s and accepts the matching lock", async (_field, foreignIdentity) => {
	const agentDir = tempAgentDir();
	const incarnation = "linux:4241";
	try {
		const state: DaemonState = {
			pid: process.pid,
			incarnation,
			ownerId: "owner-a",
			acquisitionId: "owner-a",
			ownershipPhase: "provisional",
			tokenFingerprint: tokenFingerprint(BOT_TOKEN),
			chatId: "42",
			startedAt: 1,
			heartbeatAt: 1,
			version: DAEMON_VERSION,
			generation: DAEMON_GENERATION,
			servingEpoch: SERVING_EPOCH,
		};
		await writeDaemonOwner(agentDir, state);
		const paths = daemonPaths(agentDir);
		const originalState = await Bun.file(paths.state).text();
		const foreignLock = `${JSON.stringify({
			pid: state.pid,
			incarnation,
			ownerId: state.ownerId,
			acquisitionId: state.acquisitionId,
			startedAt: state.startedAt,
			...foreignIdentity,
		})}\n`;
		await Bun.write(paths.lock, foreignLock);

		const retirement = {
			settings: settings(agentDir),
			ownerId: state.ownerId,
			acquisitionId: state.acquisitionId,
			pid: state.pid,
			pidAlive: () => false,
			pidIncarnation: () => incarnation,
			now: () => 2,
		};
		const retired = await retireProvisionalDaemonOwnership(retirement);

		expect(retired).toBe(false);
		expect(await Bun.file(paths.lock).text()).toBe(foreignLock);
		expect(await Bun.file(paths.state).text()).toBe(originalState);

		// Retirement acquires its own transition lock. This positive control
		// proves the same setup reaches retirement rather than an early refusal.
		await writeDaemonOwner(agentDir, state);
		expect(await retireProvisionalDaemonOwnership(retirement)).toBe(true);
		expect(await readDaemonState(retirement.settings)).toMatchObject({
			ownershipPhase: "retired",
			stoppedAt: 2,
			stopCause: "startup_failed",
		});
		expect(fs.existsSync(paths.lock)).toBe(false);
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test.each([
	"stop",
	"reload",
	"signal",
	"idle_timeout",
	"stalled_signal",
] as const)("first stop cause %s survives orderly release", async cause => {
	const agentDir = tempAgentDir();
	const incarnation = "linux:4241";
	const expectedCause = cause === "stalled_signal" ? "signal" : cause;
	try {
		const state: DaemonState = {
			pid: process.pid,
			incarnation,
			ownerId: "owner",
			acquisitionId: "owner",
			ownershipPhase: "ready",
			tokenFingerprint: tokenFingerprint(BOT_TOKEN),
			chatId: "42",
			startedAt: 1,
			heartbeatAt: 1,
			version: DAEMON_VERSION,
			generation: DAEMON_GENERATION,
			servingEpoch: SERVING_EPOCH,
		};
		await writeDaemonOwner(agentDir, state);
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: state.ownerId,
			botToken: BOT_TOKEN,
			chatId: state.chatId,
			pid: process.pid,
			pidIncarnation: () => incarnation,
			botApi: { call: async () => ({ ok: true, result: [] }) },
			idleTimeoutMs: 0,
			...(cause === "stalled_signal"
				? {
						control: {
							shouldStop: async () => false,
							requestedAction: () => Promise.withResolvers<"reload" | "stop" | undefined>().promise,
						},
					}
				: {}),
		});

		if (cause !== "idle_timeout") {
			daemon.requestStop(expectedCause);
			daemon.requestStop("unexpected_exception");
			daemon.requestStop();
		}
		await daemon.run();

		const stopped = await readDaemonState(settings(agentDir));
		expect(stopped?.stopCause).toBe(expectedCause);
		expect(stopped?.stoppedAt).toBeDefined();
		expect(fs.existsSync(daemonPaths(agentDir).lock)).toBe(false);
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("controller reload action survives the SIGTERM wakeup and daemon release", async () => {
	const agentDir = tempAgentDir();
	const incarnation = "linux:4241";
	const now = Date.now();
	let currentChatId = "42";
	let signalSent = false;
	let predecessorCause: string | undefined;
	let pollEntered = false;
	const pollReady = Promise.withResolvers<void>();
	const baseSettings = settings(agentDir);
	const settingsForDaemon = new Proxy(baseSettings, {
		get(target, property) {
			if (property === "getNotificationSettingsSnapshot") {
				return () => {
					const snapshot = target.getNotificationSettingsSnapshot();
					return { ...snapshot, telegram: { ...snapshot.telegram, chatId: currentChatId } };
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as Settings;
	const state: DaemonState = {
		pid: process.pid,
		incarnation,
		ownerId: "owner",
		acquisitionId: "owner",
		ownershipPhase: "ready",
		tokenFingerprint: tokenFingerprint(BOT_TOKEN),
		chatId: "42",
		startedAt: now,
		heartbeatAt: now,
		version: DAEMON_VERSION,
		generation: DAEMON_GENERATION,
		servingEpoch: SERVING_EPOCH,
	};
	try {
		await writeDaemonOwner(agentDir, state);
		const daemon = new TelegramNotificationDaemon({
			settings: settingsForDaemon,
			ownerId: state.ownerId,
			botToken: BOT_TOKEN,
			chatId: state.chatId,
			pid: process.pid,
			pidIncarnation: () => incarnation,
			control: createDaemonControlHooks(settingsForDaemon),
			botApi: {
				call: async (method, _body, options) => {
					if (method !== "getUpdates") return { ok: true, result: [] };
					pollEntered = true;
					pollReady.resolve();
					await new Promise<never>((_resolve, reject) => {
						if (options?.signal?.aborted) {
							reject(Object.assign(new Error("poll aborted"), { name: "AbortError" }));
							return;
						}
						options?.signal?.addEventListener(
							"abort",
							() => reject(Object.assign(new Error("poll aborted"), { name: "AbortError" })),
							{ once: true },
						);
					});
				},
			},
		});
		const daemonRun = daemon.run();
		await pollReady.promise;

		const controller = new TelegramDaemonController(settingsForDaemon, {
			pidAlive: pid => {
				if (pid !== process.pid) return false;
				try {
					const persisted = JSON.parse(fs.readFileSync(daemonPaths(agentDir).state, "utf8")) as {
						stopCause?: string;
					};
					if (persisted.stopCause) predecessorCause = persisted.stopCause;
					return !signalSent || persisted.stopCause === undefined;
				} catch {
					return true;
				}
			},
			pidIncarnation: () => incarnation,
			processReference: () => ({
				incarnation,
				termination: "cooperative",
				signalRoot: () => {
					signalSent = true;
					currentChatId = "43";
					daemon.requestStop("signal");
				},
			}),
		});

		const result = await controller.reload({ gracefulTimeoutMs: 2_000, spawnIfStopped: false });
		await daemonRun;

		expect(pollEntered).toBe(true);
		expect(result.ok).toBe(false);
		expect(signalSent).toBe(true);
		expect(predecessorCause).toBe("reload");
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("strict replay admits only capability-bearing identity frames", async () => {
	// After #4336, topic admission follows config-derived eligibility.
	const scenarios = [
		{ enabled: false, expectedTopics: 1 },
		{ enabled: true, expectedTopics: 1 },
	] as const;
	for (const scenario of scenarios) {
		const agentDir = tempAgentDir();
		try {
			const { bot, calls } = topicAdmissionBot();
			const daemon = new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				botApi: bot,
				requireTelegramTopicEligibility: true,
			});
			await daemon.loadTopics();
			const routing = daemon.attachmentRoutingHarnessForTest();
			const attachment = notificationSubscription("replay-session");
			routing.attach(attachment);
			const session = daemon.sessions.get(attachment.sessionId);
			if (!session) throw new Error("Expected replay attachment session.");
			await daemon.handleSessionMessage(session, {
				type: "event_replay_result",
				id: session.replayId,
				ok: true,
				generation: 1,
				lastSeq: 1,
				events: [
					{
						seq: 1,
						payload: {
							type: "identity_header",
							sessionId: attachment.sessionId,
							repo: "replay-repo",
							branch: "main",
							telegramTopicsEnabled: scenario.enabled,
						},
					},
				],
			});
			expect(calls.filter(call => call.method === "createForumTopic")).toHaveLength(scenario.expectedTopics);
			expect(daemon.sessions.has(attachment.sessionId)).toBe(true);
		} finally {
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	}
});

test("awaiting input sends once to a topic under redact without buttons and is not re-sent from replay", async () => {
	const agentDir = tempAgentDir();
	try {
		const { bot, calls } = topicAdmissionBot();
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi: bot,
		});
		await daemon.loadTopics();
		const routing = daemon.attachmentRoutingHarnessForTest();
		const attachment = notificationSubscription("awaiting-session");
		routing.attach(attachment);
		const session = daemon.sessions.get(attachment.sessionId);
		if (!session) throw new Error("Expected routed attachment session.");
		await daemon.handleSessionMessage(session, {
			type: "event_replay_result",
			id: session.replayId,
			ok: true,
			generation: 1,
			lastSeq: 1,
			events: [{ seq: 1, payload: { type: "identity_header", sessionId: attachment.sessionId } }],
		});
		await daemon.handleSessionMessage(session, {
			type: "config_update",
			sessionId: attachment.sessionId,
			redact: true,
		});
		calls.length = 0;
		const awaiting = {
			type: "awaiting_input",
			sessionId: attachment.sessionId,
			toolCallId: "call-1",
			toolName: "bash",
			kind: "browser_auth",
		};
		await daemon.handleSessionMessage(session, awaiting);
		const messages = calls.filter(call => call.method === "sendMessage");
		expect(messages).toHaveLength(1);
		expect(messages[0]?.body).toMatchObject({
			message_thread_id: 555,
			text: "⏳ A running command is waiting for browser sign-in. Finish it on the host; the agent continues when the command does.",
		});
		expect(messages[0]?.body).not.toHaveProperty("reply_markup");
		calls.length = 0;
		const replacement = notificationSubscription(attachment.sessionId, 2);
		routing.attach(replacement);
		const resumed = daemon.sessions.get(replacement.sessionId);
		if (!resumed) throw new Error("Expected resumed attachment session.");
		// A reconnect replays the host event ring; the already-delivered notice
		// must not be rendered a second time.
		await daemon.handleSessionMessage(resumed, {
			type: "event_replay_result",
			id: resumed.replayId,
			ok: true,
			generation: 1,
			lastSeq: 2,
			events: [
				{ seq: 1, payload: { type: "identity_header", sessionId: attachment.sessionId } },
				{ seq: 2, payload: awaiting },
			],
		});
		expect(calls.filter(call => call.method === "sendMessage")).toHaveLength(0);
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("a closed session resumed by a new attachment rebinds a fresh topic while the closed attachment stays fenced", async () => {
	const agentDir = tempAgentDir();
	const daemon = (() => {
		const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
		let nextTopicId = 700;
		const botApi: BotApi = {
			call: async (method, body) => {
				calls.push({ method, body: body as Record<string, unknown> });
				if (method === "getChat") return { ok: true, result: { id: 42, type: "private" } };
				if (method === "createForumTopic") return { ok: true, result: { message_thread_id: ++nextTopicId } };
				if (method === "sendMessage") return { ok: true, result: { message_id: calls.length } };
				return { ok: true, result: true };
			},
		};
		return {
			calls,
			instance: new TelegramNotificationDaemon({
				settings: settings(agentDir),
				ownerId: "provider-owner",
				botToken: BOT_TOKEN,
				chatId: "42",
				botApi,
			}),
		};
	})();
	const { calls, instance } = daemon;
	const sent = (text: string) =>
		calls.filter(call => call.method === "sendMessage" && String(call.body.text).includes(text));
	try {
		await instance.loadTopics();
		const routing = instance.attachmentRoutingHarnessForTest();
		const sessionId = "resumed-after-close";
		// The resumed process is a new host registration: Router publishes it as a
		// new subscription with its own SDK event generation.
		const closing = notificationSubscription(sessionId, 1, "router:first-process");
		routing.attach(closing);
		const closed = instance.sessions.get(sessionId);
		if (!closed) throw new Error("Expected the first routed attachment session.");
		await instance.handleSessionMessage(closed, {
			type: "event_replay_result",
			id: closed.replayId,
			ok: true,
			generation: 1,
			lastSeq: 1,
			events: [{ seq: 1, payload: { type: "identity_header", sessionId } }],
		});
		await instance.handleSessionMessage(closed, {
			type: "turn_stream",
			sessionId,
			phase: "finalized",
			text: "before close",
		});
		const firstTopic = sent("before close")[0]?.body.message_thread_id;
		expect(firstTopic).toBe(701);

		await instance.handleSessionMessage(closed, { type: "session_closed", sessionId });
		expect(instance.sessions.has(sessionId)).toBe(false);
		await expect(
			instance.handleSessionMessage(closed, {
				type: "turn_stream",
				sessionId,
				phase: "finalized",
				text: "late frame from the closed process",
			}),
		).rejects.toThrow("trusted attachment lease is stale");
		expect(sent("late frame from the closed process")).toHaveLength(0);

		const resumed = notificationSubscription(sessionId, 2, "router:resumed-process");
		routing.attach(resumed);
		const successor = instance.sessions.get(sessionId);
		if (!successor || successor === closed) throw new Error("Expected the resumed attachment session.");
		await instance.handleSessionMessage(successor, {
			type: "event_replay_result",
			id: successor.replayId,
			ok: true,
			generation: 2,
			lastSeq: 1,
			events: [{ seq: 1, payload: { type: "identity_header", sessionId } }],
		});
		expect(instance.sessions.get(sessionId)).toBe(successor);
		expect(resumed.isActive()).toBe(true);
		await instance.handleSessionMessage(successor, {
			type: "turn_stream",
			sessionId,
			phase: "finalized",
			text: "after resume",
		});
		const resumedMessages = sent("after resume");
		expect(resumedMessages).toHaveLength(1);
		expect(resumedMessages[0]?.body.message_thread_id).toBe(702);

		await expect(
			instance.handleSessionMessage(closed, {
				type: "turn_stream",
				sessionId,
				phase: "finalized",
				text: "second late frame from the closed process",
			}),
		).rejects.toThrow("trusted attachment lease is stale");
		expect(sent("second late frame from the closed process")).toHaveLength(0);
	} finally {
		instance.requestStop();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("a refused replay recovery leaves a diagnostic instead of dropping the attachment silently", async () => {
	const agentDir = tempAgentDir();
	const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
	const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: topicAdmissionBot().bot,
		installationHostId: "provider-owner",
	});
	try {
		fs.mkdirSync(path.dirname(statePath), { recursive: true });
		fs.writeFileSync(
			statePath,
			`${JSON.stringify({
				version: 2,
				installationHostId: "provider-owner",
				topics: {
					"other-chat": {
						topicId: "100",
						topicOrigin: "daemon_created",
						sessionUuid: "other-chat-topic",
						identitySent: true,
						createdAt: 1,
						authorityState: "active",
						chatId: "99",
					},
				},
			})}\n`,
		);
		await daemon.loadTopics();
		const attachment = notificationSubscription("other-chat");
		daemon.attachmentRoutingHarnessForTest().attach(attachment);
		const session = daemon.sessions.get(attachment.sessionId);
		if (!session) throw new Error("Expected routed attachment session.");
		// Identity-less replay cannot resume a topic bound to another chat.
		await daemon.handleSessionMessage(session, {
			type: "event_replay_result",
			id: session.replayId,
			ok: true,
			generation: 1,
			lastSeq: 0,
			events: [],
		});
		expect(attachment.isActive()).toBe(false);
		expect(daemon.sessions.has(attachment.sessionId)).toBe(false);
		expect(warn.mock.calls.map(call => String(call[0]))).toContainEqual(
			expect.stringContaining("Telegram refused attachment recovery for session other-chat: no admissible identity"),
		);
	} finally {
		warn.mockRestore();
		daemon.requestStop();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("awaiting input refuses flat fallback into a non-private chat", async () => {
	const agentDir = tempAgentDir();
	try {
		const calls: string[] = [];
		const botApi: BotApi = {
			call: async method => {
				calls.push(method);
				if (method === "getChat") return { ok: true, result: { id: 42, type: "supergroup" } };
				return { ok: true, result: true };
			},
		};
		const daemon = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi,
		});
		const routing = daemon.attachmentRoutingHarnessForTest();
		const attachment = notificationSubscription("awaiting-flat-session");
		routing.attach(attachment);
		const session = daemon.sessions.get(attachment.sessionId);
		if (!session) throw new Error("Expected routed attachment session.");
		session.replayPending = false;
		await daemon.handleSessionMessage(session, {
			type: "awaiting_input",
			sessionId: attachment.sessionId,
			toolCallId: "call-1",
			toolName: "bash",
			kind: "device_code",
		});
		expect(calls).not.toContain("sendMessage");
	} finally {
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("attachment handshake resumes a stored replay cursor only within its host generation", async () => {
	const agentDir = tempAgentDir();
	const now = Date.now();
	const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: topicAdmissionBot().bot,
		installationHostId: "provider-owner",
	});
	try {
		fs.mkdirSync(path.dirname(statePath), { recursive: true });
		fs.writeFileSync(
			statePath,
			`${JSON.stringify({
				version: 2,
				installationHostId: "provider-owner",
				topics: {
					"cursor-session": {
						topicId: "100",
						topicOrigin: "daemon_created",
						sessionUuid: "cursor-topic",
						identitySent: true,
						createdAt: now,
						authorityState: "active",
						chatId: "42",
						leaseOwner: "provider-owner",
						leaseHeartbeatAt: now,
						leaseExpiresAt: now + 60_000,
						replayGeneration: 5_000,
						replaySeq: 726,
					},
				},
			})}\n`,
		);
		await daemon.loadTopics();
		const routing = daemon.attachmentRoutingHarnessForTest();
		const replayRequest = async (generation: number) => {
			const sent: Record<string, unknown>[] = [];
			const subscription = {
				...notificationSubscription("cursor-session", generation),
				send: (frame: Record<string, unknown>) => {
					sent.push(frame);
				},
			};
			routing.attach(subscription);
			await routing.ready(subscription);
			return sent.find(frame => frame.type === "event_replay");
		};
		// A reconnect to the same host continues after the durably consumed event.
		expect(await replayRequest(5_000)).toMatchObject({ sinceGeneration: 5_000, sinceSeq: 726 });
		// A resumed session's host restarted its sequence in a new generation; the
		// previous host's position must not be replayed against it.
		expect(await replayRequest(9_000)).toMatchObject({ sinceGeneration: 9_000, sinceSeq: 0 });
	} finally {
		daemon.requestStop();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

test("a restarted host's events are not suppressed by the previous host's publication receipts", async () => {
	const agentDir = tempAgentDir();
	const { bot, calls } = topicAdmissionBot();
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: bot,
	});
	const sessionId = "restarted-host-session";
	const hosts: SessionSdkHost[] = [];
	// Each process hosts the session with a fresh SDK event stream, exactly as
	// `gjc --resume` does after the previous process exited, and takes its
	// generation from the production per-session authority.
	const startHost = async (question: string): Promise<SessionSdkHost> => {
		const host = new SessionSdkHost({
			sessionId,
			stateRoot: path.join(agentDir, "state"),
			token: "token",
			allocateEventGeneration: (id, floor) => allocateSessionEventGeneration(agentDir, id, floor),
			sendFrame: () => "written",
			onFrame: () => () => {},
		});
		hosts.push(host);
		await host.start();
		host.emitEvent({ kind: "identity_header", payload: { type: "identity_header", sessionId } });
		host.emitEvent({
			kind: "action_needed",
			payload: { type: "action_needed", id: "ask-1", kind: "ask", sessionId, question, options: ["Yes", "No"] },
		});
		return host;
	};
	const replayInto = async (host: SessionSdkHost, subscriptionId: string): Promise<void> => {
		const subscription = notificationSubscription(sessionId, host.generation, subscriptionId);
		daemon.attachmentRoutingHarnessForTest().attach(subscription);
		const session = daemon.sessions.get(sessionId);
		if (!session) throw new Error("Expected routed attachment session.");
		await daemon.handleSessionMessage(session, {
			type: "event_replay_result",
			id: session.replayId,
			ok: true,
			generation: host.generation,
			lastSeq: host.events.sequence,
			events: host.events.replay(0).events,
		});
	};
	const asked = (question: string) =>
		calls.filter(
			call =>
				(call.method === "sendMessage" || call.method === "sendRichMessage") &&
				JSON.stringify(call.body).includes(question),
		).length;
	try {
		await daemon.loadTopics();
		const first = await startHost("first process question");
		await replayInto(first, "router:first");
		expect(asked("first process question")).toBe(1);
		await first.stop();

		const resumed = await startHost("resumed process question");
		await replayInto(resumed, "router:resumed");
		expect(asked("resumed process question")).toBe(1);

		// A second attachment to the same host replays the same publications.
		await replayInto(resumed, "router:resumed-reattach");
		expect(asked("resumed process question")).toBe(1);
		expect(asked("first process question")).toBe(1);
	} finally {
		for (const host of hosts) await host.stop();
		daemon.requestStop();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

// The bus host bounds a replay to the directed-frame ceiling and concedes the
// dropped prefix as a sequence gap (#7564). Telegram admits the retained suffix
// instead of ending the attachment (#7582).
test("an oversized host replay is admitted across its size gap", async () => {
	const agentDir = tempAgentDir();
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: topicAdmissionBot().bot,
	});
	const routing = daemon.attachmentRoutingHarnessForTest();
	const hosts: SessionSdkHost[] = [];
	// 40,000 Hangul syllables are 120,000 UTF-8 bytes; twelve of them exceed the ceiling.
	type ReplayHost = {
		sessionId: string;
		host: SessionSdkHost;
		receive: (connectionId: string, frame: Record<string, unknown>) => void;
		delivered: Record<string, unknown>[];
	};
	// Each scenario uses its own session so a stored replay cursor never carries over.
	const startHost = async (
		sessionId: string,
		finalText: string,
		directedFrameCeilingBytes?: null,
	): Promise<ReplayHost> => {
		let receive!: (connectionId: string, frame: Record<string, unknown>) => void;
		const delivered: Record<string, unknown>[] = [];
		const host = new SessionSdkHost({
			sessionId,
			stateRoot: path.join(agentDir, "state", String(hosts.length)),
			token: "token",
			...(directedFrameCeilingBytes === undefined ? {} : { directedFrameCeilingBytes }),
			sendFrame: (_connectionId, frame) => {
				// The bus `sendTo` throws on a directed frame over the native ceiling.
				if (Buffer.byteLength(JSON.stringify(frame)) > RESPONSE_CEILING_BYTES)
					throw new Error("sdk directed delivery rejected: cause=oversized_frame");
				delivered.push(frame);
				return "written";
			},
			onFrame: handler => {
				receive = handler;
				return () => {};
			},
		});
		hosts.push(host);
		await host.start();
		host.emitEvent({ kind: "identity_header", payload: { type: "identity_header", sessionId } });
		for (let turn = 0; turn < 12; turn++)
			host.emitEvent({ kind: "agent_end", payload: { type: "agent_end", finalText } });
		return { sessionId, host, receive, delivered };
	};
	// Attach the way the Router does and forward Telegram's own replay request to the host.
	const replayThrough = async (started: ReplayHost) => {
		const { sessionId } = started;
		const sent: Record<string, unknown>[] = [];
		const cancelReasons: Array<string | undefined> = [];
		const base = notificationSubscription(sessionId, started.host.generation);
		const subscription = {
			...base,
			send: (frame: Record<string, unknown>) => {
				sent.push(frame);
			},
			cancel: (reason?: string) => {
				cancelReasons.push(reason);
				base.cancel();
			},
		};
		routing.attach(subscription);
		await routing.ready(subscription);
		const request = sent.find(frame => frame.type === "event_replay");
		const session = daemon.sessions.get(sessionId);
		if (!request || !session) throw new Error("Expected a pending replay attachment.");
		expect(request).toMatchObject({ sinceSeq: 0, id: session.replayId });
		const before = started.delivered.length;
		started.receive("telegram", request);
		await Bun.sleep(0);
		// Everything the host delivers on the connection reaches Telegram, error frames included.
		const responses = started.delivered.slice(before);
		for (const frame of responses) await daemon.handleSessionMessage(session, frame);
		const result = responses.find(frame => frame.type === "event_replay_result");
		return { session, result, responses, cancelReasons };
	};
	try {
		await daemon.loadTopics();

		// A gapless replay under the ceiling is admitted.
		const small = await replayThrough(await startHost("replay-small", "short"));
		expect(small.result?.gap).toBeUndefined();
		expect(small.session.replayPending).toBe(false);
		expect(small.cancelReasons).toEqual([]);
		expect(daemon.sessions.get("replay-small")).toBe(small.session);

		// Unbounded, the writer refuses the replay; Telegram gets only an error and keeps waiting.
		const unbounded = await replayThrough(await startHost("replay-unbounded", "가".repeat(40_000), null));
		expect(unbounded.result).toBeUndefined();
		expect(unbounded.responses).toMatchObject([{ type: "reverse_response", ok: false }]);
		expect(unbounded.session.replayPending).toBe(true);
		expect(unbounded.cancelReasons).toEqual([]);
		expect(daemon.sessions.get("replay-unbounded")).toBe(unbounded.session);

		// Bounded by default, the replay arrives with a size gap that conceded the
		// identity header. The unbound endpoint bootstraps from the retained suffix.
		const bounded = await replayThrough(await startHost("replay-bounded", "가".repeat(40_000)));
		expect(bounded.result?.gap).toMatchObject({ kind: "sequence_gap", fromSeq: 1 });
		const boundedEvents = bounded.result?.events as Array<{ kind?: unknown }>;
		expect(boundedEvents.some(event => event.kind === "agent_end")).toBe(true);
		expect(boundedEvents.some(event => event.kind === "identity_header")).toBe(false);
		expect(bounded.session.replayPending).toBe(false);
		expect(bounded.cancelReasons).toEqual([]);
		expect(daemon.sessions.get("replay-bounded")).toBe(bounded.session);
	} finally {
		for (const host of hosts) await host.stop();
		daemon.requestStop();
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
});

// #7582: Telegram's durable replay cursor only advances on admission, so a
// session whose host ring retained-out more than 256 events while it was
// attached answers the next re-attach with a retention gap. The harness below
// forwards Telegram's own replay request to a real host ring and returns the
// host's answer to the daemon, exactly as Router delivery does.
type GapHarnessAttachment = {
	session: AttachmentSession;
	request: Record<string, unknown>;
	result: Record<string, unknown>;
	cancelReasons: Array<string | undefined>;
};
async function attachThroughHost(
	daemon: TelegramNotificationDaemon,
	host: SessionSdkHost,
	sessionId: string,
	subscriptionId: string,
	receive: (connectionId: string, frame: Record<string, unknown>) => void,
	delivered: Record<string, unknown>[],
): Promise<GapHarnessAttachment> {
	const routing = daemon.attachmentRoutingHarnessForTest();
	const sent: Record<string, unknown>[] = [];
	const cancelReasons: Array<string | undefined> = [];
	const base = notificationSubscription(sessionId, host.generation, subscriptionId);
	const subscription = {
		...base,
		send: (frame: Record<string, unknown>) => {
			sent.push(frame);
		},
		cancel: (reason?: string) => {
			cancelReasons.push(reason);
			base.cancel();
		},
	};
	routing.attach(subscription);
	await routing.ready(subscription);
	const request = sent.find(frame => frame.type === "event_replay");
	const session = daemon.sessions.get(sessionId);
	if (!request || !session) throw new Error("Expected a pending replay attachment.");
	const before = delivered.length;
	receive("telegram", request);
	await Bun.sleep(0);
	const result = delivered.slice(before).find(frame => frame.type === "event_replay_result");
	if (!result) throw new Error("Expected the host to answer the replay request.");
	await daemon.handleSessionMessage(session, result);
	return { session, request, result, cancelReasons };
}

async function startGapHost(agentDir: string, sessionId: string) {
	let receive!: (connectionId: string, frame: Record<string, unknown>) => void;
	const delivered: Record<string, unknown>[] = [];
	const host = new SessionSdkHost({
		sessionId,
		stateRoot: path.join(agentDir, "state", sessionId),
		token: "token",
		sendFrame: (_connectionId, frame) => {
			delivered.push(frame);
			return "written";
		},
		onFrame: handler => {
			receive = handler;
			return () => {};
		},
	});
	await host.start();
	return {
		host,
		delivered,
		receive: (connectionId: string, frame: Record<string, unknown>) => receive(connectionId, frame),
	};
}

async function attachThroughHostPumpingReplays(
	daemon: TelegramNotificationDaemon,
	host: SessionSdkHost,
	sessionId: string,
	subscriptionId: string,
	receive: (connectionId: string, frame: Record<string, unknown>) => void,
	delivered: Record<string, unknown>[],
): Promise<{ session: AttachmentSession; sent: Record<string, unknown>[]; cancelReasons: Array<string | undefined> }> {
	const routing = daemon.attachmentRoutingHarnessForTest();
	const sent: Record<string, unknown>[] = [];
	const cancelReasons: Array<string | undefined> = [];
	const base = notificationSubscription(sessionId, host.generation, subscriptionId);
	const subscription = {
		...base,
		send: (frame: Record<string, unknown>) => {
			sent.push(frame);
		},
		cancel: (reason?: string) => {
			cancelReasons.push(reason);
			base.cancel();
		},
	};
	routing.attach(subscription);
	const session = daemon.sessions.get(sessionId);
	if (!session) throw new Error("Expected a routed attachment session.");
	await routing.ready(subscription);
	let index = 0;
	let rounds = 0;
	while (index < sent.length && rounds < 8) {
		rounds += 1;
		while (index < sent.length) {
			const frame = sent[index++]!;
			if (frame.type !== "event_replay") continue;
			const before = delivered.length;
			receive("telegram", frame);
			for (let attempt = 0; attempt < 20; attempt++) {
				await Bun.sleep(0);
				if (delivered.slice(before).some(result => result.type === "event_replay_result" && result.id === frame.id))
					break;
			}
			const result = delivered
				.slice(before)
				.find(result => result.type === "event_replay_result" && result.id === frame.id);
			if (!result) throw new Error("Expected the host to answer the replay request.");
			await daemon.handleSessionMessage(session, result);
		}
	}
	return { session, sent, cancelReasons };
}

async function mutatePersistedTopicsState(
	agentDir: string,
	mutate: (state: { topics: Record<string, Record<string, unknown>> }) => void,
): Promise<void> {
	const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
	const state = (await Bun.file(statePath).json()) as { topics: Record<string, Record<string, unknown>> };
	mutate(state);
	await Bun.write(statePath, `${JSON.stringify(state)}\n`);
}

async function persistedTopic(agentDir: string, sessionId: string): Promise<Record<string, unknown> | undefined> {
	const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
	const file = Bun.file(statePath);
	if (!(await file.exists())) return undefined;
	const content = await file.text();
	const state = JSON.parse(content) as { topics?: Record<string, Record<string, unknown>> };
	return state.topics?.[sessionId];
}

const gapAsk = (sessionId: string, id: string, question: string) => ({
	kind: "action_needed",
	payload: { type: "action_needed", id, kind: "ask", sessionId, question, options: ["Yes", "No"] },
});

test("a retention gap accumulated while attached is admitted and the next attach resumes from the advanced cursor", async () => {
	const agentDir = tempAgentDir();
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: topicAdmissionBot().bot,
	});
	const sessionId = "retention-gap-session";
	const { host, delivered, receive } = await startGapHost(agentDir, sessionId);
	try {
		await daemon.loadTopics();
		host.emitEvent({ kind: "identity_header", payload: { type: "identity_header", sessionId } });
		const first = await attachThroughHost(daemon, host, sessionId, "router:first", receive, delivered);
		expect(first.request).toMatchObject({ sinceSeq: 0 });
		expect(first.result.gap).toBeUndefined();
		expect(first.session.replayPending).toBe(false);
		const firstCursor = first.result.lastSeq as number;

		// More than the 256-event ring accumulates past the durable cursor. Each
		// idle re-asserts the identity header, as the notifications extension does.
		for (let turn = 0; turn < 150; turn++) {
			host.emitEvent({ kind: "agent_end", payload: { type: "agent_end", finalText: `turn ${turn}` } });
			host.emitEvent({ kind: "identity_header", payload: { type: "identity_header", sessionId } });
		}

		const second = await attachThroughHost(daemon, host, sessionId, "router:second", receive, delivered);
		expect(second.request).toMatchObject({ sinceGeneration: host.generation, sinceSeq: firstCursor });
		expect(second.result.gap).toMatchObject({ kind: "sequence_gap", fromSeq: firstCursor + 1 });
		expect(second.cancelReasons).toEqual([]);
		expect(second.session.replayPending).toBe(false);
		expect(daemon.sessions.get(sessionId)).toBe(second.session);
		expect(await persistedTopic(agentDir, sessionId)).toMatchObject({
			replayGeneration: host.generation,
			replaySeq: second.result.lastSeq,
		});

		// The admitted gap moved the durable cursor, so the next attach is gapless.
		host.emitEvent({ kind: "agent_end", payload: { type: "agent_end", finalText: "after" } });
		host.emitEvent({ kind: "identity_header", payload: { type: "identity_header", sessionId } });
		const third = await attachThroughHost(daemon, host, sessionId, "router:third", receive, delivered);
		expect(third.request).toMatchObject({ sinceSeq: second.result.lastSeq });
		expect(third.result.gap).toBeUndefined();
		expect(third.cancelReasons).toEqual([]);
		expect(third.session.replayPending).toBe(false);
	} finally {
		await host.stop();
		daemon.requestStop();
		await fs.promises.rm(agentDir, { recursive: true, force: true });
	}
});

test("a gapped replay that conceded the identity header still fails closed on an endpoint it cannot resume or bootstrap", async () => {
	const agentDir = tempAgentDir();
	const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: topicAdmissionBot().bot,
		installationHostId: "provider-owner",
	});
	try {
		// The session's durable topic lives in another chat: this transport is
		// neither the exact owner (resume) nor an unbound endpoint (bootstrap).
		await Bun.write(
			statePath,
			`${JSON.stringify({
				version: 2,
				installationHostId: "provider-owner",
				topics: {
					"gap-other-chat": {
						topicId: "100",
						topicOrigin: "daemon_created",
						sessionUuid: "gap-other-chat-topic",
						identitySent: true,
						createdAt: 1,
						authorityState: "active",
						chatId: "99",
					},
				},
			})}\n`,
		);
		await daemon.loadTopics();
		const cancelReasons: Array<string | undefined> = [];
		const base = notificationSubscription("gap-other-chat");
		const attachment = {
			...base,
			cancel: (reason?: string) => {
				cancelReasons.push(reason);
				base.cancel();
			},
		};
		daemon.attachmentRoutingHarnessForTest().attach(attachment);
		const session = daemon.sessions.get(attachment.sessionId);
		if (!session) throw new Error("Expected routed attachment session.");
		await daemon.handleSessionMessage(session, {
			type: "event_replay_result",
			id: session.replayId,
			ok: true,
			generation: 1,
			lastSeq: 400,
			gap: { kind: "sequence_gap", fromSeq: 1, toSeq: 144, resyncQueries: ["Q01", "Q02", "Q03"] },
			events: [{ seq: 145, payload: { type: "agent_end", finalText: "retained" } }],
		});
		expect(cancelReasons).toEqual(["invalid_replay"]);
		expect(daemon.sessions.has(attachment.sessionId)).toBe(false);
		expect((await persistedTopic(agentDir, attachment.sessionId))?.replaySeq).toBeUndefined();
	} finally {
		daemon.requestStop();
		await fs.promises.rm(agentDir, { recursive: true, force: true });
	}
});

test("an identity conflict in a gapped replay rejects while the same gap with one identity is admitted", async () => {
	const agentDir = tempAgentDir();
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: topicAdmissionBot().bot,
	});
	const replay = async (sessionId: string, identities: string[]) => {
		const cancelReasons: Array<string | undefined> = [];
		const base = notificationSubscription(sessionId);
		const attachment = {
			...base,
			cancel: (reason?: string) => {
				cancelReasons.push(reason);
				base.cancel();
			},
		};
		daemon.attachmentRoutingHarnessForTest().attach(attachment);
		const session = daemon.sessions.get(sessionId);
		if (!session) throw new Error("Expected routed attachment session.");
		await daemon.handleSessionMessage(session, {
			type: "event_replay_result",
			id: session.replayId,
			ok: true,
			generation: 1,
			lastSeq: 152,
			gap: { kind: "sequence_gap", fromSeq: 1, toSeq: 150, resyncQueries: ["Q01", "Q02", "Q03"] },
			events: identities.map((identity, index) => ({
				seq: 151 + index,
				payload: { type: "identity_header", sessionId: identity },
			})),
		});
		return { session, cancelReasons };
	};
	try {
		await daemon.loadTopics();
		const admitted = await replay("gap-single-identity", ["gap-single-identity"]);
		expect(admitted.cancelReasons).toEqual([]);
		expect(admitted.session.replayPending).toBe(false);
		expect(daemon.sessions.get("gap-single-identity")).toBe(admitted.session);

		const conflicted = await replay("gap-conflict", ["gap-conflict", "someone-else"]);
		expect(conflicted.cancelReasons).toEqual(["invalid_replay"]);
		expect(daemon.sessions.has("gap-conflict")).toBe(false);
		expect(await persistedTopic(agentDir, "gap-single-identity")).toMatchObject({ replaySeq: 152 });
		expect(await persistedTopic(agentDir, "gap-conflict")).toBeUndefined();
		expect(await persistedTopic(agentDir, "someone-else")).toBeUndefined();
	} finally {
		daemon.requestStop();
		await fs.promises.rm(agentDir, { recursive: true, force: true });
	}
});

test("an action_needed whose request fell inside an admitted gap is not re-surfaced as live", async () => {
	const agentDir = tempAgentDir();
	const { bot, calls } = topicAdmissionBot();
	const daemon = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: bot,
	});
	const sessionId = "gap-action-session";
	const { host, delivered, receive } = await startGapHost(agentDir, sessionId);
	const asked = (question: string) =>
		calls.filter(
			call =>
				(call.method === "sendMessage" || call.method === "sendRichMessage") &&
				JSON.stringify(call.body).includes(question),
		).length;
	try {
		await daemon.loadTopics();
		host.emitEvent({ kind: "identity_header", payload: { type: "identity_header", sessionId } });
		host.emitEvent(gapAsk(sessionId, "ask-conceded", "conceded question"));
		for (let turn = 0; turn < 300; turn++)
			host.emitEvent({ kind: "agent_end", payload: { type: "agent_end", finalText: `turn ${turn}` } });
		host.emitEvent(gapAsk(sessionId, "ask-retained", "retained question"));

		const attached = await attachThroughHost(daemon, host, sessionId, "router:gap-action", receive, delivered);
		expect(attached.result.gap).toMatchObject({ kind: "sequence_gap", fromSeq: 1 });
		const events = attached.result.events as Array<{ payload?: { id?: unknown } }>;
		expect(events.some(event => event.payload?.id === "ask-conceded")).toBe(false);
		expect(attached.cancelReasons).toEqual([]);
		expect(attached.session.replayPending).toBe(false);
		// Only the retained suffix reconstructs pending actions.
		expect(asked("retained question")).toBe(1);
		expect(attached.session.pending.has("ask-retained")).toBe(true);
		expect(asked("conceded question")).toBe(0);
		expect(attached.session.pending.has("ask-conceded")).toBe(false);
	} finally {
		await host.stop();
		daemon.requestStop();
		await fs.promises.rm(agentDir, { recursive: true, force: true });
	}
});

test("an idle session admitted past the grace re-attaches to its existing topic after a daemon restart", async () => {
	const agentDir = tempAgentDir();
	const { bot, calls } = topicAdmissionBot();
	const sessionId = "idle-expired-grace-session";
	const first = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: bot,
		installationHostId: "provider-owner",
	});
	const { host, delivered, receive } = await startGapHost(agentDir, sessionId);
	try {
		await first.loadTopics();
		host.emitEvent({
			kind: "identity_header",
			payload: { type: "identity_header", sessionId, telegramTopicsEnabled: true },
		});
		const initial = await attachThroughHostPumpingReplays(
			first,
			host,
			sessionId,
			"router:idle-first",
			receive,
			delivered,
		);
		expect(initial.cancelReasons).toEqual([]);
		expect(initial.session.replayPending).toBe(false);
		const topicBefore = await persistedTopic(agentDir, sessionId);
		expect(topicBefore?.topicId).toBe("555");
		const cursorGeneration = topicBefore?.replayGeneration as number;
		const cursorSeq = topicBefore?.replaySeq as number;
		expect(cursorSeq).toBeGreaterThan(0);
		expect(calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
		first.requestStop();

		await mutatePersistedTopicsState(agentDir, state => {
			const topic = state.topics[sessionId]!;
			topic.authorityState = "disconnect_grace";
			topic.orphanedAt = 1;
			topic.disconnectGraceExpiresAt = 1;
		});
		const secondBot = topicAdmissionBot();
		const second = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi: secondBot.bot,
			installationHostId: "provider-owner",
		});
		try {
			await second.loadTopics();
			const attached = await attachThroughHostPumpingReplays(
				second,
				host,
				sessionId,
				"router:idle-second",
				receive,
				delivered,
			);
			expect(attached.cancelReasons).toEqual([]);
			expect(attached.session.replayPending).toBe(false);
			expect(second.sessions.get(sessionId)).toBe(attached.session);
			const replayRequests = attached.sent.filter(frame => frame.type === "event_replay");
			expect(replayRequests).toHaveLength(2);
			expect(replayRequests[0]).toMatchObject({ sinceGeneration: cursorGeneration, sinceSeq: cursorSeq });
			expect(replayRequests[1]).toMatchObject({ sinceGeneration: cursorGeneration, sinceSeq: 0 });
			const topicAfter = await persistedTopic(agentDir, sessionId);
			expect(topicAfter?.topicId).toBe("555");
			expect(topicAfter?.authorityState).toBe("active");
			expect(secondBot.calls.filter(call => call.method === "createForumTopic")).toEqual([]);
		} finally {
			second.requestStop();
		}
	} finally {
		await host.stop();
		first.requestStop();
		await fs.promises.rm(agentDir, { recursive: true, force: true });
	}
});

test("expired-grace identity replay restores an unresolved ask covered by the persisted cursor", async () => {
	const agentDir = tempAgentDir();
	const firstBot = topicAdmissionBot();
	const withRichReceipt = (fixture: { bot: BotApi; calls: Array<{ method: string; body: unknown }> }): BotApi => ({
		call: async (method, body, callOpts) => {
			const result = await fixture.bot.call(method, body, callOpts);
			if (
				method === "sendRichMessage" &&
				result &&
				typeof result === "object" &&
				(result as { ok?: unknown }).ok === true
			)
				return { ok: true, result: { message_id: fixture.calls.length } };
			return result;
		},
	});
	const sessionId = "expired-grace-ask-session";
	const first = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: withRichReceipt(firstBot),
		installationHostId: "provider-owner",
	});
	const { host, delivered, receive } = await startGapHost(agentDir, sessionId);
	try {
		await first.loadTopics();
		host.emitEvent({
			kind: "identity_header",
			payload: { type: "identity_header", sessionId, telegramTopicsEnabled: true },
		});
		host.emitEvent(gapAsk(sessionId, "ask-expired-grace", "still waiting?"));
		const initial = await attachThroughHostPumpingReplays(
			first,
			host,
			sessionId,
			"router:ask-first",
			receive,
			delivered,
		);
		expect(initial.cancelReasons).toEqual([]);
		expect(initial.session.replayPending).toBe(false);
		expect(initial.session.pending.has("ask-expired-grace")).toBe(true);
		expect(
			firstBot.calls.filter(
				call =>
					(call.method === "sendMessage" || call.method === "sendRichMessage") &&
					JSON.stringify(call.body).includes("still waiting?"),
			),
		).toHaveLength(1);
		const before = await persistedTopic(agentDir, sessionId);
		const cursorGeneration = before?.replayGeneration as number;
		const cursorSeq = before?.replaySeq as number;
		expect(cursorSeq).toBeGreaterThanOrEqual(2);
		first.requestStop();

		await mutatePersistedTopicsState(agentDir, state => {
			const topic = state.topics[sessionId]!;
			topic.authorityState = "disconnect_grace";
			topic.orphanedAt = 1;
			topic.disconnectGraceExpiresAt = 1;
		});
		const secondBot = topicAdmissionBot();
		const second = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi: withRichReceipt(secondBot),
			installationHostId: "provider-owner",
		});
		try {
			await second.loadTopics();
			await second.publicationReceiptHarnessForTest().loadPresentationState();
			const attached = await attachThroughHostPumpingReplays(
				second,
				host,
				sessionId,
				"router:ask-second",
				receive,
				delivered,
			);
			expect(attached.cancelReasons).toEqual([]);
			expect(attached.session.replayPending).toBe(false);
			expect(second.sessions.get(sessionId)).toBe(attached.session);
			const replayRequests = attached.sent.filter(frame => frame.type === "event_replay");
			expect(replayRequests).toHaveLength(2);
			expect(replayRequests[0]).toMatchObject({ sinceGeneration: cursorGeneration, sinceSeq: cursorSeq });
			expect(replayRequests[1]).toMatchObject({ sinceGeneration: cursorGeneration, sinceSeq: 0 });
			expect(attached.session.pending.get("ask-expired-grace")).toEqual({
				sessionId,
				actionId: "ask-expired-grace",
			});
			expect(
				secondBot.calls.filter(
					call =>
						(call.method === "sendMessage" || call.method === "sendRichMessage") &&
						JSON.stringify(call.body).includes("still waiting?"),
				),
			).toHaveLength(0);
			const topicAfter = await persistedTopic(agentDir, sessionId);
			expect(topicAfter?.authorityState).toBe("active");
		} finally {
			second.requestStop();
		}
	} finally {
		await host.stop();
		first.requestStop();
		await fs.promises.rm(agentDir, { recursive: true, force: true });
	}
});

test.each([
	"foreign lease",
	"different chat",
	"duplicate topic id",
])("expired grace re-attach refuses a topic with %s", async condition => {
	const agentDir = tempAgentDir();
	const { bot } = topicAdmissionBot();
	const sessionId = `expired-grace-fence-${condition.replaceAll(" ", "-")}`;
	const first = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: bot,
		installationHostId: "provider-owner",
	});
	const { host, delivered, receive } = await startGapHost(agentDir, sessionId);
	try {
		await first.loadTopics();
		host.emitEvent({
			kind: "identity_header",
			payload: { type: "identity_header", sessionId, telegramTopicsEnabled: true },
		});
		const initial = await attachThroughHostPumpingReplays(
			first,
			host,
			sessionId,
			`router:fence-first-${condition}`,
			receive,
			delivered,
		);
		expect(initial.session.replayPending).toBe(false);
		first.requestStop();

		const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
		await mutatePersistedTopicsState(agentDir, state => {
			const topic = state.topics[sessionId]!;
			topic.authorityState = "disconnect_grace";
			topic.orphanedAt = 1;
			topic.disconnectGraceExpiresAt = 1;
			if (condition === "foreign lease") {
				topic.leaseOwner = "foreign";
				topic.leaseExpiresAt = Date.now() + 600_000;
			}
			if (condition === "different chat") {
				topic.chatId = "99";
				topic.telegramBinding = { chatId: "99", transport: "telegram" };
			}
			if (condition === "duplicate topic id") {
				const duplicate: Record<string, unknown> = {
					...topic,
					authorityState: "active",
					sessionUuid: crypto.randomUUID(),
				};
				delete duplicate.disconnectGraceExpiresAt;
				delete duplicate.orphanedAt;
				state.topics.other = duplicate;
			}
		});
		const before = await Bun.file(statePath).text();
		const secondBot = topicAdmissionBot();
		const second = new TelegramNotificationDaemon({
			settings: settings(agentDir),
			ownerId: "provider-owner",
			botToken: BOT_TOKEN,
			chatId: "42",
			botApi: secondBot.bot,
			installationHostId: "provider-owner",
		});
		try {
			await second.loadTopics();
			const attached = await attachThroughHostPumpingReplays(
				second,
				host,
				sessionId,
				`router:fence-second-${condition}`,
				receive,
				delivered,
			);
			expect(attached.cancelReasons).toContain("recovery_rejected");
			expect(second.sessions.has(sessionId)).toBe(false);
			expect(attached.sent.filter(frame => frame.type === "event_replay")).toHaveLength(1);
			expect(await Bun.file(statePath).text()).toBe(before);
			expect(
				secondBot.calls.filter(call => call.method === "createForumTopic" || call.method === "sendMessage"),
			).toEqual([]);
		} finally {
			second.requestStop();
		}
	} finally {
		await host.stop();
		first.requestStop();
		await fs.promises.rm(agentDir, { recursive: true, force: true });
	}
});

test("identity replay proof refuses to displace another live attachment for the proved session", async () => {
	const agentDir = tempAgentDir();
	const sessionA = "identity-replay-displace-a";
	const sessionB = "identity-replay-displace-b";
	const { bot: firstBot } = topicAdmissionBot();
	const first = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: firstBot,
		installationHostId: "provider-owner",
	});
	try {
		await first.loadTopics();
		const routing = first.attachmentRoutingHarnessForTest();
		const base = notificationSubscription(sessionA, 1, "router:identity-displace-seed");
		const subscription = { ...base, send: () => undefined };
		routing.attach(subscription);
		const session = first.sessions.get(sessionA);
		if (!session) throw new Error("Expected a routed Telegram attachment session.");
		await routing.ready(subscription);
		await first.handleSessionMessage(session, {
			type: "event_replay_result",
			id: session.replayId,
			ok: true,
			generation: 1,
			lastSeq: 1,
			events: [{ seq: 1, payload: { type: "identity_header", sessionId: sessionA, telegramTopicsEnabled: true } }],
		});
		expect(session.replayPending).toBe(false);
		const statePath = path.join(daemonPaths(agentDir).dir, "telegram-topics.json");
		const state = (await Bun.file(statePath).json()) as {
			topics: Record<string, Record<string, unknown>>;
		};
		const source = state.topics[sessionA];
		if (!source) throw new Error("Expected a seeded durable topic for session A.");
		const topicB: Record<string, unknown> = {
			...structuredClone(source),
			topicId: "556",
			sessionUuid: crypto.randomUUID(),
			name: "second topic",
		};
		delete topicB.replayGeneration;
		delete topicB.replaySeq;
		state.topics[sessionB] = topicB;
		source.authorityState = "disconnect_grace";
		source.orphanedAt = 1;
		source.disconnectGraceExpiresAt = 1;
		delete source.replayGeneration;
		delete source.replaySeq;
		const now = Date.now();
		for (const record of [source, topicB]) {
			record.leaseOwner = "provider-owner";
			record.leaseHeartbeatAt = now;
			record.leaseExpiresAt = now + 600_000;
		}
		await Bun.write(statePath, `${JSON.stringify(state)}\n`);
	} finally {
		first.requestStop();
	}
	const secondBot = topicAdmissionBot();
	const second = new TelegramNotificationDaemon({
		settings: settings(agentDir),
		ownerId: "provider-owner",
		botToken: BOT_TOKEN,
		chatId: "42",
		botApi: secondBot.bot,
		installationHostId: "provider-owner",
	});
	try {
		await second.loadTopics();
		const routing = second.attachmentRoutingHarnessForTest();
		const sentA: Record<string, unknown>[] = [];
		const cancelledA: Array<string | undefined> = [];
		const baseA = notificationSubscription(sessionA, 1, "router:identity-displace-a");
		const subA = {
			...baseA,
			send: (frame: Record<string, unknown>) => {
				sentA.push(frame);
			},
			cancel: (reason?: string) => {
				cancelledA.push(reason);
				baseA.cancel();
			},
		};
		routing.attach(subA);
		const sessionA2 = second.sessions.get(sessionA);
		if (!sessionA2) throw new Error("Expected a routed Telegram attachment session for A.");
		await routing.ready(subA);
		const initialReplay = sentA.find(frame => frame.type === "event_replay");
		if (!initialReplay) throw new Error("Expected an initial replay request for A.");
		await second.handleSessionMessage(sessionA2, {
			type: "event_replay_result",
			id: initialReplay.id,
			ok: true,
			generation: 1,
			lastSeq: 0,
			events: [],
		});
		const replayRequestsA = sentA.filter(frame => frame.type === "event_replay");
		expect(replayRequestsA).toHaveLength(2);
		expect(replayRequestsA[1]).toMatchObject({ sinceSeq: 0 });
		const identityReplayId = replayRequestsA[1]?.id as string;

		const sentB: Record<string, unknown>[] = [];
		const baseB = notificationSubscription(sessionB, 1, "router:identity-displace-b");
		const subB = {
			...baseB,
			send: (frame: Record<string, unknown>) => {
				sentB.push(frame);
			},
		};
		routing.attach(subB);
		const sessionB2 = second.sessions.get(sessionB);
		if (!sessionB2) throw new Error("Expected a routed Telegram attachment session for B.");
		await routing.ready(subB);
		const initialReplayB = sentB.find(frame => frame.type === "event_replay");
		if (!initialReplayB) throw new Error("Expected an initial replay request for B.");
		await second.handleSessionMessage(sessionB2, {
			type: "event_replay_result",
			id: initialReplayB.id,
			ok: true,
			generation: 1,
			lastSeq: 0,
			events: [{ payload: { type: "identity_header", sessionId: sessionB, telegramTopicsEnabled: true } }],
		});
		expect(sessionB2.replayPending).toBe(false);
		expect(routing.ownsLogicalSession(sessionB)).toBe(true);

		await second.handleSessionMessage(sessionA2, {
			type: "event_replay_result",
			id: identityReplayId,
			ok: true,
			generation: 1,
			lastSeq: 0,
			events: [{ payload: { type: "identity_header", sessionId: sessionB, telegramTopicsEnabled: true } }],
		});
		expect(cancelledA).toContain("recovery_rejected");
		expect(second.sessions.has(sessionA)).toBe(false);
		expect(routing.ownsLogicalSession(sessionB)).toBe(true);
		expect(sessionB2.recoveryLease?.state).toBe("authorized");
		expect(sessionB2.logicalSessionId).toBe(sessionB);
	} finally {
		second.requestStop();
		await fs.promises.rm(agentDir, { recursive: true, force: true });
	}
});
