import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@gajae-code/agent-core";
import { TerminalIdleAdmissionError, YieldQueue } from "@gajae-code/coding-agent/session/yield-queue";

type Entry = {
	id: string;
	stale?: boolean;
};

function userMessage(text: string): AgentMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: 0,
	};
}

function messageText(message: AgentMessage): string {
	if (!("content" in message) || !Array.isArray(message.content)) return "";
	const block = message.content[0];
	return block?.type === "text" ? block.text : "";
}

function createHarness(initialStreaming: boolean) {
	let streaming = initialStreaming;
	const streamingMessages: AgentMessage[] = [];
	const idleBatches: AgentMessage[][] = [];
	const scheduledFlushes: Array<{ run: () => Promise<void>; onSkip: () => void }> = [];
	const queue = new YieldQueue({
		isStreaming: () => streaming,
		injectStreaming: message => {
			streamingMessages.push(message);
		},
		injectIdle: async messages => {
			idleBatches.push(messages);
		},
		scheduleIdleFlush: (run, onSkip) => {
			scheduledFlushes.push({ run, onSkip });
		},
	});
	return {
		queue,
		streamingMessages,
		idleBatches,
		scheduledFlushes,
		setStreaming: (value: boolean) => {
			streaming = value;
		},
	};
}

function createPermanentIdleFailureHarness() {
	let attempts = 0;
	const retryStarted = Promise.withResolvers<void>();
	const finishRetry = Promise.withResolvers<void>();
	const firstAppend = Promise.withResolvers<void>();
	const finishAppend = Promise.withResolvers<void>();
	const appended: string[] = [];
	const queue = new YieldQueue({
		isStreaming: () => false,
		injectStreaming: () => {
			throw new Error("Unexpected streaming delivery");
		},
		injectIdle: async () => {
			if (++attempts === 2) {
				retryStarted.resolve();
				await finishRetry.promise;
			}
			throw new Error("Idle delivery refused");
		},
		retainRejectedIdleBatch: () => true,
		onPermanentIdleFailure: async messages => {
			for (const message of messages) {
				appended.push(messageText(message));
				if (appended.length === 1) {
					firstAppend.resolve();
					await finishAppend.promise;
				}
			}
		},
		scheduleIdleFlush: () => {},
	});
	const build = (entries: Entry[]) => userMessage(entries.map(entry => entry.id).join(","));
	queue.register<Entry>("monitor-notification", { build });
	queue.register<Entry>("async-result", { build });
	queue.enqueue("monitor-notification", { id: "progress" });
	queue.enqueue("async-result", { id: "awaited" });
	const purgeProgress = () =>
		queue.removePendingIdleMessages("monitor-notification", message => messageText(message) === "progress");
	return { queue, retryStarted, finishRetry, firstAppend, finishAppend, appended, purgeProgress };
}

