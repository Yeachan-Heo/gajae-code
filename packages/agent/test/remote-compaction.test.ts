import { afterEach, describe, expect, test, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { IMAGE_TOKEN_ESTIMATE } from "@gajae-code/agent-core/compaction/compaction";
import {
	buildOpenAiNativeHistory,
	type OpenAiRemoteCompactionResponse,
	requestOpenAiRemoteCompaction,
	requestRemoteCompaction,
} from "@gajae-code/agent-core/compaction/openai";
import { streamSimple } from "@gajae-code/ai";
import { Effort } from "@gajae-code/ai/model-thinking";
import { getBundledModel } from "@gajae-code/ai/models";
import type { AssistantMessage, Context, Message, Model, ToolResultMessage } from "@gajae-code/ai/types";
import { captureEndpointConfiguration, type EndpointConfiguration, hookFetch } from "@gajae-code/utils";

function setEnvForTest(key: string, value: string): () => void {
	const previous = Bun.env[key];
	Bun.env[key] = value;
	return () => {
		if (previous === undefined) {
			delete Bun.env[key];
		} else {
			Bun.env[key] = previous;
		}
	};
}

function makeOpenAiModel(overrides: Partial<Model<"openai-responses">> = {}): Model<"openai-responses"> {
	return {
		id: "gpt-5",
		name: "GPT-5",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
		...overrides,
	};
}

describe("buildOpenAiNativeHistory custom tool calls", () => {
	test("serializes customWireName tool calls as custom_tool_call + custom_tool_call_output", () => {
		const patch = "*** Begin Patch\n*** End Patch\n";
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_apply_1|ctc_apply_1",
					name: "edit",
					arguments: { input: patch },
					customWireName: "apply_patch",
				},
			],
			timestamp: Date.now(),
			provider: "openai",
			model: "gpt-5",
			api: "openai-responses",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
		};
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call_apply_1|ctc_apply_1",
			toolName: "edit",
			content: [{ type: "text", text: "patch applied" }],
			isError: false,
			timestamp: Date.now(),
		};

		const items = buildOpenAiNativeHistory([assistant, toolResult], makeOpenAiModel());

		const call = items.find(item => item.type === "custom_tool_call");
		expect(call).toBeDefined();
		expect(call?.name).toBe("apply_patch");
		expect(call?.input).toBe(patch);
		expect(call?.call_id).toBe("call_apply_1");

		const output = items.find(item => item.type === "custom_tool_call_output");
		expect(output).toBeDefined();
		expect(output?.call_id).toBe("call_apply_1");
		expect(output?.output).toBe("patch applied");

		// Did NOT emit the legacy function_call / function_call_output pair.
		expect(items.find(item => item.type === "function_call")).toBeUndefined();
		expect(items.find(item => item.type === "function_call_output")).toBeUndefined();
	});

	test("continues to emit function_call for regular JSON tools", () => {
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call_read_1|fc_read_1",
					name: "read_file",
					arguments: { path: "/tmp/x" },
				},
			],
			timestamp: Date.now(),
			provider: "openai",
			model: "gpt-5",
			api: "openai-responses",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
		};
		const items = buildOpenAiNativeHistory([assistant], makeOpenAiModel());
		expect(items.find(item => item.type === "function_call")).toBeDefined();
		expect(items.find(item => item.type === "custom_tool_call")).toBeUndefined();
	});
});

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// Codex carries native responses-API items on `providerPayload`. The history
// builder reads call ids from there (not the message content blocks), so each
// turn pairs a content `toolCall` (kept by `transformMessages` so the matching
// result survives) with a `providerPayload` function/custom call of the same id.
// `dt: true` appends to the running history; `dt: false` is a full snapshot that
// replaces it.
const CODEX_MODEL = makeOpenAiModel({ provider: "openai-codex", input: ["text", "image"] });

function codexAssistant(calls: Array<{ callId: string; custom?: boolean }>, dt: boolean): AssistantMessage {
	const content = calls.map(c => ({
		type: "toolCall" as const,
		id: `${c.callId}|${c.custom ? "ctc" : "fc"}_${c.callId}`,
		name: c.custom ? "edit" : "read",
		arguments: c.custom ? { input: "p" } : {},
		...(c.custom ? { customWireName: "apply_patch" } : {}),
	}));
	const items = calls.map(c =>
		c.custom
			? { type: "custom_tool_call", id: `ctc_${c.callId}`, call_id: c.callId, name: "apply_patch", input: "p" }
			: { type: "function_call", id: `fc_${c.callId}`, call_id: c.callId, name: "read", arguments: "{}" },
	);
	return {
		role: "assistant",
		content,
		timestamp: Date.now(),
		provider: "openai-codex",
		model: "gpt-5",
		api: "openai-responses",
		usage: ZERO_USAGE,
		stopReason: "toolUse",
		providerPayload: { type: "openaiResponsesHistory", provider: "openai-codex", ...(dt ? { dt: true } : {}), items },
	} as unknown as AssistantMessage;
}

function toolResultFor(callId: string, custom = false): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `${callId}|${custom ? "ctc" : "fc"}_${callId}`,
		toolName: custom ? "edit" : "read",
		content: [{ type: "text", text: "result" }],
		isError: false,
		timestamp: Date.now(),
	};
}

describe("buildOpenAiNativeHistory call-id tracking", () => {
	test("registers function_call ids carried in providerPayload so later tool results are emitted", () => {
		const items = buildOpenAiNativeHistory(
			[codexAssistant([{ callId: "call_1" }], true), toolResultFor("call_1")],
			CODEX_MODEL,
		);
		const output = items.find(item => item.type === "function_call_output");
		expect(output?.call_id).toBe("call_1");
		expect(items.find(item => item.type === "custom_tool_call_output")).toBeUndefined();
	});

	test("registers custom_tool_call ids from providerPayload so outputs use the custom wire shape", () => {
		const items = buildOpenAiNativeHistory(
			[codexAssistant([{ callId: "call_2", custom: true }], true), toolResultFor("call_2", true)],
			CODEX_MODEL,
		);
		expect(items.find(item => item.type === "custom_tool_call_output")?.call_id).toBe("call_2");
		expect(items.find(item => item.type === "function_call_output")).toBeUndefined();
	});

	test("a full-snapshot providerPayload resets known call ids so stale outputs are dropped", () => {
		const items = buildOpenAiNativeHistory(
			[
				codexAssistant([{ callId: "call_old" }], true),
				// dt: false → splices the running history; call_old's function_call is gone.
				codexAssistant([{ callId: "call_new" }], false),
				toolResultFor("call_old"),
				toolResultFor("call_new"),
			],
			CODEX_MODEL,
		);
		expect(items.some(item => item.type === "function_call_output" && item.call_id === "call_old")).toBe(false);
		expect(items.some(item => item.type === "function_call_output" && item.call_id === "call_new")).toBe(true);
	});
});

