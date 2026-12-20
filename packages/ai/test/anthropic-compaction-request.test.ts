import { describe, expect, it } from "bun:test";
import * as zlib from "node:zlib";
import { Anthropic } from "@anthropic-ai/sdk";
import { Effort, supportsAnthropicOnDemandCompaction } from "../src/model-thinking";
import { ANTHROPIC_COMPACTION_BETA, streamAnthropic } from "../src/providers/anthropic";
import { completeSimple } from "../src/stream";
import type {
	AnthropicCompactionPayload,
	AssistantMessage,
	Context,
	FetchImpl,
	Message,
	Model,
	ProviderSessionState,
	ToolResultMessage,
} from "../src/types";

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

const firstPartyModel: Model<"anthropic-messages"> = {
	...model,
	baseUrl: "https://api.anthropic.com",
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

function parseCapturedBody(init: RequestInit | undefined): Record<string, unknown> {
	const raw = init?.body;
	const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw instanceof Uint8Array ? raw : undefined;
	if (bytes && bytes[0] === 0x1f && bytes[1] === 0x8b) {
		return JSON.parse(new TextDecoder().decode(zlib.gunzipSync(bytes))) as Record<string, unknown>;
	}
	return JSON.parse(String(raw)) as Record<string, unknown>;
}

function capturingFetch(respond: () => Response): { fetch: FetchImpl; calls: Captured[] } {
	const calls: Captured[] = [];
	const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
		calls.push({
			body: parseCapturedBody(init),
			beta: new Headers(init?.headers).get("anthropic-beta") ?? "",
		});
		return respond();
	}) as FetchImpl;
	return { fetch: fetchImpl, calls };
}
function capturingFetchByCall(respond: (call: Captured, index: number) => Response): {
	fetch: FetchImpl;
	calls: Captured[];
} {
	const calls: Captured[] = [];
	const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
		const call = {
			body: parseCapturedBody(init),
			beta: new Headers(init?.headers).get("anthropic-beta") ?? "",
		};
		calls.push(call);
		return respond(call, calls.length - 1);
	}) as FetchImpl;
	return { fetch: fetchImpl, calls };
}

/** 400 shape Anthropic sends when a replayed thinking signature fails the prefix check. */
function signatureRejection(): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: "messages.1.content.0: Invalid `signature` in `thinking` block",
			},
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

function replayedThinkingTypes(body: Record<string, unknown>): string[] {
	const messages = (body.messages as Array<{ content?: unknown }> | undefined) ?? [];
	return messages.flatMap(message =>
		Array.isArray(message.content)
			? (message.content as Array<{ type?: string }>)
					.map(block => block.type ?? "")
					.filter(type => type === "thinking" || type === "redacted_thinking")
			: [],
	);
}
/** 400 shape Anthropic sends when the latest assistant turn comes back without a thinking block it produced. */
function mutationRejection(): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: "invalid_request_error",
				message:
					"messages.3.content.0: `thinking` block in the latest assistant message cannot be modified. These blocks must remain as in the original response.",
			},
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

const assistantTextTurn: AssistantMessage = {
	...assistantTurn,
	content: [
		{ type: "thinking", thinking: "The retry policy lives in alpha.cfg.", thinkingSignature: "sig-final" },
		{ type: "text", text: "alpha.cfg sets max_retries = 5." },
	],
	stopReason: "stop",
};
// Latest turn whose thinking arrived as a bare start/stop pair: empty and
// unsigned in history, so the block cannot go back on the wire.
const unsignedFinalTurn: AssistantMessage = {
	...assistantTurn,
	content: [
		{ type: "thinking", thinking: "" },
		{ type: "text", text: "alpha.cfg sets max_retries = 5." },
	],
	stopReason: "stop",
};

// Signed thinking earlier in the history, unreplayable thinking on the last turn.
const unreplayableFinalContext: Context = {
	...context,
	messages: [...context.messages, assistantTextTurn, unsignedFinalTurn],
};

