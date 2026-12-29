import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Messages } from "@anthropic-ai/sdk/resources/messages/messages";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import { streamBedrock } from "../src/providers/amazon-bedrock";
import { streamAnthropic } from "../src/providers/anthropic";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { processResponsesStream } from "../src/providers/openai-responses-shared";
import type { AssistantMessage, AssistantMessageEvent, Context, Model, ToolCall } from "../src/types";
import { parseStreamingJson, shouldRefreshStreamingPartialJson } from "../src/utils/json-parse";
import { createResponsesOutput } from "./helpers";
import { encodeFrame } from "./helpers/aws-eventstream";

const anthropicModel: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const bedrockModel: Model<"bedrock-converse-stream"> = {
	id: "anthropic.claude-sonnet-4-5-20250929-v1:0",
	name: "Claude Sonnet 4.5 (Bedrock)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const baseContext: Context = {
	messages: [{ role: "user", content: "Write the large file", timestamp: 1_700_000_000_000 }],
};

type MockAnthropicEvent = Record<string, unknown>;
type MockAnthropicStream = AsyncIterable<MockAnthropicEvent>;
type MockAnthropicRequest = {
	withResponse(): Promise<{
		data: MockAnthropicStream;
		response: Response;
		request_id: string | null;
	}>;
};

function splitIntoChunks(text: string, chunkSize: number): string[] {
	const chunks: string[] = [];
	for (let offset = 0; offset < text.length; offset += chunkSize) {
		chunks.push(text.slice(offset, offset + chunkSize));
	}
	return chunks;
}

function buildMultiKbToolPayload(): {
	payload: { path: string; content: string; tailMarker: string };
	rawJson: string;
} {
	const repeatedBlock = 'const msg = "quoted \\"value\\" with {braces} and [brackets]";\n';
	const payload = {
		path: "src/generated/large-artifact.ts",
		content: repeatedBlock.repeat(55),
		tailMarker: "FINAL_EXACT_TAIL_MARKER_G004",
	};
	const rawJson = JSON.stringify(payload);
	if (rawJson.length <= 2_500) {
		throw new Error(`Expected multi-KB payload (> 2500 bytes), got ${rawJson.length}`);
	}
	return { payload, rawJson };
}

/**
 * Builds a partial JSON prefix (> 2KB) whose final delta lands inside a
 * `shouldRefreshStreamingPartialJson` throttle window, so intermediate parsing
 * skips the tail marker while the raw `partialJson` buffer already contains it.
 */
function buildThrottledPartialPrefix(): {
	chunks: string[];
	fullPartialJson: string;
	tailMarker: string;
} {
	const tailMarker = "THROTTLED_TAIL_MARKER_987654321";
	// Walk chunk-by-chunk to find a length right after a refresh above 2KB,
	// then append a short delta containing `tailMarker` that stays below the next step.
	let prefix = "";
	let lastParsed = 0;
	const chunks: string[] = [];
	const pushChunk = (chunk: string): boolean => {
		chunks.push(chunk);
		prefix += chunk;
		const refreshed = shouldRefreshStreamingPartialJson(prefix.length, lastParsed, chunk.length);
		if (refreshed) lastParsed = prefix.length;
		return refreshed;
	};

	pushChunk('{"path":"src/file.ts","content":"');

	const filler = "0123456789abcdef0123456789abcdef";
	while (prefix.length < 2_200 || lastParsed !== prefix.length) {
		pushChunk(filler);
	}
	// Right now `lastParsed === prefix.length >= 2200`, so the next throttle step
	// is `floor(lastParsed / 4) >= 550` bytes. Appending a 40-byte tail chunk MUST
	// be skipped by `shouldRefreshStreamingPartialJson`.
	const tailChunk = `::${tailMarker}`;
	const tailRefreshed = pushChunk(tailChunk);
	if (tailRefreshed) {
		throw new Error("Expected final tail chunk to be skipped by geometric throttling");
	}
	return { chunks, fullPartialJson: prefix, tailMarker };
}

function createMockAnthropicRequest(
	events: MockAnthropicEvent[],
	options?: {
		waitAfterEvent?: (event: MockAnthropicEvent) => Promise<void> | void;
		onBeforeFinish?: () => Promise<void> | void;
		throwAfterEvents?: Error;
	},
): MockAnthropicRequest {
	const response = new Response(null, { status: 200, headers: { "request-id": "req_g004" } });
	const stream: MockAnthropicStream = {
		async *[Symbol.asyncIterator]() {
			for (const event of events) {
				yield event;
				await options?.waitAfterEvent?.(event);
			}
			await options?.onBeforeFinish?.();
			if (options?.throwAfterEvents) {
				throw options.throwAfterEvents;
			}
		},
	};
	return {
		async withResponse() {
			return { data: stream, response, request_id: response.headers.get("request-id") };
		},
	};
}

