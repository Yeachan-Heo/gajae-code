import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamOpenAICodexResponses } from "../src/providers/openai-codex-responses";
import type { AssistantMessage, AssistantMessageEvent, Context, Model, Tool } from "../src/types";

const originalFetch = global.fetch;
const CODEX_SALVAGED_COMPLETE_TOOL_ARGUMENTS_ERROR_CODE = "codex_stream_closed_after_complete_tool_arguments";

afterEach(() => {
	global.fetch = originalFetch;
	vi.restoreAllMocks();
});

function createCodexTestToken(): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toBase64();
	return `aaa.${payload}.bbb`;
}

function createTestModel(): Model<"openai-codex-responses"> {
	return {
		id: "gpt-4o",
		name: "GPT-4o",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://api.openai.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 128000,
	};
}

function createTestContext(): Context {
	return {
		systemPrompt: ["You are a helpful assistant."],
		messages: [{ role: "user", content: "Call a tool", timestamp: Date.now() }],
	};
}

function createToolDefinition(toolName: string): Tool {
	return {
		name: toolName,
		description: "test tool",
		parameters: { type: "object" },
	};
}

function splitIntoChunks(value: string, chunkSize: number): string[] {
	const chunks: string[] = [];
	for (let offset = 0; offset < value.length; offset += chunkSize) {
		chunks.push(value.slice(offset, offset + chunkSize));
	}
	return chunks;
}

function functionCallStart(toolId: string, toolName: string, argumentsValue = ""): Record<string, unknown> {
	return {
		type: "response.output_item.added",
		item: {
			type: "function_call",
			id: "fc_1",
			call_id: toolId,
			name: toolName,
			arguments: argumentsValue,
		},
	};
}

function argumentDeltas(itemId: string, chunks: string[]): Record<string, unknown>[] {
	return chunks.map(delta => ({
		type: "response.function_call_arguments.delta",
		item_id: itemId,
		delta,
	}));
}

function functionCallDone(toolId: string, toolName: string, argumentsValue: string): Record<string, unknown>[] {
	return [
		{ type: "response.function_call_arguments.done", item_id: "fc_1", arguments: argumentsValue },
		{
			type: "response.output_item.done",
			item: {
				type: "function_call",
				id: "fc_1",
				call_id: toolId,
				name: toolName,
				arguments: argumentsValue,
			},
		},
	];
}

function completedEvent(): Record<string, unknown> {
	return {
		type: "response.completed",
		response: {
			status: "completed",
			usage: {
				input_tokens: 10,
				output_tokens: 5,
				total_tokens: 15,
				input_tokens_details: { cached_tokens: 0 },
			},
		},
	};
}

function transientCloseEvent(): Record<string, unknown> {
	return {
		type: "error",
		code: "request_timeout",
		message: "stream disconnected before completion: stream closed before response.completed",
	};
}

async function runCodexStream(
	rawEvents: Record<string, unknown>[],
	options?: { streamMaxRetries?: number },
): Promise<{ events: AssistantMessageEvent[]; result: AssistantMessage }> {
	const body = rawEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	global.fetch = vi.fn(
		async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
	) as unknown as typeof fetch;

	const toolName = "test_tool";
	const stream = streamOpenAICodexResponses(
		createTestModel(),
		{ ...createTestContext(), tools: [createToolDefinition(toolName)] },
		{ apiKey: createCodexTestToken(), preferWebsockets: false, ...options },
	);
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	return { events, result };
}

function findToolCallEnd(events: AssistantMessageEvent[]) {
	const event = events.find(
		(candidate): candidate is Extract<AssistantMessageEvent, { type: "toolcall_end" }> =>
			candidate.type === "toolcall_end",
	);
	return event;
}

