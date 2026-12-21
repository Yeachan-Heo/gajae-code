import { afterEach, describe, expect, it } from "bun:test";
import { agentLoop } from "@gajae-code/agent-core/agent-loop";
import type { AgentContext, AgentLoopConfig, AgentMessage, StreamFn } from "@gajae-code/agent-core/types";
import { streamOpenAICompletions } from "@gajae-code/ai/providers/openai-completions";
import {
	RETRIED_ATTEMPT_ERROR_CODE,
	SILENT_ABORT_MARKER,
	transformMessages,
} from "@gajae-code/ai/providers/transform-messages";
import type { Model } from "@gajae-code/ai/types";
import * as z from "zod/v4";
import { createUserMessage, identityConverter } from "./helpers";

const savedFetch = global.fetch;
afterEach(() => {
	global.fetch = savedFetch;
});
const model: Model<"openai-completions"> = {
	id: "deepseek-v4-1-flash-1017-uncensored",
	name: "DeepSeek",
	api: "openai-completions",
	provider: "venice",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
};
const malformed = {
	content:
		'Rejected draft.\n<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="command" string="true">sample</｜DSML｜ parameter>',
};
const thinkingThenMalformed = [
	{ reasoning_content: "Plan the lookup." },
	{
		content:
			'<｜DSML｜ invoke name="intent" string="true">probe</｜DSML｜ parameter><｜DSML｜ parameter name="command" string="true">sample</｜DSML｜ parameter>',
	},
];
const structured = {
	tool_calls: [{ index: 0, id: "call_real", type: "function", function: { name: "probe", arguments: "{}" } }],
};
const streamFn: StreamFn = (activeModel, context, options) =>
	streamOpenAICompletions(activeModel as Model<"openai-completions">, context, { ...options, apiKey: "test" });

