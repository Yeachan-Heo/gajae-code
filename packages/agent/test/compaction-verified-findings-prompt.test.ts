import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Context, Model } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { generateSummary } from "../src/compaction/compaction";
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
	contextWindow: 200_000,
	maxTokens: 32_768,
};

afterEach(() => {
	vi.restoreAllMocks();
});

function spyCompleteSimple(): string[] {
	const captured: string[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, ctx) => {
		const messages = (ctx as Context).messages
			.map(message =>
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((block): block is { type: "text"; text: string } => block.type === "text")
							.map(block => block.text)
							.join(""),
			)
			.join("\n");
		captured.push(messages);
		return {
			role: "assistant",
			content: [{ type: "text", text: "summary text" }],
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
	});
	return captured;
}

const message: AgentMessage = { role: "user", content: "inspect src/app.ts:10-40", timestamp: 1 };

describe("compaction summary prompts record verified findings", () => {
	it("asks the first compaction summary to record Verified findings", async () => {
		const captured = spyCompleteSimple();

		await generateSummary([message], MODEL, 4096, "k");

		expect(captured).toHaveLength(1);
		const prompt = captured[0]!;
		expect(prompt).toContain("## Verified findings");
		expect(prompt).toContain("path:lines ->");
		expect(prompt).toContain("checked, no problem");
		expect(prompt).toContain("Record an entry only when its source evidence appears in this conversation");
		expect(prompt).toContain("Order entries least useful first and most useful or newest last");
		expect(prompt).toMatch(/unverified notes.*re-check.*checked, no problem/is);
		expect(prompt).not.toMatch(/Do NOT re-read lines listed under Verified findings/i);
	});

	it("asks the update summary to keep, merge, and prune Verified findings", async () => {
		const captured = spyCompleteSimple();

		await generateSummary([message], MODEL, 4096, "k", undefined, undefined, "## Goal\nInspect the app");

		expect(captured).toHaveLength(1);
		const prompt = captured[0]!;
		expect(prompt).toContain("## Verified findings");
		expect(prompt).toContain("path:lines ->");
		expect(prompt).toContain("checked, no problem");
		expect(prompt).toContain("MUST preserve all information from previous summary except Verified findings");
		expect(prompt).toContain("keep only entries that still matter for the remaining work");
		expect(prompt).toContain("merge entries about the same file or conclusion");
		expect(prompt).toContain(
			"drop entries that are superseded, whose lines were edited later in this conversation, or that belong to finished work",
		);
		expect(prompt).toContain("Order entries least useful first and most useful or newest last");
		expect(prompt).toContain("Record an entry only when its source evidence appears in this conversation");
		expect(prompt).not.toContain("MUST carry forward previous Verified findings");
		expect(prompt).toMatch(/unverified notes.*re-check.*checked, no problem/is);
		expect(prompt).not.toMatch(/Do NOT re-read lines listed under Verified findings/i);
	});

	it("states the computed summary and Verified findings token limits in both prompts", async () => {
		const captured = spyCompleteSimple();
		const reserves = [16_384, 32_768];

		for (const reserve of reserves) {
			await generateSummary([message], MODEL, reserve, "k");
			await generateSummary([message], MODEL, reserve, "k", undefined, undefined, "## Goal\nInspect the app");
		}

		expect(captured).toHaveLength(reserves.length * 2);
		reserves.forEach((reserve, index) => {
			const summaryBudget = Math.min(Math.floor(0.8 * reserve), MODEL.maxTokens);
			const findingsBudget = Math.floor(summaryBudget * 0.25);
			for (const prompt of captured.slice(index * 2, index * 2 + 2)) {
				expect(prompt).toContain(`The whole summary MUST stay within ${summaryBudget} tokens.`);
				expect(prompt).toContain(`The Verified findings section MUST stay within ${findingsBudget} tokens.`);
			}
		});
	});
});
