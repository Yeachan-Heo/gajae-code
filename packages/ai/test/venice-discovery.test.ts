import { afterEach, expect, it } from "bun:test";
import { Effort, getSupportedEfforts, refreshModelThinking } from "../src/model-thinking";
import { veniceModelManagerOptions } from "../src/provider-models/openai-compat";

const originalFetch = global.fetch;
afterEach(() => {
	global.fetch = originalFetch;
});

async function discover(capabilities: unknown, maxCompletionTokens: unknown = 131072) {
	const entry = {
		id: "new-venice-model",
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
