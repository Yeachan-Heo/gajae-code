/**
 * What may still reach a summarization request after issue #8204 dropped
 * thinking content from the compaction serializer.
 *
 * 1. A provider-published OpenAI Responses reasoning summary (a thinking block
 *    explicitly marked `provenance: "summary" | "mixed"`) can be the only
 *    rationale an assistant turn has next to its tool call. Its `summaryText`
 *    is kept; raw (`rawText`), unmarked, and redacted reasoning are not, and
 *    neither is Anthropic thinking, which carries `provenance: "summary"` from
 *    `display: "summarized"` but is Claude's own reasoning: the text whose
 *    paste-back Anthropic refuses as "Refusal (reasoning_extraction)".
 * 2. A summary stored before the change can carry a thinking part the old
 *    serializer wrote as "[Assistant thinking]: ..." and the summarizer copied.
 *    Stored summaries are re-sent as the next compaction's previous summary and
 *    on every later turn, so the copied part leaves those outbound copies.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, Model, ThinkingContent, Usage } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { generateBranchSummary } from "../src/compaction/branch-summarization";
import { compact, DEFAULT_COMPACTION_SETTINGS, generateSummary, prepareCompaction } from "../src/compaction/compaction";
import type { SessionEntry } from "../src/compaction/entries";
import {
	convertToLlm,
	createCompactionSummaryMessage,
	renderBranchSummaryContext,
	renderCompactionSummaryContext,
} from "../src/compaction/messages";
import { serializeConversation, stripLegacyThinkingParts } from "../src/compaction/utils";
import type { AgentMessage } from "../src/types";

const SUMMARY_TEXT = "PROVIDER-SUMMARY-SENTINEL: chose the narrow fix to keep the public API";
const RAW_TEXT = "RAW-REASONING-SENTINEL";
const THINKING_FIELD = "THINKING-FIELD-SENTINEL";
const REDACTED_DATA = "REDACTED-SENTINEL";
const ANTHROPIC_SUMMARIZED = "ANTHROPIC-SUMMARIZED-SENTINEL";
const ANTHROPIC_RAW = "ANTHROPIC-RAW-SENTINEL";
const LEGACY_THINKING = "LEGACY-THINKING-SENTINEL";
const TOOL_CALL = 'bash(command="bun test")';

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

/** An assistant turn whose only rationale is `thinking`, next to one tool call and no text. */
function toolCallTurn(api: AssistantMessage["api"], thinking: ThinkingContent[]): AssistantMessage {
	return {
		role: "assistant",
		content: [
			...thinking,
			{ type: "redactedThinking", data: REDACTED_DATA },
			{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "bun test" } },
		],
		api,
		provider: "mock",
		model: "mock-model",
		usage: makeUsage(),
		stopReason: "toolUse",
		timestamp: 1,
	};
}

const summaryBlock: ThinkingContent = {
	type: "thinking",
	thinking: THINKING_FIELD,
	provenance: "summary",
	summaryText: SUMMARY_TEXT,
};

const mixedBlock: ThinkingContent = {
	type: "thinking",
	thinking: THINKING_FIELD,
	provenance: "mixed",
	summaryText: SUMMARY_TEXT,
	rawText: RAW_TEXT,
};

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 };
}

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

function expectNoReasoningBeyondSummary(text: string): void {
	expect(text).not.toContain(RAW_TEXT);
	expect(text).not.toContain(THINKING_FIELD);
	expect(text).not.toContain(REDACTED_DATA);
	expect(text).not.toContain("[Assistant thinking]");
}

