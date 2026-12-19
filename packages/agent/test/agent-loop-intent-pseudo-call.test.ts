import { describe, expect, it } from "bun:test";
import { agentLoop } from "@gajae-code/agent-core/agent-loop";
import type { AgentContext, AgentLoopConfig, AgentTool } from "@gajae-code/agent-core/types";
import type { AssistantMessage } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import * as z from "zod/v4";
import { createUserMessage, identityConverter } from "./helpers";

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
		expect(results[0].text).toContain("Tool name missing; `_i` is a parameter, not a tool.");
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
				async (_context, options) => {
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
		expect(results[0].text).toContain("Tool name missing; `_i` is a parameter, not a tool.");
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
			] as never,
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
				] as never,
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
