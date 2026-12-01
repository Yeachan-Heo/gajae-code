import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentOptions } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel, type MockModel, registerMockApi } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ExtensionRunner } from "@gajae-code/coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import {
	SessionAppendPersistenceError,
	type SessionEntry,
	SessionManager,
	SessionNearLimitAppendError,
} from "@gajae-code/coding-agent/session/session-manager";
import { waitForCondition } from "../../utils/test/helpers/wait-for";
import { ManagedCommittedMutationError } from "../src/session/internal/managed-session-storage";
import { SessionHeldError } from "../src/session/session-owner-holder";

registerMockApi();

describe("AgentSession session_context_clear event", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		// Restore the persistence injection before the sessions are disposed.
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	type EmittedEvent = { type: string; sessionId?: string };

	async function createSession(
		agentOptions: Partial<AgentOptions> = {},
		/** The recording runner stubs only emit; a session that runs turns needs none. */
		recordEvents = true,
	): Promise<{ session: AgentSession; events: EmittedEvent[] }> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const events: EmittedEvent[] = [];
		const extensionRunner = {
			hasHandlers: () => false,
			emit: vi.fn(async (event: EmittedEvent) => {
				events.push(event);
			}),
		} as unknown as ExtensionRunner;
		const session = new AgentSession({
			agent: new Agent({
				...agentOptions,
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner: recordEvents ? extensionRunner : undefined,
		});
		cleanups.push(async () => {
			await session.dispose();
			authStorage.close();
		});
		return { session, events };
	}

	it("emits once, with the session id, after a clear succeeds", async () => {
		const { session, events } = await createSession();

		expect(await session.clearContext()).toBe(true);

		expect(events.filter(event => event.type === "session_context_clear")).toEqual([
			{ type: "session_context_clear", sessionId: session.sessionId },
		]);
	});

	it("emits nothing for a clear that is refused", async () => {
		const { session, events } = await createSession();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		// Another transition (MCP control) owns the session, so the clear is refused before it starts.
		const control = session.withMcpControlAdmission(session.sessionLifecycle.generation, async () => {
			entered.resolve();
			await release.promise;
		});
		await entered.promise;

		await expect(session.clearContext()).rejects.toMatchObject({ code: "busy" });
		release.resolve();
		await control;

		expect(events.filter(event => event.type === "session_context_clear")).toEqual([]);
	});

	/** Fail the clear's `nth` persisted append (1 = the clear root) with `failure`; the others persist. */
	function failNthAppend(session: AgentSession, nth: number, failure: () => Error): void {
		const persist = session.sessionManager._persist.bind(session.sessionManager);
		let appends = 0;
		vi.spyOn(session.sessionManager, "_persist").mockImplementation((entry: SessionEntry) => {
			if (++appends === nth) throw failure();
			persist(entry);
		});
	}

	async function seedHistory(session: AgentSession): Promise<string | null> {
		const message = { role: "user" as const, content: "earlier question", timestamp: Date.now() };
		session.sessionManager.appendMessage(message);
		session.agent.appendMessage(message);
		return session.sessionManager.getLeafId();
	}

	function liveContents(session: AgentSession): unknown[] {
		return session.agent.state.messages.map(message => ("content" in message ? message.content : undefined));
	}

	function isContextClearRoot(entry: SessionEntry | undefined): boolean {
		return entry?.type === "custom" && entry.customType === "context_clear" && entry.parentId === null;
	}

	it("emits once when a near-limit clear-root append throws but keeps the new root", async () => {
		const { session, events } = await createSession();
		await seedHistory(session);
		failNthAppend(
			session,
			1,
			() => new SessionNearLimitAppendError({ entryBytes: 1, liveBytes: 1, capBytes: 1, entryRetained: true }),
		);

		await expect(session.clearContext()).rejects.toBeInstanceOf(SessionNearLimitAppendError);

		expect(isContextClearRoot(session.sessionManager.getBranch()[0])).toBe(true);
		expect(liveContents(session)).toEqual([]);
		expect(events.filter(event => event.type === "session_context_clear")).toEqual([
			{ type: "session_context_clear", sessionId: session.sessionId },
		]);
	});

	it("emits once when a committed-uncertain clear-root append throws but keeps the new root", async () => {
		const { session, events } = await createSession();
		await seedHistory(session);
		failNthAppend(
			session,
			1,
			() => new ManagedCommittedMutationError("append", new Error("committed_outcome_uncertain")),
		);

		await expect(session.clearContext()).rejects.toBeInstanceOf(SessionAppendPersistenceError);

		expect(isContextClearRoot(session.sessionManager.getBranch()[0])).toBe(true);
		expect(liveContents(session)).toEqual([]);
		expect(events.filter(event => event.type === "session_context_clear")).toEqual([
			{ type: "session_context_clear", sessionId: session.sessionId },
		]);
	});

	it("emits once when an append after the clear root fails", async () => {
		const { session, events } = await createSession();
		await seedHistory(session);
		// The clear root persists; the thinking-level append that follows it fails and is rolled back.
		failNthAppend(session, 2, () => new Error("disk full"));

		await expect(session.clearContext()).rejects.toBeInstanceOf(SessionAppendPersistenceError);

		expect(isContextClearRoot(session.sessionManager.getLeafEntry())).toBe(true);
		expect(liveContents(session)).toEqual([]);
		expect(events.filter(event => event.type === "session_context_clear")).toEqual([
			{ type: "session_context_clear", sessionId: session.sessionId },
		]);
	});

	it("emits nothing when the clear-root append is refused before writing", async () => {
		const { session, events } = await createSession();
		const leafBefore = await seedHistory(session);
		// Another process holds the session: the write gate refuses and the root is rolled back.
		failNthAppend(session, 1, () => new SessionHeldError(session.sessionId));

		await expect(session.clearContext()).rejects.toBeInstanceOf(SessionHeldError);

		expect(session.sessionManager.getLeafId()).toBe(leafBefore);
		expect(session.sessionManager.getBranch().some(isContextClearRoot)).toBe(false);
		// Nothing was cleared, so the live agent keeps its history too.
		expect(liveContents(session)).toEqual(["earlier question"]);
		expect(events.filter(event => event.type === "session_context_clear")).toEqual([]);
	});

	it("keeps the live history and emits nothing when the flush before the clear root fails", async () => {
		const { session, events } = await createSession();
		const leafBefore = await seedHistory(session);
		// A fresh writer's flush or fsync fails after the preflight, before any clear root is appended.
		vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("fsync failed"));

		await expect(session.clearContext()).rejects.toThrow("fsync failed");

		expect(session.sessionManager.getLeafId()).toBe(leafBefore);
		expect(session.sessionManager.getBranch().some(isContextClearRoot)).toBe(false);
		expect(liveContents(session)).toEqual(["earlier question"]);
		expect(events.filter(event => event.type === "session_context_clear")).toEqual([]);
	});

	/** A session whose first turn streams until a transition aborts it, with steer, follow-up and next-turn work queued. */
	async function sessionWithQueuedWork() {
		// The first turn streams until the transition aborts it; every later turn answers at once.
		const mock = createMockModel({
			responses: [{ delayMs: 60_000, content: ["never delivered"] }],
			handler: { content: ["answered"], stopReason: "stop" },
		});
		const { session } = await createSession(
			{ getApiKey: () => "test-key", convertToLlm, streamFn: mock.stream },
			false,
		);
		const firstTurn = session.prompt("first question").catch(() => undefined);
		await waitForCondition(() => session.agent.state.isStreaming, 5_000, {
			intervalMs: 5,
			label: "first turn streaming",
		});
		await session.steer("queued steer");
		await session.followUp("queued follow-up");
		session.queueDeferredMessageForTests(
			{ role: "custom", customType: "probe", content: "queued next turn", display: false, timestamp: Date.now() },
			false,
		);
		expect(session.agent.snapshotSteering()).toHaveLength(1);
		expect(session.agent.snapshotFollowUp()).toHaveLength(1);
		return { session, mock, firstTurn };
	}

	/** Everything the failed transition settled as removed is gone from every queue, and the next turn sends none of it. */
	async function expectQueuedWorkDropped(session: AgentSession, mock: MockModel): Promise<void> {
		expect(session.agent.snapshotSteering()).toEqual([]);
		expect(session.agent.snapshotFollowUp()).toEqual([]);
		expect(session.pendingMessageCounts).toEqual({ steering: 0, followUp: 0, nextTurn: 0 });

		await session.prompt("next question");
		const sent = JSON.stringify(mock.calls.at(-1)?.context.messages);
		expect(sent).toContain("first question");
		expect(sent).toContain("next question");
		for (const dropped of ["queued steer", "queued follow-up", "queued next turn"])
			expect(sent).not.toContain(dropped);
	}

	it("drops queued steer, follow-up and next-turn work it reported removed when the flush fails", async () => {
		const { session, mock, firstTurn } = await sessionWithQueuedWork();
		vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("fsync failed"));

		await expect(session.clearContext()).rejects.toThrow("fsync failed");
		await firstTurn;

		await expectQueuedWorkDropped(session, mock);
	});

	it("ignores malformed owned-completion metadata on a steer its abort disowned", async () => {
		const { session, firstTurn } = await sessionWithQueuedWork();
		// Extension details reach the session unnormalized; this steer carries a malformed envelope.
		const admission = session.agent.steer({
			role: "custom",
			customType: "extension-steer",
			content: "malformed metadata",
			display: false,
			details: { ownedCompletions: [null] },
			timestamp: Date.now(),
		});
		expect(admission.admitted).toBe(true);

		// The abort disowns it and /new settles it: the malformed envelope is skipped, not dereferenced.
		expect(await session.newSession()).toBe(true);
		await firstTurn;
		expect(session.pendingMessageCounts).toEqual({ steering: 0, followUp: 0, nextTurn: 0 });
	});

	it("drops a skill chip whose dispatch fails before it is queued when a new session is refused", async () => {
		const { session, firstTurn } = await sessionWithQueuedWork();
		// A skill registers its chip, then dispatches; the dispatch reaches the session only once /new runs.
		const tag = session.enqueueCustomMessageDisplay("skill chip", "followUp");
		const prepareEntered = Promise.withResolvers<void>();
		const prepareGate = Promise.withResolvers<void>();
		vi.spyOn(session.sessionManager, "prepareNewSession").mockImplementationOnce(async () => {
			prepareEntered.resolve();
			await prepareGate.promise;
			throw new Error("prepare failed");
		});
		const transition = session.newSession();
		await prepareEntered.promise;

		await expect(
			session.sendCustomMessage(
				{ customType: "skill", content: "skill body", display: true, details: { __pendingDisplayTag: tag } },
				{ deliverAs: "followUp" },
			),
		).rejects.toMatchObject({ code: "busy" });
		prepareGate.resolve();
		await expect(transition).rejects.toThrow("prepare failed");
		await firstTurn;

		// Nothing was queued for the chip, so it is gone; the predecessor's queued follow-up stays (#3138).
		expect(session.getQueuedMessages().followUp).toEqual(["queued follow-up"]);
		expect(session.agent.snapshotFollowUp()).toHaveLength(1);
	});

	it("drops the tag-only chip of a custom steer its abort disowned when a new session is refused", async () => {
		const { session, firstTurn } = await sessionWithQueuedWork();
		const tag = session.enqueueCustomMessageDisplay("steer chip", "steer");
		// Steered straight into the run, so its chip is still tag-only when the abort disowns it.
		const admission = session.agent.steer({
			role: "custom",
			customType: "skill",
			content: "skill steer",
			display: true,
			details: { __pendingDisplayTag: tag },
			timestamp: Date.now(),
		});
		expect(admission.admitted).toBe(true);
		vi.spyOn(session.sessionManager, "prepareNewSession").mockRejectedValueOnce(new Error("prepare failed"));

		await expect(session.newSession()).rejects.toThrow("prepare failed");
		await firstTurn;

		expect(session.getQueuedMessages().steering).not.toContain("steer chip");
		expect(session.getQueuedMessages().followUp).toEqual(["queued follow-up"]);
	});

	it("settles the steers its abort disowned when a new session fails before it commits", async () => {
		const { session, firstTurn } = await sessionWithQueuedWork();
		const tracked = await session.submitUserMessage("tracked steer", { deliverAs: "steer", trackSubmission: true });
		session.setTodoPhases([{ name: "Keep", tasks: [{ content: "predecessor todo", status: "in_progress" }] }]);
		const todos = session.getTodoPhases();
		vi.spyOn(session.sessionManager, "prepareNewSession").mockRejectedValueOnce(new Error("prepare failed"));

		await expect(session.newSession()).rejects.toThrow("prepare failed");
		await firstTurn;

		// The abort ran with the event bridge disconnected and disowned the run's steering: those steers
		// are settled as removed, receipts and display included, instead of waiting for an agent_end.
		const settled = (receipt: Promise<unknown>) =>
			Promise.race([receipt, Bun.sleep(1_000).then(() => "still pending")]);
		expect(await settled(tracked.execution)).toMatchObject({ disposition: "removed" });
		expect(await settled(tracked.terminal)).toMatchObject({ disposition: "removed" });
		expect(session.getQueuedMessages().steering).toEqual([]);
		// Everything else the predecessor queued, and its todos, survive the refusal (#3138).
		expect(session.agent.snapshotFollowUp()).toHaveLength(1);
		expect(session.getPendingNextTurnMessagesForTests()).toHaveLength(1);
		expect(session.getTodoPhases()).toEqual(todos);

		expect(await session.newSession()).toBe(true);
		expect(session.pendingMessageCounts).toEqual({ steering: 0, followUp: 0, nextTurn: 0 });
	});

	it("keeps queued work through a new session that fails before it commits, and drops it at the commit", async () => {
		const { session, mock, firstTurn } = await sessionWithQueuedWork();
		const sessionId = session.sessionId;
		vi.spyOn(session.sessionManager, "prepareNewSession").mockRejectedValueOnce(new Error("prepare failed"));

		await expect(session.newSession()).rejects.toThrow("prepare failed");
		await firstTurn;

		// Refused before its commit: the predecessor keeps its executable queues, none reported removed
		// (#3138). The abort itself still settles the interrupted run's unconsumed steer.
		expect(session.sessionId).toBe(sessionId);
		expect(session.agent.snapshotFollowUp()).toHaveLength(1);
		expect(session.getPendingNextTurnMessagesForTests()).toHaveLength(1);

		// The retry commits: the predecessor's queued work is dropped there and never runs in the successor.
		expect(await session.newSession()).toBe(true);
		expect(session.agent.snapshotSteering()).toEqual([]);
		expect(session.agent.snapshotFollowUp()).toEqual([]);
		expect(session.pendingMessageCounts).toEqual({ steering: 0, followUp: 0, nextTurn: 0 });
		await session.prompt("next question");
		const sent = JSON.stringify(mock.calls.at(-1)?.context.messages);
		expect(sent).toContain("next question");
		for (const dropped of ["queued steer", "queued follow-up", "queued next turn"])
			expect(sent).not.toContain(dropped);
	});

	/**
	 * Messages as role and content, the part a provider request and a restart both carry. Request-scoped
	 * context (the volatile workspace reminder) is live only by design and injected again on each turn.
	 */
	function conversation(messages: readonly { role: string; content?: unknown; customType?: string }[]): unknown[] {
		return messages
			.filter(message => message.customType !== "volatile-project-context")
			.map(message => ({ role: message.role, content: message.content }));
	}

	for (const [failure, inject] of [
		[
			"the flush before the clear root fails",
			(session: AgentSession) =>
				vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("fsync failed")),
		],
		[
			"the clear-root append is refused before writing",
			(session: AgentSession) => failNthAppend(session, 1, () => new SessionHeldError(session.sessionId)),
		],
	] as const) {
		it(`keeps the live history equal to the transcript when ${failure} after an abort drained an IRC exchange`, async () => {
			const { session, mock, firstTurn } = await sessionWithQueuedWork();
			// A background exchange admitted into the live run: the clear's abort drains it into the Agent
			// while the event processor that persists messages is disconnected.
			await session.respondAsBackground({ from: "0-Main", message: "drained ping", awaitReply: false });
			inject(session);

			await expect(session.clearContext()).rejects.toThrow();
			await firstTurn;

			// Nothing the transcript lacks stays live: the Agent matches what a restart reconstructs.
			const live = JSON.stringify(session.agent.state.messages);
			expect(live).not.toContain("drained ping");
			expect(conversation(session.agent.state.messages)).toEqual(
				conversation(session.buildDisplaySessionContext().messages),
			);

			await session.prompt("next question");
			const sent = mock.calls.at(-1)?.context.messages ?? [];
			expect(JSON.stringify(sent)).not.toContain("drained ping");
			expect(JSON.stringify(sent)).toContain("first question");
			expect(JSON.stringify(sent)).toContain("next question");
		});
	}

	/**
	 * A session on the mock model whose IRC reply generation waits for `releaseReply`, and whose next
	 * flush (the clear's, before its root) waits for `settleFlush` and then fails or passes.
	 */
	function lateDeliveryHarness() {
		const replyStarted = Promise.withResolvers<void>();
		const replyGate = Promise.withResolvers<void>();
		const model = createMockModel({
			handler: async () => {
				replyStarted.resolve();
				await replyGate.promise;
				return { content: ["late pong"] };
			},
		});
		const sessionManager = SessionManager.inMemory();
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				convertToLlm,
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: {
				getApiKey: async () => "test-key",
				getAvailable: () => [model],
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as never,
		});
		cleanups.push(() => session.dispose());
		const flushEntered = Promise.withResolvers<void>();
		const flushGate = Promise.withResolvers<"fails" | "passes">();
		const flush = sessionManager.flush.bind(sessionManager);
		vi.spyOn(sessionManager, "flush").mockImplementationOnce(async () => {
			flushEntered.resolve();
			if ((await flushGate.promise) === "fails") throw new Error("fsync failed");
			await flush();
		});
		return {
			session,
			replyStarted: replyStarted.promise,
			releaseReply: () => replyGate.resolve(),
			flushEntered: flushEntered.promise,
			settleFlush: (outcome: "fails" | "passes") => flushGate.resolve(outcome),
		};
	}

	async function settleClear(session: AgentSession, clear: Promise<boolean>, outcome: "fails" | "passes") {
		if (outcome === "fails") await expect(clear).rejects.toThrow("fsync failed");
		else expect(await clear).toBe(true);
		if (outcome === "passes") expect(isContextClearRoot(session.sessionManager.getBranch()[0])).toBe(true);
	}

	/** The live history and the current transcript branch both carry `text`, once the held delivery lands. */
	async function expectDeliveredAndPersisted(session: AgentSession, text: string): Promise<void> {
		await waitForCondition(() => JSON.stringify(session.agent.state.messages).includes(text), 2_000, {
			intervalMs: 5,
			label: `${text} delivered`,
		});
		await waitForCondition(() => JSON.stringify(session.sessionManager.getBranch()).includes(text), 2_000, {
			intervalMs: 5,
			label: `${text} persisted`,
		});
	}

	for (const outcome of ["fails", "passes"] as const) {
		it(`delivers and persists an IRC exchange that completes during the clear when its flush ${outcome}`, async () => {
			const harness = lateDeliveryHarness();
			const { session } = harness;
			const exchange = session.respondAsBackground({ from: "0-Main", message: "late ping", awaitReply: true });
			await harness.replyStarted;
			const clear = session.clearContext();
			await harness.flushEntered;

			// The reply finishes while the clear waits on its flush: the sender is told it was delivered.
			harness.releaseReply();
			expect((await exchange).replyText).toBe("late pong");
			harness.settleFlush(outcome);
			await settleClear(session, clear, outcome);

			await expectDeliveredAndPersisted(session, "late ping");
			await expectDeliveredAndPersisted(session, "late pong");
		});

		it(`delivers and persists a command result recorded during the clear when its flush ${outcome}`, async () => {
			const harness = lateDeliveryHarness();
			const { session } = harness;
			const clear = session.clearContext();
			await harness.flushEntered;

			session.recordBashResult("echo late", {
				output: "late command output",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 19,
				outputLines: 1,
				outputBytes: 19,
			});
			harness.settleFlush(outcome);
			await settleClear(session, clear, outcome);

			await expectDeliveredAndPersisted(session, "late command output");
		});
	}

	for (const outcome of ["fails", "lands"] as const) {
		it(`keeps a command result queued before the clear where it was typed when the clear ${outcome}`, async () => {
			const { session, firstTurn } = await sessionWithQueuedWork();
			// Recorded while the turn streams, so it waits for the turn's end, which the clear's abort brings.
			session.recordBashResult("echo before", {
				output: "before clear output",
				exitCode: 0,
				cancelled: false,
				truncated: false,
				totalLines: 1,
				totalBytes: 19,
				outputLines: 1,
				outputBytes: 19,
			});
			if (outcome === "fails") {
				vi.spyOn(session.sessionManager, "flush").mockRejectedValueOnce(new Error("fsync failed"));
				await expect(session.clearContext()).rejects.toThrow("fsync failed");
			} else {
				expect(await session.clearContext()).toBe(true);
			}
			await firstTurn;
			await Bun.sleep(100);

			const live = JSON.stringify(session.agent.state.messages).includes("before clear output");
			const branch = JSON.stringify(session.sessionManager.getBranch()).includes("before clear output");
			const saved = JSON.stringify(session.sessionManager.getEntries()).includes("before clear output");
			// Typed before the clear: it is saved to the predecessor, and the live history matches the branch.
			expect(saved).toBe(true);
			expect(live).toBe(branch);
			// A clear that lands starts the new context without it, as before.
			if (outcome === "lands") expect(branch).toBe(false);
		});
	}

	it("does not let a held row that failed at release hold back results typed before a later clear", async () => {
		const harness = lateDeliveryHarness();
		const { session } = harness;
		const shellOutput = (output: string) => ({
			output,
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: output.length,
			outputLines: 1,
			outputBytes: output.length,
		});
		const firstClear = session.clearContext();
		await harness.flushEntered;
		session.recordBashResult("echo held", shellOutput("held output"));
		// The release cannot append the held row, so it stays queued after the first clear.
		vi.spyOn(session.agent, "appendMessage").mockImplementationOnce(() => {
			throw new Error("append refused");
		});
		harness.settleFlush("passes");
		expect(await firstClear).toBe(true);
		await Bun.sleep(50);
		expect(JSON.stringify(session.agent.state.messages)).not.toContain("held output");

		// A later turn streams; a result typed now waits for its end, which the second clear brings.
		const turn = session.prompt("second question").catch(() => undefined);
		await waitForCondition(() => session.agent.state.isStreaming, 2_000, {
			intervalMs: 5,
			label: "second turn streaming",
		});
		session.recordBashResult("echo typed", shellOutput("typed before the second clear"));
		expect(await session.clearContext()).toBe(true);
		await turn;
		await Bun.sleep(100);

		// Typed before the second clear: saved to the branch it was typed on, not carried into the new one.
		expect(JSON.stringify(session.sessionManager.getEntries())).toContain("typed before the second clear");
		expect(JSON.stringify(session.sessionManager.getBranch())).not.toContain("typed before the second clear");
		expect(JSON.stringify(session.agent.state.messages)).not.toContain("typed before the second clear");
	});
});
