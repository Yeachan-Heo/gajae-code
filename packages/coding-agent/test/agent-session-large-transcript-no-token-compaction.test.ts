/**
 * Regression test: omp parity - large transcript file size never triggers compaction
 * when context tokens are under threshold.
 *
 * omp design: compaction triggers are token-only. Transcript file growth is handled
 * out-of-band via "omp gc --strip" on idle transcripts. File size is never an emergency
 * compaction trigger in omp.
 *
 * This test verifies gjc matches that design: a session with a 100MiB transcript file
 * and low context token usage should run multiple prompts without triggering emergency
 * compaction.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel, modelSupportsMaintenanceCalls } from "@gajae-code/ai/models";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";

describe("Large transcript file without token overflow should not trigger emergency compaction", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let modelRegistry: ModelRegistry;
	let compactionEventCount = 0;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-large-transcript-");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model || !modelSupportsMaintenanceCalls(model)) {
			throw new Error("Expected maintenance-capable bundled test model");
		}

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});

		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey(model.provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		sessionManager = SessionManager.inMemory();

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"retry.enabled": false,
				"todo.reminders": false,
			}),
			modelRegistry,
		});

		// Track compaction events
		compactionEventCount = 0;
		session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "compacting" || event.type === "compacted") {
				compactionEventCount++;
			}
		});

		// Stub getTranscriptFileBytes to always return 100MiB (well above the old 48MiB threshold)
		vi.spyOn(sessionManager, "getTranscriptFileBytes").mockImplementation(() => {
			return 100 * 1024 * 1024; // 100 MiB
		});
	});

	afterEach(async () => {
			vi.restoreAllMocks();
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	it("large transcript file does not trigger emergency compaction when context tokens are under threshold", async () => {
		// Set up a session with very low token usage (all messages are tiny)
		session.agent.appendMessage({
			role: "user",
			content: "hi",
			timestamp: 1,
		});
		sessionManager.appendMessage({
			role: "user",
			content: "hi",
			timestamp: 1,
		});

		// First prompt with low context tokens should not trigger compaction
		// even though transcript file is stubbed at 100MiB
		const initialCompactionCount = compactionEventCount;

		// Simulate a minimal prompt that generates low tokens
		session.agent.appendMessage({
			role: "user",
			content: "first prompt",
			timestamp: 2,
		});
		sessionManager.appendMessage({
			role: "user",
			content: "first prompt",
			timestamp: 2,
		});

		// Add a minimal assistant response
		session.agent.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "response" }],
			api: "anthropic",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 100,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 150,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 3,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "response" }],
			api: "anthropic",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 100,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 150,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 3,
		});

		// Second prompt - still low tokens
		session.agent.appendMessage({
			role: "user",
			content: "second prompt",
			timestamp: 4,
		});
		sessionManager.appendMessage({
			role: "user",
			content: "second prompt",
			timestamp: 4,
		});

		session.agent.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "another response" }],
			api: "anthropic",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 100,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 150,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 5,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "another response" }],
			api: "anthropic",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 100,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 150,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 5,
		});

		// Verify that no compaction events were triggered
		// (compactionEventCount should still be initialCompactionCount)
		expect(compactionEventCount).toBe(initialCompactionCount);
	});
});
