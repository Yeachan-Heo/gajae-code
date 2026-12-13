import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@gajae-code/ai/providers/anthropic";
import { markThinkingPrefixInvalidated, transformMessages } from "@gajae-code/ai/providers/transform-messages";
import type { AssistantMessage, Message, Model, UserMessage } from "@gajae-code/ai/types";

const anthropic: Model<"anthropic-messages"> = {
	api: "anthropic-messages",
	provider: "anthropic",
	id: "claude-sonnet-4-6",
	name: "Claude Sonnet 4.6",
	baseUrl: "https://api.anthropic.com",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
};
const deepseek: Model<"anthropic-messages"> = { ...anthropic, provider: "deepseek", id: "deepseek-chat" };
const openai: Model<"openai-completions"> = {
	api: "openai-completions",
	provider: "openai",
	id: "gpt-test",
	name: "GPT test",
	baseUrl: "https://api.openai.com/v1",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
};

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantOf(model: Model<"anthropic-messages">, signature: string, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: `reasoning ${signature}`, thinkingSignature: signature },
			{ type: "text", text },
			{ type: "redactedThinking", data: `redacted-${signature}` },
		],
		api: "anthropic-messages",
		provider: model.provider,
		model: model.id,
		usage,
		stopReason: "stop",
		timestamp: 1,
	};
}

function history(kept: AssistantMessage, later: AssistantMessage): Message[] {
	const user = (content: string, timestamp: number): UserMessage => ({ role: "user", content, timestamp });
	return [user("summary", 1), kept, user("next", 2), later, user("last", 3)];
}

function wireSignatures(messages: ReturnType<typeof convertAnthropicMessages>): string[] {
	return messages.flatMap(message =>
		Array.isArray(message.content)
			? message.content.flatMap(block =>
					block.type === "thinking" ? [block.signature] : block.type === "redacted_thinking" ? [block.data] : [],
				)
			: [],
	);
}

describe("thinking bound to a replaced conversation prefix", () => {
	it("drops thinking and redacted thinking of marked turns and keeps every other block", () => {
		const kept = assistantOf(anthropic, "old", "kept answer");
		markThinkingPrefixInvalidated(kept);
		const wire = convertAnthropicMessages(
			history(kept, assistantOf(anthropic, "new", "later answer")),
			anthropic,
			false,
		);

		expect(wireSignatures(wire)).toEqual(["new", "redacted-new"]);
		expect(JSON.stringify(wire)).toContain("kept answer");
		expect(JSON.stringify(wire)).toContain("later answer");
	});

	it("sends an unmarked history exactly as before", () => {
		const wire = convertAnthropicMessages(
			history(assistantOf(anthropic, "old", "kept answer"), assistantOf(anthropic, "new", "later answer")),
			anthropic,
			false,
		);

		expect(wireSignatures(wire)).toEqual(["old", "redacted-old", "new", "redacted-new"]);
	});

	it("keeps replaying marked thinking to endpoints that never verify signatures", () => {
		const kept = assistantOf(deepseek, "old", "kept answer");
		const later = assistantOf(deepseek, "new", "later answer");
		const plain = convertAnthropicMessages(history(kept, later), deepseek, false);
		markThinkingPrefixInvalidated(kept);
		const marked = convertAnthropicMessages(history(kept, later), deepseek, false);

		expect(JSON.stringify(marked)).toBe(JSON.stringify(plain));
		expect(wireSignatures(marked)).toContain("old");
	});

	it("leaves cross-model reasoning of a marked turn as text", () => {
		const other = assistantOf({ ...anthropic, id: "claude-opus-4-6" }, "old", "kept answer");
		const plain = convertAnthropicMessages(
			history(other, assistantOf(anthropic, "new", "later answer")),
			anthropic,
			false,
		);
		markThinkingPrefixInvalidated(other);
		const marked = convertAnthropicMessages(
			history(other, assistantOf(anthropic, "new", "later answer")),
			anthropic,
			false,
		);

		expect(JSON.stringify(marked)).toBe(JSON.stringify(plain));
	});

	it("does not change what a request to another provider carries", () => {
		const kept = assistantOf(anthropic, "old", "kept answer");
		const later = assistantOf(anthropic, "new", "later answer");
		const plain = transformMessages(history(kept, later), openai);
		markThinkingPrefixInvalidated(kept);
		const marked = transformMessages(history(kept, later), openai, undefined, {
			dropPrefixInvalidatedThinking: true,
		});

		expect(JSON.stringify(marked)).toBe(JSON.stringify(plain));
	});
});
