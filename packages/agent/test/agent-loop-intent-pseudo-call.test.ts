import { describe, expect, it } from "bun:test";
import { agentLoop } from "@gajae-code/agent-core/agent-loop";
import type { AgentContext, AgentLoopConfig, AgentTool } from "@gajae-code/agent-core/types";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import * as z from "zod/v4";
import { createUserMessage, identityConverter } from "./helpers";

type EchoSchema = z.ZodObject<{ value: z.ZodString }>;
type EchoTool = AgentTool<EchoSchema, { value: string }>;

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

async function collectToolResults(
	responses: Array<{ content: unknown[] }>,
	options: { intentTracing?: boolean } = {},
): Promise<{ results: Array<{ isError?: boolean; text: string }>; executions: string[] }> {
	const executions: string[] = [];
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: [makeEchoTool(executions)] };
	const mock = createMockModel({ responses: responses as never });
	const config: AgentLoopConfig = {
		model: mock,
		convertToLlm: identityConverter,
		...(options.intentTracing === undefined ? {} : { intentTracing: options.intentTracing }),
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
});
