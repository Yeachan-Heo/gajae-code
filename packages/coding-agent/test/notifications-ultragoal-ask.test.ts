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
import { createNotificationsExtension } from "../src/sdk/bus/index";
import { PROVIDER_HUMAN_REPLY_CAPABILITY } from "../src/sdk/host/host";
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

async function connectSocket(url: string, token: string, capabilities?: readonly string[]) {
	const frames: Record<string, unknown>[] = [];
	const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
	openSockets.push(ws);
	ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve());
		ws.addEventListener("error", () => reject(new Error("ws error")));
	});
	if (capabilities !== undefined) {
		ws.send(JSON.stringify({ type: "hello", protocolVersion: 3, capabilities }));
	}
	await sleep(150);
	return { frames, ws };
}

async function setup() {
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
	createNotificationsExtension(api, { settings: isolatedNotificationSettings(agentDir) });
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
	return { cwd, sid, token, url };
}

test("human-blocked ultragoal ask is delivered to the interactive notification source", async () => {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	const prevSession = process.env.GJC_SESSION_ID;
	process.env.GJC_NOTIFICATIONS = "1";
	try {
		const { cwd, sid, token, url } = await setup();
		const generic = await connectSocket(url, token);
		const provider = await connectSocket(url, token, [PROVIDER_HUMAN_REPLY_CAPABILITY]);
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
		await waitFor(() => generic.frames.some(isAsk) && provider.frames.some(isAsk), 4000, "human-blocked ask action");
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
		// human-blocked ask, even through the generic reply frame.
		generic.ws.send(JSON.stringify({ type: "reply", id: action.id, answer: 0, token }));
		await waitFor(
			() => provider.frames.some(frame => isAsk(frame) && frame.id !== action.id),
			4000,
			"reissued human-blocked ask",
		);
		expect(settled).toBe(false);
		const replacement = provider.frames.findLast(isAsk)!;
		expect(replacement.id).not.toBe(action.id);

		// The verified provider connection may answer using its provider capability.
		provider.ws.send(JSON.stringify({ type: "reply", id: replacement.id, answer: 0, token }));
		const result = await execution;
		expect(result.content).toEqual([{ type: "text", text: "User selected: Vault" }]);
	} finally {
		if (prevSession === undefined) delete process.env.GJC_SESSION_ID;
		else process.env.GJC_SESSION_ID = prevSession;
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}, 20_000);
