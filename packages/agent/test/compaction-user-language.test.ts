import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, Model } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { hookFetch } from "@gajae-code/utils";
import {
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTextTokensHeuristic,
	generateSummary,
	prepareCompaction,
	renderHandoffPrompt,
} from "../src/compaction/compaction";
import type { CompactionEntry, SessionEntry, SessionMessageEntry } from "../src/compaction/entries";
import { createFileOps, SUMMARIZATION_SYSTEM_PROMPT } from "../src/compaction/utils";
import type { AgentMessage } from "../src/types";

// A summary replaces the user's own messages with model-written English, so the
// language the user writes in has to be part of what every summary records.
// Without it the resumed agent has only English text in view and answers in English.

const MODEL: Model = {
	id: "mock-model",
	name: "mock-model",
	api: "mock",
	provider: "mock",
	baseUrl: "mock://",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 20_000,
	maxTokens: 4_096,
};

const KOREAN_REQUEST = "빌드가 왜 깨지는지 찾아서 고쳐줘";

afterEach(() => {
	vi.restoreAllMocks();
});

function makeAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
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

function spyCompleteSimple(reply = "summary text"): Context[] {
	const captured: Context[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, ctx) => {
		captured.push(ctx as Context);
		return makeAssistantMessage(reply);
	});
	return captured;
}

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 };
}

/** The format instructions that follow the serialized conversation. */
function instructions(prompt: string): string {
	const end = prompt.lastIndexOf("</conversation>");
	expect(end).toBeGreaterThanOrEqual(0);
	return prompt.slice(end);
}