describe("serializeConversation keeps only provider-published Responses summaries", () => {
	it.each([
		"openai-responses",
		"openai-codex-responses",
		"azure-openai-responses",
	])("keeps the summaryText of a %s summary block as the rationale of its tool call", api => {
		const serialized = serializeConversation([toolCallTurn(api, [summaryBlock])]);

		expect(serialized).toBe(`[Assistant reasoning summary]: ${SUMMARY_TEXT}\n\n[Assistant tool calls]: ${TOOL_CALL}`);
	});

	it("keeps only summaryText of a mixed block, never rawText or the thinking field", () => {
		const serialized = serializeConversation([toolCallTurn("openai-responses", [mixedBlock])]);

		expect(serialized).toContain(`[Assistant reasoning summary]: ${SUMMARY_TEXT}`);
		expect(serialized).toContain(TOOL_CALL);
		expectNoReasoningBeyondSummary(serialized);
	});

	it.each([
		{ label: "raw", block: { type: "thinking", thinking: RAW_TEXT, provenance: "raw", rawText: RAW_TEXT } },
		{ label: "unmarked", block: { type: "thinking", thinking: RAW_TEXT } },
		{
			label: "unmarked (unfinalized) block with summaryText",
			block: { type: "thinking", thinking: RAW_TEXT, summaryText: RAW_TEXT },
		},
		{
			label: "raw block with summaryText",
			block: { type: "thinking", thinking: RAW_TEXT, provenance: "raw", summaryText: RAW_TEXT, rawText: RAW_TEXT },
		},
		{ label: "summary without summaryText", block: { type: "thinking", thinking: RAW_TEXT, provenance: "summary" } },
		{ label: "blank summaryText", block: { ...summaryBlock, thinking: RAW_TEXT, summaryText: " \n" } },
	] satisfies { label: string; block: ThinkingContent }[])("drops a $label Responses block", ({ block }) => {
		const serialized = serializeConversation([toolCallTurn("openai-responses", [block])]);

		expect(serialized).toBe(`[Assistant tool calls]: ${TOOL_CALL}`);
	});

	it("drops Anthropic thinking, summarized display and raw alike", () => {
		const serialized = serializeConversation([
			toolCallTurn("anthropic-messages", [
				{
					type: "thinking",
					thinking: ANTHROPIC_SUMMARIZED,
					thinkingSignature: "sig",
					provenance: "summary",
					summaryText: ANTHROPIC_SUMMARIZED,
				},
				{ type: "thinking", thinking: ANTHROPIC_RAW, thinkingSignature: "sig" },
			]),
		]);

		expect(serialized).toBe(`[Assistant tool calls]: ${TOOL_CALL}`);
	});

	it("drops a summary-marked block from a non-Responses API", () => {
		const serialized = serializeConversation([toolCallTurn("openai-completions", [summaryBlock])]);

		expect(serialized).toBe(`[Assistant tool calls]: ${TOOL_CALL}`);
	});
});

describe("summarization requests carry the Responses summary and no other reasoning", () => {
	it("generateSummary keeps the summary-only rationale of a tool call", async () => {
		const captured = spyCompleteSimple();

		await generateSummary(
			[userMessage("run tests"), toolCallTurn("openai-responses", [mixedBlock])],
			MODEL,
			4096,
			"k",
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]!);
		expect(prompt).toContain(`[Assistant reasoning summary]: ${SUMMARY_TEXT}`);
		expect(prompt).toContain(TOOL_CALL);
		expectNoReasoningBeyondSummary(prompt);
	});

	it("generateBranchSummary keeps the summary-only rationale of a tool call", async () => {
		const captured = spyCompleteSimple();
		const timestamp = new Date().toISOString();

		await generateBranchSummary(
			[
				{ type: "message", id: "e1", parentId: null, timestamp, message: userMessage("run tests") },
				{
					type: "message",
					id: "e2",
					parentId: "e1",
					timestamp,
					message: toolCallTurn("openai-codex-responses", [summaryBlock]),
				},
			],
			{ model: MODEL, apiKey: "k", signal: new AbortController().signal },
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]!);
		expect(prompt).toContain(`[Assistant reasoning summary]: ${SUMMARY_TEXT}`);
		expectNoReasoningBeyondSummary(prompt);
	});

	it("generateSummary sends no Anthropic thinking, summarized display or raw", async () => {
		const captured = spyCompleteSimple();

		await generateSummary(
			[
				userMessage("run tests"),
				toolCallTurn("anthropic-messages", [
					{
						type: "thinking",
						thinking: ANTHROPIC_SUMMARIZED,
						provenance: "summary",
						summaryText: ANTHROPIC_SUMMARIZED,
					},
					{ type: "thinking", thinking: ANTHROPIC_RAW },
				]),
			],
			MODEL,
			4096,
			"k",
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]!);
		expect(prompt).toContain(TOOL_CALL);
		expect(prompt).not.toContain(ANTHROPIC_SUMMARIZED);
		expect(prompt).not.toContain(ANTHROPIC_RAW);
		expect(prompt).not.toContain("[Assistant reasoning summary]");
	});
});

