import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Model, ProviderDispatch, Usage } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import {
	invokeProviderDispatch,
	isLocalDispatchRefusalError,
	markLocalDispatchRefusal,
	markLocalDispatchRefusalError,
} from "@gajae-code/ai/utils/provider-dispatch";
import { generateBranchSummary } from "../src/compaction/branch-summarization";
import { generateHandoff, generateSummary } from "../src/compaction/compaction";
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

const dispatch: ProviderDispatch = {
	api: "mock",
	url: "mock://send",
	method: "POST",
	headers: new Headers(),
	body: "{}",
};

function usage(): Usage {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function localRefusalResponse(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: usage(),
		stopReason: "error",
		errorMessage: "Provider configuration changed.",
		errorKind: "local_dispatch_refusal",
		errorCode: "model_unavailable",
		timestamp: 1,
	};
}

function authenticatedLocalRefusalResponse(): AssistantMessage {
	const response = localRefusalResponse();
	const error = Object.assign(new Error("Provider configuration changed."), { code: "model_unavailable" });
	markLocalDispatchRefusalError(error);
	markLocalDispatchRefusal(response, error);
	return response;
}

const message: AgentMessage = { role: "user", content: "hello", timestamp: 1 };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("compaction provider dispatch forwarding", () => {
	it("forwards onProviderDispatch through generateSummary and preserves local refusal provenance", async () => {
		const hook = vi.fn(() => {});
		let seen: unknown;
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			seen = options?.onProviderDispatch;
			return authenticatedLocalRefusalResponse();
		});

		const error = await generateSummary([message], MODEL, 4096, "k", undefined, undefined, undefined, {
			onProviderDispatch: hook,
		}).catch(caught => caught);

		expect(seen).toBe(hook);
		expect(error).toMatchObject({
			name: "SummarizationProviderError",
			errorKind: "local_dispatch_refusal",
			errorCode: "model_unavailable",
		});
		expect(isLocalDispatchRefusalError(error)).toBe(true);
	});

	it("forwards onProviderDispatch through handoff and raises a marked terminal refusal", async () => {
		const hook = vi.fn((_dispatch: ProviderDispatch) => {});
		let seen: unknown;
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			seen = options?.onProviderDispatch;
			return authenticatedLocalRefusalResponse();
		});

		const error = await generateHandoff([message], MODEL, "k", { systemPrompt: [], onProviderDispatch: hook }).catch(
			caught => caught,
		);

		expect(seen).toBe(hook);
		expect(isLocalDispatchRefusalError(error)).toBe(true);
		expect(error).toMatchObject({ errorKind: "local_dispatch_refusal", errorCode: "model_unavailable" });
	});

	it("forwards onProviderDispatch through branch summary and throws instead of returning a soft error", async () => {
		const hook = vi.fn((_dispatch: ProviderDispatch) => {});
		let seen: unknown;
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			seen = options?.onProviderDispatch;
			return authenticatedLocalRefusalResponse();
		});

		const error = await generateBranchSummary(
			[{ type: "message", id: "m1", parentId: null, timestamp: "1", message }],
			{ model: MODEL, apiKey: "k", onProviderDispatch: hook } as never,
		).catch(caught => caught);

		expect(seen).toBe(hook);
		expect(isLocalDispatchRefusalError(error)).toBe(true);
		expect(error).toMatchObject({ errorKind: "local_dispatch_refusal", code: "model_unavailable" });
	});

	it("invokes a rejecting dispatch hook before completeSimple returns and preserves the refusal", async () => {
		const hook = vi.fn(async () => {
			throw Object.assign(new Error("Provider configuration changed."), { code: "model_unavailable" });
		});
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			await invokeProviderDispatch(options?.onProviderDispatch, dispatch);
			return authenticatedLocalRefusalResponse();
		});

		const error = await generateSummary([message], MODEL, 4096, "k", undefined, undefined, undefined, {
			onProviderDispatch: hook,
		}).catch(caught => caught);

		expect(hook).toHaveBeenCalledTimes(1);
		expect(isLocalDispatchRefusalError(error)).toBe(true);
	});

	it("treats an unauthenticated local_dispatch_refusal label as an ordinary provider error", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(localRefusalResponse());

		const error = await generateSummary([message], MODEL, 4096, "k").catch(caught => caught);
		expect(error).toMatchObject({ name: "SummarizationProviderError" });
		expect((error as { errorKind?: string }).errorKind).toBeUndefined();
		expect(isLocalDispatchRefusalError(error)).toBe(false);

		const branch = await generateBranchSummary(
			[{ type: "message", id: "m1", parentId: null, timestamp: "1", message }],
			{ model: MODEL, apiKey: "k" } as never,
		);
		expect(branch).toMatchObject({ error: "Provider configuration changed." });
	});
});
