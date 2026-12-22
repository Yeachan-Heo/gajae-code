import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	clampThinkingLevelForModel,
	Effort,
	enrichModelThinking,
	getSupportedEfforts,
	modelSupportsPersistentReasoning,
} from "@gajae-code/ai/model-thinking";
import { getBundledModel } from "@gajae-code/ai/models";
import { type RequestBody, transformRequestBody } from "@gajae-code/ai/providers/openai-codex/request-transformer";
import { buildParams, streamOpenAIResponses } from "@gajae-code/ai/providers/openai-responses";
import type { Context, Model } from "@gajae-code/ai/types";
import {
	FirstEventTimeoutError,
	getOpenAIStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
	PERSISTENT_REASONING_STREAM_IDLE_TIMEOUT_MS,
} from "../src/utils/idle-iterator";
import { createCodexModel } from "./helpers";

const PERSISTENT_REASONING = {
	experimental: { persistent: { deadline: "24h" as const } },
};

async function waitForTimerRegistration(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

describe("persistent reasoning request shaping", () => {
	it("omits effort and adds the hosted clock tool for codex requests", async () => {
		const body: RequestBody = {
			model: "gpt-6.3-astra",
			input: [],
			tools: [{ type: "function", name: "existing_tool", description: "", parameters: {} }],
		};

		const transformed = await transformRequestBody(body, createCodexModel(body.model), {
			reasoningEffort: "persistent",
			reasoningSummary: "auto",
		});

		expect(transformed.reasoning).toEqual({
			...PERSISTENT_REASONING,
			summary: "auto",
		});
		expect(transformed.reasoning?.effort).toBeUndefined();
		expect(transformed.tools).toEqual([
			{ type: "function", name: "existing_tool", description: "", parameters: {} },
			{ type: "clock" },
		]);
	});

	it("adds the hosted clock tool even when a persistent codex request has no user tools", async () => {
		const body: RequestBody = { model: "gpt-6.3-astra", input: [] };

		const transformed = await transformRequestBody(body, createCodexModel(body.model), {
			reasoningEffort: "persistent",
			reasoningSummary: null,
		});

		expect(transformed.reasoning).toEqual(PERSISTENT_REASONING);
		expect(transformed.tools).toEqual([{ type: "clock" }]);
	});

	it("leaves ordinary codex reasoning requests untouched", async () => {
		const body: RequestBody = {
			model: "gpt-6.3-astra",
			input: [],
			tools: [{ type: "function", name: "existing_tool", description: "", parameters: {} }],
		};

		const transformed = await transformRequestBody(body, createCodexModel(body.model), {
			reasoningEffort: "high",
			reasoningSummary: "auto",
		});

		expect(transformed.reasoning).toEqual({ effort: "high", summary: "auto" });
		expect(transformed.tools).toEqual([{ type: "function", name: "existing_tool", description: "", parameters: {} }]);
	});

	it("rejects persistent reasoning on codex models that do not support it", async () => {
		await expect(
			transformRequestBody({ model: "gpt-5.1-codex", input: [] }, createCodexModel("gpt-5.1-codex"), {
				reasoningEffort: "persistent",
			}),
		).rejects.toThrow(/Thinking effort persistent is not supported/);
	});

	it("rejects persistent reasoning when custom metadata advertises it on an unsupported model", async () => {
		const astra = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.3-astra");
		const custom = { ...astra, id: "gpt-6.2-astra", name: "gpt-6.2-astra" };
		await expect(
			transformRequestBody({ model: "gpt-6.2-astra", input: [] }, custom, { reasoningEffort: "persistent" }),
		).rejects.toThrow(/Persistent reasoning is not supported/);

		const unsupportedOpenAI = getBundledModel<"openai-responses">("openai", "gpt-6.2-astra");
		const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
		expect(() => buildParams(unsupportedOpenAI, context, { reasoning: "persistent" }, undefined, "short")).toThrow(
			/Persistent reasoning is not supported/,
		);
	});

	it("omits effort and adds the hosted clock tool for OpenAI Responses requests", () => {
		const model = getBundledModel<"openai-responses">("openai", "gpt-6.3-astra");
		const context: Context = {
			messages: [{ role: "user", content: "hello", timestamp: 0 }],
		};

		const { params } = buildParams(
			model,
			context,
			{ reasoning: "persistent", reasoningSummary: "auto" },
			undefined,
			"short",
		);

		expect(params.reasoning).toEqual({
			...PERSISTENT_REASONING,
			summary: "auto",
		});
		expect((params.reasoning as { effort?: unknown }).effort).toBeUndefined();
		expect(params.tools as unknown).toEqual([{ type: "clock" }]);
	});

	it("rejects persistent reasoning through the exported stream path for a reasoning-less model", async () => {
		const model = {
			...getBundledModel<"openai-responses">("openai", "gpt-6.3-astra"),
			reasoning: false,
		};
		const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
		const fetchMock = vi.fn(async () => new Response("unexpected", { status: 500 }));

		const stream = streamOpenAIResponses(model, context, {
			apiKey: "test-key",
			reasoning: "persistent",
			fetch: fetchMock,
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Persistent reasoning is not supported");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("leaves ordinary OpenAI Responses reasoning requests untouched", () => {
		const model = getBundledModel<"openai-responses">("openai", "gpt-6.3-astra");
		const context: Context = {
			messages: [{ role: "user", content: "hello", timestamp: 0 }],
		};

		const { params } = buildParams(
			model,
			context,
			{ reasoning: "high", reasoningSummary: "auto" },
			undefined,
			"short",
		);

		expect(params.reasoning).toEqual({ effort: "high", summary: "auto" });
		expect(params.tools).toBeUndefined();
	});
});

describe("persistent reasoning model support", () => {
	it("exposes persistent only on supported models and never clamps it to a depth", () => {
		const astra = getBundledModel("openai-codex", "gpt-6.3-astra");
		expect(getSupportedEfforts(astra)).toContain(Effort.Persistent);
		expect(clampThinkingLevelForModel(astra, Effort.Persistent)).toBe(Effort.Persistent);

		const ordinary = createCodexModel("gpt-5.1-codex");
		expect(getSupportedEfforts(ordinary)).not.toContain(Effort.Persistent);
		expect(clampThinkingLevelForModel(ordinary, Effort.Persistent)).not.toBe(Effort.Max);
	});

	it("never clamps an ordinary level onto persistent-only capabilities", () => {
		const persistentOnly = {
			...getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.3-astra"),
			thinking: {
				mode: "effort" as const,
				minLevel: Effort.Persistent,
				maxLevel: Effort.Persistent,
				levels: [Effort.Persistent],
			},
		};

		// Startup and ordinary selectors must never inherit the 24h mode.
		expect(clampThinkingLevelForModel(persistentOnly, Effort.Medium)).toBeUndefined();
		expect(clampThinkingLevelForModel(persistentOnly, Effort.Max)).toBeUndefined();
		expect(clampThinkingLevelForModel(persistentOnly, Effort.Low)).toBeUndefined();
		// The explicit persistent choice is still honored.
		expect(clampThinkingLevelForModel(persistentOnly, Effort.Persistent)).toBe(Effort.Persistent);

		// Startup consumes `thinking.defaultLevel` directly, so it must stay unset.
		expect(enrichModelThinking(persistentOnly).thinking?.defaultLevel).toBeUndefined();
	});

	it("requires the first-party endpoint or an explicit endpoint opt-in", () => {
		const officialOpenAI = getBundledModel<"openai-responses">("openai", "gpt-6.3-astra");
		const officialCodex = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.3-astra");
		expect(modelSupportsPersistentReasoning(officialOpenAI)).toBe(true);
		expect(modelSupportsPersistentReasoning(officialCodex)).toBe(true);

		const customEndpoint = { ...officialOpenAI, baseUrl: "https://gateway.example.com/v1" };
		expect(modelSupportsPersistentReasoning(customEndpoint)).toBe(false);

		const optedIn = {
			...customEndpoint,
			compat: {
				...customEndpoint.compat,
				supportsReasoningEffort: true,
				reasoningEffortMap: { persistent: "persistent" },
			},
		};
		expect(modelSupportsPersistentReasoning(optedIn)).toBe(true);

		const customCodex = { ...officialCodex, baseUrl: "https://gateway.example.com/v1" };
		expect(modelSupportsPersistentReasoning(customCodex)).toBe(false);
		expect(modelSupportsPersistentReasoning({ ...officialOpenAI, reasoning: false })).toBe(false);
	});

	it("rejects persistent requests on a custom endpoint that did not opt in", async () => {
		const official = getBundledModel<"openai-responses">("openai", "gpt-6.3-astra");
		const custom = { ...official, baseUrl: "https://gateway.example.com/v1" };
		const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

		expect(() => buildParams(custom, context, { reasoning: "persistent" }, undefined, "short")).toThrow(
			/Persistent reasoning is not supported/,
		);

		const officialCodex = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.3-astra");
		const customCodex = {
			...officialCodex,
			baseUrl: "https://gateway.example.com/v1",
			compat: { ...officialCodex.compat, supportsReasoningEffort: true },
		};
		await expect(
			transformRequestBody({ model: customCodex.id, input: [] }, customCodex, {
				reasoningEffort: "persistent",
			}),
		).rejects.toThrow(/Persistent reasoning is not supported/);
	});

	it("sends the persistent contract to a custom endpoint that opted in", () => {
		const official = getBundledModel<"openai-responses">("openai", "gpt-6.3-astra");
		const optedIn = {
			...official,
			baseUrl: "https://gateway.example.com/v1",
			compat: {
				...official.compat,
				supportsReasoningEffort: true,
				reasoningEffortMap: { persistent: "persistent" },
			},
		};
		const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };

		const { params } = buildParams(
			optedIn,
			context,
			{ reasoning: "persistent", reasoningSummary: null },
			undefined,
			"short",
		);
		expect(params.reasoning as unknown).toEqual(PERSISTENT_REASONING);
		expect(params.tools as unknown).toEqual([{ type: "clock" }]);
	});

	it("filters persistent effort maps on unsupported transports and does not infer it as a default", () => {
		const completionsModel: Model<"openai-completions"> = {
			id: "gpt-6.3-astra",
			name: "gpt-6.3-astra",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
			compat: {
				supportsReasoningEffort: true,
				reasoningEffortMap: { high: "high", persistent: "persistent" },
			},
		};
		const enriched = enrichModelThinking(completionsModel);
		expect(enriched.thinking?.levels).toEqual([Effort.High]);
		expect(enriched.thinking?.maxLevel).toBe(Effort.High);
		expect(enriched.thinking?.defaultLevel).toBe(Effort.High);
	});
});

describe("persistent reasoning watchdog", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("relaxes the OpenAI-family idle timeout only in persistent mode", () => {
		expect(PERSISTENT_REASONING_STREAM_IDLE_TIMEOUT_MS).toBe(24 * 60 * 60 * 1000);
		expect(getOpenAIStreamIdleTimeoutMs(undefined, undefined, undefined, false)).toBe(900_000);
		expect(getOpenAIStreamIdleTimeoutMs(undefined, undefined, undefined, true)).toBe(
			PERSISTENT_REASONING_STREAM_IDLE_TIMEOUT_MS,
		);
		// An explicit model timeout still wins over the built-in persistent floor.
		expect(getOpenAIStreamIdleTimeoutMs("openai", "gpt-6.3-astra", 5_000, true)).toBe(5_000);
	});

	it("keeps a persistent stream alive past the normal idle window and expires at the 24h deadline", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const source: AsyncIterable<never> = {
			[Symbol.asyncIterator]() {
				return {
					next: () => new Promise<IteratorResult<never>>(() => {}),
					return: async () => ({ done: true as const, value: undefined }),
				};
			},
		};
		const idleTimeoutMs = getOpenAIStreamIdleTimeoutMs(undefined, undefined, undefined, true)!;
		const iterator = iterateWithIdleTimeout(source, {
			firstItemTimeoutMs: idleTimeoutMs,
			idleTimeoutMs,
			firstItemErrorMessage: "persistent first event timed out",
			errorMessage: "persistent stream stalled",
			onFirstItemTimeout: () => controller.abort(),
			onIdle: () => controller.abort(),
		});

		const pending = iterator.next();
		await waitForTimerRegistration();
		vi.advanceTimersByTime(900_001);
		await Promise.resolve();
		expect(controller.signal.aborted).toBe(false);

		vi.advanceTimersByTime(PERSISTENT_REASONING_STREAM_IDLE_TIMEOUT_MS - 900_001);
		const error = await pending.catch(error => error);
		expect(error).toBeInstanceOf(FirstEventTimeoutError);
		expect(controller.signal.aborted).toBe(true);
	});
});
