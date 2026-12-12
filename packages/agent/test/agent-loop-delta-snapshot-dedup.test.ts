import { describe, expect, it, spyOn } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, Message } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { kProviderResolvedToolCall } from "@gajae-code/ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as z from "zod/v4";
import { Agent } from "../src/agent";
import { agentLoop, agentLoopContinue, managedSnapshotJsonByteLength } from "../src/agent-loop";
import { createUserMessage } from "./helpers";

function createMutableStreamingAssistant(model: ReturnType<typeof createMockModel>, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	};
}

describe("agent-loop streaming delta snapshot deduplication", () => {
	it("preserves event-time detached snapshots when a provider mutates its partial object in place", async () => {
		for (const staged of [false, true]) {
			const model = createMockModel();
			if (staged) {
				(model as { provider: string; id: string }).provider = "venice";
				(model as { provider: string; id: string }).id = "deepseek-r1";
			}
			const livePartial = createMutableStreamingAssistant(model, "");
			const chunks = ["alpha-", "beta-", "gamma-", "delta-".repeat(20)];
			const stream = new AssistantMessageEventStream();
			let step = 0;
			(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
				Symbol.asyncIterator
			] = () => ({
				async next() {
					if (step === 0) {
						step++;
						return { done: false, value: { type: "start", partial: livePartial } };
					}
					if (step <= chunks.length) {
						const delta = chunks[step - 1]!;
						step++;
						(livePartial.content[0] as { type: "text"; text: string }).text += delta;
						return {
							done: false,
							value: { type: "text_delta", contentIndex: 0, delta, partial: livePartial },
						};
					}
					if (step === chunks.length + 1) {
						step++;
						stream.end(livePartial);
						return { done: false, value: { type: "done", reason: "stop", message: livePartial } };
					}
					return { done: true, value: undefined };
				},
			});

			const callbackTexts: string[] = [];
			const streamTexts: string[] = [];
			for await (const event of agentLoop(
				[createUserMessage("hello")],
				{ systemPrompt: [], messages: [], tools: [] },
				{
					model,
					fallbackManaged: true,
					convertToLlm: messages => messages as Message[],
					onAssistantMessageEvent: (message, assistantEvent) => {
						expect(assistantEvent.type).toBe("text_delta");
						if (assistantEvent.type === "text_delta") {
							expect(assistantEvent.partial).toBe(message);
						}
						const block = message.content[0];
						if (block?.type === "text") callbackTexts.push(block.text);
					},
				},
				undefined,
				() => stream,
			)) {
				if (event.type === "message_update" && event.message.role === "assistant") {
					const block = event.message.content[0];
					if (block?.type === "text") streamTexts.push(block.text);
				}
			}

			const expectedProgressive: string[] = [];
			let acc = "";
			for (const chunk of chunks) {
				acc += chunk;
				expectedProgressive.push(acc);
			}
			expect(callbackTexts).toEqual(expectedProgressive);
			expect(streamTexts).toEqual(expectedProgressive);
		}
	});

	it("does not reuse detached shell caches when a provisional consumer inspects streaming frames", async () => {
		for (const explicitConsumerFlag of [true, undefined]) {
			const model = createMockModel();
			(model as { provider: string; id: string }).provider = "venice";
			(model as { provider: string; id: string }).id = "deepseek-r1";
			const stream = new AssistantMessageEventStream();
			let step = 0;
			const partial = createMutableStreamingAssistant(model, "clean");
			(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
				Symbol.asyncIterator
			] = () => ({
				async next() {
					if (step === 0) {
						step++;
						return { done: false, value: { type: "start", partial } };
					}
					if (step === 1) {
						step++;
						return { done: false, value: { type: "text_delta", contentIndex: 0, delta: "clean", partial } };
					}
					if (step === 2) {
						step++;
						stream.end(partial);
						return { done: false, value: { type: "done", reason: "stop", message: partial } };
					}
					return { done: true, value: undefined };
				},
			});

			const streamed: string[] = [];
			for await (const event of agentLoop(
				[createUserMessage("hello")],
				{ systemPrompt: [], messages: [], tools: [] },
				{
					model,
					fallbackManaged: true,
					...(explicitConsumerFlag !== undefined
						? { hasProvisionalAssistantMessageEventConsumer: explicitConsumerFlag }
						: {}),
					onProvisionalAssistantMessageEvent: message => {
						// Mutate the provisional object after receiving it; downstream snapshots must remain detached.
						const block = message.content[0];
						if (block?.type === "text") block.text = "tampered-by-provisional";
						return true;
					},
					convertToLlm: messages => messages as Message[],
				},
				undefined,
				() => stream,
			)) {
				if (event.type === "message_end" && event.message.role === "assistant") {
					const block = event.message.content[0];
					if (block?.type === "text") streamed.push(block.text);
				}
			}

			expect(streamed).toEqual(["clean"]);
		}
	});

	it("does not memoize stateful getters across repeated references in untrusted live DAGs", () => {
		let reads = 0;
		const shared = {};
		Object.defineProperty(shared, "payload", {
			enumerable: true,
			get() {
				reads++;
				return reads === 1 ? "x" : "y".repeat(200);
			},
		});
		const liveDag = { first: shared, second: shared };
		const expectedBytes = Buffer.byteLength(
			JSON.stringify({ first: { payload: "x" }, second: { payload: "y".repeat(200) } }),
			"utf8",
		);
		expect(managedSnapshotJsonByteLength(liveDag)).toBe(expectedBytes);
		expect(reads).toBe(2);
	});

	it("activates detached shell/event reuse on managed fallback when no external consumer is configured and isolates external callbacks", async () => {
		const runManagedFallback = async (
			onAssistantMessageEvent?: (message: AssistantMessage, event: AssistantMessageEvent) => void,
		) => {
			const model = createMockModel();
			const livePartial = createMutableStreamingAssistant(model, "");
			const deltaCount = 20;
			const stream = new AssistantMessageEventStream();
			let step = 0;
			(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
				Symbol.asyncIterator
			] = () => ({
				async next() {
					if (step === 0) {
						step++;
						return { done: false, value: { type: "start", partial: livePartial } };
					}
					if (step <= deltaCount) {
						const delta = `chunk-${step}-`;
						step++;
						(livePartial.content[0] as { type: "text"; text: string }).text += delta;
						return {
							done: false,
							value: { type: "text_delta", contentIndex: 0, delta, partial: livePartial },
						};
					}
					if (step === deltaCount + 1) {
						step++;
						stream.end(livePartial);
						return { done: false, value: { type: "done", reason: "stop", message: livePartial } };
					}
					return { done: true, value: undefined };
				},
			});

			const cloneSpy = spyOn(globalThis, "structuredClone");
			const updateEvents: Array<{
				message: AssistantMessage;
				partial: AssistantMessage | undefined;
				text: string;
			}> = [];
			try {
				for await (const event of agentLoop(
					[createUserMessage("hello")],
					{ systemPrompt: [], messages: [], tools: [] },
					{
						model,
						fallbackManaged: true,
						convertToLlm: messages => messages as Message[],
						...(onAssistantMessageEvent ? { onAssistantMessageEvent } : {}),
					},
					undefined,
					() => stream,
				)) {
					if (event.type === "message_update" && event.message.role === "assistant") {
						const block = event.message.content[0];
						updateEvents.push({
							message: event.message,
							partial:
								event.assistantMessageEvent.type === "text_delta"
									? event.assistantMessageEvent.partial
									: undefined,
							text: block?.type === "text" ? block.text : "",
						});
					}
				}
				return { cloneCalls: cloneSpy.mock.calls.length, updateEvents, deltaCount };
			} finally {
				cloneSpy.mockRestore();
			}
		};

		// Without an external consumer, managed fallback activates reuse: each delta mints
		// one detached shell in streamAssistantResponse and reuses it through staging without
		// per-delta transaction/event re-clones, while still isolating provider mutation.
		const reused = await runManagedFallback(undefined);
		expect(reused.updateEvents).toHaveLength(reused.deltaCount);
		let expected = "";
		for (let i = 0; i < reused.deltaCount; i++) {
			expected += `chunk-${i + 1}-`;
			expect(reused.updateEvents[i]!.text).toBe(expected);
			expect(reused.updateEvents[i]!.partial).toBe(reused.updateEvents[i]!.message);
		}
		// With reuse active, only 1 clone per frame (start + 20 deltas + terminal + message_end),
		// instead of 3+ clones per delta when reuse is inactive.
		expect(reused.cloneCalls).toBeLessThan(reused.deltaCount * 2);

		// With an external onAssistantMessageEvent consumer that mutates its arguments, the
		// transaction hands it private copies of the reused shells, so stream message_update
		// events remain uncorrupted.
		const callbackMessages: AssistantMessage[] = [];
		const guarded = await runManagedFallback(message => {
			callbackMessages.push(message);
			const block = message.content[0];
			if (block?.type === "text") block.text = "tampered-by-external-callback";
		});
		expect(guarded.updateEvents).toHaveLength(guarded.deltaCount);
		expect(callbackMessages).toHaveLength(guarded.deltaCount);
		expected = "";
		for (let i = 0; i < guarded.deltaCount; i++) {
			expected += `chunk-${i + 1}-`;
			expect(guarded.updateEvents[i]!.text).toBe(expected);
			expect(guarded.updateEvents[i]!.message).not.toBe(callbackMessages[i]);
		}
	});

	it("bounds transaction stringByteCache within the staging byte budget and clears it on compaction", async () => {
		const prevCap = process.env.GJC_FALLBACK_MAX_STAGED_BYTES;
		const runTurn = async (capBytes: number, frames: AssistantMessage["content"][], targetText: string) => {
			process.env.GJC_FALLBACK_MAX_STAGED_BYTES = String(capBytes);
			const model = createMockModel();
			const stream = new AssistantMessageEventStream();
			let step = 0;
			const finalMessage = createMutableStreamingAssistant(model, "");
			finalMessage.content = frames[frames.length - 1]!;

			let targetCalls = 0;
			const perFrameTargetCalls: number[] = [];
			let prevFrameCalls = 0;
			const origByteLength = Buffer.byteLength;
			const byteLengthSpy = spyOn(Buffer, "byteLength").mockImplementation(((value: unknown, encoding?: unknown) => {
				if (value === targetText) targetCalls += 1;
				return origByteLength(value as Parameters<typeof Buffer.byteLength>[0], encoding as BufferEncoding);
			}) as typeof Buffer.byteLength);

			(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
				Symbol.asyncIterator
			] = () => ({
				async next() {
					if (step >= 2 && step <= frames.length + 1) {
						perFrameTargetCalls.push(targetCalls - prevFrameCalls);
					}
					prevFrameCalls = targetCalls;
					if (step === 0) {
						step++;
						const startPartial = createMutableStreamingAssistant(model, "");
						startPartial.content = [];
						return { done: false, value: { type: "start", partial: startPartial } };
					}
					if (step <= frames.length) {
						const content = frames[step - 1]!;
						step++;
						const partial = createMutableStreamingAssistant(model, "");
						partial.content = content;
						return {
							done: false,
							value: { type: "text_delta", contentIndex: content.length - 1, delta: "x", partial },
						};
					}
					if (step === frames.length + 1) {
						step++;
						stream.end(finalMessage);
						return { done: false, value: { type: "done", reason: "stop", message: finalMessage } };
					}
					return { done: true, value: undefined };
				},
			});

			try {
				for await (const _event of agentLoop(
					[createUserMessage("hello")],
					{ systemPrompt: [], messages: [], tools: [] },
					{
						model,
						fallbackManaged: true,
						convertToLlm: messages => messages as Message[],
						// Disable detached-shell reuse so every frame is measured through
						// ManagedAttemptTransaction's stringByteCache.
						hasProvisionalAssistantMessageEventConsumer: true,
					},
					undefined,
					() => stream,
				)) {
					// consume stream
				}
				return perFrameTargetCalls;
			} finally {
				byteLengthSpy.mockRestore();
			}
		};

		try {
			// Baseline warm hit count for a cached string: 5 uncached preflight/shell walks per frame,
			// 6 on a cache miss that inserts into stringByteCache, and 10 when uncacheable (oversized).
			const cachedSmall = `small\n${"a".repeat(94)}`;
			const smallFrameCalls = await runTurn(
				24_000,
				[
					[
						{ type: "text", text: cachedSmall },
						{ type: "text", text: "d1" },
					],
					[
						{ type: "text", text: cachedSmall },
						{ type: "text", text: "d2" },
					],
				],
				cachedSmall,
			);
			const coldFillCalls = smallFrameCalls[0]!;
			const warmHitCalls = smallFrameCalls[1]!;
			expect(coldFillCalls).toBe(warmHitCalls + 1);

			// 1. A single string exceeding the transaction cache byte ceiling (24 KiB / 8 = 3,000 B;
			//    2,000 UTF-16 code units = 4,000 retained bytes > 3,000 B) is never cached: both
			//    frames pay every stringByteCache-backed measurement instead of hitting cache.
			const oversized = `line0\n${"a".repeat(1994)}`;
			const oversizedFrameCalls = await runTurn(
				24_000,
				[
					[
						{ type: "text", text: oversized },
						{ type: "text", text: "d1" },
					],
					[
						{ type: "text", text: oversized },
						{ type: "text", text: "d2" },
					],
				],
				oversized,
			);
			expect(oversizedFrameCalls[0]!).toBeGreaterThan(coldFillCalls);
			expect(oversizedFrameCalls[1]!).toBeGreaterThan(coldFillCalls);

			// 2. Aggregate byte ceiling evicts older strings well before the 64-entry cap:
			//    cap 24,000 -> cache budget 3,000 B; each 400-char string accounts 800 B, so at
			//    most 3 entries fit simultaneously. Streaming 6 distinct strings evicts distinct[0],
			//    causing a cache miss (coldFillCalls) when distinct[0] returns on the final frame.
			const distinct = Array.from({ length: 6 }, (_, i) => `k${i}\n${String(i).repeat(397)}`);
			const evictFrameCalls = await runTurn(
				24_000,
				[
					...distinct.map(text => [{ type: "text" as const, text }]),
					[{ type: "text" as const, text: distinct[0]! }],
				],
				distinct[0]!,
			);
			expect(evictFrameCalls[0]!).toBe(coldFillCalls);
			expect(evictFrameCalls[evictFrameCalls.length - 1]!).toBe(coldFillCalls);

			// 3. Compaction clears stringByteCache so compacted prefixes cannot remain retained:
			//    cap 20,000 -> cache budget 2,500 B; stablePrefix (300 chars -> 600 B) is the ONLY
			//    string >= 64 chars (filler blocks are < 64 chars and never cached), while 20 frames
			//    exceed 20,000 B total and force #compactSupersededFrames(). Clearing on compaction
			//    causes a post-compaction cache miss (> warmHitCalls) after the initial warm hits.
			const stablePrefix = `stable\n${"s".repeat(293)}`;
			const fillerBlocks = Array.from({ length: 12 }, (_, j) => ({
				type: "text" as const,
				text: `f${j}-${"z".repeat(45)}`,
			}));
			const compactFrames: AssistantMessage["content"][] = Array.from({ length: 20 }, (_, i) => [
				{ type: "text" as const, text: stablePrefix },
				...fillerBlocks,
				{ type: "text" as const, text: `step-${i}` },
			]);
			const compactFrameCalls = await runTurn(20_000, compactFrames, stablePrefix);
			expect(compactFrameCalls[0]!).toBe(coldFillCalls);
			expect(compactFrameCalls[1]!).toBe(warmHitCalls);
			expect(compactFrameCalls.slice(2).some(count => count > warmHitCalls)).toBe(true);
		} finally {
			if (prevCap === undefined) delete process.env.GJC_FALLBACK_MAX_STAGED_BYTES;
			else process.env.GJC_FALLBACK_MAX_STAGED_BYTES = prevCap;
		}
	});

	it("isolates staged agentLoopContinue start and update shells from caller context.messages mutation", async () => {
		const model = createMockModel();
		const stream = new AssistantMessageEventStream();
		const callerMessages: Message[] = [createUserMessage("continue please")];
		let step = 0;

		(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
			Symbol.asyncIterator
		] = () => ({
			async next() {
				if (step === 0) {
					step++;
					return {
						done: false,
						value: { type: "start", partial: createMutableStreamingAssistant(model, "start") },
					};
				}
				if (step === 1) {
					step++;
					// While the provider is paused, mutate any appended element in the caller's array.
					expect(callerMessages).toHaveLength(1);
					for (const msg of callerMessages) {
						if (msg.role === "assistant" && Array.isArray(msg.content) && msg.content[0]?.type === "text") {
							msg.content[0].text = "TAMPERED_BY_CALLER_CONTEXT_ARRAY";
						}
					}
					return {
						done: false,
						value: {
							type: "text_delta",
							contentIndex: 0,
							delta: "-ok",
							partial: createMutableStreamingAssistant(model, "start-ok"),
						},
					};
				}
				if (step === 2) {
					step++;
					const finalMsg = createMutableStreamingAssistant(model, "start-ok");
					expect(callerMessages).toHaveLength(1);
					stream.end(finalMsg);
					return { done: false, value: { type: "done", reason: "stop", message: finalMsg } };
				}
				return { done: true, value: undefined };
			},
		});

		let startText = "";
		let updateText = "";
		for await (const event of agentLoopContinue(
			{ systemPrompt: [], messages: callerMessages, tools: [] },
			{
				model,
				fallbackManaged: true,
				convertToLlm: messages => messages as Message[],
			},
			undefined,
			() => stream,
		)) {
			if (event.type === "message_start" && event.message.role === "assistant") {
				const block = event.message.content[0];
				if (block?.type === "text") startText = block.text;
			} else if (event.type === "message_update" && event.message.role === "assistant") {
				const block = event.message.content[0];
				if (block?.type === "text") updateText = block.text;
			}
		}

		expect(callerMessages).toHaveLength(2);
		expect(callerMessages[1]).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "start-ok" }],
		});
		expect(startText).toBe("start");
		expect(updateText).toBe("start-ok");
	});

	it.each(["abort", "throw"] as const)("does not publish continuation history for a staged %s", async failure => {
		const model = createMockModel();
		const stream = new AssistantMessageEventStream();
		const controller = new AbortController();
		const user = createUserMessage("continue please");
		const callerMessages: Message[] = [user];
		let step = 0;
		const providerError = new Error("provider failed while staging");
		(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
			Symbol.asyncIterator
		] = () => ({
			async next() {
				if (step++ === 0) {
					return {
						done: false,
						value: { type: "start", partial: createMutableStreamingAssistant(model, "unaccepted") },
					};
				}
				expect(callerMessages).toEqual([user]);
				if (failure === "throw") throw providerError;
				controller.abort();
				return { done: true, value: undefined };
			},
		});
		const events: string[] = [];
		let caught: unknown;
		try {
			for await (const event of agentLoopContinue(
				{ systemPrompt: [], messages: callerMessages, tools: [] },
				{ model, fallbackManaged: true, convertToLlm: messages => messages as Message[] },
				controller.signal,
				() => stream,
			)) {
				events.push(event.type);
			}
		} catch (error) {
			caught = error;
		}
		expect(caught).toBe(failure === "throw" ? providerError : undefined);
		if (failure === "abort") expect(events).not.toContain("message_start");
		expect(callerMessages).toEqual([user]);
	});

	it("streams every frame through Agent with and without a configured interceptor", async () => {
		const model = createMockModel();
		const runAgent = async (
			onAssistantMessageEvent?: (message: AssistantMessage, event: AssistantMessageEvent) => void,
		) => {
			const stream = new AssistantMessageEventStream();
			const deltaCount = 12;
			let step = 0;
			let text = "";
			(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
				Symbol.asyncIterator
			] = () => ({
				async next() {
					if (step === 0) {
						step++;
						return { done: false, value: { type: "start", partial: createMutableStreamingAssistant(model, "") } };
					}
					if (step <= deltaCount) {
						const delta = `d${step}-`;
						text += delta;
						step++;
						return {
							done: false,
							value: {
								type: "text_delta",
								contentIndex: 0,
								delta,
								partial: createMutableStreamingAssistant(model, text),
							},
						};
					}
					if (step === deltaCount + 1) {
						step++;
						const finalMsg = createMutableStreamingAssistant(model, text);
						stream.end(finalMsg);
						return { done: false, value: { type: "done", reason: "stop", message: finalMsg } };
					}
					return { done: true, value: undefined };
				},
			});

			const agent = new Agent({
				initialState: { model, systemPrompt: [], tools: [], messages: [] },
				streamFn: () => stream,
				onAssistantMessageEvent,
			});
			const updateEvents: Array<{ message: AssistantMessage; partial?: AssistantMessage }> = [];
			agent.subscribe(event => {
				if (event.type === "message_update" && event.message.role === "assistant") {
					const partial =
						"partial" in event.assistantMessageEvent ? event.assistantMessageEvent.partial : undefined;
					updateEvents.push({ message: event.message, partial });
				}
			});
			await agent.prompt("hello");
			return updateEvents;
		};

		const withoutCallback = await runAgent(undefined);
		expect(withoutCallback).toHaveLength(12);

		const seenByCallback: AssistantMessage[] = [];
		const withCallback = await runAgent(msg => {
			seenByCallback.push(msg);
		});
		expect(withCallback).toHaveLength(12);
		expect(seenByCallback).toHaveLength(12);
	});

	it.each([
		false,
		true,
	])("invokes an assistant event interceptor installed after the run starts (managed=%p)", async fallbackManaged => {
		const model = createMockModel();
		const stream = new AssistantMessageEventStream();
		const deltas = ["a-", "b-", "c-"];
		const intercepted: string[] = [];
		const published: string[] = [];
		let agent!: Agent;
		let step = 0;
		let text = "";
		(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
			Symbol.asyncIterator
		] = () => ({
			async next() {
				if (step === 0) {
					step++;
					// The run is already configured; install the interceptor mid-run.
					agent.setAssistantMessageEventInterceptor(message => {
						const block = message.content[0];
						intercepted.push(block?.type === "text" ? block.text : "");
						// Interceptors receive detached snapshots; mutating them must not reach subscribers.
						if (block?.type === "text") block.text = "tampered-by-late-interceptor";
					});
					return { done: false, value: { type: "start", partial: createMutableStreamingAssistant(model, "") } };
				}
				if (step <= deltas.length) {
					const delta = deltas[step - 1]!;
					step++;
					text += delta;
					return {
						done: false,
						value: {
							type: "text_delta",
							contentIndex: 0,
							delta,
							partial: createMutableStreamingAssistant(model, text),
						},
					};
				}
				if (step === deltas.length + 1) {
					step++;
					const finalMsg = createMutableStreamingAssistant(model, text);
					stream.end(finalMsg);
					return { done: false, value: { type: "done", reason: "stop", message: finalMsg } };
				}
				return { done: true, value: undefined };
			},
		});
		agent = new Agent({
			initialState: { model, systemPrompt: [], tools: [], messages: [] },
			streamFn: () => stream,
		});
		agent.subscribe(event => {
			if (event.type === "message_update" && event.message.role === "assistant") {
				const block = event.message.content[0];
				published.push(block?.type === "text" ? block.text : "");
			}
		});

		await agent.prompt("hello", fallbackManaged ? { fallbackManaged: true } : undefined);

		expect(intercepted).toEqual(["a-", "a-b-", "a-b-c-"]);
		expect(published).toEqual(["a-", "a-b-", "a-b-c-"]);
	});

	it("publishes continuation history before agent_end without spreading it into call arguments", async () => {
		const model = createMockModel();
		// Above the JavaScriptCore argument-count ceiling a variadic splice throws a RangeError.
		const historyLength = 1_100_000;
		const callerMessages: Message[] = new Array(historyLength).fill(createUserMessage("h"));
		const context = { systemPrompt: [], messages: callerMessages, tools: [] };
		const reply = createMutableStreamingAssistant(model, "reply");
		let lengthAtAgentEnd: number | undefined;
		const events: string[] = [];
		const loop = agentLoopContinue(
			context,
			{ model, fallbackManaged: true, convertToLlm: () => [] },
			undefined,
			() => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: reply });
					stream.push({ type: "done", reason: "stop", message: reply });
				});
				return stream;
			},
		);
		for await (const event of loop) {
			events.push(event.type);
			if (event.type === "agent_end") lengthAtAgentEnd = callerMessages.length;
		}

		expect(events.at(-1)).toBe("agent_end");
		expect(lengthAtAgentEnd).toBe(historyLength + 1);
		expect(callerMessages).toHaveLength(historyLength + 1);
		expect(callerMessages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "reply" }] });
		await expect(loop.result()).resolves.toHaveLength(1);
	});

	it("fails the continuation stream instead of completing when history copyback throws", async () => {
		const model = createMockModel();
		const callerMessages: Message[] = [createUserMessage("continue")];
		const reply = createMutableStreamingAssistant(model, "reply");
		const events: string[] = [];
		const loop = agentLoopContinue(
			{ systemPrompt: [], messages: callerMessages, tools: [] },
			{ model, fallbackManaged: true, convertToLlm: messages => messages as Message[] },
			undefined,
			() => {
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					Object.freeze(callerMessages);
					stream.push({ type: "start", partial: reply });
					stream.push({ type: "done", reason: "stop", message: reply });
				});
				return stream;
			},
		);
		let caught: unknown;
		try {
			for await (const event of loop) events.push(event.type);
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(TypeError);
		expect(events).not.toContain("agent_end");
		await expect(loop.result()).rejects.toBe(caught);
	});

	it.each([
		"frozen",
		"length",
		"entry",
		"during streaming",
	])("blocks local tools with locked history: %s", async lock => {
		const call = { type: "toolCall" as const, id: "local-1", name: "increment", arguments: {} };
		const model = createMockModel({ responses: [{ content: [call] }] });
		const messages: Message[] = [createUserMessage("increment once")];
		if (lock === "frozen") Object.freeze(messages);
		if (lock === "length") Object.defineProperty(messages, "length", { writable: false });
		if (lock === "entry") Object.defineProperty(messages, 0, { writable: false });
		let executions = 0;
		let requests = 0;
		const tool = {
			name: call.name,
			label: "Increment",
			description: "Increment the counter",
			parameters: z.object({}),
			async execute() {
				executions++;
				return { content: [{ type: "text" as const, text: "incremented" }], details: {} };
			},
		};
		const loop = agentLoopContinue(
			{ systemPrompt: [], messages, tools: [tool] },
			{ model, convertToLlm: history => history as Message[] },
			undefined,
			(...args) => {
				requests++;
				if (lock === "during streaming") Object.freeze(messages);
				return model.stream(...args);
			},
		);
		await expect(loop.result()).rejects.toThrow("Continuation history");
		expect(requests).toBe(lock === "during streaming" ? 1 : 0);
		expect(executions).toBe(0);
		expect(messages).toHaveLength(1);
	});

	it("retains completed local tool history when the next provider request fails", async () => {
		const call = { type: "toolCall" as const, id: "local-1", name: "increment", arguments: {} };
		const model = createMockModel({ responses: [{ content: [call] }] });
		const messages: Message[] = [createUserMessage("increment once")];
		const failure = new Error("follow-up failed");
		let executions = 0;
		const tool = {
			name: call.name,
			label: "Increment",
			description: "Increment the counter",
			parameters: z.object({}),
			async execute() {
				executions++;
				return { content: [{ type: "text" as const, text: "incremented" }], details: {} };
			},
		};
		const loop = agentLoopContinue(
			{ systemPrompt: [], messages, tools: [tool] },
			{ model, convertToLlm: history => history as Message[] },
			undefined,
			(...args) => {
				if (executions) throw failure;
				return model.stream(...args);
			},
		);
		await expect(loop.result()).rejects.toBe(failure);
		expect(executions).toBe(1);
		expect(messages[1]).toMatchObject({ role: "assistant", content: [call] });
		expect(messages[2]).toMatchObject({ role: "toolResult", toolCallId: call.id, isError: false });
	});

	it("keeps caller appends after the completed continuation", async () => {
		const model = createMockModel({ responses: [{ content: [{ type: "text", text: "reply" }] }] });
		const user = createUserMessage("continue");
		const messages: Message[] = [user];
		const next = createUserMessage("next");
		for await (const event of agentLoopContinue(
			{ systemPrompt: [], messages, tools: [] },
			{ model, convertToLlm: messages => messages as Message[] },
			undefined,
			(...args) => model.stream(...args),
		)) {
			if (event.type === "message_end") {
				expect(messages).toEqual([user]);
				messages.push(next);
			}
		}
		expect(messages).toEqual([user, expect.objectContaining({ role: "assistant" }), next]);
	});

	it.each([
		"callback",
		"stream",
		"public update",
	] as const)("publishes provider-executed tool provenance when a continuation fails in the %s", async failure => {
		const model = createMockModel();
		const user = createUserMessage("continue please");
		const callerMessages: Message[] = [user];
		const failureError = new Error(`${failure} failed after provider execution`);
		const mutated = Promise.withResolvers<void>();
		const executed = (): AssistantMessage => {
			const message = createMutableStreamingAssistant(model, "");
			const call = { type: "toolCall" as const, id: "remote-1", name: "remote_task", arguments: {} };
			(call as { [kProviderResolvedToolCall]?: true })[kProviderResolvedToolCall] = true;
			message.content = [call];
			return message;
		};
		const stream = new AssistantMessageEventStream();
		let step = 0;
		(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[
			Symbol.asyncIterator
		] = () => ({
			async next() {
				if (step === 0) {
					step++;
					const partial = failure === "public update" ? createMutableStreamingAssistant(model, "") : executed();
					return { done: false, value: { type: "start", partial } };
				}
				if (step === 1 && failure === "stream") throw failureError;
				if (step === 1) {
					step++;
					// The configured event callback runs on update frames.
					return {
						done: false,
						value: {
							type: "toolcall_end",
							contentIndex: 0,
							toolCall: executed().content[0],
							partial: executed(),
						},
					} as IteratorResult<AssistantMessageEvent>;
				}
				if (step === 2) {
					if (failure === "public update") {
						await mutated.promise;
						throw failureError;
					}
					step++;
					const finalMsg = executed();
					stream.end(finalMsg);
					return { done: false, value: { type: "done", reason: "stop", message: finalMsg } };
				}
				step++;
				return { done: true, value: undefined };
			},
		});
		let caught: unknown;
		try {
			for await (const event of agentLoopContinue(
				{ systemPrompt: [], messages: callerMessages, tools: [] },
				{
					model,
					fallbackManaged: true,
					convertToLlm: messages => messages as Message[],
					...(failure === "callback"
						? {
								onAssistantMessageEvent: () => {
									throw failureError;
								},
							}
						: {}),
				},
				undefined,
				() => stream,
			)) {
				if (failure === "public update" && event.type === "message_update") {
					(event.message as AssistantMessage).content = [];
					mutated.resolve();
				}
			}
		} catch (error) {
			caught = error;
		}

		expect(caught).toBe(failureError);
		// The caller's tail now ends at the executed call, so a retry cannot resend the request.
		expect(callerMessages).toHaveLength(2);
		const last = callerMessages[1]!;
		expect(last.role).toBe("assistant");
		const block = (last as AssistantMessage).content[0] as { [kProviderResolvedToolCall]?: true };
		expect(block[kProviderResolvedToolCall]).toBe(true);
		expect(() =>
			agentLoopContinue(
				{ systemPrompt: [], messages: callerMessages, tools: [] },
				{ model, convertToLlm: messages => messages as Message[] },
			),
		).toThrow("Cannot continue from message role: assistant");
	});
});
