import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, type AgentContext, type AgentTool } from "@gajae-code/agent-core";
import type { AttemptRunHandle } from "@gajae-code/agent-core/attempt-scope";
import type { AssistantMessage, Model, ProviderSessionState, Usage } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { createAppendOnlyContextManager } from "@gajae-code/coding-agent/append-only-mode";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { loadExtensions } from "@gajae-code/coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@gajae-code/coding-agent/extensibility/extensions/runner";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import {
	getLatestCompactionEntry,
	loadEntriesFromFile,
	SessionManager,
	SessionManagerTestHooks,
} from "@gajae-code/coding-agent/session/session-manager";
import { getProjectAgentDir, TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";
import { createSdkRunCapability } from "../src/sdk/host/sdk-run-capability";

/**
 * Outcome-contract coverage for cooperative mid-run context maintenance
 * (issue #2035, `AgentSession#runMidRunMaintenance` via the test seam). The
 * decision anchors on the last assistant's `usage.totalTokens` plus trailing
 * tool/steering deltas; the action reuses prune → promote → compact and returns
 * one of `not-needed | pruned | compacted | promoted | failed | aborted`.
 */
describe("AgentSession mid-run maintenance outcomes", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const THRESHOLD = 100_000;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-midrun-maintenance-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		if (session) await session.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	function codexModel(contextWindow: number): Model {
		const model = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!model) throw new Error("Expected bundled openai-codex model to exist");
		return { ...model, contextWindow, maxTokens: 32_768 };
	}

	async function shortCircuitExtensionRunner(sessionManager: SessionManager): Promise<ExtensionRunner> {
		const extensionsDir = path.join(getProjectAgentDir(tempDir.path()), "extensions");
		fs.mkdirSync(extensionsDir, { recursive: true });
		const extensionPath = path.join(extensionsDir, "compaction-short-circuit.ts");
		fs.writeFileSync(
			extensionPath,
			[
				"export default function(pi) {",
				'\tpi.on("session_before_compact", async (event) => {',
				"\t\tconst gate = globalThis.__midrunCompactGate;",
				'\t\tif (gate) await Promise.race([gate, new Promise(resolve => event.signal.addEventListener("abort", resolve, { once: true }))]);',
				"\t\treturn {",
				"\t\t\tcompaction: {",
				'\t\t\t\tsummary: "compacted summary",',
				"\t\t\t\tshortSummary: undefined,",
				"\t\t\t\tfirstKeptEntryId: event.preparation.firstKeptEntryId,",
				"\t\t\t\ttokensBefore: event.preparation.tokensBefore,",
				"\t\t\t\tdetails: {},",
				"\t\t\t},",
				"\t\t};",
				"\t});",
				"}",
			].join("\n"),
		);
		const loaded = await loadExtensions([extensionPath], tempDir.path());
		return new ExtensionRunner(loaded.extensions, loaded.runtime, tempDir.path(), sessionManager, modelRegistry);
	}

	function usage(totalTokens: number, input = totalTokens, output = 0): Usage {
		return {
			input,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}

	function assistant(model: Model, u: Usage, text = "ok"): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: u,
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
	}

	async function buildSession(options: {
		contextWindow?: number;
		shortCircuit?: boolean;
		persisted?: boolean;
		appendOnly?: boolean;
		streamFn?: Agent["streamFn"];
		tools?: AgentTool[];
		settings?: Record<string, unknown>;
	}): Promise<AgentSession> {
		const model = codexModel(options.contextWindow ?? 200_000);
		const sessionManager = options.persisted
			? SessionManager.create(process.cwd(), tempDir.path())
			: SessionManager.inMemory();
		const extensionRunner = options.shortCircuit ? await shortCircuitExtensionRunner(sessionManager) : undefined;
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: options.tools ?? [], messages: [] },
			streamFn: options.streamFn,
			appendOnlyContext: options.appendOnly ? createAppendOnlyContextManager(model.provider) : undefined,
		});
		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.strategy": "context-full",
			"compaction.thresholdTokens": THRESHOLD,
			"contextPromotion.enabled": false,
			...options.settings,
		});
		return new AgentSession({ agent, sessionManager, settings, modelRegistry, extensionRunner });
	}

	/** Seed the agent state + session branch with message_end events, then settle persistence. */
	async function seed(s: AgentSession, messages: readonly unknown[]): Promise<void> {
		for (const message of messages) {
			s.agent.emitExternalEvent({ type: "message_end", message: message as never });
		}
		// Deterministic settlement: wait for every in-flight agent-event handler
		// (including synchronous canonical persistence) and the durable transcript
		// flush, instead of a real-time sleep whose duration is ambiguous under
		// stress. The dispatcher increments #agentEventHandlersInFlight
		// synchronously before this await, and each handler decrements it in its
		// finally, so the settlement promise resolves exactly when the last
		// handler — and therefore its sessionManager.appendMessage/_persist — has
		// finished.
		await s.awaitSessionSettlement();
	}

	/**
	 * Seed a multi-turn conversation whose older turns are summarizable, so
	 * prepareCompaction returns a real preparation. The last assistant carries
	 * `finalUsageTotal` (the mid-run estimate anchor). Pair with a low
	 * `compaction.keepRecentTokens` so the small-content branch still compacts.
	 */
	async function seedCompactableConversation(s: AgentSession, finalUsageTotal: number): Promise<void> {
		const m = s.model!;
		await seed(s, [
			{ role: "user", content: "first request: analyze the earlier work in detail", timestamp: Date.now() },
			assistant(m, usage(1_000), "earlier response one with some content"),
			{ role: "user", content: "second request: continue the analysis thoroughly", timestamp: Date.now() },
			assistant(m, usage(1_000), "earlier response two with more content"),
			{ role: "user", content: "third request: keep going with the plan", timestamp: Date.now() },
			assistant(m, usage(finalUsageTotal), "final response near the window"),
		]);
	}

	function contextOf(s: AgentSession): AgentContext {
		return { systemPrompt: s.state.systemPrompt, messages: s.messages, tools: [] };
	}
	/**
	 * Seed an older large bash tool result (prunable) plus a recent protected
	 * turn fence so mid-run maintenance prefers tool-output eviction.
	 */
	async function seedPrunableToolConversation(
		s: AgentSession,
		output: string,
		finalUsageTotal: number,
		additionalOldOutput?: string,
	): Promise<string> {
		const toolCallId = "evict-call";
		await seed(s, [
			{ role: "user", content: "first request", timestamp: Date.now() },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: toolCallId, name: "bash", arguments: { command: "cat" } },
					...(additionalOldOutput === undefined
						? []
						: [
								{
									type: "toolCall" as const,
									id: "evict-call-secondary",
									name: "bash",
									arguments: { command: "cat secondary" },
								},
							]),
				],
				api: s.model!.api,
				provider: s.model!.provider,
				model: s.model!.id,
				usage: usage(1_000),
				stopReason: "toolUse",
				timestamp: Date.now(),
			},
			{ role: "user", content: "second request", timestamp: Date.now() },
			assistant(s.model!, usage(1_000), "second response"),
			{ role: "user", content: "third request", timestamp: Date.now() },
			assistant(s.model!, usage(finalUsageTotal), "final response"),
		]);
		await seed(s, [
			{
				role: "toolResult",
				toolCallId,
				toolName: "bash",
				content: [{ type: "text", text: output }],
				isError: false,
				timestamp: Date.now(),
			},
			...(additionalOldOutput === undefined
				? []
				: [
						{
							role: "toolResult" as const,
							toolCallId: "evict-call-secondary",
							toolName: "bash",
							content: [{ type: "text" as const, text: additionalOldOutput }],
							isError: false,
							timestamp: Date.now(),
						},
					]),
			{
				role: "toolResult",
				toolCallId: "recent-call",
				toolName: "bash",
				content: [{ type: "text", text: "recent-protected-".repeat(10_000) }],
				isError: false,
				timestamp: Date.now(),
			},
		]);
		await seed(s, [
			{ role: "user", content: "fence request one", timestamp: Date.now() },
			{ role: "user", content: "fence request two", timestamp: Date.now() },
		]);
		return toolCallId;
	}

	async function waitFor(predicate: () => boolean): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (!predicate()) {
			if (Date.now() >= deadline) throw new Error("Timed out waiting for test condition");
			// Yield one event-loop tick so the concurrent maintenance task can
			// progress. A bare microtask yield (Promise.resolve) would starve
			// I/O-backed continuations; Bun.sleep(0) schedules a macrotask tick.
			await Bun.sleep(0);
		}
	}

	for (const observerFailure of ["none", "throw", "reject"] as const) {
		it(`reports exact initial and maintenance successor acceptances without duplicates (${observerFailure})`, async () => {
			let providerCalls = 0;
			let toolCalls = 0;
			const tool: AgentTool = {
				name: "maintenance_probe",
				label: "Maintenance probe",
				description: "Complete a tool iteration before context maintenance",
				parameters: z.object({}),
				async execute() {
					toolCalls++;
					return { content: [{ type: "text", text: "probe complete" }] };
				},
			};
			session = await buildSession({
				shortCircuit: true,
				settings: { "compaction.keepRecentTokens": 10, "todo.reminders": false },
				tools: [tool],
				streamFn: model => {
					const stream = new AssistantMessageEventStream();
					const firstResponse = providerCalls++ === 0;
					const response = assistant(
						model,
						usage(firstResponse ? THRESHOLD + 20_000 : 1_000),
						firstResponse ? "check before continuing" : "completed after maintenance",
					);
					if (firstResponse) {
						response.content.push({
							type: "toolCall",
							id: "maintenance-probe-call",
							name: tool.name,
							arguments: {},
						});
					} else response.stopReason = "stop";
					queueMicrotask(() => {
						stream.push({ type: "start", partial: response });
						stream.push({ type: "done", reason: firstResponse ? "toolUse" : "stop", message: response });
					});
					return stream;
				},
			});
			await seedCompactableConversation(session, 1_000);
			const accepted: AttemptRunHandle[] = [];
			const completed: Extract<AgentSessionEvent, { type: "agent_end" }>[] = [];
			const checkpoints: Extract<AgentSessionEvent, { type: "agent_end" }>[] = [];
			const acceptanceCountsAtStart: number[] = [];
			session.agent.subscribe(event => {
				if (event.type === "agent_start") acceptanceCountsAtStart.push(accepted.length);
				if (event.type === "agent_end" && event.stopReason === "maintenance") checkpoints.push(event);
			});
			session.subscribe(event => {
				if (event.type === "agent_end") completed.push(event);
			});

			const continueRun = session.agent.continue.bind(session.agent);
			const continuationSpy = vi.spyOn(session.agent, "continue").mockImplementation(options =>
				continueRun({
					...options,
					onRunAccepted: (handle, acceptance) => {
						// Replay the same real acceptance to exercise deduplication; do not
						// replace the loop, maintenance, or the actual accepted handle.
						options?.onRunAccepted?.(handle, acceptance);
						options?.onRunAccepted?.(handle, acceptance);
					},
				}),
			);
			try {
				await session.prompt("continue through real context maintenance", {
					onRunAccepted: handle => {
						accepted.push(handle);
						if (observerFailure === "throw") throw new Error("sync acceptance observer failure");
						if (observerFailure === "reject")
							return Promise.reject(new Error("async acceptance observer failure"));
					},
				});
				await session.awaitSessionSettlement();
				expect(continuationSpy).toHaveBeenCalledTimes(1);
			} finally {
				continuationSpy.mockRestore();
			}

			expect(providerCalls).toBe(2);
			expect(toolCalls).toBe(1);
			expect(checkpoints).toHaveLength(1);
			expect(checkpoints[0].maintenanceOutcome).toBe("compacted");
			expect(accepted).toHaveLength(2);
			expect(new Set(accepted).size).toBe(2);
			expect(accepted[1].logicalRunId).toBe(accepted[0].logicalRunId);
			expect(accepted[1].scope).not.toBe(accepted[0].scope);
			// The loop mints its next tool-iteration scope before maintenance runs,
			// so the raw checkpoint does not carry the initial accepted handle's scope.
			expect(checkpoints[0].scope).not.toBe(accepted[0].scope);
			expect(acceptanceCountsAtStart).toEqual([1]);
			expect(completed).toHaveLength(1);
			expect(completed[0].stopReason).toBe("completed");
			expect(completed[0].scope).toBe(accepted[1].scope);

			const subsequentAccepted: AttemptRunHandle[] = [];
			await session.prompt("an unrelated subsequent prompt", {
				onRunAccepted: handle => {
					subsequentAccepted.push(handle);
				},
			});
			await session.awaitSessionSettlement();
			expect(subsequentAccepted).toHaveLength(1);
			expect(subsequentAccepted[0].logicalRunId).not.toBe(accepted[0].logicalRunId);
			expect(accepted).toHaveLength(2);
			expect(providerCalls).toBe(3);
			expect(completed).toHaveLength(2);
			expect(completed[1].stopReason).toBe("completed");
			expect(completed[1].scope).toBe(subsequentAccepted[0].scope);
		});
	}

	it("a remote steer a maintenance continuation takes joins the run as remote input without handing it its SDK token", async () => {
		let providerCalls = 0;
		const atCall: boolean[] = [];
		let remoteSteer: unknown;
		const tool: AgentTool = {
			name: "maintenance_probe",
			label: "Maintenance probe",
			description: "Complete a tool iteration before context maintenance",
			parameters: z.object({}),
			async execute() {
				// A remote client steers into the embedding's own run while the tool runs.
				await session.sendUserMessage("remote steer", {
					deliverAs: "steer",
					sdkRunCapability: createSdkRunCapability("remote-maintenance-steer"),
				});
				remoteSteer = session.agent
					.snapshotQueues()
					.steering.find(message => JSON.stringify(message).includes("remote steer"));
				return { content: [{ type: "text", text: "probe complete" }] };
			},
		};
		session = await buildSession({
			shortCircuit: true,
			settings: { "compaction.keepRecentTokens": 10, "todo.reminders": false },
			tools: [tool],
			streamFn: model => {
				atCall.push(session.isSdkRunActive);
				const stream = new AssistantMessageEventStream();
				const firstResponse = providerCalls++ === 0;
				const response = assistant(
					model,
					usage(firstResponse ? THRESHOLD + 20_000 : 1_000),
					firstResponse ? "check before continuing" : "completed after maintenance",
				);
				if (firstResponse)
					response.content.push({
						type: "toolCall",
						id: "maintenance-probe-call",
						name: tool.name,
						arguments: {},
					});
				else response.stopReason = "stop";
				queueMicrotask(() => {
					stream.push({ type: "start", partial: response });
					stream.push({ type: "done", reason: firstResponse ? "toolUse" : "stop", message: response });
				});
				return stream;
			},
		});
		await seedCompactableConversation(session, 1_000);
		// The SDK tokens the session reports to its extensions (the SDK host reads them from there).
		const reportedTokens: unknown[] = [];
		const runner = session.extensionRunner;
		if (!runner) throw new Error("Expected an extension runner");
		const emit = runner.emit.bind(runner);
		const emitSpy = vi.spyOn(runner, "emit").mockImplementation((event => {
			const { sdkRunToken, sdkRunTokens } = event as { sdkRunToken?: unknown; sdkRunTokens?: unknown };
			if (sdkRunToken !== undefined) reportedTokens.push(sdkRunToken);
			if (Array.isArray(sdkRunTokens)) reportedTokens.push(...sdkRunTokens);
			return emit(event as never);
		}) as typeof runner.emit);
		// The maintenance continuation that resumes the run reports the queued remote steer as taken
		// at its acceptance (`consumedQueuedMessages`), as `continue()` does when it drains queued
		// steering from an assistant tail.
		const continueRun = session.agent.continue.bind(session.agent);
		const continuationSpy = vi.spyOn(session.agent, "continue").mockImplementation(options =>
			continueRun({
				...options,
				onRunAccepted: (handle, acceptance) =>
					options?.onRunAccepted?.(handle, {
						consumedQueuedMessages: [
							...acceptance.consumedQueuedMessages,
							...(remoteSteer ? [remoteSteer as never] : []),
						],
					}),
			}),
		);
		try {
			await session.prompt("continue through real context maintenance");
			await session.awaitSessionSettlement();
			expect(continuationSpy).toHaveBeenCalledTimes(1);
		} finally {
			continuationSpy.mockRestore();
			emitSpy.mockRestore();
		}
		expect(remoteSteer).toBeDefined();
		expect(providerCalls).toBe(2);
		// The embedding's own run: local before the steer, remote input once it took the steer.
		expect(atCall).toEqual([false, true]);
		// The run kept its own (absent) SDK ownership: the steer's token never became the run's, so no
		// run event names it to the SDK host, which never registered it.
		expect(reportedTokens).not.toContain("remote-maintenance-steer");
		expect(session.isSdkRunActive).toBe(false);
	});

	it("keeps the embedding's own run remote through a maintenance continuation after a remote steer joined it", async () => {
		let providerCalls = 0;
		const atCall: boolean[] = [];
		const steerTool: AgentTool = {
			name: "steer_probe",
			label: "Steer probe",
			description: "Lets a remote client steer into the run",
			parameters: z.object({}),
			async execute() {
				// A remote client steers into the embedding's own run while the tool runs.
				await session.sendUserMessage("remote steer", {
					deliverAs: "steer",
					sdkRunCapability: createSdkRunCapability("remote-steer-before-maintenance"),
				});
				return { content: [{ type: "text", text: "steered" }] };
			},
		};
		const maintenanceTool: AgentTool = {
			name: "maintenance_probe",
			label: "Maintenance probe",
			description: "Complete a tool iteration before context maintenance",
			parameters: z.object({}),
			async execute() {
				return { content: [{ type: "text", text: "probe complete" }] };
			},
		};
		session = await buildSession({
			shortCircuit: true,
			settings: { "compaction.keepRecentTokens": 10, "todo.reminders": false },
			tools: [steerTool, maintenanceTool],
			streamFn: model => {
				atCall.push(session.isSdkRunActive);
				const call = providerCalls++;
				const stream = new AssistantMessageEventStream();
				// The turn the steer opens crosses the threshold, so maintenance runs after its tool.
				const response = assistant(model, usage(call === 1 ? THRESHOLD + 20_000 : 1_000), `turn ${call}`);
				const tool = call === 0 ? steerTool : call === 1 ? maintenanceTool : undefined;
				if (tool) response.content.push({ type: "toolCall", id: `call-${call}`, name: tool.name, arguments: {} });
				else response.stopReason = "stop";
				queueMicrotask(() => {
					stream.push({ type: "start", partial: response });
					stream.push({ type: "done", reason: tool ? "toolUse" : "stop", message: response });
				});
				return stream;
			},
		});
		await seedCompactableConversation(session, 1_000);
		const continuationSpy = vi.spyOn(session.agent, "continue");
		try {
			await session.prompt("continue through real context maintenance");
			await session.awaitSessionSettlement();
			expect(continuationSpy).toHaveBeenCalledTimes(1);
		} finally {
			continuationSpy.mockRestore();
		}
		expect(providerCalls).toBe(3);
		// Local before the steer; the steer's turn and the maintenance continuation carry its remote input.
		expect(atCall).toEqual([false, true, true]);
		expect(session.isSdkRunActive).toBe(false);
	});

	it("estimates on last-assistant totalTokens, not the prompt-only anchor", async () => {
		session = await buildSession({});
		const model = session.model!;
		// input(prompt-only)=50k but totalTokens(input+output)=100k. The mid-run
		// estimate must use totalTokens, so it cannot be near the 50k prompt anchor.
		const estimate = session.estimateMidRunContextTokensForTests([
			{ role: "user", content: "hi", timestamp: Date.now() } as never,
			assistant(model, usage(100_000, 50_000, 50_000)),
		]);
		expect(estimate).toBeGreaterThanOrEqual(100_000);
	});

	it("adds trailing tool-result deltas to the totalTokens anchor", async () => {
		session = await buildSession({});
		const model = session.model!;
		const base = [{ role: "user", content: "hi", timestamp: Date.now() } as never, assistant(model, usage(90_000))];
		const withTrailing = [
			...base,
			{
				role: "toolResult",
				toolCallId: "t1",
				toolName: "read",
				content: [{ type: "text", text: "x".repeat(40_000) }],
				timestamp: Date.now(),
			} as never,
		];
		const baseEstimate = session.estimateMidRunContextTokensForTests(base);
		const trailingEstimate = session.estimateMidRunContextTokensForTests(withTrailing);
		expect(baseEstimate).toBe(90_000);
		expect(trailingEstimate).toBeGreaterThan(baseEstimate);
	});

	it("returns not-needed below the threshold", async () => {
		session = await buildSession({});
		const model = session.model!;
		await seed(session, [
			{ role: "user", content: "hi", timestamp: Date.now() } as never,
			assistant(model, usage(10_000)),
		]);
		expect(await session.runMidRunMaintenanceForTests(contextOf(session))).toBe("not-needed");
	});

	it("returns not-needed at exactly the threshold and maintains just past it", async () => {
		session = await buildSession({ shortCircuit: true, settings: { "compaction.keepRecentTokens": 10 } });
		const model = session.model!;
		await seed(session, [
			{ role: "user", content: "hi", timestamp: Date.now() } as never,
			assistant(model, usage(THRESHOLD)),
		]);
		// shouldCompact is strictly greater-than, so exactly-at-threshold does not maintain.
		expect(await session.runMidRunMaintenanceForTests(contextOf(session))).toBe("not-needed");

		const over = await buildSession({ shortCircuit: true, settings: { "compaction.keepRecentTokens": 10 } });
		await seedCompactableConversation(over, THRESHOLD + 5_000);
		expect(
			await over.runMidRunMaintenanceForTests({
				systemPrompt: over.state.systemPrompt,
				messages: over.messages,
				tools: [],
			}),
		).toBe("compacted");
		await over.dispose();
	});

	it("returns not-needed when auto maintenance is disabled or strategy is off", async () => {
		session = await buildSession({ settings: { "compaction.strategy": "off" } });
		const model = session.model!;
		await seed(session, [
			{ role: "user", content: "hi", timestamp: Date.now() } as never,
			assistant(model, usage(THRESHOLD * 3)),
		]);
		expect(await session.runMidRunMaintenanceForTests(contextOf(session))).toBe("not-needed");
	});

	it("compacts above the threshold and resets the codex provider session (prompt-cache epoch)", async () => {
		session = await buildSession({ shortCircuit: true, settings: { "compaction.keepRecentTokens": 10 } });
		const closeSpy = () => {
			closed++;
		};
		let closed = 0;
		session.providerSessionState.set("openai-codex-responses", { close: closeSpy } satisfies ProviderSessionState);

		await seedCompactableConversation(session, THRESHOLD * 3);
		const before = getLatestCompactionEntry(session.sessionManager.getBranch());
		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));

		expect(outcome).toBe("compacted");
		const after = getLatestCompactionEntry(session.sessionManager.getBranch());
		expect(after).not.toBeNull();
		expect(after?.id).not.toBe(before?.id ?? null);
		// History was rewritten, so the codex websocket session (previous_response_id)
		// was closed to start a clean provider/prompt-cache epoch.
		expect(closed).toBe(1);
	});

	it("selects a larger-context promotion target instead of compacting", async () => {
		const sessionManager = SessionManager.inMemory();
		const sparkModel = modelRegistry.find("openai-codex", "gpt-5.3-codex-spark");
		const largeModel = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!sparkModel || !largeModel) throw new Error("Expected codex spark + large models");
		const startModel = { ...sparkModel, contextWindow: 150_000 };
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model: startModel, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.strategy": "context-full",
				"compaction.thresholdTokens": THRESHOLD,
				"contextPromotion.enabled": true,
			}),
			modelRegistry,
		});
		let closed = 0;
		const previousProviderSessionState = session.providerSessionState;
		previousProviderSessionState.set("openai-codex-responses", {
			close: () => closed++,
		} satisfies ProviderSessionState);
		await seed(session, [
			{ role: "user", content: "hi", timestamp: Date.now() } as never,
			assistant(startModel, usage(THRESHOLD * 1.2)),
			assistant(startModel, usage(THRESHOLD * 1.2)),
		]);

		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
		expect(outcome).toBe("promoted");
		expect(session.model?.contextWindow).toBeGreaterThan(startModel.contextWindow!);
		expect(session.providerSessionState).not.toBe(previousProviderSessionState);
		expect(closed).toBe(0);
		expect(getLatestCompactionEntry(session.sessionManager.getBranch())).toBeNull();
	});

	it("rolls back a temporary promotion scope when cancellation lands after the model switch", async () => {
		const sessionManager = SessionManager.inMemory();
		const sparkModel = modelRegistry.find("openai-codex", "gpt-5.3-codex-spark");
		const largeModel = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!sparkModel || !largeModel) throw new Error("Expected codex spark + large models");
		const startModel = { ...sparkModel, contextWindow: 150_000 };
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model: startModel, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.strategy": "context-full",
				"compaction.thresholdTokens": THRESHOLD,
				"contextPromotion.enabled": true,
			}),
			modelRegistry,
		});
		const previousProviderSessionState = session.providerSessionState;
		previousProviderSessionState.set("openai-codex-responses", { close: () => {} });
		await seed(session, [
			{ role: "user", content: "hi", timestamp: Date.now() } as never,
			assistant(startModel, usage(THRESHOLD * 1.2)),
		]);
		const cancellation = new AbortController();
		const originalSetModelTemporary = session.setModelTemporary.bind(session);
		session.setModelTemporary = async (...args) => {
			const scope = await originalSetModelTemporary(...args);
			cancellation.abort();
			return scope;
		};

		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session), {
			signal: cancellation.signal,
			awaitEventDrain: async () => {},
		});

		expect(outcome).toBe("aborted");
		expect(session.model?.id).toBe(startModel.id);
		expect(session.providerSessionState).toBe(previousProviderSessionState);
	});

	it("returns failed when compaction cannot proceed (no compaction backend)", async () => {
		// No short-circuit extension and the runtime model registry exposes no
		// usable compaction candidate, so #runAutoCompaction skips without a new
		// compaction entry — reported as an explicit failure so the run still resumes.
		session = await buildSession({ shortCircuit: false });
		const model = session.model!;
		await seed(session, [
			{ role: "user", content: "hi", timestamp: Date.now() } as never,
			assistant(model, usage(THRESHOLD * 3)),
			assistant(model, usage(THRESHOLD * 3)),
		]);
		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
		expect(outcome).toBe("failed");
		expect(getLatestCompactionEntry(session.sessionManager.getBranch())).toBeNull();
	});

	/**
	 * One oversized early message (a pasted transcript) and a short tail: the
	 * keep window reaches back past the only cut point, so prepareCompaction has
	 * nothing to summarize and the compaction is skipped.
	 */
	async function seedUncompactableConversation(s: AgentSession, finalUsageTotal: number): Promise<void> {
		const m = s.model!;
		await seed(s, [
			{ role: "user", content: `pasted transcript: ${"x".repeat(600_000)}`, timestamp: Date.now() },
			assistant(m, usage(finalUsageTotal - 5_000), "read it"),
			{ role: "user", content: "next question", timestamp: Date.now() },
			assistant(m, usage(finalUsageTotal), "answer"),
		]);
	}

	it("sends the unchanged context when nothing is compactable and it still fits the window", async () => {
		// Default auto threshold on a 1M window is the 300k ceiling; 320k crosses it
		// but leaves the request far from the window.
		session = await buildSession({
			contextWindow: 1_000_000,
			shortCircuit: true,
			settings: { "compaction.thresholdTokens": -1 },
		});
		await seedUncompactableConversation(session, 320_000);
		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
		expect(outcome).toBe("not-needed");
		expect(getLatestCompactionEntry(session.sessionManager.getBranch())).toBeNull();
	});

	it("sends the unchanged context on a window below the ceiling when nothing is compactable and it fits", async () => {
		// A 272k window sits below the 300k ceiling, so the default threshold is the
		// window minus its 15% reserve (231,200). 240k crosses it and still fits the
		// window with the configured reserve.
		session = await buildSession({
			contextWindow: 272_000,
			shortCircuit: true,
			settings: { "compaction.thresholdTokens": -1 },
		});
		await seedUncompactableConversation(session, 240_000);
		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
		expect(outcome).toBe("not-needed");
		expect(getLatestCompactionEntry(session.sessionManager.getBranch())).toBeNull();
	});

	it("still fails when nothing is compactable and the context no longer fits the window", async () => {
		session = await buildSession({
			contextWindow: 340_000,
			shortCircuit: true,
			settings: { "compaction.thresholdTokens": -1 },
		});
		await seedUncompactableConversation(session, 330_000);
		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
		expect(outcome).toBe("failed");
		expect(getLatestCompactionEntry(session.sessionManager.getBranch())).toBeNull();
	});

	it("releases the run context when a committed prune is followed by a skipped compaction that fits", async () => {
		// The prune estimate counts both old outputs, but only one is published,
		// so the committed prune leaves the estimate above the 300k ceiling. The
		// keep window covers the whole remaining history, so compaction is skipped
		// while the context still fits the 1M window: the run must resume on the
		// rewritten history instead of sending its pre-prune snapshot.
		session = await buildSession({
			persisted: true,
			contextWindow: 1_000_000,
			shortCircuit: true,
			settings: { "compaction.thresholdTokens": -1, "compaction.keepRecentTokens": 150_000 },
		});
		const output = "evictable-output-".repeat(3_000);
		const retainedOutput = "retained-output-".repeat(2_500);
		await seedPrunableToolConversation(session, output, 239_000, retainedOutput);
		const artifactManager = session.sessionManager.getArtifactManager();
		expect(artifactManager).not.toBeNull();
		if (!artifactManager) return;
		const originalPublishExactText = artifactManager.publishExactText.bind(artifactManager);
		artifactManager.publishExactText = async (text, options) =>
			text === retainedOutput
				? { outcome: "unavailable", diagnostic: "injected unavailable publication" }
				: await originalPublishExactText(text, options);
		try {
			const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
			expect(outcome).toBe("pruned");
		} finally {
			artifactManager.publishExactText = originalPublishExactText;
		}
		expect(session.messages.some(message => JSON.stringify(message).includes(output))).toBe(false);
		expect(session.messages.some(message => JSON.stringify(message).includes(retainedOutput))).toBe(true);
		expect(getLatestCompactionEntry(session.sessionManager.getBranch())).toBeNull();
	}, 30_000);

	it("does not double-compact while a compaction is already in flight", async () => {
		session = await buildSession({ shortCircuit: true, settings: { "compaction.keepRecentTokens": 10 } });
		await seedCompactableConversation(session, THRESHOLD * 3);
		// Block a long-lived idle compaction at session_before_compact so
		// isCompacting stays true, then confirm the mid-run checkpoint yields the
		// context instead of stacking a second (double) compaction underneath it.
		const gate = Promise.withResolvers<void>();
		(globalThis as { __midrunCompactGate?: Promise<void> }).__midrunCompactGate = gate.promise;
		try {
			const inFlight = session.runIdleCompaction();
			// Wait for the compaction to reach the controller-assignment point
			// (isCompacting=true) using event-loop tick yields instead of fixed
			// real-time sleeps. The deadline is a safety bound, not pacing.
			const deadline = Date.now() + 5_000;
			while (!session.isCompacting && Date.now() < deadline) await Bun.sleep(0);
			expect(session.isCompacting).toBe(true);

			const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
			expect(outcome).toBe("not-needed");

			gate.resolve();
			await inFlight;
		} finally {
			(globalThis as { __midrunCompactGate?: Promise<void> }).__midrunCompactGate = undefined;
		}
	});
	it("T2 canonically persists paired tool results and distinct steering before a prune rewrite", async () => {
		session = await buildSession({ shortCircuit: true });
		let closed = 0;
		session.providerSessionState.set("openai-codex-responses", {
			close: () => closed++,
		} satisfies ProviderSessionState);
		const m = session.model!;
		const pairedToolResult = {
			role: "toolResult",
			toolCallId: "paired-result",
			toolName: "noop",
			content: [{ type: "text", text: "paired output" }],
			timestamp: Date.now(),
		};
		await seed(session, [
			{ role: "user", content: "earlier request", timestamp: Date.now() },
			{
				role: "toolResult",
				toolCallId: "old-output-1",
				toolName: "bash",
				content: [{ type: "text", text: "x".repeat(120_000) }],
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "old-output-3",
				toolName: "bash",
				content: [{ type: "text", text: "z".repeat(120_000) }],
				timestamp: Date.now(),
			},
			{
				role: "toolResult",
				toolCallId: "old-output-2",
				toolName: "bash",
				content: [{ type: "text", text: "y".repeat(120_000) }],
				timestamp: Date.now(),
			},
			assistant(m, usage(THRESHOLD + 1)),
			pairedToolResult,
			{ role: "user", content: "first distinct steering", timestamp: Date.now() },
			{ role: "user", content: "second distinct steering", timestamp: Date.now() },
		]);

		// Canonical entry order equals emission order, so the three large orphan
		// tool results land before the recent user turns and sit outside the
		// protectRecentTurns: 2 fence. They are therefore prunable, and prune —
		// the cheaper preferred rewrite — legitimately wins over compaction.
		// The assertions below prove the fence classification is what changed:
		// the protected paired result and both steering messages survive the
		// rewrite, and the codex provider epoch is still reset.
		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
		expect(outcome).toBe("pruned");
		const persisted = session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message"
					? [entry.message as { role?: string; toolCallId?: string; content?: unknown }]
					: [],
			);
		expect(persisted.filter(message => message.toolCallId === "paired-result")).toHaveLength(1);
		expect(
			persisted.filter(message => message.role === "user" && message.content === "first distinct steering"),
		).toHaveLength(1);
		expect(
			persisted.filter(message => message.role === "user" && message.content === "second distinct steering"),
		).toHaveLength(1);
		expect(closed).toBeGreaterThanOrEqual(1);
	});

	it("fails closed when tool-output artifact persistence is unavailable", async () => {
		let artifactInstallAttempts = 0;
		SessionManagerTestHooks.beforeEphemeralArtifactManagerInstall = async () => {
			artifactInstallAttempts++;
			throw new Error("injected ephemeral artifact install failure");
		};
		try {
			session = await buildSession({ settings: { "compaction.keepRecentTokens": 10 } });
			const output = "unavailable-output-".repeat(15_000);
			const toolCallId = await seedPrunableToolConversation(session, output, 1_000);
			const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
			expect(outcome).toBe("failed");
			expect(artifactInstallAttempts).toBe(1);
			const entry = session.sessionManager
				.getBranch()
				.find(
					(candidate): candidate is Extract<typeof candidate, { type: "message" }> =>
						candidate.type === "message" &&
						candidate.message.role === "toolResult" &&
						candidate.message.toolCallId === toolCallId,
				);
			expect(entry?.type).toBe("message");
			if (entry?.type !== "message" || entry.message.role !== "toolResult") return;
			expect(entry.message.content).toEqual([{ type: "text", text: output }]);
		} finally {
			SessionManagerTestHooks.beforeEphemeralArtifactManagerInstall = undefined;
		}
	}, 15_000);

	it("keeps canonical output when exact publication is incomplete", async () => {
		session = await buildSession({ persisted: true, settings: { "compaction.keepRecentTokens": 10 } });
		const output = "incomplete-output-".repeat(700_000);
		const toolCallId = await seedPrunableToolConversation(session, output, 1_000);
		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
		expect(outcome).toBe("failed");
		const entry = session.sessionManager
			.getBranch()
			.find(
				(candidate): candidate is Extract<typeof candidate, { type: "message" }> =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolCallId === toolCallId,
			);
		expect(entry?.type).toBe("message");
		if (entry?.type !== "message" || entry.message.role !== "toolResult") return;
		expect(entry.message.content).toEqual([{ type: "text", text: output }]);
		expect((await session.sessionManager.getArtifactManager()?.listFiles()) ?? []).toEqual([]);
	}, 90_000);

	it("keeps canonical output when exact publication fails after planning", async () => {
		session = await buildSession({ persisted: true, settings: { "compaction.keepRecentTokens": 10 } });
		const output = "publication-failure-output-".repeat(15_000);
		const secondaryOutput = "secondary-publication-failure-output-".repeat(500);
		const toolCallId = await seedPrunableToolConversation(session, output, 1_000, secondaryOutput);
		const artifactManager = session.sessionManager.getArtifactManager();
		expect(artifactManager).not.toBeNull();
		if (!artifactManager) return;
		const originalPublishExactText = artifactManager.publishExactText.bind(artifactManager);
		let publicationAttempts = 0;
		artifactManager.publishExactText = async (...args) => {
			publicationAttempts++;
			if (publicationAttempts === 1) return await originalPublishExactText(...args);
			return {
				outcome: "failed",
				diagnostic: "injected publication failure",
			};
		};
		try {
			const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
			expect(outcome).toBe("failed");
			expect(publicationAttempts).toBe(2);
		} finally {
			artifactManager.publishExactText = originalPublishExactText;
		}
		const entry = session.sessionManager
			.getBranch()
			.find(
				(candidate): candidate is Extract<typeof candidate, { type: "message" }> =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolCallId === toolCallId,
			);
		expect(entry?.type).toBe("message");
		if (entry?.type !== "message" || entry.message.role !== "toolResult") return;
		expect(entry.message.content).toEqual([{ type: "text", text: output }]);
		const secondaryEntry = session.sessionManager
			.getBranch()
			.find(
				(candidate): candidate is Extract<typeof candidate, { type: "message" }> =>
					candidate.type === "message" &&
					candidate.message.role === "toolResult" &&
					candidate.message.toolCallId === "evict-call-secondary",
			);
		expect(secondaryEntry?.type).toBe("message");
		if (secondaryEntry?.type === "message" && secondaryEntry.message.role === "toolResult")
			expect(secondaryEntry.message.content).toEqual([{ type: "text", text: secondaryOutput }]);
		const artifactFiles = await artifactManager.listFiles();
		expect(artifactFiles.filter(file => file.endsWith(".evicted.log"))).toEqual([]);
		expect(artifactFiles).toEqual([".artifact-id-0"]);
	}, 30_000);

	it("commits persisted tool-output eviction through production maintenance and releases append-only retainers", async () => {
		session = await buildSession({
			persisted: true,
			appendOnly: true,
			settings: { "provider.appendOnlyContext": "on", "compaction.keepRecentTokens": 10 },
		});
		const output = "evictable-output-".repeat(35_000);
		const toolCallId = await seedPrunableToolConversation(session, output, 1_000);
		const appendOnly = session.agent.appendOnlyContext;
		expect(appendOnly).not.toBeUndefined();
		appendOnly?.syncMessages([{ role: "user", content: "provider-retained-marker" }]);
		expect(appendOnly?.log.length).toBe(1);
		let closed = 0;
		session.providerSessionState.set("openai-codex-responses", {
			close: () => closed++,
		} satisfies ProviderSessionState);

		const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
		expect(outcome).toBe("pruned");
		expect(closed).toBe(1);
		expect(appendOnly?.log.length).toBe(0);
		expect(session.messages.some(message => JSON.stringify(message).includes(output))).toBe(false);

		const persisted = session.sessionManager
			.getBranch()
			.find(
				(entry): entry is Extract<typeof entry, { type: "message" }> =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolCallId === toolCallId,
			);
		expect(persisted).toBeDefined();
		if (persisted?.type !== "message" || persisted.message.role !== "toolResult") return;
		const details = persisted.message.details as { meta?: { eviction?: unknown } } | undefined;
		expect(details?.meta?.eviction).toBeDefined();
		if (!details?.meta?.eviction) return;
		expect(await session.sessionManager.rehydrateToolResultMessage(details.meta.eviction)).toBe(output);
	});

	it("restores the durable transcript when downstream agent replacement fails after rewrite", async () => {
		session = await buildSession({ persisted: true, contextWindow: 200_000 });
		const model = session.model!;
		const oldOutput = `rollback-candidate-${"x".repeat(180_000)}`;
		const messages = [
			{ role: "user", content: "first request", timestamp: Date.now() },
			{
				role: "toolResult",
				toolCallId: "rollback-old",
				toolName: "bash",
				content: [{ type: "text", text: oldOutput }],
				timestamp: Date.now(),
			},
			assistant(model, usage(1_000), "first response"),
			{ role: "user", content: "second request", timestamp: Date.now() },
			{
				role: "toolResult",
				toolCallId: "rollback-new",
				toolName: "bash",
				content: [{ type: "text", text: "newer output".repeat(30_000) }],
				timestamp: Date.now(),
			},
			assistant(model, usage(1_000), "second response"),
			{ role: "user", content: "third request", timestamp: Date.now() },
			assistant(model, usage(THRESHOLD + 20_000), "final response"),
		];
		for (const message of messages) {
			session.agent.appendMessage(message as never);
			session.sessionManager.appendMessage(message as never);
		}
		await session.sessionManager.flush();
		const sessionFile = session.sessionManager.getSessionFile();
		expect(sessionFile).toBeDefined();
		if (!sessionFile) return;

		const originalReplaceMessages = session.agent.replaceMessages.bind(session.agent);
		let failNextReplace = true;
		session.agent.replaceMessages = (...args) => {
			if (failNextReplace) {
				failNextReplace = false;
				throw new Error("downstream agent replacement failed");
			}
			return originalReplaceMessages(...args);
		};
		try {
			await expect(session.runMidRunMaintenanceForTests(contextOf(session))).rejects.toThrow(
				/downstream agent replacement failed/,
			);
		} finally {
			session.agent.replaceMessages = originalReplaceMessages;
		}

		const restoredEntries = await loadEntriesFromFile(sessionFile);
		const restored = restoredEntries.find(
			(entry): entry is Extract<typeof entry, { type: "message" }> =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolCallId === "rollback-old",
		);
		expect(restored).toBeDefined();
		if (restored?.type !== "message") return;
		const restoredMessage = restored.message as { role: "toolResult"; content: unknown; prunedAt?: unknown };
		expect(restoredMessage.content).toEqual([{ type: "text", text: oldOutput }]);
		expect(restoredMessage.prunedAt).toBeUndefined();
		const artifacts = session.sessionManager.getArtifactManager();
		expect(artifacts).not.toBeNull();
		if (artifacts) expect((await artifacts.listFiles()).filter(file => file.endsWith(".evicted.log"))).toEqual([]);
	});

	it("cleans a held EventStream consumer barrier before it can flush or rewrite", async () => {
		for (const operation of ["abort", "dispose", "disconnect"] as const) {
			const s = await buildSession({ shortCircuit: true });
			session = s;
			await seed(s, [
				{ role: "user", content: "barrier request", timestamp: Date.now() },
				assistant(s.model!, usage(THRESHOLD * 3)),
			]);
			const stream = new AssistantMessageEventStream();
			const consumerReady = Promise.withResolvers<void>();
			const heldConsumer = Promise.withResolvers<void>();
			const consumer = (async () => {
				for await (const _event of stream) {
					consumerReady.resolve();
					await heldConsumer.promise;
				}
			})();
			stream.push({ type: "start", partial: assistant(s.model!, usage(1)) });
			await consumerReady.promise;
			let flushCount = 0;
			const manager = s.sessionManager as unknown as { flush: () => Promise<void> };
			const originalFlush = manager.flush.bind(manager);
			manager.flush = async () => {
				flushCount++;
				return originalFlush();
			};
			const maintenance = s.runMidRunMaintenanceForTests(contextOf(s), {
				signal: new AbortController().signal,
				awaitEventDrain: signal => stream.waitForConsumerDrain(signal),
			});
			await waitFor(
				() => s.activeMidRunBarrierCountForTests === 1 && stream.pendingConsumerDrainCountForTests === 1,
			);
			expect(flushCount).toBe(0);

			if (operation === "abort") await s.abort();
			else if (operation === "dispose") await s.dispose();
			else await s.newSession();

			expect(s.activeMidRunBarrierCountForTests).toBe(0);
			expect(stream.pendingConsumerDrainCountForTests).toBe(0);
			if (operation === "abort") expect(flushCount).toBe(0);

			expect(await maintenance).toBe("aborted");
			expect(getLatestCompactionEntry(s.sessionManager.getBranch())).toBeNull();
			heldConsumer.resolve();
			stream.end();
			await consumer;
			if (operation === "abort") expect(flushCount).toBe(0);
		}
	});

	it("fails closed when tool-output eviction artifacts are unavailable", async () => {
		// Force ephemeral artifact-manager install failure so ensureArtifactManager
		// returns null. Mid-run maintenance must not report a successful prune that
		// skipped durable eviction — outcome is failed and original tool text remains.
		SessionManagerTestHooks.beforeEphemeralArtifactManagerInstall = async () => {
			throw new Error("injected ephemeral artifact install failure");
		};
		try {
			session = await buildSession({ settings: { "compaction.keepRecentTokens": 10 } });
			const output = "unavailable-output-".repeat(35_000);
			const toolCallId = await seedPrunableToolConversation(session, output, 1_000);
			const outcome = await session.runMidRunMaintenanceForTests(contextOf(session));
			expect(outcome).toBe("failed");
			const entry = session.sessionManager
				.getBranch()
				.find(
					(candidate): candidate is Extract<typeof candidate, { type: "message" }> =>
						candidate.type === "message" &&
						candidate.message.role === "toolResult" &&
						candidate.message.toolCallId === toolCallId,
				);
			expect(entry?.type).toBe("message");
			if (entry?.type !== "message" || entry.message.role !== "toolResult") return;
			expect(entry.message.content).toEqual([{ type: "text", text: output }]);
		} finally {
			SessionManagerTestHooks.beforeEphemeralArtifactManagerInstall = undefined;
		}
	}, 45_000);

	it("T6 attempts identical provider-response anchors at most once", async () => {
		session = await buildSession({ shortCircuit: false });
		await seed(session, [
			{ role: "user", content: "anti-wedge request", timestamp: Date.now() },
			assistant(session.model!, usage(THRESHOLD * 3)),
		]);
		expect(await session.runMidRunMaintenanceForTests(contextOf(session))).toBe("failed");
		expect(await session.runMidRunMaintenanceForTests(contextOf(session))).toBe("not-needed");
	});
});
