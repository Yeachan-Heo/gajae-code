import { describe, expect, it } from "bun:test";
import { Effort, supportsAnthropicOnDemandCompaction } from "../src/model-thinking";
import { ANTHROPIC_COMPACTION_BETA, streamAnthropic } from "../src/providers/anthropic";
import { completeSimple } from "../src/stream";
import type { AssistantMessage, Context, FetchImpl, Model, ToolResultMessage } from "../src/types";

// A non-first-party host keeps the request body uncompressed, so it can be inspected directly.
const model: Model<"anthropic-messages"> = {
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://gateway.example.test",
	reasoning: true,
	thinking: { mode: "anthropic-adaptive", minLevel: Effort.Minimal, maxLevel: Effort.Max },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
};

const assistantTurn: AssistantMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "Read alpha.cfg first; it is the older file.", thinkingSignature: "sig-alpha" },
		{ type: "text", text: "Checking." },
		{ type: "toolCall", id: "toolu_1", name: "read_file", arguments: { path: "alpha.cfg" } },
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-opus-5-5",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "toolUse",
	timestamp: 1,
};

const toolResult: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "toolu_1",
	toolName: "read_file",
	content: [{ type: "text", text: "max_retries = 5" }],
	isError: false,
	timestamp: 2,
};

const context: Context = {
	systemPrompt: ["Live system prompt."],
	messages: [{ role: "user", content: "Find the retry policy.", timestamp: 0 }, assistantTurn, toolResult],
	tools: [
		{
			name: "read_file",
			description: "Read a file.",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		},
	],
};

function sse(events: Array<Record<string, unknown>>): Response {
	const body = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const messageStart = {
	type: "message_start",
	message: {
		id: "msg_compaction",
		usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
	},
};

function compactionResponse(summary: string): Response {
	return sse([
		messageStart,
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "compaction", content: summary, signature: "sig" },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: "compaction" },
			usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
		},
		{ type: "message_stop" },
	]);
}

function textResponse(text: string): Response {
	return sse([
		messageStart,
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
}

interface Captured {
	body: Record<string, unknown>;
	beta: string;
}

function capturingFetch(respond: () => Response): { fetch: FetchImpl; calls: Captured[] } {
	const calls: Captured[] = [];
	const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
		calls.push({
			body: JSON.parse(String(init?.body)) as Record<string, unknown>,
			beta: new Headers(init?.headers).get("anthropic-beta") ?? "",
		});
		return respond();
	}) as FetchImpl;
	return { fetch: fetchImpl, calls };
}

describe("Anthropic on-demand compaction request", () => {
	it("sends the compaction parameter and beta header with the native history unchanged", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Summary text."));

		await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			thinkingEnabled: true,
			toolChoice: "any",
			stopSequences: ["STOP"],
			compaction: { type: "summarize", instructions: "Summarize the session." },
		}).result();

		expect(calls).toHaveLength(1);
		const [{ body, beta }] = calls;
		expect(body.compaction).toEqual({ type: "summarize", instructions: "Summarize the session." });
		expect(beta.split(",")).toContain(ANTHROPIC_COMPACTION_BETA);
		// The API rejects these on a compaction request.
		expect(body.tool_choice).toBeUndefined();
		expect(body.stop_sequences).toBeUndefined();
		const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		expect(messages[1].content[0]).toEqual({
			type: "thinking",
			thinking: "Read alpha.cfg first; it is the older file.",
			signature: "sig-alpha",
		});
		expect(messages[1].content.some(block => block.type === "tool_use")).toBe(true);
		expect(messages[2].content[0]?.type).toBe("tool_result");
		expect(JSON.stringify(body.system)).toContain("Live system prompt.");
		expect((body.tools as Array<{ name: string }>).map(tool => tool.name)).toEqual(["read_file"]);
	});

	it("leaves ordinary requests without the compaction parameter or beta", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("hi"));

		await streamAnthropic(model, context, { apiKey: "test-key", fetch }).result();

		expect(calls).toHaveLength(1);
		expect("compaction" in calls[0].body).toBe(false);
		expect(calls[0].beta.split(",")).not.toContain(ANTHROPIC_COMPACTION_BETA);
	});

	it("returns the compaction block text as the response with stop_reason compaction mapped to stop", async () => {
		const { fetch } = capturingFetch(() => compactionResponse("## Goal\nFind the retry policy."));

		const message = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			compaction: { type: "summarize" },
		}).result();

		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "## Goal\nFind the retry policy." }]);
	});

	it("routes anthropicCompaction from completeSimple to the Anthropic request", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Routed summary."));

		const message = await completeSimple(model, context, {
			apiKey: "test-key",
			fetch,
			reasoning: Effort.High,
			anthropicCompaction: { type: "summarize", instructions: "Summarize." },
		});

		expect(calls[0]?.body.compaction).toEqual({ type: "summarize", instructions: "Summarize." });
		expect(message.content).toEqual([{ type: "text", text: "Routed summary." }]);
	});
});

describe("supportsAnthropicOnDemandCompaction", () => {
	it.each([
		"claude-opus-5-5",
		"claude-opus-4-6",
		"claude-sonnet-4-6",
		"claude-sonnet-5",
		"claude-haiku-5-5",
		"claude-fable-5-1",
		"claude-mythos-preview",
		"us.anthropic/claude-opus-4-8",
	])("accepts documented model %s", id => {
		expect(supportsAnthropicOnDemandCompaction(id)).toBe(true);
	});

	it.each([
		"claude-opus-4-5",
		"claude-sonnet-4-5",
		"claude-haiku-4-5",
		"claude-haiku-5",
		"gpt-5.5",
	])("rejects undocumented model %s", id => {
		expect(supportsAnthropicOnDemandCompaction(id)).toBe(false);
	});
});
