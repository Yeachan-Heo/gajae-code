import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@gajae-code/agent-core";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	createUltragoalPlan,
	recordUltragoalBlockerClassification,
	recordUltragoalCriticVerdict,
} from "@gajae-code/coding-agent/gjc-runtime/ultragoal-runtime";
import { getNotificationConfig } from "../src/sdk/bus/config";
import { createNotificationsExtension } from "../src/sdk/bus/index";
import { NotificationSessionController } from "../src/sdk/bus/session-control";
import {
	providerHumanReplyCredentials,
	providerHumanReplyProof,
	slackProviderHumanReplyCredential,
	telegramProviderHumanReplyCredential,
} from "../src/sdk/provider-human-reply";
import { AskTool } from "../src/tools/ask";
import { getAskAnswerSource } from "../src/tools/ask-answer-registry";
import { listPendingAsks } from "../src/tools/pending-asks";
import {
	cleanupFixtureRoots,
	createNotificationFixtureRoot,
	type FixtureRootCleanup,
	isolatedNotificationSettings,
	registerNotificationRuntime,
} from "./helpers/notification-settings";

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const PROVIDER_TOKEN = "telegram-provider-test-token";
const DISCORD_TOKEN = "discord-provider-test-token";
async function waitFor(pred: () => boolean, ms = 4000, label = "condition"): Promise<void> {
	const start = Date.now();
	while (!pred()) {
		if (Date.now() - start > ms) throw new Error(`timeout waiting for ${label}`);
		await sleep(10);
	}
}

const cleanupRoots: FixtureRootCleanup[] = [];
const openSockets: WebSocket[] = [];
afterEach(async () => {
	for (const ws of openSockets.splice(0)) ws.close();
	await cleanupFixtureRoots(cleanupRoots);
});

async function connectSocket(
	url: string,
	token: string,
	options: {
		capabilities?: readonly string[];
		providerCredential?: string;
		invalidProviderProof?: (connectionId: string) => string;
	} = {},
) {
	const frames: Record<string, unknown>[] = [];
	const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
	openSockets.push(ws);
	ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve());
		ws.addEventListener("error", () => reject(new Error("ws error")));
	});
	await waitFor(
		() => frames.some(frame => frame.type === "hello" && typeof frame.connectionId === "string"),
		4000,
		"server hello",
	);
	const connectionId = (frames.find(frame => frame.type === "hello") as { connectionId: string }).connectionId;
	ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, capabilities: [...(options.capabilities ?? [])] }));
	if (options.providerCredential) {
		ws.send(
			JSON.stringify({
				type: "provider_human_reply_attestation",
				connectionId,
				proof: providerHumanReplyProof(options.providerCredential, token, connectionId),
			}),
		);
	}
	if (options.invalidProviderProof) {
		ws.send(
			JSON.stringify({
				type: "provider_human_reply_attestation",
				connectionId,
				proof: options.invalidProviderProof(connectionId),
			}),
		);
	}
	await sleep(150);
	return { frames, ws, connectionId };
}

interface SetupOptions {
	settings?: Record<string, unknown>;
	ensureProviderDaemon?: (provider: "discord" | "slack", settings: Settings) => Promise<unknown>;
	ensureTelegramDaemon?: (input: {
		settings: Settings;
	}) => Promise<"owner_spawned" | "attached" | "disabled" | "blocked">;
}

