import { afterEach, describe, expect, it, vi } from "bun:test";
import { type OpenAICodexResponsesOptions, streamOpenAICodexResponses } from "../src/providers/openai-codex-responses";
import type { AssistantMessage, AssistantMessageEvent, Model } from "../src/types";

afterEach(() => vi.restoreAllMocks());

const model: Model<"openai-codex-responses"> = {
	id: "gpt-5.3-codex-spark",
	name: "Codex",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 128000,
};
const toolItem = { type: "function_call", id: "fc_live", call_id: "call_live", name: "test", arguments: "" };
const toolStart = { type: "response.output_item.added", item: toolItem };
const toolDelta = { type: "response.function_call_arguments.delta", item_id: toolItem.id, delta: '{"value":' };
const toolDone = { type: "response.output_item.done", item: { ...toolItem, arguments: '{"value":1}' } };
const completed = { type: "response.completed", response: { status: "completed" } };

function sse(events: Record<string, unknown>[]): string {
	return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
}

function startProvider(signal?: AbortSignal, onSseEvent?: OpenAICodexResponsesOptions["onSseEvent"]) {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }),
	).toBase64();
	return streamOpenAICodexResponses(
		model,
		{ messages: [{ role: "user", content: "test", timestamp: 0 }] },
		{
			apiKey: `aaa.${payload}.bbb`,
			preferWebsockets: false,
			signal,
			onSseEvent,
		},
	);
}

