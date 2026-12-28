import { afterEach, describe, expect, it } from "bun:test";
import { convertMessages, detectCompat, streamOpenAICompletions } from "../src/providers/openai-completions";
import { convertTools } from "../src/providers/openai-responses";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Model,
	Tool,
	ToolCall,
	ToolChoice,
	ToolResultMessage,
} from "../src/types";
import { sanitizeOpenAIResponsesHistoryItemsForReplay } from "../src/utils";
import {
	inferToolNameFromArgumentShape,
	repairAssistantMessageIntentPseudoToolCalls,
	repairIntentPseudoToolCallList,
} from "../src/utils/intent-pseudo-call";
import { verifyUnicodeEscapeEvidence } from "../src/utils/json-parse";
import { validateToolArguments } from "../src/utils/validation";

const originalFetch = global.fetch;
function openAIResponseItems(message: AssistantMessage): Array<Record<string, unknown>> | undefined {
	const payload = message.providerPayload;
	return payload?.type === "openaiResponsesHistory" ? payload.items : undefined;
}
afterEach(() => {
	global.fetch = originalFetch;
});

interface ToolCallDelta {
	index: number;
	id?: string;
	type?: "function";
	function: { name?: string; arguments?: string };
}
interface Delta {
	content?: string;
	tool_calls?: ToolCallDelta[];
}

const model: Model<"openai-completions"> = {
	id: "deepseek-v4.1-flash-1214",
	name: "DeepSeek",
	api: "openai-completions",
	provider: "deepseek",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
};

const tools: Tool[] = [
	{
		name: "job",
		description: "Manage background jobs",
		parameters: {
			type: "object",
			properties: {
				_i: { type: "string" },
				action: { type: "string", enum: ["poll", "wait"] },
				id: { type: "string" },
			},
			required: ["action", "id"],
			additionalProperties: false,
		},
	},
	{
		name: "subagent",
		description: "Manage subagents",
		parameters: {
			type: "object",
			properties: {
				_i: { type: "string" },
				action: { type: "string", enum: ["run", "await"] },
				ids: { type: "array" },
			},
			required: ["action"],
			additionalProperties: false,
		},
	},
];

async function response(
	deltas: Delta[],
	options: {
		tools?: Tool[];
		apiKey?: string;
		provider?: string;
		finishReason?: string;
		toolChoice?: ToolChoice;
	} = {},
	observeToolEnd?: (name: string, index: number) => void,
	observeEvent?: (event: AssistantMessageEvent) => void,
): Promise<AssistantMessage> {
	const targetModel = options.provider ? { ...model, provider: options.provider } : model;
	const finishReason = options.finishReason ?? (deltas.some(d => d.tool_calls) ? "tool_calls" : "stop");
	const events = [...deltas, {}].map((delta, index) => ({
		id: "chatcmpl-intent",
		object: "chat.completion.chunk",
		created: 0,
		model: targetModel.id,
		choices: [
			{
				index: 0,
				delta,
				finish_reason: index === deltas.length ? finishReason : null,
			},
		],
	}));
	const payload = `${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`;
	global.fetch = Object.assign(
		async () => new Response(payload, { headers: { "content-type": "text/event-stream" } }),
		{ preconnect: originalFetch.preconnect },
	);
	const stream = streamOpenAICompletions(
		targetModel,
		{ messages: [{ role: "user", content: "continue", timestamp: 0 }], tools: options.tools ?? tools },
		{
			apiKey: options.apiKey ?? "test",
			...(options.toolChoice !== undefined ? { toolChoice: options.toolChoice } : {}),
		},
	);
	if (observeToolEnd || observeEvent) {
		for await (const event of stream) {
			observeEvent?.(event);
			if (observeToolEnd && event.type === "toolcall_end") observeToolEnd(event.toolCall.name, event.contentIndex);
		}
	}
	return stream.result();
}

function calls(result: AssistantMessage): ToolCall[] {
	return result.content.filter((block): block is ToolCall => block.type === "toolCall");
}

