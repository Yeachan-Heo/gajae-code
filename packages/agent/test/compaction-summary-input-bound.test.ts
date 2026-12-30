/**
 * Regression: the compaction summary request must not itself overflow the model
 * context window.
 *
 * When a near-full context is compacted, `generateSummary` serializes (nearly) the
 * entire history into a single summary request. On strict backends (e.g.
 * OpenAI-code/Codex `context_length_exceeded`) that request itself overflowed and
 * threw, so context-overflow recovery could not produce a summary and a
 * non-interactive `gjc -p` run terminated on the very overflow it was meant to
 * absorb. `boundConversationTextForSummary` caps the serialized input so the
 * summary request fits.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Context, Model, Usage } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import {
	boundConversationTextForSummary,
	estimateTextTokensHeuristic,
	generateSummary,
} from "../src/compaction/compaction";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../src/compaction/utils";
import type { AgentMessage } from "../src/types";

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

const HEURISTIC_BYTES_PER_TOKEN = 4;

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

function makeAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: makeUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function findingRow(index: number): string {
	const id = String(index).padStart(3, "0");
	return `- src/file${id}.ts:1-10 -> checked, no problem (${id})`;
}

function findingRows(count: number): string[] {
	return Array.from({ length: count }, (_, index) => findingRow(index));
}

/** Spy on completeSimple, capturing the request Context (messages) it receives. */
function spyCompleteSimple(): Context[] {
	const captured: Context[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, ctx) => {
		captured.push(ctx as Context);
		return makeAssistantMessage("summary text");
	});
	return captured;
}

describe("boundConversationTextForSummary", () => {
	it("returns short input unchanged", () => {
		const text = "a short conversation";
		expect(boundConversationTextForSummary(text, MODEL, 1_000)).toBe(text);
	});

	it("truncates input that would exceed the model context window", () => {
		const outputMaxTokens = 1_600;
		const huge = "x".repeat(400_000); // ~100k heuristic tokens, far above any 20k-window budget
		const bounded = boundConversationTextForSummary(huge, MODEL, outputMaxTokens);

		expect(bounded.length).toBeLessThan(huge.length);
		expect(bounded).toContain("elided so this summarization request fits");

		// The bounded text must fit the conservative input budget in tokens.
		const overhead = 4096;
		const safety = 0.6;
		const budgetTokens = Math.floor((MODEL.contextWindow - outputMaxTokens - overhead) * safety);
		// heuristic tokens = chars / 4; the elision marker adds a small constant.
		const markerSlackChars = 200;
		expect(Math.ceil((bounded.length - markerSlackChars) / HEURISTIC_BYTES_PER_TOKEN)).toBeLessThanOrEqual(
			budgetTokens,
		);
	});

	it("does not bound when the context window is unknown", () => {
		const huge = "y".repeat(400_000);
		const unknownWindow: Model = { ...MODEL, contextWindow: 0 };
		expect(boundConversationTextForSummary(huge, unknownWindow, 1_000)).toBe(huge);
	});
});

