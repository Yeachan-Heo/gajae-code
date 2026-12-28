import { describe, expect, it } from "bun:test";
import { Effort, getBundledModel } from "@gajae-code/ai";
import { DEFAULT_MODEL_PER_PROVIDER } from "@gajae-code/ai/provider-models";

describe("OpenAI Codex defaults", () => {
	it("uses a bundled Codex Responses model as the provider default", () => {
		const id = DEFAULT_MODEL_PER_PROVIDER["openai-codex"];
		expect(getBundledModel("openai-codex", id)).toMatchObject({
			id: "gpt-6.2-sol",
			api: "openai-codex-responses",
		});
	});

	it("represents GPT-5.5 as the xhigh default effort", () => {
		const model = getBundledModel("openai-codex", "gpt-5.5");

		expect(model.thinking).toMatchObject({
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.XHigh,
			defaultLevel: Effort.XHigh,
		});
		// Codex GPT-5.5 may advertise a 1M total window, but the code backend's
		// effective prompt/request cap is lower. Status and compaction must use the
		// safe request cap instead of promising a window that overflows upstream.
		expect(model.contextWindow).toBe(272_000);
	});

	it("advertises the 372K prompt budget for bundled GPT-5.6 tiers", () => {
		for (const id of ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"]) {
			const model = getBundledModel("openai-codex", id);
			expect(model.contextWindow).toBe(372_000);
			expect(model.maxTokens).toBe(128_000);
			expect(model.longContextPricing?.threshold).toBe(272_000);
		}
	});

	it("bundles GPT-6, GPT-6.2 and GPT-6.3 Astra with reviewed Codex and UNK limits to inherit from models.dev", () => {
		// Verify models.dev inheritance for UNK-initiated models.
		// The contextWindow and maxTokens come from models.dev discovery for each Astra.
		for (const [id, name] of [
			["gpt-6-astra", "GPT-6 Astra"],
			["gpt-6.2-astra", "GPT-6.2 Astra"],
			["gpt-6.3-astra", "GPT-6.3 Astra"],
		] as const) {
			expect(getBundledModel("openai-codex", id)).toMatchObject({
				name,
				api: "openai-codex-responses",
				reasoning: true,
				input: id === "gpt-6.3-astra" ? ["text", "image", "audio"] : ["text", "image"],
				contextWindow: 1_050_000,
				maxTokens: 128_000,
				preferWebsockets: true,
				applyPatchToolType: "freeform",
			});
		}
		// Only the current flagship leads the Codex model list.
		expect(getBundledModel("openai-codex", "gpt-6.3-astra").priority).toBe(1);
		expect(getBundledModel("openai-codex", "gpt-6.2-astra").priority).toBeUndefined();
		expect(getBundledModel("openai-codex", "gpt-6-astra").priority).toBeUndefined();
	});
});
