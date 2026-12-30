import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, PromptPrefixTracker, type StreamFn } from "@gajae-code/agent-core";
import type { AssistantMessage, Context, Message } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	__agentSessionPerfCounters,
	AgentSession,
	type AgentSessionEvent,
} from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TUI } from "@gajae-code/tui";
import * as utils from "@gajae-code/utils";
import { getDefaultTabWidth, setDefaultTabWidth } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";

function createAssistantStub(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock-api",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function disposeVirtualTerminal(terminal: VirtualTerminal): void {
	const host = terminal as unknown as { xterm?: { dispose?: () => void } };
	host.xterm?.dispose?.();
}

async function createTestSession(streamFn: StreamFn): Promise<{
	session: AgentSession;
	agent: Agent;
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
	authStorage: AuthStorage;
	tmpDir: string;
}> {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-wave2-test-"));
	const mock = createMockModel();
	const agent = new Agent({
		initialState: {
			model: mock.model,
			systemPrompt: ["Wave 2 test system prompt."],
			tools: [],
			messages: [],
		},
		streamFn,
	});
	const authStorage = await AuthStorage.create(path.join(tmpDir, "auth.db"));
	authStorage.setRuntimeApiKey(mock.model.provider, "wave2-test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const sessionManager = SessionManager.inMemory(tmpDir);
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"todo.reminders": false,
		"retry.enabled": false,
	});
	const session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
	return { session, agent, sessionManager, modelRegistry, authStorage, tmpDir };
}

