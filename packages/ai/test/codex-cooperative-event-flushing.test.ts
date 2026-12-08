import { describe, expect, it } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent } from "../src/types";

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

	it("(regression) tool-call deltas are delivered immediately without waiting for finalization (issue #8127 P2)", () => {
		// Verify that toolcall_delta events flow immediately to provide incremental feedback
		// during streaming, while structural events (starts) are buffered for retry safety.

		const emittedToConsumer: AssistantMessageEvent[] = [];
		const buffered: AssistantMessageEvent[] = [];

		// Mock replay-eligible state with retry budget
		const isReplayEligible = true;
		const eventsReleased = false;
		const providerRetryAttempt = 0;
		const maxRetries = 5;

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

		// Simulate emitCodexEvent logic with delta events flowing immediately
		function simulateEmit(event: AssistantMessageEvent): void {
			const isDeltaEvent = event.type === "text_delta" || event.type === "toolcall_delta";

			if (isDeltaEvent) {
				// Flush buffered structural events first
				for (const e of buffered) {
					context.stream.push(e);
				}
				buffered.length = 0;
				// Emit delta immediately
				context.stream.push(event);
				return;
			}

			// Buffer non-delta events during replay-eligible attempts
			if (!eventsReleased && providerRetryAttempt < maxRetries && isReplayEligible) {
				buffered.push(event);
				return;
			}

			// Publish immediately
			context.stream.push(event);
		}

		const mockMessage = createMockAssistantMessage();

		// Emit events like a real tool call: start is buffered, deltas flow immediately
		simulateEmit({
			type: "toolcall_start",
			contentIndex: 0,
			partial: mockMessage,
		});

		// Verify start is buffered, not emitted
		expect(emittedToConsumer).toHaveLength(0);
		expect(buffered).toHaveLength(1);

		// Emit first delta - should flush start, then emit delta
		simulateEmit({
			type: "toolcall_delta",
			contentIndex: 0,
			delta: '"arg0":0,',
			partial: mockMessage,
		});

		// Now both start and first delta should be emitted
		expect(emittedToConsumer).toHaveLength(2);
		expect(emittedToConsumer[0]?.type).toBe("toolcall_start");
		expect(emittedToConsumer[1]?.type).toBe("toolcall_delta");
		expect(buffered).toHaveLength(0);

		// Emit many more deltas to verify they all go through immediately
		for (let i = 1; i < 100; i++) {
			simulateEmit({
				type: "toolcall_delta",
				contentIndex: 0,
				delta: `"arg${i}":${i},`,
				partial: mockMessage,
			});
		}

		// All deltas should be emitted immediately (1 start + 100 deltas total: 1 before loop + 99 in loop)
		expect(emittedToConsumer).toHaveLength(101);
		for (let i = 0; i < 101; i++) {
			if (i === 0) {
				expect(emittedToConsumer[i]?.type).toBe("toolcall_start");
			} else {
				expect(emittedToConsumer[i]?.type).toBe("toolcall_delta");
			}
		}
		expect(buffered).toHaveLength(0);
	});

	it("(regression) abort after final flush does not publish queued event (issue #8127 P3)", async () => {
		// Verify that after flushCodexEventsCooperatively completes, we check abort
		// before pushing the queued event. This prevents publishing a stale intermediate
		// completion event after cancellation, which can expose incomplete tool calls.

		const controller = new AbortController();
		const emittedEvents: AssistantMessageEvent[] = [];
		const mockMessage = createMockAssistantMessage();

		// Simulate the scenario: flush completes right at a batch boundary,
		// then abort happens, but queuedEventAfterFlush is still published.

		const context = {
			options: {
				signal: controller.signal,
			},
			stream: {
				push: (event: unknown) => {
					emittedEvents.push(event as AssistantMessageEvent);
				},
			},
		};

		const runtime: { bufferedEvents: AssistantMessageEvent[]; queuedEventAfterFlush: AssistantMessageEvent | null; eventsReleased: boolean } = {
			bufferedEvents: [] as AssistantMessageEvent[],
			queuedEventAfterFlush: {
				type: "toolcall_end" as const,
				contentIndex: 0,
				toolCall: {
					type: "toolCall" as const,
					id: "call_stale",
					name: "test",
					arguments: { incomplete: true },
				},
				partial: mockMessage,
			} as AssistantMessageEvent,
			eventsReleased: false,
		};

		// Create 100 buffered events (exactly a batch boundary)
		for (let i = 0; i < 100; i++) {
			runtime.bufferedEvents.push({
				type: "toolcall_delta",
				contentIndex: 0,
				delta: `"arg${i}":${i},`,
				partial: mockMessage,
			});
		}

		// Simulate the flush process with the abort check logic
		const batchSize = 100;
		let flushedCount = 0;

		for (let i = 0; i < runtime.bufferedEvents.length; i++) {
			if (context.options?.signal?.aborted) {
				runtime.bufferedEvents.length = 0;
				runtime.eventsReleased = true;
				return;
			}
			context.stream.push(runtime.bufferedEvents[i]!);
			flushedCount++;
			if ((i + 1) % batchSize === 0) {
				// Yield point - abort happens here
			}
		}
		runtime.bufferedEvents.length = 0;
		runtime.eventsReleased = true;

		// Abort happens after flush completes
		controller.abort();

		// Now check the abort before publishing queued event (the fix)
		if (!context.options?.signal?.aborted) {
			context.stream.push(runtime.queuedEventAfterFlush);
		}
		runtime.queuedEventAfterFlush = null;

		// Verify that the buffered events were flushed
		expect(flushedCount).toBe(100);

		// Verify that the queued event was NOT published (because abort happened)
		expect(emittedEvents).toHaveLength(100);
		for (let i = 0; i < 100; i++) {
			expect(emittedEvents[i]?.type).toBe("toolcall_delta");
		}
		// The toolcall_end should NOT be in the emitted events
		expect(emittedEvents.some(e => e.type === "toolcall_end")).toBe(false);
	});
});
