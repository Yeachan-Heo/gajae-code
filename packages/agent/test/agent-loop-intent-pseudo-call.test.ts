import { afterEach, describe, expect, it } from "bun:test";
import { agentLoop } from "@gajae-code/agent-core/agent-loop";
import type { AgentContext, AgentLoopConfig, AgentTool, StreamFn } from "@gajae-code/agent-core/types";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import * as z from "zod/v4";
import { streamProxy } from "../src/proxy";
import { createUserMessage, identityConverter } from "./helpers";

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

type EchoSchema = z.ZodObject<{ value: z.ZodString }>;
type EchoTool = AgentTool<EchoSchema, { value: string }>;

type InputSchema = z.ZodObject<{ input: z.ZodString }>;
type InputTool = AgentTool<InputSchema, { input: string }>;

type TokenSchema = z.ZodObject<{ token: z.ZodString }>;
type TokenTool = AgentTool<TokenSchema, { token: string }>;

function makeEchoTool(executions: string[]): EchoTool {
	return {
		name: "echo",
		label: "Echo",
		description: "Echo a value",
		parameters: z.object({ value: z.string() }),
		async execute(_toolCallId, params) {
			executions.push(params.value);
			return { content: [{ type: "text", text: `echoed: ${params.value}` }], details: { value: params.value } };
		},
	};
}

function makeLabelledEchoTool(name: string, executions: string[]): EchoTool {
	return {
		name,
		label: name,
		description: `Run ${name}`,
		parameters: z.object({ value: z.string() }),
		async execute(_toolCallId, params) {
			executions.push(name);
			return { content: [{ type: "text", text: `${name}: ${params.value}` }], details: { value: params.value } };
		},
	};
}

function makeTokenTool(name: string, executions: string[]): TokenTool {
	return {
		name,
		label: name,
		description: `Run ${name}`,
		parameters: z.object({ token: z.string() }),
		async execute(_toolCallId, params) {
			executions.push(`${name}:${params.token}`);
			return { content: [{ type: "text", text: params.token }], details: { token: params.token } };
		},
	};
}

function makeInputTool(name: string, executions: string[]): InputTool {
	return {
		name,
		label: name,
		description: `Run ${name}`,
		parameters: z.object({ input: z.string() }),
		async execute(_toolCallId, params) {
			executions.push(`${name}:${params.input}`);
			return { content: [{ type: "text", text: params.input }], details: { input: params.input } };
		},
	};
}

async function collectToolResults(
	responses: Array<{ content: unknown[] }>,
	options: {
		intentTracing?: boolean;
		toolChoice?: AgentLoopConfig["toolChoice"];
		getToolChoice?: AgentLoopConfig["getToolChoice"];
		tools?: AgentContext["tools"];
	} = {},
): Promise<{ results: Array<{ isError?: boolean; text: string }>; executions: string[] }> {
	const executions: string[] = [];
	const context: AgentContext = {
		systemPrompt: [""],
		messages: [],
		tools: options.tools ?? [makeEchoTool(executions)],
	};
	const mock = createMockModel({ responses: responses as never });
	const config: AgentLoopConfig = {
		model: mock,
		convertToLlm: identityConverter,
		...(options.intentTracing === undefined ? {} : { intentTracing: options.intentTracing }),
		...(options.toolChoice === undefined ? {} : { toolChoice: options.toolChoice }),
		...(options.getToolChoice === undefined ? {} : { getToolChoice: options.getToolChoice }),
	};
	const results: Array<{ isError?: boolean; text: string }> = [];
	const stream = agentLoop([createUserMessage("do the thing")], context, config, undefined, mock.stream);
	for await (const event of stream) {
		if (event.type === "tool_execution_end") {
			const first = event.result.content?.[0];
			results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
		}
	}
	return { results, executions };
}