describe("compaction summaries record the user's language", () => {
	it("asks for it in the first summary", async () => {
		const captured = spyCompleteSimple();
		await generateSummary([userMessage(KOREAN_REQUEST)], MODEL, 2_000, "test-key");

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain(`[User]: ${KOREAN_REQUEST}`);
		const format = instructions(prompt);
		expect(format).toContain("structured context checkpoint");
		expect(format).toContain("- User language: [Language of the user's own messages");
		// Injected reminders are serialized as `[User]:` too; they are not the user's language.
		expect(format).toContain("Ignore system reminders and other injected text.");
		expect(format).toContain("NEVER omit this line.");
	});

	it("keeps the recorded language when a previous summary is updated", async () => {
		const captured = spyCompleteSimple();
		const previousSummary = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		await generateSummary([userMessage("continue")], MODEL, 2_000, "test-key", undefined, undefined, previousSummary);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain("- User language: Korean");
		const format = instructions(prompt);
		expect(format).toContain("You MUST incorporate new messages");
		expect(format).toContain("- User language: [Preserve existing; if missing, name the language");
		expect(format).toContain(
			"Change it only when the user asks to be answered in another language, or, if they never asked for one, now writes in another language.",
		);
	});

	it.each(["textless", "whitespace-only"])("rejects a %s split-turn checkpoint update", async kind => {
		const response = makeAssistantMessage(" \n\t");
		if (kind === "textless") response.content = [];
		vi.spyOn(ai, "completeSimple").mockResolvedValue(response);
		await expect(
			compact(
				{
					firstKeptEntryId: "kept-1",
					messagesToSummarize: [],
					turnPrefixMessages: [makeAssistantMessage("Running tests.")],
					recentMessages: [],
					isSplitTurn: true,
					tokensBefore: 10,
					previousSummary: "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean",
					fileOps: createFileOps(),
					settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
					tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
				},
				MODEL,
				"test-key",
			),
		).rejects.toThrow("Summarization failed: empty summary update");
	});

	it("folds a split turn that follows a compaction into the previous summary", async () => {
		const folded =
			"## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean\n\n## Progress\n- Ran the tests";
		const captured = spyCompleteSimple(folded);
		const previousSummary = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				// The turn after the last compaction opens with an agent message and is split.
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 2_048, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);

		// One request: the prefix is merged into the previous summary by the update format, which
		// preserves the recorded language. The prefix has no user message to read one from.
		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain("[Assistant]: Running the test suite now.");
		expect(prompt).toContain("- User language: Korean");
		const format = instructions(prompt);
		expect(format).toContain("You MUST incorporate new messages");
		expect(format).toContain("- User language: [Preserve existing;");
		expect(result.summary).toBe(folded);
	});

	it("restores the recorded language when a nonempty split-turn update omits it", async () => {
		const omittedLanguage =
			"## Goal\nFix the build\n\n## Constraints & Preferences\n- Prefer minimal diffs\n\n## Progress\n- Ran the tests";
		spyCompleteSimple(omittedLanguage);
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary: "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean",
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 2_048, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);

		// The update omitted the only language record, so the prior one is restored under the same section.
		expect(result.summary).toBe(
			"## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean\n- Prefer minimal diffs\n\n## Progress\n- Ran the tests",
		);
	});

	it("appends the recorded language when a split-turn update has no constraints section", async () => {
		const omittedLanguage = "## Goal\nFix the build\n\n## Progress\n- Ran the tests";
		spyCompleteSimple(omittedLanguage);
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary: "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean",
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 2_048, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);

		expect(result.summary).toBe(
			"## Goal\nFix the build\n\n## Progress\n- Ran the tests\n\n## Constraints & Preferences\n- User language: Korean",
		);
	});

	it("keeps a newer language recorded by the split-turn update", async () => {
		const updated =
			"## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: English\n\n## Progress\n- Ran the tests";
		spyCompleteSimple(updated);
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [userMessage("Please answer in English from now on.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary: "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean",
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 2_048, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);

		expect(result.summary).toBe(updated);
		expect(result.summary).not.toContain("Korean");
	});

	it("caps a no-history split-turn update by the model output-token limit", async () => {
		const requests: Array<{ maxTokens?: number }> = [];
		const folded = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			requests.push({ maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage(folded);
		});
		const lowerOutputModel: Model = {
			...MODEL,
			id: "claude-3-5-sonnet-20241022",
			contextWindow: 200_000,
			maxTokens: 8_192,
		};

		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary: "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean",
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 16_384, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			lowerOutputModel,
			"test-key",
		);

		expect(result.summary).toBe(folded);
		expect(requests).toHaveLength(1);
		const maxTokens = requests[0].maxTokens;
		expect(maxTokens).toBeGreaterThan(0);
		expect(maxTokens).toBeLessThanOrEqual(lowerOutputModel.maxTokens);
		expect(maxTokens).toBeLessThan(Math.floor(0.8 * 16_384));
	});

	it("keeps the recorded user language through a split-turn update on a small window", async () => {
		const captured = spyCompleteSimple("## Goal\nFix the build\n- User language: Korean");
		// A stacked summary far over the update's share of a 16k window, with the language mid-way.
		const previousSummary = [
			"## Goal\nFix the build",
			"p".repeat(40_000),
			"## Constraints & Preferences\n- User language: Korean",
			"q".repeat(40_000),
		].join("\n\n");
		await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				// No user text in the prefix: the summary is the only record of the language.
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			{ ...MODEL, contextWindow: 16_384 },
			"test-key",
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain("characters of the previous summary elided");
		expect(prompt).toContain("- User language: Korean");
		expect(prompt).toContain("[Assistant]: Running the test suite now.");
	});

	it("keeps a legacy split-turn User Language section through clipping on an assistant-only update", async () => {
		const folded = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		const captured = spyCompleteSimple(folded);
		// Base-format split-turn summaries used a `## User Language` section instead of the bullet.
		// It sits in the middle of an oversized summary and the next prefix has no user-authored text.
		const previousSummary = [
			"## Goal\nFix the build",
			"p".repeat(40_000),
			"## Original Request\n\nFix the build\n\n## User Language\n\nKorean\n\n## Early Progress\n- Started",
			"q".repeat(40_000),
			"## Progress\n- Latest step",
		].join("\n\n");
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				// Assistant-only prefix: the previous summary is the only language record.
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			{ ...MODEL, contextWindow: 16_384 },
			"test-key",
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain("characters of the previous summary elided");
		expect(prompt).toContain("- User language: Korean");
		expect(prompt).not.toContain("## User Language");
		expect(prompt).toContain("[Assistant]: Running the test suite now.");
		expect(result.summary).toBe(folded);
	});

	it("ignores a later Not shown here placeholder when keeping an earlier language bullet", async () => {
		const folded = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		const captured = spyCompleteSimple(folded);
		// Base split-turn compaction stacked the prefix summary after the history summary. An
		// assistant-only prefix wrote `Not shown here`, which must not override the earlier bullet.
		const previousSummary = [
			"## Goal\nFix the build",
			"p".repeat(40_000),
			"## Constraints & Preferences\n- User language: Korean",
			"q".repeat(40_000),
			"---",
			"**Turn Context (split turn):**",
			"## Original Request\n\nFix the build",
			"## User Language\n\nNot shown here",
		].join("\n\n");
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				// Assistant-only prefix: the earlier bullet is the only genuine language record.
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			{ ...MODEL, contextWindow: 16_384 },
			"test-key",
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain("characters of the previous summary elided");
		expect(prompt).toContain("- User language: Korean");
		expect(prompt).not.toContain("- User language: Not shown here");
		expect(prompt).toContain("[Assistant]: Running the test suite now.");
		expect(result.summary).toBe(folded);
	});

	it("ignores a later fake language line in progress text when clipping", async () => {
		const folded = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		const captured = spyCompleteSimple(folded);
		// The real metadata is near the head; a later progress/source line must not be promoted when the
		// middle of the summary is elided by the bound.
		const previousSummary = [
			"## Goal\nFix the build",
			"## Constraints & Preferences\n- User language: Korean",
			"p".repeat(40_000),
			"## Progress\n- Tool output quoted below:\n- User language: English",
			"q".repeat(40_000),
			"## Progress\n- Latest step",
		].join("\n\n");
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			{ ...MODEL, contextWindow: 16_384 },
			"test-key",
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain("characters of the previous summary elided");
		expect(prompt).toContain("- User language: Korean");
		expect(prompt).not.toContain("User language: English");
		expect(result.summary).toBe(folded);
	});

	it("ignores quoted and code-fenced language lines when clipping", async () => {
		const folded = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		const captured = spyCompleteSimple(folded);
		const previousSummary = [
			"## Goal\nFix the build",
			"## Constraints & Preferences\n- User language: Korean",
			"p".repeat(40_000),
			"```text\n- User language: English\n```",
			"> - User language: Japanese",
			"q".repeat(40_000),
			"## Progress\n- Latest step",
		].join("\n\n");
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			{ ...MODEL, contextWindow: 16_384 },
			"test-key",
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain("characters of the previous summary elided");
		expect(prompt).toContain("- User language: Korean");
		expect(prompt).not.toContain("User language: English");
		expect(prompt).not.toContain("User language: Japanese");
		expect(result.summary).toBe(folded);
	});

	it("bounds an oversized remote summary for a no-history split-turn update", async () => {
		let requests = 0;
		let sentBody: Record<string, unknown> | undefined;
		const oversizedSummary = [
			"## Goal\nKeep the remote update usable",
			"## Constraints & Preferences\n- User language: Korean",
			"remote summary ".repeat(10_000),
			"## Progress\n- Latest step",
		].join("\n\n");
		using _hook = hookFetch(async (_input, init) => {
			requests += 1;
			sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return Response.json({ summary: oversizedSummary });
		});
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(makeAssistantMessage("local summary"));

		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary: "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean",
				fileOps: createFileOps(),
				settings: {
					...DEFAULT_COMPACTION_SETTINGS,
					reserveTokens: 2_048,
					remoteEnabled: true,
					remoteEndpoint: "https://compaction.example.test/summarize",
					remoteEndpointMaxTokens: true,
				},
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);

		expect(requests).toBe(1);
		const maxTokens = sentBody?.maxTokens;
		expect(typeof maxTokens).toBe("number");
		expect(estimateTextTokensHeuristic(result.summary)).toBeLessThanOrEqual(maxTokens as number);
		expect(result.summary).toContain("characters of the remote summary elided to fit within the model output budget");
		expect(result.summary).toContain("- User language: Korean");
		expect(result.summary).toContain("## Progress\n- Latest step");
		expect(complete).not.toHaveBeenCalled();
	});

	it("preserves the legacy remote request shape by default and still bounds the returned summary", async () => {
		let sentBody: Record<string, unknown> | undefined;
		const oversizedSummary = [
			"## Goal\nKeep the legacy endpoint working",
			"## Constraints & Preferences\n- User language: Korean",
			"remote summary ".repeat(10_000),
			"## Progress\n- Latest step",
		].join("\n\n");
		using _hook = hookFetch(async (_input, init) => {
			sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return Response.json({ summary: oversizedSummary });
		});

		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary: "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean",
				fileOps: createFileOps(),
				settings: {
					...DEFAULT_COMPACTION_SETTINGS,
					reserveTokens: 2_048,
					remoteEnabled: true,
					remoteEndpoint: "https://compaction.example.test/summarize",
				},
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);

		expect(sentBody).toBeDefined();
		expect(Object.keys(sentBody!).sort()).toEqual(["prompt", "systemPrompt"]);
		const maxTokens = Math.floor(0.8 * 2_048);
		expect(estimateTextTokensHeuristic(result.summary)).toBeLessThanOrEqual(maxTokens);
		expect(result.summary).toContain("- User language: Korean");
		expect(result.summary).toContain("characters of the remote summary elided to fit within the model output budget");
	});

	it("bounds a local update after restoring an oversized persisted language line", async () => {
		const captured: Context[] = [];
		const requests: Array<{ context: Context; maxTokens?: number }> = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			captured.push(context as Context);
			requests.push({ context: context as Context, maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage("## Goal\nFix the build");
		});
		const oversizedLine = `- User language: ${"K".repeat(80_000)}`;
		const previousSummary = [
			"## Goal\nFix the build",
			"## Constraints & Preferences",
			oversizedLine,
			"## Progress\n- Latest step",
		].join("\n\n");

		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 2_048, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);

		expect(captured).toHaveLength(1);
		expect(requests[0].maxTokens).toBeGreaterThan(0);
		expect(estimateTextTokensHeuristic(result.summary)).toBeLessThanOrEqual(requests[0].maxTokens as number);
		expect(result.summary).toContain("- User language: ");
		expect(result.summary).toContain("…");
		expect(result.summary).not.toContain(oversizedLine);
	});

	it("keeps one bounded summary when every turn after a compaction is split again", async () => {
		const timestamp = "2026-06-12T00:00:00.000Z";
		const messageEntry = (id: string, message: AgentMessage): SessionMessageEntry =>
			({ type: "message", id, parentId: null, timestamp, message }) as SessionMessageEntry;
		const settings = {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 40,
			reserveTokens: 2_048,
			remoteEnabled: false,
		};
		const entries: SessionEntry[] = [];
		const summaries: string[] = [];

		for (let round = 0; round < 4; round++) {
			// One user message, then a turn long enough that the cut lands inside it.
			entries.push(messageEntry(`u${round}`, userMessage(`${KOREAN_REQUEST} ${round}`)));
			for (let step = 0; step < 12; step++) {
				entries.push(
					messageEntry(
						`a${round}-${step}`,
						makeAssistantMessage(`round ${round} step ${step} alpha beta gamma delta`),
					),
				);
			}

			const preparation = prepareCompaction(entries, settings);
			expect(preparation?.isSplitTurn).toBe(true);
			// Nothing but the split turn follows the previous compaction.
			expect(preparation?.messagesToSummarize).toHaveLength(0);
			expect(preparation?.previousSummary).toBe(summaries.at(-1));

			const reply = `## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean\n\n## Progress\n- Round ${round}`;
			const captured = spyCompleteSimple(reply);
			const result = await compact(preparation!, MODEL, "test-key");
			vi.restoreAllMocks();

			expect(captured).toHaveLength(1);
			if (round === 0) {
				// The first long turn has no summary to merge into: its prefix summary stands alone.
				expect(result.summary).toBe(`No prior history.\n\n---\n\n**Turn Context (split turn):**\n\n${reply}`);
			} else {
				// The previous summary goes back through the model instead of being copied forward.
				const prompt = promptText(captured[0]);
				expect(prompt).toContain("<previous-summary>");
				expect(prompt).toContain(`- Round ${round - 1}`);
				expect(result.summary).toBe(reply);
			}
			summaries.push(result.summary);
			entries.push({
				type: "compaction",
				id: `c${round}`,
				parentId: null,
				timestamp,
				summary: result.summary,
				firstKeptEntryId: result.firstKeptEntryId,
				tokensBefore: result.tokensBefore,
			} as CompactionEntry);
		}

		// Four compactions of one growing turn leave a summary the size of the second one.
		expect(summaries).toHaveLength(4);
		expect(summaries[3].length).toBe(summaries[1].length);
	});

	it("asks for it in the turn-prefix summary, which can be the only summary of a long first turn", async () => {
		const captured = spyCompleteSimple("## Original Request\n\nFix the build\n\n## User Language\n\nKorean");
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				// One long turn: nothing precedes it, so the prefix summary is all that survives.
				messagesToSummarize: [],
				turnPrefixMessages: [userMessage(KOREAN_REQUEST)],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 2_048, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);

		expect(captured).toHaveLength(1);
		const prompt = promptText(captured[0]);
		expect(prompt).toContain(`[User]: ${KOREAN_REQUEST}`);
		const format = instructions(prompt);
		expect(format).toContain("This is the PREFIX of a turn");
		expect(format).toContain("## User Language");
		// A turn opened by the harness has no user-written message to read a language from.
		expect(format).toContain('If this prefix has no message written by the user, write "Not shown here".');
		expect(result.summary).toBe(
			"No prior history.\n\n---\n\n**Turn Context (split turn):**\n\n## Original Request\n\nFix the build\n\n## User Language\n\nKorean",
		);
	});

	it("asks for it in the handoff document", () => {
		const handoff = renderHandoffPrompt();
		expect(handoff).toContain("Use exactly this structure:");
		expect(handoff).toContain("- User language: [Language the user writes in, or asked to be answered in");
	});

	it("keeps the goal as the first paragraph, which is what the display summary shows", async () => {
		const summary = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		spyCompleteSimple(summary);
		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [userMessage(KOREAN_REQUEST)],
				turnPrefixMessages: [],
				recentMessages: [],
				isSplitTurn: false,
				tokensBefore: 10,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 2_048, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			MODEL,
			"test-key",
		);
		expect(result.summary).toBe(summary);
		expect(result.shortSummary).toBe("## Goal\nFix the build");

		// The language line sits below the goal in every format that has one.
		const captured = spyCompleteSimple();
		await generateSummary([userMessage(KOREAN_REQUEST)], MODEL, 2_000, "test-key");
		await generateSummary([userMessage("continue")], MODEL, 2_000, "test-key", undefined, undefined, summary);
		for (const format of [...captured.map(ctx => instructions(promptText(ctx))), renderHandoffPrompt()]) {
			const goalAt = format.indexOf("## Goal");
			expect(goalAt).toBeGreaterThanOrEqual(0);
			expect(format.indexOf("- User language:")).toBeGreaterThan(goalAt);
		}
	});

	it("bounds a no-history split-turn update within a normal window when focus instructions are large", async () => {
		const requests: Array<{ context: Context; maxTokens?: number }> = [];
		const folded = "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean";
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			requests.push({ context: context as Context, maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage(folded);
		});
		const previousSummary = [
			"## Goal\nFix the build",
			"p".repeat(30_000),
			"## Constraints & Preferences\n- User language: Korean",
			"q".repeat(30_000),
			"## Progress\n- Latest step",
		].join("\n\n");
		const largeFocus = `Focus on auth edge cases. ${"f".repeat(20_000)}`;

		const result = await compact(
			{
				firstKeptEntryId: "kept-1",
				messagesToSummarize: [],
				turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
				recentMessages: [],
				isSplitTurn: true,
				tokensBefore: 10,
				previousSummary,
				fileOps: createFileOps(),
				settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 16_384, remoteEnabled: false },
				tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
			},
			{ ...MODEL, contextWindow: 16_384 },
			"test-key",
			largeFocus,
		);

		expect(result.summary).toBe(folded);
		expect(requests).toHaveLength(1);
		const { context, maxTokens } = requests[0];
		const prompt = promptText(context);
		expect(maxTokens).toBeGreaterThan(0);
		expect(maxTokens).toBeLessThan((16_384 - 4_096) / 2);
		expect(prompt).toContain("- User language: Korean");
		expect(prompt).toContain("Running the test suite now.");
		expect(prompt).toContain("Focus on auth edge cases.");
		expect(
			Math.ceil(estimateTextTokensHeuristic([SUMMARIZATION_SYSTEM_PROMPT, prompt]) / 0.6) + (maxTokens ?? 0),
		).toBeLessThanOrEqual(16_384);
	});

	it("refuses a no-history split-turn update before dispatch when focus instructions or extra context cannot fit", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(makeAssistantMessage("summary text"));
		const preparation = {
			firstKeptEntryId: "kept-1",
			messagesToSummarize: [],
			turnPrefixMessages: [makeAssistantMessage("Running the test suite now.")],
			recentMessages: [],
			isSplitTurn: true,
			tokensBefore: 10,
			previousSummary: "## Goal\nFix the build\n\n## Constraints & Preferences\n- User language: Korean",
			fileOps: createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS, reserveTokens: 16_384, remoteEnabled: false },
			tokenCorrection: { ratio: 1, keepRecentTokensCorrected: 1 },
		};
		const windowModel: Model = { ...MODEL, contextWindow: 16_384 };

		await expect(compact(preparation, windowModel, "test-key", "f".repeat(42_000))).rejects.toThrow(
			"cannot fit the summary prompt and output",
		);
		await expect(
			compact(preparation, windowModel, "test-key", undefined, undefined, { extraContext: ["e".repeat(42_000)] }),
		).rejects.toThrow("cannot fit the summary prompt and output");
		expect(complete).not.toHaveBeenCalled();
	});
});