describe("remote compaction input trimming", () => {
	test("trims removable items against reserved input budget when input fits full context window", async () => {
		let requestInput: Array<Record<string, unknown>> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as { input: Array<Record<string, unknown>> };
			requestInput = body.input;
			return Response.json({
				output: [{ type: "compaction_summary", summary: "compact" }],
			});
		});

		await requestOpenAiRemoteCompaction(
			makeOpenAiModel({ contextWindow: 100, maxTokens: 20 }),
			"test-key",
			[
				{ type: "message", role: "user", content: [{ type: "input_text", text: "keep user message" }] },
				{
					type: "message",
					role: "developer",
					content: [{ type: "input_text", text: "remove developer message ".repeat(8) }],
				},
			],
			"compact",
		);

		expect(requestInput?.some(item => item.type === "message" && item.role === "developer")).toBe(false);
		expect(requestInput?.some(item => item.type === "message" && item.role === "user")).toBe(true);
	});

	test("trims custom tool outputs with their matching custom calls", async () => {
		let requestInput: Array<Record<string, unknown>> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as { input: Array<Record<string, unknown>> };
			requestInput = body.input;
			return Response.json({
				output: [{ type: "compaction_summary", summary: "compact" }],
			});
		});

		await requestOpenAiRemoteCompaction(
			makeOpenAiModel({ contextWindow: 1 }),
			"test-key",
			[
				{ type: "custom_tool_call", call_id: "call_apply_1", name: "apply_patch", input: "x".repeat(10_000) },
				{ type: "custom_tool_call_output", call_id: "call_apply_1", output: "patch applied".repeat(1_000) },
			],
			"compact",
		);

		expect(requestInput?.some(item => item.type === "custom_tool_call")).toBe(false);
		expect(requestInput?.some(item => item.type === "custom_tool_call_output")).toBe(false);
	});

	test("neutralizes leaked Harmony control tokens in the remote compaction request input", async () => {
		let requestInput: Array<Record<string, unknown>> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			const body = JSON.parse(String(init?.body)) as { input: Array<Record<string, unknown>> };
			requestInput = body.input;
			return Response.json({
				output: [{ type: "compaction_summary", summary: "compact" }],
			});
		});

		// Remote compaction (/responses/compact) bypasses the streaming transport, so
		// leaked `<|channel|>analysis` markers in reasoning/text/tool content would
		// otherwise reach gpt-5.6 verbatim and return `Request blocked`.
		await requestOpenAiRemoteCompaction(
			makeOpenAiModel(),
			"test-key",
			[
				{
					type: "reasoning",
					summary: [{ type: "summary_text", text: "Plan.<|channel|>analysis<|message|>go" }],
				},
				{
					type: "message",
					role: "user",
					content: [{ type: "input_text", text: "hi<|recipient|>functions.bash" }],
				},
				{ type: "function_call_output", call_id: "c1", output: "done<|call|>" },
			],
			"compact",
		);

		const serialized = JSON.stringify(requestInput);
		expect(serialized).not.toContain("<|channel|>");
		expect(serialized).not.toContain("<|message|>");
		expect(serialized).not.toContain("<|recipient|>");
		expect(serialized).not.toContain("<|call|>");
		expect(serialized).toContain("<\u200b|channel|>");
		expect(serialized).toContain("Plan.");
	});
});

