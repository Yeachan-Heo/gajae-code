import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ExtensionRunner } from "@gajae-code/coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";

describe("AgentSession session_context_clear event", () => {
	const cleanups: (() => Promise<void> | void)[] = [];

	afterEach(async () => {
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
});