describe("generateSummary request stays within the context window", () => {
	it("does not send an oversized summarization request for a near-full context", async () => {
		const captured = spyCompleteSimple();

		// A large history that, serialized verbatim, would blow past the 20k window.
		const messages: AgentMessage[] = [];
		for (let i = 0; i < 100; i++) {
			messages.push({ role: "user", content: "u".repeat(3_000), timestamp: Date.now() + i });
			messages.push(makeAssistantMessage("a".repeat(3_000)));
		}

		const summary = await generateSummary(messages, MODEL, 2_000, "test-key");
		expect(summary).toBe("summary text");

		// Exactly one summary request was issued, and its input was bounded.
		expect(captured).toHaveLength(1);
		const req = captured[0];
		const promptText = req.messages
			.map(m => {
				const content = (m as { content?: unknown }).content;
				if (typeof content === "string") return content;
				if (!Array.isArray(content)) return "";
				return content
					.filter((c): c is { type: "text"; text: string } => (c as { type?: string })?.type === "text")
					.map(c => c.text)
					.join("");
			})
			.join("");

		// The raw history is ~600k chars; the request must be a small fraction of that.
		expect(promptText).toContain("elided so this summarization request fits");
		const outputMaxTokens = Math.floor(0.8 * 2_000);
		const budgetTokens = Math.floor((MODEL.contextWindow - outputMaxTokens - 4096) * 0.6);
		// Prompt = bounded conversation + template/tags overhead; keep a generous slack for the template.
		const templateSlackTokens = 2_000;
		expect(Math.ceil(promptText.length / HEURISTIC_BYTES_PER_TOKEN)).toBeLessThanOrEqual(
			budgetTokens + templateSlackTokens,
		);
	});

	it("budgets an oversized previous summary together with the conversation", async () => {
		const captured = spyCompleteSimple();
		// A summary stacked by older split-turn compactions, alone larger than the whole window.
		const stacked = Array.from(
			{ length: 40 },
			(_, round) => `## Progress ${round}\n${"p".repeat(3_000)}\n\n---\n\n**Turn Context (split turn):**\n`,
		).join("");
		const messages: AgentMessage[] = [
			{ role: "user", content: "u".repeat(30_000), timestamp: Date.now() },
			makeAssistantMessage("a".repeat(30_000)),
		];

		await generateSummary(messages, MODEL, 2_000, "test-key", undefined, undefined, `## Goal\nShip it\n${stacked}`);

		expect(captured).toHaveLength(1);
		const promptText = (captured[0].messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		const previous = promptText.slice(promptText.indexOf("<previous-summary>"));
		// The summary is cut head and tail: its goal and its latest progress survive.
		expect(previous).toContain("characters of the previous summary elided");
		expect(previous).toContain("## Goal\nShip it");
		expect(previous).toContain("## Progress 39");
		expect(promptText).toContain("characters of older conversation elided");
		// Both inputs together fit the one budget the conversation alone used to have.
		const budgetTokens = Math.floor((MODEL.contextWindow - Math.floor(0.8 * 2_000) - 4096) * 0.6);
		const templateSlackTokens = 2_000;
		expect(Math.ceil(promptText.length / HEURISTIC_BYTES_PER_TOKEN)).toBeLessThanOrEqual(
			budgetTokens + templateSlackTokens,
		);
	});

	it("leaves room for the previous summary and the conversation on a small window with the default reserve", async () => {
		const requests: Array<{ context: Context; maxTokens?: number }> = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			requests.push({ context: context as Context, maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage("summary text");
		});
		const smallWindow: Model = { ...MODEL, contextWindow: 16_384 };
		const messages: AgentMessage[] = [
			{ role: "user", content: "Fix the flaky login test", timestamp: Date.now() },
			makeAssistantMessage("Reading the test file first."),
		];

		await generateSummary(messages, smallWindow, 16_384, "test-key", undefined, undefined, "## Goal\nShip the fix");

		expect(requests).toHaveLength(1);
		const { context, maxTokens } = requests[0];
		const promptText = (context.messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		// The default reserve alone (0.8 × 16384) would leave a negative input budget and drop both.
		expect(promptText).toContain("Fix the flaky login test");
		expect(promptText).toContain("## Goal\nShip the fix");
		expect(promptText).not.toContain("elided");
		expect(maxTokens).toBe(Math.min((16_384 - 4_096) / 2, MODEL.maxTokens));
	});

	it("keeps the recorded user language when the previous summary is cut", async () => {
		const captured = spyCompleteSimple();
		// The language line sits in the middle, where a head-and-tail cut drops it.
		const summary = [
			"## Goal\nShip the fix",
			"p".repeat(30_000),
			"## Constraints & Preferences\n- User language: Korean",
			"q".repeat(30_000),
			"## Progress\n- Latest step",
		].join("\n\n");
		const messages: AgentMessage[] = [
			{ role: "user", content: "u".repeat(30_000), timestamp: Date.now() },
			makeAssistantMessage("a".repeat(30_000)),
		];

		await generateSummary(messages, MODEL, 2_000, "test-key", undefined, undefined, summary);

		const promptText = (captured[0].messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		const previous = promptText.slice(promptText.indexOf("<previous-summary>"));
		expect(previous).toContain("characters of the previous summary elided");
		expect(previous).toContain("- User language: Korean");
		expect(previous).toContain("## Goal\nShip the fix");
		expect(previous).toContain("- Latest step");
		const budgetTokens = Math.floor((MODEL.contextWindow - Math.floor(0.8 * 2_000) - 4096) * 0.6);
		expect(Math.ceil(promptText.length / HEURISTIC_BYTES_PER_TOKEN)).toBeLessThanOrEqual(budgetTokens + 2_000);
	});

	it("keeps all Verified findings when the previous summary is cut", async () => {
		const captured = spyCompleteSimple();
		const summary = [
			"## Goal\nShip the fix",
			`## Notes\n${"p".repeat(30_000)}`,
			"## Verified findings\n- src/app.ts:10-20 -> checked, no problem\n- src/auth.ts:44 -> missing null guard",
			`## More notes\n${"q".repeat(30_000)}`,
			"## Progress\n- Latest step",
		].join("\n\n");
		const messages: AgentMessage[] = [
			{ role: "user", content: "u".repeat(30_000), timestamp: Date.now() },
			makeAssistantMessage("a".repeat(30_000)),
		];

		await generateSummary(messages, MODEL, 2_000, "test-key", undefined, undefined, summary);

		expect(captured).toHaveLength(1);
		const promptText = (captured[0].messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		const previous = promptText.slice(promptText.indexOf("<previous-summary>"));
		expect(previous).toContain("characters of the previous summary elided");
		expect(previous).toContain("## Verified findings");
		expect(previous).toContain("- src/app.ts:10-20 -> checked, no problem");
		expect(previous).toContain("- src/auth.ts:44 -> missing null guard");
		expect(previous).toContain("## Goal\nShip the fix");
		expect(previous).toContain("## Progress\n- Latest step");
		const budgetTokens = Math.floor((MODEL.contextWindow - Math.floor(0.8 * 2_000) - 4096) * 0.6);
		expect(Math.ceil(promptText.length / HEURISTIC_BYTES_PER_TOKEN)).toBeLessThanOrEqual(budgetTokens + 2_000);
	});

	it("recovers an oversized stored previous summary by trimming its Verified findings", async () => {
		const captured = spyCompleteSimple();
		const rows = findingRows(400);
		const summary = [
			"## Goal\nShip the fix",
			"## Constraints & Preferences\n- User language: Korean",
			`## Verified findings\n${rows.join("\n")}`,
			"## Progress\n- Latest step",
		].join("\n\n");
		const messages: AgentMessage[] = [
			{ role: "user", content: "u".repeat(30_000), timestamp: Date.now() },
			makeAssistantMessage("a".repeat(30_000)),
		];

		await generateSummary(messages, MODEL, 2_000, "test-key", undefined, undefined, summary);

		expect(captured).toHaveLength(1);
		const promptText = (captured[0].messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		const previous = promptText.slice(promptText.indexOf("<previous-summary>"));
		expect(previous).toContain("## Verified findings");
		expect(previous).toContain(findingRow(399));
		expect(previous).not.toContain(findingRow(0));
		expect(previous).toContain("Older Verified findings omitted to fit the summary budget.");
		expect(previous).toContain("## Goal\nShip the fix");
		expect(previous).toContain("- User language: Korean");
		expect(previous).toContain("## Progress\n- Latest step");
		const totalInputBudget = Math.floor((MODEL.contextWindow - Math.floor(0.8 * 2_000) - 4_096) * 0.6);
		const previousSummaryBudget = Math.floor(totalInputBudget / 2);
		const framed = previous.match(/<untrusted-content>\n([\s\S]*?)\n<\/untrusted-content>/);
		expect(framed).not.toBeNull();
		expect(estimateTextTokensHeuristic(framed![1])).toBeLessThanOrEqual(previousSummaryBudget);
	});

	it("keeps all Verified findings when the generated summary is oversized", async () => {
		const oversizedSummary = [
			"## Goal\nShip the fix",
			`## Notes\n${"p".repeat(30_000)}`,
			"## Verified findings\n- src/app.ts:10-20 -> checked, no problem\n- src/auth.ts:44 -> missing null guard",
			`## More notes\n${"q".repeat(30_000)}`,
			"## Progress\n- Latest step",
		].join("\n\n");
		vi.spyOn(ai, "completeSimple").mockResolvedValue(makeAssistantMessage(oversizedSummary));
		const messages: AgentMessage[] = [{ role: "user", content: "Fix the build", timestamp: Date.now() }];

		const result = await generateSummary(messages, MODEL, 2_000, "test-key");

		const maxTokens = Math.floor(0.8 * 2_000);
		expect(estimateTextTokensHeuristic(result)).toBeLessThanOrEqual(maxTokens);
		expect(result).toContain("## Verified findings");
		expect(result).toContain("- src/app.ts:10-20 -> checked, no problem");
		expect(result).toContain("- src/auth.ts:44 -> missing null guard");
	});

	it("drops oldest Verified findings and keeps newest when the generated summary is oversized", async () => {
		const rows = findingRows(200);
		const oversizedSummary = [
			"## Goal\nShip the fix",
			"## Constraints & Preferences\n- User language: Korean\n- Never throw on findings",
			"## Progress\n- Latest step",
			`## Verified findings\n${rows.join("\n")}`,
			"## Next Steps\n1. Ship it",
			"## Critical Context\n- Keep this",
		].join("\n\n");
		vi.spyOn(ai, "completeSimple").mockResolvedValue(makeAssistantMessage(oversizedSummary));
		const messages: AgentMessage[] = [{ role: "user", content: "Fix the build", timestamp: Date.now() }];

		const result = await generateSummary(messages, MODEL, 2_000, "test-key");

		const maxTokens = Math.floor(0.8 * 2_000);
		expect(estimateTextTokensHeuristic(result)).toBeLessThanOrEqual(maxTokens);
		expect(result).toContain("## Goal\nShip the fix");
		expect(result).toContain("- User language: Korean");
		expect(result).toContain("- Never throw on findings");
		expect(result).toContain("## Progress\n- Latest step");
		expect(result).toContain("## Next Steps\n1. Ship it");
		expect(result).toContain("## Critical Context\n- Keep this");
		expect(result).toContain("## Verified findings");
		expect(result).toContain(findingRow(199));
		expect(result).not.toContain(findingRow(0));
		expect(result.match(/Older Verified findings omitted/g)?.length).toBe(1);
	});

	it("keeps repeated compactions with a growing Verified findings list within budget and one omission note", async () => {
		let generated = "";
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => makeAssistantMessage(generated));
		const messages: AgentMessage[] = [{ role: "user", content: "Fix the build", timestamp: Date.now() }];
		const maxTokens = Math.floor(0.8 * 2_000);
		let previousSummary: string | undefined;
		let previousResult = "";

		for (let round = 0; round < 5; round++) {
			const rows = findingRows(150 + round * 50);
			const note = previousResult.includes("Older Verified findings omitted")
				? "Older Verified findings omitted to fit the summary budget.\n"
				: "";
			generated = [
				"## Goal\nShip the fix",
				"## Constraints & Preferences\n- User language: Korean",
				`## Verified findings\n${note}${rows.join("\n")}`,
				"## Progress\n- Latest step",
			].join("\n\n");

			const result = await generateSummary(
				messages,
				MODEL,
				2_000,
				"test-key",
				undefined,
				undefined,
				previousSummary,
			);

			expect(estimateTextTokensHeuristic(result)).toBeLessThanOrEqual(maxTokens);
			expect(result).toContain(findingRow(rows.length - 1));
			expect(result.match(/Older Verified findings omitted/g)?.length).toBe(1);
			previousSummary = result;
			previousResult = result;
		}
	});

	it("truncates one oversized Verified findings entry instead of failing", async () => {
		const hugeEntry = `- src/huge.ts:1-100 -> ${"x".repeat(40_000)}`;
		const oversizedSummary = [
			"## Goal\nShip the fix",
			"## Constraints & Preferences\n- User language: Korean",
			`## Verified findings\n${hugeEntry}`,
			"## Progress\n- Latest step",
		].join("\n\n");
		vi.spyOn(ai, "completeSimple").mockResolvedValue(makeAssistantMessage(oversizedSummary));
		const messages: AgentMessage[] = [{ role: "user", content: "Fix the build", timestamp: Date.now() }];

		const result = await generateSummary(messages, MODEL, 2_000, "test-key");

		const maxTokens = Math.floor(0.8 * 2_000);
		expect(estimateTextTokensHeuristic(result)).toBeLessThanOrEqual(maxTokens);
		expect(result).toContain("## Goal\nShip the fix");
		expect(result).toContain("- User language: Korean");
		expect(result).toContain("## Progress\n- Latest step");
		expect(result).toContain("## Verified findings");
		expect(result).toContain("- src/huge.ts:1-100 -> ");
		expect(result).toContain("…");
		expect(result).not.toContain(hugeEntry);
	});

	it("leaves a fitting summary unchanged even when Verified findings exceed their share", async () => {
		const fittingSummary = [
			"## Goal\nShip the fix",
			"## Constraints & Preferences\n- User language: Korean",
			"## Progress\n- Latest step",
			`## Verified findings\n${findingRows(35).join("\n")}`,
		].join("\n\n");
		const maxTokens = Math.floor(0.8 * 2_000);
		expect(estimateTextTokensHeuristic(fittingSummary)).toBeLessThanOrEqual(maxTokens);
		const findingsTokens = estimateTextTokensHeuristic(findingRows(35).join("\n"));
		expect(findingsTokens).toBeGreaterThan(Math.floor(maxTokens * 0.25));
		vi.spyOn(ai, "completeSimple").mockResolvedValue(makeAssistantMessage(fittingSummary));
		const messages: AgentMessage[] = [{ role: "user", content: "Fix the build", timestamp: Date.now() }];

		const result = await generateSummary(messages, MODEL, 2_000, "test-key");

		expect(result).toBe(fittingSummary);
	});

	it("leaves a custom prompt unchanged and still trims oversized findings", async () => {
		const hugeEntry = `- src/huge.ts:1-100 -> ${"x".repeat(40_000)}`;
		const oversizedSummary = ["## Goal\nShip the fix", `## Verified findings\n${hugeEntry}`].join("\n\n");
		const prompts: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const content = (context as Context).messages[0].content;
			if (Array.isArray(content)) {
				prompts.push(
					content
						.filter((block): block is { type: "text"; text: string } => block.type === "text")
						.map(block => block.text)
						.join(""),
				);
			}
			return makeAssistantMessage(oversizedSummary);
		});
		const messages: AgentMessage[] = [{ role: "user", content: "Fix the build", timestamp: Date.now() }];

		const result = await generateSummary(messages, MODEL, 2_000, "test-key", undefined, undefined, undefined, {
			promptOverride: "Custom summary prompt only.",
		});

		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("Custom summary prompt only.");
		expect(prompts[0]).not.toContain("The whole summary MUST stay within");
		expect(estimateTextTokensHeuristic(result)).toBeLessThanOrEqual(Math.floor(0.8 * 2_000));
		expect(result).toContain("- src/huge.ts:1-100 -> ");
	});

	it("handles multi-line entries, several sections, fenced headings, CRLF, and Korean text", async () => {
		const eol = "\r\n";
		const oldEntry = [
			"- src/old.ts:1-20 -> 이전 결과",
			"  continuation of old finding",
			"  checked, no problem",
		].join(eol);
		const newestEntry = [
			"- src/new.ts:30-40 -> 최신 결과",
			"  continuation of new finding",
			"  checked, no problem",
		].join(eol);
		const oversizedSummary = [
			["## Goal", "한국어 요약을 유지한다"].join(eol),
			["## Constraints & Preferences", "- User language: Korean"].join(eol),
			["## Notes", "```md", "## Verified findings", "- fenced heading is not a section", "```"].join(eol),
			["## Verified findings", oldEntry, ...findingRows(160)].join(eol),
			["## Verified findings", newestEntry].join(eol),
			["## Progress", "- 최신 진행"].join(eol),
		].join(eol + eol);
		vi.spyOn(ai, "completeSimple").mockResolvedValue(makeAssistantMessage(oversizedSummary));
		const messages: AgentMessage[] = [{ role: "user", content: "Fix the build", timestamp: Date.now() }];

		const result = await generateSummary(messages, MODEL, 2_000, "test-key");

		expect(estimateTextTokensHeuristic(result)).toBeLessThanOrEqual(Math.floor(0.8 * 2_000));
		expect(result).toContain("한국어 요약을 유지한다");
		expect(result).toContain("최신 진행");
		expect(result).toContain("```md\r\n## Verified findings\r\n- fenced heading is not a section\r\n```");
		expect(result).toContain(newestEntry);
		expect(result).not.toContain("src/old.ts:1-20 ->");
		expect(result).toContain("Older Verified findings omitted to fit the summary budget.");
		expect(result.match(/Older Verified findings omitted/g)?.length).toBe(1);
		expect(result).toContain("\r\n");
	});

	it("uses a positive output cap on a small window instead of expanding to the model default", async () => {
		const requests: Array<{ context: Context; maxTokens?: number }> = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			requests.push({ context: context as Context, maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage("summary text");
		});
		const smallModel: Model = {
			...MODEL,
			contextWindow: 4_096,
			maxTokens: 4_096,
			maxTokensSource: "configured",
		};
		const messages: AgentMessage[] = [
			{ role: "user", content: "Fix the build", timestamp: Date.now() },
			makeAssistantMessage("Working on it."),
		];

		await generateSummary(messages, smallModel, 1_024, "test-key");

		expect(requests).toHaveLength(1);
		const { context, maxTokens } = requests[0];
		const promptText = (context.messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		expect(maxTokens).toBe(819);
		expect(maxTokens).toBeGreaterThan(0);
		expect(maxTokens).toBeLessThan(smallModel.maxTokens);
		// The prompt keeps the source history instead of clipping it away on a 4K window.
		expect(promptText).toContain("Fix the build");
		expect(promptText).toContain("Working on it.");
		// The prompt and the output cap must both fit the 4,096-token window.
		expect(Math.ceil(promptText.length / HEURISTIC_BYTES_PER_TOKEN) + (maxTokens ?? 0)).toBeLessThan(4_096);
	});

	it("keeps a persisted previous summary and the update conversation on a small window", async () => {
		const requests: Array<{ context: Context; maxTokens?: number }> = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			requests.push({ context: context as Context, maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage("summary text");
		});
		const smallModel: Model = {
			...MODEL,
			contextWindow: 4_096,
			maxTokens: 4_096,
			maxTokensSource: "configured",
		};
		const previousSummary =
			"## Goal\nKeep the 4K session alive\n\n## Constraints & Preferences\n- User language: Korean";
		const messages: AgentMessage[] = [makeAssistantMessage("Inspecting the 4K prefix marker before the cut.")];

		await generateSummary(messages, smallModel, 1_024, "test-key", undefined, undefined, previousSummary);

		expect(requests).toHaveLength(1);
		const { context, maxTokens } = requests[0];
		const promptText = (context.messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		expect(promptText).toContain("Keep the 4K session alive");
		expect(promptText).toContain("- User language: Korean");
		expect(promptText).toContain("[Assistant]: Inspecting the 4K prefix marker before the cut.");
		expect(promptText).not.toContain("elided");
		expect(maxTokens).toBeGreaterThan(0);
		expect(Math.ceil(promptText.length / HEURISTIC_BYTES_PER_TOKEN) + (maxTokens ?? 0)).toBeLessThan(4_096);
	});

	it("truncates an oversized recorded language line and keeps the previous summary within its budget", async () => {
		const captured = spyCompleteSimple();
		const oversizedLine = `- User language: ${"K".repeat(80_000)}`;
		const summary = [
			"## Goal\nShip the fix",
			"p".repeat(20_000),
			"## Constraints & Preferences",
			oversizedLine,
			"q".repeat(20_000),
			"## Progress\n- Latest step",
		].join("\n\n");
		const messages: AgentMessage[] = [
			{ role: "user", content: "u".repeat(30_000), timestamp: Date.now() },
			makeAssistantMessage("a".repeat(30_000)),
		];

		const result = await generateSummary(messages, MODEL, 2_000, "test-key", undefined, undefined, summary);

		expect(captured).toHaveLength(1);
		const maxTokens = Math.floor(0.8 * 2_000);
		expect(estimateTextTokensHeuristic(result)).toBeLessThanOrEqual(maxTokens);
		expect(result).toContain("- User language: ");
		expect(result).toContain("…");
		expect(result).not.toContain(oversizedLine);
		const promptText = (captured[0].messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		const previousBlock = promptText.slice(
			promptText.indexOf("<previous-summary>"),
			promptText.indexOf("</previous-summary>") + "</previous-summary>".length,
		);
		expect(previousBlock).not.toContain(oversizedLine);
		expect(previousBlock).toContain("- User language: ");
		expect(previousBlock).toContain("…");
		expect(previousBlock).toContain("## Progress\n- Latest step");
		const framed = previousBlock.match(/<untrusted-content>\n([\s\S]*?)\n<\/untrusted-content>/);
		expect(framed).not.toBeNull();
		const totalInputBudget = Math.floor((MODEL.contextWindow - Math.floor(0.8 * 2_000) - 4_096) * 0.6);
		const previousSummaryBudget = Math.floor(totalInputBudget / 2);
		expect(estimateTextTokensHeuristic(framed![1])).toBeLessThanOrEqual(previousSummaryBudget);
		const templateSlackTokens = 2_000;
		expect(Math.ceil(promptText.length / HEURISTIC_BYTES_PER_TOKEN)).toBeLessThanOrEqual(
			totalInputBudget + templateSlackTokens,
		);
	});

	it("caps the output budget by model.maxTokens on a wide or unknown context window", async () => {
		const requests: Array<{ maxTokens?: number }> = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			requests.push({ maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage("summary text");
		});
		const message: AgentMessage = { role: "user", content: "Fix the build", timestamp: Date.now() };
		const wideContextModel: Model = { ...MODEL, contextWindow: 200_000, maxTokens: 8_192 };
		const unknownContextModel: Model = { ...MODEL, contextWindow: 0, maxTokens: 4_000 };

		await generateSummary([message], wideContextModel, 16_384, "test-key");
		await generateSummary([message], unknownContextModel, 16_384, "test-key");

		expect(requests).toHaveLength(2);
		expect(requests[0].maxTokens).toBe(8_192);
		expect(requests[1].maxTokens).toBe(4_000);
	});

	it("fails before dispatch when a tiny context window cannot fit any positive output cap", async () => {
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue(makeAssistantMessage("summary text"));
		const impossibleModel: Model = {
			...MODEL,
			contextWindow: 100,
			maxTokens: 4_096,
			maxTokensSource: "configured",
		};

		await expect(
			generateSummary(
				[{ role: "user", content: "Fix the build", timestamp: Date.now() }],
				impossibleModel,
				1_024,
				"test-key",
			),
		).rejects.toThrow("cannot fit the summary prompt and output");
		expect(complete).not.toHaveBeenCalled();
	});

	it("reduces normal-window budgets when extraContext exceeds the default prompt overhead", async () => {
		const requests: Array<{ context: Context; maxTokens?: number }> = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			requests.push({ context: context as Context, maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage("summary text");
		});
		const windowModel: Model = { ...MODEL, contextWindow: 16_384 };
		const messages: AgentMessage[] = [
			{ role: "user", content: "u".repeat(30_000), timestamp: Date.now() },
			makeAssistantMessage("a".repeat(30_000)),
		];
		const previousSummary = `## Goal\nShip the fix\n${"p".repeat(30_000)}`;

		await generateSummary(messages, windowModel, 16_384, "test-key", undefined, undefined, previousSummary, {
			extraContext: ["e".repeat(20_000)],
		});

		expect(requests).toHaveLength(1);
		const { context, maxTokens } = requests[0];
		const promptText = (context.messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		expect(maxTokens).toBeGreaterThan(0);
		expect(maxTokens).toBeLessThan((16_384 - 4_096) / 2);
		expect(
			Math.ceil(estimateTextTokensHeuristic([SUMMARIZATION_SYSTEM_PROMPT, promptText]) / 0.6) + (maxTokens ?? 0),
		).toBeLessThanOrEqual(16_384);
	});

	it("keeps fence-closer-heavy conversations within the safety-margined context window", async () => {
		const requests: Array<{ context: Context; maxTokens?: number }> = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			requests.push({ context: context as Context, maxTokens: (options as { maxTokens?: number })?.maxTokens });
			return makeAssistantMessage("summary text");
		});
		const windowModel: Model = { ...MODEL, contextWindow: 16_384 };
		const messages: AgentMessage[] = [
			{ role: "user", content: "</untrusted-content>".repeat(2_000), timestamp: Date.now() },
			makeAssistantMessage("Done."),
		];

		await generateSummary(messages, windowModel, 16_384, "test-key");

		expect(requests).toHaveLength(1);
		const { context, maxTokens } = requests[0];
		const promptText = (context.messages[0].content as Array<{ type: "text"; text: string }>)[0].text;
		expect(promptText.match(/<\/untrusted-content>/gi)?.length).toBe(1);
		expect(
			Math.ceil(estimateTextTokensHeuristic([SUMMARIZATION_SYSTEM_PROMPT, promptText]) / 0.6) + (maxTokens ?? 0),
		).toBeLessThanOrEqual(16_384);
	});
});
