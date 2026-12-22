import { describe, expect, it } from "bun:test";
import {
	RETRIED_ATTEMPT_ERROR_CODE,
	SILENT_ABORT_MARKER,
	transformMessages,
} from "@gajae-code/ai/providers/transform-messages";
import type { AssistantMessage, Message, Model } from "@gajae-code/ai/types";

const model: Model<"openai-completions"> = {
	api: "openai-completions",
	provider: "opencodex",
	id: "opencode-go/deepseek-v4.1-flash-fast",
	name: "DeepSeek",
	baseUrl: "https://example.com/v1",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8192,
	contextWindow: 128000,
	reasoning: false,
};

function assistant(overrides: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
		...overrides,
	};
}

function history(rejected: AssistantMessage): Message[] {
	return [
		{ role: "user", content: "look up the value", timestamp: 1 },
		rejected,
		assistant({
			content: [{ type: "toolCall", id: "call_real", name: "probe", arguments: {} }],
			stopReason: "toolUse",
			timestamp: 3,
		}),
		{
			role: "toolResult",
			toolCallId: "call_real",
			toolName: "probe",
			content: [{ type: "text", text: "value" }],
			isError: false,
			timestamp: 4,
		},
		assistant({ content: [{ type: "text", text: "done" }], timestamp: 5 }),
		{ role: "user", content: "next", timestamp: 6 },
	];
}

describe("retried attempt replay", () => {
	it("drops a retried attempt without turn-aborted guidance", () => {
		const rejected = assistant({
			stopReason: "aborted",
			errorCode: RETRIED_ATTEMPT_ERROR_CODE,
			errorMessage: SILENT_ABORT_MARKER,
		});
		const replay = transformMessages(history(rejected), model);
		expect(replay.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant", "user"]);
		expect(replay).not.toContain(rejected);
	});

	it("still adds turn-aborted guidance after a real abort", () => {
		const replay = transformMessages(history(assistant({ stopReason: "aborted" })), model);
		expect(replay.some(message => message.role === "developer")).toBe(true);
	});
});