function createPacedGate(): {
	wait: () => Promise<void>;
	release: () => void;
} {
	let pending = Promise.withResolvers<void>();
	return {
		wait: () => pending.promise,
		release: () => {
			const current = pending;
			pending = Promise.withResolvers<void>();
			current.resolve();
		},
	};
}

function encodeBedrockEvent(eventType: string, payload: Record<string, unknown>): Uint8Array {
	return encodeFrame(
		{
			":message-type": "event",
			":event-type": eventType,
			":content-type": "application/json",
		},
		new TextEncoder().encode(JSON.stringify(payload)),
	);
}

function encodeBedrockError(errorCode: string, errorMessage: string): Uint8Array {
	return encodeFrame(
		{
			":message-type": "error",
			":error-code": errorCode,
			":error-message": errorMessage,
		},
		new TextEncoder().encode(JSON.stringify({ message: errorMessage })),
	);
}

function toolCalls(message: AssistantMessage): ToolCall[] {
	return message.content.filter((block): block is ToolCall => block.type === "toolCall");
}

const originalSkipAuth = process.env.AWS_BEDROCK_SKIP_AUTH;
const originalBearerToken = process.env.AWS_BEARER_TOKEN_BEDROCK;

beforeAll(() => {
	process.env.AWS_BEDROCK_SKIP_AUTH = "1";
	delete process.env.AWS_BEARER_TOKEN_BEDROCK;
});

