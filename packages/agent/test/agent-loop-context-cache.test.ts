import { describe, expect, it } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import { agentLoopContinue, TOOL_IMAGE_UNTRUSTED_NOTICE } from "@gajae-code/agent-core/agent-loop";
import { AppendOnlyContextManager } from "@gajae-code/agent-core/append-only-context";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool, StreamFn } from "@gajae-code/agent-core/types";
import type { Context, Message } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { createAssistantMessage, createUserMessage } from "./helpers";

function makeContext(messages: AgentMessage[] = [createUserMessage("first")]): AgentContext {
	return { systemPrompt: ["You are helpful."], messages, tools: [] };
}

function makeTool(name: string, description = name): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	} as AgentTool;
}

function createCapturingStream(captured: Context[]): StreamFn {
	return (_model, context) => {
		captured.push(context);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			const message = createAssistantMessage([{ type: "text", text: "ok" }]);
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
		});
		return stream;
	};
}

async function runOnce(context: AgentContext, config: AgentLoopConfig, captured: Context[]): Promise<void> {
	const stream = agentLoopContinue(context, config, undefined, createCapturingStream(captured));
	for await (const _event of stream) {
		// drain
	}
	await stream.result();
	if (context.messages[context.messages.length - 1]?.role === "assistant") {
		context.messages.pop();
	}
}

function makeCacheProbe(input: Message) {
	const context = makeContext([input]);
	const captured: Context[] = [];
	let conversions = 0;
	const config: AgentLoopConfig = {
		model: createMockModel(),
		convertToLlm: () => {
			conversions++;
			// Snapshot nested blocks so later mutations cannot hide stale cache hits.
			return [structuredClone(input)];
		},
	};
	return async (expectedConversions: number) => {
		await runOnce(context, config, captured);
		expect(conversions).toBe(expectedConversions);
		expect(captured.at(-1)?.messages).toEqual([input]);
	};
}

