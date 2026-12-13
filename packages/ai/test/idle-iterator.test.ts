import { afterEach, describe, expect, it, vi } from "bun:test";
import { STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE, transportFailureFacts } from "../src/utils/fallback-transport";
import { FirstEventTimeoutError, iterateWithIdleTimeout } from "../src/utils/idle-iterator";

async function waitForTimerRegistration(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("iterateWithIdleTimeout transport facts", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("normalizes the typed first-event timeout fact idempotently", () => {
		const error = new FirstEventTimeoutError("first event timed out");
		const facts = transportFailureFacts(error);

		expect(error.providerCode).toBe(STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE);
		expect(facts).toEqual({
			kind: "transport",
			status: undefined,
			providerCode: STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE,
			anthropicErrorType: undefined,
			openaiErrorCode: undefined,
			headers: undefined,
		});
		expect(transportFailureFacts(facts)).toEqual(facts);
	});

	it("retains statusless first-event retry ceiling facts idempotently", () => {
		const error = Object.assign(new Error("socket hang up"), {
			requestBytes: 1_750_732,
			firstEventElapsedMs: 300_001,
			firstEventTimeoutMs: 300_000,
			endpointClass: "custom" as const,
			retryMaxAttempts: 1,
		});
		const facts = transportFailureFacts(error);

		expect(facts).toEqual({
			kind: "transport",
			status: undefined,
			providerCode: undefined,
			anthropicErrorType: undefined,
			openaiErrorCode: undefined,
			headers: undefined,
			requestBytes: 1_750_732,
			firstEventElapsedMs: 300_001,
			firstEventTimeoutMs: 300_000,
			endpointClass: "custom",
			retryMaxAttempts: 1,
		});
		expect(transportFailureFacts(facts)).toEqual(facts);
	});

	it("keeps post-progress idle expiry distinct from first-event expiry", async () => {
		vi.useFakeTimers();
		const source = (async function* () {
			yield "progress";
			await new Promise<never>(() => {});
		})();
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 10,
			idleTimeoutMs: 10,
			errorMessage: "stream idle",
		});

		expect((await iterator.next()).value).toBe("progress");
		const pending = iterator.next();
		await waitForTimerRegistration();
		vi.advanceTimersByTime(10);
		const error = await pending.catch(error => error);

		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(FirstEventTimeoutError);
		expect(transportFailureFacts(error)).toBeUndefined();
	});

	it("keeps a reasoning stream alive past the shared 120-second default until the xAI window expires", async () => {
		vi.useFakeTimers();
		let yielded = false;
		let iteratorClosed = false;
		const source: AsyncIterable<{ type: "thinking" }> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						if (!yielded) {
							yielded = true;
							return { done: false as const, value: { type: "thinking" as const } };
						}
						return await new Promise<never>(() => {});
					},
					async return() {
						iteratorClosed = true;
						return { done: true as const, value: undefined };
					},
				};
			},
		};
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 300_000,
			idleTimeoutMs: 300_000,
			errorMessage: "stream idle",
		});

		expect((await iterator.next()).value).toEqual({ type: "thinking" });
		const pending = iterator.next();
		await waitForTimerRegistration();
		vi.advanceTimersByTime(120_001);
		await Promise.resolve();
		expect(iteratorClosed).toBe(false);

		vi.advanceTimersByTime(179_999);
		const error = await pending.catch(error => error);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(FirstEventTimeoutError);
		expect(iteratorClosed).toBe(true);
	});

	it("stamps first-item expiry as FirstEventTimeoutError with transport facts", async () => {
		vi.useFakeTimers();
		const source = (async function* () {
			await new Promise<never>(() => {});
		})();
		const abortReasons: Error[] = [];
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 10,
			idleTimeoutMs: 10,
			errorMessage: "stream idle",
			firstItemErrorMessage: "Provider stream timed out while waiting for the first event",
			onFirstItemTimeout: () => {
				abortReasons.push(
					new FirstEventTimeoutError("Provider stream timed out while waiting for the first event"),
				);
			},
		});

		const pending = iterator.next();
		await waitForTimerRegistration();
		vi.advanceTimersByTime(10);
		const error = await pending.catch(error => error);

		expect(error).toBeInstanceOf(FirstEventTimeoutError);
		expect(transportFailureFacts(error)).toEqual({
			kind: "transport",
			status: undefined,
			providerCode: STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE,
			anthropicErrorType: undefined,
			openaiErrorCode: undefined,
			headers: undefined,
		});
		expect(abortReasons).toHaveLength(1);
		expect(transportFailureFacts(abortReasons[0])).toMatchObject({
			kind: "transport",
			providerCode: STREAM_FIRST_EVENT_TIMEOUT_PROVIDER_CODE,
		});
	});

	it("rejects a synchronously buffered non-progress item after the absolute first-event deadline", async () => {
		let now = 0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						return { done: false as const, value: "ping" };
					},
				};
			},
		};
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 2,
			idleTimeoutMs: 100,
			errorMessage: "stream idle",
			firstItemErrorMessage: "first event timed out",
			isProgressItem: () => false,
		});

		expect((await iterator.next()).value).toBe("ping");
		now = 2;

		await expect(iterator.next()).rejects.toBeInstanceOf(FirstEventTimeoutError);
	});
});

