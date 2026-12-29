import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core/thinking";
import { Effort, getBundledModel } from "@gajae-code/ai";
import {
	clampExplicitThinkingLevelForModel,
	getModelDefaultThinkingLevel,
	modelSupportsThinkingOff,
	resolveThinkingLevelForModel,
	toReasoningEffort,
} from "../src/thinking";

function bundled(provider: "anthropic" | "minimax", id: string) {
	const model = getBundledModel(provider, id as never);
	if (!model) throw new Error(`Expected bundled ${provider}/${id}`);
	return model;
}

describe("Off on always-on models", () => {
	const fable52 = bundled("anthropic", "claude-fable-5-2");
	const fable51 = bundled("anthropic", "claude-fable-5-1");
	const opus56 = bundled("anthropic", "claude-opus-5-6");
	const sonnet56 = bundled("anthropic", "claude-sonnet-5-6");
	const sonnet55 = bundled("anthropic", "claude-sonnet-5-5");

	it("hides Off for MiniMax-M4 and maps saved or explicit Off to Low", () => {
		const model = bundled("minimax", "MiniMax-M4[1m]");
		expect(modelSupportsThinkingOff(model)).toBe(false);
		const resolved = resolveThinkingLevelForModel(model, ThinkingLevel.Off);
		expect(toReasoningEffort(resolved)).toBe(Effort.Low);
		expect(clampExplicitThinkingLevelForModel(model, ThinkingLevel.Off)).toBe(Effort.Low);
	});

	it("does not apply the MiniMax always-on rule to a custom model with the same ID", () => {
		const minimax = bundled("minimax", "MiniMax-M4[1m]");
		const custom = { ...minimax, provider: "anthropic" as const, baseUrl: "https://gateway.invalid/anthropic" };

		expect(modelSupportsThinkingOff(custom)).toBe(true);
		expect(resolveThinkingLevelForModel(custom, ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
	});

	it("does not offer Off for Fable 5.2 but keeps it for models that honor it", () => {
		expect(modelSupportsThinkingOff(fable52)).toBe(false);
		expect(modelSupportsThinkingOff(fable51)).toBe(true);
		expect(modelSupportsThinkingOff(undefined)).toBe(true);
	});

	it("resolves Off (from /effort, --thinking, defaults or restored state) to the lowest real effort", () => {
		const resolved = resolveThinkingLevelForModel(fable52, ThinkingLevel.Off);
		expect(resolved).toBe(Effort.Minimal);
		expect(toReasoningEffort(resolved)).toBe(Effort.Minimal);
		expect(clampExplicitThinkingLevelForModel(fable52, ThinkingLevel.Off)).toBe(Effort.Minimal);
	});

	it("treats Claude Opus 5.6 and Sonnet 5.6 on Anthropic direct as always-on adaptive with medium default effort", () => {
		for (const model of [opus56, sonnet56]) {
			expect(model.api).toBe("anthropic-messages");
			expect(model.provider).toBe("anthropic");
			expect(model.thinking).toMatchObject({
				mode: "anthropic-adaptive",
				defaultLevel: Effort.Medium,
			});
			expect(modelSupportsThinkingOff(model)).toBe(false);
			expect(resolveThinkingLevelForModel(model, ThinkingLevel.Off)).toBe(Effort.Minimal);
			expect(resolveThinkingLevelForModel(model, model.thinking?.defaultLevel)).toBe(Effort.Medium);
			expect(clampExplicitThinkingLevelForModel(model, ThinkingLevel.Off)).toBe(Effort.Minimal);
		}
	});

	it("still allows Off for Sonnet 5.5 and other models that support between_tools", () => {
		expect(modelSupportsThinkingOff(sonnet55)).toBe(true);
		expect(resolveThinkingLevelForModel(sonnet55, ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
	});

	it("maps an advertised off default to Off while preserving positive default levels", () => {
		const model = {
			...fable51,
			thinking: {
				mode: "effort" as const,
				minLevel: Effort.Low,
				maxLevel: Effort.Max,
				levels: [Effort.Low, Effort.High, Effort.Max],
				supportsOff: true,
				defaultOff: true,
			},
		};
		expect(getModelDefaultThinkingLevel(model)).toBe(ThinkingLevel.Off);
		expect(getModelDefaultThinkingLevel({ ...model, thinking: { ...model.thinking, defaultOff: undefined } })).toBe(
			undefined,
		);
		expect(
			getModelDefaultThinkingLevel({
				...model,
				thinking: { ...model.thinking, defaultOff: undefined, defaultLevel: Effort.High },
			}),
		).toBe(Effort.High);
		expect(
			getModelDefaultThinkingLevel({
				...model,
				thinking: { ...model.thinking, supportsOff: false, defaultOff: true },
			}),
		).toBeUndefined();
		expect(
			getModelDefaultThinkingLevel({
				...model,
				thinking: { ...model.thinking, supportsOff: false, defaultOff: true, defaultLevel: Effort.High },
			}),
		).toBe(Effort.High);
	});

	it("still preserves an explicit Off where the model can disable thinking", () => {
		expect(resolveThinkingLevelForModel(fable51, ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
		expect(clampExplicitThinkingLevelForModel(fable51, ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
		expect(resolveThinkingLevelForModel(undefined, ThinkingLevel.Off)).toBe(ThinkingLevel.Off);
	});
});