describe("Anthropic on-demand compaction request", () => {
	for (const separator of ["", " "]) {
		it(`rejects signed thinking collapsed during ${separator ? "wire conversion" : "history normalization"}`, async () => {
			const { fetch, calls } = capturingFetch(() => compactionResponse("Incomplete summary."));
			const turn: AssistantMessage = {
				...assistantTextTurn,
				content: [
					{ type: "thinking", thinking: "First decision", thinkingSignature: "sig-first" },
					...(separator ? [{ type: "text" as const, text: separator }] : []),
					...assistantTextTurn.content,
				],
			};
			const result = await streamAnthropic(
				model,
				{ ...context, messages: [...context.messages, turn] },
				{
					apiKey: "test-key",
					fetch,
					compaction: { type: "summarize" },
				},
			).result();

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("dropped signed thinking");
			expect(calls).toHaveLength(0);
		});
	}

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
		// Client defaults stay on the wire: the compaction beta is added there
		// once, and a request-level header must not replace them.
		expect(beta.split(",").filter(value => value === ANTHROPIC_COMPACTION_BETA)).toHaveLength(1);
		expect(beta.split(",")).toContain("context-management-2025-06-27");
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

	it("maps billed compaction iteration usage into usage and cost", async () => {
		const costedModel: Model<"anthropic-messages"> = {
			...model,
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		};
		const { fetch } = capturingFetch(() =>
			sse([
				messageStart,
				{
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "compaction",
						content: "## Goal\nFind the retry policy.",
						signature: "sig",
					},
				},
				{ type: "content_block_stop", index: 0 },
				{
					type: "message_delta",
					delta: { stop_reason: "compaction" },
					usage: {
						input_tokens: 0,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
						iterations: [
							{
								type: "compaction",
								input_tokens: 144,
								output_tokens: 276,
								cache_read_input_tokens: 1_000,
								cache_creation_input_tokens: 200,
								cache_creation: { ephemeral_5m_input_tokens: 150, ephemeral_1h_input_tokens: 50 },
							},
							{
								type: "compaction",
								input_tokens: 56,
								output_tokens: 24,
								cache_read_input_tokens: 0,
								cache_creation_input_tokens: 0,
								cache_creation: null,
							},
						],
					},
				},
				{ type: "message_stop" },
			]),
		);

		const message = await streamAnthropic(costedModel, context, {
			apiKey: "test-key",
			fetch,
			compaction: { type: "summarize" },
		}).result();

		expect(message.compaction).toBe(true);
		expect(message.usage.input).toBe(200);
		expect(message.usage.output).toBe(300);
		expect(message.usage.cacheRead).toBe(1_000);
		expect(message.usage.cacheWrite).toBe(200);
		expect(message.usage.totalTokens).toBe(1_700);
		expect(message.usage.cttl).toEqual({ ephemeral5m: 150, ephemeral1h: 50 });
		expect(message.usage.cost.input).toBeCloseTo((3 / 1_000_000) * 200, 12);
		expect(message.usage.cost.output).toBeCloseTo((15 / 1_000_000) * 300, 12);
		expect(message.usage.cost.cacheRead).toBeCloseTo((0.3 / 1_000_000) * 1_000, 12);
		expect(message.usage.cost.cacheWrite).toBeCloseTo((3.75 / 1_000_000) * 200, 12);
		expect(message.usage.cost.total).toBeCloseTo(
			(3 / 1_000_000) * 200 + (15 / 1_000_000) * 300 + (0.3 / 1_000_000) * 1_000 + (3.75 / 1_000_000) * 200,
			12,
		);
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

	it("flags the response as compaction when the compaction block streams", async () => {
		const { fetch } = capturingFetch(() =>
			sse([
				messageStart,
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "compaction", content: "Block summary.", signature: "sig" },
				},
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			]),
		);

		const message = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			compaction: { type: "summarize" },
		}).result();

		// A streamed compaction block is proof on its own, even when a proxy
		// echoes a plain end_turn stop reason.
		expect(message.stopReason).toBe("stop");
		expect(message.compaction).toBe(true);
		expect(message.content).toEqual([{ type: "text", text: "Block summary." }]);
	});

	it("flags the response as compaction on the compaction stop reason alone", async () => {
		const { fetch } = capturingFetch(() =>
			sse([
				messageStart,
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Stop-reason summary." } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "compaction" }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			]),
		);

		const message = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			compaction: { type: "summarize" },
		}).result();

		expect(message.stopReason).toBe("stop");
		expect(message.compaction).toBe(true);
		expect(message.content).toEqual([{ type: "text", text: "Stop-reason summary." }]);
	});

	it("does not flag an ordinary response as compaction", async () => {
		const { fetch } = capturingFetch(() => textResponse("A plain answer."));

		const message = await streamAnthropic(model, context, { apiKey: "test-key", fetch }).result();

		expect(message.stopReason).toBe("stop");
		expect(message.compaction).toBeUndefined();
	});

	it("sends the compaction beta header per request for an injected client", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Injected summary."));
		const client = new Anthropic({ apiKey: "test-key", baseURL: firstPartyModel.baseUrl, fetch });

		const message = await streamAnthropic(model, context, {
			client,
			compaction: { type: "summarize", instructions: "Summarize." },
		}).result();

		// The injected-client branch skips the client-level beta setup, so the
		// beta must ride on the request options of `messages.create`.
		expect(calls).toHaveLength(1);
		expect(calls[0].beta.split(",")).toContain(ANTHROPIC_COMPACTION_BETA);
		expect(calls[0].body.compaction).toEqual({ type: "summarize", instructions: "Summarize." });
		expect(message.stopReason).toBe("stop");
		expect(message.compaction).toBe(true);
	});

	it("leaves an injected-client ordinary request without a beta header", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("plain"));
		const client = new Anthropic({ apiKey: "test-key", baseURL: firstPartyModel.baseUrl, fetch });

		await streamAnthropic(model, context, { client }).result();

		expect(calls).toHaveLength(1);
		expect(calls[0].beta).toBe("");
		expect("compaction" in calls[0].body).toBe(false);
	});

	it("merges the compaction beta with the injected client's own default betas", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Merged summary."));
		const client = new Anthropic({
			apiKey: "test-key",
			baseURL: model.baseUrl,
			fetch,
			defaultHeaders: { "anthropic-beta": "context-management-2025-06-27" },
		});

		const message = await streamAnthropic(model, context, {
			client,
			compaction: { type: "summarize", instructions: "Summarize." },
		}).result();

		// The SDK replaces same-name headers between header sources, so the
		// request-level header must carry the client's default betas too.
		expect(calls).toHaveLength(1);
		const betas = calls[0].beta.split(",").map(value => value.trim());
		expect(betas).toContain(ANTHROPIC_COMPACTION_BETA);
		expect(betas).toContain("context-management-2025-06-27");
		expect(betas.filter(value => value === ANTHROPIC_COMPACTION_BETA)).toHaveLength(1);
		expect(betas.filter(value => value === "context-management-2025-06-27")).toHaveLength(1);
		expect(calls[0].body.compaction).toEqual({ type: "summarize", instructions: "Summarize." });
		expect(message.stopReason).toBe("stop");
		expect(message.compaction).toBe(true);
	});

	it("merges default betas under a differently cased header name", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Case-insensitive summary."));
		const client = new Anthropic({
			apiKey: "test-key",
			baseURL: model.baseUrl,
			fetch,
			defaultHeaders: { "Anthropic-Beta": "context-management-2025-06-27" },
		});

		await streamAnthropic(model, context, {
			client,
			compaction: { type: "summarize" },
		}).result();

		const betas = calls[0].beta.split(",").map(value => value.trim());
		expect(betas).toContain(ANTHROPIC_COMPACTION_BETA);
		expect(betas).toContain("context-management-2025-06-27");
		expect(betas.filter(value => value === ANTHROPIC_COMPACTION_BETA)).toHaveLength(1);
	});

	it("preserves all repeated case-insensitive default beta array rows when adding compaction", async () => {
		const { fetch, calls } = capturingFetchByCall((_call, index) =>
			index === 0 ? textResponse("plain") : compactionResponse("Array-row summary."),
		);
		const defaultHeaders = [
			["anthropic-beta", "context-management-2025-06-27"],
			["X-Unrelated", "not-a-beta"],
			["Anthropic-Beta", "interleaved-thinking-2025-05-14"],
			["ANTHROPIC-BETA", "context-management-2025-06-27"],
		];
		const client = new Anthropic({ apiKey: "test-key", baseURL: model.baseUrl, fetch, defaultHeaders });

		// Exercise the pinned SDK's actual merge: repeated array rows append
		// within defaults, but a request-level value replaces that entire header.
		await streamAnthropic(model, context, { client }).result();
		const message = await streamAnthropic(model, context, {
			client,
			compaction: { type: "summarize" },
		}).result();

		expect(calls).toHaveLength(2);
		expect(calls[0].beta.split(",").map(value => value.trim())).toEqual([
			"context-management-2025-06-27",
			"interleaved-thinking-2025-05-14",
			"context-management-2025-06-27",
		]);
		const betas = calls[1].beta.split(",").map(value => value.trim());
		expect(betas).toHaveLength(3);
		expect(new Set(betas)).toEqual(
			new Set(["context-management-2025-06-27", "interleaved-thinking-2025-05-14", ANTHROPIC_COMPACTION_BETA]),
		);
		expect(calls[1].body.compaction).toEqual({ type: "summarize" });
		expect(message.stopReason).toBe("stop");
		expect(message.compaction).toBe(true);
	});

	it("preserves array-valued object defaults when adding the compaction beta", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Summary."));
		const defaults = ["context-management-2025-06-27", "interleaved-thinking-2025-05-14"];
		const client = new Anthropic({
			apiKey: "test-key",
			baseURL: model.baseUrl,
			fetch,
			defaultHeaders: { "Anthropic-Beta": defaults },
		});
		await streamAnthropic(model, context, { client, compaction: { type: "summarize" } }).result();
		expect(calls[0].beta.split(",").map(value => value.trim())).toEqual([...defaults, ANTHROPIC_COMPACTION_BETA]);
	});

	it("does not double the compaction beta already present in the client defaults", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Default-carried summary."));
		const client = new Anthropic({
			apiKey: "test-key",
			baseURL: model.baseUrl,
			fetch,
			defaultHeaders: { "anthropic-beta": `context-management-2025-06-27,${ANTHROPIC_COMPACTION_BETA}` },
		});

		await streamAnthropic(model, context, {
			client,
			compaction: { type: "summarize" },
		}).result();

		const betas = calls[0].beta.split(",").map(value => value.trim());
		expect(betas.filter(value => value === ANTHROPIC_COMPACTION_BETA)).toHaveLength(1);
		expect(betas).toContain("context-management-2025-06-27");
	});

	it("merges default betas given as a Headers instance", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Headers-instance summary."));
		const client = new Anthropic({
			apiKey: "test-key",
			baseURL: model.baseUrl,
			fetch,
			defaultHeaders: new Headers({ "anthropic-beta": "context-management-2025-06-27" }),
		});

		await streamAnthropic(model, context, {
			client,
			compaction: { type: "summarize" },
		}).result();

		const betas = calls[0].beta.split(",").map(value => value.trim());
		expect(betas).toContain(ANTHROPIC_COMPACTION_BETA);
		expect(betas).toContain("context-management-2025-06-27");
		expect(betas.filter(value => value === ANTHROPIC_COMPACTION_BETA)).toHaveLength(1);
	});
});

