import { expect, test, vi } from "bun:test";
import * as path from "node:path";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { AwaitedJobs } from "../src/async/awaited-jobs";
import { runPrintMode } from "../src/modes/print-mode";
import { type SessionReclaim, sessionClaimSetOf } from "../src/session/internal/session-claim-set";
import { SessionManager } from "../src/session/session-manager";
import { awaitedJobSession } from "./helpers/awaited-job-session";

for (const filesystem of [false, true]) {
	test(`held SDK prompt delivers results in the same turn (filesystem=${filesystem})`, async () => {
		const h = await awaitedJobSession();
		if (filesystem) {
			const tools = h.session.agent.state.tools;
			h.session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
			h.session.agent.setTools(tools);
		}
		let settled = false;
		const run = h.session.sendUserMessage("launch", { holdAwaitedJobs: true }).finally(() => {
			settled = true;
		});
		try {
			await Promise.race([h.waiting, run, h.continued]);
			expect(h.events.some(e => e.type === "notice" && e.source === "awaited-jobs-wait")).toBe(true);
			expect(settled).toBe(false);
			expect(h.events.filter(e => e.type === "agent_end")).toHaveLength(0);
			h.complete();
			await h.continued;
			expect(settled).toBe(false);
			expect(JSON.stringify(h.mock.calls[1]?.context.messages).match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
			h.finish();
			await run;
			expect(h.events.filter(e => e.type === "agent_start")).toHaveLength(1);
			expect(h.events.filter(e => e.type === "agent_end")).toHaveLength(1);
		} finally {
			await h.dispose();
			await run.catch(() => {});
		}
	});
}

for (const route of ["steer", "followUp"] as const) {
	test(`accepted ${route} wakes a held turn and the next checkpoint waits again`, async () => {
		const h = await awaitedJobSession();
		const run = h.session.prompt("launch", { holdAwaitedJobs: true });
		try {
			await Promise.race([h.waiting, run]);
			const waitingAgain = Promise.withResolvers<void>();
			h.session.subscribe(event => {
				if (event.type === "notice" && event.source === "awaited-jobs-wait") waitingAgain.resolve();
			});
			await h.session[route]("USER-BYPASS");
			await Promise.race([h.continued, run]);
			expect(JSON.stringify(h.mock.calls[1]?.context.messages)).toContain("USER-BYPASS");
			expect(h.job().status).toBe("running");
			h.finish();
			await Promise.race([waitingAgain.promise, run]);
			expect(h.events.filter(event => event.type === "agent_end")).toHaveLength(0);
			h.complete();
			await run;
			const messages = JSON.stringify(h.mock.calls[2]?.context.messages);
			expect(messages.match(/USER-BYPASS/g)).toHaveLength(1);
			expect(messages.match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
		} finally {
			await h.dispose();
			await run.catch(() => {});
		}
	});
}

test("interrupt reports exactly the awaited results discarded before idle delivery", async () => {
	const h = await awaitedJobSession();
	try {
		await h.session.prompt("launch");
		h.complete();
		await h.job().promise;
		for (let i = 0; i < 50 && !h.session.yieldQueue.has("async-result"); i++) await Bun.sleep(1);
		expect(h.session.yieldQueue.has("async-result")).toBe(true);
		expect(h.session.isStreaming).toBe(false);
		h.session.yieldQueue.enqueue("async-result", { job: { id: "ordinary" }, result: "OTHER" });
		await Promise.all([h.session.abort({ cause: "user_interrupt" }), h.session.abort()]);
		expect(h.session.yieldQueue.has("async-result")).toBe(false);
		expect(h.events.filter(e => e.type === "notice" && e.source === "awaited-jobs")).toEqual([
			{
				type: "notice",
				source: "awaited-jobs",
				level: "warning",
				message: `Stop discarded queued results for awaited jobs: ${h.job().id}.`,
			},
		]);
	} finally {
		await h.dispose();
	}
});

test("switch commits while predecessor awaited output is formatting", async () => {
	const h = await awaitedJobSession();
	const manager = h.session.sessionManager;
	const target = path.join(manager.getCwd(), "successor.jsonl");
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const save = vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => async () => {
		started.resolve();
		return release.promise;
	});
	const delivery = vi.spyOn(AwaitedJobs.prototype, "deliver");
	try {
		await h.storage.writeText(target, `${JSON.stringify({ ...manager.getHeader(), id: crypto.randomUUID() })}\n`);
		await h.session.prompt("launch");
		const large = h.manager.register("bash", "large", async () => "PREDECESSOR-ONLY".repeat(1000), { await: true });
		await h.manager.getJob(large)!.promise;
		h.complete();
		await started.promise;
		const pending = delivery.mock.results.map(result => result.value);
		expect(await h.session.switchSession(target)).toBe(true);
		release.resolve("predecessor");
		await Promise.all(pending);
		expect(h.session.isAwaitingJobs).toBe(false);
		expect(h.session.yieldQueue.has("async-result")).toBe(false);
		h.finish();
		await h.session.prompt("successor");
		expect(JSON.stringify(h.mock.calls.at(-1)?.context.messages)).not.toContain("PREDECESSOR-ONLY");
	} finally {
		release.resolve("cleanup");
		delivery.mockRestore();
		save.mockRestore();
		await h.dispose();
	}
});

test("queued awaited result generation appears only once delayed artifact formatting enqueues it, and an abort drains it", async () => {
	const h = await awaitedJobSession();
	const manager = h.session.sessionManager;
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<string>();
	const save = vi.spyOn(manager, "captureArtifactPublication").mockImplementation(() => async () => {
		started.resolve();
		return release.promise;
	});
	const notified: (number | undefined)[] = [];
	const unsubscribe = h.session.onQueuedAwaitedResult(() => {
		notified.push(h.session.queuedAwaitedResultGeneration);
	});
	try {
		await h.session.prompt("launch");
		// Held: the awaited job still runs, so no result is queued for an abort to drain.
		expect(h.session.isAwaitingJobs).toBe(true);
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		const large = h.manager.register("bash", "large", async () => "LARGE-OUTCOME".repeat(1000), { await: true });
		await h.manager.getJob(large)!.promise;
		h.complete();
		await started.promise;
		await Bun.sleep(10);
		// Formatting owns the batch outside the queue: still nothing queued and nothing published.
		expect(h.session.yieldQueue.has("async-result")).toBe(false);
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		expect(notified).toEqual([]);

		release.resolve("slow-artifact");
		for (let i = 0; i < 500 && notified.length === 0; i++) await Bun.sleep(1);
		expect(notified).toHaveLength(1);
		const generation = notified[0];
		expect(generation).toBeTypeOf("number");
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.yieldQueue.has("async-result")).toBe(true);
		expect(h.session.queuedAwaitedResultGeneration).toBe(generation);

		await h.session.abort({ cause: "user_interrupt" });
		expect(h.session.yieldQueue.has("async-result")).toBe(false);
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		expect(h.session.isAwaitingJobs).toBe(false);
		const discarded = h.events.filter(e => e.type === "notice" && e.source === "awaited-jobs");
		expect(discarded).toHaveLength(1);
		expect(JSON.stringify(discarded)).toContain(h.job().id);
		await Bun.sleep(10);
		expect(notified).toHaveLength(1);
		expect(h.mock.calls).toHaveLength(1);
	} finally {
		release.resolve("cleanup");
		unsubscribe();
		save.mockRestore();
		await h.dispose();
	}
});

