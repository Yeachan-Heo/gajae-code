/**
 * A remote `turn.steer` through a real SDK host and session. A steer the session admits joins the
 * running run, as before. A steer it cannot admit (no run is live) is queued as a follow-up and starts
 * a run of its own: that run is the remote client's, so it reads as remote input (`isSdkRunActive`)
 * and its terminal is published under the steer's correlation.
 */
import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@gajae-code/agent-core";
import { createMockModel, type MockHandler, type MockModel, registerMockApi } from "@gajae-code/ai/providers/mock";
import { withTimeout } from "@gajae-code/utils";
import * as z from "zod/v4";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { initializeExtensions } from "../src/modes/runtime-init";
import { type CreateAgentSessionResult, createAgentSession, type ExtensionFactory } from "../src/sdk";
import { startFixtureBrokerWithLeaseForTest } from "../src/sdk/broker/ensure";
import { SdkClient, type SdkFrame } from "../src/sdk/client/client";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import {
	cleanupFixtureRoot,
	createFixtureBrokerEnvironment,
	createFixtureRootCleanup,
	type FixtureRootCleanup,
	registerFixtureRuntime,
	withFixtureBrokerEnvironment,
} from "./helpers/fixture-broker-cleanup";

const NOTIFICATION_ENV_KEYS = ["GJC_NOTIFY", "GJC_NOTIFICATIONS", "GJC_NOTIFICATIONS_TOKEN"] as const;

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
	const deadline = Date.now() + 15_000;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(10);
	}
}

interface Accepted {
	ok: true;
	result: { commandId: string; turnId: string };
}

/**
 * A real session with an SDK-only host, a broker and a WebSocket client. The model answers with
 * `responses` in order; `isSdkRunActive` is recorded at every run start.
 */