describe("Wave 2 Slice 4: AgentSession dispose, streaming delta fast path, PromptPrefixTracker & TUI", () => {
	const savedTabWidth = getDefaultTabWidth();

	afterEach(() => {
		setDefaultTabWidth(savedTabWidth);
		__agentSessionPerfCounters.reset();
	});

	it("AgentSession.dispose() cancels all timeout timers immediately instead of pinning via Bun.sleep(2000)", async () => {
		const mock = createMockModel();
		const fixture = await createTestSession(mock.stream);
		const activeTimers = new Set<NodeJS.Timeout>();
		const scheduledDelays: number[] = [];
		const realSetTimeout = globalThis.setTimeout;
		const realClearTimeout = globalThis.clearTimeout;
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			fn: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			const handle = realSetTimeout(fn, delay, ...args);
			activeTimers.add(handle);
			if (typeof delay === "number") scheduledDelays.push(delay);
			return handle;
		}) as typeof setTimeout);
		const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: NodeJS.Timeout) => {
			if (handle !== undefined) activeTimers.delete(handle);
			return realClearTimeout(handle);
		}) as typeof clearTimeout);

		try {
			const start = performance.now();
			await fixture.session.dispose();
			const elapsedMs = performance.now() - start;

			expect(elapsedMs).toBeLessThan(1_000);
			// The 2s idle budget timer was scheduled via setTimeout and immediately cleared on settlement.
			expect(scheduledDelays.some(delay => delay > 0 && delay <= 2_000)).toBe(true);
			expect(activeTimers.size).toBe(0);
		} finally {
			setTimeoutSpy.mockRestore();
			clearTimeoutSpy.mockRestore();
			await fixture.modelRegistry.dispose();
			await fixture.sessionManager.close();
			fixture.authStorage.close();
			await fs.rm(fixture.tmpDir, { recursive: true, force: true });
		}
	});

	it("AgentSession.#trackAgentEvent streaming message_update fast path delivers sync & async subscribers and respects disposal", async () => {
		const deltas = ["Hel", "lo ", "wor", "ld!"];
		const streamFn: StreamFn = () => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const partial = createAssistantStub("");
				partial.content = [];
				stream.push({ type: "start", partial });
				const textBlock = { type: "text" as const, text: "" };
				partial.content.push(textBlock);
				stream.push({ type: "text_start", contentIndex: 0, partial });
				for (const delta of deltas) {
					textBlock.text += delta;
					stream.push({ type: "text_delta", contentIndex: 0, delta, partial });
				}
				stream.push({ type: "text_end", contentIndex: 0, content: textBlock.text, partial });
				stream.push({ type: "done", reason: "stop", message: partial });
				stream.end(partial);
			});
			return stream;
		};

		const fixture = await createTestSession(streamFn);
		const syncDeltas: string[] = [];
		const asyncDeltas: string[] = [];
		const asyncCompletions: Promise<void>[] = [];

		const unsubSync = fixture.session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				syncDeltas.push(event.assistantMessageEvent.delta);
			}
		});
		const unsubAsync = fixture.session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				const delta = event.assistantMessageEvent.delta;
				const work = Promise.resolve().then(() => {
					asyncDeltas.push(delta);
				});
				asyncCompletions.push(work);
				return work;
			}
			return undefined;
		});

		try {
			__agentSessionPerfCounters.reset();
			await fixture.session.prompt("Say hello", { skipCompactionCheck: true });
			await fixture.session.waitForIdle();
			await Promise.all(asyncCompletions);

			expect(syncDeltas).toEqual(deltas);
			expect(asyncDeltas).toEqual(deltas);
			expect(__agentSessionPerfCounters.messageUpdateSyncFastPaths).toBeGreaterThanOrEqual(deltas.length);

			// After dispose(), no further agent events reach subscribers.
			const countBeforeDispose = syncDeltas.length;
			await fixture.session.dispose();
			const syntheticPartial = createAssistantStub("late");
			fixture.agent.emitExternalEvent({
				type: "message_update",
				message: syntheticPartial,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "late", partial: syntheticPartial },
			});
			expect(syncDeltas.length).toBe(countBeforeDispose);
		} finally {
			unsubSync();
			unsubAsync();
			await fixture.session.dispose();
			await fixture.modelRegistry.dispose();
			await fixture.sessionManager.close();
			fixture.authStorage.close();
			await fs.rm(fixture.tmpDir, { recursive: true, force: true });
		}
	});

	it("TUI unsubscribes from onDefaultTabWidthChange on dispose() and does not retain stopped instances", async () => {
		const term = new VirtualTerminal(40, 8);
		const tui = new TUI(term);
		const invalidateSpy = vi.spyOn(tui, "invalidate");
		try {
			tui.start();
			setDefaultTabWidth(savedTabWidth === 4 ? 2 : 4);
			expect(invalidateSpy).toHaveBeenCalledTimes(1);

			tui.stop();
			tui.dispose();
			invalidateSpy.mockClear();

			setDefaultTabWidth(savedTabWidth === 4 ? 3 : 5);
			expect(invalidateSpy).toHaveBeenCalledTimes(0);
		} finally {
			invalidateSpy.mockRestore();
			tui.stop();
			tui.dispose();
			disposeVirtualTerminal(term);
		}

		// Verify an abandoned (stopped but undisposed) TUI is not strongly pinned by onDefaultTabWidthChange.
		const refs: WeakRef<TUI>[] = [];
		const createAbandonedTui = (): void => {
			const abandonedTerm = new VirtualTerminal(32, 6);
			const abandonedTui = new TUI(abandonedTerm);
			abandonedTui.start();
			abandonedTui.stop();
			disposeVirtualTerminal(abandonedTerm);
			refs.push(new WeakRef(abandonedTui));
		};
		for (let i = 0; i < 8; i++) createAbandonedTui();

		for (let attempt = 0; attempt < 5; attempt++) {
			Bun.gc(true);
			await Bun.sleep(5);
			if (refs.some(ref => ref.deref() === undefined)) break;
		}
		expect(refs.some(ref => ref.deref() === undefined)).toBe(true);
		// Triggering a tab-width change cleans up dead WeakRef subscriptions without throwing.
		expect(() => setDefaultTabWidth(savedTabWidth === 4 ? 2 : 4)).not.toThrow();
	});

	it("releases a collected, undisposed TUI's tab-width listener without waiting for a width change", async () => {
		const subscribe = utils.onDefaultTabWidthChange;
		let released = 0;
		const subscribeSpy = vi.spyOn(utils, "onDefaultTabWidthChange").mockImplementation(listener => {
			const unsubscribe = subscribe(listener);
			return () => {
				released++;
				unsubscribe();
			};
		});
		const width = getDefaultTabWidth();
		const refs: WeakRef<TUI>[] = [];
		try {
			const createAbandonedTui = (): void => {
				const abandonedTerm = new VirtualTerminal(32, 6);
				const abandonedTui = new TUI(abandonedTerm);
				abandonedTui.start();
				abandonedTui.stop();
				disposeVirtualTerminal(abandonedTerm);
				refs.push(new WeakRef(abandonedTui));
			};
			for (let i = 0; i < 8; i++) createAbandonedTui();
			expect(subscribeSpy).toHaveBeenCalledTimes(8);
			for (let attempt = 0; attempt < 20 && released === 0; attempt++) {
				Bun.gc(true);
				await Bun.sleep(5);
			}
		} finally {
			subscribeSpy.mockRestore();
		}
		expect(getDefaultTabWidth()).toBe(width);
		expect(released).toBeGreaterThan(0);
		expect(released).toBeLessThanOrEqual(refs.filter(ref => ref.deref() === undefined).length);
	});

	it("TUI pure-ASCII fast path preserves exact rendering vs ANSI, copy APCs, truncation, and erase controls", async () => {
		const term = new VirtualTerminal(20, 8);
		const tui = new TUI(term);
		const rows = [
			"plain ascii short",
			"abcdefghijklmnopqrstuvwxyz0123456789", // overflows width 20 -> exact 20-col slice
			"",
			"\x1b[32mgreen ansi\x1b[0m",
			"\x1b[2Jkeep\x1b[Ktext\x9b2J!",
			"\x1b_AGJC_COPY:row\x1b\\copied-row",
			"\x1b]8;;https://example.com\x07link-row\x1b]8;;\x07",
		];
		tui.addChild({
			render: () => [...rows],
			invalidate() {},
		});
		try {
			tui.start();
			await term.flush();
			await term.waitForRender();
			const viewport = term.getViewport();

			expect(viewport[0]?.trimEnd()).toBe("plain ascii short");
			expect(viewport[1]?.trimEnd()).toBe("abcdefghijklmnopqrst");
			expect(viewport[2]?.trimEnd()).toBe("");
			expect(viewport[3]?.trimEnd()).toBe("green ansi");
			expect(viewport[4]?.trimEnd()).toBe("keeptext!");
			expect(viewport[5]?.trimEnd()).toBe("copied-row");
			expect(viewport[6]?.trimEnd()).toBe("link-row");

			const observation = tui.getViewportObservation();
			expect(observation).not.toBeNull();
			expect(observation?.manualHistory).toBe(false);
		} finally {
			tui.stop();
			tui.dispose();
			disposeVirtualTerminal(term);
		}
	});

	it("PromptPrefixTracker caches deeply-frozen messages, detects shallow-frozen child mutations, and distinguishes lone surrogates", () => {
		const tracker = new PromptPrefixTracker();
		const model = { provider: "mock", id: "mock-model" };
		const deepFrozenMsg = Object.freeze({
			role: "user" as const,
			content: Object.freeze([Object.freeze({ type: "text" as const, text: "x".repeat(64) })]),
			timestamp: 1,
		}) as unknown as Message;
		const mutableChild = { type: "text" as const, text: `${"a".repeat(40)}\ud800` };
		const shallowFrozenMsg = Object.freeze({
			role: "user" as const,
			content: [mutableChild],
			timestamp: 2,
		}) as unknown as Message;

		const ctx1: Context = { systemPrompt: ["sys"], tools: [], messages: [deepFrozenMsg, shallowFrozenMsg] };
		const r1 = tracker.observe(model, ctx1);
		expect(r1?.change).toBe("initial");

		const r2 = tracker.observe(model, ctx1);
		expect(r2).toMatchObject({ change: "append", reusedMessages: 2 });
		expect(r2?.hash).toBe(r1?.hash);

		// Mutating a lone surrogate inside a long string inside a shallow-frozen message must be detected!
		mutableChild.text = `${"a".repeat(40)}\ud801`;
		const r3 = tracker.observe(model, ctx1);
		expect(r3).toMatchObject({ change: "messages", reusedMessages: 1, divergedRole: "user" });
		expect(r3?.hash).not.toBe(r1?.hash);
	});
});
