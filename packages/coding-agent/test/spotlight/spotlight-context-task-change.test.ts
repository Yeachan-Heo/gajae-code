import { describe, expect, test } from "bun:test";
import type { AssistantMessage, UserMessage } from "@gajae-code/ai/core";
import { SessionManager } from "../../src/session/session-manager";
import { buildSpotlightCallContext } from "../../src/spotlight/context";

function assistantToolCallMessage(id: string, intent: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "bash", arguments: { command: "cat skill.log" }, intent }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		stopReason: "toolUse",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 2,
	} as AssistantMessage;
}

describe("Spotlight ranking context after a task change", () => {
	test("keeps the first request as task and exposes the most recent request", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: "Fix the login flow",
			timestamp: 1,
		} as UserMessage);
		manager.appendMessage(assistantToolCallMessage("call-old", "Inspect login logs"));
		manager.appendMessage({
			role: "user",
			content: "Now debug why the database migration fails",
			timestamp: 2,
		} as UserMessage);
		manager.appendMessage(assistantToolCallMessage("call-1", "Read migration logs"));

		const context = buildSpotlightCallContext({
			branch: manager.getBranch(),
			toolName: "bash",
			toolCallId: "call-1",
			params: { command: "cat skill.log" },
		});

		expect(context.task).toBe("Fix the login flow");
		expect((context as { recentTask?: string }).recentTask).toBe("Now debug why the database migration fails");
	});

	test("synthetic or system-generated user messages do not replace the real request", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "user",
			content: "Synthetic recovery prompt",
			synthetic: true,
			attribution: "agent",
			timestamp: 1,
		} as UserMessage);
		manager.appendMessage({
			role: "user",
			content: "Fix the login flow",
			timestamp: 2,
		} as UserMessage);
		manager.appendMessage(assistantToolCallMessage("call-1", "Inspect login logs"));
		manager.appendMessage({
			role: "user",
			content: "Auto-continue recovery nudge",
			synthetic: true,
			attribution: "agent",
			timestamp: 3,
		} as UserMessage);
		manager.appendMessage({
			role: "user",
			content: "Agent-attributed injected message",
			attribution: "agent",
			timestamp: 4,
		} as UserMessage);

		const context = buildSpotlightCallContext({
			branch: manager.getBranch(),
			toolName: "bash",
			toolCallId: "call-1",
			params: { command: "cat skill.log" },
		});

		expect(context.task).toBe("Fix the login flow");
		expect((context as { recentTask?: string }).recentTask).toBe("Fix the login flow");
	});
});