describe("YieldQueue", () => {
	test("enqueue while streaming defers until streaming flush", async () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("items", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		harness.queue.enqueue("items", { id: "a" });

		expect(harness.scheduledFlushes).toHaveLength(0);
		expect(harness.streamingMessages).toHaveLength(0);
		expect(harness.queue.has("items")).toBe(true);

		await harness.queue.flush("streaming");

		expect(harness.queue.has()).toBe(false);
		expect(harness.streamingMessages.map(messageText)).toEqual(["a"]);
	});

	test("enqueue while idle schedules one debounced idle flush", async () => {
		const harness = createHarness(false);
		harness.queue.register<Entry>("items", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		harness.queue.enqueue("items", { id: "a" });
		harness.queue.enqueue("items", { id: "b" });

		expect(harness.scheduledFlushes).toHaveLength(1);
		expect(harness.idleBatches).toHaveLength(0);

		await harness.scheduledFlushes[0]!.run();

		expect(harness.idleBatches).toHaveLength(1);
		expect(harness.idleBatches[0]?.map(messageText)).toEqual(["a,b"]);
	});

	test("streaming ignores the idle signal provider and failed idle lookup retains entries", async () => {
		let failSignal = true;
		let lookups = 0;
		const streaming: string[] = [];
		const idle: string[] = [];
		const controller = new AbortController();
		const queue = new YieldQueue({
			isStreaming: () => true,
			injectStreaming: message => {
				streaming.push(messageText(message));
			},
			injectIdle: async (messages, signal) => {
				if (signal !== controller.signal) throw new Error("Wrong idle signal");
				idle.push(...messages.map(messageText));
			},
			scheduleIdleFlush: () => {
				throw new Error("Unexpected idle scheduling");
			},
			getIdleFlushSignal: () => {
				lookups++;
				if (failSignal) throw new Error("Idle signal unavailable");
				return controller.signal;
			},
		});
		queue.register<Entry>("items", { build: entries => userMessage(entries.map(entry => entry.id).join(",")) });
		queue.enqueue("items", { id: "streaming" });
		await queue.flush("streaming");
		expect(lookups).toBe(0);
		expect(streaming).toEqual(["streaming"]);
		queue.enqueue("items", { id: "idle" });
		await queue.flush("idle");
		expect(lookups).toBe(1);
		expect(queue.has("items")).toBe(true);
		expect(idle).toEqual([]);
		failSignal = false;
		await queue.flush("idle");
		expect(lookups).toBe(2);
		expect(queue.has()).toBe(false);
		expect(idle).toEqual(["idle"]);
	});

	test("retains entries on admission failure and holds the recovered lease through delivery", async () => {
		let ready = false;
		let leased = false;
		let builds = 0;
		const enteredAdmission = Promise.withResolvers<void>();
		const drain = Promise.withResolvers<void>();
		const enteredDelivery = Promise.withResolvers<void>();
		const finishDelivery = Promise.withResolvers<void>();
		const scheduled: Array<(signal?: AbortSignal) => Promise<void>> = [];
		const batches: string[][] = [];
		const ownership: boolean[] = [];
		const signals: Array<AbortSignal | undefined> = [];
		const controller = new AbortController();
		const queue = new YieldQueue({
			isStreaming: () => false,
			injectStreaming: () => {
				throw new Error("Unexpected streaming delivery");
			},
			withIdleAdmission: async (body, signal) => {
				signals.push(signal);
				if (!ready) throw new Error("Delegation not ready");
				leased = true;
				enteredAdmission.resolve();
				try {
					await drain.promise;
					await body();
				} finally {
					leased = false;
				}
			},
			injectIdle: async messages => {
				ownership.push(leased);
				batches.push(messages.map(messageText));
				enteredDelivery.resolve();
				await finishDelivery.promise;
				ownership.push(leased);
			},
			scheduleIdleFlush: run => {
				scheduled.push(run);
			},
		});
		queue.register<Entry>("items", {
			build: entries => {
				builds++;
				return userMessage(entries.map(entry => entry.id).join(","));
			},
		});
		queue.enqueue("items", { id: "original" });
		await scheduled.shift()!(controller.signal);
		expect(queue.has("items")).toBe(true);
		expect(builds).toBe(0);
		expect(batches).toEqual([]);
		expect(scheduled).toHaveLength(0);
		ready = true;
		queue.rearmIdle();
		const delivery = scheduled.shift()!(controller.signal);
		try {
			await enteredAdmission.promise;
			expect(queue.has("items")).toBe(true);
			expect(builds).toBe(0);
			queue.enqueue("items", { id: "later" });
			drain.resolve();
			await enteredDelivery.promise;
			expect(queue.has()).toBe(false);
			expect(builds).toBe(1);
			expect(batches).toEqual([["original,later"]]);
			expect(leased).toBe(true);
		} finally {
			drain.resolve();
			finishDelivery.resolve();
			await delivery;
		}
		expect(ownership).toEqual([true, true]);
		expect(signals).toEqual([controller.signal, controller.signal]);
		expect(leased).toBe(false);
	});

	test("drops idle entries and releases them when admission fails terminally", async () => {
		const dropped: Array<{ kind: string; ids: string[] }> = [];
		const batches: string[][] = [];
		const queue = new YieldQueue({
			isStreaming: () => false,
			injectStreaming: () => {
				throw new Error("Unexpected streaming delivery");
			},
			withIdleAdmission: async () => {
				throw new TerminalIdleAdmissionError(new Error("startup readiness rejected"));
			},
			injectIdle: async messages => {
				batches.push(messages.map(messageText));
			},
			scheduleIdleFlush: () => {},
			onIdleEntriesDropped: (kind, entries) => {
				dropped.push({ kind, ids: (entries as Entry[]).map(entry => entry.id) });
			},
		});
		queue.register<Entry>("items", { build: entries => userMessage(entries.map(entry => entry.id).join(",")) });
		queue.register<Entry>("notes", { build: () => null });
		queue.enqueue("items", { id: "a" });
		queue.enqueue("notes", { id: "b" });

		await queue.flush("idle");

		expect(dropped).toEqual([
			{ kind: "items", ids: ["a"] },
			{ kind: "notes", ids: ["b"] },
		]);
		expect(queue.has()).toBe(false);
		expect(batches).toEqual([]);
	});

	test("allows progress cancellation while idle admission is still being retried", async () => {
		const { queue, retryStarted, finishRetry, finishAppend, appended, purgeProgress } =
			createPermanentIdleFailureHarness();
		const flush = queue.flush("idle");
		try {
			await retryStarted.promise;
			expect(purgeProgress()).toBe(1);
		} finally {
			finishRetry.resolve();
			finishAppend.resolve();
			await flush;
		}
		await queue.flush("idle");
		expect(appended).toEqual(["awaited"]);
	});

	test("does not reclaim appended progress or skip the next outcome during permanent failure reporting", async () => {
		const { queue, finishRetry, firstAppend, finishAppend, appended, purgeProgress } =
			createPermanentIdleFailureHarness();
		finishRetry.resolve();
		const flush = queue.flush("idle");
		let removed: number;
		try {
			await firstAppend.promise;
			expect(appended).toEqual(["progress"]);
			removed = purgeProgress();
		} finally {
			finishAppend.resolve();
			await flush;
		}
		await queue.flush("idle");
		expect(appended).toEqual(["progress", "awaited"]);
		expect(removed).toBe(0);
	});

	test("reports an ordinary refused idle batch once after one immediate retry and never retries again", async () => {
		let attempts = 0;
		const reported: AgentMessage[][] = [];
		const queue = new YieldQueue({
			isStreaming: () => false,
			injectStreaming: () => {
				throw new Error("Unexpected streaming delivery");
			},
			injectIdle: async () => {
				attempts++;
				throw new Error("local admission refused");
			},
			retainRejectedIdleBatch: () => true,
			onPermanentIdleFailure: async messages => {
				reported.push([...messages]);
			},
			scheduleIdleFlush: () => {},
		});
		queue.register<Entry>("items", { build: entries => userMessage(entries.map(entry => entry.id).join(",")) });
		queue.enqueue("items", { id: "ordinary" });

		await queue.flush("idle");

		expect(attempts).toBe(2);
		expect(reported).toHaveLength(1);
		expect(reported[0]?.map(messageText)).toEqual(["ordinary"]);
		expect(queue.has()).toBe(false);

		await queue.flush("idle");
		expect(attempts).toBe(2);
	});

	test("does not resurrect a cleared queue when a refused idle batch is retried", async () => {
		let attempts = 0;
		const dropped: string[] = [];
		const reported: AgentMessage[][] = [];
		let queue!: YieldQueue;
		queue = new YieldQueue({
			isStreaming: () => false,
			injectStreaming: () => {
				throw new Error("Unexpected streaming delivery");
			},
			injectIdle: async () => {
				attempts++;
				if (attempts === 1) queue.clear();
				throw new Error("local admission refused");
			},
			retainRejectedIdleBatch: () => true,
			onPermanentIdleFailure: async messages => {
				reported.push([...messages]);
			},
			onIdleEntriesDropped: (_kind, entries) => {
				dropped.push(...(entries as Entry[]).map(entry => entry.id));
			},
			scheduleIdleFlush: () => {},
		});
		queue.register<Entry>("items", { build: entries => userMessage(entries.map(entry => entry.id).join(",")) });
		queue.enqueue("items", { id: "cleared" });

		await queue.flush("idle");

		expect(attempts).toBe(1);
		expect(dropped).toEqual(["cleared"]);
		expect(reported).toEqual([]);
		expect(queue.has()).toBe(false);
	});

	test("does not resend a refused batch once acceptance disables retention", async () => {
		let attempts = 0;
		let accepted = false;
		const reported: AgentMessage[][] = [];
		const queue = new YieldQueue({
			isStreaming: () => false,
			injectStreaming: () => {
				throw new Error("Unexpected streaming delivery");
			},
			injectIdle: async () => {
				attempts++;
				accepted = true;
				throw new Error("post-acceptance failure");
			},
			retainRejectedIdleBatch: () => !accepted,
			onPermanentIdleFailure: async messages => {
				reported.push([...messages]);
			},
			scheduleIdleFlush: () => {},
		});
		queue.register<Entry>("items", { build: entries => userMessage(entries.map(entry => entry.id).join(",")) });
		queue.enqueue("items", { id: "accepted" });

		await queue.flush("idle");

		expect(attempts).toBe(1);
		expect(reported).toEqual([]);
		expect(queue.has()).toBe(false);
	});

	test("a skipped idle callback releases the debounce latch", () => {
		const harness = createHarness(false);
		harness.queue.register<Entry>("items", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		harness.queue.enqueue("items", { id: "a" });
		expect(harness.scheduledFlushes).toHaveLength(1);
		harness.scheduledFlushes[0]!.onSkip();
		harness.queue.enqueue("items", { id: "b" });

		expect(harness.scheduledFlushes).toHaveLength(2);
	});

	test("a stale skipped callback cannot clear newer flush ownership", async () => {
		const harness = createHarness(false);
		harness.queue.register<Entry>("items", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		harness.queue.enqueue("items", { id: "aborted" });
		expect(harness.scheduledFlushes).toHaveLength(1);
		harness.queue.clear();
		harness.queue.enqueue("items", { id: "fresh" });
		expect(harness.scheduledFlushes).toHaveLength(2);

		harness.scheduledFlushes[0]!.onSkip();
		harness.queue.enqueue("items", { id: "coalesced" });
		expect(harness.scheduledFlushes).toHaveLength(2);

		await harness.scheduledFlushes[1]!.run();
		expect(harness.idleBatches[0]?.map(messageText)).toEqual(["fresh,coalesced"]);
	});

	test("isStale drops stale entries and keeps survivors", async () => {
		const harness = createHarness(true);
		let survivorIds: string[] = [];
		harness.queue.register<Entry>("items", {
			isStale: entry => entry.stale === true,
			build: entries => {
				survivorIds = entries.map(entry => entry.id);
				return userMessage(survivorIds.join(","));
			},
		});

		harness.queue.enqueue("items", { id: "old", stale: true });
		harness.queue.enqueue("items", { id: "fresh" });
		await harness.queue.flush("streaming");

		expect(survivorIds).toEqual(["fresh"]);
		expect(harness.streamingMessages.map(messageText)).toEqual(["fresh"]);
	});

	test("build returning null does not inject", async () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("items", {
			build: () => null,
		});

		harness.queue.enqueue("items", { id: "a" });
		await harness.queue.flush("streaming");

		expect(harness.streamingMessages).toHaveLength(0);
		expect(harness.idleBatches).toHaveLength(0);
	});

	test("one kind failing in build does not abort other kinds", async () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("bad", {
			build: () => {
				throw new Error("boom");
			},
		});
		harness.queue.register<Entry>("good", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		harness.queue.enqueue("bad", { id: "bad" });
		harness.queue.enqueue("good", { id: "good" });
		await harness.queue.flush("streaming");

		expect(harness.streamingMessages.map(messageText)).toEqual(["good"]);
	});

	test("flush preserves registration order across kinds", async () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("second", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});
		harness.queue.register<Entry>("first", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});

		harness.queue.enqueue("first", { id: "first" });
		harness.queue.enqueue("second", { id: "second" });
		await harness.queue.flush("streaming");

		expect(harness.streamingMessages.map(messageText)).toEqual(["second", "first"]);
	});
});

