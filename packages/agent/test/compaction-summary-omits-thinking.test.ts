/**
 * Compaction summarization must not send assistant thinking content to the
 * summarization request.
 *
 * The compaction serializer used to paste every assistant thinking block
 * verbatim as "[Assistant thinking]: ..." into the user message it asks the
 * model to summarize, and the resume preamble described the summary as another
 * model's thinking process. Sending a model's reasoning back as plain text is
 * the pattern Anthropic's reasoning_extraction classifier refuses with
 * "Refusal (reasoning_extraction)" right after a context-full compaction
 * (issue #8204). Opaque (redacted) thinking payloads must not leak either.
 *
 * Covers every caller of the shared serializer: the history summary, the
 * split-turn prefix summary, and the branch summary.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, Message, Model, Usage } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { generateBranchSummary } from "../src/compaction/branch-summarization";
import { compact, DEFAULT_COMPACTION_SETTINGS, generateSummary } from "../src/compaction/compaction";
import { renderCompactionSummaryContext } from "../src/compaction/messages";
import { createFileOps, serializeConversation } from "../src/compaction/utils";
import type { AgentMessage } from "../src/types";

const THINKING_SECRET = "THINKING-SENTINEL-8204";
const REDACTED_SECRET = "REDACTED-SENTINEL-8204";
const VISIBLE_TEXT = "Visible reply text";

const MODEL: Model = {
	id: "mock-model",
	name: "mock-model",
	api: "mock",
	provider: "mock",
	baseUrl: "mock://",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_768,
};

afterEach(() => {
	vi.restoreAllMocks();
});

function makeUsage(): Usage {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistantWithThinking(): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: THINKING_SECRET },
			{ type: "redactedThinking", data: REDACTED_SECRET },
			{ type: "text", text: VISIBLE_TEXT },
			{ type: "toolCall", id: "call_8204", name: "bash", arguments: { command: "echo 8204" } },
		],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: makeUsage(),
		stopReason: "stop",
		timestamp: 1,
	};
}

/** Spy on completeSimple, capturing the request Context (messages) it receives. */
function spyCompleteSimple(): Context[] {
	const captured: Context[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, ctx) => {
		captured.push(ctx as Context);
		return {
			role: "assistant",
			content: [{ type: "text", text: "summary text" }],
			api: "mock",
			provider: "mock",
			model: "mock-model",
			usage: makeUsage(),
			stopReason: "stop",
			timestamp: 1,
		};
	});
	return captured;
}

function promptText(ctx: Context): string {
	return ctx.messages
		.map(message => {
			const content = message.content;
			if (typeof content === "string") return content;
			return content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map(block => block.text)
				.join("");
		})
		.join("");
}

describe("serializeConversation omits thinking blocks (#8204)", () => {
	it("drops thinking and redacted thinking content but keeps text and tool calls", () => {
		const serialized = serializeConversation([
			{ role: "user", content: "hello", timestamp: 1 } satisfies Message,
			assistantWithThinking(),
		]);

		expect(serialized).toContain("[User]: hello");
		expect(serialized).toContain(`[Assistant]: ${VISIBLE_TEXT}`);
		expect(serialized).toContain('bash(command="echo 8204")');
		expect(serialized).not.toContain(THINKING_SECRET);
		expect(serialized).not.toContain(REDACTED_SECRET);
		expect(serialized).not.toContain("[Assistant thinking]");
	});
});

describe("summarization requests carry no thinking content (#8204)", () => {
	it("generateSummary omits thinking from the summarization prompt", async () => {
		const captured = spyCompleteSimple();

		await generateSummary([userMessage("hello"), assistantWithThinking()], MODEL, 4096, "k");

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]!);
		expect(prompt).toContain(VISIBLE_TEXT);
		expect(prompt).not.toContain(THINKING_SECRET);
		expect(prompt).not.toContain(REDACTED_SECRET);
	});

	it("split-turn compact() omits thinking from both history and turn-prefix prompts", async () => {
		const captured = spyCompleteSimple();

		await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [userMessage("earlier"), assistantWithThinking()],
				turnPrefixMessages: [userMessage("prefix work"), assistantWithThinking()],
				recentMessages: [userMessage("kept suffix")],
				isSplitTurn: true,
				tokensBefore: 12345,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens },
			},
			MODEL,
			"k",
		);

		expect(captured).toHaveLength(2);
		for (const ctx of captured) {
			const prompt = promptText(ctx!);
			expect(prompt).not.toContain(THINKING_SECRET);
			expect(prompt).not.toContain(REDACTED_SECRET);
		}
	});

	it("generateBranchSummary omits thinking from the summarization prompt", async () => {
		const captured = spyCompleteSimple();
		const timestamp = new Date().toISOString();

		await generateBranchSummary(
			[
				{ type: "message", id: "e1", parentId: null, timestamp, message: userMessage("first") },
				{ type: "message", id: "e2", parentId: "e1", timestamp, message: assistantWithThinking() },
			],
			{ model: MODEL, apiKey: "k", signal: new AbortController().signal },
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]!);
		expect(prompt).toContain(VISIBLE_TEXT);
		expect(prompt).not.toContain(THINKING_SECRET);
		expect(prompt).not.toContain(REDACTED_SECRET);
	});
});

describe("compaction resume preamble (#8204)", () => {
	it("does not describe the summary as another model's thinking process", () => {
		const rendered = renderCompactionSummaryContext("Resume here.");

		expect(rendered).toContain("Resume here.");
		expect(rendered).not.toMatch(/language model/i);
		expect(rendered).not.toMatch(/thinking process/i);
	});
});
