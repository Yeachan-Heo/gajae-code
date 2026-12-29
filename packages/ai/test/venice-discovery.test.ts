import { afterEach, expect, it } from "bun:test";
import { Effort, getSupportedEfforts, refreshModelThinking } from "../src/model-thinking";
import { veniceModelManagerOptions } from "../src/provider-models/openai-compat";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { createSseResponse, testContext } from "./openai-tool-choice-test-helpers";

const originalFetch = global.fetch;
afterEach(() => {
	global.fetch = originalFetch;
});

async function discover(capabilities: unknown, maxCompletionTokens: unknown = 131072, id = "new-venice-model") {
	const entry = {
		id,
		context_length: 1000000,
		max_tokens: 8192,
		model_spec: { capabilities, maxCompletionTokens },
	};
	global.fetch = Object.assign(async () => Response.json({ data: [entry] }), { preconnect: originalFetch.preconnect });
	const models = await veniceModelManagerOptions().fetchDynamicModels?.();
	if (!models?.[0]) throw new Error("Expected a discovered Venice model");
	return refreshModelThinking(models[0]);
}

const reasoning = { supportsReasoning: true, supportsReasoningEffort: true };

it("keeps Venice's discrete efforts and output limit through thinking normalization", async () => {
	const model = await discover({
		...reasoning,
		reasoningEffortOptions: ["max", "none", "low", "high", "low", "unknown", "persistent"],
		defaultReasoningEffort: "high",
	});
	expect(model.reasoning).toBe(true);
	expect(model.compat?.supportsReasoningEffort).toBe(true);
	expect(model.compat?.supportsUsageInStreaming).toBe(false);
	expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.High, Effort.Max]);
	expect(model.thinking).toMatchObject({ minLevel: "low", maxLevel: "max", defaultLevel: "high", supportsOff: true });
	expect(model.maxTokens).toBe(131072);
	expect(model.maxTokensSource).toBe("discovered");
	expect(model.contextWindow).toBe(1000000);
});

it("preserves an advertised none default separately from positive effort levels", async () => {
	const model = await discover({
		...reasoning,
		reasoningEffortOptions: ["none", "low", "high", "max"],
		defaultReasoningEffort: "none",
	});
	expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.High, Effort.Max]);
	expect(model.thinking).toMatchObject({ supportsOff: true, defaultOff: true });
	expect(model.thinking?.defaultLevel).toBeUndefined();
});

it("does not invent off or an unsupported default on mandatory reasoning models", async () => {
	const model = await discover({
		...reasoning,
		reasoningEffortOptions: ["high", "max"],
		defaultReasoningEffort: "medium",
	});
	expect(getSupportedEfforts(model)).toEqual([Effort.High, Effort.Max]);
	expect(model.thinking?.supportsOff).toBe(false);
	expect(model.thinking?.defaultLevel).toBeUndefined();
});

it("does not apply an advertised none default when none is not an allowed option", async () => {
	const model = await discover({
		...reasoning,
		reasoningEffortOptions: ["low", "high", "max"],
		defaultReasoningEffort: "none",
	});
	expect(model.thinking).toMatchObject({ supportsOff: false });
	expect(model.thinking?.defaultOff).toBeUndefined();
	expect(model.thinking?.defaultLevel).toBeUndefined();
});

it("retains generic fallbacks for invalid limits and missing or unsupported effort metadata", async () => {
	for (const [caps, limit] of [
		[undefined, -1],
		[{ ...reasoning, reasoningEffortOptions: ["none", "bogus"] }, 1.5],
		[{ ...reasoning, reasoningEffortOptions: "low" }, "131072"],
		[{ ...reasoning, supportsReasoningEffort: false, reasoningEffortOptions: ["low"] }, 0],
		[{ ...reasoning, supportsReasoning: "true", reasoningEffortOptions: ["low"] }, Number.MAX_SAFE_INTEGER + 1],
	]) {
		const model = await discover(caps, limit);
		expect(model.reasoning).toBe(false);
		expect(model.maxTokens).toBe(8192);
	}
});

it("preserves advertised Venice DeepSeek efforts on the wire and honors explicit overrides", async () => {
	const model = await discover(
		{ ...reasoning, reasoningEffortOptions: ["none", "low", "high", "max"] },
		131072,
		"deepseek-v4-1-flash-1214-unrestricted",
	);
	const efforts: unknown[] = [];
	global.fetch = Object.assign(
		async (_input: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body));
			efforts.push(body.reasoning_effort);
			return createSseResponse([
				{
					id: "chatcmpl-venice",
					object: "chat.completion.chunk",
					created: 0,
					model: model.id,
					choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
				},
				"[DONE]",
			]);
		},
		{ preconnect: originalFetch.preconnect },
	);
	for (const effort of [Effort.Low, Effort.High, Effort.Max] as const) {
		const result = await streamOpenAICompletions(model, testContext, {
			apiKey: "test-key",
			reasoning: effort,
		}).result();
		expect(result.stopReason).toBe("stop");
	}
	const override = {
		...model,
		compat: { ...model.compat, disableReasoningOnToolChoice: false, reasoningEffortMap: { low: "high" } },
	};
	const result = await streamOpenAICompletions(override, testContext, {
		apiKey: "test-key",
		reasoning: Effort.Low,
		toolChoice: "auto",
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(efforts).toEqual(["low", "high", "max", "high"]);
});