async function setup(options: SetupOptions = {}) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const api = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerCommand: () => {},
		sendUserMessage: () => {},
	} as never;
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-notif-ultragoal-ask-"));
	const agentDir = path.join(cwd, ".gjc", "agent");
	const cleanup = await createNotificationFixtureRoot(cwd, agentDir);
	cleanupRoots.push(cleanup);
	const settings = isolatedNotificationSettings(
		agentDir,
		options.settings ?? {
			"notifications.enabled": true,
			"notifications.telegram.botToken": PROVIDER_TOKEN,
			"notifications.telegram.chatId": "12345",
		},
	);
	const controller = new NotificationSessionController({
		eligible: true,
		getConfig: () => getNotificationConfig(settings),
	});
	createNotificationsExtension(api, {
		settings,
		controller,
		ensureTelegramDaemon: options.ensureTelegramDaemon ?? (async () => "attached"),
		...(options.ensureProviderDaemon ? { ensureProviderDaemon: options.ensureProviderDaemon } : {}),
	});
	const sid = `ultragoal-ask-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const ctx = {
		cwd,
		getActivePromptHandle: () => undefined,
		sessionManager: {
			getSessionId: () => sid,
			getSessionName: () => "Ultragoal Ask Test",
			getArtifactsDir: () => cwd,
			getCwd: () => cwd,
		},
		getContextUsage: () => undefined,
		getModel: () => undefined,
	} as never;
	registerNotificationRuntime(cleanup, {
		key: `notification-session:${sid}`,
		shutdown: async () => {
			await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
		},
	});
	await handlers.get("session_start")!({ type: "session_start" }, ctx);
	const endpointFile = path.join(cwd, ".gjc", "state", "sdk", `${sid}.json`);
	await waitFor(() => fs.existsSync(endpointFile), 4000, "endpoint file");
	const { url, token } = JSON.parse(fs.readFileSync(endpointFile, "utf8")) as { url: string; token: string };
	return { cwd, sid, token, url, settings, controller, ctx };
}

async function startHumanBlockedAsk(cwd: string, sid: string) {
	process.env.GJC_SESSION_ID = sid;
	await createUltragoalPlan({ cwd, brief: "Implement the story" });
	const classification = await recordUltragoalBlockerClassification({
		cwd,
		classification: "human_blocked",
		evidence: "User must provide production API credentials",
	});
	await recordUltragoalCriticVerdict({
		cwd,
		terminus: "pause",
		verdict: "OKAY",
		evidence: "critic reviewed the human-only blocker",
		classificationEventId: classification.eventId,
	});
	const tool = new AskTool({
		cwd,
		hasUI: true,
		getSessionId: () => sid,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		getAskAnswerSource: () => getAskAnswerSource(sid),
	} as never);
	const context = {
		hasUI: true,
		ui: {
			select: async (_prompt: string, _options: string[], dialogOptions?: { signal?: AbortSignal }) =>
				await new Promise<string | undefined>(resolve => {
					dialogOptions?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
				}),
			editor: async () => undefined,
		},
		abort: () => {},
	} as unknown as AgentToolContext;
	const execution = tool.execute(
		"call-human-blocked",
		{
			questions: [
				{ id: "credentials", question: "Which credentials?", options: [{ label: "Vault" }, { label: "Env" }] },
			],
		},
		undefined,
		undefined,
		context,
	);
	let settled = false;
	void execution.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	return { execution, isSettled: () => settled };
}

test("human-blocked ultragoal ask is delivered to the interactive notification source", async () => {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	const prevSession = process.env.GJC_SESSION_ID;
	process.env.GJC_NOTIFICATIONS = "1";
	try {
		const { cwd, sid, token, url } = await setup();
		const telegramCredential = telegramProviderHumanReplyCredential(PROVIDER_TOKEN, "12345")!;
		const generic = await connectSocket(url, token, {
			// A generic token-authorized client may self-assert provider status by
			// declaring the capability without proving provider provenance.
			capabilities: ["provider_human_reply_v1"],
		});
		const forged = await connectSocket(url, token, {
			// A proof for another connection must not be accepted on this one.
			invalidProviderProof: connectionId =>
				providerHumanReplyProof(telegramCredential, token, `${connectionId}:other`),
		});
		const provider = await connectSocket(url, token, { providerCredential: telegramCredential });
		process.env.GJC_SESSION_ID = sid;
		await createUltragoalPlan({ cwd, brief: "Implement the story" });
		const classification = await recordUltragoalBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production API credentials",
		});
		await recordUltragoalCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "critic reviewed the human-only blocker",
			classificationEventId: classification.eventId,
		});
		const tool = new AskTool({
			cwd,
			hasUI: true,
			getSessionId: () => sid,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			getAskAnswerSource: () => getAskAnswerSource(sid),
		} as never);
		const context = {
			hasUI: true,
			ui: {
				select: async (_prompt: string, _options: string[], dialogOptions?: { signal?: AbortSignal }) =>
					await new Promise<string | undefined>(resolve => {
						dialogOptions?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
					}),
				editor: async () => undefined,
			},
			abort: () => {},
		} as unknown as AgentToolContext;

		const execution = tool.execute(
			"call-human-blocked",
			{
				questions: [
					{ id: "credentials", question: "Which credentials?", options: [{ label: "Vault" }, { label: "Env" }] },
				],
			},
			undefined,
			undefined,
			context,
		);

		let settled = false;
		void execution.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		const isAsk = (frame: Record<string, unknown>) => frame.type === "action_needed" && frame.kind === "ask";
		await waitFor(
			() => generic.frames.some(isAsk) && forged.frames.some(isAsk) && provider.frames.some(isAsk),
			4000,
			"human-blocked ask action",
		);
		const action = generic.frames.find(isAsk)!;
		expect(action.question).toBe("Which credentials?");
		expect(action.options).toContain("Vault");
		expect(listPendingAsks(sid)).toHaveLength(0);

		generic.ws.send(
			JSON.stringify({
				type: "control_request",
				id: "c06-human-blocked-answer",
				operation: "ask.answer",
				input: { id: action.id, answer: 0 },
			}),
		);
		await waitFor(
			() =>
				generic.frames.some(frame => frame.type === "control_response" && frame.id === "c06-human-blocked-answer"),
			4000,
			"C06 ask.answer rejection",
		);
		expect(
			generic.frames.find(frame => frame.type === "control_response" && frame.id === "c06-human-blocked-answer"),
		).toMatchObject({ ok: false, error: { code: "operation_prohibited" } });

		// A generic SDK connection holding only the session token cannot settle a
		// human-blocked ask by declaring the provider capability. The native claim
		// check rejects it without claiming, so the provider action stays usable
		// and is never reissued/staled by repeated generic replies.
		for (let attempt = 0; attempt < 3; attempt++) {
			generic.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		}
		await waitFor(
			() => generic.frames.filter(frame => frame.type === "reply_rejected").length >= 3,
			4000,
			"rejected capability-only replies",
		);
		expect(
			generic.frames
				.filter(frame => frame.type === "reply_rejected")
				.every(frame => frame.reason === "unauthorized"),
		).toBe(true);
		expect(settled).toBe(false);
		expect(provider.frames.filter(isAsk)).toHaveLength(1);
		expect(provider.frames.findLast(isAsk)!.id).toBe(action.id);

		// Even a valid provider proof is bound to the exact connection that sent it.
		forged.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		await waitFor(
			() => forged.frames.some(frame => frame.type === "reply_rejected" && frame.reason === "unauthorized"),
			4000,
			"rejected cross-connection provider proof",
		);
		expect(settled).toBe(false);
		expect(provider.frames.findLast(isAsk)!.id).toBe(action.id);

		// The verified provider connection may answer the original action.
		provider.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		const result = await execution;
		expect(result.content).toEqual([{ type: "text", text: "User selected: Vault" }]);
	} finally {
		if (prevSession === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = prevSession;
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}, 20_000);

test("a revoked Slack actor cannot settle a human-blocked ask through a stale daemon credential", async () => {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	const prevSession = process.env.GJC_SESSION_ID;
	process.env.GJC_NOTIFICATIONS = "1";
	const slackConfig = {
		botToken: "slack-bot-token",
		appToken: "slack-app-token",
		workspaceId: "T1",
		channelId: "C1",
		authorizedUserId: "U-current",
	};
	try {
		const { cwd, sid, token, url } = await setup({
			settings: {
				"notifications.enabled": true,
				"notifications.slack.botToken": slackConfig.botToken,
				"notifications.slack.appToken": slackConfig.appToken,
				"notifications.slack.workspaceId": slackConfig.workspaceId,
				"notifications.slack.channelId": slackConfig.channelId,
				"notifications.slack.authorizedUserId": slackConfig.authorizedUserId,
			},
			ensureProviderDaemon: async () => "attached",
		});
		const staleCredential = slackProviderHumanReplyCredential({
			...slackConfig,
			authorizedUserId: "U-revoked",
		})!;
		const currentCredential = slackProviderHumanReplyCredential(slackConfig)!;
		const stale = await connectSocket(url, token, { providerCredential: staleCredential });
		const provider = await connectSocket(url, token, { providerCredential: currentCredential });
		process.env.GJC_SESSION_ID = sid;
		await createUltragoalPlan({ cwd, brief: "Implement the story" });
		const classification = await recordUltragoalBlockerClassification({
			cwd,
			classification: "human_blocked",
			evidence: "User must provide production API credentials",
		});
		await recordUltragoalCriticVerdict({
			cwd,
			terminus: "pause",
			verdict: "OKAY",
			evidence: "critic reviewed the human-only blocker",
			classificationEventId: classification.eventId,
		});
		const tool = new AskTool({
			cwd,
			hasUI: true,
			getSessionId: () => sid,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			getAskAnswerSource: () => getAskAnswerSource(sid),
		} as never);
		const context = {
			hasUI: true,
			ui: {
				select: async (_prompt: string, _options: string[], dialogOptions?: { signal?: AbortSignal }) =>
					await new Promise<string | undefined>(resolve => {
						dialogOptions?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
					}),
				editor: async () => undefined,
			},
			abort: () => {},
		} as unknown as AgentToolContext;
		const execution = tool.execute(
			"call-human-blocked-slack",
			{
				questions: [
					{ id: "credentials", question: "Which credentials?", options: [{ label: "Vault" }, { label: "Env" }] },
				],
			},
			undefined,
			undefined,
			context,
		);
		let settled = false;
		void execution.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		const isAsk = (frame: Record<string, unknown>) => frame.type === "action_needed" && frame.kind === "ask";
		await waitFor(() => stale.frames.some(isAsk) && provider.frames.some(isAsk), 4000, "slack human-blocked ask");
		const action = provider.frames.find(isAsk)!;
		stale.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		await waitFor(
			() => stale.frames.some(frame => frame.type === "reply_rejected" && frame.reason === "unauthorized"),
			4000,
			"rejected revoked Slack actor proof",
		);
		expect(settled).toBe(false);
		expect(provider.frames.findLast(isAsk)!.id).toBe(action.id);
		provider.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		const result = await execution;
		expect(result.content).toEqual([{ type: "text", text: "User selected: Vault" }]);
	} finally {
		if (prevSession === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = prevSession;
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}, 20_000);

test("a disabled Discord credential cannot settle a human-blocked ask during the teardown interval", async () => {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	const prevSession = process.env.GJC_SESSION_ID;
	process.env.GJC_NOTIFICATIONS = "1";
	try {
		const { cwd, sid, token, url, settings, controller, ctx } = await setup({
			settings: {
				"notifications.enabled": true,
				"notifications.discord.botToken": DISCORD_TOKEN,
				"notifications.discord.applicationId": "app",
				"notifications.discord.guildId": "guild",
				"notifications.discord.parentChannelId": "parent",
			},
			ensureProviderDaemon: async () => "attached",
		});
		const discord = await connectSocket(url, token, { providerCredential: DISCORD_TOKEN });
		const { execution, isSettled } = await startHumanBlockedAsk(cwd, sid);
		const isAsk = (frame: Record<string, unknown>) => frame.type === "action_needed" && frame.kind === "ask";
		await waitFor(() => discord.frames.some(isAsk), 4000, "discord human-blocked ask");
		const action = discord.frames.find(isAsk)!;

		// The durable disable is committed before the daemon teardown is awaited;
		// the active session server must already have dropped the disabled
		// provider's credential and revoked existing connection provenance.
		settings.set("notifications.discord.enabled", false);
		await controller.syncProviderReplyCredentials(ctx);
		expect(providerHumanReplyCredentials(getNotificationConfig(settings))).toEqual([]);
		discord.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		await waitFor(
			() => discord.frames.some(frame => frame.type === "reply_rejected" && frame.reason === "unauthorized"),
			4000,
			"rejected disabled Discord reply",
		);
		expect(isSettled()).toBe(false);
		expect(discord.frames.findLast(isAsk)!.id).toBe(action.id);

		// A replacement connection attested after re-enable can settle the ask.
		settings.set("notifications.discord.enabled", true);
		await controller.syncProviderReplyCredentials(ctx);
		const replacement = await connectSocket(url, token, { providerCredential: DISCORD_TOKEN });
		await waitFor(
			() => replacement.frames.some(frame => frame.type === "action_needed" && frame.kind === "ask"),
			4000,
			"reissued ask after re-enable",
		);
		replacement.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		const result = await execution;
		expect(result.content).toEqual([{ type: "text", text: "User selected: Vault" }]);
	} finally {
		if (prevSession === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = prevSession;
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}, 20_000);

test("live Discord credential rotation updates the active session server", async () => {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	const prevSession = process.env.GJC_SESSION_ID;
	process.env.GJC_NOTIFICATIONS = "1";
	const rotatedToken = `${DISCORD_TOKEN}-rotated`;
	try {
		const { cwd, sid, token, url, settings, controller, ctx } = await setup({
			settings: {
				"notifications.enabled": true,
				"notifications.discord.botToken": DISCORD_TOKEN,
				"notifications.discord.applicationId": "app",
				"notifications.discord.guildId": "guild",
				"notifications.discord.parentChannelId": "parent",
			},
			ensureProviderDaemon: async () => "attached",
		});
		const oldProvider = await connectSocket(url, token, { providerCredential: DISCORD_TOKEN });
		const { execution, isSettled } = await startHumanBlockedAsk(cwd, sid);
		const isAsk = (frame: Record<string, unknown>) => frame.type === "action_needed" && frame.kind === "ask";
		await waitFor(() => oldProvider.frames.some(isAsk), 4000, "discord human-blocked ask");
		const action = oldProvider.frames.find(isAsk)!;

		// Rotating the token must replace the live server's accepted credential set
		// before the replacement daemon attaches, revoking the old provenance.
		settings.set("notifications.discord.botToken", rotatedToken);
		await controller.syncProviderReplyCredentials(ctx);
		expect(providerHumanReplyCredentials(getNotificationConfig(settings))).toEqual([rotatedToken]);
		const replacement = await connectSocket(url, token, { providerCredential: rotatedToken });
		await waitFor(() => replacement.frames.some(isAsk), 4000, "replacement ask delivery");
		oldProvider.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		await waitFor(
			() => oldProvider.frames.some(frame => frame.type === "reply_rejected" && frame.reason === "unauthorized"),
			4000,
			"rejected rotated-out Discord credential",
		);
		expect(isSettled()).toBe(false);
		replacement.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		const result = await execution;
		expect(result.content).toEqual([{ type: "text", text: "User selected: Vault" }]);
	} finally {
		if (prevSession === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = prevSession;
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}, 20_000);

test("live Telegram destination rotation updates the active session server", async () => {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	const prevSession = process.env.GJC_SESSION_ID;
	process.env.GJC_NOTIFICATIONS = "1";
	try {
		const { cwd, sid, token, url, settings, controller, ctx } = await setup();
		const oldCredential = telegramProviderHumanReplyCredential(PROVIDER_TOKEN, "12345")!;
		const newCredential = telegramProviderHumanReplyCredential(PROVIDER_TOKEN, "67890")!;
		const oldProvider = await connectSocket(url, token, { providerCredential: oldCredential });
		const { execution, isSettled } = await startHumanBlockedAsk(cwd, sid);
		const isAsk = (frame: Record<string, unknown>) => frame.type === "action_needed" && frame.kind === "ask";
		await waitFor(() => oldProvider.frames.some(isAsk), 4000, "telegram human-blocked ask");
		const action = oldProvider.frames.find(isAsk)!;

		// Changing the configured chat destination must rotate the accepted Telegram
		// credential even though the bot token is unchanged, revoking old provenance.
		settings.set("notifications.telegram.chatId", "67890");
		await controller.syncProviderReplyCredentials(ctx);
		expect(providerHumanReplyCredentials(getNotificationConfig(settings))).toEqual([newCredential]);
		const replacement = await connectSocket(url, token, { providerCredential: newCredential });
		await waitFor(() => replacement.frames.some(isAsk), 4000, "replacement telegram ask delivery");
		oldProvider.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		await waitFor(
			() => oldProvider.frames.some(frame => frame.type === "reply_rejected" && frame.reason === "unauthorized"),
			4000,
			"rejected old Telegram chat destination",
		);
		expect(isSettled()).toBe(false);
		replacement.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		const result = await execution;
		expect(result.content).toEqual([{ type: "text", text: "User selected: Vault" }]);
	} finally {
		if (prevSession === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = prevSession;
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}, 20_000);

test("ordinary interactive ask reply settles as answered over the notification transport", async () => {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	const prevSession = process.env.GJC_SESSION_ID;
	process.env.GJC_NOTIFICATIONS = "1";
	try {
		const { cwd, sid, token, url } = await setup();
		const remote = await connectSocket(url, token);
		process.env.GJC_SESSION_ID = sid;
		const tool = new AskTool({
			cwd,
			hasUI: true,
			getSessionId: () => sid,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			getAskAnswerSource: () => getAskAnswerSource(sid),
		} as never);
		const context = {
			hasUI: true,
			ui: {
				select: async (_prompt: string, _options: string[], dialogOptions?: { signal?: AbortSignal }) =>
					await new Promise<string | undefined>(resolve => {
						dialogOptions?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
					}),
				editor: async () => undefined,
			},
			abort: () => {},
		} as unknown as AgentToolContext;
		const execution = tool.execute(
			"call-ordinary",
			{
				questions: [{ id: "choice", question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
			},
			undefined,
			undefined,
			context,
		);
		const isAsk = (frame: Record<string, unknown>) => frame.type === "action_needed" && frame.kind === "ask";
		await waitFor(() => remote.frames.some(isAsk), 4000, "ordinary ask action");
		const action = remote.frames.find(isAsk)!;
		remote.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		const result = await execution;
		expect(result.content).toEqual([{ type: "text", text: "User selected: Yes" }]);
		await waitFor(
			() => remote.frames.some(frame => frame.type === "action_resolved" && frame.id === action.id),
			4000,
			"ordinary ask resolution",
		);
		const resolved = remote.frames.find(frame => frame.type === "action_resolved" && frame.id === action.id)!;
		expect(resolved.answer).toBeDefined();
		expect(remote.frames.some(frame => frame.type === "reply_rejected")).toBe(false);
	} finally {
		if (prevSession === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = prevSession;
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}, 20_000);