/** A summary as the pre-#8204 summarizer could store it: one serialized thinking part copied in. */
const LEGACY_SUMMARY = [
	"## Goal",
	"Fix the flaky build.",
	"",
	"## Progress",
	"- [x] Reproduced the failure",
	"",
	`[Assistant thinking]: ${LEGACY_THINKING} the cache key is stale`,
	"so the second run reads old output",
	"",
	"[Assistant]: Clearing the cache and rerunning.",
	"",
	"## Next Steps",
	"1. Push the fix.",
].join("\n");

/** Lines of LEGACY_SUMMARY after the thinking label: the suffix no outbound path may carry. */
const LEGACY_SUFFIX_LINES = [
	"so the second run reads old output",
	"[Assistant]: Clearing the cache and rerunning.",
	"## Next Steps",
	"1. Push the fix.",
];

describe("stripLegacyThinkingParts", () => {
	it("drops the labelled line and everything after it, to the end of the summary", () => {
		expect(stripLegacyThinkingParts(LEGACY_SUMMARY)).toBe(
			["## Goal", "Fix the flaky build.", "", "## Progress", "- [x] Reproduced the failure", ""].join("\n"),
		);
	});

	it.each([
		{ label: "a template heading", boundary: "## Key Decisions" },
		{ label: "the split-turn separator", boundary: "---" },
		{ label: "a file-operation block", boundary: "<read-files>" },
		{ label: "a user part", boundary: "[User]: next request" },
		{ label: "a tool result part", boundary: "[Tool result]: ok" },
		{ label: "a tool call part", boundary: "[Assistant tool calls]: bash()" },
		{ label: "a blank line", boundary: "" },
		{ label: "a whitespace-only line", boundary: "  \t" },
		{ label: "a list item", boundary: "- [x] Fixed cache key in foo.ts" },
		{ label: "an asterisk list item", boundary: "* Fixed cache key" },
		{ label: "a numbered step", boundary: "1. Run tests" },
		{ label: "a parenthesis numbered step", boundary: "2) Run tests" },
		{ label: "an indented list item", boundary: "  - nested item" },
		{ label: "a plus list item", boundary: "+ added item" },
		{ label: "a heading that is not a template heading", boundary: "## Options I weighed" },
	])("does not end the removal at $label", ({ boundary }) => {
		const stored = `Before\n\n[Assistant thinking]: ${LEGACY_THINKING}\nmore\n${boundary}\nSUFFIX-AFTER-BOUNDARY`;

		expect(stripLegacyThinkingParts(stored)).toBe("Before\n");
	});

	it("removes the progress list written after the label, a deliberate cost for summaries from before #8204", () => {
		const tight = [
			"## Progress",
			`[Assistant thinking]: ${LEGACY_THINKING} check the cache key`,
			"- [x] Fixed cache key in foo.ts",
			"- [ ] Add test for bar",
			"",
			"## Next Steps",
			"1. Run tests",
		].join("\n");
		const spaced = tight.replace("key\n- [x]", "key\n\n- [x]");

		expect(stripLegacyThinkingParts(tight)).toBe("## Progress");
		expect(stripLegacyThinkingParts(spaced)).toBe("## Progress");
	});

	it("removes a numbered list, a prose paragraph and a template section after the label", () => {
		const numbered = `Kept\n[Assistant thinking]: ${LEGACY_THINKING}\n1. Run tests\n2. Push`;
		const prose = `Kept\n[Assistant thinking]: ${LEGACY_THINKING}\n\nThe fix is in utils.ts.\nIt was verified.`;
		const section = `Kept\n[Assistant thinking]: ${LEGACY_THINKING}\n## Critical Context\n- path: a.ts`;

		expect(stripLegacyThinkingParts(numbered)).toBe("Kept");
		expect(stripLegacyThinkingParts(prose)).toBe("Kept");
		expect(stripLegacyThinkingParts(section)).toBe("Kept");
	});

	it("removes a part with a blank line or a list inside, and every later part", () => {
		const withBlank = `[Assistant thinking]: ${LEGACY_THINKING} one\ntwo\n\nthree after a blank line`;
		const withList = `[Assistant thinking]: ${LEGACY_THINKING} one\n- thought as a list\ntail`;
		const consecutive = `Kept\n\n[Assistant thinking]: ${LEGACY_THINKING} one\n[Assistant thinking]: ${LEGACY_THINKING} two\ntail`;

		expect(stripLegacyThinkingParts(withBlank)).toBe("");
		expect(stripLegacyThinkingParts(withList)).toBe("");
		expect(stripLegacyThinkingParts(consecutive)).toBe("Kept\n");
	});

	it("leaves a summary without the label at the start of a line unchanged", () => {
		const stored = [
			"- Found it: utils.ts writes `[Assistant thinking]: ...` into the request.",
			"  [Assistant thinking]: indented, not a serialized part",
			"The serializer pastes thinking as [Assistant thinking] text.",
		].join("\n");

		expect(stripLegacyThinkingParts(stored)).toBe(stored);
	});

	it("ends at the end of the string it is given, so one summary never reaches another", () => {
		const first = `Goal one\n[Assistant thinking]: ${LEGACY_THINKING}\n- tail one`;
		const second = "Goal two\n- tail two";

		expect(stripLegacyThinkingParts(first)).toBe("Goal one");
		expect(stripLegacyThinkingParts(second)).toBe(second);
	});
});