async function withHost(
	responses: MockHandler[],
	body: (fixture: {
		client: SdkClient;
		session: CreateAgentSessionResult["session"];
		mock: MockModel;
		atRunStart: boolean[];
		atTurnStart: boolean[];
		terminal: (commandId: string) => SdkFrame | undefined;
		toolEnds: (commandId: string) => number;
	}) => Promise<void>,
	extensions: ExtensionFactory[] = [],
): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-steer-run-token-"));
	const agentDir = path.join(root, "agent");
	const savedEnv = NOTIFICATION_ENV_KEYS.map(key => [key, process.env[key]] as const);
	let cleanup: FixtureRootCleanup | undefined;
	let client: SdkClient | undefined;
	const failures: unknown[] = [];
	try {
		for (const key of NOTIFICATION_ENV_KEYS) delete process.env[key];
		const started = await withFixtureBrokerEnvironment(() =>
			startFixtureBrokerWithLeaseForTest({ agentDir, env: createFixtureBrokerEnvironment(root, agentDir) }),
		);
		cleanup = createFixtureRootCleanup(root, agentDir, started.lease);
		registerMockApi();
		const mock = createMockModel({ responses });
		const authStorage = await AuthStorage.create(path.join(agentDir, "auth.db"));
		authStorage.setRuntimeApiKey(mock.model.provider, "test-key");
		registerFixtureRuntime(cleanup, {
			key: "auth",
			requiredOwner: "runtime",
			dispose: async () => authStorage.close(),
		});
		const sessionManager = SessionManager.create(root, path.join(root, "sessions"));
		await sessionManager.ensureOnDisk();
		const settings = await Settings.init({ cwd: root, agentDir });
		settings.set("compaction.enabled", false);
		settings.set("todo.enabled", false);
		settings.set("todo.reminders", false);
		const { session } = await createAgentSession({
			cwd: root,
			agentDir,
			sessionManager,
			authStorage,
			model: mock.model,
			settings,
			hasUI: false,
			toolNames: [],
			disableExtensionDiscovery: true,
			extensions,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		registerFixtureRuntime(cleanup, {
			key: `session:${session.sessionId}`,
			requiredOwner: "runtime-and-broker",
			shutdown: async () => void (await session.extensionRunner?.emit({ type: "session_shutdown" })),
			dispose: () => session.dispose(),
		});
		const atRunStart: boolean[] = [];
		const atTurnStart: boolean[] = [];
		session.subscribe(event => {
			if (event.type === "agent_start") atRunStart.push(session.isSdkRunActive);
			if (event.type === "turn_start") atTurnStart.push(session.isSdkRunActive);
		});
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		const endpointFile = Bun.file(path.join(root, ".gjc", "state", "sdk", `${session.sessionId}.json`));
		await waitFor(async () => await endpointFile.exists(), "SDK endpoint");
		const endpoint = (await endpointFile.json()) as { url: string; token: string };
		client = await SdkClient.connect(endpoint.url, endpoint.token, { timeoutMs: 5_000, reconnectAttempts: 0 });
		const frames: SdkFrame[] = [];
		client.onFrame(frame => frames.push(frame));
		await client.request({ type: "event_replay", sinceSeq: 0 });
		// The SDK-only host wraps terminals in an event envelope.
		const terminal = (commandId: string) =>
			frames
				.map(frame => (frame.type === "event" ? (frame.payload as SdkFrame | undefined) : frame))
				.find(
					frame =>
						(frame?.type === "agent_end" || frame?.type === "agent_failed") && frame.commandId === commandId,
				);
		const toolEnds = (commandId: string) =>
			frames.filter(
				frame => frame.type === "event" && frame.kind === "tool_execution_end" && frame.commandId === commandId,
			).length;
		await body({ client, session, mock, atRunStart, atTurnStart, terminal, toolEnds });
	} catch (error) {
		failures.push(error);
	} finally {
		for (const release of [
			() => client?.close(),
			() => (cleanup ? cleanupFixtureRoot(cleanup) : fs.rm(root, { recursive: true, force: true })),
			() => resetSettingsForTest(),
		]) {
			try {
				await release();
			} catch (error) {
				failures.push(error);
			}
		}
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
	if (failures.length === 1) throw failures[0];
	if (failures.length > 1) throw new AggregateError(failures, "steer run-token fixture failed");
}

test("a remote steer with no run to join starts a remote run, and its terminal carries the steer's correlation", async () => {
	await withHost(
		[
			{ content: ["FIRST"], stopReason: "stop" },
			{ content: ["STEER-RUN"], stopReason: "stop" },
		],
		async ({ client, session, mock, atRunStart, terminal }) => {
			// A finished remote prompt leaves the conversation ready to continue.
			const prompt = (await client.control("turn.prompt", { text: "remote prompt" })) as Accepted;
			await waitFor(() => terminal(prompt.result.commandId) !== undefined, "the prompt's terminal");
			await session.waitForIdle();
			// No run is live, so the session cannot admit the steer: it is queued as a follow-up and starts a run.
			const steer = (await client.control("turn.steer", { text: "remote steer" })) as Accepted;
			expect(steer).toMatchObject({ ok: true, result: { accepted: true } });
			await waitFor(() => mock.calls.length === 2, "the steer's run");
			await session.waitForIdle();
			// The run the steer started reads as remote input.
			expect(atRunStart).toEqual([true, true]);
			// And its terminal is published under the steer's correlation.
			await waitFor(() => terminal(steer.result.commandId) !== undefined, "the steer's terminal");
			expect(terminal(steer.result.commandId)).toMatchObject({
				type: "agent_end",
				turnId: steer.result.turnId,
				outcome: { kind: "stopped", reason: "end_turn" },
			});
		},
	);
}, 60_000);

test("a remote steer admitted into a running remote run joins it, as before", async () => {
	await withHost(
		[
			{ content: ["FIRST"], stopReason: "stop", delayMs: 1_500 },
			{ content: ["AFTER-STEER"], stopReason: "stop" },
		],
		async ({ client, session, mock, atRunStart, terminal }) => {
			const prompt = (await client.control("turn.prompt", { text: "remote prompt" })) as Accepted;
			await waitFor(() => mock.calls.length === 1, "the prompt's first model call");
			// The run is live: the steer is admitted and taken at its next turn boundary.
			const steer = (await client.control("turn.steer", { text: "remote steer" })) as Accepted;
			expect(steer).toMatchObject({ ok: true, result: { accepted: true } });
			await waitFor(() => terminal(prompt.result.commandId) !== undefined, "the prompt's terminal");
			await session.waitForIdle();
			// One run took both: the prompt's, remote from its start; the steer's text reached the model.
			expect(atRunStart).toEqual([true]);
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("remote steer");
			expect(terminal(prompt.result.commandId)).toMatchObject({ type: "agent_end", turnId: prompt.result.turnId });
			// The admitted steer publishes no terminal of its own, as before.
			expect(terminal(steer.result.commandId)).toBeUndefined();
		},
	);
}, 60_000);

for (const scenario of ["below", "no input", "SDK continue", "SDK steer", "Stop"] as const) {
	test(`post-tool threshold checkpoint: ${scenario}`, async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const marker = `checkpoint-input-${scenario}`;
		const tool = "threshold_probe";
		const trace: string[] = [];
		// The provider response alone is below the configured threshold. Only the trailing results cross it.
		const usage = scenario === "below" ? 40_000 : 99_999;
		await withHost(
			[
				{ content: ["Earlier answer"] },
				{
					content: Array.from({ length: 5 }, (_, i) => ({
						type: "toolCall" as const,
						name: tool,
						arguments: { i },
					})),
					usage: { input: usage, totalTokens: usage },
				},
				() => {
					trace.push("next-model");
					return {
						content: [{ type: "toolCall" as const, name: tool, arguments: { i: 5 } }],
						usage: { input: 1000, totalTokens: 1000 },
					};
				},
				{ content: ["Done"], usage: { input: 1200, totalTokens: 1200 } },
			],
			async ({ client, session, mock, terminal, atRunStart, toolEnds }) => {
				const seed = (await client.control("turn.prompt", { text: "Earlier question" })) as Accepted;
				await waitFor(() => !!terminal(seed.result.commandId), "seed");
				await session.waitForIdle();
				session.settings.override("compaction.enabled", true);
				session.settings.override("compaction.strategy", "context-full");
				session.settings.override("compaction.thresholdTokens", 100_000);
				session.settings.override("compaction.keepRecentTokens", 10);
				session.settings.override("contextPromotion.enabled", false);
				using _models = vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([mock.model]);
				const branch = () => session.sessionManager.getBranch();
				const unsubscribe = session.subscribe(event => {
					if (event.type === "auto_compaction_start") trace.push(event.reason);
					if (event.type === "auto_compaction_end") trace.push(event.aborted ? "aborted" : "end");
				});
				try {
					const { commandId, turnId } = (
						(await client.control("turn.prompt", { text: "Execute the batch" })) as Accepted
					).result;
					if (scenario !== "below") {
						await withTimeout(entered.promise, 5000, "No threshold start without user input");
						expect(trace).toEqual(["tool-0", "tool-1", "tool-2", "tool-3", "tool-4", "threshold"]);
						expect(branch().filter(e => e.type === "message" && e.message.role === "toolResult")).toHaveLength(5);
						expect(branch().some(e => e.type === "compaction")).toBe(false);
						expect(session.isCompacting).toBe(true);
						expect(terminal(commandId)).toBeUndefined();
						expect(mock.calls).toHaveLength(2);
						if (scenario === "SDK continue" || scenario === "SDK steer") {
							// The in-process hook can fire before the client has received the tool batch.
							await waitFor(() => toolEnds(commandId) === 5, "five original tool results before input");
							const response =
								scenario === "SDK continue"
									? client.control("turn.prompt", { text: marker })
									: client.control("turn.steer", {
											text: marker,
											expectedSdkRunToken: `${commandId}:${turnId}`,
										});
							await expect(response).rejects.toMatchObject({ code: "busy", admitted: false, transport: false });
							expect(terminal(commandId)).toBeUndefined();
							expect(mock.calls).toHaveLength(2);
						}
						if (scenario === "Stop") {
							const stopping = session.abort({ cause: "user_interrupt" });
							release.resolve();
							await stopping;
							await session.waitForIdle();
							expect(mock.calls).toHaveLength(2);
							expect(trace).not.toContain("tool-5");
							expect(trace).toContain("aborted");
							return;
						}
					}
					release.resolve();
					await waitFor(() => !!terminal(commandId), "original run terminal");
					await session.waitForIdle();
					expect(trace).toEqual([
						"tool-0",
						"tool-1",
						"tool-2",
						"tool-3",
						"tool-4",
						...(scenario === "below" ? [] : ["threshold", "end"]),
						"next-model",
						"tool-5",
					]);
					expect(branch().filter(e => e.type === "compaction")).toHaveLength(scenario === "below" ? 0 : 1);
					expect(mock.calls).toHaveLength(4);
					expect(atRunStart).toEqual([true, true]);
					expect(terminal(commandId)).toMatchObject({ turnId, outcome: { kind: "stopped", reason: "end_turn" } });
					expect(JSON.stringify(branch())).not.toContain(marker);
					expect(JSON.stringify(mock.calls.map(c => c.context.messages))).not.toContain(marker);
				} finally {
					release.resolve();
					unsubscribe();
				}
			},
			[
				pi => {
					pi.registerTool({
						name: tool,
						label: "Probe",
						description: "Record tool execution",
						parameters: z.object({ i: z.number() }),
						async execute(_, args) {
							trace.push(`tool-${args.i}`);
							return { content: [{ type: "text", text: `result-${args.i}` }] };
						},
					});
					pi.on("session_before_compact", async ({ preparation }) => {
						entered.resolve();
						await release.promise;
						return {
							compaction: {
								summary: "Earlier summary",
								shortSummary: undefined,
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		);
	}, 20_000);
}

test("consumes SDK then TUI input in order after the tool-result maintenance barrier", async () => {
	const toolName = "maintenance_probe";
	const toolOutput = "probe complete";
	const sdkMarker = "SDK_MAINTENANCE_STEER_MARKER";
	const tuiMarker = "TUI_MAINTENANCE_INPUT_MARKER";
	const steerRef = "steer-during-maintenance";
	const firstResumedRequest = Promise.withResolvers<void>();
	const finishFirstResumedRequest = Promise.withResolvers<void>();
	const markers = (messages: readonly AgentMessage[]) =>
		messages.flatMap(message => {
			if (message.role !== "user") return [];
			const text =
				typeof message.content === "string"
					? [message.content]
					: message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
			return text.filter(value => value === sdkMarker || value === tuiMarker);
		});
	await withHost(
		[
			{ content: ["Earlier answer"] },
			{
				content: [{ type: "toolCall", name: toolName, arguments: {} }],
				usage: { input: 120_000, totalTokens: 120_000 },
			},
			async () => {
				firstResumedRequest.resolve();
				await finishFirstResumedRequest.promise;
				return { content: ["SDK steer handled"], usage: { input: 1_000, totalTokens: 1_000 } };
			},
			{ content: ["TUI input handled"], usage: { input: 1_000, totalTokens: 1_000 } },
		],
		async ({ client, session, mock, atRunStart, terminal }) => {
			const seed = (await client.control("turn.prompt", { text: "Earlier request to summarize" })) as Accepted;
			await waitFor(() => terminal(seed.result.commandId) !== undefined, "the seed prompt's terminal");
			await withTimeout(session.waitForIdle(), 5_000, "Seed prompt did not become idle");
			session.settings.override("compaction.enabled", true);
			session.settings.override("compaction.strategy", "context-full");
			session.settings.override("compaction.thresholdTokens", 100_000);
			session.settings.override("compaction.keepRecentTokens", 10);
			session.settings.override("contextPromotion.enabled", false);
			using _availableModels = vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([mock.model]);

			const manager = session.sessionManager;
			const didReachBarrier = Promise.withResolvers<void>();
			const releaseBarrier = Promise.withResolvers<void>();
			const flush = manager.flush.bind(manager);
			const toolResult = {
				role: "toolResult",
				toolName,
				isError: false,
				content: [{ type: "text", text: toolOutput }],
			};
			const transcriptMarkers = () =>
				markers(manager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : [])));
			const queuedMarkers = () => markers(session.agent.snapshotSteering());
			let held = false;
			using _flush = vi.spyOn(manager, "flush").mockImplementation(async () => {
				const tail = manager.getBranch().at(-1);
				if (
					!held &&
					session.activeMidRunBarrierCountForTests === 1 &&
					tail?.type === "message" &&
					tail.message.role === "toolResult" &&
					tail.message.toolName === toolName
				) {
					held = true;
					await flush();
					didReachBarrier.resolve();
					await releaseBarrier.promise;
					return;
				}
				await flush();
			});

			try {
				const prompt = (await client.control("turn.prompt", { text: "Run the maintenance probe" })) as Accepted;
				const { commandId, turnId } = prompt.result;
				await withTimeout(didReachBarrier.promise, 5_000, "Tool-result maintenance did not reach its flush");
				expect(manager.getBranch().at(-1)).toMatchObject({ type: "message", message: toolResult });
				expect(session.sessionLifecycle.transitioning).toBe(false);
				expect(await client.query("turn.result", { kind: "prompt", commandId, turnId })).toMatchObject({
					ok: true,
					result: { commandId, turnId, status: "in_flight" },
				});

				// The checkpoint has passed the tool-step poll but has not acquired the rewrite transition.
				const steer = (await client.control("turn.steer", {
					text: sdkMarker,
					clientRef: steerRef,
					expectedSdkRunToken: `${commandId}:${turnId}`,
				})) as Accepted;
				expect(steer).toMatchObject({ ok: true, result: { clientRef: steerRef, status: "accepted" } });
				expect(await client.query("turn.steer_status", { clientRef: steerRef })).toMatchObject({
					ok: true,
					result: { commandId: steer.result.commandId, turnId: steer.result.turnId, status: "accepted" },
				});
				expect(queuedMarkers()).toEqual([sdkMarker]);
				expect(transcriptMarkers()).toEqual([]);

				// Use the TUI's busy-input AgentSession entry, not the SDK sendUserMessage path.
				await session.prompt(tuiMarker, { streamingBehavior: "steer", steerQueuePolicy: "sequential" });
				expect(queuedMarkers()).toEqual([sdkMarker, tuiMarker]);
				expect(transcriptMarkers()).toEqual([]);
				expect(mock.calls).toHaveLength(2);
				expect(mock.calls.map(call => markers(call.context.messages))).toEqual([[], []]);
				expect(terminal(commandId)).toBeUndefined();

				releaseBarrier.resolve();
				await withTimeout(firstResumedRequest.promise, 5_000, "Maintenance did not resume the model");
				expect(manager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
				expect(mock.calls).toHaveLength(3);
				const resumedMessages = mock.calls[2]!.context.messages;
				expect(resumedMessages).toContainEqual(expect.objectContaining(toolResult));
				expect(markers(resumedMessages)).toEqual([sdkMarker]);
				expect(transcriptMarkers()).toEqual([sdkMarker]);
				expect(queuedMarkers()).toEqual([tuiMarker]);
				expect(terminal(commandId)).toBeUndefined();

				finishFirstResumedRequest.resolve();
				await waitFor(() => terminal(commandId) !== undefined, "the original prompt's terminal");
				await withTimeout(session.waitForIdle(), 5_000, "The maintenance continuation did not become idle");
				expect(session.agent.snapshotSteering()).toEqual([]);
				expect(transcriptMarkers()).toEqual([sdkMarker, tuiMarker]);
				expect(mock.calls).toHaveLength(4);
				expect(markers(mock.calls[3]!.context.messages)).toEqual([sdkMarker, tuiMarker]);
				expect(atRunStart).toEqual([true, true]); // The seed and the original prompt, not a new run for either steer.
				expect(terminal(commandId)).toMatchObject({
					type: "agent_end",
					turnId,
					outcome: { kind: "stopped", reason: "end_turn" },
				});
				expect(terminal(steer.result.commandId)).toBeUndefined();
			} finally {
				releaseBarrier.resolve();
				finishFirstResumedRequest.resolve();
			}
		},
		[
			pi => {
				pi.registerTool({
					name: toolName,
					label: "Maintenance probe",
					description: "Complete one tool step before context maintenance.",
					parameters: z.object({}),
					async execute() {
						return { content: [{ type: "text", text: toolOutput }] };
					},
				});
				pi.on("session_before_compact", ({ preparation }) => ({
					compaction: {
						summary: "Summary of earlier request",
						shortSummary: undefined,
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					},
				}));
			},
		],
	);
}, 60_000);

test("a remote steer into the embedding's own run marks it remote until it ends; the next local run is not", async () => {
	await withHost(
		[
			{ content: ["APP-FIRST"], stopReason: "stop", delayMs: 1_500 },
			{ content: ["AFTER-STEER"], stopReason: "stop" },
			{ content: ["LOCAL"], stopReason: "stop" },
		],
		async ({ client, session, mock, atRunStart, atTurnStart, terminal }) => {
			// The embedding starts its own run: it holds no SDK token.
			const own = session.prompt("app prompt");
			await waitFor(() => mock.calls.length === 1, "the app's first model call");
			// A remote client steers into it without naming a run (unfenced).
			const steer = (await client.control("turn.steer", { text: "remote steer" })) as Accepted;
			expect(steer).toMatchObject({ ok: true, result: { accepted: true } });
			await own;
			await session.waitForIdle();
			// The app's run read local at its start and remote from the turn the steer opened.
			expect(atRunStart).toEqual([false]);
			expect(atTurnStart).toEqual([false, true]);
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("remote steer");
			// It stayed the app's run: the steer publishes no terminal of its own.
			expect(terminal(steer.result.commandId)).toBeUndefined();
			// The run ended; the embedding's next run is local again.
			expect(session.isSdkRunActive).toBe(false);
			await session.prompt("local prompt");
			await session.waitForIdle();
			expect(atRunStart).toEqual([false, false]);
			expect(atTurnStart).toEqual([false, true, false]);
		},
	);
}, 60_000);
