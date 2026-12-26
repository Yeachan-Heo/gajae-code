import { expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { agentLoop } from "@gajae-code/agent-core/agent-loop";
import type { AgentTool } from "@gajae-code/agent-core/types";
import { streamAnthropic } from "@gajae-code/ai/providers/anthropic";
import type { Model } from "@gajae-code/ai/types";
import * as z from "zod/v4";
import { createUserMessage, identityConverter } from "./helpers";

const model: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 128,
};

function response(toolNames: string[]) {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_test",
				type: "message",
				role: "assistant",
				model: model.id,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
		...toolNames.flatMap((name, index) => [
			{
				type: "content_block_start",
				index,
				content_block: { type: "tool_use", id: `toolu_test_${index}`, name, input: {} },
			},
			{ type: "content_block_stop", index },
		]),
		...(toolNames.length === 0
			? [
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "Done." } },
					{ type: "content_block_stop", index: 0 },
				]
			: []),
		{
			type: "message_delta",
			delta: { stop_reason: toolNames.length ? "tool_use" : "end_turn" },
			usage: { output_tokens: 1 },
		},
		{ type: "message_stop" },
	];
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

interface RequestBody {
	tools?: { name: string }[];
	tool_choice?: { type: string; name?: string };
}

async function run({
	oauth = true,
	calls,
	alias,
	editRequest,
}: {
	oauth?: boolean;
	calls: string[];
	alias?: string;
	editRequest?: (payload: RequestBody) => RequestBody;
}) {
	const executed: string[] = [];
	const observed: RequestBody[] = [];
	const requests: RequestBody[] = [];
	const failures: string[] = [];
	const tools: AgentTool[] = ["bash", "read", "find", "proxy_read"].map(name => ({
		name,
		label: name,
		description: name,
		parameters: z.object({}),
		...(name === "find" && alias ? { customWireName: alias } : {}),
		execute: async () => {
			executed.push(name);
			return { content: [{ type: "text", text: "fixture result" }], details: {} };
		},
	}));
	const fetch = Object.assign(
		async (_input: string | Request | URL, init?: RequestInit) => {
			const body = await new Response(init?.body).bytes();
			const encoded = new Headers(init?.headers).get("content-encoding") === "gzip";
			const payload: RequestBody = JSON.parse(new TextDecoder().decode(encoded ? gunzipSync(body) : body));
			requests.push(payload);
			return response(requests.length === 1 ? calls.map(name => (oauth ? `proxy_${name}` : name)) : []);
		},
		{ preconnect: globalThis.fetch.preconnect },
	);
	const stream = agentLoop(
		[createUserMessage("Use a fixture tool")],
		{ systemPrompt: ["Test tool dispatch"], messages: [], tools },
		{
			model,
			apiKey: oauth ? "sk-ant-oat01-fixture" : "sk-ant-api03-fixture",
			convertToLlm: identityConverter,
			onPayload: payload => (requests.length === 0 && editRequest ? editRequest(payload as RequestBody) : undefined),
		},
		undefined,
		(_model, context, options) =>
			streamAnthropic(model, context, {
				...options,
				fetch,
				requestMaxRetries: 0,
				onPayloadObserved(payload, ...rest) {
					observed.push(structuredClone(payload as RequestBody));
					options?.onPayloadObserved?.(payload, ...rest);
				},
			}),
	);
	for await (const event of stream) {
		if (event.type === "tool_execution_end" && event.isError) {
			const content = event.result.content[0];
			if (content?.type !== "text") throw new Error("Expected a text tool error");
			failures.push(content.text);
		}
	}
	const messages = await stream.result();
	const last = messages.at(-1);
	if (last?.role === "assistant" && last.errorMessage) throw new Error(last.errorMessage);
	expect(observed[0]?.tools?.map(tool => tool.name)).toEqual(requests[0]?.tools?.map(tool => tool.name));
	expect(observed[0]?.tool_choice).toEqual(requests[0]?.tool_choice);
	return { executed, requests, failures };
}

test("OAuth calls dispatch using local names while the HTTP request retains the wire names", async () => {
	const { executed, requests, failures } = await run({ calls: ["bash", "read", "find", "proxy_read"] });
	expect(requests[0].tools?.map(tool => tool.name)).toEqual([
		"proxy_bash",
		"proxy_read",
		"proxy_find",
		"proxy_proxy_read",
	]);
	expect(executed.toSorted()).toEqual(["bash", "find", "proxy_read", "read"]);
	expect(failures).toEqual([]);
});

test("OAuth admission still rejects a tool removed by the request hook", async () => {
	const { executed, requests, failures } = await run({
		calls: ["bash", "proxy_read"],
		editRequest: payload => ({ ...payload, tools: payload.tools?.filter(tool => tool.name !== "proxy_proxy_read") }),
	});
	expect(requests[0].tools?.map(tool => tool.name)).not.toContain("proxy_proxy_read");
	expect(executed).toEqual(["bash"]);
	expect(failures).toEqual([expect.stringContaining('Tool call "proxy_read" was not admitted')]);
});

test("OAuth admission treats an omitted tool list as empty", async () => {
	const { executed, requests, failures } = await run({
		calls: ["bash"],
		editRequest: ({ tools: _tools, ...payload }) => payload,
	});
	expect(requests[0].tools).toBeUndefined();
	expect(executed).toEqual([]);
	expect(failures).toEqual([expect.stringContaining('Tool call "bash" was not admitted')]);
});

test("OAuth named tool choice only admits the named tool", async () => {
	const { executed, requests, failures } = await run({
		calls: ["bash", "read"],
		editRequest: payload => ({ ...payload, tool_choice: { type: "tool", name: "proxy_read" } }),
	});
	expect(requests[0].tool_choice).toMatchObject({ type: "tool", name: "proxy_read" });
	expect(executed).toEqual(["read"]);
	expect(failures).toEqual([expect.stringContaining('toolChoice requires "read"')]);
});

test("API-key requests preserve literal tool names", async () => {
	const { executed, requests, failures } = await run({ oauth: false, calls: ["proxy_read"] });
	expect(requests[0].tools?.map(tool => tool.name)).toContain("proxy_read");
	expect(executed).toEqual(["proxy_read"]);
	expect(failures).toEqual([]);
});

test("OAuth dispatches a canonical name even when another tool uses it as a custom wire alias", async () => {
	const { executed, failures } = await run({ calls: ["read"], alias: "read" });
	expect(executed).toEqual(["read"]);
	expect(failures).toEqual([]);
});

test("OAuth honors a disabled tool choice", async () => {
	const { executed, failures } = await run({
		calls: ["bash"],
		editRequest: payload => ({ ...payload, tool_choice: { type: "none" } }),
	});
	expect(executed).toEqual([]);
	expect(failures).toEqual([expect.stringContaining("disabled")]);
});