describe("a stored pre-#8204 summary reaches no request with its thinking part", () => {
	function persistedSession(): SessionEntry[] {
		const timestamp = new Date().toISOString();
		const entries: SessionEntry[] = [];
		let id = 0;
		const push = (entry: Record<string, unknown>) => {
			const parentId = id === 0 ? null : `e${id - 1}`;
			entries.push({ id: `e${id}`, parentId, timestamp, ...entry } as SessionEntry);
			id++;
		};
		push({ type: "message", message: userMessage(`old turn ${"context ".repeat(50)}`) });
		push({ type: "compaction", summary: LEGACY_SUMMARY, firstKeptEntryId: "e0", tokensBefore: 50_000 });
		for (let i = 0; i < 6; i++) {
			push({ type: "message", message: userMessage(`turn ${i} ${"work ".repeat(400)}`) });
			push({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: `done ${i} ${"output ".repeat(400)}` }],
					api: "mock",
					provider: "mock",
					model: "mock-model",
					usage: makeUsage(),
					stopReason: "stop",
					timestamp: 1,
				},
			});
		}
		return entries;
	}

	it("the next compaction sends the reloaded summary without the thinking part", async () => {
		const preparation = prepareCompaction(persistedSession(), {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 1_000,
			remoteEnabled: false,
		});
		expect(preparation?.previousSummary).toBe(LEGACY_SUMMARY);
		const captured = spyCompleteSimple();

		const result = await compact(preparation!, MODEL, "k");

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]!);
		expect(prompt).toContain("<previous-summary>");
		expect(prompt).toContain("Fix the flaky build.");
		expect(prompt).toContain("- [x] Reproduced the failure");
		expect(prompt).not.toContain(LEGACY_THINKING);
		expect(prompt).not.toContain("so the second run reads old output");
		// The prompt's own template also has a "## Next Steps" heading; look at the previous-summary block only.
		const previousSummary = prompt.slice(
			prompt.indexOf("<previous-summary>"),
			prompt.indexOf("</previous-summary>"),
		);
		expect(previousSummary).toContain("Fix the flaky build.");
		for (const suffix of LEGACY_SUFFIX_LINES) expect(previousSummary).not.toContain(suffix);
		expect(prompt).not.toContain("[Assistant thinking]");
		expect(result.summary).toContain("summary text");
	});

	it("later turns render the stored summary without the thinking part", () => {
		const [message] = convertToLlm([
			createCompactionSummaryMessage(LEGACY_SUMMARY, 50_000, new Date().toISOString()),
		]);
		const content = message?.content;
		const text =
			typeof content === "string" ? content : (content ?? []).map(b => (b.type === "text" ? b.text : "")).join("");

		expect(text).toContain("Fix the flaky build.");
		expect(text).not.toContain(LEGACY_THINKING);
		for (const suffix of LEGACY_SUFFIX_LINES) expect(text).not.toContain(suffix);
		for (const rendered of [
			renderCompactionSummaryContext(LEGACY_SUMMARY),
			renderBranchSummaryContext(LEGACY_SUMMARY),
		]) {
			expect(rendered).toContain("Fix the flaky build.");
			expect(rendered).not.toContain(LEGACY_THINKING);
			for (const suffix of LEGACY_SUFFIX_LINES) expect(rendered).not.toContain(suffix);
		}
	});
});