describe("incremental JSON validation via production Codex stream", () => {
	it("validates split-delta nested and escaped JSON through terminal completion", async () => {
		const toolId = "call_valid_terminal";
		const toolName = "test_tool";
		const expected = {
			data: {
				users: [
					{ id: 1, name: 'Alice "A"' },
					{ id: 2, name: "Bob\\" },
				],
			},
			count: 2,
			marker: "}]}",
		};
		const argumentsJson = JSON.stringify(expected);
		const chunks = splitIntoChunks(argumentsJson, 2);

		const { events, result } = await runCodexStream([
			functionCallStart(toolId, toolName),
			...argumentDeltas("fc_1", chunks),
			...functionCallDone(toolId, toolName, argumentsJson),
			completedEvent(),
		]);

		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toMatchObject([{ type: "toolCall", name: toolName, arguments: expected }]);
		expect(events.some(event => event.type === "error")).toBe(false);
		expect(events.filter(event => event.type === "toolcall_delta")).toHaveLength(chunks.length);
		const endEvent = findToolCallEnd(events);
		expect(endEvent).toBeDefined();
		expect(endEvent?.toolCall.arguments).toEqual(expected);
	});

	it("salvages complete split-delta JSON on transient close across chunk boundaries", async () => {
		const toolId = "call_valid_salvage";
		const toolName = "test_tool";
		const expected = {
			data: {
				users: [
					{ id: 1, name: 'A"B\\C]' },
					{ id: 2, name: "Bob" },
				],
			},
			count: 2,
			marker: "}]}",
		};
		const argumentsJson = JSON.stringify(expected);

		for (const chunkSize of [1, 2, 3]) {
			const chunks = splitIntoChunks(argumentsJson, chunkSize);
			const { events, result } = await runCodexStream([
				functionCallStart(toolId, toolName),
				...argumentDeltas("fc_1", chunks),
				transientCloseEvent(),
			]);

			expect(result.stopReason).toBe("toolUse");
			expect(result.errorCode).toBe(CODEX_SALVAGED_COMPLETE_TOOL_ARGUMENTS_ERROR_CODE);
			expect(result.content).toMatchObject([{ type: "toolCall", name: toolName, arguments: expected }]);
			expect(events.some(event => event.type === "error")).toBe(false);
			const endEvent = findToolCallEnd(events);
			expect(endEvent).toBeDefined();
			if (endEvent?.type !== "toolcall_end") throw new Error("Expected toolcall_end");
			expect(endEvent.toolCall.arguments).toEqual(expected);
		}
	});

	it.each([
		["mismatched object bracket", '{"a":[}'],
		["mismatched array brace", '{"a":{]}'],
		["trailing garbage after root", '{"a":1}trailing'],
		["non-object root", "[]"],
	])("rejects malformed split-delta JSON during transient-close salvage: %s", async (_label, malformedJson) => {
		const toolId = "call_malformed";
		const toolName = "test_tool";
		const chunks = splitIntoChunks(malformedJson, 1);

		const { events, result } = await runCodexStream([
			functionCallStart(toolId, toolName),
			...argumentDeltas("fc_1", chunks),
			transientCloseEvent(),
		]);

		expect(result.stopReason).toBe("error");
		expect(result.errorCode).not.toBe(CODEX_SALVAGED_COMPLETE_TOOL_ARGUMENTS_ERROR_CODE);
		expect(events.filter(event => event.type === "toolcall_start")).toHaveLength(1);
		expect(events.filter(event => event.type === "toolcall_delta")).toHaveLength(chunks.length);
		expect(events.some(event => event.type === "toolcall_end")).toBe(false);
		expect(events.at(-1)?.type).toBe("error");
	});

	it("rejects malformed terminal tool arguments instead of finalizing a tool call", async () => {
		const toolId = "call_malformed_terminal";
		const toolName = "test_tool";
		const malformedJson = '{"a":[}';
		const chunks = splitIntoChunks(malformedJson, 2);

		const { events, result } = await runCodexStream([
			functionCallStart(toolId, toolName),
			...argumentDeltas("fc_1", chunks),
			...functionCallDone(toolId, toolName, malformedJson),
			completedEvent(),
		]);

		expect(result.stopReason).toBe("error");
		expect(events.some(event => event.type === "toolcall_end")).toBe(false);
		expect(events.at(-1)?.type).toBe("error");
	});

	it("bounds partial argument parsing instead of reparsing the full prefix on every delta", async () => {
		const toolId = "call_large_stream";
		const toolName = "test_tool";
		const expected = { value: "x".repeat(512) };
		const argumentsJson = JSON.stringify(expected);
		const chunks = ['{"value":"', ...Array.from({ length: 512 }, () => "x"), '"}'];
		expect(chunks.join("")).toBe(argumentsJson);

		const parseSpy = vi.spyOn(JSON, "parse");
		const { events, result } = await runCodexStream([
			functionCallStart(toolId, toolName),
			...argumentDeltas("fc_1", chunks),
			...functionCallDone(toolId, toolName, argumentsJson),
			completedEvent(),
		]);

		const fullPrefixParseCount = parseSpy.mock.calls.filter(
			([value]) => typeof value === "string" && value.startsWith('{"value":"'),
		).length;
		expect(fullPrefixParseCount).toBeGreaterThan(0);
		expect(fullPrefixParseCount).toBeLessThan(32);
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toMatchObject([{ type: "toolCall", name: toolName, arguments: expected }]);
		const endEvent = findToolCallEnd(events);
		expect(endEvent?.toolCall.arguments).toEqual(expected);
	});
});
