import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core/thinking";
import { getBundledModel } from "@gajae-code/ai/models";
import { githubCopilotModelManagerOptions } from "@gajae-code/ai/provider-models/openai-compat";
import { getSelectableThinkingLevels } from "../src/thinking";

const originalFetch = global.fetch;

afterEach(() => {
	global.fetch = originalFetch;
	vi.restoreAllMocks();
});

async function discoverModels(payload: unknown) {
	global.fetch = vi.fn(async () => {
		return new Response(JSON.stringify(payload), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as unknown as typeof fetch;
	const options = githubCopilotModelManagerOptions({ apiKey: "copilot-test-key" });
	return (await options.fetchDynamicModels?.()) ?? [];
}

describe("GitHub Copilot thinking selector levels", () => {
	it("exposes advertised effort levels for bundled completion, responses, and anthropic models", () => {
		expect(getSelectableThinkingLevels(getBundledModel("github-copilot", "gemini-3.1-pro-preview"))).toEqual([
			ThinkingLevel.Off,
			ThinkingLevel.Low,
			ThinkingLevel.Medium,
			ThinkingLevel.High,
		]);
		expect(getSelectableThinkingLevels(getBundledModel("github-copilot", "gpt-6-astra"))).toEqual([
			ThinkingLevel.Off,
			ThinkingLevel.Low,
			ThinkingLevel.Medium,
			ThinkingLevel.High,
			ThinkingLevel.XHigh,
			ThinkingLevel.Max,
		]);
		expect(getSelectableThinkingLevels(getBundledModel("github-copilot", "claude-fable-5"))).toEqual([
			ThinkingLevel.Off,
			ThinkingLevel.Low,
			ThinkingLevel.Medium,
			ThinkingLevel.High,
			ThinkingLevel.XHigh,
			ThinkingLevel.Max,
		]);
	});

	it("keeps bundled Copilot reasoning models without adjustable effort Off-only", () => {
		expect(getSelectableThinkingLevels(getBundledModel("github-copilot", "grok-code-fast-1"))).toEqual([
			ThinkingLevel.Off,
		]);
		expect(getSelectableThinkingLevels(getBundledModel("github-copilot", "gpt-4o"))).toEqual([ThinkingLevel.Off]);
	});

	it("exposes discovered advertised levels and keeps unknown or unsupported capabilities Off-only", async () => {
		const models = await discoverModels({
			data: [
				{
					id: "gemini-9-pro",
					name: "Gemini 9 Pro",
					supported_endpoints: ["/chat/completions"],
					capabilities: { supports: { reasoning_effort: ["low", "high"] } },
				},
				{
					id: "unknown-capability",
					name: "Unknown Capability",
					supported_endpoints: ["/chat/completions"],
					capabilities: {},
				},
				{
					id: "unsupported-capability",
					name: "Unsupported Capability",
					supported_endpoints: ["/chat/completions"],
					capabilities: { supports: { thinking: true, reasoning_effort: [] } },
				},
			],
		});

		expect(getSelectableThinkingLevels(models.find(model => model.id === "gemini-9-pro")!)).toEqual([
			ThinkingLevel.Off,
			ThinkingLevel.Low,
			ThinkingLevel.High,
		]);
		expect(getSelectableThinkingLevels(models.find(model => model.id === "unknown-capability")!)).toEqual([
			ThinkingLevel.Off,
		]);
		expect(getSelectableThinkingLevels(models.find(model => model.id === "unsupported-capability")!)).toEqual([
			ThinkingLevel.Off,
		]);
	});
});
