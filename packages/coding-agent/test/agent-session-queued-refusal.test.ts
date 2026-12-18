import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";

describe("AgentSession queued submission refusal outcomes", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@gjc-queued-refusal-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const mock = createMockModel({
			responses: Array.from({ length: 4 }, () => ({ content: ["ack"] })),
		});
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
	});

	afterEach(async () => {
		await session.dispose();
		modelRegistry.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	for (const deliverAs of ["steer", "followUp"] as const) {
		it(`keeps the busy refusal when a queued ${deliverAs} is confirmed withdrawn`, async () => {
			const controller = new AbortController();
			const pending = session.sendUserMessage("queued input", {
				deliverAs,
				preflightSignal: controller.signal,
				onPreflightAccepted: () => controller.abort(),
			});
			let error: unknown;
			try {
				await pending;
			} catch (caught) {
				error = caught;
			}
			expect(error).toMatchObject({
				code: "busy",
				message: "Prompt preflight was cancelled before execution.",
			});
			expect(session.queuedMessageCount).toBe(0);
		});

		it(`reports an uncertain outcome when a queued ${deliverAs} can no longer be withdrawn`, async () => {
			const controller = new AbortController();
			const pending = session.sendUserMessage("queued input", {
				deliverAs,
				preflightSignal: controller.signal,
				onPreflightAccepted: () => {
					// The entry left the queue before the refusal could cancel it: a
					// resend is no longer known to be safe.
					session.agent.clearAllQueues();
					controller.abort();
				},
			});
			let error: unknown;
			try {
				await pending;
			} catch (caught) {
				error = caught;
			}
			expect(error).toMatchObject({
				message:
					"The session changed after this message was queued. Check the conversation before sending it again.",
			});
			expect((error as { code?: unknown } | undefined)?.code).toBeUndefined();
		});
	}
});
