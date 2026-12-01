import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ExtensionRunner } from "@gajae-code/coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import {
	SessionAppendPersistenceError,
	type SessionEntry,
	SessionManager,
	SessionNearLimitAppendError,
} from "@gajae-code/coding-agent/session/session-manager";
import { ManagedCommittedMutationError } from "../src/session/internal/managed-session-storage";
import { SessionHeldError } from "../src/session/session-owner-holder";

describe("AgentSession session_context_clear event", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
		// Restore the persistence injection before the sessions are disposed.
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	type EmittedEvent = { type: string; sessionId?: string };

	async function createSession(): Promise<{ session: AgentSession; events: EmittedEvent[] }> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const authStorage = await AuthStorage.create(":memory:");
		const events: EmittedEvent[] = [];
		const extensionRunner = {
			hasHandlers: () => false,
			emit: vi.fn(async (event: EmittedEvent) => {
				events.push(event);
			}),
		} as unknown as ExtensionRunner;
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner,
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
});
