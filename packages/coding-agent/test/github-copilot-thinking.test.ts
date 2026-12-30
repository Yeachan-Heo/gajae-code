import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core/thinking";
import { Effort, getBundledModel } from "@gajae-code/ai";
import {
	clampExplicitThinkingLevelForModel,
	getSelectableThinkingLevels,
	modelSupportsThinkingOff,
	resolveThinkingLevelForModel,
	toReasoningOptions,
} from "../src/thinking";

function copilot(id: string) {
	const model = getBundledModel("github-copilot", id as never);
	if (!model) throw new Error(`Expected bundled github-copilot/${id}`);
	return model;
}

describe("GitHub Copilot thinking selector", () => {
	const cases = [
		{
			id: "claude-fable-5.1",
			levels: ["low", "medium", "high", "xhigh", "max"],
			supportsOff: false,
		},
		{
			id: "gpt-6-astra",
			levels: ["low", "medium", "high", "xhigh", "max"],
			supportsOff: false,
		},
		{
			id: "gpt-6-luna",
			levels: ["off", "low", "medium", "high", "xhigh", "max"],
			supportsOff: true,
		},
		{
			id: "gpt-6-sol",
			levels: ["off", "low", "medium", "high", "xhigh", "max"],
			supportsOff: true,
		},
		{
			id: "gpt-6.1-sol",
			levels: ["low", "medium", "high", "xhigh", "max"],
			supportsOff: false,
		},
		{
			id: "gpt-6.1-terra",
			levels: ["low", "medium", "high", "xhigh", "max"],
			supportsOff: false,
		},
		{
			id: "grok-4.7",
			levels: ["low", "medium", "high", "xhigh"],
			supportsOff: false,
		},
	] as const;

	it("exposes advertised levels and hides Off unless none is advertised", () => {
		for (const entry of cases) {
			const model = copilot(entry.id);
			expect(getSelectableThinkingLevels(model), entry.id).toEqual([...entry.levels] as ThinkingLevel[]);
			expect(modelSupportsThinkingOff(model), entry.id).toBe(entry.supportsOff);
		}
	});

	it("resolves Off to Off only for advertised-off models and preserves it in request options", () => {
		const luna = copilot("gpt-6-luna");
		const astra = copilot("gpt-6-astra");

		expect(resolveThinkingLevelForModel(luna, ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
		expect(clampExplicitThinkingLevelForModel(luna, ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
		expect(resolveThinkingLevelForModel(astra, ThinkingLevel.Off)).toBe(Effort.Low);

		expect(toReasoningOptions(ThinkingLevel.Off)).toEqual({ disableReasoning: true });
		expect(toReasoningOptions(ThinkingLevel.Inherit)).toEqual({});
		expect(toReasoningOptions(undefined)).toEqual({});
		expect(toReasoningOptions(Effort.High)).toEqual({ reasoning: Effort.High });
	});
});