test("ordinary awaited delivery publishes its queued generation once and clears it when the result turn takes it", async () => {
	const h = await awaitedJobSession();
	const seen: (number | undefined)[] = [];
	const listenerError = Object.defineProperty(new Error("listener failure"), "cause", {
		get() {
			throw new Error("must not inspect listener errors");
		},
	});
	const throwing = h.session.onQueuedAwaitedResult(() => {
		throw listenerError;
	});
	const rejecting = h.session.onQueuedAwaitedResult(async () => {
		throw listenerError;
	});
	const removed = vi.fn();
	const unsubscribeRemoved = h.session.onQueuedAwaitedResult(removed);
	unsubscribeRemoved();
	unsubscribeRemoved();
	const unsubscribe = h.session.onQueuedAwaitedResult(() => {
		seen.push(h.session.queuedAwaitedResultGeneration);
	});
	try {
		await h.session.prompt("launch");
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		h.complete();
		await h.job().promise;
		for (let i = 0; i < 500 && seen.length === 0; i++) await Bun.sleep(1);
		expect(seen).toHaveLength(1);
		const generation = seen[0];
		expect(generation).toBeTypeOf("number");
		// Stays valid while the batch waits in the queue for the turn it starts.
		expect(h.session.queuedAwaitedResultGeneration).toBe(generation);

		// Throwing listeners neither break nor duplicate the ordinary delivery.
		await h.continued;
		expect(h.session.yieldQueue.has("async-result")).toBe(false);
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		h.finish();
		await h.session.waitForIdle();
		expect(h.mock.calls).toHaveLength(2);
		expect(JSON.stringify(h.mock.calls[1]?.context.messages).match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
		expect(h.session.isAwaitingJobs).toBe(false);
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		expect(seen).toEqual([generation]);
		expect(removed).not.toHaveBeenCalled();
	} finally {
		throwing();
		rejecting();
		unsubscribe();
		await h.dispose();
	}
});

test("failed handoff after adoption republishes only the restored writer's queued result", async () => {
	const h = await awaitedJobSession();
	const manager = h.session.sessionManager;
	const previous = manager.getSessionId();
	const generate = vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("Continue the fixture");
	const commit = manager.commitPreparedNewSession.bind(manager);
	const seen: (number | undefined)[] = [];
	const adopted: (number | undefined)[] = [];
	const restored: (number | undefined)[] = [];
	const restore = manager.restoreRollbackState.bind(manager);
	const restoreSpy = vi.spyOn(manager, "restoreRollbackState").mockImplementationOnce(async state => {
		await restore(state);
		restored.push(h.session.queuedAwaitedResultGeneration);
	});
	const spy = vi.spyOn(manager, "commitPreparedNewSession").mockImplementationOnce(prepared => {
		commit(prepared);
		adopted.push(h.session.queuedAwaitedResultGeneration);
		throw new Error("post-adoption failure");
	});
	try {
		await h.session.prompt("launch");
		const queued = Promise.withResolvers<void>();
		h.session.onQueuedAwaitedResult(() => {
			seen.push(h.session.queuedAwaitedResultGeneration);
			queued.resolve();
		});
		h.complete();
		await queued.promise;
		await expect(h.session.handoff()).rejects.toThrow("post-adoption failure");
		expect(adopted).toEqual([undefined]);
		expect(restored).toEqual([undefined]);
		expect(manager.getSessionId()).toBe(previous);
		expect(seen).toHaveLength(2);
		expect(seen[1]).not.toBe(seen[0]);
		expect(h.session.queuedAwaitedResultGeneration).toBe(seen[1]);
		await h.session.abort();
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
	} finally {
		spy.mockRestore();
		restoreSpy.mockRestore();
		generate.mockRestore();
		await h.dispose();
	}
}, 10_000);

test("an outcome finishing while a target is staged belongs to the enrolling writer", async () => {
	const h = await awaitedJobSession();
	const manager = h.session.sessionManager;
	try {
		await h.session.prompt("launch");
		await h.session.abort();
		const staged = vi.spyOn(manager, "getSessionId").mockReturnValue("staged-target");
		try {
			h.complete();
			await h.job().promise;
			for (let i = 0; i < 500 && !h.session.yieldQueue.has("async-result"); i++) await Bun.sleep(1);
			expect(h.session.yieldQueue.has("async-result")).toBe(true);
			expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		} finally {
			staged.mockRestore();
		}
		expect(h.session.queuedAwaitedResultGeneration).toBeTypeOf("number");
		await h.session.abort();
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
	} finally {
		await h.dispose();
	}
}, 10_000);

test("a committed successor cannot observe a predecessor batch while retirement is pending", async () => {
	const h = await awaitedJobSession();
	const manager = h.session.sessionManager;
	try {
		await h.session.prompt("launch");
		const queued = Promise.withResolvers<void>();
		h.session.onQueuedAwaitedResult(queued.resolve);
		h.complete();
		await queued.promise;
		const batch = h.session.queuedAwaitedResultGeneration;
		expect(batch).toBeTypeOf("number");
		const successor = SessionManager.inMemory(manager.getCwd());
		try {
			vi.spyOn(successor, "getSessionId").mockReturnValue(manager.getSessionId());
			h.session.sessionManager = successor;
			expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		} finally {
			h.session.sessionManager = manager;
			await successor.close();
		}
	} finally {
		await h.dispose();
	}
}, 10_000);

test("a branch cannot claim the predecessor's queued result during adoption", async () => {
	const h = await awaitedJobSession();
	try {
		await h.session.prompt("launch");
		const user = h.session.sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user");
		const queued = Promise.withResolvers<void>();
		h.session.onQueuedAwaitedResult(queued.resolve);
		h.complete();
		await queued.promise;
		expect(h.session.queuedAwaitedResultGeneration).toBeTypeOf("number");
		const queue = h.session.yieldQueue;
		const clear = queue.clearKind.bind(queue);
		const atRetirement: (number | undefined)[] = [];
		const spy = vi.spyOn(queue, "clearKind").mockImplementation(kind => {
			if (kind === "awaited-ingress") atRetirement.push(h.session.queuedAwaitedResultGeneration);
			return clear(kind);
		});
		try {
			expect((await h.session.branch(user!.id)).cancelled).toBe(false);
			expect(atRetirement).toEqual([undefined]);
			expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
	} finally {
		await h.dispose();
	}
}, 10_000);

test("discarding a queued awaited outcome preserves parked ordinary outcomes and notifications", async () => {
	const h = await awaitedJobSession();
	const q = h.session.yieldQueue;
	const unregister = q.register<string>("fixture-notification", { build: () => null });
	try {
		await h.session.prompt("launch");
		q.enqueue("async-result", { job: { id: "ordinary" }, generation: "", result: "OTHER" });
		q.enqueue("fixture-notification", "unrelated");
		const ready = Promise.withResolvers<void>();
		h.session.onQueuedAwaitedResult(ready.resolve);
		h.complete();
		await ready.promise;
		const generation = h.session.queuedAwaitedResultGeneration!;
		expect(h.session.discardQueuedAwaitedResult(generation + 1)).toBe(false);
		expect(h.session.queuedAwaitedResultGeneration).toBe(generation);
		expect(h.session.discardQueuedAwaitedResult(generation)).toBe(true);
		expect(h.session.discardQueuedAwaitedResult(generation)).toBe(false);
		expect(q.has("async-result")).toBe(true);
		expect(q.has("fixture-notification")).toBe(true);
		expect(h.session.isAwaitingJobs).toBe(false);
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		expect(h.events.filter(e => e.type === "notice" && e.source === "awaited-jobs")).toHaveLength(1);
	} finally {
		unregister();
		await h.dispose();
	}
}, 10_000);

test("an unrelated async result is never reported as a queued awaited result", async () => {
	const h = await awaitedJobSession();
	const listener = vi.fn();
	h.session.onQueuedAwaitedResult(listener);
	try {
		await h.session.prompt("launch");
		expect(h.session.isAwaitingJobs).toBe(true);
		h.session.yieldQueue.enqueue("async-result", { job: { id: "ordinary" }, generation: "", result: "OTHER" });
		await Bun.sleep(0);
		expect(h.session.yieldQueue.has("async-result")).toBe(true);
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
		expect(listener).not.toHaveBeenCalled();
		await h.session.abort();
		expect(h.session.yieldQueue.has("async-result")).toBe(false);
		expect(h.session.queuedAwaitedResultGeneration).toBeUndefined();
	} finally {
		await h.dispose();
	}
	// Disposal dropped the subscription; a late subscription is an inert no-op.
	const late = h.session.onQueuedAwaitedResult(listener);
	late();
	expect(listener).not.toHaveBeenCalled();
});

test("turn cancel releases an indefinite held monitor without cancelling or losing its result", async () => {
	const h = await awaitedJobSession();
	const run = h.session.prompt("launch", { holdAwaitedJobs: true });
	try {
		await Promise.race([h.waiting, run]);
		expect(h.events.filter(e => e.type === "agent_end")).toHaveLength(0);
		await h.cancelTurn();
		await run;
		expect(h.job().status).toBe("running");
		expect(h.job().abortController.signal.aborted).toBe(false);
		h.complete();
		await h.job().promise;
		expect(h.mock.calls).toHaveLength(1);
		const next = h.session.prompt("collect the result", { holdAwaitedJobs: true });
		await h.continued;
		h.finish();
		await next;
		const results = h.session.state.messages.filter(m => m.role === "custom" && m.customType === "async-result");
		expect(results).toHaveLength(1);
		expect(JSON.stringify(results)).toContain("EXACT-ONCE-OUTCOME");
	} finally {
		await h.dispose();
		await run.catch(() => {});
	}
});

test("branch after a held abort discards monitor ingress queued by the predecessor", async () => {
	const h = await awaitedJobSession();
	const run = h.session.prompt("launch", { holdAwaitedJobs: true });
	try {
		await Promise.race([h.waiting, run]);
		await h.cancelTurn();
		await run;
		await h.session.sendCustomMessage(
			{ customType: "monitor", content: "PREDECESSOR-ONLY", display: false, details: {} },
			{ triggerTurn: true },
		);
		expect(h.session.yieldQueue.has("awaited-ingress")).toBe(true);
		const user = h.session.sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "user");
		expect((await h.session.branch(user!.id)).cancelled).toBe(false);
		// Adoption itself retires the held dependency and its ingress, before any flush.
		expect(h.session.isAwaitingJobs).toBe(false);
		expect(h.session.yieldQueue.has("awaited-ingress")).toBe(false);
		const successor = h.session.prompt("successor");
		await Promise.race([h.continued, successor]);
		await h.session.yieldQueue.flush("streaming");
		expect(h.session.yieldQueue.has("awaited-ingress")).toBe(false);
		expect(JSON.stringify(h.session.agent.snapshotFollowUp())).not.toContain("PREDECESSOR-ONLY");
		h.finish();
		await successor;
		expect(JSON.stringify(h.mock.calls.map(call => call.context.messages))).not.toContain("PREDECESSOR-ONLY");
	} finally {
		await h.dispose();
		await run.catch(() => {});
	}
});

for (const mode of ["text", "json"] as const) {
	test(`${mode} print host waits for job result and the entire continuation before disposal`, async () => {
		const h = await awaitedJobSession();
		let output = "";
		const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk, ...args: unknown[]) => {
			output += String(chunk);
			const callback = args.find(arg => typeof arg === "function") as (() => void) | undefined;
			callback?.();
			return true;
		});
		let settled = false;
		const run = runPrintMode(h.session, { mode, initialMessage: "launch", suppressProcessExit: true }).finally(() => {
			settled = true;
		});
		try {
			await Promise.race([h.waiting, run]);
			expect(settled).toBe(false);
			expect(h.session.isDisposed).toBe(false);
			h.complete();
			await h.continued;
			expect(h.session.isDisposed).toBe(false);
			expect(settled).toBe(false);
			h.finish();
			await run;
			expect(h.session.isDisposed).toBe(true);
			expect(output).toContain("CONTINUATION-FINISHED");
			expect(h.mock.calls).toHaveLength(2);
			expect(JSON.stringify(h.mock.calls[1]?.context.messages).match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
		} finally {
			write.mockRestore();
			await h.dispose();
			await run.catch(() => {});
		}
	});
}

