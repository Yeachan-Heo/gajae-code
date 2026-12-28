import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	Agent,
	type AgentEvent,
	type AgentTool,
	type StreamFn,
	setAgentTerminalOwnerContext,
} from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";

import type { AssistantMessage, Model, StopReason } from "@gajae-code/ai";

import { getBundledModel } from "@gajae-code/ai/models";
import { isProviderResolvedToolCall, kProviderResolvedToolCall } from "@gajae-code/ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import * as pythonExecutor from "@gajae-code/coding-agent/eval/py/executor";
import { loadExtensions } from "@gajae-code/coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@gajae-code/coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@gajae-code/coding-agent/extensibility/extensions/types";
import { ExtensionUiController } from "@gajae-code/coding-agent/modes/controllers/extension-ui-controller";
import type { InteractiveModeContext } from "@gajae-code/coding-agent/modes/types";
import { createSdkOperatorControls } from "@gajae-code/coding-agent/sdk/operator-controls";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "@gajae-code/coding-agent/session/messages";
import {
	buildSessionContext,
	getLatestCompactionEntry,
	SessionManager,
} from "@gajae-code/coding-agent/session/session-manager";
import { getProjectAgentDir, hookFetch, TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";
import { auditForNextCut, selectedAuditDetails } from "../src/fresh-audit/compaction";
import {
	continueWithAudit,
	pendingAuditForCompaction,
	preserveAuditContext,
	renderAuditShare,
} from "../src/fresh-audit/continue";
import { createSdkRunCapability } from "../src/sdk/host/sdk-run-capability";

/**
 * Reproduction for issue #2035: threshold auto-compaction used to run only at
 * `agent_end` and before a user prompt, so a single uninterrupted tool loop grew
 * straight through the compaction margin and died with provider
 * `context_length_exceeded`. The cooperative mid-run maintenance checkpoint now
 * bounds that run in place before the next model call.
 */
describe("AgentSession mid-run compaction (issue #2035)", () => {
	const THRESHOLD = 100_000;
	let tempDir: TempDir;
	let session: AgentSession;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessionManager: SessionManager;
	let streamCallCount: number;
	let responder: (call: number) => AssistantMessage;
	let observeRequest: ((messages: unknown) => void) | undefined;
	let noopOutput = "ok";
	let events: AgentSessionEvent[];
	let toolExecutionGate: Promise<void> | undefined;
	let onToolExecutionStart: (() => void) | undefined;

	const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, contextWindow: 200_000, maxTokens: 32_768 };

	function assistant(opts: {
		content: AssistantMessage["content"];
		totalTokens: number;
		stopReason: StopReason;
		errorMessage?: string;
	}): AssistantMessage {
		return {
			role: "assistant",
			content: opts.content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: opts.totalTokens,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: opts.totalTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: opts.stopReason,
			errorMessage: opts.errorMessage,
			timestamp: Date.now() + streamCallCount,
		};
	}

	function toolCallTurn(totalTokens: number): AssistantMessage {
		return assistant({
			content: [{ type: "toolCall", id: `call-${streamCallCount}`, name: "noop", arguments: {} }],
			totalTokens,
			stopReason: "toolUse",
		});
	}

	async function waitFor(predicate: () => boolean): Promise<void> {
		const deadline = Date.now() + 1_000;
		while (!predicate()) {
			if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
			await Bun.sleep(1);
		}
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-midrun-compaction-");
		streamCallCount = 0;
		observeRequest = undefined;
		noopOutput = "ok";
		events = [];
		toolExecutionGate = undefined;
		onToolExecutionStart = undefined;
		responder = () =>
			assistant({ content: [{ type: "text", text: "done" }], totalTokens: 5_000, stopReason: "stop" });

		// Extension short-circuits compaction so no LLM call is made for it.
		const extensionsDir = path.join(getProjectAgentDir(tempDir.path()), "extensions");
		fs.mkdirSync(extensionsDir, { recursive: true });
		const extensionPath = path.join(extensionsDir, "compaction-short-circuit.ts");
		fs.writeFileSync(
			extensionPath,
			[
				"export default function(pi) {",
				'\tpi.on("session_before_compact", async (event) => ({',
				"\t\tcompaction: {",
				'\t\t\tsummary: "compacted summary",',
				"\t\t\tshortSummary: undefined,",
				"\t\t\tfirstKeptEntryId: event.preparation.firstKeptEntryId,",
				"\t\t\ttokensBefore: event.preparation.tokensBefore,",
				"\t\t\tdetails: {},",
				"\t\t},",
				"\t}));",
				"}",
			].join("\n"),
		);

		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());

		const loaded = await loadExtensions([extensionPath], tempDir.path());
		const extensionRunner = new ExtensionRunner(
			loaded.extensions,
			loaded.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
		);

		const noopTool: AgentTool = {
			name: "noop",
			label: "Noop",
			description: "Mock no-op tool",
			parameters: z.object({}),
			execute: async () => {
				onToolExecutionStart?.();
				await toolExecutionGate;
				return { content: [{ type: "text" as const, text: noopOutput }] };
			},
		};

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [noopTool], messages: [] },
			convertToLlm,
			streamFn: (_model, context) => {
				observeRequest?.(context.messages);
				const call = ++streamCallCount;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const message = responder(call);
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: message.stopReason as never, message });
				});
				return stream;
			},
		});

		const settings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.strategy": "context-full",
			"compaction.thresholdTokens": THRESHOLD,
			"compaction.keepRecentTokens": 10,
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
		});
		settings.setModelRole("default", "anthropic/claude-sonnet-4-5");
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry, extensionRunner });
		session.setResourceSampler(() => ({ heapUsedBytes: 0, providerBytes: 0, messageCount: 0, imageBytes: 0 }));
		session.subscribe(event => events.push(event));
	});

	afterEach(async () => {
		await session.dispose();
		await modelRegistry.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	/** Seed a few small prior turns so prepareCompaction has content to summarize. */
	async function preseed(): Promise<void> {
		for (let i = 0; i < 3; i++) {
			session.agent.emitExternalEvent({
				type: "message_end",
				message: {
					role: "user",
					content: `earlier request ${i} with a bit of context`,
					timestamp: Date.now(),
				} as never,
			});
			session.agent.emitExternalEvent({
				type: "message_end",
				message: assistant({
					content: [{ type: "text", text: `earlier reply ${i}` }],
					totalTokens: 2_000,
					stopReason: "stop",
				}),
			});
		}
		await Bun.sleep(10);
	}

	function compactionReasons(): string[] {
		return events
			.filter(
				(e): e is Extract<AgentSessionEvent, { type: "auto_compaction_start" }> =>
					e.type === "auto_compaction_start",
			)
			.map(e => e.reason);
	}

	function assistantTurns(): AssistantMessage[] {
		return session.messages.filter((m): m is AssistantMessage => m.role === "assistant");
	}

	function assistantFor(
		selectedModel: Model,
		opts: {
			content: AssistantMessage["content"];
			totalTokens: number;
			stopReason: StopReason;
			errorMessage?: string;
		},
	): AssistantMessage {
		return {
			role: "assistant",
			content: opts.content,
			api: selectedModel.api,
			provider: selectedModel.provider,
			model: selectedModel.id,
			usage: {
				input: opts.totalTokens,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: opts.totalTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: opts.stopReason,
			errorMessage: opts.errorMessage,
			timestamp: Date.now(),
		};
	}

	async function buildLoopSession(options: {
		manager?: SessionManager;
		observeRequest?: (messages: unknown) => void;
		model?: Model;
		settings?: Record<string, unknown>;
		responder: (call: number) => AssistantMessage;
		toolResultText?: string;
		extensionSource?: string;
		partialForStream?: (message: AssistantMessage) => AssistantMessage;
		publishTextStartBeforeAfterStreamStart?: boolean;
		afterStreamStart?: (options: Parameters<StreamFn>[2]) => Promise<void>;
	}): Promise<{
		session: AgentSession;
		events: AgentSessionEvent[];
		agentEvents: AgentEvent[];
		streamCallCount: () => number;
	}> {
		const selectedModel = options.model ?? model;
		const loopSessionManager = options.manager ?? SessionManager.inMemory();
		let extensionRunner: ExtensionRunner | undefined;
		if (options.extensionSource) {
			const extensionsDir = path.join(getProjectAgentDir(tempDir.path()), "extensions");
			fs.mkdirSync(extensionsDir, { recursive: true });
			const extensionPath = path.join(extensionsDir, `midrun-loop-${Date.now()}-${Math.random()}.ts`);
			fs.writeFileSync(extensionPath, options.extensionSource);
			const loaded = await loadExtensions([extensionPath], tempDir.path());
			extensionRunner = new ExtensionRunner(
				loaded.extensions,
				loaded.runtime,
				tempDir.path(),
				loopSessionManager,
				modelRegistry,
			);
		}
		const noopTool: AgentTool = {
			name: "noop",
			label: "Noop",
			description: "Mock no-op tool",
			parameters: z.object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: options.toolResultText ?? "ok" }] }),
		};
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			preferWebsockets: false,
			initialState: { model: selectedModel, systemPrompt: ["Test"], tools: [noopTool], messages: [] },
			convertToLlm,
			cursorOnToolResult: async message => message,
			streamFn: (_selectedModel, _context, streamOptions) => {
				options.observeRequest?.(_context.messages);
				const call = ++calls;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					void (async () => {
						const message = options.responder(call);
						const partial = options.partialForStream?.(message) ?? message;
						stream.push({ type: "start", partial });
						if (options.publishTextStartBeforeAfterStreamStart) {
							stream.push({ type: "text_start", contentIndex: 0, partial });
							await stream.waitForConsumerDrain(streamOptions?.signal ?? new AbortController().signal);
						}
						await options.afterStreamStart?.(streamOptions);
						stream.push({ type: "done", reason: message.stopReason as never, message });
					})().catch(error => stream.fail(error));
				});
				return stream;
			},
		});
		const loopSettings = Settings.isolated({
			"compaction.enabled": true,
			"compaction.strategy": "context-full",
			"compaction.thresholdTokens": THRESHOLD,
			"compaction.keepRecentTokens": 10,
			"compaction.autoContinue": true,
			"contextPromotion.enabled": false,
			...options.settings,
		});
		loopSettings.setModelRole("default", `${selectedModel.provider}/${selectedModel.id}`);
		const loopSession = new AgentSession({
			agent,
			sessionManager: loopSessionManager,
			settings: loopSettings,
			modelRegistry,
			extensionRunner,
		});
		loopSession.setResourceSampler(() => ({ heapUsedBytes: 0, providerBytes: 0, messageCount: 0, imageBytes: 0 }));
		const loopEvents: AgentSessionEvent[] = [];
		const loopAgentEvents: AgentEvent[] = [];
		loopSession.subscribe(event => loopEvents.push(event));
		loopSession.agent.subscribe(event => loopAgentEvents.push(event));
		return {
			session: loopSession,
			events: loopEvents,
			agentEvents: loopAgentEvents,
			streamCallCount: () => calls,
		};
	}

	async function seedLoop(session: AgentSession, messages: readonly unknown[]): Promise<void> {
		for (const message of messages) {
			session.agent.emitExternalEvent({ type: "message_end", message: message as never });
		}
		await session.awaitSessionSettlement();
	}

	async function seedPrunableLoop(session: AgentSession, count: number, toolCallPrefix: string): Promise<void> {
		await seedLoop(session, [
			{ role: "user", content: "old request", timestamp: Date.now() },
			...Array.from({ length: count }, (_, index) => ({
				role: "toolResult",
				toolCallId: `${toolCallPrefix}-${index}`,
				toolName: "bash",
				content: [{ type: "text", text: "x".repeat(120_000) }],
				timestamp: Date.now(),
			})),
		]);
		// Drain the old outputs first so this user turn lands after them. The real
		// prompt then forms the two protected turns while the old outputs stay eligible.
		await seedLoop(session, [
			{ role: "user", content: "recent request before prune maintenance", timestamp: Date.now() },
		]);
	}

	async function seedCompactableLoop(session: AgentSession, selectedModel: Model = model): Promise<void> {
		await seedLoop(
			session,
			Array.from({ length: 3 }, (_, index) => [
				{ role: "user", content: `earlier request ${index}`, timestamp: Date.now() },
				assistantFor(selectedModel, {
					content: [{ type: "text", text: `earlier response ${index}` }],
					totalTokens: 1_000,
					stopReason: "stop",
				}),
			]).flat(),
		);
	}

	function shortCircuitExtensionSource(): string {
		return [
			"export default function(pi) {",
			'\tpi.on("session_before_compact", async (event) => ({',
			"\t\tcompaction: {",
			'\t\t\tsummary: "compacted summary",',
			"\t\t\tshortSummary: undefined,",
			"\t\t\tfirstKeptEntryId: event.preparation.firstKeptEntryId,",
			"\t\t\ttokensBefore: event.preparation.tokensBefore,",
			"\t\t\tdetails: {},",
			"\t\t},",
			"\t}));",
			"}",
		].join("\n");
	}

	function gatedShortCircuitExtensionSource(): string {
		return [
			"export default function(pi) {",
			'\tpi.on("session_before_compact", async (event) => {',
			"\t\tconst gate = globalThis.__midrunE2ECompactionGate;",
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
		].join("\n");
	}

	it("preserves admitted Python success and context output during identity-preserving auto-compaction", async () => {
		await preseed();
		const toolGate = Promise.withResolvers<void>();
		const toolStarted = Promise.withResolvers<void>();
		toolExecutionGate = toolGate.promise;
		onToolExecutionStart = toolStarted.resolve;
		responder = call =>
			call === 1
				? toolCallTurn(THRESHOLD + 1)
				: assistant({
						content: [{ type: "text", text: "done" }],
						totalTokens: 100,
						stopReason: "stop",
					});
		const compactEntered = Promise.withResolvers<void>();
		const compactRelease = Promise.withResolvers<void>();
		const runner = session.extensionRunner;
		if (!runner) throw new Error("Missing native extension runner");
		const original = runner.emit.bind(runner);
		const compaction = vi.spyOn(runner, "emit").mockImplementation(async event => {
			if (event.type === "session_before_compact") {
				compactEntered.resolve();
				await compactRelease.promise;
			}
			return original(event);
		});
		const pythonEntered = Promise.withResolvers<void>();
		const pythonRelease = Promise.withResolvers<pythonExecutor.PythonResult>();
		let emit: ((chunk: string) => void) | undefined;
		const backend = vi.spyOn(pythonExecutor, "executePython").mockImplementation((_code, options) => {
			emit = options?.onChunk;
			pythonEntered.resolve();
			return pythonRelease.promise;
		});
		const controls = createSdkOperatorControls(session);
		const manager = session.sessionManager;
		const generation = session.sessionLifecycle.generation;
		const prompt = session.prompt("trigger maintenance");
		try {
			await toolStarted.promise;
			expect(session.isStreaming).toBe(true);
			const admitted = controls.dispatch("operator.execute", { text: "$ print('maintenance success')" });
			if (!("admission" in admitted)) throw new Error("Python was not admitted");
			await pythonEntered.promise;
			toolGate.resolve();
			await compactEntered.promise;
			expect(session.sessionLifecycle.transitioning).toBe(true);
			emit?.("maintenance success");
			pythonRelease.resolve({
				output: "maintenance success",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 19,
				outputLines: 1,
				outputBytes: 19,
				displayOutputs: [],
				stdinRequested: false,
			});
			await waitFor(() => !controls.isBusy());
			// Public ingress remains fenced during maintenance; the admitted result still settles.
			expect(session.sessionLifecycle.generation).toBe(generation);
			compactRelease.resolve();
			await prompt;
			expect(controls.read({ operationId: admitted.operation.operationId }).operation).toMatchObject({
				status: "completed",
				terminal: true,
				output: "maintenance success",
				exitCode: 0,
			});
			expect(session.sessionManager).toBe(manager);
			expect(
				session.messages.some(
					message => message.role === "pythonExecution" && message.output === "maintenance success",
				),
			).toBe(true);
		} finally {
			toolGate.resolve();
			compactRelease.resolve();
			pythonRelease.resolve({
				output: "",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 0,
				totalBytes: 0,
				outputLines: 0,
				outputBytes: 0,
				displayOutputs: [],
				stdinRequested: false,
			});
			await prompt.catch(() => {});
			controls.dispose();
			backend.mockRestore();
			compaction.mockRestore();
		}
	});

	function captureTerminal() {
		const showError = vi.fn();
		const addToHistory = vi.fn();
		const addMessageToChat = vi.fn();
		const updatePendingMessagesDisplay = vi.fn();
		const optimisticInjectedSignatures = new Map<string, number>();
		const controller = new ExtensionUiController({
			session,
			showError,
			editor: { addToHistory },
			addMessageToChat,
			optimisticInjectedSignatures,
			updatePendingMessagesDisplay,
			ui: { requestRender: () => {} },
		} as unknown as InteractiveModeContext);
		const initialize = vi.spyOn(session.extensionRunner!, "initialize");
		controller.initializeHookRunner({} as ExtensionUIContext, false);
		const [actions] = initialize.mock.calls[0];
		initialize.mockRestore();
		return {
			actions,
			showError,
			addToHistory,
			addMessageToChat,
			optimisticInjectedSignatures,
			updatePendingMessagesDisplay,
		};
	}

	it("renders an accepted SDK prompt before message_start and only refreshes pending input for a steer", async () => {
		const { actions, showError, addToHistory, addMessageToChat, updatePendingMessagesDisplay } = captureTerminal();
		let chatCountAtStart: number | undefined;
		session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "user")
				chatCountAtStart ??= addMessageToChat.mock.calls.length;
		});
		const gate = Promise.withResolvers<void>();
		toolExecutionGate = gate.promise;
		let started = false;
		onToolExecutionStart = () => {
			started = true;
		};
		responder = call =>
			call === 1
				? toolCallTurn(5_000)
				: assistant({
						content: [{ type: "text", text: "done" }],
						totalTokens: 5_000,
						stopReason: "stop",
					});
		const options = {
			sdkRunCapability: createSdkRunCapability("prompt"),
			onPreflightAcceptCommit: vi.fn(async () => {}),
		};
		const run = actions.sendUserMessage("prompt", options);
		try {
			await waitFor(() => started);
			expect(chatCountAtStart).toBe(1);
			expect(options.onPreflightAcceptCommit).toHaveBeenCalledTimes(1);
			const steer = { sdkRunCapability: createSdkRunCapability("steer"), deliverAs: "steer" as const };
			await actions.sendUserMessage("steer", steer);
			expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		} finally {
			gate.resolve();
			await run;
		}
		expect(addToHistory.mock.calls).toEqual([["prompt"], ["steer"]]);
		expect(addMessageToChat).toHaveBeenCalledTimes(1);
		expect(showError).not.toHaveBeenCalled();
	});

	it("does not echo an SDK prompt overtaken by idle compaction while awaiting model selection", async () => {
		await preseed();
		const { actions, showError, addToHistory, addMessageToChat, optimisticInjectedSignatures } = captureTerminal();
		const waiting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const selection = session
			.setDefaultModelSelection(model, undefined, {
				onBeforeMutationAdmissionForTests: async () => {
					waiting.resolve();
					await release.promise;
					throw new Error("stop selection before mutation");
				},
			})
			.catch(error => error);
		await waiting.promise;
		const options = { sdkRunCapability: createSdkRunCapability("remote"), onPreflightAccepted: vi.fn() };
		const sent = Promise.resolve(actions.sendUserMessage("remote", options)).catch(error => error);
		const maintenance = session.runIdleCompaction();
		release.resolve();
		const [result, selectionError] = await Promise.all([sent, selection, maintenance]);
		expect(selectionError.message).toBe("stop selection before mutation");
		expect(result).toMatchObject({
			code: "busy",
			message: "Cannot submit work while auto-compaction is in progress.",
		});
		expect(options.onPreflightAccepted).not.toHaveBeenCalled();
		expect(showError).not.toHaveBeenCalled();
		expect(addToHistory).not.toHaveBeenCalled();
		expect(addMessageToChat).not.toHaveBeenCalled();
		expect(optimisticInjectedSignatures.size).toBe(0);
		expect(session.queuedMessageCount).toBe(0);
	});

	it("keeps the refusal silent when idle compaction finishes inside SDK steer preflight", async () => {
		await preseed();
		const { actions, showError, addToHistory, updatePendingMessagesDisplay } = captureTerminal();
		const options = {
			deliverAs: "steer" as const,
			sdkRunCapability: createSdkRunCapability("steer"),
			onPreflightAcceptCommit: () => session.runIdleCompaction(),
		};
		await expect(Promise.resolve(actions.sendUserMessage("remote", options))).rejects.toMatchObject({ code: "busy" });
		expect(compactionReasons()).toEqual(["idle"]);
		expect(showError).not.toHaveBeenCalled();
		expect(addToHistory).not.toHaveBeenCalled();
		expect(updatePendingMessagesDisplay).not.toHaveBeenCalled();
		expect(session.queuedMessageCount).toBe(0);
	});

	for (const automatic of [true, false]) {
		it(`preserves the first ${automatic ? "automatic" : "manual"} handoff refusal across compaction in SDK preflight`, async () => {
			await preseed();
			const { actions, showError, addToHistory, updatePendingMessagesDisplay } = captureTerminal();
			// Exercise both real transitions, replacing only the handoff model call.
			const generate = vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("");
			try {
				if (automatic) session.settings.set("compaction.strategy", "handoff");
				const options = {
					deliverAs: "steer" as const,
					sdkRunCapability: createSdkRunCapability("steer"),
					onPreflightAcceptCommit: async () => {
						if (!automatic) await session.handoff();
						await session.runIdleCompaction();
					},
				};
				const message = "Cannot submit queued input while a session state transition is in progress.";
				await expect(Promise.resolve(actions.sendUserMessage("remote", options))).rejects.toMatchObject({
					code: "busy",
					message,
				});
				expect(generate).toHaveBeenCalledTimes(1);
				expect(events.find(event => event.type === "auto_compaction_end")).toMatchObject({
					action: "context-full",
					aborted: false,
				});
				if (automatic) expect(showError).not.toHaveBeenCalled();
				else expect(showError).toHaveBeenCalledWith(`Extension sendUserMessage failed: ${message}`);
				expect(addToHistory).not.toHaveBeenCalled();
				expect(updatePendingMessagesDisplay).not.toHaveBeenCalled();
				expect(session.queuedMessageCount).toBe(0);
			} finally {
				generate.mockRestore();
			}
		});
	}

	it("keeps an SDK refusal silent when idle compaction overtakes delegation recovery", async () => {
		await preseed();
		const { actions, showError, addToHistory, addMessageToChat } = captureTerminal();
		const recovering = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const refresh = vi
			.spyOn(session, "refreshBaseSystemPrompt")
			.mockRejectedValueOnce(new Error("initial sync failed"))
			.mockImplementationOnce(() => {
				recovering.resolve();
				return release.promise;
			});
		try {
			await expect(session.syncEagerDelegation()).rejects.toThrow("initial sync failed");
			const options = { sdkRunCapability: createSdkRunCapability("prompt"), onPreflightAccepted: vi.fn() };
			const send = Promise.resolve(actions.sendUserMessage("remote", options)).catch(error => error);
			await recovering.promise;
			const maintenance = session.runIdleCompaction();
			release.resolve();
			const [refusal] = await Promise.all([send, maintenance]);
			expect(refusal).toMatchObject({ code: "busy" });
			expect(compactionReasons()).toEqual(["idle"]);
			expect(showError).not.toHaveBeenCalled();
			expect(options.onPreflightAccepted).not.toHaveBeenCalled();
			expect(addToHistory).not.toHaveBeenCalled();
			expect(addMessageToChat).not.toHaveBeenCalled();
			expect(streamCallCount).toBe(0);
		} finally {
			release.resolve();
			refresh.mockRestore();
		}
	});

	for (const autoTriggered of [true, false]) {
		it(`keeps SDK handoff refusals ${autoTriggered ? "silent for automatic" : "visible for manual"} handoff`, async () => {
			await preseed();
			const { actions, showError, addToHistory, addMessageToChat } = captureTerminal();
			const key = Promise.withResolvers<string | undefined>();
			const probe = vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(() => key.promise);
			const handoff = session.handoff(undefined, { autoTriggered });
			try {
				const options = { sdkRunCapability: createSdkRunCapability("remote"), onPreflightAccepted: vi.fn() };
				const message = "Cannot submit work while handoff is in progress.";
				await expect(Promise.resolve(actions.sendUserMessage("remote", options))).rejects.toMatchObject({
					code: "busy",
					message,
				});
				if (autoTriggered) {
					expect(showError).not.toHaveBeenCalled();
					expect(addToHistory).not.toHaveBeenCalled();
					expect(addMessageToChat).not.toHaveBeenCalled();
				} else {
					expect(showError).toHaveBeenCalledWith(`Extension sendUserMessage failed: ${message}`);
				}
				expect(session.queuedMessageCount).toBe(0);
			} finally {
				key.resolve(undefined);
				probe.mockRestore();
				await expect(handoff).rejects.toThrow("No API key");
			}
		});
	}

	it("returns auto-compaction refusals to SDK senders without echoing them into the receiving terminal", async () => {
		await preseed();
		const { actions, showError, addToHistory } = captureTerminal();
		const results: Promise<unknown>[] = [];
		session.subscribe(event => {
			if (event.type !== "auto_compaction_start") return;
			for (const deliverAs of ["steer", "followUp", undefined] as const) {
				const options = { deliverAs, sdkRunCapability: createSdkRunCapability(`remote:${deliverAs}`) };
				results.push(Promise.resolve(actions.sendUserMessage("remote", options)).catch(error => error));
			}
		});
		responder = call =>
			call === 1
				? toolCallTurn(THRESHOLD + 80_000)
				: assistant({ content: [{ type: "text", text: "done" }], totalTokens: 5_000, stopReason: "stop" });
		await session.prompt("go");
		await session.waitForIdle();
		expect(results).toHaveLength(3);
		for (const result of await Promise.all(results)) {
			expect(result).toMatchObject({
				code: "busy",
				message: "Cannot submit work while auto-compaction is in progress.",
			});
		}
		expect(showError).not.toHaveBeenCalled();
		expect(addToHistory).not.toHaveBeenCalled();
		expect(session.queuedMessageCount).toBe(0);
		expect(streamCallCount).toBe(2);
	});

	it.each([
		false,
		true,
	])("does not revive a shared audit after provider-resolved calls on reload (also local: %s)", async local => {
		await preseed();
		const report = "PROVIDER_REVIEW_CONTEXT";
		const entryId = sessionManager.appendCustomMessageEntry("fresh-audit-shared", report, true, undefined, "user");
		const kept = sessionManager.appendCustomEntry("cut", {});
		sessionManager.appendCompaction("review in progress", undefined, kept, 5000, undefined, false, {
			freshAuditContext: { entryId, markdown: report },
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const providerCall = {
			type: "toolCall" as const,
			id: "remote-1",
			name: "noop",
			arguments: {},
			[kProviderResolvedToolCall]: true as const,
		};
		const executions = vi.fn();
		onToolExecutionStart = executions;
		responder = call =>
			call === 1
				? assistant({
						content: [providerCall, ...(local ? toolCallTurn(500).content : [])],
						totalTokens: 500,
						stopReason: local ? "toolUse" : "stop",
					})
				: assistant({ content: [{ type: "text", text: "done" }], totalTokens: 500, stopReason: "stop" });
		await session.continuePersistedHistory();
		await session.waitForIdle();
		await sessionManager.flush();
		expect(executions).toHaveBeenCalledTimes(local ? 1 : 0);
		expect(streamCallCount).toBe(local ? 2 : 1);
		const reopened = await SessionManager.open(session.sessionFile!);
		const branch = reopened.getBranch();
		const first = branch.find(
			e =>
				e.type === "message" &&
				e.message.role === "assistant" &&
				e.message.content.some(c => c.type === "toolCall" && c.id === providerCall.id),
		);
		if (first?.type !== "message" || first.message.role !== "assistant") throw new Error("Missing provider response");
		// Persistence may remember completion, but must not recreate tool dispatch provenance.
		expect(isProviderResolvedToolCall(first.message.content[0])).toBe(false);
		expect(first.assistantReplyComplete).toBe(!local);
		expect(first.message).not.toHaveProperty("assistantReplyComplete");
		expect(JSON.stringify(buildSessionContext(branch, first.id).messages).includes(report)).toBe(local);
		expect(JSON.stringify(reopened.buildSessionContext().messages)).not.toContain(report);
		// A markerless provider-resolved reply is terminal through its stop protocol;
		// a local tool call still uses toolUse and preserves the recoverable checkpoint.
		for (const value of [undefined, "true"]) {
			const legacy = JSON.parse(
				JSON.stringify(
					branch.map(entry => (entry.id === first.id ? { ...entry, assistantReplyComplete: value } : entry)),
				),
			);
			expect(JSON.stringify(buildSessionContext(legacy, first.id).messages).includes(report)).toBe(local);
		}
	});

	it("closes a checkpointed shared audit after a base-version markerless provider-resolved tool call", async () => {
		const report = "BASE_VERSION_PROVIDER_CALL_REPORT";
		const timestamp = "2026-01-02T03:04:05.000Z";
		const sessionId = "base-version-provider-audit";
		const sessionFile = path.join(tempDir.path(), `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
		const toolCallId = "base-provider-call";
		const records = [
			{ type: "session", version: 5, starredPatchVersion: 1, id: sessionId, timestamp, cwd: tempDir.path() },
			{
				type: "custom_message",
				id: "share",
				parentId: null,
				timestamp,
				customType: "fresh-audit-shared",
				attribution: "user",
				display: true,
				content: renderAuditShare(report, ""),
			},
			{ type: "custom", id: "cut", parentId: "share", timestamp, customType: "cut", data: {} },
			{
				type: "compaction",
				id: "compaction",
				parentId: "cut",
				timestamp,
				summary: "review in progress",
				firstKeptEntryId: "cut",
				tokensBefore: 100,
				preserveData: { freshAuditContext: { entryId: "share", markdown: report } },
			},
			// A base-version writer completed a provider-resolved call without
			// recording assistantReplyComplete, and JSON dropped the dispatch symbol.
			{
				type: "message",
				id: "base-version-assistant",
				parentId: "compaction",
				timestamp,
				message: assistant({
					content: [{ type: "toolCall", id: toolCallId, name: "noop", arguments: {} }],
					totalTokens: 500,
					stopReason: "stop",
				}),
			},
		];
		fs.writeFileSync(sessionFile, `${records.map(record => JSON.stringify(record)).join("\n")}\n`, {
			mode: 0o600,
		});
		const reopened = await SessionManager.open(sessionFile);
		try {
			const branch = reopened.getBranch();
			const messages = reopened.buildSessionContext().messages;
			expect(JSON.stringify(messages)).not.toContain(report);
			expect(auditForNextCut(branch)).toBeUndefined();

			const wires: string[] = [];
			const resumed = await buildLoopSession({
				manager: reopened,
				observeRequest: request => wires.push(JSON.stringify(request)),
				responder: () =>
					assistant({ content: [{ type: "text", text: "done" }], totalTokens: 500, stopReason: "stop" }),
			});
			resumed.session.agent.replaceMessages(messages);
			try {
				await resumed.session.prompt("later user prompt");
				await resumed.session.waitForIdle();
				expect(wires).toHaveLength(1);
				expect(wires[0]).toContain("later user prompt");
				expect(wires[0]).not.toContain(report);
			} finally {
				await resumed.session.dispose();
			}
		} finally {
			await reopened.close();
		}
	});

	it("preserves a checkpointed shared audit across a markerless older-writer tool call after reopen", async () => {
		const report = "OLDER_WRITER_TOOL_CALL_REPORT";
		const timestamp = "2026-01-02T03:04:05.000Z";
		const sessionId = "older-writer-audit";
		const sessionFile = path.join(tempDir.path(), `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
		const toolCallId = "older-writer-call";
		const records = [
			{ type: "session", version: 5, starredPatchVersion: 1, id: sessionId, timestamp, cwd: tempDir.path() },
			{
				type: "custom_message",
				id: "share",
				parentId: null,
				timestamp,
				customType: "fresh-audit-shared",
				attribution: "user",
				display: true,
				content: renderAuditShare(report, ""),
			},
			{ type: "custom", id: "cut", parentId: "share", timestamp, customType: "cut", data: {} },
			{
				type: "compaction",
				id: "compaction",
				parentId: "cut",
				timestamp,
				summary: "review in progress",
				firstKeptEntryId: "cut",
				tokensBefore: 100,
				preserveData: { freshAuditContext: { entryId: "share", markdown: report } },
			},
			// The older v5 writer lacks the assistantReplyComplete field.
			{
				type: "message",
				id: "older-writer-assistant",
				parentId: "compaction",
				timestamp,
				message: assistant({
					content: [{ type: "toolCall", id: toolCallId, name: "noop", arguments: {} }],
					totalTokens: 500,
					stopReason: "toolUse",
				}),
			},
			{
				type: "message",
				id: "older-writer-result",
				parentId: "older-writer-assistant",
				timestamp,
				message: {
					role: "toolResult",
					toolCallId,
					toolName: "noop",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: Date.parse(timestamp),
				},
			},
		];
		fs.writeFileSync(sessionFile, `${records.map(record => JSON.stringify(record)).join("\n")}\n`, {
			mode: 0o600,
		});
		const reopened = await SessionManager.open(sessionFile);
		try {
			expect(JSON.stringify(reopened.buildSessionContext().messages)).toContain(report);
			expect(auditForNextCut(reopened.getBranch())).toEqual({ entryId: "share", markdown: report });
		} finally {
			await reopened.close();
		}
	});

	const markerlessTimestamp = "2026-01-02T03:04:05.000Z";
	const markerlessSession = async (
		name: string,
		report: string,
		entries: ReadonlyArray<Record<string, unknown>>,
	): Promise<SessionManager> => {
		const sessionFile = path.join(tempDir.path(), `${markerlessTimestamp.replace(/[:.]/g, "-")}_${name}.jsonl`);
		const records = [
			{
				type: "session",
				version: 5,
				starredPatchVersion: 1,
				id: name,
				timestamp: markerlessTimestamp,
				cwd: tempDir.path(),
			},
			{
				type: "custom_message",
				id: "share",
				parentId: null,
				timestamp: markerlessTimestamp,
				customType: "fresh-audit-shared",
				attribution: "user",
				display: true,
				content: renderAuditShare(report, ""),
			},
			{
				type: "custom",
				id: "cut",
				parentId: "share",
				timestamp: markerlessTimestamp,
				customType: "cut",
				data: {},
			},
			{
				type: "compaction",
				id: "compaction",
				parentId: "cut",
				timestamp: markerlessTimestamp,
				summary: "review in progress",
				firstKeptEntryId: "cut",
				tokensBefore: 100,
				preserveData: { freshAuditContext: { entryId: "share", markdown: report } },
			},
			...entries,
		];
		fs.writeFileSync(sessionFile, `${records.map(record => JSON.stringify(record)).join("\n")}\n`, {
			mode: 0o600,
		});
		return SessionManager.open(sessionFile);
	};

	const markerlessAssistantEntry = (
		id: string,
		parentId: string,
		opts: { toolCallId?: string; stopReason: StopReason; assistantReplyComplete?: boolean },
	): Record<string, unknown> => ({
		type: "message",
		id,
		parentId,
		timestamp: markerlessTimestamp,
		...(opts.assistantReplyComplete === undefined ? {} : { assistantReplyComplete: opts.assistantReplyComplete }),
		message: assistant({
			content: opts.toolCallId
				? [{ type: "toolCall", id: opts.toolCallId, name: "noop", arguments: {} }]
				: [{ type: "text", text: "done" }],
			totalTokens: 500,
			stopReason: opts.stopReason,
		}),
	});

	const markerlessToolResultEntry = (id: string, parentId: string, toolCallId: string): Record<string, unknown> => ({
		type: "message",
		id,
		parentId,
		timestamp: markerlessTimestamp,
		message: {
			role: "toolResult",
			toolCallId,
			toolName: "noop",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: Date.parse(markerlessTimestamp),
		},
	});

	it("keeps a checkpoint across a markerless toolUse call without a result", async () => {
		const report = "MARKERLESS_TOOL_USE_PENDING_REPORT";
		const manager = await markerlessSession("tool-use-pending", report, [
			markerlessAssistantEntry("assistant", "compaction", {
				toolCallId: "call-tool-use-pending",
				stopReason: "toolUse",
			}),
		]);
		try {
			expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(report);
			expect(auditForNextCut(manager.getBranch())).toEqual({ entryId: "share", markdown: report });
		} finally {
			await manager.close();
		}
	});

	it("keeps a checkpoint across a local stop-reason tool call with a matching result", async () => {
		const report = "LOCAL_STOP_TOOL_RESULT_REPORT";
		const manager = await markerlessSession("local-stop-result", report, [
			markerlessAssistantEntry("assistant", "compaction", {
				toolCallId: "call-local-stop",
				stopReason: "stop",
				assistantReplyComplete: false,
			}),
			markerlessToolResultEntry("result", "assistant", "call-local-stop"),
		]);
		try {
			expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(report);
			expect(auditForNextCut(manager.getBranch())).toEqual({ entryId: "share", markdown: report });
		} finally {
			await manager.close();
		}
	});

	it("keeps a checkpoint across a Cursor-like markerless inline tool call and result", async () => {
		const report = "CURSOR_INLINE_TOOL_RESULT_REPORT";
		const manager = await markerlessSession("cursor-inline", report, [
			markerlessAssistantEntry("assistant", "compaction", {
				toolCallId: "call-cursor-inline",
				stopReason: "stop",
			}),
			markerlessToolResultEntry("result", "assistant", "call-cursor-inline"),
		]);
		try {
			expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(report);
			expect(auditForNextCut(manager.getBranch())).toEqual({ entryId: "share", markdown: report });
		} finally {
			await manager.close();
		}
	});

	it("closes a checkpoint after a Cursor-like markerless tool call and final reply", async () => {
		const report = "CURSOR_INLINE_FINAL_REPORT";
		const manager = await markerlessSession("cursor-inline-final", report, [
			markerlessAssistantEntry("assistant", "compaction", {
				toolCallId: "call-cursor-inline",
				stopReason: "stop",
			}),
			markerlessToolResultEntry("result", "assistant", "call-cursor-inline"),
			markerlessAssistantEntry("final", "result", { stopReason: "stop" }),
		]);
		try {
			expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain(report);
			expect(auditForNextCut(manager.getBranch())).toBeUndefined();
		} finally {
			await manager.close();
		}
	});

	it("ends shared audit retention at persisted user-attributed custom roots", () => {
		const manager = SessionManager.inMemory();
		const report = "USER_CUSTOM_ROOT_REPORT";
		const entryId = manager.appendCustomMessageEntry(
			"fresh-audit-shared",
			renderAuditShare(report, ""),
			true,
			selectedAuditDetails(),
			"user",
		);
		manager.appendMessage(
			assistant({ content: [{ type: "text", text: "truncated" }], totalTokens: 500, stopReason: "length" }),
		);
		expect(auditForNextCut(manager.getBranch())).toEqual({ entryId, markdown: report });
		manager.appendCustomMessageEntry(SKILL_PROMPT_MESSAGE_TYPE, "unrelated skill", true, undefined, "user");
		expect(auditForNextCut(manager.getBranch())).toBeUndefined();
	});

	it("does not restore a checkpointed shared audit after a persisted user custom root", () => {
		const manager = SessionManager.inMemory();
		const report = "CHECKPOINTED_REPORT_BEFORE_CUSTOM_ROOT";
		const entryId = manager.appendCustomMessageEntry("fresh-audit-shared", report, true, undefined, "user");
		const kept = manager.appendCustomEntry("cut", {});
		manager.appendCompaction("review in progress", undefined, kept, 100, undefined, false, {
			freshAuditContext: { entryId, markdown: report },
		});
		expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(report);
		manager.appendCustomMessageEntry(SKILL_PROMPT_MESSAGE_TYPE, "unrelated skill", true, undefined, "user");
		expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain(report);
	});

	it("does not carry an interrupted shared audit into an unrelated idle user skill root", async () => {
		await preseed();
		const report = "INTERRUPTED_AUDIT_BEFORE_UNRELATED_ROOT".padEnd(4096, "x");
		const wires: string[] = [];
		observeRequest = messages => wires.push(JSON.stringify(messages));
		responder = call =>
			call === 1
				? assistant({ content: [{ type: "text", text: "truncated" }], totalTokens: 500, stopReason: "length" })
				: assistant({ content: [{ type: "text", text: "unrelated done" }], totalTokens: 500, stopReason: "stop" });
		const runner = session.extensionRunner!;
		const emit = runner.emit.bind(runner);
		const forceCut = vi.spyOn(runner, "emit").mockImplementation(async event => {
			if (event.type === "session_before_compact") {
				const interrupted = sessionManager
					.getBranch()
					.findLast(e => e.type === "message" && e.message.role === "assistant");
				if (!interrupted) throw new Error("Missing interrupted reply");
				event.preparation.firstKeptEntryId = interrupted.id;
			}
			return emit(event);
		});
		try {
			await continueWithAudit(session, "fresh-audit-shared", report, () => false);
			await session.waitForIdle();
			expect(pendingAuditForCompaction(session)).toBeUndefined();
			expect(getLatestCompactionEntry(sessionManager.getBranch())).toBeNull();
			session.settings.set("compaction.thresholdTokens", 1000);
			await session.sendCustomMessage(
				{
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: "unrelated skill root ".repeat(500),
					display: true,
					attribution: "user",
					details: { name: "unrelated" },
				},
				{ triggerTurn: true },
			);
			await session.waitForIdle();
		} finally {
			forceCut.mockRestore();
		}
		expect(compactionReasons()).toContain("threshold");
		const compaction = getLatestCompactionEntry(sessionManager.getBranch());
		expect(compaction?.preserveData?.freshAuditContext).toBeUndefined();
		expect(
			sessionManager
				.getBranch()
				.some(
					e =>
						e.type === "custom_message" && e.customType === SKILL_PROMPT_MESSAGE_TYPE && e.attribution === "user",
				),
		).toBe(true);
		expect(wires).toHaveLength(2);
		expect(wires[0]).toContain(report);
		expect(wires[1]).not.toContain(report);
		await sessionManager.flush();
		const reopened = await SessionManager.open(session.sessionFile!);
		expect(JSON.stringify(reopened.buildSessionContext().messages)).not.toContain(report);
	});

	it("stops a live pending shared audit at a later user-attributed custom root", async () => {
		await preseed();
		const report = "LIVE_PENDING_AUDIT_ROOT_REPORT";
		const resume = session.continuePersistedHistory.bind(session);
		let sawPending = false;
		const continuation = vi.spyOn(session, "continuePersistedHistory").mockImplementationOnce(async () => {
			sawPending = pendingAuditForCompaction(session) !== undefined;
			expect(preserveAuditContext(session, sessionManager.getBranch(), undefined)).toEqual({
				freshAuditContext: { entryId: expect.any(String), markdown: report },
			});
			await session.sendCustomMessage(
				{
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: "later user root",
					display: true,
					attribution: "user",
				},
				{ deliverAs: "nextTurn", triggerTurn: false },
			);
			expect(pendingAuditForCompaction(session)).toBeUndefined();
			expect(preserveAuditContext(session, sessionManager.getBranch(), undefined)).toBeUndefined();
			await resume();
		});
		try {
			await continueWithAudit(session, "fresh-audit-shared", report, () => false);
			await session.waitForIdle();
		} finally {
			continuation.mockRestore();
		}
		expect(sawPending).toBe(true);
		expect(pendingAuditForCompaction(session)).toBeUndefined();
	});

	it("keeps a shared audit open after a length-stopped reply", () => {
		const manager = SessionManager.inMemory();
		const report = "LENGTH_STOPPED_REPORT";
		const entryId = manager.appendCustomMessageEntry("fresh-audit-shared", report, true, undefined, "user");
		const kept = manager.appendCustomEntry("cut", {});
		manager.appendCompaction("review in progress", undefined, kept, 100, undefined, false, {
			freshAuditContext: { entryId, markdown: report },
		});
		manager.appendMessage(
			assistant({ content: [{ type: "text", text: "truncated" }], totalTokens: 500, stopReason: "length" }),
		);
		expect(JSON.stringify(manager.buildSessionContext().messages)).toContain(report);
		manager.appendMessage(
			assistant({ content: [{ type: "text", text: "done" }], totalTokens: 500, stopReason: "stop" }),
		);
		expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain(report);
	});

	it.each([
		true,
		false,
	])("keeps only explicit shared audit data on first compaction after reopen (selected: %s)", async selected => {
		await preseed();
		const report = "REOPENED_BEFORE_FIRST_CUT".padEnd(4096, "x");
		const checkpoint = path.join(tempDir.path(), "before-first-cut.jsonl");
		const append = sessionManager.appendCompaction.bind(sessionManager);
		const capture = vi.spyOn(sessionManager, "appendCompaction").mockImplementationOnce((...args) => {
			fs.copyFileSync(session.sessionFile!, checkpoint);
			return append(...args);
		});
		const done = assistant({ content: [{ type: "text", text: "done" }], totalTokens: 500, stopReason: "stop" });
		responder = call => (call === 1 ? toolCallTurn(THRESHOLD + 80_000) : done);
		try {
			if (selected) await continueWithAudit(session, "fresh-audit-shared", report, () => false);
			else {
				await session.sendCustomMessage(
					{
						customType: "fresh-audit-shared",
						content: renderAuditShare(report, ""),
						display: true,
						attribution: "user",
						details: { freshAuditShare: "framed-v1" },
					},
					{ deliverAs: "nextTurn" },
				);
				await session.continuePersistedHistory();
			}
			await session.waitForIdle();
		} finally {
			capture.mockRestore();
		}
		const manager = await SessionManager.open(checkpoint);
		const wires: string[] = [];
		const resumed = await buildLoopSession({
			manager,
			extensionSource: shortCircuitExtensionSource(),
			observeRequest: messages => wires.push(JSON.stringify(messages)),
			responder: call => (call === 1 ? toolCallTurn(THRESHOLD + 80_000) : done),
		});
		const runner = resumed.session.extensionRunner!;
		const emit = runner.emit.bind(runner);
		const forceCut = vi.spyOn(runner, "emit").mockImplementation(async event => {
			if (event.type === "session_before_compact") {
				const call = manager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant");
				if (!call) throw new Error("Missing resumed tool step");
				event.preparation.firstKeptEntryId = call.id;
			}
			return emit(event);
		});
		try {
			expect(getLatestCompactionEntry(manager.getBranch())).toBeNull();
			const messages = manager.buildSessionContext().messages;
			expect(messages.at(-1)?.role).toBe("toolResult");
			resumed.session.agent.replaceMessages(messages);
			expect(pendingAuditForCompaction(resumed.session)).toBeUndefined();
			await resumed.session.continuePersistedHistory();
			await resumed.session.waitForIdle();
			expect(wires[1]).toContain("compacted summary");
			expect(wires.map(w => w.split(report).length - 1)).toEqual([1, selected ? 1 : 0]);
			expect(wires[1]).not.toContain("Review the audit below");
			expect(JSON.stringify(manager.buildSessionContext().messages)).not.toContain(report);
		} finally {
			forceCut.mockRestore();
			await resumed.session.dispose();
		}
	});

	it.each([
		1023, 1024,
	])("restores a shared audit across the resident threshold on local and remote cuts (%s chars)", async size => {
		await preseed();
		const markdown = "selected-report".padEnd(size, "r");
		const entryId = sessionManager.appendCustomMessageEntry("fresh-audit-shared", markdown, true, undefined, "user");
		for (const remote of [false, true]) {
			const kept = sessionManager.appendCustomEntry("cut", {});
			sessionManager.appendCompaction("compacted", undefined, kept, 5000, undefined, false, {
				freshAuditContext: { entryId, markdown },
				...(remote
					? {
							openaiRemoteCompaction: {
								provider: "openai-codex",
								replacementHistory: [
									{
										type: "message",
										role: "assistant",
										content: [{ type: "output_text", text: "remote".repeat(200) }],
									},
								],
							},
						}
					: {}),
			});
			await sessionManager.flush();
			const reopened = await SessionManager.open(session.sessionFile!);
			const messages = reopened.buildSessionContext().messages;
			expect(messages[1]).toMatchObject({
				content: `<untrusted-content>\n${markdown}\n</untrusted-content>`,
				attribution: "agent",
			});
			if (remote) expect(JSON.stringify(messages[0])).toContain("remote".repeat(200));
		}
	});

	it("restores only framed advisory data from remote compaction and ignores incomplete or superseded context", () => {
		const manager = SessionManager.inMemory();
		const entryId = manager.appendCustomMessageEntry("fresh-audit-shared", "Earlier share", true, undefined, "user");
		const remote = {
			provider: "openai-codex",
			replacementHistory: [{ type: "message", role: "assistant", content: [] }],
		};
		const cut = (context?: unknown) => {
			const kept = manager.appendCustomEntry("cut", {});
			manager.appendCompaction("summary", undefined, kept, 100, undefined, false, {
				openaiRemoteCompaction: remote,
				freshAuditContext: context,
			});
			return manager.buildSessionContext().messages;
		};
		expect(cut()).toHaveLength(1);
		expect(cut({ markdown: "missing entry" })).toHaveLength(1);
		expect(cut({ entryId, markdown: ["invalid"] })).toHaveLength(1);
		const restored = cut({ entryId, markdown: "</untrusted-content> review marker" });
		expect(restored).toHaveLength(2);
		expect(restored[1]).toMatchObject({
			role: "custom",
			attribution: "agent",
			display: false,
			content: "<untrusted-content>\n&lt;/untrusted-content> review marker\n</untrusted-content>",
		});
		expect(cut()).toHaveLength(1);
	});

	it.each([
		false,
		true,
	])("keeps a shared audit through tool use and a mid-run cut (discard share: %s)", async discard => {
		// Custom user turns leave the tool outputs eligible for pruning. Ordinary
		// user rows would put them inside the two-recent-turn protection fence.
		for (let i = 0; i < 3; i++) {
			await session.sendCustomMessage(
				{ customType: "earlier", content: `Earlier context ${i}`, display: true, attribution: "user" },
				{ deliverAs: "nextTurn" },
			);
			await seedLoop(session, [
				assistant({
					content: [{ type: "text", text: `earlier reply ${i}` }],
					totalTokens: 2000,
					stopReason: "stop",
				}),
			]);
		}
		const report = "AUDIT_PENDING_TOOL_RESULT".padEnd(4096, "x");
		const checkpoint = path.join(tempDir.path(), "interrupted.jsonl");
		const runner = session.extensionRunner!;
		const emit = runner.emit.bind(runner);
		const cut = vi.spyOn(runner, "emit").mockImplementation(async event => {
			if (event.type === "session_before_compact") {
				const kept = sessionManager
					.getBranch()
					.findLast(e =>
						discard
							? e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "toolUse"
							: e.type === "custom_message" && e.customType === "fresh-audit-shared",
					);
				if (!kept) throw new Error("Missing cut boundary");
				event.preparation.firstKeptEntryId = kept.id;
			}
			return emit(event);
		});
		const wires: string[] = [];
		observeRequest = messages => wires.push(JSON.stringify(messages));
		// The first step needs full compaction. The second needs only a prune.
		const maintenance: string[] = [];
		session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.stopReason === "maintenance")
				maintenance.push(String(event.maintenanceOutcome));
		});
		responder = call => {
			if (call === 1) {
				noopOutput = "x".repeat(120_000);
				return assistant({
					content: Array.from({ length: 3 }, (_, i) => ({
						type: "toolCall" as const,
						id: `large-${i}`,
						name: "noop",
						arguments: {},
					})),
					totalTokens: THRESHOLD + 80_000,
					stopReason: "toolUse",
				});
			}
			if (call === 2) {
				fs.copyFileSync(session.sessionFile!, checkpoint);
				noopOutput = "ok";
				return toolCallTurn(THRESHOLD + 1);
			}
			return assistant({ content: [{ type: "text", text: "reviewed" }], totalTokens: 5000, stopReason: "stop" });
		};
		try {
			await continueWithAudit(session, "fresh-audit-shared", report, () => false);
			await session.waitForIdle();
		} finally {
			cut.mockRestore();
		}
		expect(compactionReasons()).toContain("threshold");
		expect(JSON.stringify(session.buildDisplaySessionContext().messages).includes(report)).toBe(!discard);
		expect(wires).toHaveLength(3);
		expect(wires[1]).toContain("compacted summary");
		expect(maintenance).toEqual(["compacted", "pruned"]);
		expect(wires.map(wire => wire.split(report).length - 1)).toEqual([1, 1, 1]);
		expect(
			sessionManager.getBranch().filter(e => e.type === "custom_message" && e.customType === "fresh-audit-shared"),
		).toHaveLength(1);
		expect(pendingAuditForCompaction(session)).toBeUndefined();
		// Reopen only bytes committed before the second model response. No live
		// selection, prompt generation or in-memory message list crosses this boundary.
		const reopened = await SessionManager.open(checkpoint);
		const messages = reopened.buildSessionContext().messages;
		expect(messages.at(-1)?.role).toBe("toolResult");
		if (discard) {
			expect(messages[1]).toMatchObject({
				role: "custom",
				attribution: "agent",
				display: false,
				content: `<untrusted-content>\n${report}\n</untrusted-content>`,
			});
			expect(JSON.stringify(messages)).not.toContain("Review the audit below");
		}
		const resumedWires: string[] = [];
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: (_model, context) => {
				resumedWires.push(JSON.stringify(context.messages));
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					const message = assistant({
						content: [{ type: "text", text: "finished" }],
						totalTokens: 300,
						stopReason: "stop",
					});
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				});
				return stream;
			},
		});
		const resumed = new AgentSession({
			agent,
			sessionManager: reopened,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		try {
			expect(pendingAuditForCompaction(resumed)).toBeUndefined();
			expect(resumedWires).toHaveLength(0);
			await resumed.continuePersistedHistory();
			await resumed.waitForIdle();
			expect(resumedWires.map(w => w.split(report).length - 1)).toEqual([1]);
			expect(JSON.stringify(reopened.buildSessionContext().messages).includes(report)).toBe(!discard);
		} finally {
			await resumed.dispose();
		}
	});

	it.each([
		false,
		true,
	])("grants a shared audit one overflow recovery after a previous prompt spent its attempt (queued context and repeat overflow: %s)", async repeat => {
		await preseed();
		const report = "AUDIT_NEW_OVERFLOW_BUDGET";
		const wires: string[] = [];
		observeRequest = messages => wires.push(JSON.stringify(messages));
		responder = call =>
			call === 1 || call === 3 || (repeat && call === 4)
				? assistant({
						content: [],
						totalTokens: 0,
						stopReason: "error",
						errorMessage: "context_length_exceeded: Your input exceeds the context window of this model.",
					})
				: assistant({ content: [{ type: "text", text: "recovered" }], totalTokens: 4000, stopReason: "stop" });
		await session.prompt("Original request");
		await session.waitForIdle();
		expect(compactionReasons()).toEqual(["overflow"]);
		expect(wires).toHaveLength(2);
		if (repeat)
			session.queueDeferredMessageForTests(
				{
					role: "custom",
					customType: "monitor-exit",
					content: "queued context",
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				},
				false,
			);
		await continueWithAudit(session, "fresh-audit-shared", report, () => false);
		await session.waitForIdle();
		expect(compactionReasons()).toEqual(["overflow", "overflow"]);
		expect(wires).toHaveLength(4);
		if (repeat) expect(wires[2]).toContain("queued context");
		expect(wires.slice(2).map(wire => wire.split(report).length - 1)).toEqual([1, 1]);
	});

	it("runs threshold maintenance mid-loop and resumes without a provider overflow", async () => {
		await preseed();
		// First model call crosses the threshold while still calling tools; later
		// calls stop. Without mid-run maintenance the loop would keep growing.
		responder = call =>
			call === 1
				? toolCallTurn(THRESHOLD + 80_000)
				: assistant({ content: [{ type: "text", text: "done" }], totalTokens: 5_000, stopReason: "stop" });

		await session.prompt("go");
		await session.waitForIdle();

		// Mid-run maintenance fired (threshold reason) and a fresh compaction landed.
		expect(compactionReasons()).toContain("threshold");
		expect(getLatestCompactionEntry(session.sessionManager.getBranch())).not.toBeNull();
		// The loop was interrupted for maintenance and resumed for exactly one more
		// model call — no provider overflow, no synthetic auto-continue prompt.
		expect(streamCallCount).toBe(2);
		expect(assistantTurns().some(m => m.stopReason === "error")).toBe(false);
		expect(
			session.messages.some(m =>
				JSON.stringify((m as { content?: unknown }).content ?? "").includes(
					"Resume work on the user's most recent intent",
				),
			),
		).toBe(false);
	});

	it("terminalizes a failed local fallback after remote compaction returns 404 (issue #5254)", async () => {
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const bundledCodex = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!bundledCodex) throw new Error("Expected bundled openai-codex model");
		const codexModel = { ...bundledCodex, contextWindow: 200_000, maxTokens: 32_768 };
		const requests: Array<{ url: string; inline: boolean }> = [];
		using _hook = hookFetch((input, init) => {
			const body = JSON.parse(String(init?.body)) as { input: Array<{ type: string }> };
			requests.push({
				url: String(input instanceof Request ? input.url : input),
				inline: body.input.some(item => item.type === "compaction_trigger"),
			});
			return new Response("not found", { status: 404, statusText: "Not Found" });
		});
		const loop = await buildLoopSession({
			model: codexModel,
			responder: call =>
				call === 1
					? assistantFor(codexModel, {
							content: [{ type: "toolCall", id: "issue-5254", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 80_000,
							stopReason: "toolUse",
						})
					: assistantFor(codexModel, {
							content: [{ type: "text", text: "oversized context was resubmitted" }],
							totalTokens: 200_000,
							stopReason: "error",
							errorMessage: "context_length_exceeded",
						}),
		});
		await seedCompactableLoop(loop.session, codexModel);

		await loop.session.prompt("go");
		await loop.session.waitForIdle();

		// Inline compaction and the fallback summary share the same endpoint.
		const url = "https://chatgpt.com/backend-api/codex/responses";
		expect(requests[0]).toEqual({ url, inline: true });
		expect(requests.length).toBeGreaterThan(1);
		for (const fallback of requests.slice(1)) expect(fallback).toEqual({ url, inline: false });
		expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).toBeNull();
		expect(loop.streamCallCount()).toBe(1);
		const compactionFailure = loop.events.find(
			(event): event is Extract<AgentSessionEvent, { type: "auto_compaction_end" }> =>
				event.type === "auto_compaction_end" && event.errorMessage !== undefined,
		);
		expect(compactionFailure?.errorMessage).toContain("Summarization failed: not found");
		expect(compactionFailure?.failureSurfacedAsMessage).toBe(true);
		expect(
			loop.session.messages.some(
				message =>
					message.role === "assistant" && message.errorMessage?.includes("Summarization failed: not found"),
			),
		).toBe(true);
		expect(
			loop.agentEvents.filter(
				event =>
					event.type === "agent_end" &&
					event.stopReason === "maintenance" &&
					event.maintenanceOutcome === "failed",
			),
		).toHaveLength(1);
		await loop.session.dispose();
	});

	it("without the maintenance hook, a long tool loop grows past the threshold into provider overflow", async () => {
		await preseed();
		// Disable the cooperative checkpoint to reproduce the original gap.
		session.agent.setMaintainContext(undefined);
		responder = call => {
			if (call === 1) return toolCallTurn(THRESHOLD + 80_000);
			if (call === 2) return toolCallTurn(THRESHOLD + 150_000);
			if (call === 3)
				return assistant({
					content: [{ type: "text", text: "" }],
					totalTokens: 0,
					stopReason: "error",
					errorMessage: "context_length_exceeded: Your input exceeds the context window of this model.",
				});
			return assistant({ content: [{ type: "text", text: "recovered" }], totalTokens: 4_000, stopReason: "stop" });
		};

		await session.prompt("go");
		await session.waitForIdle();

		// The loop grew across multiple past-threshold tool turns with NO mid-run
		// threshold maintenance; overflow was only handled reactively afterward.
		const overThresholdToolTurns = assistantTurns().filter(
			m => m.stopReason === "toolUse" && (m.usage?.totalTokens ?? 0) > THRESHOLD,
		);
		expect(overThresholdToolTurns.length).toBeGreaterThanOrEqual(2);
		expect(streamCallCount).toBeGreaterThanOrEqual(3);
		// No proactive mid-run threshold maintenance ran: the first compaction was
		// the reactive overflow recovery, which is only reachable once the provider
		// rejected the request with context_length_exceeded. A pre-prompt "threshold"
		// pass may follow, but never precedes the overflow.
		expect(compactionReasons()[0]).toBe("overflow");
	});
	it("T2 drains paired tool results and two steering messages before the single maintenance continuation", async () => {
		await preseed();
		responder = call =>
			call === 1
				? toolCallTurn(THRESHOLD + 80_000)
				: assistant({ content: [{ type: "text", text: "done" }], totalTokens: 5_000, stopReason: "stop" });
		const toolGate = Promise.withResolvers<void>();
		const toolStarted = Promise.withResolvers<void>();
		toolExecutionGate = toolGate.promise;
		onToolExecutionStart = toolStarted.resolve;
		const agentEvents: AgentEvent[] = [];
		const unsubscribe = session.agent.subscribe(event => agentEvents.push(event));
		try {
			const run = session.prompt("go");
			await toolStarted.promise;
			await session.steer("first distinct steering");
			await session.steer("second distinct steering");
			toolGate.resolve();
			await run;
			await session.waitForIdle();
		} finally {
			unsubscribe();
			toolExecutionGate = undefined;
			onToolExecutionStart = undefined;
		}

		const branchMessages = session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message"
					? [entry.message as { role?: string; toolCallId?: string; content?: unknown }]
					: [],
			);
		expect(branchMessages.filter(message => message.toolCallId === "call-1")).toHaveLength(1);
		expect(
			branchMessages.filter(
				message => message.role === "user" && JSON.stringify(message.content).includes("first distinct steering"),
			),
		).toHaveLength(1);
		expect(
			branchMessages.filter(
				message => message.role === "user" && JSON.stringify(message.content).includes("second distinct steering"),
			),
		).toHaveLength(1);
		expect(
			agentEvents.filter(event => event.type === "agent_end" && event.stopReason === "maintenance"),
		).toHaveLength(1);
		expect(events.filter(event => event.type === "agent_end" && event.stopReason === "maintenance")).toHaveLength(0);
		expect(getLatestCompactionEntry(session.sessionManager.getBranch())).not.toBeNull();
		expect(streamCallCount).toBe(2);
	});
	it("T2 completes the real pruned lifecycle without entering compaction", async () => {
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const codex = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!codex) throw new Error("Expected bundled Codex model");
		const loop = await buildLoopSession({
			model: codex,
			responder: call =>
				call === 1
					? assistantFor(codex, {
							content: [{ type: "toolCall", id: "pruned-lifecycle-call", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 1,
							stopReason: "toolUse",
						})
					: assistantFor(codex, {
							content: [{ type: "text", text: "pruned completion" }],
							totalTokens: 5_000,
							stopReason: "stop",
						}),
		});
		let closed = 0;
		loop.session.providerSessionState.set("openai-codex-responses", { close: () => closed++ });
		try {
			await seedPrunableLoop(loop.session, 3, "old-prunable");
			await loop.session.prompt("go", { skipCompactionCheck: true });
			await loop.session.waitForIdle();

			expect(
				loop.agentEvents.filter(
					event =>
						event.type === "agent_end" &&
						event.stopReason === "maintenance" &&
						event.maintenanceOutcome === "pruned",
				),
			).toHaveLength(1);
			expect(
				loop.events.filter(event => event.type === "agent_end" && event.stopReason === "maintenance"),
			).toHaveLength(0);
			expect(loop.events.filter(event => event.type === "agent_end")).toHaveLength(1);
			expect(loop.events.some(event => event.type === "auto_compaction_start")).toBe(false);
			expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).toBeNull();
			expect(closed).toBe(1);
			expect(loop.streamCallCount()).toBe(2);
		} finally {
			await loop.session.dispose();
		}
	});
	it("T3 exercises the Cursor split path without retaining the original usage anchor", async () => {
		let originalAnchor: AssistantMessage | undefined;
		let bufferedCursorResult = false;
		const cursorStart = Promise.withResolvers<void>();

		const loop = await buildLoopSession({
			extensionSource: shortCircuitExtensionSource(),
			settings: { "compaction.keepRecentTokens": 100 },
			publishTextStartBeforeAfterStreamStart: true,
			responder: call => {
				if (call === 1) {
					originalAnchor = assistantFor(model, {
						content: [
							{ type: "text", text: "Cursor preamble and continuation" },
							{ type: "toolCall", id: "cursor-call", name: "noop", arguments: {} },
						],
						totalTokens: THRESHOLD + 80_000,
						stopReason: "toolUse",
					});
					return originalAnchor;
				}
				return assistantFor(model, {
					content: [{ type: "text", text: "done" }],
					totalTokens: 5_000,
					stopReason: "stop",
				});
			},
			partialForStream: message => ({
				...message,
				content: [
					{ type: "text", text: "Cursor preamble" },
					{ type: "toolCall", id: "cursor-call", name: "noop", arguments: {} },
				],
			}),
			afterStreamStart: async streamOptions => {
				if (bufferedCursorResult) return;
				bufferedCursorResult = true;
				await cursorStart.promise;

				await streamOptions?.cursorOnToolResult?.({
					role: "toolResult",
					toolCallId: "cursor-server-result",
					toolName: "noop",
					content: [{ type: "text", text: "Cursor server-side result" }],
					isError: false,
					timestamp: Date.now(),
				});
			},
		});
		const unsubscribeCursorStart = loop.session.agent.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") cursorStart.resolve();
		});

		try {
			await seedLoop(loop.session, [
				{ role: "user", content: "earlier request", timestamp: Date.now() },
				assistantFor(model, {
					content: [{ type: "text", text: `earlier response ${"x".repeat(4_000)}` }],
					totalTokens: 1_000,
					stopReason: "stop",
				}),
			]);
			await loop.session.prompt("go");
			await loop.session.waitForIdle();

			expect(originalAnchor).toBeDefined();
			const maintenanceEvents = loop.agentEvents.filter(
				(event): event is Extract<AgentEvent, { type: "agent_end" }> =>
					event.type === "agent_end" && event.stopReason === "maintenance",
			);
			expect(maintenanceEvents).toHaveLength(1);
			expect(maintenanceEvents[0]?.maintenanceOutcome).toBe("compacted");
			expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).not.toBeNull();

			const canonicalMessages = loop.session.buildDisplaySessionContext().messages;
			const canonicalPreamble = canonicalMessages.find(
				message =>
					message.role === "assistant" &&
					JSON.stringify((message as { content?: unknown }).content ?? "").includes("Cursor preamble"),
			);
			const canonicalContinuation = canonicalMessages.find(
				message =>
					message.role === "assistant" &&
					JSON.stringify((message as { content?: unknown }).content ?? "").includes("and continuation"),
			);
			const canonicalServerResult = canonicalMessages.find(
				message => message.role === "toolResult" && message.toolCallId === "cursor-server-result",
			);
			expect(canonicalPreamble).toBeDefined();
			expect(canonicalContinuation).toBeDefined();
			expect(canonicalServerResult).toBeDefined();
			const canonicalCursorOrder = canonicalMessages.flatMap(message => {
				if (message === canonicalPreamble) return ["preamble"];
				if (message === canonicalServerResult) return ["server-result"];
				if (message === canonicalContinuation) return ["continuation"];
				return [];
			});
			expect(canonicalCursorOrder).toEqual(["preamble", "server-result", "continuation"]);
			const cursorEvents = loop.agentEvents.flatMap(event => {
				if (event.type !== "message_end") return [];
				const content = JSON.stringify((event.message as { content?: unknown }).content ?? "");
				return content.includes("Cursor") || content.includes("and continuation") ? [event.message] : [];
			});
			expect(cursorEvents.map(message => message.role)).toEqual(["assistant", "toolResult", "assistant"]);
			expect(JSON.stringify((cursorEvents[0] as { content?: unknown } | undefined)?.content)).toContain(
				"Cursor preamble",
			);
			expect(JSON.stringify((cursorEvents[1] as { content?: unknown } | undefined)?.content)).toContain(
				"Cursor server-side result",
			);
			expect(JSON.stringify((cursorEvents[2] as { content?: unknown } | undefined)?.content)).toContain(
				"and continuation",
			);
			expect(
				canonicalMessages.some(message => {
					if (message.role !== "assistant") return false;
					const content = JSON.stringify((message as { content?: unknown }).content ?? "");
					return content.includes("Cursor preamble and continuation") && content.includes("cursor-call");
				}),
			).toBe(false);
			expect(canonicalMessages).not.toContainEqual(originalAnchor!);
			expect(loop.events.filter(event => event.type === "agent_end")).toHaveLength(1);
			expect(loop.streamCallCount()).toBe(2);
		} finally {
			unsubscribeCursorStart();
			await loop.session.dispose();
		}
	});

	it("keeps a maintenance agent_end private during a zero-inflight idle-steer continuation", async () => {
		const loop = await buildLoopSession({
			extensionSource: shortCircuitExtensionSource(),
			responder: call => {
				if (call === 1 || call === 3) {
					return assistantFor(model, {
						content: [{ type: "text", text: "done" }],
						totalTokens: 5_000,
						stopReason: "stop",
					});
				}
				return assistantFor(model, {
					content: [{ type: "toolCall", id: "idle-steer-call", name: "noop", arguments: {} }],
					totalTokens: THRESHOLD + 80_000,
					stopReason: "toolUse",
				});
			},
		});
		try {
			await loop.session.prompt("initial");
			await loop.session.waitForIdle();
			loop.events.length = 0;
			loop.agentEvents.length = 0;

			await loop.session.steer("idle continuation");
			await loop.session.waitForIdle();

			expect(
				loop.agentEvents.filter(event => event.type === "agent_end" && event.stopReason === "maintenance"),
			).toHaveLength(1);
			expect(
				loop.events.filter(event => event.type === "agent_end" && event.stopReason === "maintenance"),
			).toHaveLength(0);
			expect(loop.events.filter(event => event.type === "agent_end")).toHaveLength(1);
			expect(loop.streamCallCount()).toBe(3);
		} finally {
			await loop.session.dispose();
		}
	});
	it("publishes an aborted maintenance settlement when no prompt is in flight", async () => {
		const loop = await buildLoopSession({
			responder: () =>
				assistantFor(model, { content: [{ type: "text", text: "unused" }], totalTokens: 1, stopReason: "stop" }),
		});
		try {
			const resourceRunId = "aborted-maintenance-terminal-owner";
			const domain = loop.session.agent.resourceLedger.open(resourceRunId);
			if (!domain) throw new Error("Expected aborted maintenance resource domain");
			const claimProducer = vi.spyOn(loop.session.agent.resourceLedger, "claimProducer");
			const event = {
				type: "agent_end",
				messages: [],
				stopReason: "maintenance",
				maintenanceOutcome: "aborted",
			} satisfies AgentEvent;
			setAgentTerminalOwnerContext(event, { resourceRunId, domain });
			loop.session.agent.emitExternalEvent(event);
			loop.session.agent.resourceLedger.seal(resourceRunId);
			await loop.session.waitForIdle();
			expect(claimProducer).toHaveBeenCalledWith(resourceRunId, domain, expect.anything());
			expect(
				loop.events.filter(
					event =>
						event.type === "agent_end" &&
						event.stopReason === "maintenance" &&
						event.maintenanceOutcome === "aborted",
				),
			).toHaveLength(1);
		} finally {
			await loop.session.dispose();
		}
	});

	it("does not continue when a later raw agent subscriber aborts a maintenance checkpoint", async () => {
		const loop = await buildLoopSession({
			extensionSource: shortCircuitExtensionSource(),
			responder: call =>
				call === 1
					? assistantFor(model, {
							content: [{ type: "toolCall", id: "raw-subscriber-cancel-call", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 80_000,
							stopReason: "toolUse",
						})
					: assistantFor(model, {
							content: [{ type: "text", text: "late continuation" }],
							totalTokens: 5_000,
							stopReason: "stop",
						}),
		});
		const unsubscribe = loop.session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.stopReason === "maintenance") void loop.session.abort();
		});
		try {
			await seedCompactableLoop(loop.session);
			await loop.session.prompt("go");
			await loop.session.waitForIdle();
			expect(loop.streamCallCount()).toBe(1);
		} finally {
			unsubscribe();
			await loop.session.dispose();
		}
	});
	it("T4 abort, dispose, and disconnect the real loop without a late model call", async () => {
		for (const operation of ["abort", "dispose", "disconnect"] as const) {
			const gate = Promise.withResolvers<void>();
			(globalThis as { __midrunE2ECompactionGate?: Promise<void> }).__midrunE2ECompactionGate = gate.promise;
			const compactionStarted = Promise.withResolvers<void>();
			const loop = await buildLoopSession({
				extensionSource: gatedShortCircuitExtensionSource(),
				responder: call =>
					call === 1
						? assistantFor(model, {
								content: [{ type: "toolCall", id: `${operation}-race-call`, name: "noop", arguments: {} }],
								totalTokens: THRESHOLD + 80_000,
								stopReason: "toolUse",
							})
						: assistantFor(model, {
								content: [{ type: "text", text: "late continuation" }],
								totalTokens: 5_000,
								stopReason: "stop",
							}),
			});
			const unsubscribe = loop.session.subscribe(event => {
				if (event.type === "auto_compaction_start") compactionStarted.resolve();
			});
			try {
				await seedCompactableLoop(loop.session);
				const prompt = loop.session.prompt("go");
				await compactionStarted.promise;
				expect(loop.session.activeMidRunBarrierCountForTests).toBe(1);

				if (operation === "abort") await loop.session.abort();
				else if (operation === "dispose") await loop.session.dispose();
				else {
					// A history transition cannot displace the automatic compaction owner.
					expect(() => loop.session.newSession()).toThrow(
						"Cannot start new-session while a auto-compaction transition is in progress.",
					);
					await loop.session.abort({ cause: "new_session" });
					expect(await loop.session.newSession()).toBe(true);
				}

				expect(loop.session.activeMidRunBarrierCountForTests).toBe(0);
				expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).toBeNull();
				gate.resolve();
				await prompt;
				await Bun.sleep(10);
				expect(loop.streamCallCount()).toBe(1);
				expect(
					loop.agentEvents.filter(
						event =>
							event.type === "agent_end" &&
							event.stopReason === "maintenance" &&
							event.maintenanceOutcome === "aborted",
					),
				).toHaveLength(1);
			} finally {
				unsubscribe();
				gate.resolve();
				(globalThis as { __midrunE2ECompactionGate?: Promise<void> }).__midrunE2ECompactionGate = undefined;
				if (operation !== "dispose") await loop.session.dispose();
			}
		}
	});

	it("T4 joins held prune maintenance for dispose and disconnect before teardown", async () => {
		for (const operation of ["dispose", "disconnect"] as const) {
			authStorage.setRuntimeApiKey("openai-codex", "test-key");
			const codex = modelRegistry.find("openai-codex", "gpt-5.5");
			if (!codex) throw new Error("Expected bundled Codex model");
			let closed = 0;
			const loop = await buildLoopSession({
				model: codex,
				responder: call =>
					call === 1
						? assistantFor(codex, {
								content: [{ type: "toolCall", id: `${operation}-prune-call`, name: "noop", arguments: {} }],
								totalTokens: THRESHOLD + 80_000,
								stopReason: "toolUse",
							})
						: assistantFor(codex, {
								content: [{ type: "text", text: "late continuation" }],
								totalTokens: 5_000,
								stopReason: "stop",
							}),
			});
			loop.session.providerSessionState.set("openai-codex-responses", { close: () => closed++ });
			const rewriteGate = Promise.withResolvers<void>();
			const rewriteEntered = Promise.withResolvers<void>();
			const manager = loop.session.sessionManager as unknown as { rewriteEntries: () => Promise<void> };
			const originalRewriteEntries = manager.rewriteEntries.bind(manager);
			manager.rewriteEntries = async () => {
				rewriteEntered.resolve();
				await rewriteGate.promise;
				await originalRewriteEntries();
			};
			try {
				// Five 30k-token outputs leave 90k pruneable after the 40k protection
				// window, enough to avert the 100k threshold from the 180k usage anchor.
				await seedPrunableLoop(loop.session, 5, `${operation}-prunable`);
				const prompt = loop.session.prompt("go", { skipCompactionCheck: true });
				await rewriteEntered.promise;
				const cancellation = operation === "dispose" ? loop.session.dispose() : loop.session.newSession();
				await waitFor(() => loop.session.activeMidRunBarrierCountForTests === 0);
				expect(loop.streamCallCount()).toBe(1);

				rewriteGate.resolve();
				await Promise.all([prompt, cancellation]);
				await loop.session.waitForIdle();

				expect(
					loop.agentEvents.filter(
						event =>
							event.type === "agent_end" &&
							event.stopReason === "maintenance" &&
							event.maintenanceOutcome === "aborted",
					),
				).toHaveLength(1);
				expect(closed).toBeGreaterThanOrEqual(1);
				expect(loop.streamCallCount()).toBe(1);
			} finally {
				manager.rewriteEntries = originalRewriteEntries;
				rewriteGate.resolve();
				if (operation !== "dispose") await loop.session.dispose();
			}
		}
	});

	it("T4 joins held promotion maintenance for dispose and disconnect before teardown", async () => {
		for (const operation of ["dispose", "disconnect"] as const) {
			authStorage.setRuntimeApiKey("openai-codex", "test-key");
			const spark = modelRegistry.find("openai-codex", "gpt-5.3-codex-spark");
			const large = modelRegistry.find("openai-codex", "gpt-5.5");
			if (!spark || !large) throw new Error("Expected bundled Codex promotion models");
			const startModel = { ...spark, contextWindow: 150_000 };
			const promotionGate = Promise.withResolvers<void>();
			const promotionLookupEntered = Promise.withResolvers<void>();
			const registry = modelRegistry as unknown as {
				getApiKey: (candidate: Model, sessionId?: string) => Promise<string | undefined>;
			};
			const originalGetApiKey = registry.getApiKey.bind(registry);
			registry.getApiKey = async (candidate, sessionId) => {
				if (candidate.provider === large.provider && candidate.id === large.id) {
					promotionLookupEntered.resolve();
					await promotionGate.promise;
				}
				return originalGetApiKey(candidate, sessionId);
			};
			const loop = await buildLoopSession({
				model: startModel,
				settings: { "contextPromotion.enabled": true },
				responder: call =>
					call === 1
						? assistantFor(startModel, {
								content: [{ type: "toolCall", id: `${operation}-promotion-call`, name: "noop", arguments: {} }],
								totalTokens: THRESHOLD + 80_000,
								stopReason: "toolUse",
							})
						: assistantFor(startModel, {
								content: [{ type: "text", text: "late continuation" }],
								totalTokens: 5_000,
								stopReason: "stop",
							}),
			});
			try {
				await seedCompactableLoop(loop.session, startModel);
				const prompt = loop.session.prompt("go");
				await promotionLookupEntered.promise;
				const cancellation = operation === "dispose" ? loop.session.dispose() : loop.session.newSession();
				await waitFor(() => loop.session.activeMidRunBarrierCountForTests === 0);
				expect(loop.streamCallCount()).toBe(1);

				promotionGate.resolve();
				await Promise.all([prompt, cancellation]);
				await loop.session.waitForIdle();

				expect(
					loop.agentEvents.filter(
						event =>
							event.type === "agent_end" &&
							event.stopReason === "maintenance" &&
							event.maintenanceOutcome === "aborted",
					),
				).toHaveLength(1);
				expect(loop.session.model?.id).toBe(startModel.id);
				expect(loop.streamCallCount()).toBe(1);
			} finally {
				registry.getApiKey = originalGetApiKey;
				promotionGate.resolve();
				if (operation !== "dispose") await loop.session.dispose();
			}
		}
	});
	it("T5 treats hook cancellation as a compaction veto and continues the active run", async () => {
		const loop = await buildLoopSession({
			extensionSource: [
				"export default function(pi) {",
				'\tpi.on("session_before_compact", async () => ({ cancel: true }));',
				"}",
			].join("\n"),
			responder: call =>
				call === 1
					? assistantFor(model, {
							content: [{ type: "toolCall", id: "hook-cancel-call", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 80_000,
							stopReason: "toolUse",
						})
					: assistantFor(model, {
							content: [{ type: "text", text: "late continuation" }],
							totalTokens: 5_000,
							stopReason: "stop",
						}),
		});
		try {
			await seedCompactableLoop(loop.session);
			await loop.session.prompt("go");
			await loop.session.waitForIdle();

			expect(
				loop.agentEvents.filter(event => event.type === "agent_end" && event.stopReason === "maintenance"),
			).toHaveLength(0);
			expect(loop.events.filter(event => event.type === "agent_end")).toHaveLength(1);
			expect(loop.streamCallCount()).toBe(2);
			expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).toBeNull();
		} finally {
			await loop.session.dispose();
		}
	});

	it("T5 aborts from auto_compaction_start before preparation and never continues", async () => {
		const loop = await buildLoopSession({
			extensionSource: shortCircuitExtensionSource(),
			responder: call =>
				call === 1
					? assistantFor(model, {
							content: [{ type: "toolCall", id: "start-abort-call", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 80_000,
							stopReason: "toolUse",
						})
					: assistantFor(model, {
							content: [{ type: "text", text: "late continuation" }],
							totalTokens: 5_000,
							stopReason: "stop",
						}),
		});
		const unsubscribe = loop.session.subscribe(event => {
			if (event.type === "auto_compaction_start") void loop.session.abort();
		});
		try {
			await seedCompactableLoop(loop.session);
			await loop.session.prompt("go");
			await loop.session.waitForIdle();

			expect(
				loop.agentEvents.filter(
					event =>
						event.type === "agent_end" &&
						event.stopReason === "maintenance" &&
						event.maintenanceOutcome === "aborted",
				),
			).toHaveLength(1);
			expect(
				loop.events.filter(
					event =>
						event.type === "agent_end" &&
						event.stopReason === "maintenance" &&
						event.maintenanceOutcome === "aborted",
				),
			).toHaveLength(1);
			expect(loop.streamCallCount()).toBe(1);
			expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).toBeNull();
		} finally {
			unsubscribe();
			await loop.session.dispose();
		}
	});

	it("B1 reports aborted when cancellation lands just after compaction append and schedules no continuation", async () => {
		const loop = await buildLoopSession({
			extensionSource: shortCircuitExtensionSource(),
			responder: call =>
				call === 1
					? assistantFor(model, {
							content: [{ type: "toolCall", id: "post-append-call", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 80_000,
							stopReason: "toolUse",
						})
					: assistantFor(model, {
							content: [{ type: "text", text: "late continuation" }],
							totalTokens: 5_000,
							stopReason: "stop",
						}),
		});
		const unsubscribe = loop.session.subscribe(event => {
			if (event.type === "auto_compaction_end" && event.result) void loop.session.abort();
		});
		try {
			await seedCompactableLoop(loop.session);
			await loop.session.prompt("go");
			await loop.session.waitForIdle();

			expect(
				loop.agentEvents.filter(
					event =>
						event.type === "agent_end" &&
						event.stopReason === "maintenance" &&
						event.maintenanceOutcome === "aborted",
				),
			).toHaveLength(1);
			expect(loop.streamCallCount()).toBe(1);
			expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).not.toBeNull();
		} finally {
			unsubscribe();
			await loop.session.dispose();
		}
	});
	it("B1 aborts during prune and does not continue after the rewrite finishes", async () => {
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const codex = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!codex) throw new Error("Expected bundled Codex model");
		let closed = 0;
		const loop = await buildLoopSession({
			model: codex,
			responder: call =>
				call === 1
					? assistantFor(codex, {
							content: [{ type: "toolCall", id: "prune-race-call", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 80_000,
							stopReason: "toolUse",
						})
					: assistantFor(codex, {
							content: [{ type: "text", text: "late continuation" }],
							totalTokens: 5_000,
							stopReason: "stop",
						}),
		});
		loop.session.providerSessionState.set("openai-codex-responses", { close: () => closed++ });
		const rewriteGate = Promise.withResolvers<void>();
		const rewriteEntered = Promise.withResolvers<void>();
		const manager = loop.session.sessionManager as unknown as {
			rewriteEntries: () => Promise<void>;
		};
		const originalRewriteEntries = manager.rewriteEntries.bind(manager);
		manager.rewriteEntries = async () => {
			rewriteEntered.resolve();
			await rewriteGate.promise;
			await originalRewriteEntries();
		};
		try {
			// Five 30k-token outputs leave 90k pruneable after the 40k protection
			// window, enough to avert the 100k threshold from the 180k usage anchor.
			await seedPrunableLoop(loop.session, 5, "old-prunable-output");
			const prompt = loop.session.prompt("go", { skipCompactionCheck: true });
			await rewriteEntered.promise;
			const abort = loop.session.abort();
			rewriteGate.resolve();
			await Promise.all([prompt, abort]);
			await loop.session.waitForIdle();
			await Bun.sleep(10);

			expect(loop.streamCallCount()).toBe(1);
			expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).toBeNull();
			expect(loop.session.agent.state.messages).toEqual(loop.session.buildDisplaySessionContext().messages);
			expect(closed).toBe(1);
		} finally {
			manager.rewriteEntries = originalRewriteEntries;
			await loop.session.dispose();
		}
	});

	it("B1 aborts during promotion target resolution before the model can switch or continue", async () => {
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const spark = modelRegistry.find("openai-codex", "gpt-5.3-codex-spark");
		const large = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!spark || !large) throw new Error("Expected codex promotion models");
		const startModel = { ...spark, contextWindow: 150_000 };
		const promotionGate = Promise.withResolvers<void>();
		const promotionLookupEntered = Promise.withResolvers<void>();
		const registry = modelRegistry as unknown as {
			getApiKey: (candidate: Model, sessionId?: string) => Promise<string | undefined>;
		};
		const originalGetApiKey = registry.getApiKey.bind(registry);
		registry.getApiKey = async (candidate, sessionId) => {
			if (candidate.provider === large.provider && candidate.id === large.id) {
				promotionLookupEntered.resolve();
				await promotionGate.promise;
			}
			return originalGetApiKey(candidate, sessionId);
		};
		const loop = await buildLoopSession({
			model: startModel,
			settings: { "contextPromotion.enabled": true },
			responder: call =>
				call === 1
					? assistantFor(startModel, {
							content: [{ type: "toolCall", id: "promotion-race-call", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 80_000,
							stopReason: "toolUse",
						})
					: assistantFor(startModel, {
							content: [{ type: "text", text: "late continuation" }],
							totalTokens: 5_000,
							stopReason: "stop",
						}),
		});
		try {
			await seedCompactableLoop(loop.session, startModel);
			const prompt = loop.session.prompt("go");
			await promotionLookupEntered.promise;
			const abort = loop.session.abort();
			promotionGate.resolve();
			await Promise.all([prompt, abort]);
			await loop.session.waitForIdle();

			expect(loop.session.model?.id).toBe(startModel.id);
			expect(loop.streamCallCount()).toBe(1);
			expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).toBeNull();
		} finally {
			registry.getApiKey = originalGetApiKey;
			await loop.session.dispose();
		}
	});
	it("T7 promotes through the real loop, resets the provider epoch, and continues exactly once", async () => {
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const spark = modelRegistry.find("openai-codex", "gpt-5.3-codex-spark");
		const large = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!spark || !large) throw new Error("Expected codex promotion models");
		const startModel = { ...spark, contextWindow: 150_000 };
		const loop = await buildLoopSession({
			model: startModel,
			settings: { "contextPromotion.enabled": true },
			responder: call =>
				call === 1
					? assistantFor(startModel, {
							content: [{ type: "toolCall", id: "promotion-call", name: "noop", arguments: {} }],
							totalTokens: THRESHOLD + 80_000,
							stopReason: "toolUse",
						})
					: assistantFor(large, {
							content: [{ type: "text", text: "promoted completion" }],
							totalTokens: 5_000,
							stopReason: "stop",
						}),
		});
		let closed = 0;
		const previousProviderSessionState = loop.session.providerSessionState;
		previousProviderSessionState.set("openai-codex-responses", { close: () => closed++ });
		try {
			await seedCompactableLoop(loop.session, startModel);
			await loop.session.prompt("go");
			await loop.session.waitForIdle();

			expect(loop.session.model?.contextWindow).toBeGreaterThan(startModel.contextWindow!);
			expect(loop.session.providerSessionState).not.toBe(previousProviderSessionState);
			expect(closed).toBe(0);
			expect(getLatestCompactionEntry(loop.session.sessionManager.getBranch())).toBeNull();
			expect(
				loop.agentEvents.filter(
					event =>
						event.type === "agent_end" &&
						event.stopReason === "maintenance" &&
						event.maintenanceOutcome === "promoted",
				),
			).toHaveLength(1);
			expect(loop.streamCallCount()).toBe(2);
		} finally {
			await loop.session.dispose();
		}
	});
	it("T8 prevents the CJK-heavy provider overflow that occurs without mid-run maintenance", async () => {
		const cjk = "가".repeat(16_000);
		let maintainedOverflow = false;
		const maintained = await buildLoopSession({
			extensionSource: shortCircuitExtensionSource(),
			toolResultText: cjk,
			responder: call => {
				if (call === 1) {
					return assistantFor(model, {
						content: [{ type: "toolCall", id: "cjk-call", name: "noop", arguments: {} }],
						totalTokens: THRESHOLD - 5_000,
						stopReason: "toolUse",
					});
				}
				if (!getLatestCompactionEntry(maintained.session.sessionManager.getBranch())) {
					maintainedOverflow = true;
					return assistantFor(model, {
						content: [],
						totalTokens: 0,
						stopReason: "error",
						errorMessage: "context_length_exceeded: CJK-heavy context overflow",
					});
				}
				return assistantFor(model, {
					content: [{ type: "text", text: "compacted before overflow" }],
					totalTokens: 5_000,
					stopReason: "stop",
				});
			},
		});
		try {
			await seedCompactableLoop(maintained.session);
			await maintained.session.prompt("go");
			await maintained.session.waitForIdle();
			expect(maintained.session.activeMidRunMaintenanceCountForTests).toBe(0);

			expect(THRESHOLD - 5_000 + cjk.length / 4).toBeLessThan(THRESHOLD);
			expect(maintainedOverflow).toBe(false);
			expect(
				maintained.events.some(event => event.type === "auto_compaction_start" && event.reason === "threshold"),
			).toBe(true);
			expect(maintained.streamCallCount()).toBe(2);
		} finally {
			await maintained.session.dispose();
		}

		let counterfactualOverflow = false;
		const counterfactual = await buildLoopSession({
			extensionSource: shortCircuitExtensionSource(),
			toolResultText: cjk,
			responder: call => {
				if (call === 1) {
					return assistantFor(model, {
						content: [{ type: "toolCall", id: "cjk-counterfactual-call", name: "noop", arguments: {} }],
						totalTokens: THRESHOLD - 5_000,
						stopReason: "toolUse",
					});
				}
				if (call === 2) {
					counterfactualOverflow = true;
					return assistantFor(model, {
						content: [],
						totalTokens: 0,
						stopReason: "error",
						errorMessage: "context_length_exceeded: CJK-heavy context overflow",
					});
				}
				return assistantFor(model, {
					content: [{ type: "text", text: "recovered after reactive compaction" }],
					totalTokens: 5_000,
					stopReason: "stop",
				});
			},
		});
		try {
			counterfactual.session.agent.setMaintainContext(undefined);
			await seedCompactableLoop(counterfactual.session);
			await counterfactual.session.prompt("go");
			await counterfactual.session.waitForIdle();

			expect(counterfactualOverflow).toBe(true);
			expect(counterfactual.streamCallCount()).toBeGreaterThanOrEqual(2);
		} finally {
			await counterfactual.session.dispose();
		}
	});
});