afterAll(() => {
	if (originalSkipAuth === undefined) delete process.env.AWS_BEDROCK_SKIP_AUTH;
	else process.env.AWS_BEDROCK_SKIP_AUTH = originalSkipAuth;
	if (originalBearerToken === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
	else process.env.AWS_BEARER_TOKEN_BEDROCK = originalBearerToken;
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("shouldRefreshStreamingPartialJson", () => {
	it("always refreshes payloads <= 512 bytes for non-empty deltas", () => {
		let partialLength = 0;
		let lastParsedLength = 0;
		const chunkSize = 16;

		while (partialLength + chunkSize <= 512) {
			partialLength += chunkSize;
			expect(shouldRefreshStreamingPartialJson(partialLength, lastParsedLength, chunkSize)).toBe(true);
			lastParsedLength = partialLength;
		}
		expect(partialLength).toBe(512);
		expect(shouldRefreshStreamingPartialJson(512, 511, 1)).toBe(true);
		expect(shouldRefreshStreamingPartialJson(100, 100, 0)).toBe(false);
		expect(shouldRefreshStreamingPartialJson(100, 100, 10)).toBe(false);
	});

	it("throttles payloads > 512 bytes geometrically with increasing gaps", () => {
		// First chunk > 512 bytes still refreshes when nothing has been parsed yet.
		expect(shouldRefreshStreamingPartialJson(600, 0, 600)).toBe(true);

		const chunkSize = 16;
		const totalSize = 16_384;
		let partialLength = 512;
		let lastParsedLength = 512;
		let totalChunks = 0;
		const refreshOffsets: number[] = [512];

		while (partialLength < totalSize) {
			partialLength += chunkSize;
			totalChunks++;
			if (shouldRefreshStreamingPartialJson(partialLength, lastParsedLength, chunkSize)) {
				refreshOffsets.push(partialLength);
				lastParsedLength = partialLength;
			}
		}

		const refreshes = refreshOffsets.length - 1;
		expect(refreshes).toBeGreaterThan(3);
		expect(refreshes).toBeLessThan(totalChunks / 10);

		const gaps: number[] = [];
		for (let i = 1; i < refreshOffsets.length; i++) {
			gaps.push(refreshOffsets[i] - refreshOffsets[i - 1]);
		}
		// Gaps must be non-decreasing and strictly grow as payload size increases.
		for (let i = 1; i < gaps.length; i++) {
			expect(gaps[i]).toBeGreaterThanOrEqual(gaps[i - 1]);
		}
		expect(gaps[0]).toBe(256);
		expect(gaps[gaps.length - 1]).toBeGreaterThan(gaps[0] * 4);
	});
});

describe("parseStreamingJson delimiter fast-skip edge cases", () => {
	it("returns an empty object for empty, undefined, and whitespace-only inputs", () => {
		expect(parseStreamingJson<Record<string, unknown>>(undefined)).toEqual({});
		expect(parseStreamingJson<Record<string, unknown>>("")).toEqual({});
		expect(parseStreamingJson<Record<string, unknown>>("   ")).toEqual({});
		expect(parseStreamingJson<Record<string, unknown>>(" \t\n\r ")).toEqual({});
	});

	it("parses valid JSON objects with leading and trailing whitespace", () => {
		expect(
			parseStreamingJson<Record<string, unknown>>(' \n\t {"a":1,"b":"hello","nested":{"ok":true}} \r\n '),
		).toEqual({
			a: 1,
			b: "hello",
			nested: { ok: true },
		});
	});

	it("repairs incomplete JSON prefixes without throwing", () => {
		expect(parseStreamingJson<Record<string, unknown>>('{"a":"hello')).toEqual({ a: "hello" });
		expect(parseStreamingJson<Record<string, unknown>>('{"a":1,"b":[1,2')).toEqual({ a: 1, b: [1, 2] });
		expect(parseStreamingJson<Record<string, unknown>>('  {"nested":{"flag":true,"items":["x","y')).toEqual({
			nested: { flag: true, items: ["x", "y"] },
		});
	});

	it("handles escaped quotes and braces inside complete and incomplete string values", () => {
		expect(parseStreamingJson<Record<string, unknown>>(String.raw`{"text":"say \"hi\" {a} [b] \\ end"}`)).toEqual({
			text: 'say "hi" {a} [b] \\ end',
		});
		// Unclosed string ending with `}` exercises the delimiter check falling back cleanly to partial parse.
		expect(parseStreamingJson<Record<string, unknown>>(String.raw`{"text":"say \"hi\" and brace }`)).toEqual({
			text: 'say "hi" and brace }',
		});
		expect(parseStreamingJson<Record<string, unknown>>(String.raw`{"text":"open { and \"escaped\"`)).toEqual({
			text: 'open { and "escaped"',
		});
	});

	it("preserves non-object scalar and array JSON values", () => {
		expect(parseStreamingJson<number>("123")).toBe(123);
		expect(parseStreamingJson<boolean>("true")).toBe(true);
		expect(parseStreamingJson<number[]>("[1,2]")).toEqual([1, 2]);
		expect(parseStreamingJson<null>("null")).toBeNull();
		expect(parseStreamingJson<string>('"scalar-string"')).toBe("scalar-string");
		expect(parseStreamingJson<number[]>(" [1, 2, 3] \n")).toEqual([1, 2, 3]);
		expect(parseStreamingJson<number[]>("[1,2")).toEqual([1, 2]);
	});
});

describe("Anthropic multi-KB streaming JSON finalization", () => {
	it("produces byte-exact final arguments on toolcall_end despite geometric delta throttling", async () => {
		const { payload, rawJson } = buildMultiKbToolPayload();
		const deltas = splitIntoChunks(rawJson, 32);

		const events: MockAnthropicEvent[] = [
			{
				type: "message_start",
				message: { id: "msg_large_ok", usage: { input_tokens: 10, output_tokens: 0 } },
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "toolu_large_ok", name: "write_file", input: {} },
			},
			...deltas.map(partialJson => ({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: partialJson },
			})),
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 200 } },
			{ type: "message_stop" },
		];

		const gate = createPacedGate();
		vi.spyOn(Messages.prototype, "create").mockImplementation(
			() =>
				createMockAnthropicRequest(events, {
					waitAfterEvent: event => (event.type === "content_block_delta" ? gate.wait() : undefined),
				}) as never,
		);

		const stream = streamAnthropic(anthropicModel, baseContext, {
			apiKey: "sk-ant-test",
			requestMaxRetries: 0,
			streamMaxRetries: 0,
		});

		let deltaEvents = 0;
		let throttledSkips = 0;
		let refreshedUpdates = 0;
		let prevContentLen = -1;
		let toolEndCall: ToolCall | undefined;

		for await (const event of stream) {
			if (event.type === "toolcall_delta") {
				deltaEvents++;
				const block = event.partial.content[event.contentIndex];
				if (block?.type === "toolCall") {
					const contentLen = typeof block.arguments.content === "string" ? block.arguments.content.length : -1;
					if (prevContentLen > 512) {
						if (contentLen === prevContentLen) throttledSkips++;
						else refreshedUpdates++;
					}
					prevContentLen = contentLen;
				}
				gate.release();
			} else if (event.type === "toolcall_end") {
				toolEndCall = event.toolCall;
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		expect(deltaEvents).toBe(deltas.length);
		expect(refreshedUpdates).toBeGreaterThan(2);
		expect(throttledSkips).toBeGreaterThan(20);
		expect(result.stopReason).toBe("toolUse");
		expect(toolEndCall?.arguments).toEqual(payload);
		expect(finalTool?.arguments).toEqual(payload);
		expect(finalTool && "partialJson" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});

	it("finalizes latest partialJson arguments when a multi-KB stream errors inside a throttle gap", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);
		const tailObserved = Promise.withResolvers<void>();

		const events: MockAnthropicEvent[] = [
			{
				type: "message_start",
				message: { id: "msg_large_err", usage: { input_tokens: 10, output_tokens: 0 } },
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "toolu_large_err", name: "write_file", input: {} },
			},
			...chunks.map(partialJson => ({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: partialJson },
			})),
		];

		vi.spyOn(Messages.prototype, "create").mockImplementation(
			() =>
				createMockAnthropicRequest(events, {
					onBeforeFinish: () => tailObserved.promise,
					throwAfterEvents: new Error("mid-stream socket reset"),
				}) as never,
		);

		const stream = streamAnthropic(anthropicModel, baseContext, {
			apiKey: "sk-ant-test",
			requestMaxRetries: 0,
			streamMaxRetries: 0,
		});

		let sawTailDelta = false;
		let tailDeltaArgsContainedTail = true;
		for await (const event of stream) {
			if (event.type === "toolcall_delta" && event.delta.includes(tailMarker)) {
				sawTailDelta = true;
				const block = event.partial.content[event.contentIndex];
				tailDeltaArgsContainedTail =
					block?.type === "toolCall" &&
					typeof block.arguments.content === "string" &&
					block.arguments.content.includes(tailMarker);
				tailObserved.resolve();
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		// Confirm the intermediate delta truly skipped parsing the tail chunk,
		// and catch-cleanup finalized it from partialJson before deletion.
		expect(sawTailDelta).toBe(true);
		expect(tailDeltaArgsContainedTail).toBe(false);
		expect(result.stopReason).toBe("error");
		expect(finalTool?.arguments).toEqual(expectedArgs);
		expect(String(finalTool?.arguments.content)).toContain(tailMarker);
		expect(finalTool && "partialJson" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});

	it("finalizes latest partialJson arguments when a multi-KB stream is aborted inside a throttle gap", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);
		const abortController = new AbortController();
		const tailObserved = Promise.withResolvers<void>();

		const events: MockAnthropicEvent[] = [
			{
				type: "message_start",
				message: { id: "msg_large_abort", usage: { input_tokens: 10, output_tokens: 0 } },
			},
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "toolu_large_abort", name: "write_file", input: {} },
			},
			...chunks.map(partialJson => ({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: partialJson },
			})),
		];

		vi.spyOn(Messages.prototype, "create").mockImplementation(
			() =>
				createMockAnthropicRequest(events, {
					onBeforeFinish: () => tailObserved.promise,
					throwAfterEvents: new Error("Request aborted"),
				}) as never,
		);

		const stream = streamAnthropic(anthropicModel, baseContext, {
			apiKey: "sk-ant-test",
			signal: abortController.signal,
			requestMaxRetries: 0,
			streamMaxRetries: 0,
		});

		let sawTailDelta = false;
		let tailDeltaArgsContainedTail = true;
		for await (const event of stream) {
			if (event.type === "toolcall_delta" && event.delta.includes(tailMarker)) {
				sawTailDelta = true;
				const block = event.partial.content[event.contentIndex];
				tailDeltaArgsContainedTail =
					block?.type === "toolCall" &&
					typeof block.arguments.content === "string" &&
					block.arguments.content.includes(tailMarker);
				abortController.abort();
				tailObserved.resolve();
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		expect(sawTailDelta).toBe(true);
		expect(tailDeltaArgsContainedTail).toBe(false);
		expect(result.stopReason).toBe("aborted");
		expect(finalTool?.arguments).toEqual(expectedArgs);
		expect(String(finalTool?.arguments.content)).toContain(tailMarker);
		expect(finalTool && "partialJson" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});
});