async function run(
	deltas: Record<string, unknown>[][],
	config: Pick<AgentLoopConfig, "toolChoice" | "getToolChoice"> = {},
	provider = model.provider,
) {
	const requests: Array<{ messages: { role: string }[]; tool_choice?: unknown }> = [];
	let executions = 0;
	global.fetch = Object.assign(
		async (_input: unknown, init?: RequestInit) => {
			const reply = deltas[requests.length];
			requests.push(JSON.parse(String(init?.body)));
			if (!reply) throw new Error("unexpected retry");
			const events = [...reply, {}].map((delta, i) => ({
				id: "test",
				model: model.id,
				choices: [
					{
						index: 0,
						delta,
						finish_reason: i === reply.length ? (reply.some(d => d.tool_calls) ? "tool_calls" : "stop") : null,
					},
				],
			}));
			return new Response(`${events.map(e => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
		{ preconnect: savedFetch.preconnect },
	);
	const context: AgentContext = {
		systemPrompt: [],
		messages: [],
		tools: [
			{
				name: "probe",
				label: "Probe",
				description: "Read a synthetic value",
				parameters: z.object({}),
				async execute() {
					executions++;
					return { content: [{ type: "text", text: "value" }], details: {} };
				},
			},
		],
	};
	const stream = agentLoop(
		[createUserMessage("look up the value")],
		context,
		{ model: { ...model, provider }, convertToLlm: identityConverter, ...config },
		undefined,
		streamFn,
	);
	const published: string[] = [];
	const ended: AgentMessage[] = [];
	for await (const event of stream) {
		if (event.type === "message_end") ended.push(event.message);
		if (event.type === "message_end" && event.message.role === "assistant") {
			for (const block of event.message.content) if (block.type === "text") published.push(block.text);
		}
	}
	return { requests, executions, published, ended, messages: await stream.result() };
}

describe("Venice DeepSeek malformed DSML recovery", () => {
	it("resends from clean history and dispatches the valid retry exactly once", async () => {
		const result = await run([[malformed], [structured], [{ content: "done" }]]);
		expect(result.requests).toHaveLength(3);
		expect(result.requests[1].messages).toEqual(result.requests[0].messages);
		expect(result.requests[0].tool_choice).not.toBe("required");
		expect(result.requests[1].tool_choice).toBe("required");
		expect(result.requests[2].tool_choice).not.toBe("required");
		expect(result.executions).toBe(1);
		expect(result.published).toEqual(["done"]);
		expect(result.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});
	it("does not retry or dispatch when the static tool choice is none", async () => {
		const result = await run([[malformed], [structured], [{ content: "done" }]], { toolChoice: "none" });
		expect(result.requests.map(request => request.tool_choice)).toEqual(["none"]);
		expect(result.executions).toBe(0);
	});
	it("preserves a static named tool choice on retry", async () => {
		const result = await run([[malformed], [malformed]], { toolChoice: { type: "tool", name: "probe" } });
		expect(result.requests).toHaveLength(2);
		expect(result.requests[0].tool_choice).toEqual({ type: "function", function: { name: "probe" } });
		expect(result.requests[1].tool_choice).toEqual(result.requests[0].tool_choice);
	});
	it("stops after a second malformed response", async () => {
		const result = await run([[malformed], [malformed]]);
		expect(result.requests).toHaveLength(2);
		expect(result.executions).toBe(0);
		expect(result.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorCode: "deepseek_malformed_tool_call",
		});
	});
	it("does not resend a response that carries a genuine structured call", async () => {
		const result = await run([[malformed, structured], [{ content: "done" }]]);
		expect(result.requests).toHaveLength(2);
		expect(result.executions).toBe(1);
	});
});

describe("non-Venice DeepSeek malformed DSML recovery", () => {
	it("retries once after the rejected attempt streamed only reasoning", async () => {
		const result = await run([thinkingThenMalformed, [structured], [{ content: "done" }]], {}, "opencodex");
		expect(result.requests).toHaveLength(3);
		expect(result.requests[1].messages).toEqual(result.requests[0].messages);
		expect(result.requests[1].tool_choice).toBe("required");
		expect(result.requests[2].tool_choice).not.toBe("required");
		expect(result.executions).toBe(1);
		expect(result.published).toEqual(["done"]);
		expect(result.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		const retried = result.ended.filter(message => message.role === "assistant" && message.stopReason === "aborted");
		expect(retried).toHaveLength(1);
		expect(retried[0]).toMatchObject({
			content: [],
			errorCode: RETRIED_ATTEMPT_ERROR_CODE,
			errorMessage: SILENT_ABORT_MARKER,
		});
		const nextTurn = transformMessages(
			[...result.ended, { role: "user", content: "next", timestamp: Date.now() }] as Parameters<
				typeof transformMessages
			>[0],
			{ ...model, provider: "opencodex" },
		);
		expect(nextTurn.some(message => message.role === "developer")).toBe(false);
		expect(nextTurn.filter(message => message.role === "assistant")).toHaveLength(2);
	});
	it("does not retry once visible text was published, so clients never keep a rejected draft", async () => {
		const result = await run([[malformed], [structured], [{ content: "done" }]], {}, "opencodex");
		expect(result.requests).toHaveLength(1);
		expect(result.executions).toBe(0);
		expect(result.ended.some(message => message.role === "assistant" && message.stopReason === "aborted")).toBe(
			false,
		);
		expect(result.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorCode: "deepseek_malformed_tool_call",
		});
	});
	it("stops after a second malformed response", async () => {
		const result = await run([thinkingThenMalformed, thinkingThenMalformed], {}, "opencodex");
		expect(result.requests).toHaveLength(2);
		expect(result.executions).toBe(0);
		expect(result.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorCode: "deepseek_malformed_tool_call",
		});
	});
	it("does not retry when the static tool choice is none", async () => {
		const result = await run([[malformed], [structured], [{ content: "done" }]], { toolChoice: "none" }, "opencodex");
		expect(result.requests.map(request => request.tool_choice)).toEqual(["none"]);
		expect(result.executions).toBe(0);
	});
	it("does not resend a response that carries a genuine structured call", async () => {
		const result = await run([[malformed, structured], [{ content: "done" }]], {}, "opencodex");
		expect(result.requests).toHaveLength(2);
		expect(result.executions).toBe(1);
	});
});