describe("iterateWithIdleTimeout lazy watchdog parity", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("handles an empty iterator without closing or firing callbacks", async () => {
		let returnCalls = 0;
		let idleCalls = 0;
		let firstItemCalls = 0;
		const controller = new AbortController();
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						return { done: true as const, value: undefined };
					},
					async return() {
						returnCalls++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};
		const items: string[] = [];
		for await (const item of iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 50,
			idleTimeoutMs: 50,
			errorMessage: "stream idle",
			abortSignal: controller.signal,
			onIdle: () => {
				idleCalls++;
			},
			onFirstItemTimeout: () => {
				firstItemCalls++;
			},
		})) {
			items.push(item);
		}
		expect(items).toEqual([]);
		expect(returnCalls).toBe(0);
		expect(idleCalls).toBe(0);
		expect(firstItemCalls).toBe(0);
	});

	it("rejects immediately when AbortSignal is already aborted and closes the source once", async () => {
		let returnCalls = 0;
		let nextCalls = 0;
		const controller = new AbortController();
		controller.abort(new Error("already cancelled"));
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						nextCalls++;
						return { done: false as const, value: "never" };
					},
					async return() {
						returnCalls++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};
		const iterator = iterateWithIdleTimeout(source, {
			idleTimeoutMs: 50,
			errorMessage: "stream idle",
			abortSignal: controller.signal,
		});
		await expect(iterator.next()).rejects.toThrow("already cancelled");
		expect(nextCalls).toBe(0);
		expect(returnCalls).toBe(1);
	});

	it("aborts immediately while awaiting next() and removes the abort listener on cleanup", async () => {
		const controller = new AbortController();
		const addSpy = vi.spyOn(controller.signal, "addEventListener");
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
		let returnCalls = 0;
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						return Promise.withResolvers<IteratorResult<string>>().promise;
					},
					async return() {
						returnCalls++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};

		const iterator = iterateWithIdleTimeout(source, {
			idleTimeoutMs: 60_000,
			errorMessage: "stream idle",
			abortSignal: controller.signal,
		});

		const pending = iterator.next();
		await waitForTimerRegistration();
		controller.abort("esc pressed");
		await expect(pending).rejects.toThrow("esc pressed");
		expect(returnCalls).toBe(1);
		expect(addSpy).toHaveBeenCalledTimes(1);
		expect(removeSpy).toHaveBeenCalledTimes(1);
	});

	it("detects an AbortSignal fired between yielded items before calling next() again", async () => {
		const controller = new AbortController();
		let nextCalls = 0;
		let returnCalls = 0;
		const source: AsyncIterable<number> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						nextCalls++;
						return { done: false as const, value: nextCalls };
					},
					async return() {
						returnCalls++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};

		const seen: number[] = [];
		const consume = async () => {
			for await (const value of iterateWithIdleTimeout(source, {
				idleTimeoutMs: 5_000,
				errorMessage: "stream idle",
				abortSignal: controller.signal,
			})) {
				seen.push(value);
				controller.abort(new Error("aborted between yields"));
			}
		};
		await expect(consume()).rejects.toThrow("aborted between yields");
		expect(seen).toEqual([1]);
		expect(nextCalls).toBe(1);
		expect(returnCalls).toBe(1);
	});

	it("propagates both async rejections and synchronous throws from source.next()", async () => {
		const asyncFailure = new Error("async next failed");
		const syncFailure = new Error("sync next failed");
		let asyncReturns = 0;
		let syncReturns = 0;

		const asyncSource: AsyncIterable<number> = {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						throw asyncFailure;
					},
					async return() {
						asyncReturns++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};
		const syncSource: AsyncIterable<number> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						throw syncFailure;
					},
					async return() {
						syncReturns++;
						return { done: true as const, value: undefined };
					},
				};
			},
		};

		const controller = new AbortController();
		await expect(
			iterateWithIdleTimeout(asyncSource, {
				idleTimeoutMs: 1000,
				errorMessage: "stream idle",
				abortSignal: controller.signal,
			}).next(),
		).rejects.toBe(asyncFailure);
		await expect(
			iterateWithIdleTimeout(syncSource, {
				idleTimeoutMs: 1000,
				errorMessage: "stream idle",
				abortSignal: controller.signal,
			}).next(),
		).rejects.toBe(syncFailure);
		expect(asyncReturns).toBe(1);
		expect(syncReturns).toBe(1);
	});

	it("uses a single lazy timer without re-arming setTimeout on every progress item", async () => {
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
		const controller = new AbortController();
		let step = 0;
		const waiters: Array<(res: IteratorResult<string>) => void> = [];
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						if (step < 5) {
							step++;
							const { promise, resolve } = Promise.withResolvers<IteratorResult<string>>();
							waiters.push(resolve);
							return promise;
						}
						return Promise.resolve({ done: true as const, value: undefined });
					},
				};
			},
		};

		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 50,
			idleTimeoutMs: 50,
			errorMessage: "stream idle",
			abortSignal: controller.signal,
		});

		const received: string[] = [];
		for (let i = 0; i < 5; i++) {
			const nextPromise = iterator.next();
			await waitForTimerRegistration();
			// Advance 20ms per item: cumulative 100ms > 50ms window, proving deadline reset on yield.
			vi.advanceTimersByTime(20);
			waiters[i]!({ done: false, value: `tok-${i}` });
			const res = await nextPromise;
			if (!res.done) received.push(res.value);
		}
		expect((await iterator.next()).done).toBe(true);
		expect(received).toEqual(["tok-0", "tok-1", "tok-2", "tok-3", "tok-4"]);
		// Initial timer + lazy reschedules at 50ms/100ms — strictly fewer than 5 per-item timers.
		expect(setTimeoutSpy.mock.calls.length).toBeLessThanOrEqual(3);
		expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
	});

	it("reschedules promptly when transitioning from a longer first-item timeout to a shorter idle timeout", async () => {
		vi.useFakeTimers();
		let idleFired = 0;
		const source = (async function* () {
			yield "first";
			await Promise.withResolvers<never>().promise;
		})();
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 5_000,
			idleTimeoutMs: 25,
			errorMessage: "stream idle",
			onIdle: () => {
				idleFired++;
			},
		});

		expect((await iterator.next()).value).toBe("first");
		const pending = iterator.next();
		await waitForTimerRegistration();
		vi.advanceTimersByTime(25);
		const error = await pending.catch(err => err);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(FirstEventTimeoutError);
		expect((error as Error).message).toBe("stream idle");
		expect(idleFired).toBe(1);
	});

	it("lets a slow consumer win a buffered microtask item ahead of a 0ms idle budget, while rejecting a stalled source", async () => {
		let now = 0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		let deliverBuffered = true;
		const source: AsyncIterable<string> = {
			[Symbol.asyncIterator]() {
				return {
					next() {
						if (deliverBuffered) {
							return Promise.resolve({ done: false as const, value: "buffered-item" });
						}
						return Promise.withResolvers<IteratorResult<string>>().promise;
					},
				};
			},
		};
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: 10,
			idleTimeoutMs: 10,
			errorMessage: "stream idle",
		});

		// First progress item arrives at t=0 -> idle deadline is t=10.
		expect((await iterator.next()).value).toBe("buffered-item");
		// Consumer stalls past the idle deadline before reading the next item.
		now = 50;
		// Buffered microtask item must still win over the clamped 0ms watchdog timer.
		expect((await iterator.next()).value).toBe("buffered-item");

		// Now source genuinely hangs and consumer is already past deadline (t=100 vs deadline 60).
		deliverBuffered = false;
		now = 100;
		await expect(iterator.next()).rejects.toThrow("stream idle");
	});
});
