import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage, type AgentOptions } from "@gajae-code/agent-core";
import type { AssistantMessage, Model, ToolResultMessage } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai/models";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { HindsightSessionState } from "@gajae-code/coding-agent/hindsight/state";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";

function testModel() {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model");
	return model;
}

function assistantTail(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "completed" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 0,
	};
}

function toolResultTail(): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "result" }],
		isError: false,
		timestamp: 0,
	};
}

async function createSession(messages: AgentMessage[]): Promise<AgentSession> {
	const agent = new Agent({ initialState: { model: testModel(), systemPrompt: ["Test"], tools: [], messages } });
	const authStorage = await AuthStorage.create(":memory:");
	return new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: new ModelRegistry(authStorage),
	});
}

describe("AgentSession startup continuation", () => {
	it("rejects empty and terminal assistant persisted tails without calling Agent.continue", async () => {
		const terminalTails: AgentMessage[][] = [[], [assistantTail()]];
		for (const messages of terminalTails) {
			const session = await createSession(messages);
			try {
				const continueSpy = vi.spyOn(session.agent, "continue");

				await expect(session.continuePersistedHistory()).rejects.toThrow(
					"Cannot continue from persisted message history",
				);
				expect(continueSpy).not.toHaveBeenCalled();
			} finally {
				await session.dispose();
			}
		}
	});

	it("delegates and awaits Agent.continue exactly once for user and tool-result tails", async () => {
		const resumableTails: AgentMessage[][] = [
			[{ role: "user", content: "resume", timestamp: 0 }],
			[{ role: "user", content: "resume", timestamp: 0 }, toolResultTail()],
		];
		for (const messages of resumableTails) {
			const session = await createSession(messages);
			try {
				const completion = Promise.withResolvers<void>();
				const continueSpy = vi.spyOn(session.agent, "continue").mockImplementation(() => completion.promise);
				const continuation = session.continuePersistedHistory();

				for (let attempt = 0; attempt < 100 && continueSpy.mock.calls.length === 0; attempt += 1)
					await Bun.sleep(1);
				expect(continueSpy).toHaveBeenCalledTimes(1);
				let settled = false;
				void continuation.then(() => {
					settled = true;
				});
				await Promise.resolve();
				expect(settled).toBe(false);
				completion.resolve();
				await continuation;
			} finally {
				await session.dispose();
			}
		}
	});

	it("propagates Agent.continue rejection", async () => {
		const session = await createSession([{ role: "user", content: "resume", timestamp: 0 }]);
		const expected = new Error("continuation failed");
		const continueSpy = vi.spyOn(session.agent, "continue").mockRejectedValue(expected);

		await expect(session.continuePersistedHistory()).rejects.toBe(expected);
		expect(continueSpy).toHaveBeenCalledTimes(1);
		await session.dispose();
	});
});

function selector(model: Model): string {
	return `${model.provider}/${model.id}`;
}

function retryableFailure(model: Model): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage & { transportFailure: { kind: "transport"; status: number } } = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "rate limit exceeded",
			errorStatus: 429,
			timestamp: Date.now(),
			transportFailure: { kind: "transport", status: 429 },
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

