import { describe, expect, it } from "bun:test";
import { Effort } from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import { streamAnthropic } from "../src/providers/anthropic";
import { streamOpenAIResponses } from "../src/providers/openai-responses";
import { streamSimple } from "../src/stream";
import type { Context, Model, SimpleStreamOptions } from "../src/types";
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

async function captureSimplePayload(
	modelId: string,
	options: Pick<SimpleStreamOptions, "reasoning" | "disableReasoning">,
) {
	const model = getBundledModel("github-copilot", modelId);
	let payload: unknown;
	await streamSimple(model, testContext, {
		...options,
		apiKey: "ghu_test_copilot_token",
		signal: createAbortedSignal(),
		onPayload: body => {
			payload = body;
		},
	}).result();
	expect(payload).toMatchObject({ model: modelId });
	return payload;
}

describe("GitHub Copilot reasoning request construction", () => {
	for (const modelId of ["gpt-6-luna", "grok-4.7"]) {
		it(`sends high effort through streamSimple for ${modelId}`, async () => {
			const payload = await captureSimplePayload(modelId, { reasoning: Effort.High });
			expect(payload).toMatchObject({ reasoning: { effort: "high" } });
		});
	}

	it("sends none when reasoning is explicitly disabled for GPT-6 Luna", async () => {
		const payload = await captureSimplePayload("gpt-6-luna", { disableReasoning: true });
		expect(payload).toMatchObject({ reasoning: { effort: "none" } });
	});

	it("does not send unsupported none effort for Grok 4.7", async () => {
		const payload = await captureSimplePayload("grok-4.7", { disableReasoning: true });
		expect(payload).not.toHaveProperty("reasoning.effort", "none");
		expect(payload).not.toHaveProperty("reasoning_effort", "none");
	});

	it("omits reasoning for legacy bundled Copilot rows without advertised supportsOff", async () => {
		const payload = await captureSimplePayload("gpt-5.4", { disableReasoning: true });
		expect(payload).not.toHaveProperty("reasoning");
	});

	it("sends adaptive thinking and high effort through streamSimple for Claude Fable 5.1", async () => {
		const payload = await captureSimplePayload("claude-fable-5.1", { reasoning: Effort.High });
		expect(payload).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" } });
	});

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
});