describe("agentLoop: _i intent pseudo-call repair", () => {
	it("merges a standalone _i pseudo-call into the adjacent real call and executes only the real call", async () => {
		const { results, executions } = await collectToolResults(
			[
				{
					content: [
						{
							type: "toolCall",
							id: "tc-intent",
							name: "_i",
							arguments: { _i: "Echoing the value" },
						},
						{
							type: "toolCall",
							id: "tc-real",
							name: "echo",
							arguments: { value: "hello" },
						},
					],
				},
				{ content: ["done"] },
			],
			{ intentTracing: true },
		);

		expect(executions).toEqual(["hello"]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(false);
		expect(results[0].text).toBe("echoed: hello");
	});

	it("reports a missing tool name instead of a generic Tool _i not found error for an empty _i call", async () => {
		const { results, executions } = await collectToolResults([
			{
				content: [{ type: "toolCall", id: "tc-orphan", name: "_i", arguments: {} }],
			},
			{ content: ["done"] },
		]);

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain("Tool name missing; `intent` is a parameter, not a tool.");
		expect(results[0].text).not.toContain("Tool _i not found");
	});

	it("preserves an exact configured functions.* tool identity instead of rewriting it to another tool", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeLabelledEchoTool("echo", executions), makeLabelledEchoTool("functions.echo", executions)],
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tc-prefixed",
							name: "functions.echo",
							arguments: { value: "hello" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };
		const stream = agentLoop([createUserMessage("do the thing")], context, config, undefined, mock.stream);
		await Array.fromAsync(stream);

		expect(executions).toEqual(["functions.echo"]);
	});

	it("does not admit a withheld canonical tool through another tool's submitted wire alias", async () => {
		const executions: string[] = [];
		const alpha: TokenTool = { ...makeTokenTool("alpha", executions), customWireName: "echo" };
		const echo = makeEchoTool(executions);
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [alpha, echo],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{ tools: [{ name: "alpha", customWireName: "echo" }] },
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [
							{
								type: "toolCall",
								id: "tc-alias-collision",
								name: "_i",
								arguments: { _i: "Run echo", value: "hello" },
							},
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
	});

	it("routes a submitted wire alias to its declared tool instead of a colliding canonical tool", async () => {
		const executions: string[] = [];
		const alpha: TokenTool = { ...makeTokenTool("alpha", executions), customWireName: "echo" };
		const echo = makeEchoTool(executions);
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [alpha, echo],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{ tools: [{ name: "alpha", customWireName: "echo" }] },
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [{ type: "toolCall", id: "tc-alias-route", name: "echo", arguments: { token: "secret" } }],
					};
				},
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const _event of stream) {
		}

		expect(executions).toEqual(["alpha:secret"]);
	});

	it("does not execute a repaired native _i call when logical toolChoice is none", async () => {
		const { results, executions } = await collectToolResults(
			[
				{
					content: [
						{
							type: "toolCall",
							id: "tc-intent",
							name: "_i",
							arguments: { _i: "Echoing the value", value: "hello" },
						},
					],
				},
				{ content: ["done"] },
			],
			{ toolChoice: "none" },
		);

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain('Tool calls are disabled because toolChoice is "none".');
	});

	it("does not execute a repaired _i call when the dynamic toolChoice is none", async () => {
		const { results, executions } = await collectToolResults(
			[
				{
					content: [
						{
							type: "toolCall",
							id: "tc-intent",
							name: "_i",
							arguments: { _i: "Echoing the value", value: "hello" },
						},
					],
				},
				{ content: ["done"] },
			],
			{ getToolChoice: () => "none" },
		);

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
	});

	it("preserves a custom wire alias instead of stripping it to another tool", async () => {
		const executions: string[] = [];
		const prefixedAliasTool: AgentTool<EchoSchema, { value: string }> = {
			...makeLabelledEchoTool("alpha", executions),
			customWireName: "functions.echo",
		};
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [prefixedAliasTool, makeLabelledEchoTool("echo", executions)],
		};
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tc-alias",
							name: "functions.echo",
							arguments: { value: "hello" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };
		const stream = agentLoop([createUserMessage("do the thing")], context, config, undefined, mock.stream);
		await Array.fromAsync(stream);

		expect(executions).toEqual(["alpha"]);
	});

	it("keeps a merged intent out of executable arguments when PI_NO_INTENT uses a truthy alias", async () => {
		const previousNoIntent = Bun.env.PI_NO_INTENT;
		try {
			Bun.env.PI_NO_INTENT = "true";
			const executions: string[] = [];
			const strictEcho: EchoTool = {
				...makeEchoTool(executions),
				rawArgumentValidation: args =>
					Object.hasOwn(args, "intent")
						? { outcome: "reject", detail: { rejectedKeys: ["intent"] } }
						: { outcome: "passthrough" },
			};
			const context: AgentContext = { systemPrompt: [""], messages: [], tools: [strictEcho] };
			const mock = createMockModel({
				responses: [
					{
						content: [
							{ type: "toolCall", id: "tc-intent", name: "_i", arguments: { _i: "Echo it" } },
							{ type: "toolCall", id: "tc-real", name: "echo", arguments: { value: "hello" } },
						],
					},
					{ content: ["done"] },
				],
			});
			const stream = agentLoop(
				[createUserMessage("do the thing")],
				context,
				{ model: mock, convertToLlm: identityConverter, intentTracing: true },
				undefined,
				mock.stream,
			);
			await Array.fromAsync(stream);

			expect(executions).toEqual(["hello"]);
		} finally {
			if (previousNoIntent === undefined) delete Bun.env.PI_NO_INTENT;
			else Bun.env.PI_NO_INTENT = previousNoIntent;
		}
	});

	it("preserves a tool-owned intent argument when inference runs with intent tracing disabled", async () => {
		const executions: string[] = [];
		const ownedIntentTool: AgentTool<z.ZodObject<{ intent: z.ZodString; value: z.ZodString }>, { value: string }> = {
			name: "record",
			label: "Record",
			description: "Record with an owned intent parameter",
			parameters: z.object({ intent: z.string(), value: z.string() }),
			async execute(_toolCallId, params) {
				executions.push(`${params.intent}:${params.value}`);
				return { content: [{ type: "text", text: params.value }], details: { value: params.value } };
			},
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [ownedIntentTool] };
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tc-owned-intent",
							name: "_i",
							arguments: { intent: "Owned intent", value: "hello" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, intentTracing: false },
			undefined,
			mock.stream,
		);
		await Array.fromAsync(stream);

		expect(executions).toEqual(["Owned intent:hello"]);
	});

	it("recovers the detected Harmony call after pseudo-call repair shifts content indices", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeInputTool("edit", executions), makeInputTool("eval", executions)],
		};
		const mock = createMockModel({
			provider: "openai-codex",
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "tc-intent",
							name: "_i",
							arguments: { _i: "Edit the file" },
						},
						{
							type: "toolCall",
							id: "tc-edit",
							name: "edit",
							arguments: {
								input: '@src/a.ts\nanalysis to=functions.edit code {\n  "path": "src/a.ts"\n}',
							},
						},
						{
							type: "toolCall",
							id: "tc-eval",
							name: "eval",
							arguments: { input: "1 + 1" },
						},
					],
				},
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter };
		const stream = agentLoop([createUserMessage("do the thing")], context, config, undefined, mock.stream);
		await Array.fromAsync(stream);

		expect(executions).toHaveLength(1);
		expect(executions[0].startsWith("edit:")).toBe(true);
	});

	it("does not infer a tool withheld from the final submitted payload by onPayload", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{ tools: [{ type: "function", function: { name: "echo" } }] },
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [
							{
								type: "toolCall",
								id: "tc-withheld",
								name: "_i",
								arguments: { _i: "Run alpha", token: "secret" },
							},
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = {
			model: mock,
			convertToLlm: identityConverter,
			onPayload: payload => payload,
		};
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop([createUserMessage("do the thing")], context, config, undefined, mock.stream);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain("Tool name missing; `intent` is a parameter, not a tool.");
	});

	it("rejects a returned tool call that does not match a named toolChoice", async () => {
		const executions: string[] = [];
		const { results, executions: ran } = await collectToolResults(
			[
				{
					content: [{ type: "toolCall", id: "tc-alpha", name: "alpha", arguments: { token: "x" } }],
				},
				{ content: ["done"] },
			],
			{
				toolChoice: { type: "tool", name: "echo" },
				tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
			},
		);

		expect(ran).toEqual([]);
		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain('toolChoice requires "echo"');
	});

	it("keeps a merged intent as call metadata when intent tracing is disabled", async () => {
		const executions: string[] = [];
		const strictEcho: EchoTool = {
			...makeEchoTool(executions),
			rawArgumentValidation: args =>
				Object.hasOwn(args, "_i")
					? { outcome: "reject", detail: { rejectedKeys: ["_i"] } }
					: { outcome: "passthrough" },
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [strictEcho] };
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "tc-intent", name: "_i", arguments: { _i: "Echo it" } },
						{ type: "toolCall", id: "tc-real", name: "echo", arguments: { value: "hello" } },
					],
				},
				{ content: ["done"] },
			],
		});
		const config: AgentLoopConfig = { model: mock, convertToLlm: identityConverter, intentTracing: false };
		const stream = agentLoop([createUserMessage("do the thing")], context, config, undefined, mock.stream);
		const assistantMessages: AssistantMessage[] = [];
		const results: Array<{ isError?: boolean; text: string }> = [];
		for await (const event of stream) {
			if (event.type === "message_end" && event.message.role === "assistant") {
				assistantMessages.push(event.message);
			}
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual(["hello"]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(false);
		const call = assistantMessages[0]?.content.find(block => block.type === "toolCall");
		expect(call?.type).toBe("toolCall");
		if (call?.type === "toolCall") {
			expect(call.arguments).toEqual({ value: "hello" });
			expect(call.intent).toBe("Echo it");
		}
	});

	for (const fallbackManaged of [false, true]) {
		it(`emits canonical repaired tool-call events and terminal messages (${fallbackManaged ? "managed" : "unmanaged"})`, async () => {
			const executions: string[] = [];
			const context: AgentContext = { systemPrompt: [""], messages: [], tools: [makeEchoTool(executions)] };
			const mock = createMockModel({
				responses: [
					{
						content: [
							{
								type: "toolCall",
								id: "tc-intent",
								name: "_i",
								arguments: { _i: "Echo it", value: "hello" },
							},
						],
					},
					{ content: ["done"] },
				],
			});
			const config: AgentLoopConfig = {
				model: mock,
				convertToLlm: identityConverter,
				intentTracing: false,
				...(fallbackManaged ? { fallbackManaged: true } : {}),
			};
			const stream = agentLoop([createUserMessage("do the thing")], context, config, undefined, mock.stream);
			const toolCallEventNames: string[] = [];
			const updateMessageToolNames: string[] = [];
			const terminalToolNames: string[] = [];
			for await (const event of stream) {
				if (event.type === "message_update") {
					for (const block of (event.message as AssistantMessage).content) {
						if (block.type === "toolCall") updateMessageToolNames.push(block.name);
					}
					const update = event.assistantMessageEvent;
					if (update.type === "toolcall_end") {
						toolCallEventNames.push(update.toolCall.name);
					} else if (update.type === "toolcall_start" || update.type === "toolcall_delta") {
						const block = update.partial.content[update.contentIndex];
						if (block?.type === "toolCall") toolCallEventNames.push(block.name);
					}
				}
				if (event.type === "message_end" && event.message.role === "assistant") {
					for (const block of event.message.content) {
						if (block.type === "toolCall") terminalToolNames.push(block.name);
					}
				}
			}

			expect(executions).toEqual(["hello"]);
			expect(toolCallEventNames).toEqual(["echo", "echo", "echo"]);
			expect(updateMessageToolNames).toEqual(["echo", "echo", "echo"]);
			expect(terminalToolNames).toEqual(["echo"]);
		});
	}
});