describe("agent loop converted context cache", () => {
	it("reflects nested tool result edits and normalizes images across turns with Agent's default converter", async () => {
		const mock = createMockModel({ responses: [{ content: ["ok"] }, { content: ["done"] }] });
		const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
		const result = {
			role: "toolResult" as const,
			toolCallId: "call-1",
			toolName: "read",
			content: [{ type: "text" as const, text: "before" }, image],
			isError: false,
			timestamp: 1,
		};
		const call = createAssistantMessage([{ type: "toolCall", id: "call-1", name: "read", arguments: {} }], "toolUse");
		const agent = new Agent({
			initialState: { model: mock, messages: [createUserMessage("read"), call, result] },
			streamFn: mock.stream,
		});
		const notice = { type: "text" as const, text: TOOL_IMAGE_UNTRUSTED_NOTICE };

		await agent.continue();
		expect(mock.calls[0].context.messages[2].content).toEqual([notice, { type: "text", text: "before" }, image]);

		// Replace the block in place: a cached normalized array would still hold the old block.
		result.content[0] = { type: "text", text: "after" };
		await agent.prompt("check again");
		expect(mock.calls).toHaveLength(2);
		expect(mock.calls[1].context.messages[2].content).toEqual([notice, { type: "text", text: "after" }, image]);
		expect(result.content).toEqual([{ type: "text", text: "after" }, image]);
	});

	it("reuses a single user text block but distinguishes edits, plain text and added properties", async () => {
		const block = { type: "text" as const, text: "start" };
		const input = createUserMessage(block.text);
		input.content = [block];
		const check = makeCacheProbe(input);

		await check(1);
		await check(1);
		block.text = "updated";
		await check(2);
		input.timestamp++;
		await check(3);
		input.content = block.text;
		await check(4);
		input.content = [block];
		await check(5);
		Object.assign(block, { extra: true });
		await check(6);
		input.content = [{ type: "text", text: block.text }];
		await check(7);
		Object.assign(input, { extra: true });
		await check(8);
	});

	it("reuses a single tool result text block until text or tool metadata changes", async () => {
		const block = { type: "text" as const, text: "start" };
		const input = {
			role: "toolResult" as const,
			toolCallId: "call-1",
			toolName: "read",
			content: [block],
			isError: false,
			timestamp: 1,
		};
		const check = makeCacheProbe(input);

		await check(1);
		await check(1);
		block.text = "updated";
		await check(2);
		input.toolCallId = "call-2";
		await check(3);
		input.toolName = "search";
		await check(4);
		input.isError = true;
		await check(5);
		input.timestamp++;
		await check(6);
		Object.assign(input, { details: { count: 1 } });
		await check(7);
	});

	it("invalidates mutable plain text keys on timestamp, content and metadata changes", async () => {
		const input = { role: "user" as const, content: "start", timestamp: 1 };
		const context = makeContext([input]);
		const captured: Context[] = [];
		let conversions = 0;
		const config: AgentLoopConfig = {
			model: createMockModel(),
			convertToLlm: () => {
				conversions++;
				return [{ ...input }];
			},
		};
		await runOnce(context, config, captured);
		await runOnce(context, config, captured);
		expect(conversions).toBe(1);
		input.timestamp++;
		await runOnce(context, config, captured);
		input.content = "updated";
		await runOnce(context, config, captured);
		Object.assign(input, { extra: true });
		await runOnce(context, config, captured);
		expect(conversions).toBe(4);
		expect(captured[4]?.messages[0]).toMatchObject({ content: "updated", timestamp: 2, extra: true });
	});

	it("distinguishes lone surrogate replacements in user and tool-result cache digests", async () => {
		const variants = ["\ud800", "\ud801", "\ufffd"];
		const user = { role: "user" as const, content: variants[0]!, timestamp: 1 };
		const checkUser = makeCacheProbe(user);
		await checkUser(1);
		for (let index = 1; index < variants.length; index++) {
			user.content = variants[index]!;
			await checkUser(index + 1);
		}

		const textBlock = { type: "text" as const, text: variants[0]! };
		const result = {
			role: "toolResult" as const,
			toolCallId: "call-1",
			toolName: "read",
			content: [textBlock],
			isError: false,
			timestamp: 1,
		};
		const checkToolResult = makeCacheProbe(result);
		await checkToolResult(1);
		for (let index = 1; index < variants.length; index++) {
			textBlock.text = variants[index]!;
			await checkToolResult(index + 1);
		}
	});

	it("reuses only a content-stable append-only converted prefix", async () => {
		const mock = createMockModel();
		const context = makeContext();
		const captured: Context[] = [];
		const convertSizes: number[] = [];
		const config: AgentLoopConfig = {
			model: mock,
			appendOnlyContext: new AppendOnlyContextManager(),
			convertToLlm: messages => {
				convertSizes.push(messages.length);
				return messages.filter(
					(m): m is Message => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
				);
			},
		};

		await runOnce(context, config, captured);
		context.messages.push(createUserMessage("second"));
		await runOnce(context, config, captured);

		expect(convertSizes).toEqual([1, 1]);
		expect(captured[1]!.messages.map(message => message.content)).toEqual(["first", "second"]);
	});

	it("invalidates when an existing message is mutated in place", async () => {
		const mock = createMockModel();
		const first = createUserMessage("first");
		const context = makeContext([first]);
		const captured: Context[] = [];
		const convertSizes: number[] = [];
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: messages => {
				convertSizes.push(messages.length);
				return messages as Message[];
			},
		};

		await runOnce(context, config, captured);
		first.content = "first [SILENT_ABORT_MARKER]";
		await runOnce(context, config, captured);

		expect(convertSizes).toEqual([1, 1]);
		expect(captured[1]!.messages[0]!.content).toBe("first [SILENT_ABORT_MARKER]");
	});

	it("does not reuse a prefix after mutating an earlier message before append-only growth", async () => {
		const mock = createMockModel();
		const first = createUserMessage("first");
		const context = makeContext([first, createUserMessage("second")]);
		const captured: Context[] = [];
		const convertSizes: number[] = [];
		const config: AgentLoopConfig = {
			model: mock,
			appendOnlyContext: new AppendOnlyContextManager(),
			convertToLlm: messages => {
				convertSizes.push(messages.length);
				return messages as Message[];
			},
		};

		await runOnce(context, config, captured);
		first.content = "first [SILENT_ABORT_MARKER]";
		context.messages.push(createUserMessage("third"));
		await runOnce(context, config, captured);

		expect(convertSizes).toEqual([2, 3]);
		expect(captured[1]!.messages.map(message => message.content)).toEqual([
			"first [SILENT_ABORT_MARKER]",
			"second",
			"third",
		]);
	});

	it("invalidates when provider or model changes", async () => {
		const mock = createMockModel();
		const context = makeContext([createUserMessage("first"), createUserMessage("second")]);
		const captured: Context[] = [];
		const convertSizes: number[] = [];
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: messages => {
				convertSizes.push(messages.length);
				return messages as Message[];
			},
		};

		await runOnce(context, config, captured);
		config.model = {
			...mock,
			provider: "cerebras",
			id: `${mock.id}-other`,
			name: `${mock.name}-other`,
		};
		await runOnce(context, config, captured);

		expect(convertSizes).toEqual([2, 2]);
	});

	it("invalidates when the normalized tool set changes", async () => {
		const mock = createMockModel();
		const context = makeContext([createUserMessage("first"), createUserMessage("second")]);
		context.tools = [makeTool("read")];
		const captured: Context[] = [];
		const convertSizes: number[] = [];
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: messages => {
				convertSizes.push(messages.length);
				return messages as Message[];
			},
		};

		await runOnce(context, config, captured);
		context.tools = [makeTool("read"), makeTool("write")];
		await runOnce(context, config, captured);

		expect(convertSizes).toEqual([2, 2]);
		expect(captured[1]!.tools?.map(tool => tool.name)).toEqual(["read", "write"]);
	});

	it("invalidates when transformContext returns different content", async () => {
		const mock = createMockModel();
		const context = makeContext([createUserMessage("source")]);
		const captured: Context[] = [];
		const convertSizes: number[] = [];
		let transformedContent = "first transform";
		const config: AgentLoopConfig = {
			model: mock,
			transformContext: async () => [createUserMessage(transformedContent)],
			convertToLlm: messages => {
				convertSizes.push(messages.length);
				return messages as Message[];
			},
		};

		await runOnce(context, config, captured);
		transformedContent = "second transform";
		await runOnce(context, config, captured);

		expect(convertSizes).toEqual([1, 1]);
		expect(captured[1]!.messages[0]!.content).toBe("second transform");
	});

	it("append-only suffix conversion is equivalent to a full rebuild across tool-result boundaries", async () => {
		const mock = createMockModel();
		const toolCalls = {
			role: "assistant" as const,
			content: [
				{ type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "a.ts" } },
				{ type: "toolCall" as const, id: "call-2", name: "read", arguments: { path: "b.ts" } },
			],
			api: "mock",
			provider: "mock",
			model: "mock-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse" as const,
			timestamp: Date.now(),
		} as AgentMessage;
		const makeToolResult = (id: string, text: string): AgentMessage =>
			({
				role: "toolResult" as const,
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text" as const, text }],
				isError: false,
				timestamp: Date.now(),
			}) as AgentMessage;
		const resultOne = makeToolResult("call-1", "contents of a.ts");
		const resultTwo = makeToolResult("call-2", "contents of b.ts");

		// The assistant tool-call message and the first result land in the
		// cached prefix; the second result for the SAME assistant message
		// arrives as the appended suffix. A per-message converter must produce
		// identical output whether it saw the group together or split there.
		const convertPerMessage = (messages: AgentMessage[]): Message[] =>
			messages.filter((m): m is Message => m.role === "user" || m.role === "assistant" || m.role === "toolResult");

		const userMessage = createUserMessage("do it");

		// Incremental run: prefix cached, then suffix converted in isolation.
		const incrementalContext = makeContext([userMessage, toolCalls, resultOne]);
		const incrementalCaptured: Context[] = [];
		const incrementalConfig: AgentLoopConfig = {
			model: mock,
			appendOnlyContext: new AppendOnlyContextManager(),
			convertToLlm: convertPerMessage,
		};
		await runOnce(incrementalContext, incrementalConfig, incrementalCaptured);
		incrementalContext.messages.push(resultTwo);
		await runOnce(incrementalContext, incrementalConfig, incrementalCaptured);

		// Cold run: identical messages converted in a single full pass.
		const coldContext = makeContext([userMessage, toolCalls, resultOne, resultTwo]);
		const coldCaptured: Context[] = [];
		const coldConfig: AgentLoopConfig = {
			model: mock,
			convertToLlm: convertPerMessage,
		};
		await runOnce(coldContext, coldConfig, coldCaptured);

		expect(incrementalCaptured[1]!.messages).toEqual(coldCaptured[0]!.messages);
	});
});