describe("remote compaction endpoint", () => {
	test("rejects copied and proxied handles before OAuth and Codex endpoint shortcuts", async () => {
		const captured = captureEndpointConfiguration();
		const forgedHandles = [Object.freeze({ ...captured }) as EndpointConfiguration, new Proxy(captured, {})];
		let fetchCalls = 0;
		using _hook = hookFetch(async () => {
			fetchCalls++;
			return Response.json({ output: [{ type: "compaction_summary", summary: "unexpected" }] });
		});
		for (const endpointConfiguration of forgedHandles) {
			for (const provider of ["openai", "openai-codex"] as const) {
				await expect(
					requestOpenAiRemoteCompaction(makeOpenAiModel({ provider }), "unused-key", [], "compact", undefined, {
						authCredentialType: "oauth",
						endpointConfiguration,
					}),
				).rejects.toThrow("Invalid endpoint configuration handle");
			}
		}
		expect(fetchCalls).toBe(0);
	});

	test("uses OPENAI_BASE_URL for OpenAI compaction when bundled metadata has the default OpenAI URL", async () => {
		const restore = setEnvForTest("OPENAI_BASE_URL", "https://openai-proxy.example.com/v1");
		let requestUrl: string | undefined;
		try {
			using _hook = hookFetch(async input => {
				requestUrl = String(input instanceof Request ? input.url : input);
				return Response.json({
					output: [{ type: "compaction_summary", summary: "compact" }],
				});
			});

			await requestOpenAiRemoteCompaction(
				makeOpenAiModel({ baseUrl: "https://api.openai.com/v1" }),
				"test-key",
				[{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
				"compact",
			);

			expect(requestUrl).toBe("https://openai-proxy.example.com/v1/responses/compact");
		} finally {
			restore();
		}
	});

	test("forwards the requested summary output cap and omits it when absent", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		using _hook = hookFetch(async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return Response.json({ summary: "ok" });
		});

		await requestRemoteCompaction("https://compact.example.com/summarize", {
			systemPrompt: "system",
			prompt: "prompt",
			maxTokens: 512,
		});
		await requestRemoteCompaction("https://compact.example.com/summarize", {
			systemPrompt: "system",
			prompt: "prompt",
		});

		expect(bodies).toEqual([
			{ systemPrompt: "system", prompt: "prompt", maxTokens: 512 },
			{ systemPrompt: "system", prompt: "prompt" },
		]);
	});

	test("keeps OAuth OpenAI compaction on the default API base URL when OPENAI_BASE_URL is set", async () => {
		const restore = setEnvForTest("OPENAI_BASE_URL", "https://openai-proxy.example.com/v1");
		let requestUrl: string | undefined;
		try {
			using _hook = hookFetch(async input => {
				requestUrl = String(input instanceof Request ? input.url : input);
				return Response.json({
					output: [{ type: "compaction_summary", summary: "compact" }],
				});
			});

			await requestOpenAiRemoteCompaction(
				makeOpenAiModel({ baseUrl: "" }),
				"oauth-token",
				[{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
				"compact",
				undefined,
				{ authCredentialType: "oauth" },
			);

			expect(requestUrl).toBe("https://api.openai.com/v1/responses/compact");
		} finally {
			restore();
		}
	});
});

describe("requestOpenAiRemoteCompaction abort", () => {
	test("rejects when the abort signal is aborted mid-fetch", async () => {
		const controller = new AbortController();
		using _hook = hookFetch((_input, init) => {
			// Honor the provided abort signal: hang until aborted, then reject.
			const signal = init?.signal as AbortSignal | undefined;
			const { promise, reject } = Promise.withResolvers<Response>();
			if (signal?.aborted) {
				reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
				return promise;
			}
			signal?.addEventListener("abort", () => {
				reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
			});
			return promise;
		});

		const promise = requestOpenAiRemoteCompaction(
			makeOpenAiModel(),
			"test-key",
			[{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
			"compact",
			controller.signal,
		);

		queueMicrotask(() => controller.abort());

		await expect(promise).rejects.toThrow();
	});
});

describe("remote compaction invalid_prompt termination (issue #2282)", () => {
	test("neutralizes the prompt and fails fast without retry when the endpoint returns invalid_prompt", async () => {
		let fetchCalls = 0;
		let sentBody: string | undefined;
		using _hook = hookFetch(async (_input, init) => {
			fetchCalls += 1;
			sentBody = String(init?.body);
			return new Response(JSON.stringify({ error: { code: "invalid_prompt", message: "Request blocked" } }), {
				status: 400,
				statusText: "Bad Request",
			});
		});

		await expect(
			requestRemoteCompaction("https://compact.example.com/responses/compact", {
				systemPrompt: "system<|channel|>analysis",
				prompt: "transcript<|message|>leak",
			}),
		).rejects.toThrow(/Remote compaction failed \(400/);

		// Single-shot by construction: the poisoned rejection terminates immediately,
		// it is never retried into an account-level block.
		expect(fetchCalls).toBe(1);
		// The outgoing request was neutralized (the repair) before it was sent.
		expect(sentBody).toBeDefined();
		expect(sentBody).not.toContain("<|channel|>");
		expect(sentBody).not.toContain("<|message|>");
		expect(sentBody).toContain("<\u200b|channel|>");
	});
});

function codexCompactionStream(events: Array<Record<string, unknown>>, keepOpen = false): Response {
	const payload = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(payload);
			if (!keepOpen) controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const CODEX_COMPACTION_EVENTS = [
	{ type: "response.created", response: { id: "resp_1" } },
	{ type: "response.output_item.done", item: { type: "compaction", id: "cmp_1", encrypted_content: "opaque" } },
	{ type: "response.completed", response: { id: "resp_1" } },
];

describe("remote compaction base instructions placement", () => {
	async function captureCompactionBody(provider: "openai" | "openai-codex"): Promise<Record<string, unknown>> {
		let body: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return provider === "openai-codex"
				? codexCompactionStream(CODEX_COMPACTION_EVENTS)
				: Response.json({ output: [{ type: "compaction_summary", summary: "compact" }] });
		});
		await requestOpenAiRemoteCompaction(
			makeOpenAiModel({ provider }),
			"test-key",
			[{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
			"Base instructions.",
		);
		if (!body) throw new Error("compaction request was not sent");
		return body;
	}

	test("openai-codex sends instructions as a leading model.base_instructions developer message", async () => {
		const body = await captureCompactionBody("openai-codex");
		expect(body.instructions).toBeUndefined();
		const [first] = body.input as Array<Record<string, unknown>>;
		expect(first).toMatchObject({
			type: "message",
			role: "developer",
			content: [{ type: "input_text", text: "Base instructions." }],
			internal_chat_message_metadata_passthrough: { content_item_kinds: ["model.base_instructions"] },
		});
	});

	test("public openai keeps the top-level instructions field", async () => {
		const body = await captureCompactionBody("openai");
		expect(body.instructions).toBe("Base instructions.");
		const input = body.input as Array<Record<string, unknown>>;
		expect(input.some(item => item.role === "developer")).toBe(false);
	});
});

// The ChatGPT Codex backend answers `/codex/responses/compact` with 404; it compacts inline when a
// streamed `/codex/responses` request ends with a `compaction_trigger` item (codex-rs remote v2).
describe("Codex inline remote compaction", () => {
	const userMessage = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });
	const assistantMessage = (text: string) => ({
		type: "message",
		role: "assistant",
		content: [{ type: "output_text", text }],
	});

	const wireUserToMessage = (item: Record<string, unknown>, index: number): Message => {
		if (!Array.isArray(item.content)) {
			return { role: "user", content: String(item.content ?? ""), timestamp: index + 1 };
		}
		const parts: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }> = [];
		for (const part of item.content as Array<Record<string, unknown>>) {
			if (part.type === "input_text" && typeof part.text === "string") {
				parts.push({ type: "text", text: part.text });
			}
			if (part.type === "input_image" && typeof part.image_url === "string") {
				const match = /^data:([^;]+);base64,(.*)$/.exec(part.image_url);
				if (match) parts.push({ type: "image", mimeType: match[1]!, data: match[2]! });
			}
		}
		return { role: "user", content: parts, timestamp: index + 1 };
	};

	async function compactOnCodex(
		input: Array<Record<string, unknown>>,
		events: Array<Record<string, unknown>> = CODEX_COMPACTION_EVENTS,
		keepOpen = false,
		retainedUserTurnIds?: string[],
	): Promise<{
		url: string | undefined;
		body: Record<string, unknown> | undefined;
		result: OpenAiRemoteCompactionResponse;
	}> {
		let url: string | undefined;
		let body: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (request, init) => {
			url = String(request instanceof Request ? request.url : request);
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return codexCompactionStream(events, keepOpen);
		});
		const result = await requestOpenAiRemoteCompaction(
			CODEX_MODEL,
			"test-key",
			input,
			"Base instructions.",
			undefined,
			retainedUserTurnIds
				? {
						retainedUserMessages: input.map(wireUserToMessage),
						retainedUserTurnIds,
					}
				: undefined,
		);
		return { url, body, result };
	}

	test("streams the history to /codex/responses with a trailing compaction_trigger", async () => {
		const { url, body } = await compactOnCodex([userMessage("hi")]);
		expect(url).toBe("https://api.openai.com/v1/codex/responses");
		expect(body?.stream).toBe(true);
		expect(body?.store).toBe(false);
		const input = body?.input as Array<Record<string, unknown>>;
		expect(input.at(-1)).toEqual({ type: "compaction_trigger" });
		expect(input.filter(item => item.type === "compaction_trigger")).toHaveLength(1);
	});

	test("keeps Astra video previews in live turns but out of the compaction request and checkpoint", async () => {
		const model = codexParityModel("gpt-6.3-astra");
		const preview = "data:image/jpeg;base64,YQ==";
		const context = parityContext();
		context.tools?.push({
			name: "video_read",
			description: "Inspect video",
			parameters: { type: "object", properties: {} },
		});
		context.messages = [
			{
				role: "user",
				content: "Inspect the clip",
				timestamp: 1,
				videoReferences: [
					{
						type: "video",
						videoId: "clip",
						mimeType: "video/mp4",
						sourcePath: "/private/clip.mp4",
						codexPreview: {
							durationSeconds: 1,
							width: 64,
							height: 48,
							frames: [{ timestamp_seconds: 0, image_url: preview }],
						},
					},
				],
			},
		];
		const live = await captureCodexNormalTurnBody(model, context, undefined, "video-session");
		expect(JSON.stringify(live.input)).toContain(preview);

		let request: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			request = JSON.parse(String(init?.body));
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		const result = await requestOpenAiRemoteCompaction(model, "test-key", [], "ignored", undefined, {
			providerContext: context,
			sessionId: "video-session",
		});
		for (const history of [result.replacementHistory, request?.input]) {
			const serialized = JSON.stringify(history);
			expect(serialized).toContain("Inspect the clip");
			expect(serialized).not.toMatch(/input_image|data:image|private\/clip\.mp4/);
		}
		expect(request?.tools).toEqual([expect.objectContaining({ name: "live_tool" })]);
	});

	test("serializes a live provider context with the live system prompt and tools", async () => {
		let body: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [
					{ role: "user", content: "hook summary serialized as user", timestamp: Date.now() },
					{ role: "user", content: "live user turn", timestamp: Date.now() },
				],
				tools: [
					{
						name: "live_tool",
						description: "Live tool",
						parameters: { type: "object", properties: {} },
					},
				],
			},
			retainedUserMessages: [{ role: "user", content: "authored user", timestamp: Date.now() }],
			sessionId: "session-123",
		});
		if (!body) throw new Error("compaction request was not sent");
		expect(body.instructions).toBeUndefined();
		const input = body.input as Array<Record<string, unknown>>;
		expect(input[0]).toMatchObject({
			type: "message",
			role: "developer",
			content: [{ type: "input_text", text: "Live system prompt" }],
			internal_chat_message_metadata_passthrough: { content_item_kinds: ["model.base_instructions"] },
		});
		expect(JSON.stringify(input)).toContain("hook summary serialized as user");
		expect(JSON.stringify(input)).toContain("live user turn");
		expect(body.tools).toHaveLength(1);
		expect(body.tools).toEqual([
			expect.objectContaining({ type: "function", name: "live_tool", description: "Live tool" }),
		]);
		expect(input.at(-1)).toEqual({ type: "compaction_trigger" });
		expect(result.replacementHistory).toEqual([
			{ type: "message", role: "user", content: [{ type: "input_text", text: "authored user" }] },
			result.compactionItem as unknown as Record<string, unknown>,
		]);
	});

	test("keeps the returned compaction after the user's messages, dropping the rest", async () => {
		const { result } = await compactOnCodex([
			userMessage("first ask"),
			assistantMessage("first answer"),
			{ type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "c1", output: "file" },
			userMessage("second ask"),
		]);
		expect(result.compactionItem).toMatchObject({ type: "compaction", encrypted_content: "opaque" });
		expect(result.replacementHistory).toEqual([
			userMessage("first ask"),
			userMessage("second ask"),
			result.compactionItem as unknown as Record<string, unknown>,
		]);
	});

	test("keeps only the newest user messages that fit the retained budget", async () => {
		const large = "x".repeat(200_000);
		const { result } = await compactOnCodex(
			[userMessage(`old ${large}`), userMessage(`new ${large}`)],
			CODEX_COMPACTION_EVENTS,
			false,
			["turn-old", "turn-new"],
		);
		const kept = result.replacementHistory.filter(item => item.type === "message");
		expect(kept).toHaveLength(2);
		expect(JSON.stringify(kept[0])).toContain("old ");
		expect(JSON.stringify(kept[0])).toContain("[truncated");
		expect(JSON.stringify(kept[1])).toContain("new ");
	});

	test("does not persist a shortened retained turn without session identity", async () => {
		const large = "x".repeat(200_000);
		const { result } = await compactOnCodex([userMessage(`old ${large}`), userMessage(`new ${large}`)]);
		const kept = userItems(result);
		expect(kept).toHaveLength(1);
		expect(JSON.stringify(kept[0])).toContain("new ");
		expect(result.truncatedRetainedUserEntryIds).toBeUndefined();
	});

	const userMessageWithImages = (text: string, base64Lengths: number[]) => ({
		type: "message",
		role: "user",
		content: [
			{ type: "input_text", text },
			...base64Lengths.map(length => ({
				type: "input_image",
				detail: "auto",
				image_url: `data:image/png;base64,${"A".repeat(length)}`,
			})),
		],
	});

	const userItemText = (item: Record<string, unknown>): string =>
		Array.isArray(item.content)
			? (item.content as Array<{ type?: unknown; text?: unknown }>)
					.filter(part => part.type === "input_text" && typeof part.text === "string")
					.map(part => part.text as string)
					.join("")
			: "";

	const userItems = (result: OpenAiRemoteCompactionResponse): Array<Record<string, unknown>> =>
		result.replacementHistory.filter(item => item.type === "message" && item.role === "user");

	const retainedCost = (result: OpenAiRemoteCompactionResponse): number => {
		let tokens = 0;
		for (const item of userItems(result)) {
			const content = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : [];
			const images = content.filter(part => part.type === "input_image").length;
			const withoutBase64 = {
				...item,
				content: content.map(part => (part.type === "input_image" ? { ...part, image_url: "" } : part)),
			};
			tokens += Math.ceil(JSON.stringify(withoutBase64).length / 4) + images * IMAGE_TOKEN_ESTIMATE;
		}
		return tokens;
	};

	const hasLoneSurrogate = (text: string): boolean => {
		for (let index = 0; index < text.length; index++) {
			const code = text.charCodeAt(index);
			if (code >= 0xd800 && code <= 0xdbff) {
				const next = text.charCodeAt(index + 1);
				if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
				index++;
			} else if (code >= 0xdc00 && code <= 0xdfff) {
				return true;
			}
		}
		return false;
	};

	test("retains user turns for every issue #8842 table row", async () => {
		const rule = userMessage("RULE: never push to main");
		const continuation = userMessage("continue");
		const cases = [
			{ name: "short text", middle: userMessage("middle turn"), kept: 3, truncated: false },
			{
				name: "text plus 100,000-char image",
				middle: userMessageWithImages("look", [100_000]),
				kept: 3,
				truncated: false,
			},
			{
				name: "text plus 400,000-char image",
				middle: userMessageWithImages("look", [400_000]),
				kept: 3,
				truncated: false,
			},
			{
				name: "300,000-char text",
				middle: userMessage("word ".repeat(60_000)),
				kept: 2,
				truncated: true,
			},
		] as const;

		for (const row of cases) {
			const { result } = await compactOnCodex([rule, row.middle, continuation], CODEX_COMPACTION_EVENTS, false, [
				"turn-rule",
				"turn-middle",
				"turn-continue",
			]);
			const kept = userItems(result);
			expect(kept, row.name).toHaveLength(row.kept);
			expect(userItemText(kept.at(-1)!), row.name).toBe("continue");
			if (row.truncated) {
				expect(userItemText(kept[0]!), row.name).toContain("[truncated");
				expect(userItemText(kept[0]!), row.name).not.toBe("RULE: never push to main");
			} else {
				expect(kept[0], row.name).toEqual(rule);
			}
			expect(retainedCost(result), row.name).toBeLessThanOrEqual(64_000);
		}
	});

	test("charges a fixed estimate for several images and keeps base64 intact", async () => {
		const rule = userMessage("RULE: never push to main");
		const continuation = userMessage("continue");
		const middle = userMessageWithImages("several", [50_000, 60_000, 70_000, 80_000, 90_000]);
		const { result } = await compactOnCodex([rule, middle, continuation]);
		expect(userItems(result)).toEqual([rule, middle, continuation]);
		expect(retainedCost(result)).toBeLessThanOrEqual(64_000);

		const tooManyImages = userMessageWithImages(
			"too many",
			Array.from({ length: 60 }, () => 1_000),
		);
		const overflow = await compactOnCodex([tooManyImages]);
		expect(userItems(overflow.result)).toHaveLength(0);
		expect(retainedCost(overflow.result)).toBeLessThanOrEqual(64_000);
	});

	test("shortens oversized text beside images without modifying image data", async () => {
		const rule = userMessage("RULE: never push to main");
		const continuation = userMessage("continue");
		const longText = "a".repeat(300_000);
		const middle = userMessageWithImages(longText, [200_000, 50_000]);
		const { result } = await compactOnCodex([rule, middle, continuation], CODEX_COMPACTION_EVENTS, false, [
			"turn-rule",
			"turn-middle",
			"turn-continue",
		]);
		const kept = userItems(result);
		expect(kept).toHaveLength(2);
		const shortened = kept[0]!;
		expect(userItemText(shortened)).toContain("[truncated");
		expect(userItemText(shortened).length).toBeLessThan(longText.length);
		const content = shortened.content as Array<Record<string, unknown>>;
		expect(content.filter(part => part.type === "input_image")).toEqual(
			(middle.content as Array<Record<string, unknown>>).filter(part => part.type === "input_image"),
		);
		expect(retainedCost(result)).toBeLessThanOrEqual(64_000);
	});

	test("preserves entry ids and records shortened retained turns", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		const longText = "word ".repeat(60_000);
		const messages = [
			{ role: "user" as const, content: "RULE: never push to main", timestamp: 1 },
			{ role: "user" as const, content: longText, timestamp: 2 },
			{ role: "user" as const, content: "continue", timestamp: 3 },
		];
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: { systemPrompt: ["Live system prompt"], messages },
			retainedUserMessages: messages,
			retainedUserTurnIds: ["turn-rule", "turn-long", "turn-continue"],
		});
		expect(result.retainedUserEntryIds).toEqual(["turn-long", "turn-continue", null]);
		expect(result.truncatedRetainedUserEntryIds).toEqual(["turn-long"]);
		const kept = userItems(result);
		expect(kept).toHaveLength(2);
		expect(userItemText(kept[0]!)).toContain("[truncated");
	});

	test("repeated compaction starts from previous replacement history under the fixed budget", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		const previousImage = userMessageWithImages("previous image", [400_000]);
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [{ role: "user", content: "continue", timestamp: 2 }],
			},
			retainedUserMessages: [{ role: "user", content: "continue", timestamp: 2 }],
			retainedUserTurnIds: ["turn-new"],
			previousReplacementHistory: [previousImage, { type: "compaction", encrypted_content: "prior" }],
			previousReplacementHistoryEntryIds: ["turn-old", null],
		});
		expect(result.replacementHistory.slice(0, 2)).toEqual([previousImage, userMessage("continue")]);
		expect(result.retainedUserEntryIds).toEqual(["turn-old", "turn-new", null]);
		expect(retainedCost(result)).toBeLessThanOrEqual(64_000);
	});

	test("repeated compaction preserves prior truncation provenance for kept entries", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		const previousShortened = userMessage("shortened [truncated to fit the Codex retained-message budget]");
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [{ role: "user", content: "continue", timestamp: 2 }],
			},
			retainedUserMessages: [{ role: "user", content: "continue", timestamp: 2 }],
			retainedUserTurnIds: ["turn-new"],
			previousReplacementHistory: [previousShortened, { type: "compaction", encrypted_content: "prior" }],
			previousReplacementHistoryEntryIds: ["turn-old", null],
			previousReplacementHistoryTruncatedEntryIds: ["turn-old"],
		});
		expect(result.retainedUserEntryIds).toEqual(["turn-old", "turn-new", null]);
		expect(result.truncatedRetainedUserEntryIds).toEqual(["turn-old"]);
	});

	test("does not infer prior truncation provenance from literal marker text", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		const previousLiteral = userMessage("literal request [truncated to fit the Codex retained-message budget]");
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [{ role: "user", content: "continue", timestamp: 2 }],
			},
			retainedUserMessages: [{ role: "user", content: "continue", timestamp: 2 }],
			retainedUserTurnIds: ["turn-new"],
			previousReplacementHistory: [previousLiteral, { type: "compaction", encrypted_content: "prior" }],
			previousReplacementHistoryEntryIds: ["turn-old", null],
		});
		expect(result.replacementHistory.slice(0, 2)).toEqual([previousLiteral, userMessage("continue")]);
		expect(result.retainedUserEntryIds).toEqual(["turn-old", "turn-new", null]);
		expect(result.truncatedRetainedUserEntryIds).toBeUndefined();
	});

	test("does not split surrogate pairs when shortening oversized text", async () => {
		const rule = userMessage("RULE: never push to main");
		const continuation = userMessage("continue");
		const middle = userMessage("😀".repeat(150_000));
		const { result } = await compactOnCodex([rule, middle, continuation], CODEX_COMPACTION_EVENTS, false, [
			"turn-rule",
			"turn-middle",
			"turn-continue",
		]);
		const kept = userItems(result);
		expect(kept).toHaveLength(2);
		const shortened = userItemText(kept[0]!);
		expect(shortened).toContain("[truncated");
		expect(hasLoneSurrogate(shortened)).toBe(false);
	});

	test("deduplicates retained user messages by turn identity across previous replacement history", async () => {
		let body: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [
					{ role: "user", content: "shared request", timestamp: Date.now() },
					{ role: "user", content: "new request", timestamp: Date.now() },
				],
			},
			retainedUserMessages: [
				{ role: "user", content: "shared request", timestamp: Date.now() },
				{ role: "user", content: "new request", timestamp: Date.now() },
			],
			retainedUserTurnIds: ["turn-shared", "turn-new"],
			previousReplacementHistory: [userMessage("shared request")],
			previousReplacementHistoryEntryIds: ["turn-shared"],
		});
		if (!body) throw new Error("compaction request was not sent");
		expect(result.replacementHistory).toEqual([
			userMessage("shared request"),
			userMessage("new request"),
			result.compactionItem as unknown as Record<string, unknown>,
		]);
		expect(result.retainedUserEntryIds).toEqual(["turn-shared", "turn-new", null]);
	});

	test("preserves distinct repeated user turns with identical content", async () => {
		let body: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [
					{ role: "user", content: "Use Rust", timestamp: Date.now() },
					{ role: "user", content: "Use Python", timestamp: Date.now() },
				],
			},
			retainedUserMessages: [
				{ role: "user", content: "Use Rust", timestamp: Date.now() },
				{ role: "user", content: "Use Python", timestamp: Date.now() },
			],
			retainedUserTurnIds: ["turn-rust", "turn-python-new"],
			previousReplacementHistory: [userMessage("Use Python")],
			previousReplacementHistoryEntryIds: ["turn-python-old"],
		});
		if (!body) throw new Error("compaction request was not sent");
		expect(result.replacementHistory).toEqual([
			userMessage("Use Python"),
			userMessage("Use Rust"),
			userMessage("Use Python"),
			result.compactionItem as unknown as Record<string, unknown>,
		]);
		expect(result.retainedUserEntryIds).toEqual(["turn-python-old", "turn-rust", "turn-python-new", null]);
	});

	test("bounds retained-user alignment for large histories without losing repeated-turn order", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		const count = 510;
		const messages = Array.from({ length: count }, (_, index) => ({
			role: "user" as const,
			content: "repeat",
			timestamp: index + 1,
		}));
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: { systemPrompt: ["Live system prompt"], messages },
			retainedUserMessages: messages,
			retainedUserTurnIds: messages.map((_, index) => `turn-${index}`),
		});
		expect(result.retainedUserEntryIds).toEqual([...messages.map((_, index) => `turn-${index}`), null]);
	});

	test("persists a payload rewrite in replacement history while preserving turn identity", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [{ role: "user", content: "raw secret", timestamp: Date.now() }],
			},
			retainedUserMessages: [{ role: "user", content: "raw secret", timestamp: Date.now() }],
			retainedUserTurnIds: ["turn-secret"],
			onPayload: payload => {
				const body = payload as { input: Array<Record<string, unknown>> };
				return {
					...body,
					input: body.input.map(item =>
						JSON.stringify(item).includes("raw secret")
							? { ...item, content: [{ type: "input_text", text: "REDACTED" }] }
							: item,
					),
				};
			},
		});
		expect(JSON.stringify(result.replacementHistory)).toContain("REDACTED");
		expect(JSON.stringify(result.replacementHistory)).not.toContain("raw secret");
		expect(result.retainedUserEntryIds).toEqual(["turn-secret", null]);
	});

	test("snapshots the original input before an in-place payload hook redaction", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		const result = await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
			providerContext: {
				systemPrompt: ["Live system prompt"],
				messages: [{ role: "user", content: "raw secret", timestamp: Date.now() }],
			},
			retainedUserMessages: [{ role: "user", content: "raw secret", timestamp: Date.now() }],
			retainedUserTurnIds: ["turn-secret"],
			onPayload: payload => {
				const body = payload as { input: Array<Record<string, unknown>> };
				for (const item of body.input) {
					if (JSON.stringify(item).includes("raw secret")) {
						item.content = [{ type: "input_text", text: "REDACTED" }];
					}
				}
				return undefined;
			},
		});
		expect(JSON.stringify(result.replacementHistory)).toContain("REDACTED");
		expect(JSON.stringify(result.replacementHistory)).not.toContain("raw secret");
		expect(result.retainedUserEntryIds).toEqual(["turn-secret", null]);
	});

	test("fails closed when a legacy in-place payload hook removes a retained user turn", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		await expect(
			requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
				providerContext: {
					systemPrompt: ["Live system prompt"],
					messages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
				},
				retainedUserMessages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
				retainedUserTurnIds: ["turn-1"],
				onPayload: payload => {
					const body = payload as { input: Array<Record<string, unknown>> };
					const index = body.input.findIndex(item => JSON.stringify(item).includes("Turn 1"));
					if (index >= 0) body.input.splice(index, 1);
					return undefined;
				},
			}),
		).rejects.toThrow("removed a retained user turn");
	});

	test("fails closed when a payload rewrite reorders retained user turns", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		await expect(
			requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
				providerContext: {
					systemPrompt: ["Live system prompt"],
					messages: [
						{ role: "user", content: "Turn A", timestamp: 1 },
						{ role: "user", content: "Turn B", timestamp: 2 },
					],
				},
				retainedUserMessages: [
					{ role: "user", content: "Turn A", timestamp: 1 },
					{ role: "user", content: "Turn B", timestamp: 2 },
				],
				retainedUserTurnIds: ["turn-a", "turn-b"],
				onPayload: payload => {
					const body = payload as { input: Array<Record<string, unknown>> };
					const trigger = body.input.at(-1);
					const rewritten = body.input
						.slice(0, -1)
						.map((item, index) => ({
							...item,
							content: [{ type: "input_text", text: `rewritten-${index}` }],
						}))
						.reverse();
					return { ...body, input: trigger ? [...rewritten, trigger] : rewritten };
				},
			}),
		).rejects.toThrow("removed a retained user turn");
	});

	test("fails closed when a payload rewrite removes a retained user turn", async () => {
		using _hook = hookFetch(async () => codexCompactionStream(CODEX_COMPACTION_EVENTS));
		await expect(
			requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [], "ignored", undefined, {
				providerContext: {
					systemPrompt: ["Live system prompt"],
					messages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
				},
				retainedUserMessages: [{ role: "user", content: "Turn 1", timestamp: Date.now() }],
				retainedUserTurnIds: ["turn-1"],
				onPayload: payload => {
					const body = payload as { input: Array<Record<string, unknown>> };
					return { ...body, input: body.input.filter(item => item.type === "compaction_trigger") };
				},
			}),
		).rejects.toThrow("removed a retained user turn");
	});

	test("fails when the stream has no compaction item, so local summarization runs", async () => {
		let failure: unknown;
		try {
			await compactOnCodex(
				[userMessage("hi")],
				[
					{ type: "response.output_item.done", item: assistantMessage("no checkpoint") },
					{ type: "response.completed", response: {} },
				],
			);
		} catch (error) {
			failure = error;
		}
		expect(String(failure)).toContain("missing compaction item");
	});

	test("fails on a stream that ends before response.completed", async () => {
		let failure: unknown;
		try {
			await compactOnCodex([userMessage("hi")], [CODEX_COMPACTION_EVENTS[1]]);
		} catch (error) {
			failure = error;
		}
		expect(String(failure)).toContain("ended before response.completed");
	});

	test("surfaces a response.failed event", async () => {
		let failure: unknown;
		try {
			await compactOnCodex(
				[userMessage("hi")],
				[{ type: "response.failed", response: { error: { code: "server_error", message: "boom" } } }],
			);
		} catch (error) {
			failure = error;
		}
		expect(String(failure)).toContain("server_error: boom");
	});

	test("accepts response.done as the terminal success event", async () => {
		const { result } = await compactOnCodex(
			[userMessage("hi")],
			[CODEX_COMPACTION_EVENTS[1], { type: "response.done", response: { id: "resp_1", status: "completed" } }],
		);
		expect(result.compactionItem).toMatchObject({ type: "compaction", encrypted_content: "opaque" });
	});

	test("returns at the terminal event even when the body stays open", async () => {
		const pending = compactOnCodex([userMessage("hi")], CODEX_COMPACTION_EVENTS, true);
		const outcome = await Promise.race([
			pending.then(({ result }) => result.compactionItem?.type),
			Bun.sleep(1_000).then(() => "still waiting"),
		]);
		expect(outcome).toBe("compaction");
	});

	async function failureOf(promise: Promise<unknown>): Promise<unknown> {
		try {
			await promise;
		} catch (error) {
			return error;
		}
		return undefined;
	}

	test("fails a stream that never sends its first event, so local summarization runs", async () => {
		const restoreIdle = setEnvForTest("GJC_OPENAI_STREAM_IDLE_TIMEOUT_MS", "50");
		const restoreFirst = setEnvForTest("PI_STREAM_FIRST_EVENT_TIMEOUT_MS", "50");
		try {
			const failure = await failureOf(compactOnCodex([userMessage("hi")], [], true));
			expect(String(failure)).toContain("timed out while waiting for the first event");
		} finally {
			restoreFirst();
			restoreIdle();
		}
	});

	test("fails a stream that stalls between events", async () => {
		const restoreIdle = setEnvForTest("GJC_OPENAI_STREAM_IDLE_TIMEOUT_MS", "50");
		const restoreFirst = setEnvForTest("PI_STREAM_FIRST_EVENT_TIMEOUT_MS", "50");
		try {
			const failure = await failureOf(compactOnCodex([userMessage("hi")], [CODEX_COMPACTION_EVENTS[0]], true));
			expect(String(failure)).toContain("stalled while waiting for the next event");
		} finally {
			restoreFirst();
			restoreIdle();
		}
	});

	test("reports a cancellation after the headers as the abort, not a failure", async () => {
		const controller = new AbortController();
		using _hook = hookFetch(async () => {
			setTimeout(() => controller.abort(new DOMException("Compaction cancelled", "AbortError")), 20);
			return codexCompactionStream([CODEX_COMPACTION_EVENTS[0]], true);
		});
		const failure = await failureOf(
			requestOpenAiRemoteCompaction(
				CODEX_MODEL,
				"test-key",
				[userMessage("hi")],
				"Base instructions.",
				controller.signal,
			),
		);
		expect((failure as Error).name).toBe("AbortError");
		expect((failure as Error).message).toBe("Compaction cancelled");
	});

	for (const status of ["failed", "cancelled", "incomplete"]) {
		test(`rejects a checkpoint whose terminal event reports status ${status}`, async () => {
			let failure: unknown;
			try {
				await compactOnCodex(
					[userMessage("hi")],
					[CODEX_COMPACTION_EVENTS[1], { type: "response.completed", response: { id: "resp_1", status } }],
				);
			} catch (error) {
				failure = error;
			}
			expect(String(failure)).toContain(`Remote compaction failed (${status}`);
		});
	}
});