function makeOpenAICompletionsModel(extraToolChoice: unknown): Model<"openai-completions"> {
	return {
		id: "gpt-intent-test",
		name: "GPT Intent Test",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
		compat: {
			extraBody: {
				tool_choice: extraToolChoice,
			},
		},
	};
}

function makeOpenAIToolCallResponse(
	modelId: string,
	call: { id: string; name: string; arguments: Record<string, unknown> },
): Response {
	const chunks = [
		{
			id: "chatcmpl-intent",
			object: "chat.completion.chunk",
			created: 0,
			model: modelId,
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index: 0,
								id: call.id,
								type: "function",
								function: { name: call.name, arguments: JSON.stringify(call.arguments) },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			id: "chatcmpl-intent",
			object: "chat.completion.chunk",
			created: 0,
			model: modelId,
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
		},
	];
	const payload = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

function makeOpenAITextResponse(modelId: string): Response {
	const chunks = [
		{
			id: "chatcmpl-intent-2",
			object: "chat.completion.chunk",
			created: 0,
			model: modelId,
			choices: [{ index: 0, delta: { content: "done" }, finish_reason: null }],
		},
		{
			id: "chatcmpl-intent-2",
			object: "chat.completion.chunk",
			created: 0,
			model: modelId,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		},
	];
	const payload = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(payload, { headers: { "content-type": "text/event-stream" } });
}

describe("agentLoop: generic repair admission and intent policy", () => {
	it("does not execute a pseudo-call forbidden by compat.extraBody tool_choice none without onPayload", async () => {
		const executions: string[] = [];
		const echo = makeEchoTool(executions);
		const alpha = makeTokenTool("alpha", executions);
		const model = makeOpenAICompletionsModel("none");
		let requestCount = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requestCount += 1;
				return requestCount === 1
					? makeOpenAIToolCallResponse(model.id, {
							id: "tc-forbidden",
							name: "_i",
							arguments: { _i: "Run alpha", token: "secret" },
						})
					: makeOpenAITextResponse(model.id);
			},
			{ preconnect: originalFetch.preconnect },
		);
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [echo, alpha] },
			{ model, convertToLlm: identityConverter, apiKey: "test-key" },
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain('Tool calls are disabled because toolChoice is "none".');
	});

	it("does not execute a pseudo-call forbidden by a named compat.extraBody tool_choice without onPayload", async () => {
		const executions: string[] = [];
		const echo = makeEchoTool(executions);
		const alpha = makeTokenTool("alpha", executions);
		const model = makeOpenAICompletionsModel({ type: "function", function: { name: "echo" } });
		let requestCount = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requestCount += 1;
				return requestCount === 1
					? makeOpenAIToolCallResponse(model.id, {
							id: "tc-forbidden",
							name: "_i",
							arguments: { _i: "Run alpha", token: "secret" },
						})
					: makeOpenAITextResponse(model.id);
			},
			{ preconnect: originalFetch.preconnect },
		);
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [echo, alpha] },
			{ model, convertToLlm: identityConverter, apiKey: "test-key" },
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
	});

	it("does not execute an aliasing tool when OpenAI Completions named toolChoice selects another canonical tool", async () => {
		const executions: string[] = [];
		const alpha: TokenTool = { ...makeTokenTool("alpha", executions), customWireName: "echo" };
		const echo = makeEchoTool(executions);
		const model = makeOpenAICompletionsModel({ type: "function", function: { name: "echo" } });
		let requestCount = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requestCount += 1;
				return requestCount === 1
					? makeOpenAIToolCallResponse(model.id, {
							id: "tc-alias-collision",
							name: "_i",
							arguments: { _i: "Run alpha", token: "secret" },
						})
					: makeOpenAITextResponse(model.id);
			},
			{ preconnect: originalFetch.preconnect },
		);
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [alpha, echo] },
			{ model, convertToLlm: identityConverter, apiKey: "test-key" },
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain("Tool name missing");
	});

	it("rejects an explicit aliasing tool call under a named toolChoice for another canonical tool", async () => {
		const executions: string[] = [];
		const alpha: TokenTool = { ...makeTokenTool("alpha", executions), customWireName: "echo" };
		const echo = makeEchoTool(executions);
		const model = makeOpenAICompletionsModel({ type: "function", function: { name: "echo" } });
		let requestCount = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requestCount += 1;
				return requestCount === 1
					? makeOpenAIToolCallResponse(model.id, {
							id: "tc-explicit-alias",
							name: "alpha",
							arguments: { token: "secret" },
						})
					: makeOpenAITextResponse(model.id);
			},
			{ preconnect: originalFetch.preconnect },
		);
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [alpha, echo] },
			{ model, convertToLlm: identityConverter, apiKey: "test-key" },
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain('toolChoice requires "echo"');
	});

	it("repairs a native _i call without restoring the stripped intent before raw validation", async () => {
		const executions: string[] = [];
		const strictEcho: EchoTool = {
			...makeEchoTool(executions),
			rawArgumentValidation: args =>
				Object.hasOwn(args, "_i")
					? { outcome: "reject", detail: { rejectedKeys: ["_i"] } }
					: { outcome: "passthrough" },
		};
		const model = makeOpenAICompletionsModel("auto");
		let requestCount = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requestCount += 1;
				return requestCount === 1
					? makeOpenAIToolCallResponse(model.id, {
							id: "tc-native-intent",
							name: "_i",
							arguments: { _i: "Echo it", value: "hello" },
						})
					: makeOpenAITextResponse(model.id);
			},
			{ preconnect: originalFetch.preconnect },
		);
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [strictEcho] },
			{ model, convertToLlm: identityConverter, apiKey: "test-key", intentTracing: false },
		);
		await Array.fromAsync(stream);

		expect(executions).toEqual(["hello"]);
	});

	it("keeps callback-derived intent when fallback repair handles an alternate-provider _i call", async () => {
		const executions: string[] = [];
		const starts: Array<{ name?: string; intent?: string }> = [];
		const derivedTool: AgentTool<EchoSchema, { value: string }> = {
			...makeEchoTool(executions),
			name: "derive",
			label: "derive",
			intent: args => `derived:${args.value}`,
		};
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [derivedTool] };
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "tc-intent", name: "_i", arguments: { _i: "Provider intent" } },
						{ type: "toolCall", id: "tc-real", name: "derive", arguments: { value: "hello" } },
					],
				},
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, intentTracing: true },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_start") starts.push({ name: event.toolName, intent: event.intent });
		}

		expect(executions).toEqual(["hello"]);
		expect(starts).toHaveLength(1);
		expect(starts[0]?.intent).toBe("derived:hello");
	});

	it("syncs provider native history when generic repair renames a Responses _i call", async () => {
		const executions: string[] = [];
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [makeEchoTool(executions)] };
		const mock = createMockModel({
			responses: [
				{
					content: [
						{
							type: "toolCall",
							id: "call_infer|fc_infer",
							name: "_i",
							arguments: { _i: "Echo it", value: "hello" },
						},
					],
					providerPayload: {
						type: "openaiResponsesHistory",
						provider: "openai",
						dt: true,
						items: [
							{ type: "reasoning", id: "rs_1", summary: [] },
							{
								type: "function_call",
								id: "fc_infer",
								call_id: "call_infer",
								name: "_i",
								arguments: '{"_i":"Echo it","value":"hello"}',
							},
						],
					},
				},
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, intentTracing: false },
			undefined,
			mock.stream,
		);
		let assistant: AssistantMessage | undefined;
		for await (const event of stream) {
			if (event.type === "message_end" && event.message.role === "assistant" && !assistant) {
				assistant = event.message;
			}
		}

		expect(executions).toEqual(["hello"]);
		const payload = assistant?.providerPayload;
		expect(payload?.type).toBe("openaiResponsesHistory");
		const items = payload?.type === "openaiResponsesHistory" ? payload.items : undefined;
		expect(items).toHaveLength(2);
		expect(items?.[0]).toEqual({ type: "reasoning", id: "rs_1", summary: [] });
		expect(items?.[1]).toMatchObject({
			type: "function_call",
			id: "fc_infer",
			call_id: "call_infer",
			name: "echo",
		});
		expect(JSON.parse(String(items?.[1]?.arguments))).toEqual({ value: "hello" });
	});

	it("admits ordinary tool calls for Gemini/Vertex config.tools payloads (#8624 review)", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{
							config: {
								tools: [{ functionDeclarations: [{ name: "echo" }, { name: "alpha" }] }],
							},
						},
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [{ type: "toolCall", id: "tc-gemini", name: "alpha", arguments: { token: "secret" } }],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual(["alpha:secret"]);
		expect(results).toEqual([{ isError: false, text: "secret" }]);
	});

	async function runClaudePrefixedAttempt(options: {
		submittedNames: string[];
		calledName: string;
		payloadApi?: string;
		toolChoice?: unknown;
		wireEncoded?: boolean;
	}): Promise<{ results: Array<{ isError?: boolean; text: string }>; executions: string[] }> {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, streamOptions?: SimpleStreamOptions) => {
					const payload = {
						tools: options.submittedNames.map(name => ({ name, input_schema: { type: "object" } })),
						...(options.toolChoice === undefined ? {} : { tool_choice: options.toolChoice }),
					};
					const payloadModel =
						options.payloadApi === undefined ? undefined : ({ ...mock, api: options.payloadApi } as Model);
					const replacement = await streamOptions?.onPayload?.(
						payload,
						payloadModel,
						streamOptions.attemptScope,
						streamOptions.signal,
					);
					streamOptions?.onPayloadObserved?.(
						replacement ?? payload,
						payloadModel,
						streamOptions.attemptScope,
						streamOptions.signal,
						options.wireEncoded
							? {
									decodeName: (name: string) =>
										name.startsWith("proxy_") ? name.slice("proxy_".length) : name,
								}
							: undefined,
					);
					return {
						content: [
							{ type: "toolCall", id: "tc-claude", name: options.calledName, arguments: { token: "secret" } },
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}
		return { results, executions };
	}

	it("admits tool calls submitted under the Claude proxy_ wire prefix (#8810)", async () => {
		const { results, executions } = await runClaudePrefixedAttempt({
			submittedNames: ["proxy_echo", "proxy_alpha"],
			calledName: "alpha",
			payloadApi: "anthropic-messages",
			wireEncoded: true,
		});

		expect(executions).toEqual(["alpha:secret"]);
		expect(results).toEqual([{ isError: false, text: "secret" }]);
	});

	it("admits a Claude-prefixed named tool_choice target (#8810)", async () => {
		const { results, executions } = await runClaudePrefixedAttempt({
			submittedNames: ["proxy_echo", "proxy_alpha"],
			calledName: "alpha",
			payloadApi: "anthropic-messages",
			toolChoice: { type: "tool", name: "proxy_alpha" },
			wireEncoded: true,
		});

		expect(executions).toEqual(["alpha:secret"]);
		expect(results).toEqual([{ isError: false, text: "secret" }]);
	});

	it("still rejects a tool withheld from a Claude-prefixed submitted list (#8810)", async () => {
		const { results, executions } = await runClaudePrefixedAttempt({
			submittedNames: ["proxy_echo"],
			calledName: "alpha",
			payloadApi: "anthropic-messages",
			wireEncoded: true,
		});

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0]?.isError).toBe(true);
		expect(results[0]?.text).toContain('Tool call "alpha" was not admitted by the submitted tool list.');
	});

	it("does not strip a proxy_ prefix when the provider did not apply wire encoding", async () => {
		const { results, executions } = await runClaudePrefixedAttempt({
			submittedNames: ["proxy_echo", "proxy_alpha"],
			calledName: "alpha",
			payloadApi: "anthropic-messages",
		});

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0]?.isError).toBe(true);
		expect(results[0]?.text).toContain('Tool call "alpha" was not admitted by the submitted tool list.');
	});

	it("does not strip a proxy_ prefix for payloads from other provider APIs (#8810)", async () => {
		const { results, executions } = await runClaudePrefixedAttempt({
			submittedNames: ["proxy_echo", "proxy_alpha"],
			calledName: "alpha",
		});

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0]?.isError).toBe(true);
		expect(results[0]?.text).toContain('Tool call "alpha" was not admitted by the submitted tool list.');
	});

	it("admits ordinary tool calls when the observed payload shape is unrecognized (#8624 review)", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{ model: "custom", messages: [] },
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [{ type: "toolCall", id: "tc-custom", name: "alpha", arguments: { token: "secret" } }],
					};
				},
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const _event of stream) {
			// drain
		}
		expect(executions).toEqual(["alpha:secret"]);
	});

	it("reads Kiro nested tool specifications for generic repair admission", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{
							conversationState: {
								currentMessage: {
									userInputMessage: {
										userInputMessageContext: {
											tools: [{ toolSpecification: { name: "echo" } }],
										},
									},
								},
							},
						},
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [
							{ type: "toolCall", id: "tc-kiro", name: "_i", arguments: { _i: "Run alpha", token: "secret" } },
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain("Tool name missing; `intent` is a parameter, not a tool.");
	});

	it("fails closed for generic repair when an observed payload has no tools", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{ model: "gpt-intent-test", messages: [] },
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [
							{ type: "toolCall", id: "tc-empty", name: "_i", arguments: { _i: "Run alpha", token: "secret" } },
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain("Tool name missing; `intent` is a parameter, not a tool.");
	});

	it("enforces Bedrock toolConfig.toolChoice.tool.name during generic repair", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const bedrockPayload = {
			toolConfig: {
				tools: [{ toolSpec: { name: "echo" } }, { toolSpec: { name: "alpha" } }],
				toolChoice: { tool: { name: "echo" } },
			},
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(bedrockPayload, undefined, options.attemptScope, options.signal);
					return {
						content: [
							{
								type: "toolCall",
								id: "tc-bedrock",
								name: "_i",
								arguments: { _i: "Run alpha", token: "secret" },
							},
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain("Tool name missing; `intent` is a parameter, not a tool.");
	});

	it("enforces Bedrock toolConfig.toolChoice.tool.name at final dispatch admission", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const bedrockPayload = {
			toolConfig: {
				tools: [{ toolSpec: { name: "echo" } }, { toolSpec: { name: "alpha" } }],
				toolChoice: { tool: { name: "echo" } },
			},
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(bedrockPayload, undefined, options.attemptScope, options.signal);
					return {
						content: [
							{ type: "toolCall", id: "tc-bedrock-dispatch", name: "alpha", arguments: { token: "secret" } },
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain('toolChoice requires "echo"');
	});

	it("rejects a tool call when an onPayload hook disables Google Interactions tools via generation_config.tool_choice", async () => {
		const executions: string[] = [];
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [makeEchoTool(executions)] };
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{
							model: "google-interactions-test",
							tools: [{ type: "function", name: "echo", parameters: {} }],
							generation_config: { tool_choice: "auto" },
						},
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [
							{ type: "toolCall", id: "tc-google-interactions", name: "echo", arguments: { value: "hello" } },
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{
				model: mock,
				convertToLlm: identityConverter,
				onPayload: payload => {
					const record = payload as Record<string, unknown>;
					return {
						...record,
						generation_config: {
							...(record.generation_config as Record<string, unknown>),
							tool_choice: "none",
						},
					};
				},
			},
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain('Tool calls are disabled because toolChoice is "none".');
	});

	it("rejects a tool call when an onPayload hook disables Google GenAI tools via config.toolConfig.functionCallingConfig.mode", async () => {
		const executions: string[] = [];
		const context: AgentContext = { systemPrompt: [""], messages: [], tools: [makeEchoTool(executions)] };
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{
							model: "gemini-test",
							config: {
								tools: [{ functionDeclarations: [{ name: "echo" }] }],
								toolConfig: { functionCallingConfig: { mode: "AUTO" } },
							},
						},
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [{ type: "toolCall", id: "tc-google-genai", name: "echo", arguments: { value: "hello" } }],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{
				model: mock,
				convertToLlm: identityConverter,
				onPayload: payload => {
					const record = payload as { config?: Record<string, unknown> };
					return {
						...record,
						config: {
							...record.config,
							toolConfig: { functionCallingConfig: { mode: "NONE" } },
						},
					};
				},
			},
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain('Tool calls are disabled because toolChoice is "none".');
	});

	it("enforces Google GenAI allowedFunctionNames at final dispatch admission", async () => {
		const executions: string[] = [];
		const context: AgentContext = {
			systemPrompt: [""],
			messages: [],
			tools: [makeEchoTool(executions), makeTokenTool("alpha", executions)],
		};
		const mock = createMockModel({
			responses: [
				async (_context: Context, options?: SimpleStreamOptions) => {
					await options?.onPayload?.(
						{
							config: {
								tools: [{ functionDeclarations: [{ name: "echo" }, { name: "alpha" }] }],
								toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["echo"] } },
							},
						},
						undefined,
						options.attemptScope,
						options.signal,
					);
					return {
						content: [
							{ type: "toolCall", id: "tc-google-allowed", name: "alpha", arguments: { token: "secret" } },
						],
					};
				},
				{ content: ["done"] },
			],
		});
		const results: Array<{ isError?: boolean; text: string }> = [];
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			context,
			{ model: mock, convertToLlm: identityConverter, onPayload: payload => payload },
			undefined,
			mock.stream,
		);
		for await (const event of stream) {
			if (event.type === "tool_execution_end") {
				const first = event.result.content?.[0];
				results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
			}
		}

		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0].isError).toBe(true);
		expect(results[0].text).toContain('toolChoice requires "echo"');
	});
	it("repairs a provider _i call on pi-native transport using locally observed submitted tools", async () => {
		const executions: string[] = [];
		const echo = makeEchoTool(executions);
		const model: Model<"openai-completions"> = {
			...makeOpenAICompletionsModel("auto"),
			provider: "pi-native-test",
			baseUrl: "https://gateway.example",
			transport: "pi-native",
		};
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const first: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc-pi", name: "_i", arguments: { _i: "Echo it", value: "hello" } }],
			api: "openai-completions",
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: "toolUse",
			timestamp: 0,
		};
		const second: AssistantMessage = {
			...first,
			content: [{ type: "text", text: "done" }],
			stopReason: "stop",
		};
		let requestCount = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requestCount += 1;
				const message = requestCount === 1 ? first : second;
				const payload = `data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\ndata: [DONE]\n\n`;
				return new Response(payload, { headers: { "content-type": "text/event-stream" } });
			},
			{ preconnect: originalFetch.preconnect },
		);
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [echo] },
			{ model, convertToLlm: identityConverter, apiKey: "gw" },
		);
		for await (const _event of stream) {
		}

		expect(executions).toEqual(["hello"]);
	});

	it("repairs a proxy _i call using the exact tools forwarded by streamProxy", async () => {
		const executions: string[] = [];
		const echo = makeEchoTool(executions);
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const proxyResponse = (events: unknown[]) =>
			new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						const encoder = new TextEncoder();
						for (const event of events) {
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
						}
						controller.enqueue(encoder.encode("data: [DONE]\n\n"));
						controller.close();
					},
				}),
				{ headers: { "content-type": "text/event-stream" } },
			);
		let requestCount = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requestCount += 1;
				if (requestCount === 1) {
					return proxyResponse([
						{ type: "start" },
						{ type: "toolcall_start", contentIndex: 0, id: "tc-proxy", toolName: "_i" },
						{
							type: "toolcall_delta",
							contentIndex: 0,
							delta: JSON.stringify({ _i: "Echo it", value: "hello" }),
						},
						{ type: "toolcall_end", contentIndex: 0 },
						{ type: "done", reason: "stop", usage },
					]);
				}
				return proxyResponse([
					{ type: "start" },
					{ type: "text_start", contentIndex: 0 },
					{ type: "text_delta", contentIndex: 0, delta: "done" },
					{ type: "text_end", contentIndex: 0 },
					{ type: "done", reason: "stop", usage },
				]);
			},
			{ preconnect: originalFetch.preconnect },
		);
		const streamFn: StreamFn = (model, context, options) =>
			streamProxy(model as Model, context, {
				...options,
				proxyUrl: "https://proxy.example",
				authToken: "token",
			});
		const model = makeOpenAICompletionsModel("auto");
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [echo] },
			{ model, convertToLlm: identityConverter, apiKey: "test-key" },
			undefined,
			streamFn,
		);
		for await (const _event of stream) {
		}

		expect(executions).toEqual(["hello"]);
	});

	it("preserves a configured _i tool call when a custom stream never reports submitted payload tools", async () => {
		const executions: string[] = [];
		const underscoreTool = makeLabelledEchoTool("_i", executions);
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tc-opaque", name: "_i", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});
		const opaqueStreamFn: StreamFn = (providerModel, providerContext, options) => {
			const { onPayloadObserved: _ignored, ...opaqueOptions } = options ?? {};
			return mock.stream(providerModel, providerContext, opaqueOptions);
		};
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [underscoreTool] },
			{ model: mock, convertToLlm: identityConverter },
			undefined,
			opaqueStreamFn,
		);
		await Array.fromAsync(stream);

		expect(executions).toEqual(["_i"]);
	});

	it("dispatches a legitimately offered tool literally named _i", async () => {
		const executions: string[] = [];
		const underscoreTool = makeLabelledEchoTool("_i", executions);
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "tc-underscore", name: "_i", arguments: { value: "hello" } }] },
				{ content: ["done"] },
			],
		});
		const stream = agentLoop(
			[createUserMessage("do the thing")],
			{ systemPrompt: [""], messages: [], tools: [underscoreTool] },
			{ model: mock, convertToLlm: identityConverter },
			undefined,
			mock.stream,
		);
		for await (const _event of stream) {
		}

		expect(executions).toEqual(["_i"]);
	});
});
