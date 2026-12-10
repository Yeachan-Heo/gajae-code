import { describe, expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { type GeneratedProvider, getBundledModels, getBundledProviders } from "@gajae-code/ai/core";
import * as z from "zod/v4";
import {
	ModelPresetRegistryPresetsSchema,
	validateModelPresetRegistryPresets,
	validateRegistryPresetArray,
} from "../src/config/model-preset-registry";

function makeValidPreset(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "gpt-5",
		provider: "openai",
		name: "GPT-5",
		api: "openai-responses",
		reasoning: true,
		input: ["text", "image"],
		output: ["text"],
		cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
		compat: {
			maxTokensField: "max_tokens",
			reasoningContentField: "reasoning_content",
			thinkingFormat: "zai",
			reasoningEffortMap: { minimal: "low", max: "high" },
			requiresAssistantContentForToolCalls: false,
			requiresReasoningContentForToolCalls: true,
			supportsDeveloperRole: true,
			supportsMultipleSystemMessages: true,
			supportsReasoningEffort: true,
			supportsStore: false,
			supportsToolChoice: true,
			supportsUsageInStreaming: true,
		},
		thinking: {
			mode: "effort",
			minLevel: "low",
			maxLevel: "xhigh",
			defaultLevel: "high",
			levels: ["low", "medium", "high", "xhigh"],
		},
		longContextPricing: {
			threshold: 272_000,
			cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
		},
		applyPatchToolType: "freeform",
		preferWebsockets: true,
		premiumMultiplier: 1.5,
		priority: 0,
		contextPromotionTarget: "openai/gpt-5.5",
		...overrides,
	};
}

function makeDoc(presets: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		schemaVersion: "1.0.0",
		revision: "20261201",
		presets,
		...overrides,
	};
}

