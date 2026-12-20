import { describe, expect, it } from "bun:test";
import {
	agentLoop,
	agentLoopContinue,
	agentLoopDetailed,
	INTENT_FIELD,
	normalizeTools,
} from "@gajae-code/agent-core/agent-loop";
import { AppendOnlyContextManager } from "@gajae-code/agent-core/append-only-context";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	ToolCallContext,
} from "@gajae-code/agent-core/types";
import type { AssistantMessage, Context, Message, Model, ToolResultMessage } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as z from "zod/v4";
import { createAssistantMessage, createUserMessage, identityConverter } from "./helpers";

describe("agentLoop with AgentMessage", () => {
	it("forwards provider conversation authority separately from generic session affinity", async () => {
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const captured: Array<{ sessionId?: string; providerSessionId?: string }> = [];
		const stream = agentLoop(
			[createUserMessage("Hello")],
			{ systemPrompt: ["You are helpful."], messages: [], tools: [] },
			{
				model: mock,
				convertToLlm: identityConverter,
				sessionId: "logical-session",
				providerSessionId: "opaque-provider-session",
			},
			undefined,
			(model, context, options) => {
				captured.push({ sessionId: options?.sessionId, providerSessionId: options?.providerSessionId });
				return mock.stream(model, context, options);
			},
		);

		for await (const _event of stream) {
			// drain
		}

		expect(captured).toEqual([
			{ sessionId: "opaque-provider-session", providerSessionId: "opaque-provider-session" },
		]);
	});

	it("does not manufacture provider conversation authority from a logical session ID", async () => {
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const captured: Array<{ sessionId?: string; providerSessionId?: string }> = [];
		const stream = agentLoop(
			[createUserMessage("Hello")],
			{ systemPrompt: ["You are helpful."], messages: [], tools: [] },
			{ model: mock, convertToLlm: identityConverter, sessionId: "logical-session" },
			undefined,
			(model, context, options) => {
				captured.push({ sessionId: options?.sessionId, providerSessionId: options?.providerSessionId });
				return mock.stream(model, context, options);
			},
		);

		for await (const _event of stream) {
			// drain
		}

		expect(captured).toEqual([{ sessionId: "logical-session", providerSessionId: undefined }]);
	});

	it("forwards first-event timeout overrides to provider stream options", async () => {
		for (const testCase of [
			{ name: "absent", timeout: undefined },
			{ name: "zero", timeout: 0 },
			{ name: "positive", timeout: 12_345 },
		]) {
			const mock = createMockModel({ responses: [{ content: ["ok"] }] });
			const receivedTimeouts: Array<number | undefined> = [];
			const stream = agentLoop(
				[createUserMessage("Hello")],
				{ systemPrompt: ["You are helpful."], messages: [], tools: [] },
				{
					model: mock,
					convertToLlm: identityConverter,
					...(testCase.timeout === undefined ? {} : { streamFirstEventTimeoutMs: testCase.timeout }),
				},
				undefined,
				(model, context, options) => {
					receivedTimeouts.push(options?.streamFirstEventTimeoutMs);
					return mock.stream(model, context, options);
				},
			);

			for await (const _event of stream) {
				// drain
			}

			expect(receivedTimeouts, testCase.name).toEqual([testCase.timeout]);
		}
	});
	it("should emit events with AgentMessage types", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};

		const mock = createMockModel({ responses: [{ content: ["Hi there!"] }] });
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("Hello")], context, config, undefined, mock.stream);

		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();

		// Should have user message and assistant message
		expect(messages.length).toBe(2);
		expect(messages[0].role).toBe("user");
		expect(messages[1].role).toBe("assistant");

		// Verify event sequence
		const eventTypes = events.map(e => e.type);
		expect(eventTypes).toContain("agent_start");
		expect(eventTypes).toContain("turn_start");
		expect(eventTypes).toContain("message_start");
		expect(eventTypes).toContain("message_end");
		expect(eventTypes).toContain("turn_end");
		expect(eventTypes).toContain("agent_end");
	});

	it("emits an aborted assistant message when cancellation happens before provider events", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};
		const mock = createMockModel();
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };
		const controller = new AbortController();
		// The mock provider would reject without a configured response; we want the
		// agent's abort path to kick in before any event is emitted. Use a raw stream
		// that never emits anything.
		const streamFn = () => new AssistantMessageEventStream();

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("Hello")], context, config, controller.signal, streamFn);
		queueMicrotask(() => controller.abort());

		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();
		const finalMessage = messages[messages.length - 1];
		expect(finalMessage.role).toBe("assistant");
		if (finalMessage.role !== "assistant") throw new Error("Expected assistant message");
		expect(finalMessage.stopReason).toBe("aborted");
		expect(finalMessage.errorMessage).toBe("Request was aborted");
		expect(finalMessage.transportFailure?.providerCode).not.toBe("empty_response");
		const agentEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "agent_end" }> => event.type === "agent_end",
		);
		expect(agentEnd?.stopReason).toBe("cancelled");
	});

	it("keeps a pending synthetic recovery from being reported as completed after abort", async () => {
		const controller = new AbortController();
		const mock = createMockModel({ responses: [{ content: ["initial answer"] }] });
		const recoveryMessage = createUserMessage("recover the provider-side tool result");
		const events: AgentEvent[] = [];
		let recoveryPolled = 0;
		const stream = agentLoop(
			[createUserMessage("start")],
			{ systemPrompt: [""], messages: [], tools: [] },
			{
				model: mock,
				convertToLlm: identityConverter,
				getSyntheticRecoveryMessage: async () => {
					recoveryPolled++;
					return recoveryMessage;
				},
			},
			controller.signal,
			mock.stream,
		);

		for await (const event of stream) {
			events.push(event);
			if (event.type === "message_end" && event.message.role === "assistant") controller.abort();
		}

		const agentEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "agent_end" }> => event.type === "agent_end",
		);
		expect(recoveryPolled).toBe(1);
		expect(agentEnd?.stopReason).toBe("cancelled");
	});

	it("should handle custom message types via convertToLlm", async () => {
		// Create a custom message type
		interface CustomNotification {
			role: "notification";
			text: string;
			timestamp: number;
		}

		const notification: CustomNotification = {
			role: "notification",
			text: "This is a notification",
			timestamp: Date.now(),
		};

		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [notification as unknown as AgentMessage], // Custom message in context
			tools: [],
		};

		let convertedMessages: Message[] = [];
		const mock = createMockModel({ responses: [{ content: ["Response"] }] });
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: messages => {
				// Filter out notifications, convert rest
				convertedMessages = messages
					.filter(m => (m as { role: string }).role !== "notification")
					.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
				return convertedMessages;
			},
		};

		const stream = agentLoop([createUserMessage("Hello")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}

		// The notification should have been filtered out in convertToLlm
		expect(convertedMessages.length).toBe(1); // Only user message
		expect(convertedMessages[0].role).toBe("user");
	});

	it("should apply transformContext before convertToLlm", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [
				createUserMessage("old message 1"),
				createAssistantMessage([{ type: "text", text: "old response 1" }]),
				createUserMessage("old message 2"),
				createAssistantMessage([{ type: "text", text: "old response 2" }]),
			],
			tools: [],
		};

		let transformedMessages: AgentMessage[] = [];
		let convertedMessages: Message[] = [];

		const mock = createMockModel({ responses: [{ content: ["Response"] }] });
		const config: AgentLoopConfig = {
			model: mock,
			transformContext: async messages => {
				// Keep only last 2 messages (prune old ones)
				transformedMessages = messages.slice(-2);
				return transformedMessages;
			},
			convertToLlm: messages => {
				convertedMessages = messages.filter(
					m => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
				) as Message[];
				return convertedMessages;
			},
		};

		const stream = agentLoop([createUserMessage("new message")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}

		// transformContext should have been called first, keeping only last 2
		expect(transformedMessages.length).toBe(2);
		// Then convertToLlm receives the pruned messages
		expect(convertedMessages.length).toBe(2);
	});

	it("shares ordered tool call batch context across calls interleaved with text", async () => {
		const toolSchema = z.object({ value: z.string() });
		const contexts: ToolCallContext[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const toolCall = (ctx as { toolCall?: ToolCallContext })?.toolCall;
				if (toolCall) {
					contexts.push(toolCall);
				}
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } },
						"Another echo follows.",
						{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "world" } },
					],
				},
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			getToolContext: toolCall => ({ toolCall }) as AgentToolContext,
		};

		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}

		expect(contexts).toHaveLength(2);
		expect(contexts[0]?.batchId).toBe(contexts[1]?.batchId);
		expect(contexts[0]?.toolCalls).toBe(contexts[1]?.toolCalls);
		expect(contexts[0]?.total).toBe(2);
		expect(contexts[0]?.toolCalls).toEqual([
			{ id: "tool-1", name: "echo" },
			{ id: "tool-2", name: "echo" },
		]);
		expect(contexts[0]?.index).toBe(0);
		expect(contexts[1]?.index).toBe(1);
	});

	it("pauses at the safe boundary after a tool call without aborting the tool", async () => {
		const toolSchema = z.object({ value: z.string() });
		let abortSeen = false;
		let toolCompleted = false;
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params, signal) {
				abortSeen = signal?.aborted ?? false;
				toolCompleted = true;
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		let pauseChecks = 0;
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }] },
				{ content: ["should not be requested after pause"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			shouldPause: () => {
				pauseChecks += 1;
				return toolCompleted;
			},
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, mock.stream);
		for await (const event of stream) events.push(event);

		const agentEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "agent_end" }> => event.type === "agent_end",
		);
		expect(toolCompleted).toBe(true);
		expect(abortSeen).toBe(false);
		expect(pauseChecks).toBeGreaterThan(0);
		expect(agentEnd?.stopReason).toBe("paused");
	});

	it("processes queued steering before honoring a pause request", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		let steeringDelivered = false;
		let pauseRequested = false;
		let steeringPolls = 0;
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }] },
				{ content: ["ack steer"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			shouldPause: () => pauseRequested,
			getSteeringMessages: async () => {
				steeringPolls += 1;
				if (steeringPolls === 1 || pauseRequested || steeringDelivered) return [];
				steeringDelivered = true;
				pauseRequested = true;
				return [createUserMessage("steer before pause")];
			},
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, mock.stream);
		for await (const event of stream) events.push(event);

		const agentEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "agent_end" }> => event.type === "agent_end",
		);
		const messages = await stream.result();
		expect(messages.some(message => message.role === "user" && message.content === "steer before pause")).toBe(true);
		expect(
			messages.some(
				message =>
					message.role === "assistant" &&
					message.content[0]?.type === "text" &&
					message.content[0].text === "ack steer",
			),
		).toBe(true);
		expect(agentEnd?.stopReason).toBe("paused");
	});

	it("should handle tool calls and results", async () => {
		const toolSchema = z.object({ value: z.string() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, mock.stream);

		for await (const event of stream) {
			events.push(event);
		}

		// Tool should have been executed
		expect(executed).toEqual(["hello"]);

		// Should have tool execution events
		const toolStart = events.find(e => e.type === "tool_execution_start");
		const toolEnd = events.find(e => e.type === "tool_execution_end");
		expect(toolStart).toBeDefined();
		expect(toolEnd).toBeDefined();
		if (toolEnd?.type === "tool_execution_end") {
			expect(toolEnd.isError).toBeFalsy();
		}
	});

	it("recovers without tools after repeated malformed tool calls", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				throw new Error("invalid calls must not execute");
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: {} }] },
				{ content: ["answered without tools"] },
			],
		});
		const streamedToolCounts: number[] = [];
		const streamedMessages: Message[][] = [];
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			streamedToolCounts.push(args[1].tools?.length ?? 0);
			streamedMessages.push(args[1].messages);
			return mock.stream(...args);
		};
		const events: AgentEvent[] = [];
		const stream = agentLoop(
			[createUserMessage("echo something")],
			context,
			{ model: mock, convertToLlm: identityConverter },
			undefined,
			inspectingStream,
		);

		for await (const event of stream) {
			events.push(event);
		}

		expect(events.filter(event => event.type === "tool_execution_end")).toHaveLength(2);
		expect(streamedToolCounts).toEqual([1, 1, 0]);
		expect(streamedMessages[2].at(-1)).toMatchObject({
			role: "user",
			content: expect.stringContaining("Do not call any tools"),
			synthetic: true,
		});
		expect(events.at(-1)).toMatchObject({ type: "agent_end", stopReason: "completed" });
		expect(
			events.findLast(
				event =>
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.content.some(block => block.type === "text" && block.text === "answered without tools"),
			),
		).toBeDefined();
	});
	it("keeps the recovery assistant in the next request's durable history", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				throw new Error("invalid calls must not execute");
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: {} }] },
				{ content: ["recovery assistant"] },
				{ content: ["follow-up answer"] },
			],
		});
		const requests: Context[] = [];
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			requests.push(args[1]);
			return mock.stream(...args);
		};
		let suppliedFollowUp = false;
		const stream = agentLoop(
			[createUserMessage("echo something")],
			context,
			{
				model: mock,
				convertToLlm: identityConverter,
				getFollowUpMessages: async () => {
					if (suppliedFollowUp) return [];
					suppliedFollowUp = true;
					return [createUserMessage("follow-up")];
				},
			},
			undefined,
			inspectingStream,
		);
		for await (const _event of stream) {
			// drain
		}

		expect(requests[2]?.messages.at(-1)).toMatchObject({
			role: "user",
			content: expect.stringContaining("Do not call any tools"),
			synthetic: true,
		});
		expect(
			requests[3]?.messages.some(
				message =>
					message.role === "assistant" &&
					message.content.some(block => block.type === "text" && block.text === "recovery assistant"),
			),
		).toBe(true);
	});

	it("forces static tool choice to none on the recovery request", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				throw new Error("invalid calls must not execute");
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: {} }] },
				{ content: ["recovered"] },
			],
		});
		const requests: Context[] = [];
		const toolChoices: unknown[] = [];
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			requests.push(args[1]);
			toolChoices.push(args[2]?.toolChoice);
			return mock.stream(...args);
		};
		const stream = agentLoop(
			[createUserMessage("echo something")],
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{ model: mock, convertToLlm: identityConverter, toolChoice: "required" },
			undefined,
			inspectingStream,
		);
		for await (const _event of stream) {
			// drain
		}

		expect(requests[2]?.tools).toEqual([]);
		expect(requests[2]?.messages.at(-1)).toMatchObject({
			content: expect.stringContaining("Do not call any tools"),
		});
		expect(toolChoices[2]).toBe("none");
	});

	it("does not consume dynamic tool choice during recovery", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				throw new Error("invalid calls must not execute");
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: {} }] },
				{ content: ["recovered"] },
				{ content: ["follow-up answer"] },
			],
		});
		const queuedChoices: NonNullable<AgentLoopConfig["toolChoice"]>[] = ["auto", "any", "required"];
		const consumedChoices: NonNullable<AgentLoopConfig["toolChoice"]>[] = [];
		const requests: Context[] = [];
		const toolChoices: unknown[] = [];
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			requests.push(args[1]);
			toolChoices.push(args[2]?.toolChoice);
			return mock.stream(...args);
		};
		let suppliedFollowUp = false;
		const stream = agentLoop(
			[createUserMessage("echo something")],
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{
				model: mock,
				convertToLlm: identityConverter,
				getToolChoice: () => {
					const choice = queuedChoices.shift();
					if (choice) consumedChoices.push(choice);
					return choice;
				},
				getFollowUpMessages: async () => {
					if (suppliedFollowUp) return [];
					suppliedFollowUp = true;
					return [createUserMessage("follow-up")];
				},
			},
			undefined,
			inspectingStream,
		);
		for await (const _event of stream) {
			// drain
		}

		expect(requests[2]?.tools).toEqual([]);
		expect(requests[2]?.messages.at(-1)).toMatchObject({
			content: expect.stringContaining("Do not call any tools"),
		});
		expect(toolChoices).toEqual(["auto", "any", "none", "required"]);
		expect(consumedChoices).toEqual(["auto", "any", "required"]);
		expect(queuedChoices).toEqual([]);
	});

	it("preserves append-only prefix identity across recovery", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				throw new Error("invalid calls must not execute");
			},
		};
		const appendOnlyContext = new AppendOnlyContextManager();
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: {} }] },
				{ content: ["recovered"] },
			],
		});
		const requests: Context[] = [];
		let beforeRecovery: { fingerprint: string; version: number } | undefined;
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			requests.push(args[1]);
			if (requests.length === 2) {
				beforeRecovery = {
					fingerprint: appendOnlyContext.prefix.fingerprint,
					version: appendOnlyContext.prefix.version,
				};
			}
			return mock.stream(...args);
		};
		const stream = agentLoop(
			[createUserMessage("echo something")],
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{ model: mock, convertToLlm: identityConverter, appendOnlyContext },
			undefined,
			inspectingStream,
		);
		for await (const _event of stream) {
			// drain
		}

		expect(requests[2]?.tools).toEqual([]);
		expect(requests[2]?.messages.at(-1)).toMatchObject({
			content: expect.stringContaining("Do not call any tools"),
		});
		expect(beforeRecovery).toBeDefined();
		if (!beforeRecovery) throw new Error("Expected prefix snapshot before recovery");
		expect(appendOnlyContext.prefix.fingerprint).toBe(beforeRecovery.fingerprint);
		expect(appendOnlyContext.prefix.version).toBe(beforeRecovery.version);
	});

	it("does not persist the recovery synthetic in the append-only log", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				throw new Error("invalid calls must not execute");
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const appendOnlyContext = new AppendOnlyContextManager();
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: {} }] },
				{ content: ["recovered"] },
				{ content: ["follow-up answer"] },
			],
		});
		const requests: Context[] = [];
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			requests.push(args[1]);
			return mock.stream(...args);
		};
		let suppliedFollowUp = false;
		const stream = agentLoop(
			[createUserMessage("echo something")],
			context,
			{
				model: mock,
				convertToLlm: identityConverter,
				appendOnlyContext,
				getFollowUpMessages: async () => {
					if (suppliedFollowUp) return [];
					suppliedFollowUp = true;
					return [createUserMessage("follow-up")];
				},
			},
			undefined,
			inspectingStream,
		);
		for await (const _event of stream) {
			// drain
		}

		expect(requests[2]?.tools).toEqual([]);
		expect(requests[2]?.messages.at(-1)).toMatchObject({
			content: expect.stringContaining("Do not call any tools"),
		});
		expect(
			appendOnlyContext.log
				.entries()
				.some(message => typeof message.content === "string" && message.content.includes("Do not call any tools")),
		).toBe(false);
		expect(appendOnlyContext.log.entries()).toEqual(requests[3]?.messages);
	});

	// The converted-context cache is keyed by provider-visible content hashes and
	// does not carry its suffix-reuse state across separate `agentLoopContinue`
	// invocations, so a fresh run legitimately converts its whole history. The
	// recovery-specific invariant is therefore NOT "the next turn converts exactly
	// the durable suffix" — it is that a recovery turn leaves the durable
	// conversion input IDENTICAL to a run that never recovered, i.e. the
	// request-only synthetic never inflates later durable conversions.
	it("does not leak the recovery synthetic into later durable conversions", async () => {
		const tool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: {
				type: "object",
				properties: { value: { type: "string" } },
				required: ["value"],
			},
			async execute() {
				throw new Error("invalid calls must not execute");
			},
		};
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [createUserMessage("echo something")],
			tools: [tool],
		};
		const appendOnlyContext = new AppendOnlyContextManager();
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: {} }] },
				{ content: ["recovered"] },
				{ content: ["follow-up answer"] },
			],
		});
		const requests: Context[] = [];
		const conversionSizes: number[] = [];
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			requests.push(args[1]);
			return mock.stream(...args);
		};
		const config: AgentLoopConfig = {
			model: mock,
			appendOnlyContext,
			convertToLlm: messages => {
				conversionSizes.push(messages.length);
				return identityConverter(messages);
			},
		};
		const recovery = agentLoopContinue(context, config, undefined, inspectingStream);
		for await (const _event of recovery) {
			// drain
		}
		await recovery.result();

		context.messages.push(createUserMessage("follow-up one"), createUserMessage("follow-up two"));
		const ordinary = agentLoopContinue(context, config, undefined, inspectingStream);
		for await (const _event of ordinary) {
			// drain
		}
		await ordinary.result();

		const recoveryRequest = requests[2];
		const nextOrdinaryRequest = requests[3];
		expect(recoveryRequest?.tools).toEqual([]);
		expect(recoveryRequest?.messages.at(-1)).toMatchObject({
			content: expect.stringContaining("Do not call any tools"),
		});

		// The recovery turn itself converts ONLY the synthetic in append-only mode.
		const recoveryConversionSize = conversionSizes[3];
		expect(recoveryConversionSize).toBe(1);

		// The next ordinary turn converts exactly the durable history and nothing
		// more: the synthetic is absent, so the conversion input equals the real
		// durable message count rather than durable + 1.
		expect(conversionSizes.at(-1)).toBe(context.messages.length - 1);
		expect(nextOrdinaryRequest?.messages).not.toContainEqual(
			expect.objectContaining({ content: expect.stringContaining("Do not call any tools") }),
		);
	});

	it("skips recovery-turn tool calls while preserving paired result accounting", async () => {
		const toolSchema = z.object({ value: z.string() });
		let executions = 0;
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				executions += 1;
				return { content: [{ type: "text", text: "executed" }], details: { value: "recovery" } };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: {} }] },
				{ content: [{ type: "toolCall", id: "tool-3", name: "echo", arguments: { value: "recovery" } }] },
				{ content: ["recovery acknowledged"] },
			],
		});
		const requests: Context[] = [];
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			requests.push(args[1]);
			return mock.stream(...args);
		};
		const detailed = agentLoopDetailed(
			[createUserMessage("echo something")],
			{ systemPrompt: [""], messages: [], tools: [tool] },
			{ model: mock, convertToLlm: identityConverter },
			undefined,
			inspectingStream,
		);
		const events: AgentEvent[] = [];
		for await (const event of detailed.stream) {
			events.push(event);
		}
		const { telemetry, coverage } = await detailed.detailed();

		expect(requests[2]?.tools).toEqual([]);
		expect(requests[2]?.messages.at(-1)).toMatchObject({
			content: expect.stringContaining("Do not call any tools"),
		});
		expect(executions).toBe(0);
		const recoveryResult = events.find(
			(event): event is Extract<AgentEvent, { type: "message_end" }> =>
				event.type === "message_end" &&
				event.message.role === "toolResult" &&
				event.message.toolCallId === "tool-3",
		);
		if (recoveryResult?.message.role !== "toolResult") {
			throw new Error("Expected paired tool result for recovery call");
		}
		expect(recoveryResult.message.isError).toBe(true);
		expect(telemetry?.tools.skipped).toBe(1);
		expect(telemetry?.tools.byName.echo?.skipped).toBe(1);
		expect(coverage?.toolsInvoked).toEqual(["echo"]);
	});

	it("keeps tools available when repeated calls fail during execution", async () => {
		const toolSchema = z.object({ value: z.string() });
		let executions = 0;
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute() {
				executions += 1;
				throw new Error("transient execution failure");
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "same" } }] },
				{ content: [{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "same" } }] },
				{ content: ["recovered normally"] },
			],
		});
		const streamedToolCounts: number[] = [];
		const inspectingStream = (...args: Parameters<typeof mock.stream>) => {
			streamedToolCounts.push(args[1].tools?.length ?? 0);
			return mock.stream(...args);
		};
		const stream = agentLoop(
			[createUserMessage("echo something")],
			context,
			{ model: mock, convertToLlm: identityConverter },
			undefined,
			inspectingStream,
		);

		for await (const _event of stream) {
			// drain
		}

		expect(executions).toBe(2);
		expect(streamedToolCounts).toEqual([1, 1, 1]);
	});

	it("injects and strips intent when intent tracing is enabled", async () => {
		const toolSchema = z.object({ value: z.string() });
		const executedParams: Record<string, unknown>[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executedParams.push(params as Record<string, unknown>);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tool-1",
							name: "echo",
							arguments: { value: "hello", [INTENT_FIELD]: "Read one file" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			intentTracing: true,
		};

		const stream = agentLoop([createUserMessage("run")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}
		const messages = await stream.result();
		const assistantWithToolCall = messages.find(
			message => message.role === "assistant" && message.content.some(content => content.type === "toolCall"),
		) as AssistantMessage | undefined;
		const tracedToolCall = assistantWithToolCall?.content.find(content => content.type === "toolCall");

		const firstRequestToolSchema = mock.calls[0]?.context.tools?.[0]?.parameters as
			| { properties?: Record<string, unknown>; required?: string[] }
			| undefined;
		expect(firstRequestToolSchema?.properties).toMatchObject({
			value: { type: "string" },
			[INTENT_FIELD]: { type: "string" },
		});
		expect(firstRequestToolSchema?.required ?? []).not.toContain(INTENT_FIELD);
		expect(executedParams).toEqual([{ value: "hello" }]);
		expect(tracedToolCall?.type).toBe("toolCall");
		if (tracedToolCall?.type === "toolCall") {
			expect(tracedToolCall.intent).toBe("Read one file");
		}
	});

	it("runs intent-traced tools when the model omits intent", async () => {
		const toolSchema = z.object({ value: z.string() });
		const executedParams: Record<string, unknown>[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executedParams.push(params as Record<string, unknown>);
				return { content: [{ type: "text", text: `echoed: ${params.value}` }] };
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});

		const stream = agentLoop(
			[createUserMessage("run")],
			context,
			{ model: mock, convertToLlm: identityConverter, intentTracing: true },
			undefined,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}

		expect(executedParams).toEqual([{ value: "hello" }]);
	});

	it("derives function-valued tool intent for models without intent-field support", async () => {
		const executedParams: Record<string, unknown>[] = [];
		const tool: AgentTool = {
			name: "derived",
			label: "Derived",
			description: "Tool with derived intent",
			parameters: z.object({ value: z.string() }),
			intent: () => "Derived intent",
			async execute(_toolCallId, params) {
				executedParams.push(params as Record<string, unknown>);
				return { content: [{ type: "text", text: "done" }] };
			},
		};
		const mock = createMockModel({
			provider: "deepseek",
			id: "deepseek-chat",
			responses: [
				{ content: [{ type: "toolCall", id: "tool-deepseek", name: "derived", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const intents: (string | undefined)[] = [];
		for await (const event of agentLoop(
			[createUserMessage("run")],
			context,
			{ model: mock, convertToLlm: identityConverter, intentTracing: true },
			undefined,
			mock.stream,
		)) {
			if (event.type === "tool_execution_start") intents.push(event.intent);
		}
		expect(executedParams).toEqual([{ value: "hello" }]);
		expect(intents).toEqual(["Derived intent"]);
	});

	it("normalizes intent schemas according to per-tool mode and PI_NO_INTENT", () => {
		const previousNoIntent = Bun.env.PI_NO_INTENT;
		try {
			delete Bun.env.PI_NO_INTENT;
			const optionalParameters = {
				type: "object",
				properties: { value: { type: "string" } },
			};
			const requiredPathParameters = {
				type: "object",
				properties: { path: { type: "string" } },
				required: ["path"],
			};
			const defaultTool: AgentTool = {
				name: "default",
				label: "Default",
				description: "Default tool",
				parameters: optionalParameters,
				execute: async () => ({ content: [{ type: "text", text: "done" }] }),
			};
			const requiredPathTool: AgentTool = {
				...defaultTool,
				name: "required-path",
				parameters: requiredPathParameters,
			};
			const requireTool: AgentTool = { ...defaultTool, name: "require", intent: "require" };
			const omitTool: AgentTool = { ...defaultTool, name: "omit", intent: "omit" };
			const functionIntentTool: AgentTool = { ...defaultTool, name: "function-intent", intent: () => "Tool intent" };

			const normalized =
				normalizeTools([defaultTool, requiredPathTool, requireTool, omitTool, functionIntentTool], true) ?? [];
			const defaultParams = normalized[0]?.parameters as {
				properties?: Record<string, unknown>;
				required?: string[];
			};
			const requiredPathParams = normalized[1]?.parameters as {
				properties?: Record<string, unknown>;
				required?: string[];
			};
			const requireParams = normalized[2]?.parameters as {
				properties?: Record<string, unknown>;
				required?: string[];
			};
			const omitParams = normalized[3]?.parameters as { properties?: Record<string, unknown>; required?: string[] };
			const functionIntentParams = normalized[4]?.parameters as {
				properties?: Record<string, unknown>;
				required?: string[];
			};

			expect(defaultParams.properties?.[INTENT_FIELD]).toEqual({ type: "string" });
			expect(Object.keys(defaultParams.properties ?? {})).toEqual(["value", INTENT_FIELD]);
			expect(defaultParams.required ?? []).not.toContain(INTENT_FIELD);
			expect(requiredPathParams.properties?.[INTENT_FIELD]).toEqual({ type: "string" });
			expect(requiredPathParams.required ?? []).toEqual(["path"]);
			expect(requireParams.properties?.[INTENT_FIELD]).toEqual({ type: "string" });
			expect(Object.keys(requireParams.properties ?? {})).toEqual(["value", INTENT_FIELD]);
			expect(requireParams.required ?? []).toContain(INTENT_FIELD);
			expect(omitParams.properties?.[INTENT_FIELD]).toBeUndefined();
			expect(omitParams.required ?? []).not.toContain(INTENT_FIELD);
			expect(functionIntentParams.properties?.[INTENT_FIELD]).toBeUndefined();
			expect(functionIntentParams.required ?? []).not.toContain(INTENT_FIELD);

			Bun.env.PI_NO_INTENT = "1";
			const disabled = normalizeTools([defaultTool, requireTool], true) ?? [];
			const disabledDefault = disabled[0]?.parameters as {
				properties?: Record<string, unknown>;
				required?: string[];
			};
			const disabledRequired = disabled[1]?.parameters as {
				properties?: Record<string, unknown>;
				required?: string[];
			};
			expect(disabledDefault.properties?.[INTENT_FIELD]).toBeUndefined();
			expect(disabledDefault.required ?? []).not.toContain(INTENT_FIELD);
			expect(disabledRequired.properties?.[INTENT_FIELD]).toBeUndefined();
			expect(disabledRequired.required ?? []).not.toContain(INTENT_FIELD);
		} finally {
			if (previousNoIntent === undefined) {
				delete Bun.env.PI_NO_INTENT;
			} else {
				Bun.env.PI_NO_INTENT = previousNoIntent;
			}
		}
	});

	it("leaves union-root tool schemas untouched instead of adding intent beside anyOf", () => {
		const unionParameters = {
			anyOf: [
				{
					type: "object",
					properties: { action: { type: "string", const: "screenshot" } },
					required: ["action"],
					additionalProperties: false,
				},
			],
		};
		const tool: AgentTool = {
			name: "computer-like",
			label: "Computer-like",
			description: "Union-root tool",
			parameters: unionParameters,
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		const normalized = normalizeTools([tool], true)?.[0];
		expect(normalized?.parameters).toEqual(unionParameters);
		expect((normalized?.parameters as { properties?: unknown }).properties).toBeUndefined();
	});

	it("preserves a tool-owned intent argument instead of stripping it", async () => {
		const executed: Record<string, unknown>[] = [];
		const tool: AgentTool = {
			name: "own-intent",
			label: "Own intent",
			description: "Tool with its own intent argument",
			parameters: z.object({ intent: z.string(), value: z.string() }),
			execute: async (_toolCallId, params) => {
				executed.push(params as Record<string, unknown>);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const normalized = normalizeTools([tool], true)?.[0];
		const properties = (normalized?.parameters as { properties?: Record<string, unknown> }).properties ?? {};
		expect(properties.intent).toBeDefined();
		expect(Object.keys(properties)).toEqual(["intent", "value"]);

		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tc-own",
							name: "own-intent",
							arguments: { intent: "tool-owned", value: "x" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter, intentTracing: true };
		for await (const _event of agentLoop([createUserMessage("go")], context, config, undefined, mock.stream)) {
			// drain
		}
		expect(executed).toEqual([{ intent: "tool-owned", value: "x" }]);
	});

	it("preserves an intent argument declared in a union branch through validation and execution", async () => {
		const executed: Record<string, unknown>[] = [];
		const parameters = {
			anyOf: [
				{
					type: "object",
					properties: { action: { type: "string", const: "screenshot" }, intent: { type: "string" } },
					required: ["action", "intent"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: { action: { type: "string", const: "click" }, intent: { type: "integer" } },
					required: ["action", "intent"],
					additionalProperties: false,
				},
			],
		};
		const tool: AgentTool = {
			name: "union-owned",
			label: "Union-owned intent",
			description: "Union tool whose branch owns intent",
			parameters,
			execute: async (_toolCallId, params) => {
				executed.push(params as Record<string, unknown>);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const normalized = normalizeTools([tool], true)?.[0];
		expect(normalized?.parameters).toEqual(parameters);

		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tc-union-own",
							name: "union-owned",
							arguments: { action: "screenshot", intent: "User asked for a screenshot" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter, intentTracing: true };
		for await (const _event of agentLoop([createUserMessage("go")], context, config, undefined, mock.stream)) {
			// drain
		}
		expect(executed).toEqual([{ action: "screenshot", intent: "User asked for a screenshot" }]);
	});

	it("preserves an intent argument declared in a referenced union branch through validation and execution", async () => {
		const executed: Record<string, unknown>[] = [];
		const parameters = {
			$defs: {
				Screenshot: {
					type: "object",
					properties: { action: { type: "string", const: "screenshot" }, intent: { type: "string" } },
					required: ["action", "intent"],
					additionalProperties: false,
				},
				Click: {
					type: "object",
					properties: { action: { type: "string", const: "click" } },
					required: ["action"],
					additionalProperties: false,
				},
			},
			anyOf: [{ $ref: "#/$defs/Screenshot" }, { $ref: "#/$defs/Click" }],
		};
		const tool: AgentTool = {
			name: "referenced-union-owned",
			label: "Referenced union-owned intent",
			description: "Union tool whose referenced branch owns intent",
			parameters,
			execute: async (_toolCallId, params) => {
				executed.push(params as Record<string, unknown>);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const normalized = normalizeTools([tool], true)?.[0];
		expect(normalized?.parameters).toEqual(parameters);

		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tc-referenced-union-own",
							name: "referenced-union-owned",
							arguments: { action: "screenshot", intent: "User asked for a screenshot" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter, intentTracing: true };
		for await (const _event of agentLoop([createUserMessage("go")], context, config, undefined, mock.stream)) {
			// drain
		}
		expect(executed).toEqual([{ action: "screenshot", intent: "User asked for a screenshot" }]);
	});

	it("preserves a required intent declared only in one union branch", async () => {
		const executed: Record<string, unknown>[] = [];
		const parameters = {
			oneOf: [
				{ type: "object", properties: { action: { const: "screenshot" } }, required: ["action", "intent"] },
				{ type: "object", properties: { action: { const: "click" } }, required: ["action"] },
			],
		};
		const tool: AgentTool = {
			name: "union-required-intent",
			label: "Union required intent",
			description: "Union tool requiring intent in one branch",
			parameters,
			execute: async (_toolCallId, params) => {
				executed.push(params as Record<string, unknown>);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		expect(normalizeTools([tool], true)?.[0]?.parameters).toEqual(parameters);

		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tc-union-required-intent",
							name: "union-required-intent",
							arguments: { action: "screenshot", intent: "capture the chart" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter, intentTracing: true };
		for await (const _event of agentLoop([createUserMessage("go")], context, config, undefined, mock.stream)) {
			// drain
		}
		expect(executed).toEqual([{ action: "screenshot", intent: "capture the chart" }]);
	});

	it("uses the shared PI_NO_INTENT predicate for schema injection and dispatch extraction", async () => {
		const previousNoIntent = Bun.env.PI_NO_INTENT;
		try {
			for (const value of ["1", "true", "yes", "on"]) {
				delete Bun.env.PI_NO_INTENT;
				const parameters = {
					type: "object",
					properties: { value: { type: "string" } },
					additionalProperties: true,
				};
				const tool: AgentTool = {
					name: "echo",
					label: "Echo",
					description: "Echo a value",
					parameters,
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				};
				const enabled = normalizeTools([tool], true)?.[0]?.parameters as {
					properties?: Record<string, unknown>;
				};
				expect(enabled.properties?.[INTENT_FIELD]).toBeDefined();

				Bun.env.PI_NO_INTENT = value;
				const disabled = normalizeTools([tool], true)?.[0]?.parameters as {
					properties?: Record<string, unknown>;
				};
				expect(disabled.properties?.[INTENT_FIELD], value).toBeUndefined();

				const intents: Array<string | undefined> = [];
				const mock = createMockModel({
					responses: [
						{
							content: [
								{
									type: "toolCall",
									id: "tc-no-intent",
									name: "echo",
									arguments: { value: "x", intent: "Stray narration" },
								},
							],
						},
						{ content: ["done"] },
					],
				});
				const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
				const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter, intentTracing: true };
				for await (const event of agentLoop([createUserMessage("go")], context, config, undefined, mock.stream)) {
					if (event.type === "tool_execution_start") intents.push(event.intent);
				}
				expect(intents, value).toEqual([undefined]);
			}
		} finally {
			if (previousNoIntent === undefined) delete Bun.env.PI_NO_INTENT;
			else Bun.env.PI_NO_INTENT = previousNoIntent;
		}
	});

	it("suppresses intent schema injection for DeepSeek models", async () => {
		const tool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo a value",
			parameters: { type: "object", properties: { value: { type: "string" } } },
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		const mock = createMockModel({
			provider: "deepseek",
			id: "deepseek-v4.1-flash",
			responses: [{ content: ["ok"] }],
		});
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter, intentTracing: true };
		for await (const _event of agentLoop([createUserMessage("go")], context, config, undefined, mock.stream)) {
			// drain
		}
		const parameters = mock.calls[0]?.context.tools?.[0]?.parameters as {
			properties?: Record<string, unknown>;
		};
		expect(parameters?.properties).toEqual({ value: { type: "string" } });
		expect(parameters?.properties?.[INTENT_FIELD]).toBeUndefined();
	});

	it("runs shared tools in parallel and emits completion-ordered results", async () => {
		const toolSchema = z.object({ value: z.string() });
		const startTimes: Record<string, number> = {};
		const finishTimes: Record<string, number> = {};
		const { promise: slowContinue, resolve: slowResolve } = Promise.withResolvers<void>();
		const { promise: slowStarted, resolve: slowStartedResolve } = Promise.withResolvers<void>();
		const { promise: fastFinished, resolve: fastFinishedResolve } = Promise.withResolvers<void>();

		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				if (params.value === "slow") {
					startTimes.slow = Bun.nanoseconds();
					slowStartedResolve();
					await slowContinue;
					finishTimes.slow = Bun.nanoseconds();
				} else {
					await slowStarted;
					startTimes.fast = Bun.nanoseconds();
					finishTimes.fast = Bun.nanoseconds();
					fastFinishedResolve();
				}
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "slow" } },
						{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "fast" } },
					],
				},
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("start")], context, config, undefined, mock.stream);
		const streamTask = (async () => {
			for await (const event of stream) {
				events.push(event);
			}
		})();

		await fastFinished;
		slowResolve();
		await streamTask;

		expect(startTimes.fast).toBeDefined();
		expect(startTimes.slow).toBeDefined();
		expect(finishTimes.fast).toBeDefined();
		expect(finishTimes.slow).toBeDefined();
		expect(startTimes.fast).toBeLessThan(finishTimes.slow);
		expect(finishTimes.fast).toBeLessThan(finishTimes.slow);

		const toolResultStarts = events.filter(
			(e): e is Extract<AgentEvent, { type: "message_start" }> =>
				e.type === "message_start" && e.message.role === "toolResult",
		);
		expect(toolResultStarts).toHaveLength(2);
		expect((toolResultStarts[0].message as ToolResultMessage).toolCallId).toBe("tool-2");
		expect((toolResultStarts[1].message as ToolResultMessage).toolCallId).toBe("tool-1");

		const turnEndEvent = events.find((e): e is Extract<AgentEvent, { type: "turn_end" }> => e.type === "turn_end");
		expect(turnEndEvent).toBeDefined();
		if (!turnEndEvent) return;
		expect(turnEndEvent.toolResults.map(result => result.toolCallId)).toEqual(["tool-2", "tool-1"]);
	});

	it("emits an explicit warning toolResult when assistant aborts after issuing tool calls", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};

		const abortController = new AbortController();
		const mock = createMockModel();
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		// Custom stream: emit a partial start with a tool call, abort, then push done.
		// The mock provider doesn't model "abort between start and done"; do it inline.
		const streamFn = () => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const partial = createAssistantMessage(
					[{ type: "toolCall", id: "tool-1", name: "yield", arguments: { data: { ok: true } } }],
					"toolUse",
				);
				stream.push({ type: "start", partial });
				setTimeout(() => {
					abortController.abort();
					stream.push({ type: "done", reason: "toolUse", message: partial });
				}, 0);
			});
			return stream;
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("start")], context, config, abortController.signal, streamFn);
		for await (const event of stream) {
			events.push(event);
		}

		const toolResultEvent = events.find(
			(e): e is Extract<AgentEvent, { type: "message_end" }> =>
				e.type === "message_end" && e.message.role === "toolResult",
		);
		expect(toolResultEvent).toBeDefined();
		if (toolResultEvent?.message.role !== "toolResult") return;
		expect(toolResultEvent.message.isError).toBe(true);
		expect(toolResultEvent.message.toolCallId).toBe("tool-1");
		expect(toolResultEvent.message.content[0]?.type).toBe("text");
		if (toolResultEvent.message.content[0]?.type === "text") {
			const text = toolResultEvent.message.content[0].text;
			expect(text).toContain("Tool execution was aborted");
			expect(text).not.toContain("Tool execution was aborted.:");
		}
	});
	it("does not wait forever for a non-cooperative tool after abort", async () => {
		const toolSchema = z.object({ value: z.string() });
		const abortController = new AbortController();
		let toolStarted = false;
		const tool: AgentTool<typeof toolSchema, Record<string, never>> = {
			name: "hang",
			label: "Hang",
			description: "Never settles",
			parameters: toolSchema,
			async execute() {
				toolStarted = true;
				abortController.abort();
				return new Promise(() => {});
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "hang", arguments: { value: "x" } }] },
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };
		const stream = agentLoop([createUserMessage("start")], context, config, abortController.signal, mock.stream);

		const completion = (async () => {
			for await (const _event of stream) {
				// drain
			}
			return stream.result();
		})();
		const messages = await Promise.race([
			completion,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("agent loop hung")), 1000)),
		]);

		expect(toolStarted).toBe(true);
		const toolResult = messages.find(message => message.role === "toolResult");
		expect(toolResult?.isError).toBe(true);
		if (toolResult?.role === "toolResult") {
			expect(toolResult.content).toEqual([{ type: "text", text: "Tool execution was aborted." }]);
		}
	});

	it("reports cancellation when abort interrupts a pending tool", async () => {
		for (const concurrency of ["shared", "exclusive"] as const) {
			for (const pauseOnAbort of [false, true]) {
				const abortController = new AbortController();
				const toolEntered = Promise.withResolvers<void>();
				const releaseTool = Promise.withResolvers<void>();
				const toolFinished = Promise.withResolvers<void>();
				let toolCompleted = false;
				const toolSchema = z.object({ value: z.string() });
				const tool: AgentTool<typeof toolSchema, { value: string }> = {
					name: "wait",
					label: "Wait",
					description: "Waits for the test to release it",
					parameters: toolSchema,
					concurrency,
					async execute(_toolCallId, params) {
						toolEntered.resolve();
						try {
							await releaseTool.promise;
							toolCompleted = true;
							return { content: [{ type: "text", text: params.value }], details: { value: params.value } };
						} finally {
							toolFinished.resolve();
						}
					},
				};
				const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
				const mock = createMockModel({
					responses: [
						{ content: [{ type: "toolCall", id: "tool-1", name: "wait", arguments: { value: "done" } }] },
						{ content: ["must not run after cancellation"] },
					],
				});
				let modelCalls = 0;
				const events: AgentEvent[] = [];
				const stream = agentLoop(
					[createUserMessage("wait")],
					context,
					{
						model: mock,
						convertToLlm: identityConverter,
						shouldPause: () => pauseOnAbort,
					},
					abortController.signal,
					(model, streamContext, options) => {
						modelCalls++;
						return mock.stream(model, streamContext, options);
					},
				);
				const completion = (async () => {
					for await (const event of stream) events.push(event);
					return stream.result();
				})();

				try {
					await toolEntered.promise;
					abortController.abort();
					await completion;

					const agentEnds = events.filter(
						(event): event is Extract<AgentEvent, { type: "agent_end" }> => event.type === "agent_end",
					);
					expect(toolCompleted, `${concurrency}, pause=${pauseOnAbort}`).toBe(false);
					expect(agentEnds, `${concurrency}, pause=${pauseOnAbort}`).toHaveLength(1);
					expect(agentEnds[0]?.stopReason, `${concurrency}, pause=${pauseOnAbort}`).toBe("cancelled");
					expect(modelCalls, `${concurrency}, pause=${pauseOnAbort}`).toBe(1);
				} finally {
					releaseTool.resolve();
					await toolFinished.promise;
				}

				await Bun.sleep(0);
				expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
				expect(modelCalls).toBe(1);
			}
		}
	});

	it("cancels accepted output when a synthetic recovery is still pending", async () => {
		const abortController = new AbortController();
		const recoveryMessage = { ...createUserMessage("required recovery"), synthetic: true };
		const mock = createMockModel({ responses: [{ content: ["blocked"] }] });
		const events: AgentEvent[] = [];
		let recoveryPolls = 0;
		let modelCalls = 0;
		const stream = agentLoop(
			[createUserMessage("start")],
			{ systemPrompt: [""], messages: [], tools: [] },
			{
				model: mock,
				convertToLlm: identityConverter,
				getSyntheticRecoveryMessage: async () => {
					recoveryPolls++;
					return recoveryMessage;
				},
			},
			abortController.signal,
			(model, context, options) => {
				modelCalls++;
				return mock.stream(model, context, options);
			},
		);
		const completion = (async () => {
			for await (const event of stream) {
				events.push(event);
				if (event.type === "message_end" && event.message.role === "assistant") abortController.abort();
			}
			return stream.result();
		})();
		await completion;

		const agentEnds = events.filter(
			(event): event is Extract<AgentEvent, { type: "agent_end" }> => event.type === "agent_end",
		);
		expect(recoveryPolls).toBe(1);
		expect(modelCalls).toBe(1);
		expect(agentEnds).toHaveLength(1);
		expect(agentEnds[0]?.stopReason).toBe("cancelled");
	});

	it("commits a follow-up dequeued before cancellation instead of losing it", async () => {
		const abortController = new AbortController();
		const followUpConsumptionStarted = Promise.withResolvers<void>();
		const releaseFollowUpConsumption = Promise.withResolvers<void>();
		const followUp = createUserMessage("queued follow-up");
		let followUpDequeued = false;
		let modelCalls = 0;
		const events: AgentEvent[] = [];
		const mock = createMockModel({
			responses: [{ content: ["initial answer"] }, { content: ["must not answer after cancellation"] }],
		});
		const stream = agentLoop(
			[createUserMessage("start")],
			{ systemPrompt: [""], messages: [], tools: [] },
			{
				model: mock,
				convertToLlm: identityConverter,
				getFollowUpMessages: async () => {
					if (followUpDequeued) return [];
					followUpDequeued = true;
					followUpConsumptionStarted.resolve();
					await releaseFollowUpConsumption.promise;
					return [followUp];
				},
			},
			abortController.signal,
			(model, context, options) => {
				modelCalls++;
				return mock.stream(model, context, options);
			},
		);
		const completion = (async () => {
			for await (const event of stream) events.push(event);
			return stream.result();
		})();

		try {
			await followUpConsumptionStarted.promise;
			abortController.abort();
			releaseFollowUpConsumption.resolve();
			const messages = await completion;

			expect(messages.some(message => message.role === "user" && message.content === "queued follow-up")).toBe(true);
			const agentEnds = events.filter(
				(event): event is Extract<AgentEvent, { type: "agent_end" }> => event.type === "agent_end",
			);
			expect(agentEnds).toHaveLength(1);
			expect(agentEnds[0]?.stopReason).toBe("cancelled");
			expect(modelCalls).toBe(1);
		} finally {
			releaseFollowUpConsumption.resolve();
		}
	});

	it("should skip remaining tool calls when steering is queued", async () => {
		const toolSchema = z.object({ value: z.string() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			concurrency: "exclusive",
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `ok:${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const queuedUserMessage = createUserMessage("interrupt");
		let queuedDelivered = false;

		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "first" } },
						{ type: "toolCall", id: "tool-2", name: "echo", arguments: { value: "second" } },
					],
				},
				{ content: ["done"] },
			],
		});

		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			toolInterruptPolicy: "abort_tools",
			getSteeringMessages: async () => {
				// Return steering message after tool execution has started
				if (executed.length >= 1 && !queuedDelivered) {
					queuedDelivered = true;
					return [queuedUserMessage];
				}
				return [];
			},
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("start")], context, config, undefined, mock.stream);
		for await (const event of stream) {
			events.push(event);
		}

		// Only the first tool should execute; the second is skipped after steering is queued.
		expect(executed).toEqual(["first"]);

		const toolEnds = events.filter(
			(e): e is Extract<AgentEvent, { type: "tool_execution_end" }> => e.type === "tool_execution_end",
		);
		expect(toolEnds.length).toBe(2);
		expect(toolEnds[0].isError).toBe(false);
		expect(toolEnds[1].isError).toBe(true);
		if (toolEnds[1].result.content[0]?.type === "text") {
			expect(toolEnds[1].result.content[0].text).toContain("Skipped due to queued user message");
		}

		// Queued message should appear in events after the tool results and before the next model call.
		const eventSequence = events.flatMap(event => {
			if (event.type !== "message_start") return [];
			if (event.message.role === "toolResult") return [`tool:${event.message.toolCallId}`];
			if (event.message.role === "user" && typeof event.message.content === "string") {
				return [event.message.content];
			}
			return [];
		});
		expect(eventSequence).toContain("interrupt");
		expect(eventSequence.indexOf("tool:tool-1")).toBeLessThan(eventSequence.indexOf("interrupt"));
		expect(eventSequence.indexOf("tool:tool-2")).toBeLessThan(eventSequence.indexOf("interrupt"));

		// Interrupt message should be in context when second LLM call is made
		const sawInterruptInContext = mock.calls[1]?.context.messages.some(
			m => m.role === "user" && typeof m.content === "string" && m.content === "interrupt",
		);
		expect(sawInterruptInContext).toBe(true);
	});
});

it("refreshes tools and system prompt between same-turn model calls", async () => {
	const toolSchema = z.object({ value: z.string() });
	let activeSystemPrompt = "prompt-one";
	let activeTools: Array<AgentTool<typeof toolSchema, { value: string }>> = [];
	const betaTool: AgentTool<typeof toolSchema, { value: string }> = {
		name: "beta",
		label: "Beta",
		description: "Beta tool",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			return {
				content: [{ type: "text", text: `beta:${params.value}` }],
				details: { value: params.value },
			};
		},
	};
	const alphaTool: AgentTool<typeof toolSchema, { value: string }> = {
		name: "alpha",
		label: "Alpha",
		description: "Alpha tool",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			activeSystemPrompt = "prompt-two";
			activeTools = [alphaTool, betaTool];
			return {
				content: [{ type: "text", text: `alpha:${params.value}` }],
				details: { value: params.value },
			};
		},
	};
	activeTools = [alphaTool];

	const context: AgentContext = {
		systemPrompt: [activeSystemPrompt],
		messages: [],
		tools: activeTools,
	};
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "tool-1", name: "alpha", arguments: { value: "hello" } }] },
			{ content: ["done"] },
		],
	});
	const config: AgentLoopConfig = {
		model: mock,
		convertToLlm: identityConverter,
		syncContextBeforeModelCall: async currentContext => {
			currentContext.systemPrompt = [activeSystemPrompt];
			currentContext.tools = activeTools;
		},
	};

	const stream = agentLoop([createUserMessage("refresh tools")], context, config, undefined, mock.stream);
	for await (const _ of stream) {
		// drain
	}

	expect(mock.calls).toHaveLength(2);
	expect(mock.calls[0]?.context.systemPrompt).toEqual(["prompt-one"]);
	expect(mock.calls[0]?.context.tools?.map(tool => tool.name)).toEqual(["alpha"]);
	expect(mock.calls[1]?.context.systemPrompt).toEqual(["prompt-two"]);
	expect(mock.calls[1]?.context.tools?.map(tool => tool.name)).toEqual(["alpha", "beta"]);
});

describe("agentLoopContinue with AgentMessage", () => {
	it("should throw when context has no messages", () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};

		const mock = createMockModel();
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		expect(() => agentLoopContinue(context, config)).toThrow("Cannot continue: no messages in context");
	});

	it("should continue from existing context without emitting user message events", async () => {
		const userMessage = createUserMessage("Hello");

		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [userMessage],
			tools: [],
		};

		const mock = createMockModel({ responses: [{ content: ["Response"] }] });
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		const events: AgentEvent[] = [];
		const stream = agentLoopContinue(context, config, undefined, mock.stream);

		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();

		// Should only return the new assistant message (not the existing user message)
		expect(messages.length).toBe(1);
		expect(messages[0].role).toBe("assistant");

		// Should NOT have user message events (that's the key difference from agentLoop)
		const messageEndEvents = events.filter(e => e.type === "message_end");
		expect(messageEndEvents.length).toBe(1);
		const firstEnd = messageEndEvents[0];
		if (firstEnd?.type !== "message_end") throw new Error("Expected message_end");
		expect(firstEnd.message.role).toBe("assistant");
	});

	it("should allow custom message types as last message (caller responsibility)", async () => {
		// Custom message that will be converted to user message by convertToLlm
		interface HookMessage {
			role: "hookMessage";
			text: string;
			timestamp: number;
		}

		const hookMessage: HookMessage = {
			role: "hookMessage",
			text: "Hook content",
			timestamp: Date.now(),
		};

		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [hookMessage as unknown as AgentMessage],
			tools: [],
		};

		const mock = createMockModel({ responses: [{ content: ["Response to hook"] }] });
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: messages => {
				// Convert hookMessage to user message
				return messages
					.map(m => {
						const candidate = m as unknown as Partial<HookMessage>;
						if (candidate.role === "hookMessage") {
							return {
								role: "user" as const,
								content: candidate.text ?? "",
								timestamp: candidate.timestamp ?? Date.now(),
							};
						}
						return m;
					})
					.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
			},
		};

		// Should not throw - the hookMessage will be converted to user message
		const stream = agentLoopContinue(context, config, undefined, mock.stream);

		const events: AgentEvent[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();
		expect(messages.length).toBe(1);
		expect(messages[0].role).toBe("assistant");
	});

	it("blocks tool execution when beforeToolCall returns block", async () => {
		const toolSchema = z.object({ value: z.string() });
		const executed: string[] = [];
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			beforeToolCall: async () => ({ block: true, reason: "policy: blocked" }),
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, mock.stream);
		for await (const event of stream) {
			events.push(event);
		}

		expect(executed).toEqual([]);
		const toolEnd = events.find(e => e.type === "tool_execution_end");
		expect(toolEnd).toBeDefined();
		if (toolEnd?.type === "tool_execution_end") {
			expect(toolEnd.isError).toBe(true);
			expect(JSON.stringify(toolEnd.result)).toContain("policy: blocked");
		}
	});

	it("passes beforeToolCall args mutations into tool.execute without revalidation", async () => {
		const toolSchema = z.object({ value: z.string() });
		const executed: Array<string | number> = [];
		const tool: AgentTool<typeof toolSchema, { value: string | number }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				executed.push(params.value as string | number);
				return {
					content: [{ type: "text", text: `echoed: ${String(params.value)}` }],
					details: { value: params.value as string | number },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			beforeToolCall: async ({ args }) => {
				(args as { value: string | number }).value = 123;
				return undefined;
			},
		};

		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}

		expect(executed).toEqual([123]);
	});

	it("afterToolCall overrides content and isError on the emitted tool result", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `original: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const seen: Array<{ args: unknown; isError: boolean }> = [];
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			afterToolCall: async ({ args, isError }) => {
				seen.push({ args, isError });
				return {
					content: [{ type: "text", text: "rewritten" }],
					isError: true,
				};
			},
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("echo something")], context, config, undefined, mock.stream);
		for await (const event of stream) {
			events.push(event);
		}

		expect(seen).toEqual([{ args: { value: "hello" }, isError: false }]);

		const toolEnd = events.find(e => e.type === "tool_execution_end");
		expect(toolEnd).toBeDefined();
		if (toolEnd?.type === "tool_execution_end") {
			expect(toolEnd.isError).toBe(true);
			expect(toolEnd.result.content).toEqual([{ type: "text", text: "rewritten" }]);
			// details preserved when override omits the field
			expect(toolEnd.result.details).toEqual({ value: "hello" });
		}

		const toolResultMessage = events
			.filter(e => e.type === "message_start")
			.map(e => (e.type === "message_start" ? e.message : undefined))
			.find((m): m is AgentMessage => m !== undefined && m.role === "toolResult");
		expect(toolResultMessage).toBeDefined();
		if (toolResultMessage && toolResultMessage.role === "toolResult") {
			expect(toolResultMessage.isError).toBe(true);
			expect(toolResultMessage.content).toEqual([{ type: "text", text: "rewritten" }]);
		}
	});

	it("surfaces afterToolCall errors as a tool error result", async () => {
		const toolSchema = z.object({ value: z.string() });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				return {
					content: [{ type: "text", text: `ok: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};

		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };

		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tool-1", name: "echo", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			afterToolCall: async () => {
				throw new Error("hook exploded");
			},
		};

		const events: AgentEvent[] = [];
		const stream = agentLoop([createUserMessage("echo")], context, config, undefined, mock.stream);
		for await (const event of stream) {
			events.push(event);
		}

		const toolEnd = events.find(e => e.type === "tool_execution_end");
		expect(toolEnd).toBeDefined();
		if (toolEnd?.type === "tool_execution_end") {
			expect(toolEnd.isError).toBe(true);
			expect(JSON.stringify(toolEnd.result)).toContain("hook exploded");
		}
	});
	it("runs onBeforeYield before polling follow-up messages", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};
		const queuedFollowUps: AgentMessage[] = [];
		let hookCalls = 0;
		const mock = createMockModel({
			responses: [{ content: ["first"] }, { content: ["second"] }],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			onBeforeYield: () => {
				hookCalls++;
				if (hookCalls === 1) {
					queuedFollowUps.push(createUserMessage("follow-up"));
				}
			},
			getFollowUpMessages: async () => queuedFollowUps.splice(0),
		};

		const stream = agentLoop([createUserMessage("initial")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}

		const messages = await stream.result();
		expect(hookCalls).toBe(2);
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(messages[2]).toMatchObject({ role: "user", content: "follow-up" });
	});
});

describe("agentLoop - step boundary messages", () => {
	const echoTool: AgentTool<z.ZodObject<{ value: z.ZodString }>, { value: string }> = {
		name: "echo",
		label: "Echo",
		description: "Echo tool",
		parameters: z.object({ value: z.string() }),
		async execute(_toolCallId, params) {
			return { content: [{ type: "text", text: `ok: ${params.value}` }], details: { value: params.value } };
		},
	};
	const toolTurn = (id: string) => ({
		content: [{ type: "toolCall" as const, id, name: "echo", arguments: { value: id } }],
	});

	it("adds boundary messages before the next model call without an extra iteration after the final answer", async () => {
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [echoTool] };
		const mock = createMockModel({ responses: [toolTurn("t1"), toolTurn("t2"), { content: ["done"] }] });
		let polls = 0;
		let beforeYieldCalls = 0;
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			getStepBoundaryMessages: () => {
				polls += 1;
				return polls === 1 ? [createUserMessage("background result")] : [];
			},
			onBeforeYield: () => {
				beforeYieldCalls += 1;
			},
			getFollowUpMessages: async () => [],
		};

		const stream = agentLoop([createUserMessage("go")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}
		const messages = await stream.result();

		// Polled once per completed tool step, never after the final answer.
		expect(polls).toBe(2);
		expect(beforeYieldCalls).toBe(1);
		expect(mock.calls).toHaveLength(3);
		expect(messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(messages[3]).toMatchObject({ role: "user", content: "background result" });
		expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("background result");
	});

	it("is not polled when the turn answers without tools", async () => {
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [echoTool] };
		const mock = createMockModel({ responses: [{ content: ["done"] }] });
		let polls = 0;
		const stream = agentLoop(
			[createUserMessage("go")],
			context,
			{
				model: mock,
				convertToLlm: identityConverter,
				getStepBoundaryMessages: () => {
					polls += 1;
					return [createUserMessage("background result")];
				},
			},
			undefined,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}
		expect(polls).toBe(0);
		expect(mock.calls).toHaveLength(1);
	});

	it("is not polled past a pause checkpoint", async () => {
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [echoTool] };
		const mock = createMockModel({ responses: [toolTurn("t1"), { content: ["done"] }] });
		let polls = 0;
		const events: AgentEvent[] = [];
		const stream = agentLoop(
			[createUserMessage("go")],
			context,
			{
				model: mock,
				convertToLlm: identityConverter,
				shouldPause: () => true,
				getStepBoundaryMessages: () => {
					polls += 1;
					return [createUserMessage("background result")];
				},
			},
			undefined,
			mock.stream,
		);
		for await (const event of stream) events.push(event);
		expect(polls).toBe(0);
		expect(mock.calls).toHaveLength(1);
		expect(events.find(event => event.type === "agent_end")).toMatchObject({ stopReason: "paused" });
	});

	it("is not polled when the run is aborted during a tool step", async () => {
		const controller = new AbortController();
		const abortingTool: AgentTool = {
			...echoTool,
			async execute() {
				controller.abort();
				return { content: [{ type: "text", text: "aborted" }] };
			},
		} as AgentTool;
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [abortingTool] };
		const mock = createMockModel({ responses: [toolTurn("t1"), { content: ["done"] }] });
		let polls = 0;
		const stream = agentLoop(
			[createUserMessage("go")],
			context,
			{
				model: mock,
				convertToLlm: identityConverter,
				getStepBoundaryMessages: () => {
					polls += 1;
					return [createUserMessage("background result")];
				},
			},
			controller.signal,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}
		expect(polls).toBe(0);
		expect(mock.calls).toHaveLength(1);
	});
});

describe("agentLoop - empty response overflow detection", () => {
	it("promotes a zero-token empty stop to a typed provider error", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};
		const mock = createMockModel({
			responses: [
				{
					content: [],
					stopReason: "stop",
					usage: { input: 0, output: 0 },
					transportFailure: { kind: "transport", providerCode: "empty_response" },
				},
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };
		const events: AgentEvent[] = [];

		const stream = agentLoop([createUserMessage("Hello")], context, config, undefined, mock.stream);
		for await (const event of stream) {
			events.push(event);
		}

		const messages = await stream.result();
		const assistantMessage = messages.find(m => m.role === "assistant") as AssistantMessage | undefined;
		expect(assistantMessage).toMatchObject({
			stopReason: "error",
			errorMessage: "Provider returned an empty response with zero token usage",
			transportFailure: { kind: "transport", providerCode: "empty_response" },
		});
		const messageEnd = events.find(
			(event): event is Extract<AgentEvent, { type: "message_end" }> =>
				event.type === "message_end" && event.message.role === "assistant",
		);
		expect(messageEnd?.message).toMatchObject({
			stopReason: "error",
			errorMessage: "Provider returned an empty response with zero token usage",
		});
	});

	it("promotes an untyped zero-token empty stop so idle runs cannot look successful", async () => {
		const context: AgentContext = { systemPrompt: ["You are helpful."], messages: [], tools: [] };
		const mock = createMockModel({
			responses: [{ content: [], stopReason: "stop", usage: { input: 0, output: 0 } }],
		});
		const stream = agentLoop(
			[createUserMessage("Make a change")],
			context,
			{
				model: mock,
				convertToLlm: identityConverter,
			},
			undefined,
			mock.stream,
		);
		for await (const _ of stream) {
			// drain
		}

		const messages = await stream.result();
		const assistantMessage = messages.find(m => m.role === "assistant") as AssistantMessage | undefined;
		expect(assistantMessage).toMatchObject({
			stopReason: "error",
			errorMessage: "Provider returned an empty response with zero token usage",
			errorKind: "local_empty_response",
		});
	});

	it("promotes an empty stop when the provider tears down after its start event", async () => {
		const context: AgentContext = { systemPrompt: ["You are helpful."], messages: [], tools: [] };
		const mock = createMockModel({
			responses: [{ content: [], stopReason: "stop", usage: { input: 0, output: 0 } }],
		});
		const streamFn = (model: Model, _context: Context, _options?: unknown): AssistantMessageEventStream => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const partial: AssistantMessage = {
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
					stopReason: "stop",
					timestamp: Date.now(),
				};
				stream.push({
					type: "start",
					partial,
				});
				stream.end(partial);
			});
			return stream;
		};
		const stream = agentLoop(
			[createUserMessage("Make a change")],
			context,
			{ model: mock, convertToLlm: identityConverter },
			undefined,
			streamFn,
		);
		for await (const _ of stream) {
			// drain
		}

		const messages = await stream.result();
		const assistantMessage = messages.find(m => m.role === "assistant") as AssistantMessage | undefined;
		expect(assistantMessage).toMatchObject({
			stopReason: "error",
			errorMessage: "Provider returned an empty response with zero token usage",
			errorKind: "local_empty_response",
		});
	});

	it("does not promote a zero-token stop that contains a content block", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};
		const mock = createMockModel({
			responses: [{ content: [""], stopReason: "stop", usage: { input: 0, output: 0 } }],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		const stream = agentLoop([createUserMessage("Hello")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}

		const messages = await stream.result();
		const assistantMessage = messages.find(m => m.role === "assistant") as AssistantMessage | undefined;
		expect(assistantMessage?.stopReason).toBe("stop");
	});
	it("promotes empty stop response with low usage to error stopReason", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};

		// Simulate a proxy (e.g. LiteLLM) returning an empty "successful" response
		// with fabricated near-zero usage when the upstream model context window
		// is exceeded.
		const mock = createMockModel({
			responses: [
				{
					content: [],
					stopReason: "stop",
					usage: { input: 1, output: 1 },
				},
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		const stream = agentLoop([createUserMessage("Hello")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}

		const messages = await stream.result();
		const assistantMessage = messages.find(m => m.role === "assistant") as AssistantMessage | undefined;
		expect(assistantMessage).toBeDefined();
		expect(assistantMessage!.stopReason).toBe("error");
		expect(assistantMessage!.errorMessage).toContain("empty response");
	});

	it("does not promote empty stop response with realistic usage to error", async () => {
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [],
			tools: [],
		};

		// An empty response with realistic usage should NOT be treated as overflow.
		// (Some models legitimately return empty content with real token counts.)
		const mock = createMockModel({
			responses: [
				{
					content: [],
					stopReason: "stop",
					usage: { input: 5000, output: 100 },
				},
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };

		const stream = agentLoop([createUserMessage("Hello")], context, config, undefined, mock.stream);
		for await (const _ of stream) {
			// drain
		}

		const messages = await stream.result();
		const assistantMessage = messages.find(m => m.role === "assistant") as AssistantMessage | undefined;
		expect(assistantMessage).toBeDefined();
		expect(assistantMessage!.stopReason).toBe("stop");
	});
});
