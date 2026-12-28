import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import { createMockModel, type MockResponse, registerMockApi } from "@gajae-code/ai/providers/mock";
import { logger, TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import { AsyncJobManager } from "../src/async";
import { DEFAULT_SDK_PROMPT_DEADLINE_MS, Settings } from "../src/config/settings";
import * as bashExecutor from "../src/exec/bash-executor";
import { initializeExtensions } from "../src/modes/runtime-init";
import { type CreateAgentSessionResult, createAgentSession } from "../src/sdk";
import { SDK_BROKER_AUTOSTART_ENV } from "../src/sdk/broker/ensure";
import type { AgentSession, AgentSessionEvent } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { closeSocket } from "./helpers/close-socket";

// Sessions here start SDK hosts that register with the broker for their agent
// dir, which autostarts a detached broker that outlives this file. Nothing here
// uses the broker, so run in attach-only mode where registration is a logged no-op.
const previousBrokerAutostart = process.env[SDK_BROKER_AUTOSTART_ENV];
beforeAll(() => {
	process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
});
afterAll(() => {
	if (previousBrokerAutostart === undefined) delete process.env[SDK_BROKER_AUTOSTART_ENV];
	else process.env[SDK_BROKER_AUTOSTART_ENV] = previousBrokerAutostart;
});

/**
 * A run that crosses the maintenance threshold between two tool iterations ends its
 * attempt and resumes on the rewritten history. These cases drive that hand-over
 * through the production session, the real `monitor` tool and the notification bus
 * WebSocket, with an unrelated awaited job still running.
 */

const THRESHOLD = 100_000;
/** Launch the awaited monitor; the turn pauses for it. */
const LAUNCH: MockResponse = {
	stopReason: "toolUse",
	content: [
		{
			type: "toolCall",
			id: "launch-monitor",
			name: "monitor",
			arguments: { command: "held", kind: "log", description: "held dependency", await: true },
		},
	],
};
/** Leave a todo open, so stopping draws a reminder. */
const OPEN_TODO: MockResponse = {
	stopReason: "toolUse",
	content: [
		{
			type: "toolCall",
			id: "open-todo",
			name: "todo_write",
			arguments: { ops: [{ op: "init", list: [{ phase: "Work", items: ["unfinished item"] }] }] },
		},
	],
};
/** Call an ordinary tool with a context just past the maintenance threshold. */
const PROBE: MockResponse = {
	stopReason: "toolUse",
	content: [{ type: "toolCall", id: "probe-call", name: "probe", arguments: {} }],
	usage: { totalTokens: THRESHOLD + 1_000, input: THRESHOLD + 1_000 },
};
const waitFor = (predicate: () => boolean, label: string) =>
	waitForCondition(predicate, 10_000, { intervalMs: 5, label });

describe("SDK prompt across a mid-run maintenance hand-over", () => {
	let created: CreateAgentSessionResult | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir;
	let previousNotifications: string | undefined;
	let finishMonitor: PromiseWithResolvers<void>;
	const sockets: WebSocket[] = [];

	beforeEach(() => {
		previousNotifications = process.env.GJC_NOTIFICATIONS;
		process.env.GJC_NOTIFICATIONS = "1";
		tempDir = TempDir.createSync("@gjc-sdk-maintenance-");
		finishMonitor = Promise.withResolvers<void>();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		finishMonitor.resolve();
		await Promise.all(sockets.splice(0).map(closeSocket));
		await created?.session.dispose();
		created = undefined;
		authStorage?.close();
		AsyncJobManager.resetForTests();
		if (previousNotifications === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = previousNotifications;
		tempDir.removeSync();
	});

	async function start(
		options: { outcome?: "pruned" | "compacted"; responses?: MockResponse[]; todoReminders?: boolean } = {},
	) {
		registerMockApi();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const mock = createMockModel({
			responses: options.responses ?? [LAUNCH, PROBE],
			handler: { content: ["WORK-FINISHED"] },
		});
		authStorage.setRuntimeApiKey(mock.model.provider, "test-key");
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async () => {
			await finishMonitor.promise;
			return {
				output: "MONITOR-OUTCOME",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 15,
				outputLines: 1,
				outputBytes: 15,
			};
		});
		let probeCalls = 0;
		const sessionManager = SessionManager.create(
			tempDir.path(),
			path.join(tempDir.path(), "sessions"),
			undefined,
			"exempt",
		);
		created = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			settings: Settings.isolated({
				"async.enabled": true,
				"compaction.enabled": true,
				"compaction.strategy": "context-full",
				"compaction.thresholdTokens": THRESHOLD,
				"compaction.keepRecentTokens": 10,
				"contextPromotion.enabled": false,
				"todo.reminders": options.todoReminders ?? false,
			}),
			model: mock.model,
			disableExtensionDiscovery: true,
			extensions: [
				pi => {
					pi.registerTool({
						name: "probe",
						label: "Probe",
						description: "Complete one tool iteration",
						parameters: z.object({}),
						execute: async () => {
							probeCalls++;
							return { content: [{ type: "text", text: "probe complete" }] };
						},
					});
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "compacted summary",
							shortSummary: undefined,
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
			toolNames: ["monitor", "probe", "todo_write"],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		const session = created.session;
		await initializeExtensions(session, {
			reportSendError: (_action, error) => {
				throw error;
			},
			reportRuntimeError: error => {
				throw new Error(error.error);
			},
		});

		// Large old output lets maintenance prune; short output leaves only compaction.
		const lines = options.outcome === "compacted" ? 1 : 12_000;
		for (const [index, fill] of ["x", "y", "z"].entries()) {
			sessionManager.appendMessage({ role: "user", content: `earlier request ${index}`, timestamp: Date.now() });
			sessionManager.appendMessage({
				...createAssistantMessage(""),
				content: [{ type: "toolCall", id: `old-${index}`, name: "bash", arguments: { command: "cat" } }],
				stopReason: "toolUse",
			});
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: `old-${index}`,
				toolName: "bash",
				content: [{ type: "text", text: Array.from({ length: lines }, (_, line) => `${fill} ${line}`).join("\n") }],
				isError: false,
				timestamp: Date.now(),
			});
			sessionManager.appendMessage(createAssistantMessage(`earlier response ${index}`));
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);

		const checkpoints: string[] = [];
		session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.stopReason === "maintenance")
				checkpoints.push(String(event.maintenanceOutcome));
		});
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => {
			events.push(event);
		});
		return { mock, session, checkpoints, events, probeCalls: () => probeCalls };
	}

	async function connect(sessionId: string) {
		const endpointFile = path.join(tempDir.path(), ".gjc", "state", "sdk", `${sessionId}.json`);
		await waitFor(() => fs.existsSync(endpointFile), "SDK endpoint");
		const endpoint = JSON.parse(fs.readFileSync(endpointFile, "utf8")) as { url: string; token: string };
		const socket = new WebSocket(`${endpoint.url}/?token=${encodeURIComponent(endpoint.token)}`);
		sockets.push(socket);
		const frames: Record<string, unknown>[] = [];
		socket.addEventListener("message", event => frames.push(JSON.parse(String(event.data))));
		await waitFor(() => frames.some(frame => frame.type === "hello"), "SDK hello");
		let sequence = 0;
		const request = async (type: "control_request" | "query_request", body: Record<string, unknown>) => {
			const id = `request-${++sequence}`;
			socket.send(JSON.stringify({ type, id, ...body }));
			await waitFor(() => frames.some(frame => frame.id === id), `response to ${JSON.stringify(body)}`);
			return frames.find(frame => frame.id === id) as {
				ok: boolean;
				result?: Record<string, unknown>;
				error?: { code?: string };
			};
		};
		return {
			socket,
			frames,
			control: (operation: string, input: Record<string, unknown>) =>
				request("control_request", { operation, input }),
			query: (query: string, input: Record<string, unknown>) => request("query_request", { query, input }),
		};
	}

	const userTexts = (messages: readonly AgentMessage[]) =>
		messages.flatMap(message => (message.role === "user" ? [JSON.stringify(message.content)] : []));

	/** Run the bus deadline as if its whole lease had passed, and shorten the settlement grace behind it. */
	function virtualDeadline() {
		const realSetTimeout = globalThis.setTimeout;
		const realNow = Date.now;
		const armed: { fire: () => void; delayMs: number }[] = [];
		const graces: number[] = [];
		let offset = 0;
		const intercept = (callback: (...args: unknown[]) => void, delayMs?: number, ...args: unknown[]) => {
			const stack = new Error().stack ?? "";
			if (/\bat armPromptDeadline \(/.test(stack))
				armed.push({ fire: () => callback(...args), delayMs: delayMs ?? 0 });
			if (/\bat waitForSettlement \(/.test(stack) && delayMs) {
				graces.push(delayMs);
				return realSetTimeout(callback, 500, ...args);
			}
			return realSetTimeout(callback, delayMs, ...args);
		};
		vi.spyOn(globalThis, "setTimeout").mockImplementation(Object.assign(intercept, realSetTimeout));
		vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
		return {
			armed,
			graces,
			expire() {
				offset = DEFAULT_SDK_PROMPT_DEADLINE_MS + 1;
				armed.at(-1)?.fire();
			},
		};
	}

	const correlationOf = (accepted: { result?: Record<string, unknown> }) => ({
		commandId: String(accepted.result?.commandId),
		turnId: String(accepted.result?.turnId),
	});

	for (const outcome of ["pruned", "compacted"] as const) {
		test(`resumes a ${outcome} prompt while an awaited job is still running`, async () => {
			const h = await start({ outcome });
			await h.session.prompt("launch the dependency");
			expect(h.session.isAwaitingJobs).toBe(true);
			const client = await connect(h.session.sessionManager.getSessionId());
			const accepted = await client.control("turn.prompt", { text: "independent work" });
			expect(accepted.ok).toBe(true);
			const correlation = correlationOf(accepted);

			await waitFor(() => h.checkpoints.length > 0, "maintenance checkpoint");
			expect(h.checkpoints).toEqual([outcome]);
			await waitFor(
				() => client.frames.some(frame => frame.type === "agent_end" && frame.turnId === correlation.turnId),
				"prompt terminal",
			);
			await h.session.awaitSessionSettlement();

			expect(h.mock.calls).toHaveLength(3);
			expect(h.probeCalls()).toBe(1);
			expect(h.session.isAwaitingJobs).toBe(true);
			expect((await client.query("turn.prompt_status", correlation)).result).toMatchObject({
				status: "terminal_ok",
			});

			// The dependency still reports exactly once, in a turn of its own.
			finishMonitor.resolve();
			await waitFor(() => !h.session.isAwaitingJobs && h.mock.calls.length === 4, "awaited result turn");
			await h.session.awaitSessionSettlement();
			expect(h.mock.calls).toHaveLength(4);
		}, 60_000);
	}

	for (const maintenanceRuns of [1, 2]) {
		test(`settles a prompt when a todo reminder follows ${maintenanceRuns} maintenance hand-over(s)`, async () => {
			const h = await start({
				outcome: "compacted",
				// The summary replaces the old turns, so each round needs new ones to compact.
				responses: [
					OPEN_TODO,
					...Array.from({ length: maintenanceRuns }, () => [
						{ ...PROBE, usage: undefined },
						{ ...PROBE, usage: undefined },
						PROBE,
					]).flat(),
				],
				todoReminders: true,
			});
			const client = await connect(h.session.sessionManager.getSessionId());
			const accepted = await client.control("turn.prompt", { text: "independent work" });
			expect(accepted.ok).toBe(true);
			const correlation = correlationOf(accepted);

			await waitFor(() => h.events.some(event => event.type === "todo_reminder"), "todo reminder");
			await waitFor(
				() => client.frames.some(frame => frame.type === "agent_end" && frame.turnId === correlation.turnId),
				"prompt terminal",
			);
			await h.session.awaitSessionSettlement();

			expect(h.checkpoints).toEqual(Array.from({ length: maintenanceRuns }, () => "compacted"));
			expect(h.probeCalls()).toBe(maintenanceRuns * 3);
			expect((await client.query("turn.prompt_status", correlation)).result).toMatchObject({
				status: "terminal_ok",
			});
		}, 60_000);
	}

	for (const operation of ["turn.steer", "turn.follow_up"] as const) {
		test(`runs a ${operation} accepted while the session only waits for a job`, async () => {
			const h = await start();
			await h.session.prompt("launch the dependency");
			const client = await connect(h.session.sessionManager.getSessionId());
			const accepted = await client.control(operation, { text: "steer while parked" });
			expect(accepted.ok).toBe(true);
			await waitFor(() => h.probeCalls() === 1, "steered turn");
			await waitFor(() => h.mock.calls.length === 3, "steered turn after maintenance");
			await h.session.awaitSessionSettlement();
			expect(h.session.agent.hasQueuedMessages()).toBe(false);
			expect(userTexts(h.session.messages).filter(text => text.includes("steer while parked"))).toHaveLength(1);
			expect(h.mock.calls).toHaveLength(3);
		}, 60_000);
	}

	for (const retry of ["default", "configured"] as const) {
		test(`publishes one terminal when the maintenance continuation cannot start (${retry} retry)`, async () => {
			const h = await start();
			if (retry === "configured") {
				h.session.settings.override("retry.maxRetries", 2);
				h.session.settings.override("retry.baseDelayMs", 1);
			}
			await h.session.prompt("launch the dependency");
			const client = await connect(h.session.sessionManager.getSessionId());
			const run = h.session.agent.continue.bind(h.session.agent);
			vi.spyOn(h.session.agent, "continue").mockImplementation(async (options, ignore) => {
				if (options?.maintenanceContinuation) throw new Error("continuation refused");
				await run(options, ignore);
			});
			const accepted = await client.control("turn.prompt", { text: "independent work" });
			const correlation = correlationOf(accepted);
			await waitFor(() => h.checkpoints.length > 0, "maintenance checkpoint");
			await waitFor(
				() =>
					client.frames.some(
						frame =>
							(frame.type === "agent_failed" || frame.type === "agent_end") &&
							frame.turnId === correlation.turnId,
					),
				"failed terminal",
			);
			expect((await client.query("turn.prompt_status", correlation)).result).toMatchObject({ status: "failed" });
			expect(h.mock.calls).toHaveLength(2);
			expect(h.session.messages.at(-1)).toMatchObject({ stopReason: "error", usage: { totalTokens: 0 } });
			expect(h.events.filter(event => event.type === "auto_retry_start")).toEqual([]);
		}, 60_000);
	}

	/** Hold the maintenance continuation on the session's own turn barrier, before it takes the run. */
	function holdContinuation(session: AgentSession) {
		const barrier = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		session.agent.subscribe(event => {
			if (event.type !== "agent_end" || event.stopReason !== "maintenance") return;
			session.extendStartupTurnBarrier(barrier.promise);
			entered.resolve();
		});
		return { entered: entered.promise, release: () => barrier.resolve() };
	}

	test("the prompt deadline settles a run left between maintenance and its continuation after a disconnect", async () => {
		const warnings: string[] = [];
		vi.spyOn(logger, "warn").mockImplementation(message => void warnings.push(message));
		const h = await start();
		await h.session.prompt("launch the dependency");
		const sessionId = h.session.sessionManager.getSessionId();
		const submitter = await connect(sessionId);
		const gap = holdContinuation(h.session);
		const clock = virtualDeadline();
		const accepted = await submitter.control("turn.prompt", { text: "independent work" });
		const correlation = correlationOf(accepted);
		await gap.entered;
		await closeSocket(submitter.socket);
		const observer = await connect(sessionId);
		const status = async () => (await observer.query("turn.prompt_status", correlation)).result;
		expect(await status()).toMatchObject({ status: "in_flight" });
		expect(clock.armed.length).toBeGreaterThan(0);

		clock.expire();
		let settled: Record<string, unknown> | undefined;
		for (let attempt = 0; attempt < 400 && settled?.status !== "failed"; attempt++) {
			settled = await status();
			await Bun.sleep(5);
		}
		expect(settled).toMatchObject({ status: "failed", outcome: { code: "prompt_deadline_exceeded" } });
		expect(warnings.filter(warning => warning.includes("settlement unfenced"))).toEqual([]);
		expect(clock.graces).toEqual([10_000]);

		// The late continuation finds its run ended and must not send the request again.
		gap.release();
		await h.session.awaitSessionSettlement();
		expect(h.mock.calls).toHaveLength(2);

		await h.session.prompt("typed in the terminal");
		expect(h.mock.calls).toHaveLength(3);
	}, 60_000);

	test("an interrupt between maintenance and its continuation ends the prompt without another request", async () => {
		const h = await start();
		await h.session.prompt("launch the dependency");
		const client = await connect(h.session.sessionManager.getSessionId());
		const gap = holdContinuation(h.session);
		const correlation = correlationOf(await client.control("turn.prompt", { text: "independent work" }));
		await gap.entered;
		const aborting = h.session.abort({ cause: "user_interrupt" });
		gap.release();
		await aborting;
		await waitFor(
			() =>
				client.frames.some(
					frame =>
						(frame.type === "agent_failed" || frame.type === "agent_end") && frame.turnId === correlation.turnId,
				),
			"interrupted terminal",
		);
		expect((await client.query("turn.prompt_status", correlation)).result?.status).not.toBe("in_flight");
		expect(h.mock.calls).toHaveLength(2);
		expect(h.session.isAwaitingJobs).toBe(true);
	}, 60_000);

	for (const source of ["sdk steer", "terminal input"] as const) {
		test(`${source} between maintenance and its continuation is delivered exactly once`, async () => {
			const h = await start();
			await h.session.prompt("launch the dependency");
			const client = await connect(h.session.sessionManager.getSessionId());
			const gap = holdContinuation(h.session);
			await client.control("turn.prompt", { text: "independent work" });
			await gap.entered;
			if (source === "sdk steer") {
				expect((await client.control("turn.steer", { text: "added input" })).ok).toBe(true);
			} else {
				await h.session.prompt("added input", { streamingBehavior: "steer" });
			}
			gap.release();
			await waitFor(() => userTexts(h.session.messages).some(text => text.includes("added input")), "added input");
			await h.session.awaitSessionSettlement();
			expect(userTexts(h.session.messages).filter(text => text.includes("added input"))).toHaveLength(1);
			expect(h.session.agent.hasQueuedMessages()).toBe(false);
			expect(h.probeCalls()).toBe(1);
		}, 60_000);
	}

	test("a turn that holds for awaited jobs still holds after maintenance", async () => {
		const h = await start({ responses: [PROBE, LAUNCH] });
		const waiting = Promise.withResolvers<void>();
		h.session.subscribe(event => {
			if (event.type === "notice" && event.source === "awaited-jobs-wait") waiting.resolve();
		});
		let returned = false;
		const run = h.session.prompt("launch after maintenance", { holdAwaitedJobs: true }).then(() => {
			returned = true;
		});
		await Promise.race([waiting.promise, run]);
		expect(h.checkpoints).toEqual(["pruned"]);
		expect(returned).toBe(false);
		finishMonitor.resolve();
		await run;
		await h.session.awaitSessionSettlement();
		expect(h.session.isAwaitingJobs).toBe(false);
		expect(h.mock.calls).toHaveLength(3);
		expect(h.events.filter(event => event.type === "agent_end")).toHaveLength(1);
	}, 60_000);

	test("a transient provider error is retried while an awaited job is still running", async () => {
		const h = await start({
			responses: [LAUNCH, { throw: "503 service unavailable: overloaded_error retry-after-ms=5" }],
		});
		h.session.settings.override("retry.baseDelayMs", 1);
		await h.session.prompt("launch the dependency");
		await h.session.prompt("independent work");
		await h.session.awaitSessionSettlement();
		expect(h.mock.calls).toHaveLength(3);
		expect(JSON.stringify(h.session.messages.at(-1))).toContain("WORK-FINISHED");
		expect(h.session.isAwaitingJobs).toBe(true);
	}, 60_000);
});
