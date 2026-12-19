import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message } from "@gajae-code/ai";
import { isThinkingPrefixInvalidated, markThinkingPrefixInvalidated } from "@gajae-code/ai/core";
import { AppendOnlyContextManager, type BuildOptions } from "../src/append-only-context";
import type { AgentContext } from "../src/types";

const BUILD_OPTS: BuildOptions = { intentTracing: false };
const context: AgentContext = { systemPrompt: ["sys"], messages: [], tools: [] };

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: text, thinkingSignature: "sig" },
			{ type: "text", text },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });

function builtAssistants(mgr: AppendOnlyContextManager): AssistantMessage[] {
	return mgr.build(context, BUILD_OPTS).messages.filter((m): m is AssistantMessage => m.role === "assistant");
}

describe("AppendOnlyContextManager keeps the thinking mark on its message copies", () => {
	it("carries the mark when messages are appended incrementally", () => {
		const mgr = new AppendOnlyContextManager();
		const marked = assistant("kept");
		markThinkingPrefixInvalidated(marked);
		const plain = assistant("fresh");
		mgr.syncMessages([user("u1"), marked]);
		mgr.syncMessages([user("u1"), marked, user("u2"), plain]);

		const [first, second] = builtAssistants(mgr);
		expect(first).not.toBe(marked);
		expect(isThinkingPrefixInvalidated(first)).toBe(true);
		expect(isThinkingPrefixInvalidated(second)).toBe(false);
	});

	it("carries the mark when the log is rebased after a history rewrite", () => {
		const mgr = new AppendOnlyContextManager();
		mgr.syncMessages([user("u1"), assistant("old"), user("u2")]);
		const marked = assistant("kept");
		markThinkingPrefixInvalidated(marked);
		mgr.syncMessages([user("summary"), marked, user("u3")]);

		const [kept] = builtAssistants(mgr);
		expect(kept.content[1]).toEqual({ type: "text", text: "kept" });
		expect(isThinkingPrefixInvalidated(kept)).toBe(true);
	});
});