function codexCompletedTurnSse(): Response {
	const events = [
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "ok" },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "ok" }],
			},
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function codexParityModel(id = "gpt-5.1"): Model<"openai-codex-responses"> {
	const base = getBundledModel("openai-codex", id);
	if (!base) throw new Error(`Expected openai-codex/${id} model to exist`);
	return {
		...base,
		baseUrl: "https://chatgpt.com/backend-api",
		preferWebsockets: false,
	} as Model<"openai-codex-responses">;
}

async function captureCodexNormalTurnBody(
	model: Model<"openai-codex-responses">,
	context: Context,
	reasoning: Effort | undefined,
	sessionId: string,
): Promise<Record<string, unknown>> {
	let body: Record<string, unknown> | undefined;
	using _hook = hookFetch(async (_input, init) => {
		body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return codexCompletedTurnSse();
	});
	const result = await streamSimple(model, context, {
		apiKey: "test-key",
		sessionId,
		reasoning,
		preferWebsockets: false,
	}).result();
	expect(result.stopReason).toBe("stop");
	if (!body) throw new Error("normal Codex turn body was not captured");
	return body;
}

async function captureCodexCompactionBody(
	model: Model<"openai-codex-responses">,
	context: Context,
	turnReasoning: { level: Effort | undefined } | undefined,
	sessionId: string,
): Promise<Record<string, unknown>> {
	let body: Record<string, unknown> | undefined;
	using _hook = hookFetch(async (_input, init) => {
		body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return codexCompactionStream(CODEX_COMPACTION_EVENTS);
	});
	await requestOpenAiRemoteCompaction(model, "test-key", [], "ignored", undefined, {
		providerContext: context,
		sessionId,
		...(turnReasoning ? { turnReasoning } : {}),
	});
	if (!body) throw new Error("compaction Codex body was not captured");
	return body;
}