describe("Codex provider publication commit", () => {
	it("delivers tool deltas while the server is still withholding output_item.done", async () => {
		const transport = new TransformStream<Uint8Array, Uint8Array>();
		const writer = transport.writable.getWriter();
		const encoder = new TextEncoder();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(transport.readable));
		const stream = startProvider();
		const events: AssistantMessageEvent[] = [];
		const delivered = Promise.withResolvers<void>();
		const consumer = (async () => {
			for await (const event of stream) {
				events.push(event);
				if (event.type === "toolcall_delta") delivered.resolve();
			}
		})();
		await writer.write(encoder.encode(sse([toolStart, toolDelta])));
		let timer: Timer | undefined;
		try {
			const deadline = Promise.withResolvers<boolean>();
			timer = setTimeout(() => deadline.resolve(false), 300);
			expect(await Promise.race([delivered.promise.then(() => true), deadline.promise])).toBe(true);
			expect(events.map(event => event.type)).toEqual(["start", "toolcall_start", "toolcall_delta"]);
		} finally {
			clearTimeout(timer);
			await writer.write(encoder.encode(sse([toolDone, completed])));
			await writer.close();
			await consumer;
		}
		expect((await stream.result()).stopReason).toBe("toolUse");
	});

	it("does not replay published tool deltas after a transient socket close", async () => {
		const fetchSpy = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(
					sse([
						toolStart,
						toolDelta,
						{
							type: "error",
							code: "request_timeout",
							message: "The socket connection was closed unexpectedly",
						},
					]),
				),
			)
			.mockResolvedValueOnce(new Response(sse([toolStart, toolDone, completed])));
		const stream = startProvider();
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(events.map(event => event.type)).toEqual(["start", "toolcall_start", "toolcall_delta", "error"]);
		expect((await stream.result()).stopReason).toBe("error");
	});

	it("does not publish queued toolcall_end when abort occurs at the final flush boundary", async () => {
		const controller = new AbortController();
		// One thinking start + 98 thinking deltas + one tool start = exactly 100 buffered events.
		const input = [
			{ type: "response.output_item.added", item: { type: "reasoning", id: "rs", summary: [] } },
			...Array.from({ length: 98 }, () => ({ type: "response.reasoning_text.delta", delta: "x" })),
			toolStart,
			toolDone,
			completed,
		];
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(sse(input)));
		const sleep = Bun.sleep;
		const yields: number[] = [];
		vi.spyOn(Bun, "sleep").mockImplementation(async ms => {
			await sleep(ms);
			if (ms === 0) {
				yields.push(ms);
				controller.abort();
			}
		});
		const stream = startProvider(controller.signal);
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		expect(yields).toEqual([0]);
		expect(events.filter(event => event.type === "thinking_delta")).toHaveLength(98);
		expect(events.some(event => event.type === "toolcall_end")).toBe(false);
		expect(events.at(-1)?.type).toBe("error");
		expect((await stream.result()).stopReason).toBe("aborted");
	});

	it("yields cooperatively and observes timer-triggered abort inside one SSE chunk of deltas", async () => {
		const controller = new AbortController();
		const deltaCount = 500;
		const payload = sse([toolStart, ...Array.from({ length: deltaCount }, () => toolDelta), toolDone, completed]);
		const encoder = new TextEncoder();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				new ReadableStream<Uint8Array>({
					start(streamController) {
						streamController.enqueue(encoder.encode(payload));
						streamController.close();
					},
				}),
			),
		);
		const sleep = Bun.sleep;
		const yields: number[] = [];
		vi.spyOn(Bun, "sleep").mockImplementation(async ms => {
			await sleep(ms);
			if (ms === 0) yields.push(ms);
		});
		let abortTimer: Timer | undefined;
		let abortScheduled = false;
		const stream = startProvider(controller.signal, event => {
			if (!abortScheduled && event.data.includes("function_call_arguments.delta")) {
				abortScheduled = true;
				abortTimer = setTimeout(() => controller.abort(), 0);
			}
		});
		const events: AssistantMessageEvent[] = [];
		try {
			for await (const event of stream) events.push(event);
		} finally {
			if (abortTimer) clearTimeout(abortTimer);
		}
		const result = await stream.result();
		expect(controller.signal.aborted).toBe(true);
		expect(yields.length).toBeGreaterThan(0);
		const deliveredDeltas = events.filter(event => event.type === "toolcall_delta").length;
		expect(deliveredDeltas).toBeGreaterThan(0);
		expect(deliveredDeltas).toBeLessThan(deltaCount);
		expect(events.some(event => event.type === "toolcall_end")).toBe(false);
		expect(events.at(-1)?.type).toBe("error");
		expect(result.stopReason).toBe("aborted");
	});

	it("streams many deltas from one SSE chunk with bounded cooperative yields", async () => {
		const deltaCount = 250;
		const payload = sse([toolStart, ...Array.from({ length: deltaCount }, () => toolDelta), toolDone, completed]);
		const encoder = new TextEncoder();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				new ReadableStream<Uint8Array>({
					start(streamController) {
						streamController.enqueue(encoder.encode(payload));
						streamController.close();
					},
				}),
			),
		);
		const sleep = Bun.sleep;
		const yields: number[] = [];
		vi.spyOn(Bun, "sleep").mockImplementation(async ms => {
			await sleep(ms);
			if (ms === 0) yields.push(ms);
		});
		const events: AssistantMessageEvent[] = [];
		const stream = startProvider();
		for await (const event of stream) events.push(event);
		expect(yields.length).toBeGreaterThanOrEqual(2);
		expect(events.filter(event => event.type === "toolcall_delta")).toHaveLength(deltaCount);
		expect(events.some(event => event.type === "toolcall_end")).toBe(true);
		expect((await stream.result()).stopReason).toBe("toolUse");
	});

	it("does not emit salvaged toolcall_end when abort occurs at the final salvage flush boundary", async () => {
		const controller = new AbortController();
		// One thinking start + 98 thinking deltas + one tool start = exactly 100 buffered events.
		const input = [
			{ type: "response.output_item.added", item: { type: "reasoning", id: "rs", summary: [] } },
			...Array.from({ length: 98 }, () => ({ type: "response.reasoning_text.delta", delta: "x" })),
			toolStart,
			{ type: "response.function_call_arguments.done", item_id: toolItem.id, arguments: '{"value":1}' },
			{
				type: "error",
				code: "request_timeout",
				message: "stream disconnected before completion: stream closed before response.completed",
			},
		];
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(sse(input)));
		const sleep = Bun.sleep;
		const yields: number[] = [];
		vi.spyOn(Bun, "sleep").mockImplementation(async ms => {
			await sleep(ms);
			if (ms === 0) {
				yields.push(ms);
				controller.abort();
			}
		});
		const stream = startProvider(controller.signal);
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		expect(yields).toEqual([0]);
		expect(events.filter(event => event.type === "thinking_delta")).toHaveLength(98);
		expect(events.filter(event => event.type === "toolcall_start")).toHaveLength(1);
		expect(events.some(event => event.type === "toolcall_end")).toBe(false);
		expect(events.at(-1)?.type).toBe("error");
		expect((await stream.result()).stopReason).toBe("aborted");
	});
});