describe("Bedrock multi-KB streaming JSON finalization", () => {
	function mockBedrockFetchStream(body: ReadableStream<Uint8Array>): void {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			(async () =>
				new Response(body, {
					status: 200,
					headers: { "content-type": "application/vnd.amazon.eventstream" },
				})) as unknown as typeof fetch,
		);
	}

	function createGatedBedrockBody(
		prefixFrames: Uint8Array[],
		waitForGate: () => Promise<void>,
		suffixFrames: Uint8Array[],
	): ReadableStream<Uint8Array> {
		let phase: "prefix" | "wait" | "suffix" | "done" = "prefix";
		let index = 0;
		return new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (phase === "prefix") {
					if (index < prefixFrames.length) {
						controller.enqueue(prefixFrames[index++]);
						return;
					}
					phase = "wait";
				}
				if (phase === "wait") {
					await waitForGate();
					phase = "suffix";
					index = 0;
				}
				if (phase === "suffix") {
					if (index < suffixFrames.length) {
						controller.enqueue(suffixFrames[index++]);
						return;
					}
					phase = "done";
				}
				controller.close();
			},
		});
	}

	it("produces byte-exact final arguments on toolcall_end despite geometric delta throttling", async () => {
		const { payload, rawJson } = buildMultiKbToolPayload();
		const deltas = splitIntoChunks(rawJson, 32);

		const frames: Array<{ frame: Uint8Array; isDelta: boolean }> = [
			{ frame: encodeBedrockEvent("messageStart", { role: "assistant" }), isDelta: false },
			{
				frame: encodeBedrockEvent("contentBlockStart", {
					contentBlockIndex: 0,
					start: { toolUse: { toolUseId: "toolu_bedrock_ok", name: "write_file" } },
				}),
				isDelta: false,
			},
			...deltas.map(input => ({
				frame: encodeBedrockEvent("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { toolUse: { input } },
				}),
				isDelta: true,
			})),
			{ frame: encodeBedrockEvent("contentBlockStop", { contentBlockIndex: 0 }), isDelta: false },
			{ frame: encodeBedrockEvent("messageStop", { stopReason: "tool_use" }), isDelta: false },
		];

		const gate = createPacedGate();
		let frameIndex = 0;
		let waitAfterPrevious = false;
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (waitAfterPrevious) {
					waitAfterPrevious = false;
					await gate.wait();
				}
				if (frameIndex < frames.length) {
					const next = frames[frameIndex++];
					waitAfterPrevious = next.isDelta;
					controller.enqueue(next.frame);
					return;
				}
				controller.close();
			},
		});
		mockBedrockFetchStream(body);

		const stream = streamBedrock(bedrockModel, baseContext, {
			region: "us-east-1",
			cacheRetention: "none",
			requestMaxRetries: 0,
		});

		let deltaEvents = 0;
		let throttledSkips = 0;
		let refreshedUpdates = 0;
		let prevContentLen = -1;
		let toolEndCall: ToolCall | undefined;

		for await (const event of stream) {
			if (event.type === "toolcall_delta") {
				deltaEvents++;
				const block = event.partial.content[event.contentIndex];
				if (block?.type === "toolCall") {
					const contentLen = typeof block.arguments.content === "string" ? block.arguments.content.length : -1;
					if (prevContentLen > 512) {
						if (contentLen === prevContentLen) throttledSkips++;
						else refreshedUpdates++;
					}
					prevContentLen = contentLen;
				}
				gate.release();
			} else if (event.type === "toolcall_end") {
				toolEndCall = event.toolCall;
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		expect(deltaEvents).toBe(deltas.length);
		expect(refreshedUpdates).toBeGreaterThan(2);
		expect(throttledSkips).toBeGreaterThan(20);
		expect(result.stopReason).toBe("toolUse");
		expect(toolEndCall?.arguments).toEqual(payload);
		expect(finalTool?.arguments).toEqual(payload);
		expect(finalTool && "partialJson" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});

	it("finalizes latest partialJson arguments when a multi-KB stream errors inside a throttle gap", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);
		const tailObserved = Promise.withResolvers<void>();

		const prefixFrames: Uint8Array[] = [
			encodeBedrockEvent("messageStart", { role: "assistant" }),
			encodeBedrockEvent("contentBlockStart", {
				contentBlockIndex: 0,
				start: { toolUse: { toolUseId: "toolu_bedrock_err", name: "write_file" } },
			}),
			...chunks.map(input =>
				encodeBedrockEvent("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { toolUse: { input } },
				}),
			),
		];
		mockBedrockFetchStream(
			createGatedBedrockBody(prefixFrames, () => tailObserved.promise, [
				encodeBedrockError("internalServerException", "Mid-stream Bedrock failure"),
			]),
		);

		const stream = streamBedrock(bedrockModel, baseContext, {
			region: "us-east-1",
			cacheRetention: "none",
			requestMaxRetries: 0,
		});

		let sawTailDelta = false;
		let tailDeltaArgsContainedTail = true;
		const seenEvents: AssistantMessageEvent[] = [];
		for await (const event of stream) {
			seenEvents.push(event);
			if (event.type === "toolcall_delta" && event.delta.includes(tailMarker)) {
				sawTailDelta = true;
				const block = event.partial.content[event.contentIndex];
				tailDeltaArgsContainedTail =
					block?.type === "toolCall" &&
					typeof block.arguments.content === "string" &&
					block.arguments.content.includes(tailMarker);
				tailObserved.resolve();
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		expect(sawTailDelta).toBe(true);
		expect(tailDeltaArgsContainedTail).toBe(false);
		expect(seenEvents.some(event => event.type === "error")).toBe(true);
		expect(result.stopReason).toBe("error");
		expect(finalTool?.arguments).toEqual(expectedArgs);
		expect(String(finalTool?.arguments.content)).toContain(tailMarker);
		expect(finalTool && "partialJson" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});

	it("finalizes latest partialJson arguments for an unclosed multi-KB toolCall lacking contentBlockStop", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);
		const tailObserved = Promise.withResolvers<void>();

		const prefixFrames: Uint8Array[] = [
			encodeBedrockEvent("messageStart", { role: "assistant" }),
			encodeBedrockEvent("contentBlockStart", {
				contentBlockIndex: 0,
				start: { toolUse: { toolUseId: "toolu_bedrock_unclosed", name: "write_file" } },
			}),
			...chunks.map(input =>
				encodeBedrockEvent("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { toolUse: { input } },
				}),
			),
		];
		mockBedrockFetchStream(
			createGatedBedrockBody(
				prefixFrames,
				() => tailObserved.promise,
				// Intentionally omit `contentBlockStop` before `messageStop`.
				[encodeBedrockEvent("messageStop", { stopReason: "max_tokens" })],
			),
		);

		const stream = streamBedrock(bedrockModel, baseContext, {
			region: "us-east-1",
			cacheRetention: "none",
			requestMaxRetries: 0,
		});

		let sawTailDelta = false;
		let tailDeltaArgsContainedTail = true;
		for await (const event of stream) {
			if (event.type === "toolcall_delta" && event.delta.includes(tailMarker)) {
				sawTailDelta = true;
				const block = event.partial.content[event.contentIndex];
				tailDeltaArgsContainedTail =
					block?.type === "toolCall" &&
					typeof block.arguments.content === "string" &&
					block.arguments.content.includes(tailMarker);
				tailObserved.resolve();
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		expect(sawTailDelta).toBe(true);
		expect(tailDeltaArgsContainedTail).toBe(false);
		expect(result.stopReason).toBe("length");
		expect(finalTool?.arguments).toEqual(expectedArgs);
		expect(String(finalTool?.arguments.content)).toContain(tailMarker);
		expect(finalTool && "partialJson" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});

	it("finalizes latest partialJson arguments when a multi-KB stream is aborted inside a throttle gap", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);
		const abortController = new AbortController();
		const tailObserved = Promise.withResolvers<void>();

		const prefixFrames: Uint8Array[] = [
			encodeBedrockEvent("messageStart", { role: "assistant" }),
			encodeBedrockEvent("contentBlockStart", {
				contentBlockIndex: 0,
				start: { toolUse: { toolUseId: "toolu_bedrock_abort", name: "write_file" } },
			}),
			...chunks.map(input =>
				encodeBedrockEvent("contentBlockDelta", {
					contentBlockIndex: 0,
					delta: { toolUse: { input } },
				}),
			),
		];
		mockBedrockFetchStream(createGatedBedrockBody(prefixFrames, () => tailObserved.promise, []));

		const stream = streamBedrock(bedrockModel, baseContext, {
			region: "us-east-1",
			cacheRetention: "none",
			signal: abortController.signal,
			requestMaxRetries: 0,
		});

		let sawTailDelta = false;
		let tailDeltaArgsContainedTail = true;
		for await (const event of stream) {
			if (event.type === "toolcall_delta" && event.delta.includes(tailMarker)) {
				sawTailDelta = true;
				const block = event.partial.content[event.contentIndex];
				tailDeltaArgsContainedTail =
					block?.type === "toolCall" &&
					typeof block.arguments.content === "string" &&
					block.arguments.content.includes(tailMarker);
				abortController.abort();
				tailObserved.resolve();
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		expect(sawTailDelta).toBe(true);
		expect(tailDeltaArgsContainedTail).toBe(false);
		expect(result.stopReason).toBe("aborted");
		expect(finalTool?.arguments).toEqual(expectedArgs);
		expect(String(finalTool?.arguments.content)).toContain(tailMarker);
		expect(finalTool && "partialJson" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});
});

