import { afterEach, describe, expect, test } from "bun:test";
import { Agent, ThinkingLevel } from "@gajae-code/agent-core";
import type { Model } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";

const modelA = { provider: "test", id: "model-a", api: "openai-responses", name: "model-a" } as Model;
const modelB = { provider: "test", id: "model-b", api: "openai-responses", name: "model-b" } as Model;

let session: AgentSession | undefined;

afterEach(async () => {
	await session?.dispose().catch(() => {});
	session = undefined;
});

function createSession(options: { streamFn: () => AssistantMessageEventStream }) {
	const agent = new Agent({
		initialState: { model: modelA, systemPrompt: [], tools: [], messages: [] },
		streamFn: options.streamFn,
	});
	const created = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: {
			getAvailable: () => [modelA, modelB],
			getApiKey: async () => "key",
			withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
		} as never,
	});
	session = created;
	return created;
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

describe("issue 7341 model pick admission after abort", () => {
	test("default model pick mid-turn then Esc abort applies without admission reentrancy", async () => {
		let calls = 0;
		const created = createSession({
			streamFn: () => {
				calls++;
				const stream = new AssistantMessageEventStream();
				if (calls === 1) return stream;
				queueMicrotask(() => {
					stream.push({
						type: "done",
						reason: "stop",
						message: {
							role: "assistant",
							content: [{ type: "text", text: "done" }],
							api: "openai-responses",
							provider: "test",
							model: "model-a",
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							stopReason: "stop",
							timestamp: Date.now(),
						},
					});
				});
				return stream;
			},
		});
		const listenerErrors: unknown[] = [];
		created.subscribe(event => {
			if (event.type !== "thinking_level_changed") return;
			void created
				.sendUserMessage("listener follow up", { deliverAs: "followUp" })
				.catch(error => listenerErrors.push(error));
		});

		const promptPromise = created.prompt("hello").catch(() => {});
		await waitFor(() => created.isStreaming, "streaming");
		const selection = created.setModel(modelB, "default", {
			cause: "user-selection",
			thinkingLevel: ThinkingLevel.Low,
		});
		await created.abort({ cause: "user_interrupt", timeoutMs: 5000 });
		await Promise.allSettled([promptPromise, selection]);

		expect(created.model?.id).toBe(modelB.id);
		expect(listenerErrors).toEqual([]);
	});
});
