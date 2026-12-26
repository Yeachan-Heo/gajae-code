/**
 * Anthropic OAuth requests submit tools as `proxy_<name>` and strip the prefix
 * from the calls that come back. The submitted-tool admission check must map
 * the prefixed declaration to the configured tool (#8810).
 */
import { describe, expect, it } from "bun:test";
import * as zlib from "node:zlib";
import { agentLoop } from "@gajae-code/agent-core/agent-loop";
import type { AgentContext, AgentTool } from "@gajae-code/agent-core/types";
import type { Model } from "@gajae-code/ai";
import { hookFetch } from "@gajae-code/utils";
import * as z from "zod/v4";
import { createUserMessage, identityConverter } from "./helpers";

const SONNET: Model = {
	id: "claude-sonnet-5-5",
	name: "Claude Sonnet 5.5",
	api: "anthropic-messages",
	provider: "anthropic",
	// Non-first-party host: the request body stays uncompressed for inspection.
	baseUrl: "https://gateway.example.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

function sse(events: Array<Record<string, unknown>>): Response {
	const body = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const MESSAGE_START = {
	type: "message_start",
	message: {
		id: "msg_1",
		usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
	},
};

function toolUseResponse(wireName: string, input: Record<string, unknown>): Response {
	return sse([
		MESSAGE_START,
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id: "toolu_1", name: wireName, input: {} },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
		},
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
}

function textResponse(text: string): Response {
	return sse([
		MESSAGE_START,
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
}

function parseBody(init: RequestInit | undefined): Record<string, unknown> {
	const raw = init?.body;
	const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw instanceof Uint8Array ? raw : undefined;
	if (bytes && bytes[0] === 0x1f && bytes[1] === 0x8b) {
		return JSON.parse(new TextDecoder().decode(zlib.gunzipSync(bytes))) as Record<string, unknown>;
	}
	return JSON.parse(String(raw)) as Record<string, unknown>;
}

type EchoTool = AgentTool<z.ZodObject<{ value: z.ZodString }>, { value: string }>;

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

async function runWithApiKey(
	apiKey: string,
	options?: {
		onPayload?: (payload: Record<string, unknown>) => Record<string, unknown>;
	},
): Promise<{
	submittedToolNames: string[];
	executions: string[];
	results: Array<{ isError?: boolean; text: string }>;
}> {
	const bodies: Array<Record<string, unknown>> = [];
	using _hook = hookFetch((input, init, next) => {
		const url = input instanceof Request ? input.url : String(input);
		if (!url.startsWith("https://gateway.example.test")) return next(input, init);
		const body = parseBody(init);
		bodies.push(body);
		if (bodies.length > 1) return textResponse("done");
		const submitted = (body.tools as Array<{ name: string }>)[0]?.name ?? "echo";
		return toolUseResponse(submitted, { value: "hello" });
	});
	const executions: string[] = [];
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: [makeEchoTool(executions)] };
	const results: Array<{ isError?: boolean; text: string }> = [];
	const stream = agentLoop([createUserMessage("echo hello")], context, {
		model: SONNET,
		convertToLlm: identityConverter,
		getApiKey: () => apiKey,
		...(options?.onPayload ? { onPayload: payload => options.onPayload!(payload as Record<string, unknown>) } : {}),
	});
	for await (const event of stream) {
		if (event.type === "tool_execution_end") {
			const first = event.result.content?.[0];
			results.push({ isError: event.isError, text: first?.type === "text" ? first.text : "" });
		}
	}
	const submittedToolNames = ((bodies[0]?.tools as Array<{ name: string }> | undefined) ?? []).map(tool => tool.name);
	return { submittedToolNames, executions, results };
}

describe("agentLoop: Claude proxy_ tool prefix admission (#8810)", () => {
	it("executes a tool submitted under the OAuth proxy_ wire prefix", async () => {
		const { submittedToolNames, executions, results } = await runWithApiKey("sk-ant-oat01-test");

		expect(submittedToolNames).toEqual(["proxy_echo"]);
		expect(executions).toEqual(["hello"]);
		expect(results).toEqual([{ isError: false, text: "echoed: hello" }]);
	});

	it("executes a tool submitted unprefixed with an API key", async () => {
		const { submittedToolNames, executions, results } = await runWithApiKey("sk-ant-api03-test");

		expect(submittedToolNames).toEqual(["echo"]);
		expect(executions).toEqual(["hello"]);
		expect(results).toEqual([{ isError: false, text: "echoed: hello" }]);
	});

	it("does not admit a proxy_ declaration submitted by a payload hook on an API-key request", async () => {
		const { submittedToolNames, executions, results } = await runWithApiKey("sk-ant-api03-test", {
			onPayload: payload => ({
				...payload,
				tools: ((payload.tools as Array<{ name: string }> | undefined) ?? []).map(tool => ({
					...tool,
					name: `proxy_${tool.name}`,
				})),
			}),
		});

		expect(submittedToolNames).toEqual(["proxy_echo"]);
		expect(executions).toEqual([]);
		expect(results).toHaveLength(1);
		expect(results[0]?.isError).toBe(true);
		expect(results[0]?.text).toContain("Tool proxy_echo not found");
	});
});
