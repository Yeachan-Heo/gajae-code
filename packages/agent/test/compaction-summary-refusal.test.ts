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
import { getBundledModel } from "@gajae-code/ai/models";
import {
	mintProviderSafetyStop,
	PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
	PROVIDER_SAFETY_STOP_ADAPTER_INVOCATION,
} from "../../ai/src/adapter-internals/provider-safety-stop";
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

function authenticateRefusal(response: AssistantMessage, keepErrorKind = true): AssistantMessage {
	mintProviderSafetyStop(
		response,
		"refusal",
		PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
		undefined,
		PROVIDER_SAFETY_STOP_ADAPTER_INVOCATION,
	);
	if (!keepErrorKind) delete response.errorKind;
	return response;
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
			authenticateRefusal(
				refusalResponse("Refusal (reasoning_extraction): This request was blocked.", "provider_safety_stop"),
			),
		);

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toContain("Summarization failed");
		expect(error.message).toContain("Refusal (reasoning_extraction)");
	});

	it("raises the typed refusal error for a stable refusal label with authenticated provenance", async () => {
		mockResponse(
			authenticateRefusal(refusalResponse("Refusal (reasoning_extraction): This request was blocked."), false),
		);

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toContain("Refusal (reasoning_extraction)");
	});

	it("keeps a provider error for unauthenticated refusal labels and error kinds", async () => {
		mockResponse(refusalResponse("Refusal (reasoning_extraction): This request was blocked."));
		const labelError = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));
		expect(labelError.name).toBe("SummarizationProviderError");

		mockResponse(refusalResponse(undefined, "provider_safety_stop"));
		const kindError = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));
		expect(kindError.name).toBe("SummarizationProviderError");
	});

	it("raises the typed refusal error for a safety-flagged response without details", async () => {
		mockResponse(authenticateRefusal(refusalResponse("Content flagged by safety filters"), false));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
	});

	it("raises the typed refusal error when the safety stop carries no message", async () => {
		mockResponse(authenticateRefusal(refusalResponse(undefined, "provider_safety_stop")));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toContain("Summarization failed");
	});

	it("keeps a provider error for ordinary provider failures", async () => {
		mockResponse(refusalResponse("Upstream provider error"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationProviderError");
		expect(error.message).toBe("Summarization failed: Upstream provider error");
	});

	it("keeps a provider error when the message only begins with a refusal label prefix", async () => {
		// Same incidental boundaries the session retry layer treats as ordinary
		// failures: a truncated transport error that starts with "Refusal (" is
		// not the stable refusal label.
		mockResponse(refusalResponse("Refusal (unterminated transient transport error"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationProviderError");
		expect(error.message).toBe("Summarization failed: Refusal (unterminated transient transport error");
	});

	it("raises the typed refusal error for the authenticated OpenAI adapter content-filter label", async () => {
		mockResponse(authenticateRefusal(refusalResponse("Provider finish_reason: content_filter"), false));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toContain("Provider finish_reason: content_filter");
	});

	it("keeps a provider error when the content-filter label has trailing characters", async () => {
		mockResponse(refusalResponse("Provider finish_reason: content_filterXYZ"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationProviderError");
		expect(error.message).toBe("Summarization failed: Provider finish_reason: content_filterXYZ");
	});

	it("keeps a provider error when the safety-flag label has trailing characters", async () => {
		mockResponse(refusalResponse("Content flagged by safety filtersXYZ"));

		const error = await caught(generateSummary([userMessage("hello")], MODEL, 4096, "k"));

		expect(error.name).toBe("SummarizationProviderError");
		expect(error.message).toBe("Summarization failed: Content flagged by safety filtersXYZ");
	});
});

describe("turn-prefix summarization classifies provider refusals (#8204)", () => {
	it("compact() surfaces the typed refusal for a refused turn-prefix call", async () => {
		mockResponse(
			authenticateRefusal(
				refusalResponse("Refusal (reasoning_extraction): This request was blocked.", "provider_safety_stop"),
			),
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

describe("generateSummary classifies completed Responses API refusals (#8204)", () => {
	it("raises the typed refusal error for a completed Responses refusal part", async () => {
		const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses"> | undefined;
		if (!model) throw new Error("Expected bundled OpenAI Responses model");
		const refusalText = "I cannot help with that.";
		const messageItem = {
			type: "message",
			id: "msg_refusal",
			role: "assistant",
			status: "completed",
			content: [{ type: "refusal", refusal: refusalText }],
		};
		const sse = `${[
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { ...messageItem, status: "in_progress", content: [] },
			},
			{
				type: "response.content_part.added",
				output_index: 0,
				item_id: "msg_refusal",
				content_index: 0,
				part: { type: "refusal", refusal: "" },
			},
			{
				type: "response.refusal.delta",
				output_index: 0,
				item_id: "msg_refusal",
				content_index: 0,
				delta: refusalText,
			},
			{ type: "response.output_item.done", output_index: 0, item: messageItem },
			{
				type: "response.completed",
				response: {
					id: "resp_refusal",
					status: "completed",
					output: [messageItem],
					usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
				},
			},
		]
			.map(event => `data: ${JSON.stringify(event)}`)
			.join("\n\n")}\n\n`;
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(sse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			})) as unknown as typeof fetch;
		try {
			const error = await caught(generateSummary([userMessage("hello")], model, 4096, "k"));

			expect(error.name).toBe("SummarizationRefusedError");
			expect(error.message).toContain(`Summarization failed: Refusal: ${refusalText}`);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});
});

describe("split-turn summaries settle before compact() surfaces a refusal (#8204)", () => {
	const REFUSAL = "Refusal (reasoning_extraction): This request was blocked.";

	function splitTurnPreparation() {
		return {
			firstKeptEntryId: "kept-1",
			messagesToSummarize: [userMessage("history work")],
			turnPrefixMessages: [userMessage("prefix work")],
			recentMessages: [userMessage("kept suffix")],
			isSplitTurn: true,
			tokensBefore: 12345,
			fileOps: createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
			tokenCorrection: { ratio: 1, keepRecentTokensCorrected: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens },
		};
	}

	function isTurnPrefixCall(context: unknown): boolean {
		return JSON.stringify(context).includes("This is the PREFIX of a turn");
	}

	/**
	 * The refused call answers at once; its sibling stays in flight until its
	 * request signal aborts and then settles one timer tick later, the way a
	 * provider stream winds down. `settle` lets the test release a sibling that
	 * was never aborted so nothing outlives the test.
	 */
	function mockRefusalWithPendingSibling(refuseTurnPrefix: boolean, siblingRejects: boolean) {
		const sibling = { settled: false, signalAborted: false, settle: () => {} };
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context, options) => {
			if (isTurnPrefixCall(context) === refuseTurnPrefix) {
				return authenticateRefusal(refusalResponse(REFUSAL, "provider_safety_stop")) as never;
			}
			const { promise, resolve, reject } = Promise.withResolvers<AssistantMessage>();
			sibling.settle = () => {
				sibling.settled = true;
				if (siblingRejects) {
					reject(new DOMException("The operation was aborted.", "AbortError"));
				} else {
					resolve({ ...refusalResponse(undefined), stopReason: "aborted" });
				}
			};
			options?.signal?.addEventListener(
				"abort",
				() => {
					sibling.signalAborted = true;
					setTimeout(() => sibling.settle(), 5);
				},
				{ once: true },
			);
			return (await promise) as never;
		});
		return sibling;
	}

	it("aborts and awaits the turn-prefix call before surfacing a history refusal", async () => {
		const sibling = mockRefusalWithPendingSibling(false, true);
		const caller = new AbortController();
		try {
			const error = await caught(compact(splitTurnPreparation(), MODEL, "k", undefined, caller.signal));

			// The refusal, not the sibling's abort, is the surfaced failure.
			expect(error.name).toBe("SummarizationRefusedError");
			expect(error.message).toContain("Summarization failed: Refusal (reasoning_extraction)");
			expect(sibling.signalAborted).toBe(true);
			expect(sibling.settled).toBe(true);
			expect(caller.signal.aborted).toBe(false);
		} finally {
			sibling.settle();
		}
	});

	it("aborts and awaits the history call before surfacing a turn-prefix refusal", async () => {
		const sibling = mockRefusalWithPendingSibling(true, false);
		const caller = new AbortController();
		try {
			const error = await caught(compact(splitTurnPreparation(), MODEL, "k", undefined, caller.signal));

			expect(error.name).toBe("SummarizationRefusedError");
			expect(error.message).toContain("Turn prefix summarization failed: Refusal (reasoning_extraction)");
			expect(sibling.signalAborted).toBe(true);
			expect(sibling.settled).toBe(true);
			expect(caller.signal.aborted).toBe(false);
		} finally {
			sibling.settle();
		}
	});

	it("still forwards the caller's abort to both concurrent summary calls", async () => {
		const seen: boolean[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			const { promise, resolve } = Promise.withResolvers<AssistantMessage>();
			options?.signal?.addEventListener(
				"abort",
				() => {
					seen.push(true);
					resolve({ ...refusalResponse(undefined), stopReason: "aborted" });
				},
				{ once: true },
			);
			return (await promise) as never;
		});
		const caller = new AbortController();

		const pending = compact(splitTurnPreparation(), MODEL, "k", undefined, caller.signal).catch(() => undefined);
		await Bun.sleep(5);
		caller.abort();
		await pending;

		expect(seen).toEqual([true, true]);
	});
});

describe("calls without a compaction candidate chain keep their error shapes (#8204)", () => {
	it("generateHandoff keeps a provider error on refusal", async () => {
		mockResponse(refusalResponse("Refusal (no details provided)", "provider_safety_stop"));

		const error = await caught(
			generateHandoff([userMessage("hello")], MODEL, "k", { systemPrompt: ["sys"], tools: [] }),
		);

		expect(error.name).toBe("SummarizationProviderError");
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
