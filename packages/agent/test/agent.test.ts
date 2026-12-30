import { describe, expect, it, spyOn } from "bun:test";
import {
	Agent,
	type AgentMessage,
	type AgentQueuedRunStartDecision,
	type AgentTool,
	ThinkingLevel,
} from "@gajae-code/agent-core";
import type { AssistantMessage, AssistantMessageEventStream, ImageContent, SimpleStreamOptions } from "@gajae-code/ai";
import { z } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { logger } from "@gajae-code/utils";
import { createAssistantMessage } from "./helpers";

describe("Agent", () => {
	it("publishes committed updates without cloning the callback pair for an empty interceptor", async () => {
		const mock = createMockModel({ responses: [{ content: ["visible"] }] });
		const agent = new Agent({ initialState: { model: mock }, streamFn: mock.stream });
		const updates: string[] = [];
		agent.subscribe(event => {
			if (event.type === "message_update") updates.push(event.assistantMessageEvent.type);
		});
		const clone = spyOn(globalThis, "structuredClone");
		try {
			let deltaPair: unknown[] = [];
			let firstCall = 0;
			let pairClones: number | undefined;
			agent.setProvisionalAssistantMessageEventInterceptor((message, event) => {
				if (event.type === "text_delta") {
					deltaPair = [message, event];
					firstCall = clone.mock.calls.length;
				} else if (event.type === "text_end") {
					pairClones = clone.mock.calls.slice(firstCall).filter(([value]) => deltaPair.includes(value)).length;
				}
				return true;
			});
			await agent.prompt("hello");
			expect(updates).toEqual(["text_start", "text_delta", "text_end"]);
			expect(pairClones).toBe(0);
		} finally {
			clone.mockRestore();
		}
	});

	it("honors live interceptor installation and removal after the first update commits", async () => {
		const mock = createMockModel({ responses: [{ content: ["visible"] }] });
		const agent = new Agent({ initialState: { model: mock }, streamFn: mock.stream });
		const callbacks: string[] = [];
		let detachedPair = false;
		agent.setProvisionalAssistantMessageEventInterceptor((live, update) => {
			if (update.type === "text_delta") {
				agent.setAssistantMessageEventInterceptor((message, event) => {
					callbacks.push(event.type);
					detachedPair =
						event.type === "text_delta" && event.partial === message && message !== live && event !== update;
					agent.setAssistantMessageEventInterceptor(undefined);
				});
			}
			return true;
		});
		await agent.prompt("hello");
		expect(callbacks).toEqual(["text_delta"]);
		expect(detachedPair).toBe(true);
	});

	it("preserves a real missing-model refusal when the start-decision observer throws", async () => {
		const observerError = new Error("start observer failed");
		const decisions: AgentQueuedRunStartDecision[] = [];
		let providerCalls = 0;
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const agent = new Agent({
				initialState: { model: undefined, messages: [createAssistantMessage([])] },
				streamFn: () => {
					providerCalls += 1;
					throw new Error("unexpected provider call");
				},
				onQueuedRunStartDecision: decision => {
					decisions.push(decision);
					throw observerError;
				},
			});
			agent.followUp({ role: "user", content: "queued", timestamp: 1 });
			let refusal: unknown;
			try {
				await agent.continue();
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(Error);
			expect(refusal).toMatchObject({ message: "No model configured" });
			expect(decisions).toEqual([expect.objectContaining({ disposition: "not-started", error: refusal })]);
			expect(refusal).not.toBe(observerError);
			expect(providerCalls).toBe(0);
			expect(warn).toHaveBeenCalledWith("Queued run start decision callback failed", { error: observerError });
		} finally {
			warn.mockRestore();
		}
	});

	it("reports the exact consumed batch and original missing-model refusal after asynchronous promotion", async () => {
		const promoted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const decisions: AgentQueuedRunStartDecision[] = [];
		let providerCalls = 0;
		const agent = new Agent({
			initialState: { messages: [createAssistantMessage([])] },
			followUpMode: "all",
			streamFn: () => {
				providerCalls += 1;
				throw new Error("unexpected provider call");
			},
			onFollowUpConsumed: async () => {
				promoted.resolve();
				await release.promise;
			},
			onQueuedRunStartDecision: decision => decisions.push(decision),
		});
		const first: AgentMessage = { role: "user", content: "same text", timestamp: 1 };
		const second: AgentMessage = { role: "user", content: "same text", timestamp: 2 };
		agent.followUp(first);
		agent.followUp(second);
		const continuing = agent.continue();
		await promoted.promise;
		expect(decisions).toEqual([]);
		agent.setModel(undefined);
		release.resolve();
		let refusal: unknown;
		try {
			await continuing;
		} catch (error) {
			refusal = error;
		}
		if (!(refusal instanceof Error)) throw new Error("Expected queued model-guard refusal", { cause: refusal });
		expect(decisions).toEqual([
			{ disposition: "not-started", consumedQueuedMessages: [first, second], error: refusal },
		]);
		expect(decisions[0]?.consumedQueuedMessages[0]).toBe(first);
		expect(decisions[0]?.consumedQueuedMessages[1]).toBe(second);
		expect(providerCalls).toBe(0);
	});

	it("refuses a caller-supplied start refusal after dequeuing exactly the next queued batch", async () => {
		const decisions: AgentQueuedRunStartDecision[] = [];
		const consumed: AgentMessage[][] = [];
		let providerCalls = 0;
		const agent = new Agent({
			initialState: { model: createMockModel({ responses: [] }), messages: [createAssistantMessage([])] },
			followUpMode: "all",
			streamFn: () => {
				providerCalls += 1;
				throw new Error("unexpected provider call");
			},
			onFollowUpConsumed: messages => {
				consumed.push([...messages]);
			},
			onQueuedRunStartDecision: decision => decisions.push(decision),
		});
		const first: AgentMessage = { role: "user", content: "first", timestamp: 1 };
		const second: AgentMessage = { role: "user", content: "second", timestamp: 2 };
		const later: AgentMessage = { role: "user", content: "later", timestamp: 3 };
		agent.followUp(first);
		agent.followUp(second);
		agent.followUp(later, { forceOneAtATime: true });
		const refusal = new Error("start refused");

		await expect(agent.continueQueuedMessages({ fallbackManaged: true, startRefusal: refusal })).rejects.toBe(
			refusal,
		);

		expect(consumed).toEqual([[first, second]]);
		expect(decisions).toEqual([
			{ disposition: "not-started", consumedQueuedMessages: [first, second], error: refusal },
		]);
		expect(agent.snapshotFollowUp()).toEqual([later]);
		expect(agent.state.isStreaming).toBe(false);
		expect(providerCalls).toBe(0);
	});

	it("acceptance closes the queued failure channel even for identical post-start error text", async () => {
		const decisions: AgentQueuedRunStartDecision[] = [];
		let providerCalls = 0;
		const agent = new Agent({
			initialState: { messages: [createAssistantMessage([])] },
			onQueuedRunStartDecision: decision => decisions.push(decision),
			streamFn: () => {
				providerCalls += 1;
				throw new Error("No model configured");
			},
		});
		const queued: AgentMessage = { role: "user", content: "queued", timestamp: 1 };
		agent.followUp(queued);
		await agent.continue({ fallbackManaged: true });
		expect(providerCalls).toBe(1);
		expect(decisions).toEqual([{ disposition: "accepted", consumedQueuedMessages: [queued] }]);
		await agent.prompt("unrelated", { fallbackManaged: true });
		expect(decisions).toHaveLength(1);
	});

	it("reports positive resource-domain refusal without accepting the queued batch", async () => {
		const decisions: AgentQueuedRunStartDecision[] = [];
		const agent = new Agent({
			initialState: { messages: [createAssistantMessage([])] },
			onQueuedRunStartDecision: decision => decisions.push(decision),
		});
		const queued: AgentMessage = { role: "user", content: "queued", timestamp: 1 };
		agent.followUp(queued);
		const open = spyOn(agent.resourceLedger, "open").mockReturnValue(undefined);
		try {
			await expect(agent.continue()).rejects.toThrow("Prompt resource cancellation domain is unavailable");
			expect(decisions).toHaveLength(1);
			expect(decisions[0]?.disposition).toBe("not-started");
			expect(decisions[0]?.consumedQueuedMessages).toEqual([queued]);
		} finally {
			open.mockRestore();
		}
	});

	it("sanitizes provider details before publishing agent_failed", async () => {
		const secret = "provider-token=super-secret request-body-password=hunter2";
		const agent = new Agent({
			streamFn: () => {
				throw Object.assign(new Error(secret), { code: "provider_down", request: { secret } });
			},
		});
		const failures: Array<{ code?: string; message?: string }> = [];
		agent.subscribe(event => {
			if (event.type === "agent_failed") failures.push(event.error as { code?: string; message?: string });
		});
		await agent.prompt("trigger failure", { fallbackManaged: true });
		expect(failures).toHaveLength(1);
		expect(failures[0]).toEqual({ code: "provider_down", message: "Agent run failed." });
		expect(JSON.stringify(failures[0])).not.toContain("super-secret");
		expect(JSON.stringify(failures[0])).not.toContain("hunter2");
	});

	it.each([
		{ status: 402, code: "provider_http_402" },
		{ status: 429, code: "provider_http_429" },
		{ status: 500, code: "provider_rejected" },
	])("preserves structured HTTP provider status %status in agent_failed", async ({ status, code }) => {
		const agent = new Agent({
			streamFn: () => {
				throw Object.assign(new Error(`HTTP ${status}`), { status });
			},
		});
		const failures: Array<{ code?: string; message?: string }> = [];
		agent.subscribe(event => {
			if (event.type === "agent_failed") failures.push(event.error);
		});

		await agent.prompt("trigger status failure", { fallbackManaged: true });

		expect(failures).toEqual([{ code, message: "Agent run failed." }]);
	});

	it.each([
		{ status: 402, code: "provider_http_402" },
		{ status: 429, code: "provider_http_429" },
		{ status: 500, code: "provider_rejected" },
	])("preserves carrier-only HTTP status %status in agent_failed", async ({ status, code }) => {
		const agent = new Agent({
			streamFn: () => {
				throw Object.assign(new Error(`carrier HTTP ${status}`), { transportFailure: { status } });
			},
		});
		const failures: Array<{ code?: string; message?: string }> = [];
		agent.subscribe(event => {
			if (event.type === "agent_failed") failures.push(event.error);
		});

		await agent.prompt("trigger carrier status failure", { fallbackManaged: false });

		expect(failures).toEqual([{ code, message: "Agent run failed." }]);
	});

	it("maps provider-forged lifecycle classifiers to the generic failure class", async () => {
		// Exact-head review P1: a provider error self-declaring "aborted" (or any
		// runtime-owned lifecycle classifier) must never be classified as such;
		// only the runtime itself can authenticate those codes.
		const agent = new Agent({
			streamFn: () => {
				throw Object.assign(new Error("provider claims cancellation"), { code: "aborted" });
			},
		});
		const failures: Array<{ code?: string }> = [];
		agent.subscribe(event => {
			if (event.type === "agent_failed") failures.push(event.error);
		});
		await agent.prompt("trigger forged classifier", { fallbackManaged: true });
		expect(failures).toHaveLength(1);
		expect(failures[0]?.code).toBe("agent_failed");
	});

	it("a throwing subscriber cannot suppress the failure terminal boundary", async () => {
		// Exact-head review P1: listener exceptions must be isolated so the
		// agent_failed → agent_end catch path always completes terminalization.
		const agent = new Agent({
			streamFn: () => {
				throw Object.assign(new Error("provider down"), { code: "provider_down" });
			},
		});
		agent.subscribe(() => {
			throw new Error("misbehaving subscriber");
		});
		await agent.prompt("trigger with hostile listener", { fallbackManaged: true });
		// The run still terminalized on error despite the throwing subscriber.
		const last = agent.state.messages.at(-1) as { stopReason?: string } | undefined;
		expect(last?.stopReason).toBe("error");
	});

	it("logs the redacted underlying cause of a generic run failure", async () => {
		const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const agent = new Agent({
				streamFn: () => {
					throw new Error("OAuth token refresh ownership remained ambiguous", {
						cause: new Error("refresh_token=rt-live-secret-value-123 rejected"),
					});
				},
			});
			await agent.prompt("trigger logged failure", { fallbackManaged: true });
			const call = warnSpy.mock.calls.find(([message]) => message === "Agent run failed");
			expect(call).toBeDefined();
			const context = call?.[1] as { cause?: string; code?: string };
			expect(context.code).toBe("agent_failed");
			expect(context.cause).toContain("OAuth token refresh ownership remained ambiguous");
			expect(context.cause).toContain("caused by Error: refresh_token=");
			expect(JSON.stringify(call)).not.toContain("rt-live-secret-value-123");
			// The transcript still carries only the generic message.
			expect(JSON.stringify(agent.state.messages)).not.toContain("ambiguous");
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("terminal state and history never contain raw provider error text", async () => {
		// Exact-head review P1: a provider error message may carry request bodies or
		// credentials; the catch path must store only the sanitized message in
		// state.error and the terminal assistant message.
		const secret = "sk-SECRET-TOKEN-do-not-log";
		const agent = new Agent({
			streamFn: () => {
				throw Object.assign(new Error(`provider exploded: ${secret}`), { code: "provider_down" });
			},
		});
		await agent.prompt("trigger terminal failure", { fallbackManaged: true });
		expect(JSON.stringify(agent.state.messages)).not.toContain(secret);
		expect(JSON.stringify(agent.state.error ?? "")).not.toContain(secret);
	});

	it("persists only trusted error classifiers and constructor names", async () => {
		const secret = "sk-live-should-never-land-in-jsonl";
		const error = Object.assign(new TypeError(`provider exploded: ${secret}`), { code: "provider_down" });
		Object.defineProperty(error, "name", { configurable: true, value: `Custom${secret}Error` });
		const agent = new Agent({
			streamFn: () => {
				throw error;
			},
		});
		await agent.prompt("trigger classified failure", { fallbackManaged: true });
		const last = agent.state.messages.at(-1) as { errorMessage?: string; errorCode?: string; errorName?: string };
		expect(last).toMatchObject({
			errorMessage: "Agent run failed.",
			errorCode: "provider_down",
			errorName: "TypeError",
		});
		expect(JSON.stringify(last)).not.toContain(secret);
	});

	it("terminalizes when an error name getter throws", async () => {
		const error = Object.assign(new Error("provider exploded"), { code: "provider_down" });
		Object.defineProperty(error, "name", {
			get() {
				throw new Error("hostile getter");
			},
		});
		const agent = new Agent({
			streamFn: () => {
				throw error;
			},
		});
		await agent.prompt("trigger hostile name getter", { fallbackManaged: true });
		const last = agent.state.messages.at(-1) as { stopReason?: string; errorCode?: string; errorName?: string };
		expect(last).toMatchObject({ stopReason: "error", errorName: "Error" });
	});

	it("preserves first-event timeout options and runtime mutations", () => {
		const absent = new Agent();
		expect(absent.streamFirstEventTimeoutMs).toBeUndefined();

		const explicitZero = new Agent({ streamFirstEventTimeoutMs: 0 });
		expect(explicitZero.streamFirstEventTimeoutMs).toBe(0);

		const positive = new Agent({ streamFirstEventTimeoutMs: 12_345 });
		expect(positive.streamFirstEventTimeoutMs).toBe(12_345);
		positive.streamFirstEventTimeoutMs = 0;
		expect(positive.streamFirstEventTimeoutMs).toBe(0);
		positive.streamFirstEventTimeoutMs = undefined;
		expect(positive.streamFirstEventTimeoutMs).toBeUndefined();
	});
	it("should support steering message queueing", async () => {
		const agent = new Agent();

		const message = { role: "user" as const, content: "Queued message", timestamp: Date.now() };
		agent.steer(message);

		// The message is queued but not yet in state.messages
		expect(agent.state.messages).not.toContainEqual(message);
	});

	it("continue() should process queued follow-up messages after an assistant turn", async () => {
		const mock = createMockModel({ responses: [{ content: ["Processed"] }] });
		const agent = new Agent({ streamFn: mock.stream });

		agent.replaceMessages([
			{
				role: "user",
				content: [{ type: "text", text: "Initial" }],
				timestamp: Date.now() - 10,
			},
			createAssistantMessage([{ type: "text", text: "Initial response" }]),
		]);

		agent.followUp({
			role: "user",
			content: [{ type: "text", text: "Queued follow-up" }],
			timestamp: Date.now(),
		});

		await expect(agent.continue()).resolves.toBeUndefined();

		const hasQueuedFollowUp = agent.state.messages.some(message => {
			if (message.role !== "user") return false;
			if (typeof message.content === "string") return message.content === "Queued follow-up";
			return message.content.some(part => part.type === "text" && part.text === "Queued follow-up");
		});

		expect(hasQueuedFollowUp).toBe(true);
		expect(agent.state.messages[agent.state.messages.length - 1].role).toBe("assistant");
	});

	it("continue() honors forced one-at-a-time follow-ups even when batching is enabled", async () => {
		const mock = createMockModel({
			responses: [{ content: ["Processed 1"] }, { content: ["Processed 2"] }],
		});
		const agent = new Agent({ streamFn: mock.stream, followUpMode: "all" });

		agent.replaceMessages([
			{
				role: "user",
				content: [{ type: "text", text: "Initial" }],
				timestamp: Date.now() - 10,
			},
			createAssistantMessage([{ type: "text", text: "Initial response" }]),
		]);

		agent.followUp(
			{
				role: "user",
				content: [{ type: "text", text: "Queued follow-up 1" }],
				timestamp: Date.now(),
			},
			{ forceOneAtATime: true },
		);
		agent.followUp(
			{
				role: "user",
				content: [{ type: "text", text: "Queued follow-up 2" }],
				timestamp: Date.now() + 1,
			},
			{ forceOneAtATime: true },
		);

		await expect(agent.continue()).resolves.toBeUndefined();

		const recentMessages = agent.state.messages.slice(-4);
		expect(recentMessages.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(mock.calls.length).toBe(2);
	});

	it("continue() should keep one-at-a-time steering semantics from assistant tail", async () => {
		const mock = createMockModel({
			responses: [{ content: ["Processed 1"] }, { content: ["Processed 2"] }],
		});
		const agent = new Agent({ streamFn: mock.stream });

		agent.replaceMessages([
			{
				role: "user",
				content: [{ type: "text", text: "Initial" }],
				timestamp: Date.now() - 10,
			},
			createAssistantMessage([{ type: "text", text: "Initial response" }]),
		]);

		// Seed the queue directly: steer() only admits into a live run.
		agent.restoreSteering([
			{
				role: "user",
				content: [{ type: "text", text: "Steering 1" }],
				timestamp: Date.now(),
			},
			{
				role: "user",
				content: [{ type: "text", text: "Steering 2" }],
				timestamp: Date.now() + 1,
			},
		]);

		await expect(agent.continue()).resolves.toBeUndefined();

		const recentMessages = agent.state.messages.slice(-4);
		expect(recentMessages.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(mock.calls.length).toBe(2);
	});

	it("prompt() rejects image-placeholder-only text without image payload", async () => {
		const mock = createMockModel({ responses: [{ content: ["unreachable"] }] });
		const agent = new Agent({ streamFn: mock.stream });

		await expect(agent.prompt("[image 1]")).rejects.toThrow("#paste-image");
		await expect(agent.prompt("[image 1]\n[image 2]", [])).rejects.toThrow("@path/to/image.png");
		expect(mock.calls).toHaveLength(0);
	});

	it("prompt() allows image-placeholder-only text when image payload is attached", async () => {
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const agent = new Agent({ streamFn: mock.stream });
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };

		await expect(agent.prompt("[image 1]", [image])).resolves.toBeUndefined();

		expect(mock.calls).toHaveLength(1);
		expect(mock.calls[0].context.messages[0].content).toEqual([{ type: "text", text: "[image 1]" }, image]);
	});

	it("prompt() allows normal text that mentions an image placeholder", async () => {
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const agent = new Agent({ streamFn: mock.stream });

		await expect(agent.prompt("Please explain why [image 1] is missing.")).resolves.toBeUndefined();

		expect(mock.calls).toHaveLength(1);
	});
	it("prompt() refreshes tools and system prompt between same-turn model calls", async () => {
		const toolSchema = z.object({ value: z.string() });
		type Details = { value: string };

		const betaTool: AgentTool<typeof toolSchema, Details> = {
			name: "beta",
			label: "Beta",
			description: "Beta tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return { content: [{ type: "text", text: `beta:${params.value}` }], details: { value: params.value } };
			},
		};
		const alphaTool: AgentTool<typeof toolSchema, Details> = {
			name: "alpha",
			label: "Alpha",
			description: "Alpha tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return { content: [{ type: "text", text: `alpha:${params.value}` }], details: { value: params.value } };
			},
		};

		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "alpha", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});

		const agent = new Agent({
			initialState: {
				model: mock,
				systemPrompt: ["prompt-one"],
				tools: [alphaTool],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const unsubscribe = agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "toolResult") {
				agent.setSystemPrompt(["prompt-two"]);
				agent.setTools([alphaTool, betaTool]);
			}
		});

		await agent.prompt("refresh tools");
		unsubscribe();

		const observed = mock.calls.map(call => ({
			systemPrompt: call.context.systemPrompt?.join("\n\n") ?? "",
			toolNames: (call.context.tools ?? []).map(tool => tool.name),
		}));
		expect(observed).toEqual([
			{ systemPrompt: "prompt-one", toolNames: ["alpha"] },
			{ systemPrompt: "prompt-two", toolNames: ["alpha", "beta"] },
		]);
	});

	it("prompt() drops stale forced toolChoice after same-turn tool refresh", async () => {
		const toolSchema = z.object({ value: z.string() });
		type Details = { value: string };

		const betaTool: AgentTool<typeof toolSchema, Details> = {
			name: "beta",
			label: "Beta",
			description: "Beta tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return { content: [{ type: "text", text: `beta:${params.value}` }], details: { value: params.value } };
			},
		};
		const alphaTool: AgentTool<typeof toolSchema, Details> = {
			name: "alpha",
			label: "Alpha",
			description: "Alpha tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return { content: [{ type: "text", text: `alpha:${params.value}` }], details: { value: params.value } };
			},
		};

		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "alpha", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});

		const agent = new Agent({
			initialState: {
				model: mock,
				tools: [alphaTool],
				messages: [],
			},
			streamFn: mock.stream,
		});

		const unsubscribe = agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "toolResult") {
				agent.setTools([betaTool]);
			}
		});

		await agent.prompt("refresh tools", { toolChoice: { type: "function", name: "alpha" } });
		unsubscribe();

		const observed = mock.calls.map(call => ({
			toolNames: (call.context.tools ?? []).map(tool => tool.name),
			toolChoice: call.options?.toolChoice,
		}));
		expect(observed).toEqual([
			{ toolNames: ["alpha"], toolChoice: { type: "function", name: "alpha" } },
			{ toolNames: ["beta"], toolChoice: undefined },
		]);
	});

	it("keeps the run's model and credential when live state switches models mid-run", async () => {
		const runModel = createMockModel({
			id: "run-model",
			provider: "run-provider",
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "switch-model", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const otherModel = createMockModel({
			id: "other-model",
			provider: "other-provider",
			responses: [{ content: ["other"] }],
		});
		const observed: Array<{
			model: string;
			provider: string;
			apiKey: string | undefined;
			reasoning: SimpleStreamOptions["reasoning"];
		}> = [];
		const keyProviders: string[] = [];
		const switchSchema = z.object({});
		type SwitchDetails = Record<string, never>;
		const switchTool: AgentTool<typeof switchSchema, SwitchDetails> = {
			name: "switch-model",
			label: "Switch model",
			description: "Switches live state to another model",
			parameters: switchSchema,
			async execute() {
				agent.setModel(otherModel);
				agent.setThinkingLevel(ThinkingLevel.High);
				return { content: [{ type: "text", text: "switched" }], details: {} };
			},
		};
		const agent = new Agent({
			initialState: {
				model: runModel,
				thinkingLevel: ThinkingLevel.Low,
				tools: [switchTool],
				messages: [],
			},
			getApiKey: async providerId => {
				keyProviders.push(providerId);
				return `key-for-${providerId}`;
			},
			streamFn: (model, context, options) => {
				observed.push({
					model: model.id,
					provider: model.provider,
					apiKey: options?.apiKey,
					reasoning: options?.reasoning,
				});
				return (model === runModel ? runModel : otherModel).stream(model, context, options);
			},
		});

		await agent.prompt("run");

		expect(observed.map(item => item.provider)).toEqual(["run-provider", "run-provider"]);
		expect(observed.map(item => item.model)).toEqual(["run-model", "run-model"]);
		expect(observed.map(item => item.apiKey)).toEqual(["key-for-run-provider", "key-for-run-provider"]);
		expect(observed.map(item => item.reasoning)).toEqual([ThinkingLevel.Low, ThinkingLevel.High]);
		expect(keyProviders).toEqual(["run-provider", "run-provider"]);
		expect(agent.state.model).toBe(otherModel);
	});

	it("re-reads thinking level for each model call within a run", async () => {
		const toolSchema = z.object({ value: z.string() });
		type Details = { value: string };
		const alphaTool: AgentTool<typeof toolSchema, Details> = {
			name: "alpha",
			label: "Alpha",
			description: "Alpha tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return { content: [{ type: "text", text: `alpha:${params.value}` }], details: { value: params.value } };
			},
		};

		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "alpha", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});

		const agent = new Agent({
			initialState: {
				model: mock,
				thinkingLevel: ThinkingLevel.Low,
				tools: [alphaTool],
				messages: [],
			},
			streamFn: mock.stream,
		});

		// Bump thinking level mid-run, after the first assistant turn finishes
		// and before the second model call (which follows the tool result).
		const unsubscribe = agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "toolResult") {
				agent.setThinkingLevel(ThinkingLevel.High);
			}
		});

		await agent.prompt("run");
		unsubscribe();

		const reasoningPerCall: Array<SimpleStreamOptions["reasoning"]> = mock.calls.map(call => call.options?.reasoning);
		expect(reasoningPerCall).toEqual([ThinkingLevel.Low, ThinkingLevel.High]);
	});

	it("acknowledges synchronous canonical publication even when the processor unsubscribes", async () => {
		const agent = new Agent();
		const event = { type: "message_end", message: createAssistantMessage([]) } as const;
		const published: AgentMessage[] = [];
		const unsubscribe = agent.subscribeCanonicalEvents(received => {
			if (received.type === "message_end") published.push(received.message);
			unsubscribe();
			return undefined;
		});

		await expect(agent.emitExternalEvent(event, { awaitCanonical: true })).resolves.toBeUndefined();
		expect(published).toEqual([event.message]);
		expect(agent.state.messages).toEqual([event.message]);
	});

	it("rejects canonical acknowledgment when no processor is installed", async () => {
		const agent = new Agent();
		const event = { type: "message_end", message: createAssistantMessage([]) } as const;

		await expect(agent.emitExternalEvent(event, { awaitCanonical: true })).rejects.toThrow(
			"The session transcript processor is unavailable",
		);
	});

	it("does not acknowledge a processor installed by an observer after emission", async () => {
		const agent = new Agent();
		const event = { type: "message_end", message: createAssistantMessage([]) } as const;
		let publications = 0;
		agent.subscribe(() => {
			agent.subscribeCanonicalEvents(() => {
				publications += 1;
				return undefined;
			});
		});

		await expect(agent.emitExternalEvent(event, { awaitCanonical: true })).rejects.toThrow(
			"The session transcript processor is unavailable",
		);
		expect(publications).toBe(0);
	});

	it("preserves synchronous canonical processor errors in the acknowledgment", async () => {
		const agent = new Agent();
		const failure = new Error("canonical publication failed synchronously");
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			agent.subscribeCanonicalEvents(() => {
				throw failure;
			});
			await expect(
				agent.emitExternalEvent(
					{ type: "message_end", message: createAssistantMessage([]) },
					{ awaitCanonical: true },
				),
			).rejects.toBe(failure);
		} finally {
			warn.mockRestore();
		}
	});

	it("keeps ordinary external emission synchronous with a pending canonical processor", async () => {
		const agent = new Agent();
		const completion = Promise.withResolvers<void>();
		const event = { type: "message_end", message: createAssistantMessage([]) } as const;
		const observed: AgentMessage[] = [];
		agent.subscribeCanonicalEvents(() => completion.promise);
		agent.subscribe(received => {
			if (received.type === "message_end") observed.push(received.message);
		});

		expect(agent.emitExternalEvent(event)).toBeUndefined();
		expect(observed).toEqual([event.message]);
		completion.resolve();
		await completion.promise;
	});

	it("waits for each canonical emission but not an asynchronous observer before dispatch", async () => {
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "one", name: "probe", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const completion = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const observer = Promise.withResolvers<void>();
		const dispatched: string[] = [];
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe",
			parameters: z.object({}),
			execute: async () => {
				dispatched.push("tool");
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const agent = new Agent({ initialState: { model: mock, tools: [tool] }, streamFn: mock.stream });
		agent.subscribeCanonicalEvents(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && dispatched.length === 0) {
				entered.resolve();
				return completion.promise;
			}
		});
		agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") return observer.promise;
		});
		const run = agent.prompt("run");
		await entered.promise;
		expect(dispatched).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		completion.resolve();
		await run;
		expect(dispatched).toEqual(["tool"]);
		expect(mock.calls).toHaveLength(2);
		observer.resolve();
	});

	it("stops tool and provider progression when canonical publication rejects", async () => {
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "one", name: "probe", arguments: {} }] },
				{ content: ["must not request"] },
			],
		});
		const entered = Promise.withResolvers<void>();
		const completion = Promise.withResolvers<void>();
		let dispatches = 0;
		const tool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe",
			parameters: z.object({}),
			execute: async () => {
				dispatches++;
				return { content: [{ type: "text", text: "must not execute" }], details: {} };
			},
		};
		const agent = new Agent({ initialState: { model: mock, tools: [tool] }, streamFn: mock.stream });
		agent.subscribeCanonicalEvents(event => {
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.content.some(block => block.type === "toolCall")
			) {
				entered.resolve();
				return completion.promise;
			}
		});
		const run = agent.prompt("run");
		await entered.promise;
		completion.reject(new Error("canonical publication refused"));
		await run;
		expect(dispatches).toBe(0);
		expect(mock.calls).toHaveLength(1);
		expect(
			agent.state.messages.some(
				message =>
					message.role === "toolResult" &&
					message.content.some(
						block => block.type === "text" && block.text.includes("canonical publication refused"),
					),
			),
		).toBe(false);
	});

	it("logs the underlying cause when canonical publication aborts the run", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const failure = new Error("Shared session mutation requires transaction admission: append entry");
			const mock = createMockModel({ responses: [{ content: ["must not continue"] }] });
			const agent = new Agent({ initialState: { model: mock, tools: [] }, streamFn: mock.stream });
			agent.subscribeCanonicalEvents(event =>
				event.type === "message_end" && event.message.role === "assistant" ? Promise.reject(failure) : undefined,
			);
			await agent.prompt("run");
			const call = warn.mock.calls.find(([message]) => message === "Agent run aborted with an underlying failure");
			expect(call).toBeDefined();
			expect(call?.[1]).toMatchObject({ code: "aborted", cause: expect.stringContaining(failure.message) });
		} finally {
			warn.mockRestore();
		}
	});

	it("does not log a run failure for a deliberate cancellation", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const mock = createMockModel({ responses: [{ content: ["cancelled"] }] });
			const entered = Promise.withResolvers<void>();
			const completion = Promise.withResolvers<void>();
			const agent = new Agent({ initialState: { model: mock, tools: [] }, streamFn: mock.stream });
			agent.subscribeCanonicalEvents(event => {
				if (event.type === "message_end" && event.message.role === "assistant") {
					entered.resolve();
					return completion.promise;
				}
			});
			const run = agent.prompt("run");
			await entered.promise;
			agent.abort();
			completion.resolve();
			await run;
			const messages = warn.mock.calls.map(([message]) => message);
			expect(messages).not.toContain("Agent run failed");
			expect(messages).not.toContain("Agent run aborted with an underlying failure");
		} finally {
			warn.mockRestore();
		}
	});

	it("does not report a forced abort as a run failure", async () => {
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const mock = createMockModel({ responses: [{ content: ["forced"] }] });
			const entered = Promise.withResolvers<void>();
			const completion = Promise.withResolvers<void>();
			const agent = new Agent({ initialState: { model: mock, tools: [] }, streamFn: mock.stream });
			agent.subscribeCanonicalEvents(event => {
				if (event.type === "message_end" && event.message.role === "assistant") {
					entered.resolve();
					return completion.promise;
				}
			});
			const run = agent.prompt("run");
			await entered.promise;
			agent.forceAbort("Force aborted");
			completion.resolve();
			await run;
			const messages = warn.mock.calls.map(([message]) => message);
			expect(messages).not.toContain("Agent run failed");
			expect(messages).not.toContain("Agent run aborted with an underlying failure");
		} finally {
			warn.mockRestore();
		}
	});

	it("does not dispatch non-abortable tools after cancellation during canonical admission", async () => {
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", id: "one", name: "probe", arguments: {} }] }],
		});
		const entered = Promise.withResolvers<void>();
		const completion = Promise.withResolvers<void>();
		let dispatches = 0;
		const agent = new Agent({
			initialState: {
				model: mock,
				tools: [
					{
						name: "probe",
						label: "Probe",
						description: "Probe",
						parameters: z.object({}),
						nonAbortable: true,
						execute: async () => {
							dispatches++;
							return { content: [], details: {} };
						},
					},
				],
			},
			streamFn: mock.stream,
		});
		agent.subscribeCanonicalEvents(event => {
			if (event.type === "message_end" && event.message.role === "assistant") {
				entered.resolve();
				return completion.promise;
			}
		});
		const run = agent.prompt("run");
		await entered.promise;
		agent.abort();
		completion.resolve();
		await run;
		expect(dispatches).toBe(0);
		expect(mock.calls).toHaveLength(1);
	});

	it("keeps unsubscribed external publication synchronous and admissions distinct for duplicate emissions", async () => {
		const agent = new Agent();
		const message: AgentMessage = { role: "user", content: "duplicate", timestamp: 1 };
		const observed: AgentMessage[] = [];
		agent.subscribe(event => {
			if (event.type === "message_end") observed.push(event.message);
		});
		agent.emitExternalEvent({ type: "message_end", message });
		expect(observed).toEqual([message]);
		expect(agent.state.messages).toEqual([message]);
		const completions = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let index = 0;
		agent.subscribeCanonicalEvents(event =>
			event.type === "message_end" ? completions[index++].promise : undefined,
		);
		agent.emitExternalEvent({ type: "message_end", message });
		agent.emitExternalEvent({ type: "message_end", message });
		expect(index).toBe(2);
		expect(agent.state.messages).toEqual([message, message, message]);
		completions[0].resolve();
		completions[1].resolve();
		await Promise.all(completions.map(item => item.promise));
	});

	it("returns static metadata via the plain setter", () => {
		const agent = new Agent();
		expect(agent.metadata).toBeUndefined();

		const value = { user_id: "static" };
		agent.metadata = value;
		expect(agent.metadata).toEqual({ user_id: "static" });

		agent.metadata = undefined;
		expect(agent.metadata).toBeUndefined();
	});

	it("metadataForProvider resolves dynamic value at every call when a resolver is installed", () => {
		const agent = new Agent();
		let live = "alpha";
		agent.setMetadataResolver(() => ({ user_id: live }));

		expect(agent.metadataForProvider("anthropic")).toEqual({ user_id: "alpha" });
		live = "beta";
		expect(agent.metadataForProvider("anthropic")).toEqual({ user_id: "beta" });
		// Static getter is unaffected by the resolver.
		expect(agent.metadata).toBeUndefined();
	});

	it("clears any installed resolver when assigning the plain setter", () => {
		const agent = new Agent();
		agent.setMetadataResolver(() => ({ user_id: "from-resolver" }));
		expect(agent.metadataForProvider("any")).toEqual({ user_id: "from-resolver" });

		agent.metadata = { user_id: "from-static" };
		expect(agent.metadata).toEqual({ user_id: "from-static" });
		expect(agent.metadataForProvider("any")).toEqual({ user_id: "from-static" });
	});

	it("metadataForProvider returns undefined from the resolver even when a static value is set", () => {
		// Pin the contract that an installed resolver wins unconditionally over
		// `#metadata` in the per-provider path.
		const agent = new Agent();
		agent.metadata = { user_id: "static" };
		agent.setMetadataResolver(() => undefined);
		expect(agent.metadataForProvider("any")).toBeUndefined();
		// The static getter returns the pre-set static value; the resolver does not affect it.
		expect(agent.metadata).toEqual({ user_id: "static" });
	});

	it("reverts to the plain-setter value when the resolver is cleared via setMetadataResolver(undefined)", () => {
		const agent = new Agent();
		agent.metadata = { user_id: "static" };
		agent.setMetadataResolver(() => ({ user_id: "from-resolver" }));
		expect(agent.metadataForProvider("any")).toEqual({ user_id: "from-resolver" });

		agent.setMetadataResolver(undefined);
		expect(agent.metadataForProvider("any")).toEqual({ user_id: "static" });
		expect(agent.metadata).toEqual({ user_id: "static" });
	});
	it("preserves HTTP status from thrown transport errors", async () => {
		for (const [property, status] of [
			["errorStatus", 401],
			["status", 502],
		] as const) {
			const mock = createMockModel();
			const streamFn = async () => {
				throw Object.assign(new Error("transport failed"), { [property]: status });
			};
			const agent = new Agent({ initialState: { model: mock }, streamFn });

			await agent.prompt("hello");

			const message = agent.state.messages.at(-1);
			expect(message?.role).toBe("assistant");
			if (message?.role !== "assistant") throw new Error("Expected synthesized assistant error");
			expect(message.errorStatus).toBe(status);
		}
	});

	it("prioritizes errorStatus over HTTP status mentioned in a transport error message", async () => {
		const mock = createMockModel();
		const streamFn = async () => {
			throw Object.assign(new Error("request failed after HTTP 502"), { errorStatus: 401 });
		};
		const agent = new Agent({ initialState: { model: mock }, streamFn });

		await agent.prompt("hello");

		const message = agent.state.messages.at(-1);
		expect(message?.role).toBe("assistant");
		if (message?.role !== "assistant") throw new Error("Expected synthesized assistant error");
		expect(message.errorStatus).toBe(401);
	});

	it("releases once after result settlement when acquiring the iterator throws", async () => {
		const result = Promise.withResolvers<AssistantMessage>();
		const released = Promise.withResolvers<void>();
		let releases = 0;
		const agent = new Agent({
			initialState: { model: createMockModel(), tools: [] },
			streamFn: () =>
				({
					[Symbol.asyncIterator]() {
						throw new Error("iterator creation failed");
					},
					result: () => result.promise,
				}) as unknown as AssistantMessageEventStream,
		});
		try {
			await agent.prompt("hello", {
				beforeProviderRequest: () => () => {
					releases++;
					released.resolve();
				},
			});
			expect(agent.state.error).toBe("Agent run failed.");
			expect(releases).toBe(0);
		} finally {
			result.resolve(createAssistantMessage([]));
		}
		await released.promise;
		expect(releases).toBe(1);
	});

	it("returns an abort immediately and releases the provider request only after a late factory response settles", async () => {
		const mock = createMockModel();
		const factoryStarted = Promise.withResolvers<void>();
		const lateResponse = Promise.withResolvers<AssistantMessageEventStream>();
		const closeStarted = Promise.withResolvers<void>();
		const result = Promise.withResolvers<AssistantMessage>();
		const released = Promise.withResolvers<void>();
		let releaseCount = 0;
		const agent = new Agent({
			initialState: { model: mock, tools: [] },
			streamFn: () => {
				factoryStarted.resolve();
				return lateResponse.promise;
			},
		});
		const run = agent.prompt("hello", {
			beforeProviderRequest: () => () => {
				releaseCount += 1;
				released.resolve();
			},
		});
		await factoryStarted.promise;
		agent.abort();
		await run;
		expect(releaseCount).toBe(0);

		lateResponse.resolve({
			[Symbol.asyncIterator]: () => ({
				next: async () => ({ done: true, value: undefined }),
				return: () => {
					closeStarted.resolve();
					return Promise.resolve({ done: true as const, value: undefined });
				},
			}),
			result: () => result.promise,
		} as unknown as AssistantMessageEventStream);
		await closeStarted.promise;
		expect(releaseCount).toBe(0);

		result.resolve(createAssistantMessage([]));
		await released.promise;
		expect(releaseCount).toBe(1);
	});

	it("holds the provider request across an abort until a pending iterator closes and its result settles", async () => {
		const mock = createMockModel();
		const response = Promise.withResolvers<AssistantMessageEventStream>();
		const iteratorStarted = Promise.withResolvers<void>();
		const closeStarted = Promise.withResolvers<void>();
		const closeResult = Promise.withResolvers<IteratorResult<never>>();
		const result = Promise.withResolvers<AssistantMessage>();
		const released = Promise.withResolvers<void>();
		let releaseCount = 0;
		const agent = new Agent({
			initialState: { model: mock, tools: [] },
			streamFn: () => response.promise,
		});
		const run = agent.prompt("hello", {
			beforeProviderRequest: () => () => {
				releaseCount += 1;
				released.resolve();
			},
		});
		response.resolve({
			[Symbol.asyncIterator]: () => ({
				next: () => {
					iteratorStarted.resolve();
					return closeResult.promise;
				},
				return: () => {
					closeStarted.resolve();
					return closeResult.promise;
				},
			}),
			result: () => result.promise,
		} as unknown as AssistantMessageEventStream);
		await iteratorStarted.promise;
		agent.abort();
		await run;
		expect(releaseCount).toBe(0);
		await closeStarted.promise;
		expect(releaseCount).toBe(0);

		closeResult.resolve({ done: true, value: undefined });
		result.resolve(createAssistantMessage([]));
		await released.promise;
		expect(releaseCount).toBe(1);
	});
});