test("an abort after the awaited job ended, before its result starts a turn, leaves nothing awaited", async () => {
	const h = await awaitedJobSession();
	try {
		await h.session.prompt("launch");
		expect(h.session.isAwaitingJobs).toBe(true);
		h.complete();
		await h.job().promise;
		// The result waits in the queue for the turn it starts; nothing streams yet.
		while (!h.session.yieldQueue.has("async-result")) await Bun.sleep(1);
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.isAwaitingJobs).toBe(true);

		await h.session.abort();
		expect(h.session.yieldQueue.has("async-result")).toBe(false);
		expect(h.session.isAwaitingJobs).toBe(false);

		// No turn starts on its own afterwards, and the next prompt is an ordinary turn.
		await Bun.sleep(1_000);
		expect(h.mock.calls).toHaveLength(1);
		const next = h.session.prompt("carry on");
		await h.continued;
		h.finish();
		await next;
		expect(h.mock.calls).toHaveLength(2);
		expect(h.session.isAwaitingJobs).toBe(false);
		expect(h.events.filter(e => e.type === "agent_end").map(e => e.stopReason)).toEqual(["paused", "completed"]);
	} finally {
		await h.dispose();
	}
}, 30_000);

for (const gateOutcome of ["passes", "refuses"] as const) {
	test(`an abort while the result's delivery waits at the ownership gate keeps it awaited until the gate ${gateOutcome}`, async () => {
		const h = await awaitedJobSession();
		const gate = Promise.withResolvers<SessionReclaim>();
		const atGate = Promise.withResolvers<void>();
		let hold = false;
		const reclaim = vi.spyOn(sessionClaimSetOf(h.session.sessionManager), "reclaimCurrent").mockImplementation(() => {
			if (!hold) return undefined;
			atGate.resolve();
			return gate.promise;
		});
		try {
			await h.session.prompt("launch");
			hold = true;
			h.complete();
			await atGate.promise;
			// The batch has left the queue for its delivery, so the abort's queue drop cannot reach it.
			expect(h.session.yieldQueue.has("async-result")).toBe(false);
			expect(h.session.isAwaitingJobs).toBe(true);

			const aborted = h.session.abort();
			await Bun.sleep(20);
			expect(h.session.isAwaitingJobs).toBe(true);

			hold = false;
			h.finish();
			if (gateOutcome === "passes") gate.resolve({ status: "none" });
			else gate.reject(new Error("held elsewhere"));
			await aborted;
			await h.session.waitForIdle();
			expect(h.session.isAwaitingJobs).toBe(false);
			const outcomes = JSON.stringify(h.mock.calls.map(call => call.context.messages)).match(/EXACT-ONCE-OUTCOME/g);
			if (gateOutcome === "passes") {
				// The delivery was already under way, so its turn still runs and carries the result once.
				expect(h.mock.calls).toHaveLength(2);
				expect(JSON.stringify(h.mock.calls[1]?.context.messages).match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
			} else {
				expect(h.mock.calls).toHaveLength(1);
				expect(outcomes).toBeNull();
			}
		} finally {
			reclaim.mockRestore();
			await h.dispose();
		}
	}, 30_000);
}

for (const ordinary of ["mcp-notification", "async-result"] as const) {
	for (const admission of [1, 2]) {
		for (const mode of ["control", "abort", "abort-refused"] as const) {
			test(`awaited result co-drained with ordinary ${ordinary}: ${mode} at admission ${admission}`, async () => {
				const h = await awaitedJobSession();
				const queue = h.session.yieldQueue;
				const gate = Promise.withResolvers<SessionReclaim>();
				const atGate = Promise.withResolvers<void>();
				let hold = false;
				let attempts = 0;
				const reclaim = vi
					.spyOn(sessionClaimSetOf(h.session.sessionManager), "reclaimCurrent")
					.mockImplementation(() => {
						if (!hold) return undefined;
						if (++attempts < admission) return Promise.reject(new Error("retry admission"));
						atGate.resolve();
						return gate.promise;
					});
				const unregister = queue.register<string>("mcp-notification", {
					build: entries => ({
						role: "user",
						content: [{ type: "text", text: entries.join(" ") }],
						attribution: "agent",
						timestamp: Date.now(),
					}),
				});
				// Wrap the real completion synchronously so all entries share one idle flush.
				const enqueue = queue.enqueue.bind(queue);
				const spy = vi.spyOn(queue, "enqueue").mockImplementation((kind, entry) => {
					if (kind !== "async-result") return enqueue(kind, entry);
					if (ordinary === "async-result") {
						enqueue(kind, { job: { id: "first" }, generation: "", result: "ORDINARY-BEFORE" });
					}
					enqueue(kind, entry);
					if (ordinary === "mcp-notification") enqueue(ordinary, "ORDINARY-MCP");
					else enqueue(kind, { job: { id: "last" }, generation: "", result: "ORDINARY-AFTER" });
				});
				try {
					await h.session.prompt("launch");
					hold = true;
					h.complete();
					await atGate.promise;
					expect(attempts).toBe(admission);
					expect(queue.has()).toBe(false);
					expect(h.session.isAwaitingJobs).toBe(true);

					const aborted = mode === "control" ? undefined : h.session.abort();
					hold = false;
					h.finish();
					if (mode === "abort-refused") gate.reject(new Error("held elsewhere"));
					else gate.resolve({ status: "none" });
					await aborted;
					await h.session.waitForIdle();
					expect(queue.has()).toBe(false);
					expect(h.session.isAwaitingJobs).toBe(false);
					expect(h.mock.calls).toHaveLength(mode === "abort-refused" ? 1 : 2);
					const messages = JSON.stringify(h.mock.calls.map(call => call.context.messages));
					const delivered =
						messages.match(/ORDINARY-BEFORE|EXACT-ONCE-OUTCOME|ORDINARY-AFTER|ORDINARY-MCP/g) ?? [];
					if (mode === "abort-refused") expect(delivered).toEqual([]);
					else if (mode === "abort") expect(delivered).toEqual(["EXACT-ONCE-OUTCOME"]);
					else if (ordinary === "mcp-notification")
						expect(delivered).toEqual(["EXACT-ONCE-OUTCOME", "ORDINARY-MCP"]);
					else expect(delivered).toEqual(["ORDINARY-BEFORE", "EXACT-ONCE-OUTCOME", "ORDINARY-AFTER"]);
				} finally {
					hold = false;
					h.finish();
					gate.resolve({ status: "none" });
					spy.mockRestore();
					reclaim.mockRestore();
					unregister();
					await h.dispose();
				}
			}, 30_000);
		}
	}
}

test("ordinary idle batch is retained, retried once, then reported on local admission refusal", async () => {
	const h = await awaitedJobSession();
	const queue = h.session.yieldQueue;
	let attempts = 0;
	const reclaim = vi.spyOn(sessionClaimSetOf(h.session.sessionManager), "reclaimCurrent").mockImplementation(() => {
		attempts++;
		return Promise.reject(new Error("local admission refused"));
	});
	const unregister = queue.register<string>("ordinary-idle", {
		build: entries => ({
			role: "user",
			content: [{ type: "text", text: entries.join(" ") }],
			attribution: "agent",
			timestamp: Date.now(),
		}),
	});
	try {
		queue.enqueue("ordinary-idle", "ORDINARY-ONLY");
		await queue.flush("idle");
		expect(attempts).toBe(2);
		expect(queue.has()).toBe(false);
		expect(h.mock.calls).toHaveLength(0);
		expect(JSON.stringify(h.session.messages)).toContain("ORDINARY-ONLY");
		expect(
			h.events.filter(
				event =>
					event.type === "notice" &&
					event.source === "session-ownership" &&
					event.message.includes("automatic result admission failed twice"),
			),
		).toHaveLength(1);
		await queue.flush("idle");
		expect(attempts).toBe(2);
	} finally {
		reclaim.mockRestore();
		unregister();
		await h.dispose();
	}
}, 30_000);

for (const withOrdinary of [false, true] as const) {
	test(`${withOrdinary ? "mixed awaited and ordinary" : "awaited"} idle batch refused twice is reported once and never retried`, async () => {
		const h = await awaitedJobSession();
		const queue = h.session.yieldQueue;
		let attempts = 0;
		let hold = false;
		const reclaim = vi.spyOn(sessionClaimSetOf(h.session.sessionManager), "reclaimCurrent").mockImplementation(() => {
			if (!hold) return undefined;
			attempts++;
			return Promise.reject(new Error("local admission refused"));
		});
		const unregister = withOrdinary
			? queue.register<string>("ordinary-mixed", {
					build: entries => ({
						role: "user",
						content: [{ type: "text", text: entries.join(" ") }],
						attribution: "agent",
						timestamp: Date.now(),
					}),
				})
			: () => {};
		const enqueue = queue.enqueue.bind(queue);
		const enqueueSpy = withOrdinary
			? vi.spyOn(queue, "enqueue").mockImplementation((kind, entry) => {
					if (kind === "async-result") enqueue("ordinary-mixed", "ORDINARY-MIXED");
					return enqueue(kind, entry);
				})
			: undefined;
		const reported = Promise.withResolvers<void>();
		const unsubscribe = h.session.subscribe(event => {
			if (event.type === "notice" && event.message.includes("automatic result admission failed twice"))
				reported.resolve();
		});
		try {
			await h.session.prompt("launch");
			hold = true;
			h.complete();
			await Promise.race([
				reported.promise,
				Bun.sleep(10_000).then(() => {
					throw new Error("permanent idle admission failure was not reported");
				}),
			]);
			expect(attempts).toBe(2);
			expect(queue.has()).toBe(false);
			expect(h.mock.calls).toHaveLength(1);
			const context = JSON.stringify(h.session.messages);
			expect(context.match(/EXACT-ONCE-OUTCOME/g)).toHaveLength(1);
			if (withOrdinary) expect(context.match(/ORDINARY-MIXED/g)).toHaveLength(1);
			await Bun.sleep(50);
			expect(attempts).toBe(2);
			expect(queue.has()).toBe(false);
		} finally {
			hold = false;
			h.finish();
			unsubscribe();
			enqueueSpy?.mockRestore();
			unregister();
			reclaim.mockRestore();
			await h.dispose();
		}
	}, 30_000);
}

for (const route of ["prompt", "skill"] as const) {
	test(`without hold opt-in a non-ACP ${route} still publishes the awaited pause`, async () => {
		const h = await awaitedJobSession();
		try {
			if (route === "skill") await h.session.invokeSkill("held-fixture");
			else await h.session.prompt("launch");
			expect(h.job().status).toBe("running");
			expect(h.events.filter(e => e.type === "notice" && e.source === "awaited-jobs-wait")).toHaveLength(0);
			expect(h.events.filter(e => e.type === "agent_end")).toMatchObject([
				{ stopReason: "paused", pauseReason: "awaited_jobs" },
			]);
		} finally {
			await h.dispose();
		}
	});
}
