import { describe, expect, it } from "bun:test";
import { Effort } from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import { streamAnthropic } from "../src/providers/anthropic";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { streamOpenAIResponses } from "../src/providers/openai-responses";
import type { Context, Model } from "../src/types";
import { createAbortedSignal } from "./helpers";

const testContext: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

function captureResponsesPayload(model: Model<"openai-responses">): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamOpenAIResponses(model, testContext, {
		apiKey: "ghu_test_copilot_token",
		reasoning: Effort.High,
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload),
	});
	return promise;
}

function captureAnthropicPayload(model: Model<"anthropic-messages">): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamAnthropic(model, testContext, {
		apiKey: "ghu_test_copilot_token",
		isOAuth: false,
		reasoning: Effort.High,
		thinkingEnabled: true,
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload),
	});
	return promise;
}

function captureCompletionsPayload(model: Model<"openai-completions">): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamOpenAICompletions(model, testContext, {
		apiKey: "ghu_test_copilot_token",
		reasoning: Effort.High,
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload),
	});
	return promise;
}

describe("GitHub Copilot reasoning request construction", () => {
	it("keeps reasoning controls for GPT-5.4 responses requests", async () => {
		const model = getBundledModel("github-copilot", "gpt-5.4") as Model<"openai-responses">;
		const payload = (await captureResponsesPayload(model)) as {
			include?: string[];
			reasoning?: { effort?: string; summary?: string };
		};

		expect(payload.include).toContain("reasoning.encrypted_content");
		expect(payload.reasoning).toEqual({ effort: "high", summary: "auto" });
	});

	it("keeps thinking controls for Claude Opus 4.6 anthropic requests", async () => {
		const model = getBundledModel("github-copilot", "claude-opus-4.6") as Model<"anthropic-messages">;
		const payload = (await captureAnthropicPayload(model)) as {
			thinking?: { type?: string };
			output_config?: { effort?: string };
		};

		expect(payload.thinking).toEqual({ type: "adaptive" });
		expect(payload.output_config).toEqual({ effort: "high" });
	});

	it("routes GPT-6 Copilot models to Responses and sends the selected effort", async () => {
		const model = getBundledModel("github-copilot", "gpt-6-astra") as Model<"openai-responses">;
		expect(model.api).toBe("openai-responses");
		const payload = (await captureResponsesPayload(model)) as {
			reasoning?: { effort?: string; summary?: string };
		};

		expect(payload.reasoning).toEqual({ effort: "high", summary: "auto" });
	});

	it("routes Claude Fable Copilot models to Anthropic Messages and sends the selected effort", async () => {
		const model = getBundledModel("github-copilot", "claude-fable-5") as Model<"anthropic-messages">;
		expect(model.api).toBe("anthropic-messages");
		const payload = (await captureAnthropicPayload(model)) as {
			thinking?: { type?: string };
			output_config?: { effort?: string };
		};

		expect(payload.thinking).toMatchObject({ type: "adaptive" });
		expect(payload.output_config).toEqual({ effort: "high" });
	});

	it("sends reasoning_effort for Copilot completion models with advertised effort", async () => {
		const model = getBundledModel("github-copilot", "gemini-3.1-pro-preview") as Model<"openai-completions">;
		const payload = (await captureCompletionsPayload(model)) as { reasoning_effort?: string };

		expect(payload.reasoning_effort).toBe("high");
	});

	it("does not send reasoning_effort for Copilot reasoning-only models without adjustable effort", async () => {
		const model = getBundledModel("github-copilot", "grok-code-fast-1") as Model<"openai-completions">;
		const payload = (await captureCompletionsPayload(model)) as { reasoning_effort?: string };

		expect(payload.reasoning_effort).toBeUndefined();
	});
});