const openaiCompletionsModel: Model<"openai-completions"> = {
	id: "gpt-4o",
	name: "GPT-4o",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8_192,
};

const openaiResponsesModel: Model<"openai-responses"> = {
	id: "gpt-5",
	name: "GPT-5",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 8_192,
};

function makeOpenAISseLine(toolCallDelta: {
	index: number;
	id?: string;
	type?: "function";
	function?: { name?: string; arguments?: string };
}): Uint8Array {
	const payload = {
		id: "chatcmpl_g004",
		object: "chat.completion.chunk",
		created: 0,
		model: "gpt-4o",
		choices: [{ index: 0, delta: { tool_calls: [toolCallDelta] }, finish_reason: null }],
	};
	return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`);
}

describe("streamOpenAICompletions streaming JSON throttle-gap finalization", () => {
	const originalFetch = global.fetch;

	afterEach(() => {
		global.fetch = originalFetch;
	});

	it("finalizes latest partialArgs when an errored multi-KB stream drops inside a throttle gap", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);
		const tailObserved = Promise.withResolvers<void>();

		const sseFrames = chunks.map((argumentsDelta, idx) =>
			makeOpenAISseLine(
				idx === 0
					? {
							index: 0,
							id: "call_oai_err",
							type: "function",
							function: { name: "write_file", arguments: argumentsDelta },
						}
					: { index: 0, function: { arguments: argumentsDelta } },
			),
		);

		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				for (const frame of sseFrames) {
					controller.enqueue(frame);
					await Bun.sleep(0);
				}
				await tailObserved.promise;
				controller.error(new Error("socket reset mid-throttle-gap"));
			},
		});

		global.fetch = Object.assign(
			async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
			{ preconnect: originalFetch.preconnect },
		);

		const stream = streamOpenAICompletions(openaiCompletionsModel, baseContext, { apiKey: "test-key" });

		let sawTailDelta = false;
		let tailDeltaArgsContainedTail = true;
		for await (const event of stream) {
			if (event.type === "toolcall_delta" && event.delta.includes(tailMarker)) {
				sawTailDelta = true;
				const block = event.partial.content[event.contentIndex];
				tailDeltaArgsContainedTail =
					block?.type === "toolCall" &&
					typeof block.arguments.content === "string" &&
					block.arguments.content.includes(tailMarker);
				tailObserved.resolve();
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		expect(sawTailDelta).toBe(true);
		expect(tailDeltaArgsContainedTail).toBe(false);
		expect(result.stopReason).toBe("error");
		expect(finalTool?.arguments).toEqual(expectedArgs);
		expect(String(finalTool?.arguments.content)).toContain(tailMarker);
		expect(finalTool && "partialArgs" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});

	it("finalizes latest partialArgs when an aborted multi-KB stream stops inside a throttle gap", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);
		const abortController = new AbortController();
		const tailObserved = Promise.withResolvers<void>();

		const sseFrames = chunks.map((argumentsDelta, idx) =>
			makeOpenAISseLine(
				idx === 0
					? {
							index: 0,
							id: "call_oai_abort",
							type: "function",
							function: { name: "write_file", arguments: argumentsDelta },
						}
					: { index: 0, function: { arguments: argumentsDelta } },
			),
		);

		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				for (const frame of sseFrames) {
					controller.enqueue(frame);
					await Bun.sleep(0);
				}
				await tailObserved.promise;
			},
		});

		global.fetch = Object.assign(
			async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
			{ preconnect: originalFetch.preconnect },
		);

		const stream = streamOpenAICompletions(openaiCompletionsModel, baseContext, {
			apiKey: "test-key",
			signal: abortController.signal,
		});

		let sawTailDelta = false;
		let tailDeltaArgsContainedTail = true;
		for await (const event of stream) {
			if (event.type === "toolcall_delta" && event.delta.includes(tailMarker)) {
				sawTailDelta = true;
				const block = event.partial.content[event.contentIndex];
				tailDeltaArgsContainedTail =
					block?.type === "toolCall" &&
					typeof block.arguments.content === "string" &&
					block.arguments.content.includes(tailMarker);
				abortController.abort();
				tailObserved.resolve();
			}
		}

		const result = await stream.result();
		const [finalTool] = toolCalls(result);

		expect(sawTailDelta).toBe(true);
		expect(tailDeltaArgsContainedTail).toBe(false);
		expect(result.stopReason).toBe("aborted");
		expect(finalTool?.arguments).toEqual(expectedArgs);
		expect(String(finalTool?.arguments.content)).toContain(tailMarker);
		expect(finalTool && "partialArgs" in finalTool).toBe(false);
		expect(finalTool && "index" in finalTool).toBe(false);
	});
});

describe("processResponsesStream streaming JSON throttle-gap finalization", () => {
	async function* makeResponsesEvents(events: unknown[], throwAtEnd?: Error): AsyncIterable<ResponseStreamEvent> {
		for (const event of events) {
			yield event as ResponseStreamEvent;
		}
		if (throwAtEnd) throw throwAtEnd;
	}

	function buildResponsesDeltaEvents(chunks: string[], itemId: string, callId: string): unknown[] {
		return [
			{
				type: "response.output_item.added",
				output_index: 0,
				item: {
					type: "function_call",
					id: itemId,
					call_id: callId,
					name: "write_file",
					arguments: "",
				},
			},
			...chunks.map(delta => ({
				type: "response.function_call_arguments.delta",
				item_id: itemId,
				output_index: 0,
				delta,
			})),
		];
	}

	it("finalizes latest partialJson on response.incomplete inside a throttle gap", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);
		const output = createResponsesOutput();
		let sawTailDelta = false;
		let tailDeltaArgsContainedTail = true;
		const stream = {
			push: (event: AssistantMessageEvent) => {
				if (event.type === "toolcall_delta" && event.delta.includes(tailMarker)) {
					sawTailDelta = true;
					const block = event.partial.content[event.contentIndex];
					tailDeltaArgsContainedTail =
						block?.type === "toolCall" &&
						typeof block.arguments.content === "string" &&
						block.arguments.content.includes(tailMarker);
				}
			},
			end: () => {},
		} as never;

		const events = [
			...buildResponsesDeltaEvents(chunks, "fc_incomplete", "call_incomplete"),
			{
				type: "response.incomplete",
				response: {
					id: "resp_incomplete",
					status: "incomplete",
					incomplete_details: { reason: "max_output_tokens" },
				},
			},
		];

		await processResponsesStream(makeResponsesEvents(events), output, stream, openaiResponsesModel);
		const [finalTool] = toolCalls(output);

		expect(sawTailDelta).toBe(true);
		expect(tailDeltaArgsContainedTail).toBe(false);
		expect(output.stopReason).toBe("length");
		expect(finalTool?.incompleteArguments).toBe(true);
		expect(finalTool?.arguments).toEqual(expectedArgs);
		expect(String(finalTool?.arguments.content)).toContain(tailMarker);
	});

	it("finalizes latest partialJson on stream error and unexpected EOF inside a throttle gap", async () => {
		const { chunks, fullPartialJson, tailMarker } = buildThrottledPartialPrefix();
		const expectedArgs = parseStreamingJson<Record<string, unknown>>(fullPartialJson);

		// Case 1: Error thrown mid-throttle-gap
		const errorOutput = createResponsesOutput();
		const noopStream = { push: () => {}, end: () => {} } as never;
		await expect(
			processResponsesStream(
				makeResponsesEvents(
					buildResponsesDeltaEvents(chunks, "fc_err", "call_err"),
					new Error("upstream reset mid-gap"),
				),
				errorOutput,
				noopStream,
				openaiResponsesModel,
			),
		).rejects.toThrow("upstream reset mid-gap");

		const [errTool] = toolCalls(errorOutput);
		expect(errTool?.arguments).toEqual(expectedArgs);
		expect(String(errTool?.arguments.content)).toContain(tailMarker);

		// Case 2: Unexpected EOF mid-throttle-gap (no terminal event)
		const eofOutput = createResponsesOutput();
		const sawTerminal = await processResponsesStream(
			makeResponsesEvents(buildResponsesDeltaEvents(chunks, "fc_eof", "call_eof")),
			eofOutput,
			noopStream,
			openaiResponsesModel,
		);
		expect(sawTerminal).toBe(false);
		const [eofTool] = toolCalls(eofOutput);
		expect(eofTool?.arguments).toEqual(expectedArgs);
		expect(String(eofTool?.arguments.content)).toContain(tailMarker);
	});
});
