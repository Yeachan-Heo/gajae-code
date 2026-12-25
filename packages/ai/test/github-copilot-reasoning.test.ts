import { describe, expect, it } from "bun:test";
import { Effort } from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import { streamAnthropic } from "../src/providers/anthropic";
import { streamOpenAIResponses } from "../src/providers/openai-responses";
import { streamSimple } from "../src/stream";
import type { Context, Model } from "../src/types";
import { createAbortedSignal } from "./helpers";

const testContext: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

function captureResponsesPayload(
	model: Model<"openai-responses">,
	options: {
		reasoning?: Effort;
		reasoningSummary?: "auto" | "detailed" | "concise" | null;
		disableReasoning?: boolean;
	} = {
		reasoning: Effort.High,
	},
): Promise<unknown> {
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamOpenAIResponses(model, testContext, {
		apiKey: "ghu_test_copilot_token",
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload),
		...options,
	});
	return promise;
}

function captureSimplePayload(model: Model, options: Record<string, unknown>): Promise<Record<string, unknown>> {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	streamSimple(model, testContext, {
		apiKey: "ghu_test_copilot_token",
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload as Record<string, unknown>),
		...options,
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

	it("uses the advertised Anthropic adaptive route for Fable 5.1", async () => {
		const model = getBundledModel("github-copilot", "claude-fable-5.1") as Model<"anthropic-messages">;
		const payload = (await captureAnthropicPayload(model)) as {
			thinking?: { type?: string; display?: string };
			output_config?: { effort?: string };
		};

		expect(payload.thinking).toMatchObject({ type: "adaptive" });
		expect(payload.output_config).toEqual({ effort: "high" });
	});

	it("sends explicit none only when Copilot advertised off and keeps omitted effort distinct", async () => {
		const luna = getBundledModel("github-copilot", "gpt-6-luna") as Model<"openai-responses">;
		const astra = getBundledModel("github-copilot", "gpt-6-astra") as Model<"openai-responses">;

		expect((await captureSimplePayload(luna, { disableReasoning: true })).reasoning).toEqual({ effort: "none" });
		expect((await captureSimplePayload(luna, {})).reasoning).toBeUndefined();
		expect((await captureSimplePayload(luna, { hideThinkingSummary: true })).reasoning).toBeUndefined();
		expect(
			(await captureSimplePayload(luna, { reasoning: Effort.High, hideThinkingSummary: true })).reasoning,
		).toEqual({
			effort: "high",
		});

		expect((await captureSimplePayload(astra, { disableReasoning: true })).reasoning).toBeUndefined();
		expect((await captureSimplePayload(astra, {})).reasoning).toBeUndefined();
	});

	it("does not invent medium effort for summary suppression alone", async () => {
		const luna = getBundledModel("github-copilot", "gpt-6-luna") as Model<"openai-responses">;

		const summaryOnly = (await captureResponsesPayload(luna, { reasoningSummary: null })) as {
			reasoning?: { effort?: string; summary?: string };
		};
		expect(summaryOnly.reasoning).toBeUndefined();

		const hiddenSummary = (await captureResponsesPayload(luna, {
			reasoning: Effort.High,
			reasoningSummary: null,
		})) as { reasoning?: { effort?: string; summary?: string } };
		expect(hiddenSummary.reasoning).toEqual({ effort: "high" });
	});
});
