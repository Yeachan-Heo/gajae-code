import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel, type MockResponse } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { waitForCondition } from "../../utils/test/helpers/wait-for";

describe("AgentSession queued submission refusal outcomes", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;

	function createSessionWithResponses(responses: MockResponse[]): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");

		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: mock.stream,
		});

		return new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@gjc-queued-refusal-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage);
		session = createSessionWithResponses(Array.from({ length: 4 }, () => ({ content: ["ack"] })));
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
				code: "delivery_uncertain",
				message:
					"The session changed after this message was queued. Check the conversation before sending it again.",
			});
		});
	}

	for (const streamingBehavior of ["steer", "followUp"] as const) {
		it(`keeps the busy refusal when a queued custom ${streamingBehavior} message is confirmed withdrawn`, async () => {
			const streamingSession = createSessionWithResponses([{ content: ["ack"], delayMs: 10_000 }]);
			const run = streamingSession.prompt("long turn");
			try {
				await waitForCondition(() => streamingSession.isStreaming, 2_000, { intervalMs: 10 });
				const controller = new AbortController();
				const pending = streamingSession.promptCustomMessage(
					{ customType: "skill-prompt", content: "expanded skill", display: true, attribution: "user" },
					{
						streamingBehavior,
						preflightSignal: controller.signal,
						onPreflightAccepted: () => controller.abort(),
					},
				);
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
				expect(streamingSession.queuedMessageCount).toBe(0);
			} finally {
				await streamingSession.abort();
				await run.catch(() => {});
				await streamingSession.dispose();
			}
		});

		it(`reports an uncertain outcome when a queued custom ${streamingBehavior} message can no longer be withdrawn`, async () => {
			const streamingSession = createSessionWithResponses([{ content: ["ack"], delayMs: 10_000 }]);
			const run = streamingSession.prompt("long turn");
			try {
				await waitForCondition(() => streamingSession.isStreaming, 2_000, { intervalMs: 10 });
				const controller = new AbortController();
				const pending = streamingSession.promptCustomMessage(
					{ customType: "skill-prompt", content: "expanded skill", display: true, attribution: "user" },
					{
						streamingBehavior,
						preflightSignal: controller.signal,
						onPreflightAccepted: () => {
							streamingSession.agent.clearAllQueues();
							controller.abort();
						},
					},
				);
				let error: unknown;
				try {
					await pending;
				} catch (caught) {
					error = caught;
				}
				expect(error).toMatchObject({
					code: "delivery_uncertain",
					message:
						"The session changed after this message was queued. Check the conversation before sending it again.",
				});
			} finally {
				await streamingSession.abort();
				await run.catch(() => {});
				await streamingSession.dispose();
			}
		});
	}
});