describe("YieldQueue step-boundary drain", () => {
	type BoundaryEntry = Entry & { boundary: boolean };

	function registerBoundaryKind(harness: ReturnType<typeof createHarness>) {
		const built: string[][] = [];
		harness.queue.register<BoundaryEntry>("items", {
			isStale: entry => entry.stale === true,
			deliverAtStepBoundary: entry => entry.boundary,
			build: entries => {
				built.push(entries.map(entry => entry.id));
				return userMessage(entries.map(entry => entry.id).join(","));
			},
		});
		return built;
	}

	test("returns eligible entries and leaves ineligible ones, in order, for the before-yield flush", async () => {
		const harness = createHarness(true);
		registerBoundaryKind(harness);
		harness.queue.enqueue("items", { id: "a", boundary: true });
		harness.queue.enqueue("items", { id: "held-1", boundary: false });
		harness.queue.enqueue("items", { id: "b", boundary: true });
		harness.queue.enqueue("items", { id: "held-2", boundary: false });

		expect(harness.queue.drainStepBoundary().map(messageText)).toEqual(["a,b"]);
		// Nothing eligible remains: a second boundary yields nothing.
		expect(harness.queue.drainStepBoundary()).toEqual([]);
		expect(harness.streamingMessages).toHaveLength(0);

		await harness.queue.flush("streaming");
		expect(harness.streamingMessages.map(messageText)).toEqual(["held-1,held-2"]);
		expect(harness.queue.has()).toBe(false);
	});

	test("delivers each entry once: the before-yield flush finds nothing after a boundary drain", async () => {
		const harness = createHarness(true);
		const built = registerBoundaryKind(harness);
		harness.queue.enqueue("items", { id: "a", boundary: true });

		expect(harness.queue.drainStepBoundary().map(messageText)).toEqual(["a"]);
		await harness.queue.flush("streaming");

		expect(harness.streamingMessages).toHaveLength(0);
		expect(built).toEqual([["a"]]);
		expect(harness.queue.has()).toBe(false);
	});

	test("drops stale eligible entries and skips kinds without a boundary predicate", async () => {
		const harness = createHarness(true);
		registerBoundaryKind(harness);
		harness.queue.register<Entry>("plain", {
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});
		harness.queue.enqueue("items", { id: "gone", boundary: true, stale: true });
		harness.queue.enqueue("plain", { id: "plain" });

		expect(harness.queue.drainStepBoundary()).toEqual([]);
		expect(harness.queue.has("items")).toBe(false);
		expect(harness.queue.has("plain")).toBe(true);

		await harness.queue.flush("streaming");
		expect(harness.streamingMessages.map(messageText)).toEqual(["plain"]);
	});

	test("a throwing predicate keeps the entry on the before-yield path", async () => {
		const harness = createHarness(true);
		harness.queue.register<Entry>("items", {
			deliverAtStepBoundary: () => {
				throw new Error("predicate failure");
			},
			build: entries => userMessage(entries.map(entry => entry.id).join(",")),
		});
		harness.queue.enqueue("items", { id: "kept" });

		expect(harness.queue.drainStepBoundary()).toEqual([]);
		await harness.queue.flush("streaming");
		expect(harness.streamingMessages.map(messageText)).toEqual(["kept"]);
	});
});