function parityContext(): Context {
	return {
		systemPrompt: ["Live system prompt"],
		messages: [{ role: "user", content: "Summarize this", timestamp: Date.now() }],
		tools: [
			{
				name: "live_tool",
				description: "Live tool",
				parameters: { type: "object", properties: {} },
			},
		],
	};
}

describe("Codex inline compaction effort parity", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	for (const [label, level, modelId] of [
		["off/unset", undefined, "gpt-5.1"],
		["medium", Effort.Medium, "gpt-5.1"],
		["persistent", Effort.Persistent, "gpt-6.3-astra"],
	] as const) {
		test(`matches the ordinary turn request body for ${label} reasoning`, async () => {
			const model = codexParityModel(modelId);
			const context = parityContext();
			const sessionId = "session-parity";
			const ordinary = await captureCodexNormalTurnBody(model, context, level, sessionId);
			const compaction = await captureCodexCompactionBody(model, context, { level }, sessionId);

			const { input: ordinaryInput, ...ordinaryRest } = ordinary;
			const { input: compactionInput, ...compactionRest } = compaction;
			expect(compactionRest).toEqual(ordinaryRest);
			expect((compactionInput as Array<Record<string, unknown>>).slice(0, -1)).toEqual(
				ordinaryInput as Array<Record<string, unknown>>,
			);
			expect((compactionInput as Array<Record<string, unknown>>).at(-1)).toEqual({ type: "compaction_trigger" });
		});
	}

	test("rejects an unsupported reasoning level like an ordinary turn", async () => {
		const model = codexParityModel("gpt-5.1");
		const context = parityContext();
		let ordinaryError: unknown;
		try {
			await captureCodexNormalTurnBody(model, context, Effort.Max, "session-unsupported");
		} catch (error) {
			ordinaryError = error;
		}
		expect(ordinaryError).toBeInstanceOf(Error);
		await expect(
			captureCodexCompactionBody(model, context, { level: Effort.Max }, "session-unsupported"),
		).rejects.toThrow((ordinaryError as Error).message);
	});

	test("applies the session reasoning level on the history-only codex path", async () => {
		const model = codexParityModel("gpt-5.1");
		let body: Record<string, unknown> | undefined;
		using _hook = hookFetch(async (_input, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		await requestOpenAiRemoteCompaction(model, "test-key", [], "ignored", undefined, {
			turnReasoning: { level: Effort.Medium },
		});
		if (!body) throw new Error("compaction Codex body was not captured");
		expect(body.reasoning).toEqual({ effort: "medium", summary: "auto" });
	});
});

describe("Codex inline compaction retry", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const userMessage = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

	test("retries a transient HTTP failure and returns the successful checkpoint", async () => {
		const calls: Array<Record<string, unknown>> = [];
		using _hook = hookFetch(async (_input, init) => {
			calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			if (calls.length === 1) return new Response("boom", { status: 500, statusText: "Internal Server Error" });
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		const result = await requestOpenAiRemoteCompaction(
			CODEX_MODEL,
			"test-key",
			[userMessage("hi")],
			"Base instructions.",
		);

		expect(calls).toHaveLength(2);
		expect(result.compactionItem).toMatchObject({ type: "compaction", encrypted_content: "opaque" });
	});

	test("retries a transient stream failure without keeping the discarded attempt's checkpoint", async () => {
		let calls = 0;
		using _hook = hookFetch(async () => {
			calls += 1;
			if (calls === 1) {
				return codexCompactionStream([
					CODEX_COMPACTION_EVENTS[0],
					{
						type: "response.output_item.done",
						item: { type: "compaction", id: "cmp_stale", encrypted_content: "stale" },
					},
					{ type: "response.failed", response: { error: { code: "server_error", message: "boom" } } },
				]);
			}
			return codexCompactionStream([
				CODEX_COMPACTION_EVENTS[0],
				{
					type: "response.output_item.done",
					item: { type: "compaction", id: "cmp_fresh", encrypted_content: "fresh" },
				},
				CODEX_COMPACTION_EVENTS[2],
			]);
		});
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		const result = await requestOpenAiRemoteCompaction(
			CODEX_MODEL,
			"test-key",
			[userMessage("hi")],
			"Base instructions.",
		);

		expect(calls).toBe(2);
		expect(result.compactionItem).toMatchObject({ encrypted_content: "fresh" });
		expect(JSON.stringify(result.replacementHistory)).not.toContain("stale");
	});

	test("stops after two retries and propagates the last failure", async () => {
		let calls = 0;
		using _hook = hookFetch(async () => {
			calls += 1;
			return new Response("down", { status: 503, statusText: "Service Unavailable" });
		});
		const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		await expect(
			requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [userMessage("hi")], "Base instructions."),
		).rejects.toThrow("Remote compaction failed (503 Service Unavailable)");

		expect(calls).toBe(3);
		expect(wait).toHaveBeenCalledTimes(2);
	});

	for (const [label, status, statusText] of [
		["auth", 401, "Unauthorized"],
		["invalid request", 400, "Bad Request"],
		["context overflow", 413, "Payload Too Large"],
	] as const) {
		test(`does not retry ${label} failures`, async () => {
			let calls = 0;
			using _hook = hookFetch(async () => {
				calls += 1;
				return new Response("no", { status, statusText });
			});
			const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

			await expect(
				requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [userMessage("hi")], "Base instructions."),
			).rejects.toThrow(`Remote compaction failed (${status} ${statusText})`);

			expect(calls).toBe(1);
			expect(wait).not.toHaveBeenCalled();
		});
	}

	test("does not retry a non-retryable stream failure", async () => {
		let calls = 0;
		using _hook = hookFetch(async () => {
			calls += 1;
			return codexCompactionStream([
				{ type: "response.failed", response: { error: { code: "invalid_request_error", message: "bad" } } },
			]);
		});
		const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		await expect(
			requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [userMessage("hi")], "Base instructions."),
		).rejects.toThrow("invalid_request_error: bad");

		expect(calls).toBe(1);
		expect(wait).not.toHaveBeenCalled();
	});

	test("does not retry caller cancellation", async () => {
		const controller = new AbortController();
		let calls = 0;
		using _hook = hookFetch(async () => {
			calls += 1;
			controller.abort(new DOMException("Compaction cancelled", "AbortError"));
			return codexCompactionStream([CODEX_COMPACTION_EVENTS[0]], true);
		});
		const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		const failure = await requestOpenAiRemoteCompaction(
			CODEX_MODEL,
			"test-key",
			[userMessage("hi")],
			"Base instructions.",
			controller.signal,
		).catch((error: unknown) => error);

		expect((failure as Error).name).toBe("AbortError");
		expect(calls).toBe(1);
		expect(wait).not.toHaveBeenCalled();
	});

	test("runs the payload hook once and reuses its result across retries", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		using _hook = hookFetch(async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
			if (bodies.length === 1) return new Response("boom", { status: 502, statusText: "Bad Gateway" });
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		let hookCalls = 0;

		await requestOpenAiRemoteCompaction(
			CODEX_MODEL,
			"test-key",
			[userMessage("hi")],
			"Base instructions.",
			undefined,
			{
				onPayload: async payload => {
					hookCalls += 1;
					const request = payload as Record<string, unknown>;
					return { ...request, prompt_cache_key: "rewritten-key" };
				},
			},
		);

		expect(hookCalls).toBe(1);
		expect(bodies).toHaveLength(2);
		expect(bodies.every(body => body.prompt_cache_key === "rewritten-key")).toBe(true);
	});

	test("honors Retry-After within a small cap", async () => {
		let calls = 0;
		using _hook = hookFetch(async () => {
			calls += 1;
			if (calls === 1) {
				return new Response("slow down", {
					status: 429,
					statusText: "Too Many Requests",
					headers: { "retry-after": "2" },
				});
			}
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [userMessage("hi")], "Base instructions.");

		expect(wait).toHaveBeenCalledTimes(1);
		expect(wait.mock.calls[0]?.[0]).toBe(2000);
	});

	test("caps an overlong Retry-After", async () => {
		let calls = 0;
		using _hook = hookFetch(async () => {
			calls += 1;
			if (calls === 1) {
				return new Response("later", {
					status: 429,
					statusText: "Too Many Requests",
					headers: { "retry-after": "3600" },
				});
			}
			return codexCompactionStream(CODEX_COMPACTION_EVENTS);
		});
		const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		await requestOpenAiRemoteCompaction(CODEX_MODEL, "test-key", [userMessage("hi")], "Base instructions.");

		expect(wait.mock.calls[0]?.[0]).toBeGreaterThan(0);
		expect(wait.mock.calls[0]?.[0]).toBeLessThanOrEqual(5_000);
	});

	test("aborts the retry backoff with the caller signal", async () => {
		const controller = new AbortController();
		let calls = 0;
		using _hook = hookFetch(async () => {
			calls += 1;
			return new Response("down", { status: 503, statusText: "Service Unavailable" });
		});
		const wait = vi.spyOn(scheduler, "wait").mockImplementation(async (_delayMs, options) => {
			expect((options as { signal?: AbortSignal } | undefined)?.signal).toBe(controller.signal);
			controller.abort(new DOMException("Compaction cancelled", "AbortError"));
			throw controller.signal.reason;
		});

		const failure = await requestOpenAiRemoteCompaction(
			CODEX_MODEL,
			"test-key",
			[userMessage("hi")],
			"Base instructions.",
			controller.signal,
		).catch((error: unknown) => error);

		expect((failure as Error).name).toBe("AbortError");
		expect(calls).toBe(1);
		expect(wait).toHaveBeenCalledTimes(1);
	});
});