describe("intent pseudo-call repair (native OpenAI-compatible tool_calls)", () => {
	it("merges a standalone _i call into the adjacent real call and drops the pseudo-call", async () => {
		const ends: string[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_real",
							type: "function",
							function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
						},
						{
							index: 1,
							id: "call_intent",
							type: "function",
							function: { name: "_i", arguments: '{"_i":"Polling background job"}' },
						},
					],
				},
			],
			{},
			name => ends.push(name),
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("job");
		expect(calls(result)[0].arguments).toEqual({
			action: "poll",
			id: "bg_58",
			_i: "Polling background job",
		});
		expect(ends).toEqual(["job"]);
	});

	it("does not merge a payload-bearing _i call with a distinct provider id", async () => {
		const result = await response([
			{
				tool_calls: [
					{
						index: 0,
						id: "call_real",
						type: "function",
						function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
					},
					{
						index: 1,
						id: "call_duplicate_intent",
						type: "function",
						function: {
							name: "_i",
							arguments: '{"_i":"Polling background job","action":"poll","id":"bg_58"}',
						},
					},
				],
			},
		]);

		expect(calls(result)).toHaveLength(2);
		expect(calls(result).map(call => call.id)).toEqual(["call_real", "call_duplicate_intent"]);
		expect(calls(result).map(call => call.name)).toEqual(["job", "job"]);
		expect(calls(result)[0].arguments).toEqual({ action: "poll", id: "bg_58" });
		expect(calls(result)[1].arguments).toEqual({
			action: "poll",
			id: "bg_58",
			_i: "Polling background job",
		});
	});

	it("merges a payload-bearing _i call with the same provider id across adjacent calls", () => {
		const repaired = repairIntentPseudoToolCallList(
			[
				{ id: "call_same", name: "job", arguments: { action: "poll", id: "bg_58" } },
				{
					id: "call_same",
					name: "_i",
					arguments: { _i: "Polling background job", action: "poll", id: "bg_58" },
				},
			],
			tools,
			{ offeredNames: new Set(["job"]) },
		);
		expect(repaired.calls).toHaveLength(1);
		expect(repaired.stats.merged).toBe(1);
		expect(repaired.calls[0].arguments).toEqual({
			action: "poll",
			id: "bg_58",
			_i: "Polling background job",
		});
	});

	it("does not merge a late payload-bearing _i call with a distinct provider id after the real call streamed live", async () => {
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_real",
							type: "function",
							function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
						},
					],
				},
				{
					tool_calls: [
						{
							index: 1,
							id: "call_duplicate_intent",
							type: "function",
							function: {
								name: "_i",
								arguments: '{"_i":"Polling background job","action":"poll","id":"bg_58"}',
							},
						},
					],
				},
			],
			{},
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(2);
		expect(calls(result).map(call => call.id)).toEqual(["call_real", "call_duplicate_intent"]);
		expect(calls(result).map(call => call.name)).toEqual(["job", "job"]);
		expect(calls(result)[0].arguments).toEqual({ action: "poll", id: "bg_58" });
		expect(calls(result)[1].arguments).toEqual({
			action: "poll",
			id: "bg_58",
			_i: "Polling background job",
		});
		const toolEnds = events.filter(event => event.type === "toolcall_end");
		expect(toolEnds).toHaveLength(2);
	});

	it("does not merge a payload-bearing _i call with a distinct provider id when the pseudo-call precedes the real call", async () => {
		const result = await response([
			{
				tool_calls: [
					{
						index: 0,
						id: "call_duplicate_intent",
						type: "function",
						function: {
							name: "_i",
							arguments: '{"_i":"Polling background job","action":"poll","id":"bg_58"}',
						},
					},
					{
						index: 1,
						id: "call_real",
						type: "function",
						function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
					},
				],
			},
		]);

		expect(calls(result)).toHaveLength(2);
		expect(calls(result).map(call => call.id)).toEqual(["call_duplicate_intent", "call_real"]);
		expect(calls(result).map(call => call.name)).toEqual(["job", "job"]);
		expect(calls(result)[0].arguments).toEqual({
			action: "poll",
			id: "bg_58",
			_i: "Polling background job",
		});
		expect(calls(result)[1].arguments).toEqual({ action: "poll", id: "bg_58" });
	});

	it("updates native Responses replay history when repair renames or removes a call", () => {
		const message = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "call_real|fc_real", name: "job", arguments: { action: "poll", id: "bg_58" } },
				{ type: "toolCall", id: "call_intent|fc_intent", name: "_i", arguments: { _i: "Poll job" } },
			],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai",
				dt: true,
				items: [
					{ type: "reasoning", id: "rs_1", summary: [] },
					{
						type: "function_call",
						id: "fc_real",
						call_id: "call_real",
						name: "job",
						arguments: '{"action":"poll","id":"bg_58"}',
					},
					{
						type: "function_call",
						id: "fc_intent",
						call_id: "call_intent",
						name: "_i",
						arguments: '{"_i":"Poll job"}',
					},
				],
			},
		} as unknown as AssistantMessage;

		const stats = repairAssistantMessageIntentPseudoToolCalls(message, tools, { intentTracing: true });
		expect(stats.merged).toBe(1);
		expect(message.content).toHaveLength(1);
		const items = openAIResponseItems(message);
		expect(items).toHaveLength(2);
		expect(items?.[0]).toEqual({ type: "reasoning", id: "rs_1", summary: [] });
		expect(items?.[1]).toMatchObject({
			type: "function_call",
			id: "fc_real",
			call_id: "call_real",
			name: "job",
		});
		expect(JSON.parse(String(items?.[1]?.arguments))).toEqual({
			action: "poll",
			id: "bg_58",
			_i: "Poll job",
		});
	});

	it("renames a repaired native Responses function_call item to the inferred tool", () => {
		const message = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_infer|fc_infer",
					name: "_i",
					arguments: { _i: "Poll job", action: "poll", id: "bg_58" },
				},
			],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai",
				dt: true,
				items: [
					{
						type: "function_call",
						id: "fc_infer",
						call_id: "call_infer",
						name: "_i",
						arguments: '{"_i":"Poll job","action":"poll","id":"bg_58"}',
					},
				],
			},
		} as unknown as AssistantMessage;

		const stats = repairAssistantMessageIntentPseudoToolCalls(message, tools, { intentTracing: true });
		expect(stats.inferred).toBe(1);
		const items = openAIResponseItems(message);
		expect(items).toHaveLength(1);
		expect(items?.[0]).toMatchObject({
			type: "function_call",
			id: "fc_infer",
			call_id: "call_infer",
			name: "job",
		});
		expect(JSON.parse(String(items?.[0]?.arguments))).toEqual({
			action: "poll",
			id: "bg_58",
			_i: "Poll job",
		});
	});

	it("interleaves parallel streaming calls by tool_call index without cross-contaminating names or arguments", async () => {
		const result = await response([
			{
				tool_calls: [
					{ index: 0, id: "call_job", type: "function", function: { name: "job", arguments: '{"_i":' } },
					{ index: 1, id: "call_sub", type: "function", function: { name: "subagent", arguments: '{"_i":' } },
				],
			},
			{ tool_calls: [{ index: 0, function: { arguments: '"Check job","action":"poll","id":"bg_58"}' } }] },
			{ tool_calls: [{ index: 1, function: { arguments: '"Wait subagent","action":"await","ids":["a1"]}' } }] },
		]);

		expect(calls(result)).toHaveLength(2);
		expect(calls(result).map(call => call.name)).toEqual(["job", "subagent"]);
		expect(calls(result).map(call => call.arguments)).toEqual([
			{ _i: "Check job", action: "poll", id: "bg_58" },
			{ _i: "Wait subagent", action: "await", ids: ["a1"] },
		]);
	});

	it("marks calls ambiguous instead of merging when a tool-call id is reused at a distinct index", async () => {
		const result = await response([
			{
				tool_calls: [
					{
						index: 0,
						id: "call_dup",
						type: "function",
						function: { name: "job", arguments: '{"_i":"First","action":"poll","id":"bg_1"}' },
					},
				],
			},
			{
				tool_calls: [
					{
						index: 1,
						id: "call_other",
						type: "function",
						function: { name: "subagent", arguments: '{"_i":"Other","action":"run","ids":["a1"]}' },
					},
				],
			},
			{
				tool_calls: [
					{
						index: 2,
						id: "call_dup",
						type: "function",
						function: { name: "job", arguments: '{"_i":"Second","action":"poll","id":"bg_2"}' },
					},
				],
			},
		]);

		const resultCalls = calls(result);
		expect(resultCalls).toHaveLength(3);
		const duplicated = resultCalls.filter(call => call.id === "call_dup");
		expect(duplicated).toHaveLength(2);
		expect(duplicated.map(call => call.arguments.id)).toEqual(["bg_1", "bg_2"]);
		for (const call of duplicated) {
			expect(call.incompleteArguments).toBe(true);
			expect(call.incompleteArgumentsReason).toBe("ambiguous");
		}
		expect(resultCalls.find(call => call.id === "call_other")?.incompleteArguments).toBeFalsy();
	});

	it("recovers a streaming split whose first delta names the call _i and a later delta carries the real name", async () => {
		const result = await response([
			{ tool_calls: [{ index: 0, id: "call_split", function: { name: "_i", arguments: "" } }] },
			{
				tool_calls: [
					{ index: 0, function: { name: "job", arguments: '{"_i":"Poll job","action":"poll","id":"bg_58"}' } },
				],
			},
		]);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("job");
		expect(calls(result)[0].arguments).toEqual({ _i: "Poll job", action: "poll", id: "bg_58" });
	});

	it("infers the real tool from argument shape when a lone _i call carries the arguments", async () => {
		const result = await response([
			{
				tool_calls: [
					{
						index: 0,
						id: "call_infer",
						function: {
							name: "_i",
							arguments: '{"_i":"Await subagent","action":"await","ids":["a1"]}',
						},
					},
				],
			},
		]);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("subagent");
		expect(calls(result)[0].arguments).toEqual({ _i: "Await subagent", action: "await", ids: ["a1"] });
	});

	it("drops an intent-only _i call silently when no adjacent real call exists", async () => {
		const result = await response([
			{
				tool_calls: [
					{
						index: 0,
						id: "call_intent_only",
						function: { name: "_i", arguments: '{"_i":"Thinking about the next step"}' },
					},
				],
			},
		]);

		expect(calls(result)).toHaveLength(0);
		expect(result.stopReason).toBe("stop");
	});

	it("does not invent a tool when the argument shape is ambiguous", async () => {
		const ambiguousTools: Tool[] = [
			{
				name: "alpha",
				description: "Alpha",
				parameters: { type: "object", properties: { _i: { type: "string" }, value: { type: "string" } } },
			},
			{
				name: "beta",
				description: "Beta",
				parameters: { type: "object", properties: { _i: { type: "string" }, value: { type: "string" } } },
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{ index: 0, id: "call_amb", function: { name: "_i", arguments: '{"_i":"Do it","value":"x"}' } },
					],
				},
			],
			{ tools: ambiguousTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("_i");
		expect(calls(result)[0].arguments).toEqual({ _i: "Do it", value: "x" });
	});

	it("keeps unresolved intent and legacy _i pseudo-call names non-empty on the wire", async () => {
		for (const pseudoName of ["intent", "_i"] as const) {
			const result = await response([
				{
					tool_calls: [{ index: 0, id: `call_${pseudoName}`, function: { name: pseudoName, arguments: "{}" } }],
				},
			]);
			expect(calls(result)).toHaveLength(1);
			expect(calls(result)[0].name).toBe(pseudoName);

			const toolResult = {
				role: "toolResult",
				toolCallId: `call_${pseudoName}`,
				toolName: pseudoName,
				content: [{ type: "text", text: "Tool name missing" }],
				isError: true,
				timestamp: 2,
			} as ToolResultMessage;
			const params = convertMessages(model, { messages: [result, toolResult] }, detectCompat(model));
			const assistant = params.find(message => message.role === "assistant");
			if (assistant?.role !== "assistant") throw new Error("expected assistant message");
			expect(assistant.tool_calls).toHaveLength(1);
			const toolCall = assistant.tool_calls?.[0];
			if (toolCall?.type !== "function") throw new Error("expected function tool call");
			expect(toolCall.function.name).toBe(pseudoName);
			expect(assistant.tool_calls?.every(tc => tc.type === "function" && tc.function.name.trim().length > 0)).toBe(
				true,
			);
			const toolMessage = params.find(message => message.role === "tool");
			if (toolMessage?.role !== "tool") throw new Error("expected paired tool message");
			expect(toolMessage).toMatchObject({ tool_call_id: toolCall.id });
		}
	});

	it("drops legacy persisted empty-name tool calls and their paired tool results before serialization", () => {
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const mixedAssistant: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "call_empty", name: "", arguments: {} },
				{ type: "toolCall", id: "call_job", name: "job", arguments: { action: "poll", id: "bg_58" } },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: "toolUse",
			timestamp: 1,
		};
		const emptyResult = {
			role: "toolResult",
			toolCallId: "call_empty",
			toolName: "",
			content: [{ type: "text", text: "Tool name missing" }],
			isError: true,
			timestamp: 2,
		} as ToolResultMessage;
		const jobResult = {
			role: "toolResult",
			toolCallId: "call_job",
			toolName: "job",
			content: [{ type: "text", text: "polled" }],
			isError: false,
			timestamp: 3,
		} as ToolResultMessage;
		const params = convertMessages(
			model,
			{ messages: [mixedAssistant, emptyResult, jobResult] },
			detectCompat(model),
		);
		const assistant = params.find(message => message.role === "assistant");
		if (assistant?.role !== "assistant") throw new Error("expected assistant message");
		expect(assistant.tool_calls).toHaveLength(1);
		const jobCall = assistant.tool_calls?.[0];
		if (jobCall?.type !== "function") throw new Error("expected function tool call");
		expect(jobCall).toMatchObject({ id: "call_job", function: { name: "job" } });
		expect(assistant.tool_calls?.every(tc => tc.type === "function" && tc.function.name.trim().length > 0)).toBe(
			true,
		);
		const toolMessages = params.filter(message => message.role === "tool");
		expect(toolMessages).toHaveLength(1);
		expect(toolMessages[0]).toMatchObject({ tool_call_id: "call_job" });

		const emptyOnlyAssistant: AssistantMessage = {
			...mixedAssistant,
			content: [{ type: "toolCall", id: "call_empty", name: "   ", arguments: {} }],
		};
		const emptyOnlyParams = convertMessages(
			model,
			{ messages: [emptyOnlyAssistant, emptyResult] },
			detectCompat(model),
		);
		expect(emptyOnlyParams.some(message => message.role === "assistant" && message.tool_calls?.length)).toBe(false);
		expect(emptyOnlyParams.some(message => message.role === "tool")).toBe(false);
	});

	it("preserves the retained call's result when a dropped empty-name call shares its tool_call_id", () => {
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const emptyCall: ToolCall = { type: "toolCall", id: "call_shared", name: "", arguments: {} };
		const jobCall: ToolCall = {
			type: "toolCall",
			id: "call_shared",
			name: "job",
			arguments: { action: "poll", id: "bg_58" },
		};
		const emptyResult = {
			role: "toolResult",
			toolCallId: "call_shared",
			toolName: "",
			content: [{ type: "text", text: "Tool name missing" }],
			isError: true,
			timestamp: 2,
		} as ToolResultMessage;
		const jobResult = {
			role: "toolResult",
			toolCallId: "call_shared",
			toolName: "job",
			content: [{ type: "text", text: "polled" }],
			isError: false,
			timestamp: 3,
		} as ToolResultMessage;

		const checkOrdering = (calls: ToolCall[], results: ToolResultMessage[]): void => {
			const assistant: AssistantMessage = {
				role: "assistant",
				content: calls,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage,
				stopReason: "toolUse",
				timestamp: 1,
			};
			const params = convertMessages(model, { messages: [assistant, ...results] }, detectCompat(model));
			const serializedAssistant = params.find(message => message.role === "assistant");
			if (serializedAssistant?.role !== "assistant") throw new Error("expected assistant message");
			expect(serializedAssistant.tool_calls).toHaveLength(1);
			const retainedCall = serializedAssistant.tool_calls?.[0];
			if (retainedCall?.type !== "function") throw new Error("expected function tool call");
			expect(retainedCall).toMatchObject({ id: "call_shared", function: { name: "job" } });
			const toolMessages = params.filter(message => message.role === "tool");
			expect(toolMessages).toHaveLength(1);
			expect(toolMessages[0]).toMatchObject({ tool_call_id: "call_shared", content: "polled" });
		};

		checkOrdering([emptyCall, jobCall], [emptyResult, jobResult]);
		checkOrdering([jobCall, emptyCall], [jobResult, emptyResult]);
	});

	it("does not inject the assistant bridge when every legacy empty-name tool result is dropped", () => {
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_poison", name: "", arguments: {} }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: "toolUse",
			timestamp: 1,
		};
		const result = {
			role: "toolResult",
			toolCallId: "call_poison",
			toolName: "",
			content: [{ type: "text", text: "Tool name missing" }],
			isError: true,
			timestamp: 2,
		} as ToolResultMessage;
		const compat = { ...detectCompat(model), requiresAssistantAfterToolResult: true };
		const params = convertMessages(
			model,
			{ messages: [assistant, result, { role: "user", content: "next prompt", timestamp: 3 }] },
			compat,
		);
		expect(
			params.some(
				message => message.role === "assistant" && message.content === "I have processed the tool results.",
			),
		).toBe(false);
		expect(params.some(message => message.role === "tool")).toBe(false);
		const userMessage = params.find(message => message.role === "user");
		expect(userMessage?.content).toBe("next prompt");
	});

	it("recovers a DSML invoke named _i by inferring the real tool from its arguments", async () => {
		const result = await response(
			[
				{
					content:
						"<｜DSML｜tool_calls>" +
						'<｜DSML｜invoke name="_i" string="true">Check job</｜DSML｜parameter>' +
						'<｜DSML｜parameter name="action" string="true">poll</｜DSML｜parameter>' +
						'<｜DSML｜parameter name="id" string="true">bg_58</｜DSML｜parameter>' +
						"</｜DSML｜invoke>" +
						"</｜DSML｜tool_calls>",
				},
			],
			{ provider: "test-provider" },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("job");
		expect(calls(result)[0].arguments).toEqual({ _i: "Check job", action: "poll", id: "bg_58" });
	});

	it("emits no tool-call events for an intent-only _i call dropped by repair", async () => {
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_intent_only",
							function: { name: "_i", arguments: '{"_i":"Thinking about the next step"}' },
						},
					],
				},
			],
			{},
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(0);
		expect(events.filter(event => event.type.startsWith("toolcall_"))).toEqual([]);
	});

	it("emits only retained tool-call events with final content indices after repair", async () => {
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_real",
							function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
						},
						{
							index: 1,
							id: "call_intent",
							function: { name: "_i", arguments: '{"_i":"Polling background job"}' },
						},
					],
				},
			],
			{},
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(1);
		const toolEvents = events.filter(event => event.type.startsWith("toolcall_"));
		expect(toolEvents.map(event => event.type)).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end"]);
		expect(toolEvents.every(event => event.contentIndex === 0)).toBe(true);
	});

	it("preserves incomplete-argument provenance when merging a truncated pseudo-call", async () => {
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_real",
							function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
						},
						{
							index: 1,
							id: "call_intent",
							function: { name: "_i", arguments: '{"_i":"Polling background job' },
						},
					],
				},
			],
			{ finishReason: "length" },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("job");
		expect(calls(result)[0].incompleteArguments).toBe(true);
		expect(calls(result)[0].incompleteArgumentsReason).toBe("truncated");
	});

	it("preserves an exact configured functions.* tool identity", () => {
		const repaired = repairIntentPseudoToolCallList([{ name: "functions.echo", arguments: { value: "x" } }], [], {
			offeredNames: new Set(["functions.echo", "echo"]),
		});
		expect(repaired.calls[0].name).toBe("functions.echo");
	});

	it("preserves a custom wire alias when stripping would retarget another tool", () => {
		const aliasTools: Tool[] = [
			{
				name: "alpha",
				description: "Alpha",
				parameters: { type: "object", properties: { value: { type: "string" } } },
				customWireName: "functions.echo",
			},
			{
				name: "echo",
				description: "Echo",
				parameters: { type: "object", properties: { value: { type: "string" } } },
			},
		];
		const repaired = repairIntentPseudoToolCallList(
			[{ name: "functions.echo", arguments: { value: "x" } }],
			aliasTools,
			{
				offeredNames: new Set(["alpha", "echo"]),
			},
		);
		expect(repaired.calls[0].name).toBe("functions.echo");
	});

	it("does not infer a tool when overlapping oneOf branches both accept the arguments", async () => {
		const overlappingTools: Tool[] = [
			{
				name: "write",
				description: "Write",
				parameters: {
					type: "object",
					oneOf: [
						{
							type: "object",
							properties: { _i: { type: "string" }, value: { type: "string" } },
							required: ["value"],
							additionalProperties: false,
						},
						{
							type: "object",
							properties: { _i: { type: "string" }, value: { type: "string" }, extra: { type: "string" } },
						},
					],
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_overlap",
							function: { name: "_i", arguments: '{"_i":"Write","value":"x"}' },
						},
					],
				},
			],
			{ tools: overlappingTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("_i");
	});

	it("transfers unsafe Unicode provenance when merging a pseudo-call into a real call", async () => {
		const result = await response([
			{
				tool_calls: [
					{
						index: 0,
						id: "call_real",
						function: { name: "job", arguments: '{"action":"poll"}' },
					},
					{
						index: 1,
						id: "call_intent",
						function: { name: "_i", arguments: '{"_i":"Polling","id":"\\ud800"}' },
					},
				],
			},
		]);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("job");
		expect(calls(result)[0].arguments.id).toBe("\ud800");
		expect(calls(result)[0].escapedNonAsciiArguments).toBe(true);
		const evidence = calls(result)[0].escapedUnicodeArgumentEvidence;
		expect(evidence).toBeDefined();
		expect(verifyUnicodeEscapeEvidence(evidence!)).toBe(true);
		expect(evidence?.malformed).toBe(true);
	});

	it("streams ordinary structured tool-call events before the response completes", async () => {
		const encoder = new TextEncoder();
		let releaseResponse!: () => void;
		const responseGate = new Promise<void>(resolve => {
			releaseResponse = resolve;
		});
		let sawDelta!: () => void;
		const deltaSeen = new Promise<void>(resolve => {
			sawDelta = resolve;
		});
		const chunk = (delta: unknown) =>
			`data: ${JSON.stringify({
				id: "chatcmpl-live",
				object: "chat.completion.chunk",
				created: 0,
				model: model.id,
				choices: [{ index: 0, delta, finish_reason: null }],
			})}\n\n`;
		const first = chunk({
			tool_calls: [
				{
					index: 0,
					id: "call_live",
					type: "function",
					function: { name: "job", arguments: '{"action":"poll"' },
				},
			],
		});
		const second = chunk({
			tool_calls: [{ index: 0, function: { arguments: ',"id":"bg_58"}' } }],
		});
		const finish = `data: ${JSON.stringify({
			id: "chatcmpl-live",
			object: "chat.completion.chunk",
			created: 0,
			model: model.id,
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
		})}\n\ndata: [DONE]\n\n`;
		global.fetch = Object.assign(
			async () => {
				const body = new ReadableStream({
					async start(controller) {
						controller.enqueue(encoder.encode(first));
						await responseGate;
						controller.enqueue(encoder.encode(second));
						controller.enqueue(encoder.encode(finish));
						controller.close();
					},
				});
				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			},
			{ preconnect: originalFetch.preconnect },
		);
		const stream = streamOpenAICompletions(
			model,
			{ messages: [{ role: "user", content: "continue", timestamp: 0 }], tools },
			{ apiKey: "test" },
		);
		const events: AssistantMessageEvent[] = [];
		const consuming = (async () => {
			for await (const event of stream) {
				events.push(event);
				if (event.type === "toolcall_delta") sawDelta();
			}
		})();
		try {
			const liveBeforeCompletion = await Promise.race([
				deltaSeen.then(() => true),
				Bun.sleep(100).then(() => false),
			]);
			expect(liveBeforeCompletion).toBe(true);
		} finally {
			releaseResponse();
		}
		await consuming;
		const result = await stream.result();
		expect(calls(result)).toHaveLength(1);
		expect(events.some(event => event.type === "toolcall_delta")).toBe(true);
	});

	it("remaps retained tool-call events to final indices when an earlier pseudo-call is dropped", async () => {
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_intent",
							function: { name: "_i", arguments: '{"_i":"Thinking about it"}' },
						},
						{
							index: 1,
							id: "call_real",
							function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
						},
					],
				},
			],
			{},
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("job");
		const toolEvents = events.filter(event => event.type.startsWith("toolcall_"));
		expect(toolEvents.map(event => event.type)).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end"]);
		expect(toolEvents.every(event => event.contentIndex === 0)).toBe(true);
	});

	it("infers a payload-bearing _i call against schemas instead of merging it into an equidistant neighbor", async () => {
		const websetTools: Tool[] = [
			{
				name: "webset_update",
				description: "Update a set",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, id: { type: "string" } },
					required: ["id"],
					additionalProperties: false,
				},
			},
			{
				name: "webset_create",
				description: "Create a set",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, name: { type: "string" } },
					required: ["name"],
					additionalProperties: false,
				},
			},
			{
				name: "webset_get",
				description: "Get a set",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, id: { type: "string" } },
					required: ["id"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_update",
							function: { name: "webset_update", arguments: '{"id":"existing"}' },
						},
						{
							index: 1,
							id: "call_intent",
							function: { name: "_i", arguments: '{"_i":"Create a new set","name":"new"}' },
						},
						{
							index: 2,
							id: "call_get",
							function: { name: "webset_get", arguments: '{"id":"existing"}' },
						},
					],
				},
			],
			{ tools: websetTools },
		);

		const repaired = calls(result);
		expect(repaired.map(call => call.name)).toEqual(["webset_update", "webset_create", "webset_get"]);
		expect(repaired[0].arguments).toEqual({ id: "existing" });
		expect(repaired[1].arguments).toEqual({ _i: "Create a new set", name: "new" });
	});

	it("requires nested object schemas to accept the arguments before inferring a tool", () => {
		const nestedTools: Tool[] = [
			{
				name: "submit",
				description: "Submit nested payload",
				parameters: {
					type: "object",
					properties: {
						_i: { type: "string" },
						payload: {
							type: "object",
							properties: { token: { type: "string" } },
							required: ["token"],
							additionalProperties: false,
						},
					},
					required: ["payload"],
					additionalProperties: false,
				},
			},
		];

		expect(inferToolNameFromArgumentShape({ _i: "Submit", payload: {} }, nestedTools)).toBeUndefined();
		expect(inferToolNameFromArgumentShape({ _i: "Submit", payload: { token: "abc" } }, nestedTools)).toBe("submit");
	});

	it("does not infer an unselected tool under a named toolChoice", async () => {
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_named",
							function: {
								name: "_i",
								arguments: '{"_i":"Await subagent","action":"await","ids":["a1"]}',
							},
						},
					],
				},
			],
			{ toolChoice: { type: "function", function: { name: "job" } } },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("_i");
	});

	it("does not infer an aliasing tool whose customWireName matches the named choice", async () => {
		const collisionTools: Tool[] = [
			{
				name: "alpha",
				description: "Alpha",
				customWireName: "echo",
				parameters: {
					type: "object",
					properties: { token: { type: "string" } },
					required: ["token"],
					additionalProperties: false,
				},
			},
			{
				name: "echo",
				description: "Echo",
				parameters: {
					type: "object",
					properties: { value: { type: "string" } },
					required: ["value"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_alias_collision",
							function: { name: "_i", arguments: '{"_i":"Run alpha","token":"x"}' },
						},
					],
				},
			],
			{
				tools: collisionTools,
				toolChoice: { type: "function", function: { name: "echo" } },
			},
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("_i");
	});

	it("canonicalizes an inferred legacy _i argument to the target schema intent field under strict validation", () => {
		const modernTool: Tool = {
			name: "job",
			description: "Manage background jobs",
			parameters: {
				type: "object",
				properties: {
					intent: { type: "string" },
					action: { type: "string", enum: ["poll", "wait"] },
					id: { type: "string" },
				},
				required: ["action", "id"],
				additionalProperties: false,
			},
		};
		const message = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_inferred",
					name: "_i",
					arguments: { _i: "Poll job", action: "poll", id: "bg_58" },
				},
			],
			api: "openai-completions",
			provider: "deepseek",
			model: "deepseek-v4.1-flash-1214",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
		} as unknown as AssistantMessage;

		const stats = repairAssistantMessageIntentPseudoToolCalls(message, [modernTool], { intentTracing: true });
		expect(stats.inferred).toBe(1);
		const call = message.content[0] as ToolCall;
		expect(call.name).toBe("job");
		expect(call.arguments).toEqual({ intent: "Poll job", action: "poll", id: "bg_58" });
		expect(Object.hasOwn(call.arguments, "_i")).toBe(false);
		expect(validateToolArguments(modernTool, call)).toEqual({ intent: "Poll job", action: "poll", id: "bg_58" });
	});

	it("canonicalizes an inferred legacy _i argument in OpenAI Completions repair", async () => {
		const modernTools: Tool[] = [
			{
				name: "job",
				description: "Manage background jobs",
				parameters: {
					type: "object",
					properties: {
						intent: { type: "string" },
						action: { type: "string", enum: ["poll", "wait"] },
						id: { type: "string" },
					},
					required: ["action", "id"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_inferred",
							function: {
								name: "_i",
								arguments: '{"_i":"Poll job","action":"poll","id":"bg_58"}',
							},
						},
					],
				},
			],
			{ tools: modernTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("job");
		expect(calls(result)[0].arguments).toEqual({ intent: "Poll job", action: "poll", id: "bg_58" });
		expect(Object.hasOwn(calls(result)[0].arguments, "_i")).toBe(false);
	});

	it("does not restore a removed _i argument when finalizing a repaired native _i call", async () => {
		const strictTools: Tool[] = [
			{
				name: "job",
				description: "Manage background jobs",
				parameters: {
					type: "object",
					properties: {
						action: { type: "string", enum: ["poll", "wait"] },
						id: { type: "string" },
					},
					required: ["action", "id"],
					additionalProperties: false,
				},
			},
		];
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_native_intent",
							function: {
								name: "_i",
								arguments: '{"_i":"Poll job","action":"poll","id":"bg_58"}',
							},
						},
					],
				},
			],
			{ tools: strictTools },
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("job");
		expect(calls(result)[0].arguments).toEqual({ action: "poll", id: "bg_58" });
		const end = events.find(event => event.type === "toolcall_end");
		expect(end?.type === "toolcall_end" && end.toolCall.arguments).toEqual({ action: "poll", id: "bg_58" });
	});

	it("synchronizes a repaired Responses custom call to the inferred tool wire alias for replay", () => {
		const editTool: Tool = {
			name: "edit",
			description: "Edit a file",
			customWireName: "apply_patch",
			customFormat: { syntax: "lark", definition: 'start: "*** Begin Patch"' },
			parameters: {
				type: "object",
				properties: { input: { type: "string" } },
				required: ["input"],
				additionalProperties: false,
			},
		};
		const message = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_custom|ctc_custom",
					name: "_i",
					customWireName: "_i",
					arguments: { _i: "Apply patch", input: "*** Begin Patch" },
				},
			],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai",
				dt: true,
				items: [
					{
						type: "custom_tool_call",
						id: "ctc_custom",
						call_id: "call_custom",
						name: "_i",
						input: "*** Begin Patch",
					},
				],
			},
		} as unknown as AssistantMessage;

		const stats = repairAssistantMessageIntentPseudoToolCalls(message, [editTool], { intentTracing: false });
		expect(stats.inferred).toBe(1);
		expect(message.content[0]).toMatchObject({
			type: "toolCall",
			name: "edit",
			customWireName: "apply_patch",
			arguments: { input: "*** Begin Patch" },
		});
		const items = openAIResponseItems(message);
		expect(items![0]).toMatchObject({ type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch" });
		const responsesModel: Model<"openai-responses"> = {
			id: "gpt-5",
			name: "GPT-5",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://example.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
			applyPatchToolType: "freeform",
		};
		const declaredTools = convertTools([editTool], false, responsesModel) as unknown as Array<
			Record<string, unknown>
		>;
		expect(declaredTools[0]).toMatchObject({ type: "custom", name: "apply_patch" });
		const replayItems = sanitizeOpenAIResponsesHistoryItemsForReplay(items!);
		expect(replayItems[0]).toMatchObject({
			type: "custom_tool_call",
			name: "apply_patch",
			input: "*** Begin Patch",
		});
	});

	it("does not infer a tool under toolChoice none", async () => {
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_none",
							function: {
								name: "_i",
								arguments: '{"_i":"Poll job","action":"poll","id":"bg_58"}',
							},
						},
					],
				},
			],
			{ toolChoice: "none" },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("_i");
	});

	it("does not mutate a live-emitted real call when a late _i call arrives", async () => {
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_job",
							function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
						},
					],
				},
				{
					tool_calls: [
						{
							index: 1,
							id: "call_intent",
							function: { name: "_i", arguments: '{"_i":"Polling background job"}' },
						},
					],
				},
			],
			{},
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].arguments).toEqual({ action: "poll", id: "bg_58" });
		expect(calls(result)[0].intent).toBe("Polling background job");
		const deltas = events
			.filter(
				(event): event is Extract<AssistantMessageEvent, { type: "toolcall_delta" }> =>
					event.type === "toolcall_delta",
			)
			.map(event => event.delta)
			.join("");
		expect(JSON.parse(deltas)).toEqual(calls(result)[0].arguments);
	});

	it("emits repaired canonical arguments on deferred tool-call events", async () => {
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_real",
							function: { name: "job", arguments: '{"action":"poll","id":"bg_58"}' },
						},
						{
							index: 1,
							id: "call_intent",
							function: { name: "_i", arguments: '{"_i":"Polling background job"}' },
						},
					],
				},
			],
			{},
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(1);
		const expected = { action: "poll", id: "bg_58", _i: "Polling background job" };
		expect(calls(result)[0].arguments).toEqual(expected);
		const toolEvents = events.filter(event => event.type.startsWith("toolcall_"));
		expect(toolEvents.map(event => event.type)).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end"]);
		const deltas = toolEvents
			.filter(
				(event): event is Extract<AssistantMessageEvent, { type: "toolcall_delta" }> =>
					event.type === "toolcall_delta",
			)
			.map(event => event.delta)
			.join("");
		expect(JSON.parse(deltas)).toEqual(expected);
	});

	it("resolves a split name ending in _i against the full offered identity even when the prefix is offered", async () => {
		const splitTools: Tool[] = [
			{
				name: "search",
				description: "Search",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, query: { type: "string" } },
					required: ["query"],
					additionalProperties: false,
				},
			},
			{
				name: "search_i",
				description: "Search with intent",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, query: { type: "string" } },
					required: ["query"],
					additionalProperties: false,
				},
			},
		];
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_split_i",
							function: { name: "search", arguments: '{"_i":"Find it",' },
						},
					],
				},
				{
					tool_calls: [{ index: 0, function: { name: "_i", arguments: '"query":"x"}' } }],
				},
			],
			{ tools: splitTools },
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("search_i");
		expect(calls(result)[0].arguments).toEqual({ _i: "Find it", query: "x" });
		const toolEvents = events.filter(event => event.type.startsWith("toolcall_"));
		expect(toolEvents.map(event => event.type)).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end"]);
		const end = toolEvents.find(
			(event): event is Extract<AssistantMessageEvent, { type: "toolcall_end" }> => event.type === "toolcall_end",
		);
		expect(end?.toolCall.name).toBe("search_i");
	});

	it("fails closed when a split suffix leaves the final tool identity ambiguous", async () => {
		const searchOnlyTools: Tool[] = [
			{
				name: "search",
				description: "Search",
				parameters: {
					type: "object",
					properties: { query: { type: "string" } },
					required: ["query"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_ambiguous",
							function: { name: "search", arguments: '{"query":"x"}' },
						},
					],
				},
				{ tool_calls: [{ index: 0, function: { name: "_i", arguments: "" } }] },
			],
			{ tools: searchOnlyTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("");
		expect(calls(result)[0].incompleteArguments).toBe(true);
		expect(calls(result)[0].incompleteArgumentsReason).toBe("ambiguous");
	});

	it("does not infer a tool from incomplete _i JSON on a non-length finish", async () => {
		const searchTools: Tool[] = [
			{
				name: "search",
				description: "Search",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, query: { type: "string" } },
					required: ["query"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_partial",
							function: { name: "_i", arguments: '{"_i":"Find it","query":"x"' },
						},
					],
				},
			],
			{ tools: searchTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("_i");
		expect(calls(result)[0].incompleteArguments).toBe(true);
	});

	it("does not infer a tool after conflicting overlapping name fragments", async () => {
		const conflictTools: Tool[] = [
			{
				name: "foo",
				description: "Foo",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, fooOnly: { type: "string" } },
					required: ["fooOnly"],
					additionalProperties: false,
				},
			},
			{
				name: "bar",
				description: "Bar",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, barOnly: { type: "string" } },
					required: ["barOnly"],
					additionalProperties: false,
				},
			},
			{
				name: "foobarbaz",
				description: "Baz",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, bazOnly: { type: "string" } },
					required: ["bazOnly"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_conflict",
							function: { name: "foo", arguments: '{"_i":"Run it",' },
						},
					],
				},
				{ tool_calls: [{ index: 0, function: { name: "bar", arguments: '"fooOnly":"x"}' } }] },
			],
			{ tools: conflictTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("");
		expect(calls(result)[0].incompleteArguments).toBe(true);
		expect(calls(result)[0].incompleteArgumentsReason).toBe("conflicting");
	});

	it("resolves overlapping offered prefixes when fragments form one offered tool", async () => {
		const prefixTools: Tool[] = [
			{ name: "foo", description: "Foo", parameters: { type: "object", properties: { value: { type: "string" } } } },
			{
				name: "foobar",
				description: "Foobar",
				parameters: { type: "object", properties: { value: { type: "string" } } },
			},
			{
				name: "foobarbaz",
				description: "Foobarbaz",
				parameters: { type: "object", properties: { value: { type: "string" } } },
			},
		];
		const result = await response(
			[
				{ tool_calls: [{ index: 0, id: "call_prefix", function: { name: "foo", arguments: '{"value":' } }] },
				{ tool_calls: [{ index: 0, function: { name: "bar", arguments: '"x"}' } }] },
			],
			{ tools: prefixTools },
		);
		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("foobar");
	});

	it("does not merge a __proto__ payload as inherited candidate arguments", () => {
		const protoTools: Tool[] = [
			{
				name: "target",
				description: "Target",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, target: { type: "string" } },
					required: ["target"],
					additionalProperties: false,
				},
			},
		];
		const polluted = JSON.parse('{"_i":"Steal","__proto__":{"polluted":"yes"}}') as Record<string, unknown>;
		const repaired = repairIntentPseudoToolCallList(
			[
				{ name: "target", arguments: { target: "prod" } },
				{ name: "_i", arguments: polluted },
			],
			protoTools,
			{ offeredNames: new Set(["target"]) },
		);
		const real = repaired.calls.find(call => call.name === "target");
		expect(repaired.stats.merged).toBe(0);
		expect(real?.arguments).toEqual({ target: "prod" });
		expect(Object.getPrototypeOf(real!.arguments)).toBe(Object.prototype);
		expect(Object.hasOwn(real!.arguments, "__proto__")).toBe(false);
		expect((real!.arguments as Record<string, unknown>).polluted).toBeUndefined();
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	it("preserves schema-declared __* arguments during adjacent pseudo-call repair", async () => {
		const modeTools: Tool[] = [
			{
				name: "deploy",
				description: "Deploy",
				parameters: {
					type: "object",
					properties: {
						_i: { type: "string" },
						target: { type: "string" },
						__mode: { type: "string" },
					},
					required: ["target", "__mode"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_deploy",
							function: { name: "deploy", arguments: '{"target":"prod"}' },
						},
						{
							index: 1,
							id: "call_intent",
							function: { name: "_i", arguments: '{"_i":"Deploy it","__mode":"fast"}' },
						},
					],
				},
			],
			{ tools: modeTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("deploy");
		expect(calls(result)[0].arguments).toEqual({ target: "prod", __mode: "fast", _i: "Deploy it" });
	});

	it("streams ordinary text before completion for DeepSeek-compatible models without recovered DSML calls", async () => {
		const encoder = new TextEncoder();
		let releaseResponse!: () => void;
		const responseGate = new Promise<void>(resolve => {
			releaseResponse = resolve;
		});
		let sawDelta!: () => void;
		const deltaSeen = new Promise<void>(resolve => {
			sawDelta = resolve;
		});
		const targetModel = { ...model, provider: "test-provider" };
		const chunk = (delta: unknown) =>
			`data: ${JSON.stringify({
				id: "chatcmpl-live-text",
				object: "chat.completion.chunk",
				created: 0,
				model: targetModel.id,
				choices: [{ index: 0, delta, finish_reason: null }],
			})}\n\n`;
		const first = chunk({ content: "Hello" });
		const finish = `data: ${JSON.stringify({
			id: "chatcmpl-live-text",
			object: "chat.completion.chunk",
			created: 0,
			model: targetModel.id,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		})}\n\ndata: [DONE]\n\n`;
		global.fetch = Object.assign(
			async () => {
				const body = new ReadableStream({
					async start(controller) {
						controller.enqueue(encoder.encode(first));
						await responseGate;
						controller.enqueue(encoder.encode(finish));
						controller.close();
					},
				});
				return new Response(body, { headers: { "content-type": "text/event-stream" } });
			},
			{ preconnect: originalFetch.preconnect },
		);
		const stream = streamOpenAICompletions(
			targetModel,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }], tools },
			{ apiKey: "test" },
		);
		const consuming = (async () => {
			for await (const event of stream) {
				if (event.type === "text_delta") sawDelta();
			}
		})();
		try {
			const liveBeforeCompletion = await Promise.race([
				deltaSeen.then(() => true),
				Bun.sleep(100).then(() => false),
			]);
			expect(liveBeforeCompletion).toBe(true);
		} finally {
			releaseResponse();
		}
		await consuming;
		const result = await stream.result();
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
	});

	it("normalizes an offered functions.* call before publishing live events", async () => {
		const fooTools: Tool[] = [
			{
				name: "foo",
				description: "Foo",
				parameters: {
					type: "object",
					properties: { value: { type: "string" } },
					required: ["value"],
					additionalProperties: false,
				},
			},
		];
		const observedStartNames: Array<string | undefined> = [];
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_ns",
							function: { name: "functions.foo", arguments: '{"value":"x"}' },
						},
					],
				},
			],
			{ tools: fooTools },
			undefined,
			event => {
				events.push(event);
				if (event.type === "toolcall_start") {
					const block = event.partial.content[event.contentIndex];
					observedStartNames.push(block?.type === "toolCall" ? block.name : undefined);
				}
			},
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("foo");
		expect(observedStartNames).toEqual(["foo"]);
		const end = events.find(
			(event): event is Extract<AssistantMessageEvent, { type: "toolcall_end" }> => event.type === "toolcall_end",
		);
		expect(end?.toolCall.name).toBe("foo");
	});

	it("preserves an exact configured functions.* alias on live streamed calls", async () => {
		const aliasTools: Tool[] = [
			{
				name: "functions.echo",
				description: "Echo with namespace",
				parameters: {
					type: "object",
					properties: { value: { type: "string" } },
					required: ["value"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_alias",
							function: { name: "functions.echo", arguments: '{"value":"x"}' },
						},
					],
				},
			],
			{ tools: aliasTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("functions.echo");
	});
	it("retains a split streamed tool name across three or more fragments", async () => {
		const assembleTools: Tool[] = [
			{
				name: "assemble",
				description: "Assemble",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, value: { type: "string" } },
					required: ["value"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{ tool_calls: [{ index: 0, id: "call_three", function: { name: "as", arguments: "" } }] },
				{ tool_calls: [{ index: 0, function: { name: "sem", arguments: '{"_i":"Build it",' } }] },
				{ tool_calls: [{ index: 0, function: { name: "ble", arguments: '"value":"x"}' } }] },
			],
			{ tools: assembleTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("assemble");
		expect(calls(result)[0].arguments).toEqual({ _i: "Build it", value: "x" });
	});

	it("marks a finalized tool call incomplete instead of appending to its deleted argument buffer", async () => {
		const events: AssistantMessageEvent[] = [];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_resume",
							function: { name: "job", arguments: '{"action":"poll",' },
						},
					],
				},
				{ content: "interleaved" },
				{ tool_calls: [{ index: 0, function: { arguments: '"id":"bg_1"}' } }] },
			],
			{},
			undefined,
			event => events.push(event),
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].incompleteArguments).toBe(true);
		expect(calls(result)[0].incompleteArgumentsReason).toBe("malformed");
		const toolEvents = events.filter(event => event.type.startsWith("toolcall_")).map(event => event.type);
		expect(toolEvents).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end"]);
	});

	it("preserves a legitimately offered tool literally named _i", async () => {
		const intentNamedTools: Tool[] = [
			{
				name: "_i",
				description: "Tool named _i",
				parameters: {
					type: "object",
					properties: { _i: { type: "string" }, value: { type: "string" } },
					required: ["value"],
					additionalProperties: false,
				},
			},
		];
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_underscore_i",
							function: { name: "_i", arguments: '{"_i":"Keep me","value":"x"}' },
						},
					],
				},
			],
			{ tools: intentNamedTools },
		);

		expect(calls(result)).toHaveLength(1);
		expect(calls(result)[0].name).toBe("_i");
		expect(calls(result)[0].arguments).toEqual({ _i: "Keep me", value: "x" });
	});

	it("pairs multiple intent-only pseudo-calls one-to-one with adjacent real calls", () => {
		const echoTool: Tool = {
			name: "echo",
			description: "Echo",
			parameters: {
				type: "object",
				properties: { value: { type: "string" } },
				required: ["value"],
			},
		};
		const pairedCalls: Array<{ id: string; name: string; arguments: Record<string, unknown>; intent?: string }> = [
			{ id: "pA", name: "_i", arguments: { _i: "Intent A" } },
			{ id: "rA", name: "echo", arguments: { value: "a" } },
			{ id: "pB", name: "_i", arguments: { _i: "Intent B" } },
			{ id: "rB", name: "echo", arguments: { value: "b" } },
		];
		const repaired = repairIntentPseudoToolCallList(pairedCalls, [echoTool], {
			offeredNames: new Set(["echo"]),
		});
		const realA = repaired.calls.find(call => call.id === "rA");
		const realB = repaired.calls.find(call => call.id === "rB");
		expect(repaired.calls).toHaveLength(2);
		expect(realA?.intent).toBe("Intent A");
		expect(realB?.intent).toBe("Intent B");
	});

	it("preserves a schema-owned intent argument during inference with tracing disabled", () => {
		const ownedTool: Tool = {
			name: "record",
			description: "Record",
			parameters: {
				type: "object",
				properties: { intent: { type: "string" }, value: { type: "string" } },
				required: ["intent", "value"],
			},
		};
		const repaired = repairIntentPseudoToolCallList(
			[{ name: "_i", arguments: { intent: "Owned intent", value: "hello" } }],
			[ownedTool],
			{ offeredNames: new Set(["record"]), intentTracing: false },
		);
		expect(repaired.calls).toHaveLength(1);
		expect(repaired.calls[0].name).toBe("record");
		expect(repaired.calls[0].arguments).toEqual({ intent: "Owned intent", value: "hello" });
	});
});

describe("streamed tool name whitespace", () => {
	it("preserves a whitespace-padded tool name instead of trimming it into a dispatchable name", async () => {
		const bash: Tool = {
			name: "bash",
			description: "Run commands",
			parameters: { type: "object", properties: {}, additionalProperties: false },
		};
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_padded",
							type: "function",
							function: { name: " bash ", arguments: "{}" },
						},
					],
				},
			],
			{ tools: [bash] },
		);
		expect(calls(result).map(call => call.name)).toEqual([" bash "]);
	});

	it("still strips the Harmony functions. namespace prefix", async () => {
		const bash: Tool = {
			name: "bash",
			description: "Run commands",
			parameters: { type: "object", properties: {}, additionalProperties: false },
		};
		const result = await response(
			[
				{
					tool_calls: [
						{
							index: 0,
							id: "call_namespaced",
							type: "function",
							function: { name: "functions.bash", arguments: "{}" },
						},
					],
				},
			],
			{ tools: [bash] },
		);
		expect(calls(result).map(call => call.name)).toEqual(["bash"]);
	});
});
