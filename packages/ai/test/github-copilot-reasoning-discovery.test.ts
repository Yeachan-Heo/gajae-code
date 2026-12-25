import { afterEach, describe, expect, it, vi } from "bun:test";
import { Effort, getSupportedEfforts } from "../src/model-thinking";
import { githubCopilotModelManagerOptions } from "../src/provider-models/openai-compat";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import type { Context, Model } from "../src/types";
import { createAbortedSignal } from "./helpers";

const originalFetch = global.fetch;
const testContext: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

afterEach(() => {
	global.fetch = originalFetch;
	vi.restoreAllMocks();
});

async function discoverModels(payload: unknown): Promise<readonly Model[]> {
	global.fetch = vi.fn(async () => {
		return new Response(JSON.stringify(payload), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as unknown as typeof fetch;
	const options = githubCopilotModelManagerOptions({ apiKey: "copilot-test-key" });
	const models = await options.fetchDynamicModels?.();
	if (!models) throw new Error("Expected Copilot discovery to return models");
	return [...models];
}

function captureCompletionsPayload(
	model: Model<"openai-completions">,
	reasoning: Exclude<Effort, Effort.Persistent>,
): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamOpenAICompletions(model, testContext, {
		apiKey: "ghu_test_copilot_token",
		reasoning,
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload),
	});
	return promise;
}

describe("GitHub Copilot discovered model reasoning capabilities", () => {
	it("exposes advertised levels and sends the selected effort for completion models", async () => {
		const models = await discoverModels({
			data: [
				{
					id: "gemini-9-pro",
					name: "Gemini 9 Pro",
					supported_endpoints: ["/chat/completions"],
					capabilities: {
						supports: { reasoning_effort: ["low", "high"] },
						limits: { max_prompt_tokens: 128_000, max_output_tokens: 16_000 },
					},
				},
			],
		});
		const model = models.find(candidate => candidate.id === "gemini-9-pro") as Model<"openai-completions">;
		expect(model.api).toBe("openai-completions");
		expect(model.reasoning).toBe(true);
		expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.High]);

		const payload = (await captureCompletionsPayload(model, Effort.High)) as { reasoning_effort?: string };
		expect(payload.reasoning_effort).toBe("high");
	});

	it("uses advertised response endpoints and reasoning effort levels", async () => {
		const models = await discoverModels({
			data: [
				{
					id: "gpt-9-preview",
					name: "GPT-9 Preview",
					supported_endpoints: ["/responses", "/chat/completions"],
					capabilities: {
						supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] },
					},
				},
			],
		});
		const model = models.find(candidate => candidate.id === "gpt-9-preview");
		expect(model?.api).toBe("openai-responses");
		expect(model?.thinking).toEqual({
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.XHigh,
		});
	});

	it("routes advertised Anthropic messages endpoints for Claude models", async () => {
		const models = await discoverModels({
			data: [
				{
					id: "claude-fable-5",
					name: "Claude Fable 5",
					supported_endpoints: ["/v1/messages"],
					capabilities: { supports: { reasoning_effort: ["low", "medium", "high"] } },
				},
			],
		});
		const model = models.find(candidate => candidate.id === "claude-fable-5");
		expect(model?.api).toBe("anthropic-messages");
		expect(model?.thinking).toEqual({
			mode: "anthropic-adaptive",
			minLevel: Effort.Low,
			maxLevel: Effort.High,
		});
	});

	it("leaves unknown capabilities Off-only for newly discovered models", async () => {
		const models = await discoverModels({
			data: [
				{
					id: "unknown-new-model",
					name: "Unknown New Model",
					supported_endpoints: ["/chat/completions"],
					capabilities: {},
				},
			],
		});
		const model = models.find(candidate => candidate.id === "unknown-new-model") as Model<"openai-completions">;
		expect(model.reasoning).toBe(false);
		expect(model.compat?.supportsReasoningEffort).toBe(false);
		expect(model.thinking).toBeUndefined();
		expect(getSupportedEfforts(model)).toEqual([]);
	});

	it("distinguishes reasoning-only models from adjustable effort", async () => {
		const models = await discoverModels({
			data: [
				{
					id: "reasoning-only-model",
					name: "Reasoning Only Model",
					supported_endpoints: ["/chat/completions"],
					capabilities: {
						supports: { thinking: true, reasoning_effort: [] },
					},
				},
			],
		});
		const model = models.find(candidate => candidate.id === "reasoning-only-model") as Model<"openai-completions">;
		expect(model.reasoning).toBe(true);
		expect(model.compat?.supportsReasoningEffort).toBe(false);
		expect(model.thinking).toBeUndefined();
		expect(getSupportedEfforts(model)).toEqual([]);

		const payload = (await captureCompletionsPayload(model, Effort.High)) as { reasoning_effort?: string };
		expect(payload.reasoning_effort).toBeUndefined();
	});

	it("honors explicitly unsupported capabilities over bundled curated levels", async () => {
		const models = await discoverModels({
			data: [
				{
					id: "gpt-6-astra",
					name: "GPT-6 Astra",
					supported_endpoints: ["/responses"],
					capabilities: { supports: { reasoning_effort: [] } },
				},
			],
		});
		const model = models.find(candidate => candidate.id === "gpt-6-astra");
		expect(model?.api).toBe("openai-responses");
		expect(model?.thinking).toBeUndefined();
		if (model) expect(getSupportedEfforts(model)).toEqual([]);
	});
});
