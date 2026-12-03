/**
 * A provider refusal of the summarization call must be recognizable as a
 * deterministic outcome, not a generic failure.
 *
 * Anthropic answers a context-full compaction with stop_reason "refusal"
 * ("Refusal (reasoning_extraction): ..."), which the adapter stamps as a
 * provider safety stop. The refusal is deterministic for the submitted
 * history, so retrying the same model only re-bills the context; the typed
 * error lets the compaction fallback-model chain move to the next candidate
 * (issue #8204). Handoff and branch summary have no candidate chain and keep
 * their existing error shapes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Model, Usage } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { generateBranchSummary } from "../src/compaction/branch-summarization";
import { compact, DEFAULT_COMPACTION_SETTINGS, generateHandoff, generateSummary } from "../src/compaction/compaction";
import { createFileOps } from "../src/compaction/utils";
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

function refusalResponse(errorMessage: string | undefined, errorKind?: "provider_safety_stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: makeUsage(),
		stopReason: "error",
		...(errorMessage !== undefined ? { errorMessage } : {}),
		...(errorKind ? { errorKind } : {}),
		timestamp: 1,
	};
}

function mockResponse(response: AssistantMessage): void {
	vi.spyOn(ai, "completeSimple").mockImplementation(async () => response as never);
}

async function caught(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (error) {
		return error instanceof Error ? error : new Error(String(error));
	}
	throw new Error("Expected the promise to reject");
}

describe("generateSummary classifies provider refusals (#8204)", () => {
	it("raises the typed refusal error for an adapter-stamped provider safety stop", async () => {
		mockResponse(
			refusalResponse("Refusal (reasoning_extraction): This request was blocked.", "provider_safety_stop"),
		);

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toContain("Summarization failed");
		expect(error.message).toContain("Refusal (reasoning_extraction)");
	});

	it("raises the typed refusal error for the stable refusal label alone", async () => {
		mockResponse(refusalResponse("Refusal (reasoning_extraction): This request was blocked."));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toContain("Refusal (reasoning_extraction)");
	});

	it("raises the typed refusal error for a safety-flagged response without details", async () => {
		mockResponse(refusalResponse("Content flagged by safety filters"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
	});

	it("raises the typed refusal error when the safety stop carries no message", async () => {
		mockResponse(refusalResponse(undefined, "provider_safety_stop"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toContain("Summarization failed");
	});

	it("keeps a plain error for ordinary provider failures", async () => {
		mockResponse(refusalResponse("Upstream provider error"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("Error");
		expect(error.message).toBe("Summarization failed: Upstream provider error");
	});

	it("keeps a plain error when the message only begins with a refusal label prefix", async () => {
		// Same incidental boundaries the session retry layer treats as ordinary
		// failures: a truncated transport error that starts with "Refusal (" is
		// not the stable refusal label.
		mockResponse(refusalResponse("Refusal (unterminated transient transport error"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("Error");
		expect(error.message).toBe("Summarization failed: Refusal (unterminated transient transport error");
	});

	it("keeps a plain error when the safety-flag label has trailing characters", async () => {
		mockResponse(refusalResponse("Content flagged by safety filtersXYZ"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("Error");
		expect(error.message).toBe("Summarization failed: Content flagged by safety filtersXYZ");
	});
});

describe("turn-prefix summarization classifies provider refusals (#8204)", () => {
	it("compact() surfaces the typed refusal for a refused turn-prefix call", async () => {
		mockResponse(
			refusalResponse("Refusal (reasoning_extraction): This request was blocked.", "provider_safety_stop"),
		);

		const error = await caught(
			compact(
				{
					firstKeptEntryId: "kept-1",
					messagesToSummarize: [],
					turnPrefixMessages: [userMessage("prefix work")],
					recentMessages: [userMessage("kept suffix")],
					isSplitTurn: true,
					tokensBefore: 12345,
					fileOps: createFileOps(),
					settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
					tokenCorrection: { ratio: 1, keepRecentTokensCorrected: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens },
				},
				MODEL,
				"k",
			),
		);

		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toContain("Turn prefix summarization failed");
		expect(error.message).toContain("Refusal (reasoning_extraction)");
	});
});

describe("calls without a compaction candidate chain keep their error shapes (#8204)", () => {
	it("generateHandoff keeps a plain error on refusal", async () => {
		mockResponse(refusalResponse("Refusal (no details provided)", "provider_safety_stop"));

		const error = await caught(
			generateHandoff([userMessage("hello")], MODEL, "k", { systemPrompt: ["sys"], tools: [] }),
		);

		expect(error.name).toBe("Error");
		expect(error.message).toContain("Handoff generation failed");
	});

	it("generateBranchSummary returns the refusal as an error result", async () => {
		mockResponse(refusalResponse("Refusal (no details provided)", "provider_safety_stop"));

		const result = await generateBranchSummary(
			[
				{
					type: "message",
					id: "e1",
					parentId: null,
					timestamp: new Date().toISOString(),
					message: userMessage("first"),
				},
			],
			{ model: MODEL, apiKey: "k", signal: new AbortController().signal },
		);

		expect(result.error).toContain("Refusal");
		expect(result.summary).toBeUndefined();
	});
});