describe("Anthropic compaction request failure isolation", () => {
	it("surfaces the server rejection instead of stripping all thinking from a compaction request", async () => {
		// The latest assistant thinking is unreplayable (empty, unsigned) and earlier
		// turns carry signed thinking. A proactive all-thinking drop would hand the
		// summarizer a thinking-free conversation and let a compaction proof succeed;
		// instead the request must carry the surviving thinking and take the server's
		// rejection to the compaction caller, which falls back locally.
		const { fetch, calls } = capturingFetchByCall(call =>
			replayedThinkingTypes(call.body).length > 0
				? mutationRejection()
				: compactionResponse("Thinking-free summary."),
		);

		const message = await streamAnthropic(model, unreplayableFinalContext, {
			apiKey: "test-key",
			fetch,
			thinkingEnabled: true,
			compaction: { type: "summarize", instructions: "Summarize the session." },
		}).result();

		expect(message.stopReason).toBe("error");
		expect(message.errorStatus).toBe(400);
		expect(message.errorMessage).toContain("cannot be modified");
		expect(calls).toHaveLength(1);
		expect(replayedThinkingTypes(calls[0].body)).toHaveLength(2);
	});

	it("does not inherit the session's thinking replay repair scope on a compaction request", async () => {
		const providerSessionState = new Map<string, ProviderSessionState>();
		// An ordinary turn is repaired in place and records the session-wide scope.
		const ordinary = capturingFetchByCall((_call, index) =>
			index === 0 ? signatureRejection() : textResponse("repaired"),
		);
		const repaired = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch: ordinary.fetch,
			thinkingEnabled: true,
			providerSessionState,
		}).result();
		expect(repaired.stopReason).toBe("stop");
		expect(replayedThinkingTypes(ordinary.calls[1].body)).toHaveLength(0);

		// The compaction request on the same session must still carry its thinking:
		// the scope exists to keep ordinary turns sendable, not to pre-strip the
		// one request that exists to read that thinking.
		const compaction = capturingFetch(() => compactionResponse("Summary with thinking."));
		const message = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch: compaction.fetch,
			thinkingEnabled: true,
			providerSessionState,
			compaction: { type: "summarize", instructions: "Summarize the session." },
		}).result();

		expect(message.stopReason).toBe("stop");
		expect(compaction.calls).toHaveLength(1);
		expect(replayedThinkingTypes(compaction.calls[0].body)).toHaveLength(1);
	});

	it("still repairs an ordinary request whose latest assistant thinking is unreplayable", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("ok"));

		const message = await streamAnthropic(model, unreplayableFinalContext, {
			apiKey: "test-key",
			fetch,
			thinkingEnabled: true,
		}).result();

		// Ordinary requests keep the proactive first-build drop: the round trip it
		// saves is worth more there than the dropped blocks.
		expect(message.stopReason).toBe("stop");
		expect(calls).toHaveLength(1);
		expect(replayedThinkingTypes(calls[0].body)).toHaveLength(0);
	});

	it("surfaces a rejected thinking signature instead of silently repairing a compaction request", async () => {
		const { fetch, calls } = capturingFetchByCall((_call, index) =>
			index === 0 ? signatureRejection() : textResponse("repaired"),
		);

		const message = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			thinkingEnabled: true,
			compaction: { type: "summarize", instructions: "Summarize the session." },
		}).result();

		// The provider must not retry a compaction request without thinking: the
		// summarizer exists to read that thinking, so the rejection has to reach
		// the caller and send compaction to the local fallback.
		expect(message.stopReason).toBe("error");
		expect(message.errorStatus).toBe(400);
		expect(message.errorMessage).toContain("Invalid `signature` in `thinking` block");
		expect(calls).toHaveLength(1);
		expect(replayedThinkingTypes(calls[0].body)).toHaveLength(1);
	});

	it("still repairs an ordinary request whose thinking signatures are rejected", async () => {
		const { fetch, calls } = capturingFetchByCall((_call, index) =>
			index === 0 ? signatureRejection() : textResponse("recovered"),
		);

		const message = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			thinkingEnabled: true,
		}).result();

		expect(message.stopReason).toBe("stop");
		expect(calls).toHaveLength(2);
		expect(replayedThinkingTypes(calls[1].body)).toHaveLength(0);
	});

	it("does not append the trailing Continue. user turn to a compaction request", async () => {
		const assistantFinal: Context = { ...context, messages: [...context.messages, assistantTextTurn] };
		const { fetch, calls } = capturingFetch(() => compactionResponse("Summary text."));

		await streamAnthropic(model, assistantFinal, {
			apiKey: "test-key",
			fetch,
			compaction: { type: "summarize" },
		}).result();

		expect(calls).toHaveLength(1);
		const messages = calls[0].body.messages as Array<{ role: string }>;
		// The documented request may end on an assistant turn (only an unanswered
		// trailing tool call is rejected), and the summarizer must not read the
		// synthetic transport marker as a user reply.
		expect(messages.at(-1)?.role).toBe("assistant");
		expect(JSON.stringify(calls[0].body.messages)).not.toContain("Continue.");
	});

	it("keeps the session thinking replay intact after a managed compaction request is rejected", async () => {
		const { fetch, calls } = capturingFetchByCall(() => signatureRejection());
		const providerSessionState = new Map<string, ProviderSessionState>();

		const first = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			thinkingEnabled: true,
			fallbackManaged: true,
			providerSessionState,
			compaction: { type: "summarize", instructions: "Summarize the session." },
		}).result();
		expect(first.stopReason).toBe("error");
		expect(calls).toHaveLength(1);

		// The next managed attempt is an ordinary turn: a compaction rejection
		// must not record the session-wide repair that strips its thinking.
		const ordinary = capturingFetch(() => textResponse("ok"));
		const second = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch: ordinary.fetch,
			thinkingEnabled: true,
			fallbackManaged: true,
			providerSessionState,
		}).result();

		expect(second.stopReason).toBe("stop");
		expect(replayedThinkingTypes(ordinary.calls[0].body)).toHaveLength(1);
	});
});