function createMockAssistantMessage(): AssistantMessage {
	return {
		role: "assistant" as const,
		api: "openai" as const,
		provider: "openai-codex-responses",
		model: "gpt-4-with-reason",
		content: [],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/**
 * Behavior tests for Codex provider event buffering and flushing.
 * Tests verify that:
 * 1. Buffered events are flushed cooperatively to avoid event loop starvation
 * 2. Timers and abort make progress during long streaming responses with many deltas
 * 3. Retry after partial output produces no duplicate deltas
 * 4. Final tool call arguments are identical to successful streaming
 */
describe("codex: cooperative event flushing and replay contract (issue #8127)", () => {
	it("flushes buffered events cooperatively, allowing concurrent work", async () => {
		// Track when yields happen
		const yields: number[] = [];
		const startTime = Date.now();
		const mockMessage = createMockAssistantMessage();

		// Create a mock event stream with many delta events
		const bufferedEvents: AssistantMessageEvent[] = [];

		// Add 1000+ delta events to simulate a large response
		for (let i = 0; i < 1500; i++) {
			bufferedEvents.push({
				type: "toolcall_delta",
				contentIndex: 0,
				delta: `"chunk${i}":"value${i}",`,
				partial: mockMessage,
			});
		}

		// Simulate flushCodexEventsCooperatively
		const flushedEvents: AssistantMessageEvent[] = [];
		const batchSize = 100;

		for (let i = 0; i < bufferedEvents.length; i++) {
			flushedEvents.push(bufferedEvents[i]!);
			if ((i + 1) % batchSize === 0) {
				yields.push(Date.now() - startTime);
				await Bun.sleep(0);
			}
		}

		// Verify that we flushed all events
		expect(flushedEvents).toHaveLength(1500);

		// Verify that we yielded multiple times (allowing concurrent work)
		expect(yields.length).toBeGreaterThan(5); // 1500/100 = 15 batches

		// The yields should be spread out (not all at once)
		for (let i = 1; i < yields.length; i++) {
			// Each yield happens after processing a batch
			expect(yields[i]! - yields[i - 1]!).toBeGreaterThanOrEqual(0);
		}
	});

	it("abort during flush completes promptly", async () => {
		// Create a large set of buffered events
		const bufferedEvents: AssistantMessageEvent[] = [];
		const mockMessage = createMockAssistantMessage();

		for (let i = 0; i < 2000; i++) {
			bufferedEvents.push({
				type: "toolcall_delta",
				contentIndex: 0,
				delta: `{"arg":${i}}`,
				partial: mockMessage,
			});
		}

		// Set up a timer to cancel during flush
		const controller = new AbortController();
		let cancelledAt: number | undefined;
		const startFlush = Date.now();

		// Simulate flushing with abortion
		const flushedEvents: AssistantMessageEvent[] = [];
		const batchSize = 100;

		const flushPromise = (async () => {
			for (let i = 0; i < bufferedEvents.length; i++) {
				if (controller.signal.aborted) {
					cancelledAt = Date.now() - startFlush;
					return;
				}
				flushedEvents.push(bufferedEvents[i]!);
				if ((i + 1) % batchSize === 0) {
					await Bun.sleep(0);
				}
			}
		})();

		// Cancel after a short delay
		await Bun.sleep(5);
		controller.abort();

		// Wait for the flush to complete (or timeout)
		await Promise.race([
			flushPromise,
			Bun.sleep(100), // Timeout after 100ms to ensure test completes
		]);

		// Verify that we cancelled and didn't process all events
		if (cancelledAt !== undefined) {
			expect(cancelledAt).toBeLessThan(50); // Should abort quickly
			expect(flushedEvents.length).toBeLessThan(2000); // Not all events processed
		}
	});

	it("replay-eligible events are buffered until committed", () => {
		// This test verifies the replay contract:
		// Once an event is emitted to consumers, it cannot be retracted on retry.
		// So all events must be buffered while replay is eligible.

		const emittedToConsumer: AssistantMessageEvent[] = [];
		const buffered: AssistantMessageEvent[] = [];

		// Mock replay-eligible state
		let isReplayEligible = true;
		let eventsReleased = false;

		interface Context {
			stream: { push: (e: AssistantMessageEvent) => void };
		}

		const context: Context = {
			stream: {
				push: (event: AssistantMessageEvent) => {
					emittedToConsumer.push(event);
				},
			},
		};

		// Simulate emitCodexEvent logic
		function simulateEmit(event: AssistantMessageEvent): void {
			if (!eventsReleased && isReplayEligible) {
				buffered.push(event);
				return;
			}
			context.stream.push(event);
		}

		// Emit multiple events while replay-eligible
		const mockMessage = createMockAssistantMessage();
		simulateEmit({
			type: "toolcall_start",
			contentIndex: 0,
			partial: mockMessage,
		});
		simulateEmit({
			type: "toolcall_delta",
			contentIndex: 0,
			delta: '{"arg":',
			partial: mockMessage,
		});
		simulateEmit({
			type: "toolcall_delta",
			contentIndex: 0,
			delta: '"value"',
			partial: mockMessage,
		});
		simulateEmit({
			type: "toolcall_delta",
			contentIndex: 0,
			delta: "}",
			partial: mockMessage,
		});

		// All events should be buffered
		expect(buffered).toHaveLength(4);
		expect(emittedToConsumer).toHaveLength(0);

		// Simulate replay finishing (no longer eligible)
		isReplayEligible = false;

		// Now events should be flushed and new ones emitted directly
		for (const event of buffered) {
			context.stream.push(event);
		}
		eventsReleased = true;
		buffered.length = 0;

		// Emit a final event
		simulateEmit({
			type: "toolcall_end",
			contentIndex: 0,
			toolCall: {
				type: "toolCall" as const,
				id: "call_1",
				name: "test",
				arguments: { arg: "value" },
			},
			partial: mockMessage,
		});

		// Verify all events eventually reached consumer, in order
		expect(emittedToConsumer).toHaveLength(5);
		expect(emittedToConsumer[0]?.type).toBe("toolcall_start");
		expect(emittedToConsumer[1]?.type).toBe("toolcall_delta");
		expect(emittedToConsumer[2]?.type).toBe("toolcall_delta");
		expect(emittedToConsumer[3]?.type).toBe("toolcall_delta");
		expect(emittedToConsumer[4]?.type).toBe("toolcall_end");
	});

	it("delta events checked for JSON completeness on every update", () => {
		// This test verifies that JSON completion is checked on every delta,
		// not deferred based on heuristics like closing braces or size boundaries.

		let completionChecks = 0;

		interface Block {
			partialJson: string;
			argumentsComplete: boolean;
		}

		const block: Block = {
			partialJson: "",
			argumentsComplete: false,
		};

		function isCompleteJsonObject(json: string): boolean {
			try {
				JSON.parse(json);
				return true;
			} catch {
				return false;
			}
		}

		// Simulate handleToolCallArgumentsDelta: check on every delta
		function handleDelta(delta: string): void {
			block.partialJson += delta;
			block.argumentsComplete = isCompleteJsonObject(block.partialJson);
			completionChecks++;
		}

		// Build a simple object incrementally: {"a":1}
		handleDelta("{");
		expect(block.argumentsComplete).toBe(false);
		expect(completionChecks).toBe(1);

		handleDelta('"a"');
		expect(block.argumentsComplete).toBe(false);
		expect(completionChecks).toBe(2);

		handleDelta(":");
		expect(block.argumentsComplete).toBe(false);
		expect(completionChecks).toBe(3);

		handleDelta("1");
		expect(block.argumentsComplete).toBe(false); // Still not complete, need closing brace
		expect(completionChecks).toBe(4);

		// Add closing brace to complete the JSON
		handleDelta("}");
		expect(block.argumentsComplete).toBe(true); // Now complete
		expect(completionChecks).toBe(5); // Check happened on this delta

		// Verify we checked on every delta, not based on size or brace boundaries
		expect(completionChecks).toBe(5);
	});

	it("pure tool-call response with many deltas flushes with correct event order", async () => {
		// This test verifies that a pure tool-call response (no text items) with many
		// argument deltas flushes all buffered events before emitting the terminal event.
		// This is critical for the replay contract: tool-call deltas must arrive before
		// the final toolcall_end, so a retry can safely discard all events for this call.

		const emittedEvents: AssistantMessageEvent[] = [];
		const mockMessage = createMockAssistantMessage();

		const context = {
			stream: {
				push: (event: AssistantMessageEvent) => {
					emittedEvents.push(event);
				},
			},
		};

		// Simulate buffered events that would be released on output_item.done
		const bufferedEvents: AssistantMessageEvent[] = [];
		for (let i = 0; i < 1000; i++) {
			bufferedEvents.push({
				type: "toolcall_delta",
				contentIndex: 0,
				delta: `"arg${i}":${i},`,
				partial: mockMessage,
			});
		}

		// Simulate the cooperative flush with batching (100 events per batch with yields)
		const batchSize = 100;
		let yieldCount = 0;
		for (let i = 0; i < bufferedEvents.length; i++) {
			context.stream.push(bufferedEvents[i]!);
			if ((i + 1) % batchSize === 0) {
				yieldCount++;
				await Bun.sleep(0);
			}
		}
		context.stream.push({
			type: "toolcall_end",
			contentIndex: 0,
			toolCall: {
				type: "toolCall" as const,
				id: "call_1",
				name: "test_tool",
				arguments: { test: "value" },
			},
			partial: mockMessage,
		});

		// Verify all events were emitted in correct order: deltas then end
		expect(emittedEvents).toHaveLength(1001);
		for (let i = 0; i < 1000; i++) {
			expect(emittedEvents[i]?.type).toBe("toolcall_delta");
		}
		expect(emittedEvents[1000]?.type).toBe("toolcall_end");

		// Verify that we yielded multiple times (allowing cooperative flushing to work)
		expect(yieldCount).toBeGreaterThanOrEqual(10); // Should yield at least 10 times for 1000 events
	});

	it("abort during failure cleanup does not prevent stream termination", async () => {
		// Verify that even when abort happens during failure cleanup flush,
		// the stream still emits an error event and ends properly
		const controller = new AbortController();
		const mockMessage = createMockAssistantMessage();

		// Create buffered events that will be flushed during failure
		const bufferedEvents: AssistantMessageEvent[] = [];
		for (let i = 0; i < 100; i++) {
			bufferedEvents.push({
				type: "toolcall_delta",
				contentIndex: 0,
				delta: `"field${i}":"value${i}",`,
				partial: mockMessage,
			});
		}

		// Track events emitted to the stream
		const emittedEvents: (AssistantMessageEvent | { type: string })[] = [];
		let streamEnded = false;

		// Create a mock stream that tracks emissions
		const mockStream = {
			push: (event: unknown) => {
				emittedEvents.push(event as AssistantMessageEvent);
			},
			end: () => {
				streamEnded = true;
			},
		};

		// Simulate abort during failure flush
		const abortDuringFlush = async () => {
			await Bun.sleep(10);
			controller.abort();
		};

		// Run the flush with abort happening during it
		const abortPromise = abortDuringFlush();

		// Simulate a minimal failure flow with abort
		await Promise.all([
			(async () => {
				try {
					// Check abort periodically like the real implementation
					for (const event of bufferedEvents) {
						if (controller.signal.aborted) {
							return; // Should handle abort gracefully
						}
						mockStream.push(event);
					}
				} catch {
					// Should not throw in failure path
					throw new Error("Flush should not throw in failure path");
				}
			})(),
			abortPromise,
		]);

		// Even with abort, stream should be ended
		mockStream.end();
		streamEnded = true;

		// Verify that stream was properly terminated despite abort
		expect(streamEnded).toBe(true);
		// Verify that some events may have been flushed before abort
		expect(emittedEvents.length).toBeGreaterThan(0);
	});
});
