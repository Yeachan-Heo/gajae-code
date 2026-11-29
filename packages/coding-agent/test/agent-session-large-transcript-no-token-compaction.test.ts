import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";

// omp parity: compaction is token-driven only (omp packages/agent/src/compaction/compaction.ts
// shouldCompact). A large transcript file under the token threshold must never compact.
describe("AgentSession large transcript without token pressure", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let sessionManager: SessionManager;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@gjc-large-transcript-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({ responses: Array.from({ length: 4 }, () => ({ content: ["ack"] })) });
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
			convertToLlm,
		});
		sessionManager = SessionManager.inMemory(tempDir.path());
		spyOn(sessionManager, "getTranscriptFileBytes").mockReturnValue(100 * 1024 * 1024);
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": true }),
			modelRegistry: new ModelRegistry(authStorage),
		});
	});

	afterEach(async () => {
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	it("runs consecutive prompts on a 100MiB transcript without any compaction", async () => {
		const starts: AgentSessionEvent[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") starts.push(event);
		});

		await session.prompt("first");
		await session.prompt("second");

		expect(starts).toEqual([]);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		const assistants = sessionManager
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "assistant");
		expect(assistants).toHaveLength(2);
	});
});