describe("fast model preset registry validator parity", () => {
	test("matches ModelPresetRegistryPresetsSchema across the full bundled model catalog", () => {
		const presets: Record<string, unknown>[] = [];
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider as GeneratedProvider)) {
				const row: Record<string, unknown> = {
					id: model.id,
					provider: model.provider,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: {
						input: model.cost.input,
						output: model.cost.output,
						cacheRead: model.cost.cacheRead,
						cacheWrite: model.cost.cacheWrite,
					},
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
				};
				if (model.output) row.output = model.output;
				if (model.thinking) row.thinking = model.thinking;
				if (model.longContextPricing) row.longContextPricing = model.longContextPricing;
				if (model.applyPatchToolType === "freeform") row.applyPatchToolType = "freeform";
				if (typeof model.preferWebsockets === "boolean") row.preferWebsockets = model.preferWebsockets;
				if (typeof model.premiumMultiplier === "number") row.premiumMultiplier = model.premiumMultiplier;
				if (typeof model.priority === "number") row.priority = model.priority;
				if (model.contextPromotionTarget) row.contextPromotionTarget = model.contextPromotionTarget;
				presets.push(row);
			}
		}

		const doc = makeDoc(presets);
		const fast = validateModelPresetRegistryPresets(doc);
		const zod = ModelPresetRegistryPresetsSchema.safeParse(doc);
		expect(zod.success).toBe(true);
		expect(fast).toBeDefined();
		expect(isDeepStrictEqual(fast, zod.success ? zod.data : undefined)).toBe(true);
		expect(validateRegistryPresetArray(presets)).toBeDefined();
	});

	test("agrees with ModelPresetRegistryPresetsSchema on valid, boundary, and rejected inputs", () => {
		const sparsePresets = new Array(1);
		const sparseInput = new Array(1);
		const sparseLevels = new Array(2);
		sparseLevels[0] = "low";
		const inheritedExtraPreset = Object.assign(Object.create({ extraInherited: 1 }), makeValidPreset());
		const nullProtoPreset = Object.assign(Object.create(null), makeValidPreset());

		const cases: Array<{ label: string; input: unknown; expectedValid: boolean }> = [
			// Valid & tricky valid edge cases
			{ label: "full valid preset", input: makeDoc([makeValidPreset()]), expectedValid: true },
			{
				label: "minimal valid preset without optional fields",
				input: makeDoc([
					{
						id: "m1",
						provider: "p1",
						name: "Model 1 (日本語)",
						api: "openai-completions",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: -0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: Number.MAX_SAFE_INTEGER,
						maxTokens: 1,
					},
				]),
				expectedValid: true,
			},
			{ label: "null-prototype preset", input: makeDoc([nullProtoPreset]), expectedValid: true },
			{
				label: "explicit undefined on optional fields",
				input: makeDoc([makeValidPreset({ compat: undefined, thinking: undefined, output: undefined })]),
				expectedValid: true,
			},
			{
				label: "thinking without explicit levels array",
				input: makeDoc([
					makeValidPreset({
						thinking: { mode: "anthropic-adaptive", minLevel: "minimal", maxLevel: "max", defaultLevel: "high" },
					}),
				]),
				expectedValid: true,
			},
			{ label: "empty compat object", input: makeDoc([makeValidPreset({ compat: {} })]), expectedValid: true },
			{ label: "empty presets list", input: makeDoc([]), expectedValid: true },

			// Top-level rejections
			{ label: "null document", input: null, expectedValid: false },
			{ label: "array document", input: [], expectedValid: false },
			{ label: "wrong schemaVersion", input: makeDoc([], { schemaVersion: "2.0.0" }), expectedValid: false },
			{ label: "bad revision", input: makeDoc([], { revision: "2026-12-01" }), expectedValid: false },
			{ label: "unknown top-level key", input: makeDoc([], { extra: true }), expectedValid: false },
			{ label: "sparse presets array", input: makeDoc(sparsePresets), expectedValid: false },
			{
				label: "duplicate provider/id preset",
				input: makeDoc([
					makeValidPreset({ id: "dup", provider: "p" }),
					makeValidPreset({ id: "dup", provider: "p" }),
				]),
				expectedValid: false,
			},

			// Preset field & strictness rejections
			{ label: "unknown preset key", input: makeDoc([makeValidPreset({ unknownField: 1 })]), expectedValid: false },
			{
				label: "unknown preset key with undefined value",
				input: makeDoc([makeValidPreset({ unknownField: undefined })]),
				expectedValid: false,
			},
			{ label: "inherited extra key on preset", input: makeDoc([inheritedExtraPreset]), expectedValid: false },
			{ label: "id with whitespace", input: makeDoc([makeValidPreset({ id: "bad id" })]), expectedValid: false },
			{
				label: "id with Unicode format char",
				input: makeDoc([makeValidPreset({ id: "bad\u200bid" })]),
				expectedValid: false,
			},
			{
				label: "id too long (193)",
				input: makeDoc([makeValidPreset({ id: "a".repeat(193) })]),
				expectedValid: false,
			},
			{
				label: "provider uppercase",
				input: makeDoc([makeValidPreset({ provider: "OpenAI" })]),
				expectedValid: false,
			},
			{
				label: "name with control char",
				input: makeDoc([makeValidPreset({ name: "Bad\u0007Name" })]),
				expectedValid: false,
			},
			{
				label: "name with Cf char",
				input: makeDoc([makeValidPreset({ name: "Bad\u200bName" })]),
				expectedValid: false,
			},
			{ label: "api invalid pattern", input: makeDoc([makeValidPreset({ api: "-bad" })]), expectedValid: false },
			{
				label: "reasoning not boolean",
				input: makeDoc([makeValidPreset({ reasoning: "true" })]),
				expectedValid: false,
			},
			{ label: "empty input modalities", input: makeDoc([makeValidPreset({ input: [] })]), expectedValid: false },
			{
				label: "duplicate input modalities",
				input: makeDoc([makeValidPreset({ input: ["text", "text"] })]),
				expectedValid: false,
			},
			{
				label: "sparse input modalities",
				input: makeDoc([makeValidPreset({ input: sparseInput })]),
				expectedValid: false,
			},
			{
				label: "invalid output modality",
				input: makeDoc([makeValidPreset({ output: ["audio"] })]),
				expectedValid: false,
			},
			{
				label: "negative cost",
				input: makeDoc([makeValidPreset({ cost: { input: -0.1, output: 1, cacheRead: 0, cacheWrite: 0 } })]),
				expectedValid: false,
			},
			{
				label: "infinite cost",
				input: makeDoc([makeValidPreset({ cost: { input: Infinity, output: 1, cacheRead: 0, cacheWrite: 0 } })]),
				expectedValid: false,
			},
			{
				label: "extra cost key",
				input: makeDoc([makeValidPreset({ cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, extra: 1 } })]),
				expectedValid: false,
			},
			{ label: "contextWindow zero", input: makeDoc([makeValidPreset({ contextWindow: 0 })]), expectedValid: false },
			{
				label: "contextWindow unsafe int (2**53)",
				input: makeDoc([makeValidPreset({ contextWindow: 2 ** 53 })]),
				expectedValid: false,
			},
			{ label: "maxTokens float", input: makeDoc([makeValidPreset({ maxTokens: 100.5 })]), expectedValid: false },
			{
				label: "compat unknown field",
				input: makeDoc([makeValidPreset({ compat: { extra: true } })]),
				expectedValid: false,
			},
			{
				label: "compat wrong maxTokensField",
				input: makeDoc([makeValidPreset({ compat: { maxTokensField: "max_completion_tokens" } })]),
				expectedValid: false,
			},
			{
				label: "compat empty reasoningEffortMap",
				input: makeDoc([makeValidPreset({ compat: { reasoningEffortMap: {} } })]),
				expectedValid: false,
			},
			{
				label: "compat invalid reasoningEffortMap key",
				input: makeDoc([makeValidPreset({ compat: { reasoningEffortMap: { turbo: "high" } } })]),
				expectedValid: false,
			},
			{
				label: "compat invalid reasoningEffortMap value",
				input: makeDoc([makeValidPreset({ compat: { reasoningEffortMap: { low: "turbo" } } })]),
				expectedValid: false,
			},
			{
				label: "thinking missing maxLevel",
				input: makeDoc([makeValidPreset({ thinking: { mode: "effort", minLevel: "low" } })]),
				expectedValid: false,
			},
			{
				label: "thinking minLevel > maxLevel",
				input: makeDoc([makeValidPreset({ thinking: { mode: "effort", minLevel: "high", maxLevel: "low" } })]),
				expectedValid: false,
			},
			{
				label: "thinking levels missing minLevel",
				input: makeDoc([
					makeValidPreset({
						thinking: { mode: "effort", minLevel: "low", maxLevel: "high", levels: ["medium", "high"] },
					}),
				]),
				expectedValid: false,
			},
			{
				label: "thinking levels missing maxLevel",
				input: makeDoc([
					makeValidPreset({
						thinking: { mode: "effort", minLevel: "low", maxLevel: "high", levels: ["low", "medium"] },
					}),
				]),
				expectedValid: false,
			},
			{
				label: "thinking duplicate levels",
				input: makeDoc([
					makeValidPreset({
						thinking: { mode: "effort", minLevel: "low", maxLevel: "high", levels: ["low", "low", "high"] },
					}),
				]),
				expectedValid: false,
			},
			{
				label: "thinking level outside min..max",
				input: makeDoc([
					makeValidPreset({
						thinking: { mode: "effort", minLevel: "low", maxLevel: "high", levels: ["minimal", "low", "high"] },
					}),
				]),
				expectedValid: false,
			},
			{
				label: "thinking defaultLevel not in sparse levels gap",
				input: makeDoc([
					makeValidPreset({
						thinking: {
							mode: "effort",
							minLevel: "low",
							maxLevel: "high",
							defaultLevel: "medium",
							levels: ["low", "high"],
						},
					}),
				]),
				expectedValid: false,
			},
			{
				label: "thinking sparse levels array",
				input: makeDoc([
					makeValidPreset({
						thinking: { mode: "effort", minLevel: "low", maxLevel: "high", levels: sparseLevels },
					}),
				]),
				expectedValid: false,
			},
			{
				label: "thinking defaultLevel out of range without levels",
				input: makeDoc([
					makeValidPreset({
						thinking: { mode: "effort", minLevel: "medium", maxLevel: "high", defaultLevel: "low" },
					}),
				]),
				expectedValid: false,
			},
			{
				label: "longContextPricing non-positive threshold",
				input: makeDoc([
					makeValidPreset({
						longContextPricing: { threshold: 0, cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
					}),
				]),
				expectedValid: false,
			},
			{
				label: "longContextPricing extra key",
				input: makeDoc([
					makeValidPreset({
						longContextPricing: {
							threshold: 100_000,
							cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
							extra: 1,
						},
					}),
				]),
				expectedValid: false,
			},
			{
				label: "applyPatchToolType invalid literal",
				input: makeDoc([makeValidPreset({ applyPatchToolType: "json" })]),
				expectedValid: false,
			},
			{
				label: "preferWebsockets not boolean",
				input: makeDoc([makeValidPreset({ preferWebsockets: 1 })]),
				expectedValid: false,
			},
			{
				label: "premiumMultiplier negative",
				input: makeDoc([makeValidPreset({ premiumMultiplier: -1 })]),
				expectedValid: false,
			},
			{ label: "priority negative", input: makeDoc([makeValidPreset({ priority: -1 })]), expectedValid: false },
			{ label: "priority float", input: makeDoc([makeValidPreset({ priority: 1.5 })]), expectedValid: false },
			{
				label: "contextPromotionTarget missing slash",
				input: makeDoc([makeValidPreset({ contextPromotionTarget: "gpt-5.5" })]),
				expectedValid: false,
			},
		];

		for (const { label, input, expectedValid } of cases) {
			const fastOk = validateModelPresetRegistryPresets(input) !== undefined;
			const zodOk = ModelPresetRegistryPresetsSchema.safeParse(input).success;
			expect(zodOk, `zod expectation mismatch for: ${label}`).toBe(expectedValid);
			expect(fastOk, `fast validator parity mismatch for: ${label}`).toBe(zodOk);
		}
	});

	test("rejects own __proto__ keys fail-closed and validates retained preset arrays", () => {
		const protoDoc = JSON.parse(
			`{"schemaVersion":"1.0.0","revision":"20261201","presets":[${JSON.stringify(makeValidPreset())}],"__proto__":{}}`,
		);
		expect(validateModelPresetRegistryPresets(protoDoc)).toBeUndefined();

		const protoPreset = JSON.parse(`${JSON.stringify(makeValidPreset()).slice(0, -1)},"__proto__":{}}`);
		expect(validateModelPresetRegistryPresets(makeDoc([protoPreset]))).toBeUndefined();
		expect(validateRegistryPresetArray([protoPreset])).toBeUndefined();

		// Retained preset array allows duplicate provider/id rows (matching z.array(RegistryPresetSchema).max(100_000))
		// while still enforcing strict row validation and sparse-array rejection.
		const retained = [makeValidPreset(), makeValidPreset()];
		expect(validateRegistryPresetArray(retained)).toEqual(
			z.array(ModelPresetRegistryPresetsSchema.shape.presets.element).max(100_000).parse(retained),
		);
		expect(validateRegistryPresetArray([makeValidPreset({ extraKey: true })])).toBeUndefined();
		expect(validateRegistryPresetArray(new Array(1))).toBeUndefined();
		expect(validateRegistryPresetArray("not-an-array")).toBeUndefined();

		// Sanity-check Zod array schema agrees on valid retained array.
		expect(
			z.array(ModelPresetRegistryPresetsSchema.shape.presets.element).max(100_000).safeParse(retained).success,
		).toBe(true);
	});
});