describe("AgentSession startup continuation lifecycle", () => {
	let tempDir: TempDir | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	afterEach(async () => {
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		vi.restoreAllMocks();
	});

	async function createManagedSession(streamFn: AgentOptions["streamFn"], maxAttempts = 1): Promise<void> {
		const primary = getBundledModel("anthropic", "claude-sonnet-4-5");
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!primary || !fallback) throw new Error("Expected bundled fallback test models");
		tempDir = TempDir.createSync("@startup-continue-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.setRuntimeApiKey(primary.provider, "primary-key");
		authStorage.setRuntimeApiKey(fallback.provider, "fallback-key");
		const agent = new Agent({
			getApiKey: provider => `${provider}-key`,
			initialState: {
				model: primary,
				systemPrompt: ["Test"],
				tools: [],
				messages: [{ role: "user", content: "resume", timestamp: 0 }],
			},
			streamFn,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"fallback.maxAttempts": maxAttempts,
			"retry.baseDelayMs": 1,
		});
		settings.setModelRole("default", selector(primary));
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
		});
		session.setConfiguredModelChain("default", [selector(primary), selector(fallback)], "test");
	}

	it("emits one terminal agent_end after a successful managed continuation", async () => {
		const mock = createMockModel({ responses: [{ content: ["continued"] }] });
		await createManagedSession((model, context, options) => mock.stream(model, context, options));
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));

		await session!.continuePersistedHistory();
		await session!.waitForIdle();

		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
		expect(session!.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "continued" }],
		});
		expect(session!.isStreaming).toBe(false);
	});

	it("holds agent_end until a managed retry recovers", async () => {
		let attempts = 0;
		const accepted = createMockModel({ responses: [{ content: ["recovered"] }] });
		await createManagedSession((model, context, options) => {
			attempts += 1;
			return attempts === 1 ? retryableFailure(model) : accepted.stream(model, context, options);
		});
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const order: string[] = [];
		session!.subscribe(event => {
			if (event.type === "auto_retry_start" || event.type === "auto_retry_end" || event.type === "agent_end") {
				order.push(event.type);
			}
		});

		await session!.continuePersistedHistory();
		await session!.waitForIdle();

		expect(attempts).toBe(2);
		expect(order).toEqual(["auto_retry_start", "auto_retry_end", "agent_end"]);
	});

	it("emits one terminal agent_end when the managed fallback chain is exhausted", async () => {
		await createManagedSession(model => retryableFailure(model));
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));

		await session!.continuePersistedHistory();
		await session!.waitForIdle();

		const agentEnds = events.filter(event => event.type === "agent_end");
		expect(agentEnds).toHaveLength(1);
		expect(session!.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		expect(session!.isStreaming).toBe(false);
	});

	it("propagates continuation-start failure without fabricating agent_end", async () => {
		const mock = createMockModel({ responses: [{ content: ["unused"] }] });
		await createManagedSession((model, context, options) => mock.stream(model, context, options));
		const expected = new Error("continuation failed before loop entry");
		vi.spyOn(session!.agent, "continue").mockRejectedValue(expected);
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));

		await expect(session!.continuePersistedHistory()).rejects.toBe(expected);

		expect(events.filter(event => event.type === "agent_end")).toHaveLength(0);
		expect(session!.isStreaming).toBe(false);
	});

	it("emits one cancelled agent_end when startup continuation is aborted", async () => {
		const pending = new AssistantMessageEventStream();
		await createManagedSession(() => pending);
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));
		const continuation = session!.continuePersistedHistory();
		// Abort only once the agent loop is blocked in `next()` on the provider stream,
		// so this covers the pending-read abort race rather than the pre-consumption check.
		const deadline = Date.now() + 1_000;
		while (!(pending.hasActiveConsumer && session!.isStreaming)) {
			if (Date.now() >= deadline) throw new Error("Timed out waiting for provider stream consumption");
			await Bun.sleep(1);
		}

		await session!.abort();
		await continuation;
		await session!.waitForIdle();

		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
		expect(events.find(event => event.type === "agent_end")).toMatchObject({ stopReason: "cancelled" });
		expect(Boolean(session!.isStreaming)).toBe(false);
	});

	it("does not duplicate terminal delivery after the agent event subscription reconnects", async () => {
		const mock = createMockModel({ responses: [{ content: ["continued"] }, { content: ["after reconnect"] }] });
		await createManagedSession((model, context, options) => mock.stream(model, context, options));
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));

		await session!.continuePersistedHistory();
		expect(await session!.newSession()).toBe(true);
		await session!.prompt("verify reconnect");
		await session!.waitForIdle();

		expect(events.filter(event => event.type === "agent_end")).toHaveLength(2);
		expect(
			events.filter(
				event =>
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.content.some(part => part.type === "text" && part.text === "after reconnect"),
			),
		).toHaveLength(1);
	});

	it("rejects without agent_end when startup continuation is aborted during preflight", async () => {
		let streamCalls = 0;
		await createManagedSession(() => {
			streamCalls++;
			return new AssistantMessageEventStream();
		});
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));
		// Hold preflight on the startup turn barrier so the abort provably lands
		// before the run is accepted; the barrier is never released.
		const barrier = Promise.withResolvers<void>();
		session!.extendStartupTurnBarrier(barrier.promise);

		const continuation = session!.continuePersistedHistory();
		const outcome = continuation.then(
			() => undefined,
			(error: unknown) => error,
		);
		await scheduler.yield();
		await session!.abort();

		expect(await outcome).toMatchObject({ name: "PromptPreflightCancelledError" });
		await session!.waitForIdle();
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(0);
		expect(streamCalls).toBe(0);
		expect(Boolean(session!.isStreaming)).toBe(false);
	});

	it("rejects without agent_end when startup continuation is aborted during post-preflight preparation", async () => {
		let streamCalls = 0;
		await createManagedSession(() => {
			streamCalls++;
			return new AssistantMessageEventStream();
		});
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));
		// Mock hindsight recall to hold during preparation so the abort lands
		// after the preflight check but during the message preparation.
		const hindsightPreparing = Promise.withResolvers<void>();
		const preparationStarted = Promise.withResolvers<void>();
		vi.spyOn(session!, "getHindsightSessionState").mockReturnValue({
			maybeRecallOnAgentStart: () => {
				preparationStarted.resolve();
				return hindsightPreparing.promise;
			},
			getRecallSnippetForInjection: () => undefined,
			markRecallSnippetInjected: () => {},
			setSessionId: () => {},
			invalidateOutstandingRecall: () => {},
			dispose: async () => {},
		} as unknown as HindsightSessionState);

		const continuation = session!.continuePersistedHistory();
		const outcome = continuation.then(
			() => undefined,
			(error: unknown) => error,
		);
		await preparationStarted.promise;
		await session!.abort();
		// Don't complete the hindsight preparation

		expect(await outcome).toMatchObject({ name: "PromptPreflightCancelledError" });
		await session!.waitForIdle();
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(0);
		expect(streamCalls).toBe(0);
		expect(Boolean(session!.isStreaming)).toBe(false);
	});

	it("rejects an abort queued after the preparation race final check", async () => {
		let streamCalls = 0;
		await createManagedSession(() => {
			streamCalls++;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: assistantTail() }));
			return stream;
		});
		const events: AgentSessionEvent[] = [];
		session!.subscribe(event => events.push(event));
		let prepared = false;
		let abortQueued = false;
		vi.spyOn(session!, "getHindsightSessionState").mockReturnValue({
			maybeRecallOnAgentStart: async () => {},
			getRecallSnippetForInjection: () => {
				prepared = true;
				return undefined;
			},
			invalidateOutstandingRecall: () => {},
			dispose: async () => {},
		} as unknown as HindsightSessionState);
		const removeEventListener = AbortSignal.prototype.removeEventListener;
		const cleanupSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener").mockImplementation(function (
			this: AbortSignal,
			...args: Parameters<AbortSignal["removeEventListener"]>
		) {
			removeEventListener.apply(this, args);
			// The race removes its abort listener in finally, after its final check.
			// Queue cancellation ahead of the caller's promise continuation.
			if (prepared && args[0] === "abort" && !abortQueued) {
				abortQueued = true;
				queueMicrotask(() => void session!.abort());
			}
		});
		try {
			const outcome = await session!.continuePersistedHistory().then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(abortQueued).toBe(true);
			expect(outcome).toMatchObject({ name: "PromptPreflightCancelledError" });
			await session!.waitForIdle();
			expect(streamCalls).toBe(0);
			expect(events.filter(event => event.type === "agent_end")).toHaveLength(0);
		} finally {
			cleanupSpy.mockRestore();
		}
	});

	it("does not mutate the transcript when abandoned continuation preparation settles after abort", async () => {
		let streamCalls = 0;
		await createManagedSession(() => {
			streamCalls++;
			return new AssistantMessageEventStream();
		});
		const hindsightPreparing = Promise.withResolvers<void>();
		const preparationStarted = Promise.withResolvers<void>();
		vi.spyOn(session!, "getHindsightSessionState").mockReturnValue({
			maybeRecallOnAgentStart: () => {
				preparationStarted.resolve();
				return hindsightPreparing.promise;
			},
			getRecallSnippetForInjection: () => "stale recall",
			markRecallSnippetInjected: () => {},
			setSessionId: () => {},
			invalidateOutstandingRecall: () => {},
			dispose: async () => {},
		} as unknown as HindsightSessionState);

		const outcome = session!.continuePersistedHistory().then(
			() => undefined,
			(error: unknown) => error,
		);
		await preparationStarted.promise;
		await session!.abort();
		expect(await outcome).toMatchObject({ name: "PromptPreflightCancelledError" });

		const messagesAtAbort = session!.agent.state.messages.length;
		hindsightPreparing.resolve();
		await Bun.sleep(10);
		await session!.waitForIdle();

		expect(session!.agent.state.messages).toHaveLength(messagesAtAbort);
		expect(
			session!.agent.state.messages.some(
				message =>
					message.role === "custom" && (message as { customType?: string }).customType === "hindsight-recall",
			),
		).toBe(false);
		expect(streamCalls).toBe(0);
	});
});
