/**
 * Deferred bash/Python execution results with unknown publication outcomes that
 * reconcile as committed must close the session immediately to prevent blocking
 * future writes while the current prompt finishes successfully (#7843 Finding 2).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai/models";
import { z } from "zod/v4";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import { SessionManager } from "../src/session/session-manager";

const roots: string[] = [];
const sessions: AgentSession[] = [];
const managers: SessionManager[] = [];
const registries: ModelRegistry[] = [];
const stores: AuthStorage[] = [];

function deferWhileStreaming(session: AgentSession, record: () => void): void {
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
	try {
		record();
	} finally {
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => false });
	}
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) await session.dispose().catch(() => undefined);
	for (const registry of registries.splice(0)) await registry.dispose();
	for (const manager of managers.splice(0)) await manager.closeStrict().catch(() => undefined);
	for (const store of stores.splice(0)) store.close();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function fixture() {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-shared-deferred-exec-unknown-"));
	roots.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	managers.push(manager);
	const auth = await AuthStorage.create(path.join(root, "auth.db"));
	stores.push(auth);
	auth.setRuntimeApiKey("anthropic", "test-key");
	const registry = new ModelRegistry(auth);
	registries.push(registry);
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled model");
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings: Settings.isolated({ "compaction.enabled": false, "todo.reminders": false }),
		modelRegistry: registry,
		rootInteractiveSharedAppend: true,
		thinkingLevel: ThinkingLevel.Off,
	});
	sessions.push(session);
	// Never reach a provider: a prompt that is not refused fails with this sentinel.
	vi.spyOn(session.agent, "prompt").mockRejectedValue(new Error("model must not be called"));
	session.agent.emitExternalEvent({
		type: "message_end",
		message: { role: "user" as const, content: "root", timestamp: 1 },
	});
	await session.awaitSessionSettlement();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing transcript");
	return { session, manager, file };
}

describe("shared deferred execution with unknown outcome reconciling as committed", () => {
	it("closes the session when a deferred result with unknown outcome reconciles as committed", async () => {
		const f = await fixture();

		// Record a deferred bash execution message in the queue
		deferWhileStreaming(f.session, () => {
			f.session.recordBashResult("test command", { status: 0, stdout: "test output", stderr: "" });
		});
		expect(f.session.hasPendingBashMessages).toBe(true);

		// Mock the append to fail with unknown outcome
		const unknownError = new Error("write failed");
		const original = ManagedSessionDescendantStore.prototype.appendExpectedIdentitySync;
		let failed = false;
		vi.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			...args: Parameters<typeof original>
		) {
			const receipt = original.apply(this, args);
			if (failed) return receipt;
			failed = true;
			throw unknownError;
		});

		// Mock reconciliation to return "committed" - the result is already in the transcript
		const reconcileSpy = vi.spyOn(f.manager, "reconcileUnknownSharedAppends");
		reconcileSpy.mockResolvedValue({
			kind: "committed",
			ids: [],
		});

		// Attempt to prompt, which should trigger deferred flush and closure
		const promptPromise = f.session.prompt("after deferred bash");

		// The prompt should fail - the session will close due to the unknown outcome reconciling as committed
		const error = await promptPromise.catch((e: unknown) => e);

		// Either the session closes immediately (SharedSessionClosedError) or the prompt reports the deferred flush failure
		// The important part is that the session is now closed
		if (error instanceof Error && error.message.includes("deferred bash")) {
			// Failed persistence error was thrown first
			// Now verify that the session is closed for later operations
		} else if ((error as any)?.name === "SharedSessionClosedError") {
			// Session closure happened immediately - this is the ideal case
		} else {
			throw error;
		}

		// Verify reconciliation was attempted
		expect(reconcileSpy).toHaveBeenCalled();

		// Verify the session is now closed and later operations are refused
		await expect(f.session.prompt("after closure")).rejects.toMatchObject({
			name: "SharedSessionClosedError",
			code: "shared_session_closed",
		});
	});

	it("refuses later ingress after deferred result unknown outcome reconciles as committed", async () => {
		const f = await fixture();

		// Record a deferred bash execution message
		deferWhileStreaming(f.session, () => {
			f.session.recordBashResult("test command", { status: 0, stdout: "test output", stderr: "" });
		});

		// Mock the append to fail with unknown outcome
		const unknownError = new Error("write failed");
		const original = ManagedSessionDescendantStore.prototype.appendExpectedIdentitySync;
		let failed = false;
		vi.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedIdentitySync").mockImplementation(function (
			this: ManagedSessionDescendantStore,
			...args: Parameters<typeof original>
		) {
			const receipt = original.apply(this, args);
			if (failed) return receipt;
			failed = true;
			throw unknownError;
		});

		// Mock reconciliation to return "committed"
		vi.spyOn(f.manager, "reconcileUnknownSharedAppends").mockResolvedValue({
			kind: "committed",
			ids: [],
		});

		// Trigger the closure via deferred flush
		const promptPromise = f.session.prompt("first prompt").catch(() => undefined);
		await promptPromise;

		// Get the closure receipt from the manager
		const receipt = f.manager.getUnknownSharedPublication();
		expect(receipt).toBeDefined();

		// Verify subsequent operations are refused with the closure
		await expect(f.session.setServiceTier("priority")).rejects.toMatchObject({
			name: "SharedSessionClosedError",
			code: "shared_session_closed",
		});

		// Verify error message provides recovery guidance
		const error = await f.session.setServiceTier("priority").catch((e: unknown) => e);
		expect((error as Error).message).toContain(`gjc --resume ${f.session.sessionId}`);
	});
});