describe("Anthropic signed compaction block preservation", () => {
	it("keeps the full signed compaction block on the response provider payload", async () => {
		const { fetch } = capturingFetch(() =>
			sse([
				messageStart,
				{
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "compaction",
						content: "Signed summary.",
						signature: "sig-compaction",
						preserved_extra: "kept",
					},
				},
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "compaction" }, usage: { output_tokens: 0 } },
				{ type: "message_stop" },
			]),
		);

		const message = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			compaction: { type: "summarize" },
		}).result();

		expect(message.providerPayload).toEqual({
			type: "anthropicCompaction",
			provider: "anthropic",
			endpoint: "https://gateway.example.test",
			block: {
				type: "compaction",
				content: "Signed summary.",
				signature: "sig-compaction",
				preserved_extra: "kept",
			},
		});
	});

	it("replays the signed compaction block first on a later request with the compaction beta", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "anthropic",
			block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
		};
		const summaryMessage: Message = {
			role: "user",
			content: [{ type: "text", text: "<summary>Signed summary.</summary>" }],
			providerPayload,
			timestamp: 3,
		};

		const result = await streamAnthropic(
			firstPartyModel,
			{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
			{ apiKey: "test-key", fetch },
		).result();

		expect(result.stopReason).toBe("stop");
		expect(calls).toHaveLength(1);
		const [{ body, beta }] = calls;
		const messages = body.messages as Array<{ role?: string; content?: unknown }>;
		expect(body.compaction).toBeUndefined();
		expect(messages[0]).toEqual({ role: "assistant", content: [providerPayload.block] });
		expect(messages[1]?.role).toBe("user");
		expect(beta.split(",")).toContain(ANTHROPIC_COMPACTION_BETA);
	});

	it("sends the compaction beta for an injected client replaying a signed block", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
		const client = new Anthropic({ apiKey: "test-key", baseURL: firstPartyModel.baseUrl, fetch });
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "anthropic",
			block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
		};
		const summaryMessage: Message = {
			role: "user",
			content: [{ type: "text", text: "<summary>Signed summary.</summary>" }],
			providerPayload,
			timestamp: 3,
		};

		await streamAnthropic(
			model,
			{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
			{ client },
		).result();

		expect(calls).toHaveLength(1);
		expect(calls[0].beta.split(",")).toContain(ANTHROPIC_COMPACTION_BETA);
	});

	it("does not replay a signed block from another provider", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "github-copilot",
			block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
		};
		const summaryMessage: Message = {
			role: "user",
			content: [{ type: "text", text: "<summary>Signed summary.</summary>" }],
			providerPayload,
			timestamp: 3,
		};

		await streamAnthropic(
			model,
			{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
			{ apiKey: "test-key", fetch },
		).result();

		const [{ body, beta }] = calls;
		const messages = body.messages as Array<{ role?: string; content?: unknown }>;
		expect(messages[0]).not.toEqual({ role: "assistant", content: [providerPayload.block] });
		expect(beta.split(",")).not.toContain(ANTHROPIC_COMPACTION_BETA);
	});

	it("replays a signed block only on a compaction-capable first-party model and endpoint", async () => {
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "anthropic",
			block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
		};
		for (const [label, candidate] of [
			["custom endpoint", model],
			["unsupported model", { ...firstPartyModel, id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }],
		] as const) {
			const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
			const summaryMessage: Message = {
				role: "user",
				content: [{ type: "text", text: "<summary>Signed summary.</summary>" }],
				providerPayload,
				timestamp: 3,
			};

			await streamAnthropic(
				candidate,
				{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
				{ apiKey: "test-key", fetch },
			).result();

			expect(calls).toHaveLength(1);
			const messages = calls[0].body.messages as Array<{ role?: string; content?: unknown }>;
			expect(messages[0]?.role, label).toBe("user");
			expect(JSON.stringify(messages[0]), label).toContain("Signed summary.");
			expect(JSON.stringify(messages), label).not.toContain('"type":"compaction"');
			expect(calls[0].beta.split(","), label).not.toContain(ANTHROPIC_COMPACTION_BETA);
		}
	});

	it("keeps a recorded user-language line visible outside a replayed signed block", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "anthropic",
			block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
		};
		const summaryMessage: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: "<summary>## Goal\nEarlier work.\n\n## Constraints & Preferences\n- User language: Korean</summary>",
				},
			],
			providerPayload,
			timestamp: 3,
		};

		await streamAnthropic(
			firstPartyModel,
			{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
			{ apiKey: "test-key", fetch },
		).result();

		expect(calls).toHaveLength(1);
		const messages = calls[0].body.messages as Array<{ role?: string; content?: unknown }>;
		expect(messages[0]).toEqual({ role: "assistant", content: [providerPayload.block] });
		expect(JSON.stringify(messages.slice(1))).toContain("- User language: Korean");
	});

	it("keeps deterministic file-operation tags visible outside a replayed signed block", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "anthropic",
			block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
		};
		const summaryMessage: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text:
						"<summary>## Goal\nEarlier work.\n\n<read-files>\nnotes.txt\n</read-files>\n" +
						"<modified-files>\nsrc/a.ts\n</modified-files></summary>",
				},
			],
			providerPayload,
			timestamp: 3,
		};

		await streamAnthropic(
			firstPartyModel,
			{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
			{ apiKey: "test-key", fetch },
		).result();

		const messages = calls[0].body.messages as Array<{ role?: string; content?: unknown }>;
		expect(messages[0]).toEqual({ role: "assistant", content: [providerPayload.block] });
		const replayContext = JSON.stringify(messages.slice(1));
		expect(replayContext).toContain("<read-files>");
		expect(replayContext).toContain("notes.txt");
		expect(replayContext).toContain("<modified-files>");
		expect(replayContext).toContain("src/a.ts");
	});

	it("keeps replay context out of the prefix of retained signed thinking", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "anthropic",
			block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
		};
		const summaryMessage: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: "<summary>## Goal\nEarlier work.\n\n<read-files>\nnotes.txt\n</read-files></summary>",
				},
			],
			providerPayload,
			timestamp: 3,
		};
		const retainedSigned: Message = {
			...assistantTurn,
			content: [
				{ type: "thinking", thinking: "retained reasoning", thinkingSignature: "sig-retained" },
				{ type: "text", text: "Old answer." },
			],
			stopReason: "stop",
			timestamp: 4,
		};

		await streamAnthropic(
			firstPartyModel,
			{
				...context,
				messages: [summaryMessage, retainedSigned, { role: "user", content: "Next turn.", timestamp: 5 }],
			},
			{ apiKey: "test-key", fetch },
		).result();

		const messages = calls[0].body.messages as Array<{ role?: string; content?: unknown }>;
		expect(messages[0]).toEqual({ role: "assistant", content: [providerPayload.block] });
		expect(JSON.stringify(messages[1])).toContain('"signature":"sig-retained"');
		expect(JSON.stringify(messages[1])).not.toContain("read-files");
		const replayContextIndex = messages.findIndex(message => JSON.stringify(message).includes("<read-files>"));
		expect(replayContextIndex).toBe(2);
	});

	it("keeps replay context at the same historical boundary as the conversation grows", async () => {
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "anthropic",
			block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
		};
		const summaryMessage: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: "<summary>## Goal\nEarlier work.\n\n<read-files>\nnotes.txt\n</read-files></summary>",
				},
			],
			providerPayload,
			timestamp: 3,
		};
		const first = capturingFetch(() => textResponse("Next answer."));
		await streamAnthropic(
			firstPartyModel,
			{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
			{ apiKey: "test-key", fetch: first.fetch },
		).result();
		const firstMessages = first.calls[0].body.messages as Array<{ role?: string; content?: unknown }>;
		expect(firstMessages.findIndex(message => JSON.stringify(message).includes("<read-files>"))).toBe(1);

		const signedReply: Message = {
			...assistantTurn,
			content: [
				{ type: "thinking", thinking: "new reasoning", thinkingSignature: "sig-new" },
				{ type: "text", text: "Answer." },
			],
			stopReason: "stop",
			timestamp: 5,
		};
		const second = capturingFetch(() => textResponse("Another answer."));
		await streamAnthropic(
			firstPartyModel,
			{
				...context,
				messages: [
					summaryMessage,
					{ role: "user", content: "Next turn.", timestamp: 4 },
					signedReply,
					{ role: "user", content: "More.", timestamp: 6 },
				],
			},
			{ apiKey: "test-key", fetch: second.fetch },
		).result();
		const secondMessages = second.calls[0].body.messages as Array<{ role?: string; content?: unknown }>;
		expect(secondMessages.findIndex(message => JSON.stringify(message).includes("<read-files>"))).toBe(1);
	});

	it("treats a decorated language placeholder in the signed block as absent", async () => {
		const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
		const providerPayload: AnthropicCompactionPayload = {
			type: "anthropicCompaction",
			provider: "anthropic",
			block: {
				type: "compaction",
				content: "## Constraints & Preferences\n- User language: **not shown here**",
				signature: "sig-compaction",
			},
		};
		const summaryMessage: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: "<summary>## Goal\nEarlier work.\n\n## Constraints & Preferences\n- User language: Korean</summary>",
				},
			],
			providerPayload,
			timestamp: 3,
		};

		await streamAnthropic(
			firstPartyModel,
			{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
			{ apiKey: "test-key", fetch },
		).result();

		const messages = calls[0].body.messages as Array<{ role?: string; content?: unknown }>;
		expect(JSON.stringify(messages.slice(1))).toContain("- User language: Korean");
	});

	it("replays a signed block only on the Foundry endpoint that issued it", async () => {
		const previousUseFoundry = Bun.env.CLAUDE_CODE_USE_FOUNDRY;
		const previousFoundryBaseUrl = Bun.env.FOUNDRY_BASE_URL;
		try {
			Bun.env.CLAUDE_CODE_USE_FOUNDRY = "true";
			Bun.env.FOUNDRY_BASE_URL = "https://foundry.example.com/anthropic/";
			const { fetch, calls } = capturingFetchByCall((_call, index) =>
				index === 0 ? compactionResponse("Foundry summary.") : textResponse("Next answer."),
			);

			const compaction = await streamAnthropic(model, context, {
				apiKey: "test-key",
				fetch,
				compaction: { type: "summarize" },
			}).result();
			const compactionPayload =
				compaction.providerPayload?.type === "anthropicCompaction" ? compaction.providerPayload : undefined;
			expect(compactionPayload).toEqual({
				type: "anthropicCompaction",
				provider: "anthropic",
				endpoint: "https://foundry.example.com/anthropic",
				block: { type: "compaction", content: "Foundry summary.", signature: "sig" },
			});

			const summaryMessage: Message = {
				role: "user",
				content: [{ type: "text", text: "<summary>Foundry summary.</summary>" }],
				providerPayload: compaction.providerPayload,
				timestamp: 3,
			};
			await streamAnthropic(
				model,
				{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
				{ apiKey: "test-key", fetch },
			).result();
			let messages = calls[1].body.messages as Array<{ role?: string; content?: unknown }>;
			expect(messages[0]).toEqual({ role: "assistant", content: [compactionPayload?.block] });
			expect(calls[1].beta.split(",")).toContain(ANTHROPIC_COMPACTION_BETA);

			Bun.env.FOUNDRY_BASE_URL = "https://other-foundry.example.com/anthropic/";
			await streamAnthropic(
				model,
				{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
				{ apiKey: "test-key", fetch },
			).result();
			messages = calls[2].body.messages as Array<{ role?: string; content?: unknown }>;
			expect(messages[0]?.role).toBe("user");
			expect(JSON.stringify(messages)).not.toContain('"type":"compaction"');
			expect(calls[2].beta.split(",")).not.toContain(ANTHROPIC_COMPACTION_BETA);
		} finally {
			if (previousUseFoundry === undefined) delete Bun.env.CLAUDE_CODE_USE_FOUNDRY;
			else Bun.env.CLAUDE_CODE_USE_FOUNDRY = previousUseFoundry;
			if (previousFoundryBaseUrl === undefined) delete Bun.env.FOUNDRY_BASE_URL;
			else Bun.env.FOUNDRY_BASE_URL = previousFoundryBaseUrl;
		}
	});

	for (const [label, replace] of [
		["drops", (request: { messages: Array<{ role: string; content: unknown }> }) => request.messages.slice(1)],
		[
			"alters",
			(request: { messages: Array<{ role: string; content: unknown }> }) =>
				request.messages.map((message, index) =>
					index === 0 && Array.isArray(message.content)
						? {
								...message,
								content: message.content.map(block =>
									(block as { type?: string }).type === "compaction"
										? { ...(block as Record<string, unknown>), signature: "altered-signature" }
										: block,
								),
							}
						: message,
				),
		],
	] as const) {
		it(`rejects a native compaction request whose payload hook ${label} the prior signed compaction block`, async () => {
			const { fetch, calls } = capturingFetch(() => compactionResponse("Incomplete summary."));
			const providerPayload: AnthropicCompactionPayload = {
				type: "anthropicCompaction",
				provider: "anthropic",
				block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
			};
			const summaryMessage: Message = {
				role: "user",
				content: [{ type: "text", text: "<summary>Signed summary.</summary>" }],
				providerPayload,
				timestamp: 3,
			};

			const result = await streamAnthropic(
				firstPartyModel,
				{
					...context,
					messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }],
				},
				{
					apiKey: "test-key",
					fetch,
					compaction: { type: "summarize" },
					onPayload: async payload => {
						const request = payload as {
							messages: Array<{ role: string; content: unknown }>;
						} & Record<string, unknown>;
						return { ...request, messages: replace(request) };
					},
				},
			).result();

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("signed compaction block");
			expect(calls).toHaveLength(0);
		});
	}

	it("rejects a compaction request whose payload hook drops signed thinking", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Incomplete summary."));

		const result = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			compaction: { type: "summarize" },
			onPayload: async payload => {
				const request = payload as { messages: Array<{ role: string; content: unknown }> } & Record<
					string,
					unknown
				>;
				return {
					...request,
					messages: request.messages.map(message =>
						message.role === "assistant" && Array.isArray(message.content)
							? {
									...message,
									content: message.content.filter(block => (block as { type?: string }).type !== "thinking"),
								}
							: message,
					),
				};
			},
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("dropped signed thinking");
		expect(calls).toHaveLength(0);
	});

	it("persists a non-secret endpoint identity and rejects replay of a raw credential-bearing endpoint", async () => {
		const { fetch } = capturingFetch(() => compactionResponse("Fallback summary."));
		const compacted = await streamAnthropic(
			{ ...firstPartyModel, baseUrl: "https://api.anthropic.com/v1/?api_key=supersecret-token" },
			context,
			{ apiKey: "test-key", fetch, compaction: { type: "summarize" } },
		).result();
		const compactedPayload =
			compacted.providerPayload?.type === "anthropicCompaction" ? compacted.providerPayload : undefined;
		expect(compactedPayload?.endpoint).toBe("https://api.anthropic.com");
		expect(JSON.stringify(compacted.providerPayload)).not.toContain("supersecret-token");

		const { fetch: replayFetch, calls } = capturingFetch(() => textResponse("Next answer."));
		await streamAnthropic(
			firstPartyModel,
			{
				...context,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: "<summary>Signed summary.</summary>" }],
						providerPayload: {
							type: "anthropicCompaction",
							provider: "anthropic",
							endpoint: "https://api.anthropic.com/?api_key=legacy-secret",
							block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
						},
						timestamp: 3,
					},
					{ role: "user", content: "Next turn.", timestamp: 4 },
				],
			},
			{ apiKey: "test-key", fetch: replayFetch },
		).result();
		expect((calls[0].body.messages as Array<{ role?: string }>)[0]?.role).toBe("user");
		expect(calls[0].beta.split(",")).not.toContain(ANTHROPIC_COMPACTION_BETA);
	});

	it("rejects a compaction payload hook that adds conversation content", async () => {
		const { fetch, calls } = capturingFetch(() => compactionResponse("Incorrect summary."));
		const result = await streamAnthropic(model, context, {
			apiKey: "test-key",
			fetch,
			compaction: { type: "summarize" },
			onPayload: async payload => {
				const request = payload as { messages: Array<Record<string, unknown>> } & Record<string, unknown>;
				return {
					...request,
					messages: [...request.messages, { role: "user", content: "INJECTED-CONTENT" }],
				};
			},
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("persisted history");
		expect(calls).toHaveLength(0);
	});

	for (const [label, reorder] of [
		["drops", (messages: Array<Record<string, unknown>>) => messages.slice(1)],
		[
			"moves",
			(messages: Array<Record<string, unknown>>) =>
				messages.length > 1 ? [messages[1], messages[0], ...messages.slice(2)] : messages,
		],
	] as const) {
		it(`rejects an ordinary request whose payload hook ${label} the replayed compaction block`, async () => {
			const { fetch, calls } = capturingFetch(() => textResponse("Next answer."));
			const summaryMessage: Message = {
				role: "user",
				content: [{ type: "text", text: "<summary>Signed summary.</summary>" }],
				providerPayload: {
					type: "anthropicCompaction",
					provider: "anthropic",
					block: { type: "compaction", content: "Signed summary.", signature: "sig-compaction" },
				},
				timestamp: 3,
			};
			const result = await streamAnthropic(
				firstPartyModel,
				{ ...context, messages: [summaryMessage, { role: "user", content: "Next turn.", timestamp: 4 }] },
				{
					apiKey: "test-key",
					fetch,
					onPayload: async payload => {
						const request = payload as { messages: Array<Record<string, unknown>> } & Record<string, unknown>;
						return { ...request, messages: reorder(request.messages) };
					},
				},
			).result();

			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toContain("signed compaction block");
			expect(calls).toHaveLength(0);
		});
	}

	it("does not send a compaction request whose history has adjacent signed thinking blocks", async () => {
		const adjacentThinking: AssistantMessage = {
			...assistantTurn,
			content: [
				{ type: "thinking", thinking: "First decision.", thinkingSignature: "sig-first" },
				{ type: "thinking", thinking: "Second correction.", thinkingSignature: "sig-second" },
				{ type: "text", text: "Done." },
			],
			stopReason: "stop",
			timestamp: 2,
		};
		const { fetch, calls } = capturingFetch(() => compactionResponse("Incomplete summary."));

		const result = await streamAnthropic(
			model,
			{
				...context,
				messages: [{ role: "user", content: "Find the retry policy.", timestamp: 0 }, adjacentThinking],
			},
			{ apiKey: "test-key", fetch, compaction: { type: "summarize" } },
		).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("dropped signed thinking");
		expect(calls).toHaveLength(0);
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
