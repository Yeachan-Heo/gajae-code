import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Effort, refreshModelThinking } from "../src/model-thinking";
import { type GeneratedProvider, getBundledModel, getBundledModels, getBundledProviders } from "../src/models";
import { resolveOpenAICompat, resolveOpenAIReasoningControl } from "../src/openai-completions-compat";
import type { Model } from "../src/types";

function makeOpenAIModel(overrides: Partial<Model<"openai-completions">> = {}): Model<"openai-completions"> {
	return {
		id: "test-model",
		name: "Test Model",
		api: "openai-completions",
		provider: "custom",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	};
}

describe("bundled catalog single-pass hydration", () => {
	test("hydrates each bundled provider in one policy batch without redundant enrichModelThinking", () => {
		const modelsUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/models.ts")).href;
		const thinkingUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/model-thinking.ts")).href;
		const script = `
import { spyOn } from "bun:test";
import * as thinking from ${JSON.stringify(thinkingUrl)};
const enrichSpy = spyOn(thinking, "enrichModelThinking");
const policySpy = spyOn(thinking, "applyGeneratedModelPolicies");
const { getBundledProviders, getBundledModels } = await import(${JSON.stringify(modelsUrl)});
const providers = getBundledProviders();
let totalModels = 0;
let reasoningModels = 0;
for (const provider of providers) {
	const models = getBundledModels(provider);
	totalModels += models.length;
	for (const model of models) {
		if (model.thinking) reasoningModels += 1;
	}
}
console.log(JSON.stringify({
	providers: providers.length,
	totalModels,
	reasoningModels,
	enrichCalls: enrichSpy.mock.calls.length,
	policyBatchCalls: policySpy.mock.calls.length,
}));
`;
		const proc = Bun.spawnSync({
			cmd: [process.execPath, "-e", script],
			cwd: path.resolve(import.meta.dir, "../../.."),
			env: { HOME: Bun.env.HOME ?? "", PATH: Bun.env.PATH ?? "" },
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(proc.exitCode).toBe(0);
		const result = JSON.parse(new TextDecoder().decode(proc.stdout).trim()) as {
			providers: number;
			totalModels: number;
			reasoningModels: number;
			enrichCalls: number;
			policyBatchCalls: number;
		};
		expect(result.providers).toBeGreaterThan(0);
		expect(result.totalModels).toBeGreaterThan(1000);
		expect(result.reasoningModels).toBeGreaterThan(500);
		expect(result.enrichCalls).toBe(0);
		// At most one applyGeneratedModelPolicies call per provider instead of one per model.
		expect(result.policyBatchCalls).toBeLessThanOrEqual(result.providers);
	});

	test("resolveOpenAIReasoningControl matches resolveOpenAICompat across every bundled openai-completions model", () => {
		let checked = 0;
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider as GeneratedProvider)) {
				if (model.api !== "openai-completions") continue;
				const completionsModel = model as Model<"openai-completions">;
				const full = resolveOpenAICompat(completionsModel);
				const fast = resolveOpenAIReasoningControl(completionsModel);
				expect(fast).toEqual({
					thinkingFormat: full.thinkingFormat,
					supportsReasoningEffort: full.supportsReasoningEffort,
				});
				checked += 1;
			}
		}
		expect(checked).toBeGreaterThan(1000);
	});

	test("resolveOpenAIReasoningControl matches resolveOpenAICompat across edge-case hosts, overrides, and >256 URLs", () => {
		const cases: Array<{ model: Model<"openai-completions">; resolvedBaseUrl?: string }> = [
			{ model: makeOpenAIModel({ provider: "openai", baseUrl: "" }) },
			{ model: makeOpenAIModel({ provider: "azure-openai", baseUrl: "" }) },
			{ model: makeOpenAIModel({ provider: "custom", baseUrl: "" }) },
			{ model: makeOpenAIModel({ provider: "custom", baseUrl: "not-a-valid-url" }) },
			{ model: makeOpenAIModel({ provider: "custom", baseUrl: "https://untrusted.example.invalid/v1" }) },
			{ model: makeOpenAIModel({ provider: "zai", baseUrl: "https://api.z.ai/v1", id: "glm-5" }) },
			{
				model: makeOpenAIModel({
					provider: "openrouter",
					baseUrl: "https://openrouter.ai/api/v1",
					id: "x-ai/grok-4",
				}),
			},
			{ model: makeOpenAIModel({ provider: "moonshot", baseUrl: "https://api.moonshot.ai/v1", id: "kimi-k2.5" }) },
			{ model: makeOpenAIModel({ provider: "moonshot", baseUrl: "https://api.kimi.com/v1", id: "other-model" }) },
			{
				model: makeOpenAIModel({
					provider: "alibaba",
					baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
					id: "qwen3-max",
				}),
			},
			{
				model: makeOpenAIModel({
					provider: "alibaba",
					baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
					id: "deepseek-r1",
				}),
			},
			{ model: makeOpenAIModel({ provider: "xai", baseUrl: "https://api.x.ai/v1", id: "grok-4.5" }) },
			{ model: makeOpenAIModel({ provider: "xai", baseUrl: "https://api.x.ai/v1", id: "grok-3" }) },
			{
				model: makeOpenAIModel({ provider: "xai", baseUrl: "https://proxy.example.invalid/v1", id: "grok-4.5" }),
				resolvedBaseUrl: "https://api.x.ai/v1",
			},
			{
				model: makeOpenAIModel({
					provider: "custom",
					baseUrl: "https://untrusted.example.invalid/v1",
					compat: { supportsReasoningEffort: true },
				}),
			},
			{
				model: makeOpenAIModel({
					provider: "openrouter",
					baseUrl: "https://openrouter.ai/api/v1",
					compat: { supportsReasoningEffort: false, thinkingFormat: "qwen" },
				}),
			},
			{
				model: makeOpenAIModel({
					provider: "openai",
					baseUrl: "https://api.openai.com/v1",
					compat: { thinkingFormat: "zai" },
				}),
			},
		];

		// Also exercise >256 unique hostnames to confirm bounded cache overflow stays exact.
		for (let i = 0; i < 280; i++) {
			cases.push({
				model: makeOpenAIModel({
					provider: "custom",
					baseUrl:
						i % 2 === 0
							? `https://tenant-${i}.openrouter.ai/v1`
							: `https://tenant-${i}.untrusted.example.invalid/v1`,
					id: `model-${i}`,
				}),
			});
		}

		for (const { model, resolvedBaseUrl } of cases) {
			const full = resolveOpenAICompat(model, resolvedBaseUrl);
			const fast = resolveOpenAIReasoningControl(model, resolvedBaseUrl);
			expect(fast).toEqual({
				thinkingFormat: full.thinkingFormat,
				supportsReasoningEffort: full.supportsReasoningEffort,
			});
		}
	});

	test("refreshModelThinking returns a detached copy even when thinking metadata is unchanged", () => {
		const miniMax = getBundledModel("minimax", "MiniMax-M3");
		const originalMiniMaxName = miniMax.name;
		const originalMiniMaxMaxLevel = miniMax.thinking?.maxLevel;
		const refreshedMiniMax = refreshModelThinking(miniMax);
		expect(refreshedMiniMax).not.toBe(miniMax);
		refreshedMiniMax.name = "Mutated MiniMax";
		if (refreshedMiniMax.thinking) {
			refreshedMiniMax.thinking.maxLevel = Effort.Minimal;
		}
		expect(getBundledModel("minimax", "MiniMax-M3").name).toBe(originalMiniMaxName);
		expect(getBundledModel("minimax", "MiniMax-M3").thinking?.maxLevel).toBe(originalMiniMaxMaxLevel);

		const gpt5 = getBundledModel("openai", "gpt-5");
		const originalGpt5Name = gpt5.name;
		const refreshedGpt5 = refreshModelThinking(gpt5);
		expect(refreshedGpt5).not.toBe(gpt5);
		refreshedGpt5.name = "Mutated GPT-5";
		expect(getBundledModel("openai", "gpt-5").name).toBe(originalGpt5Name);

		const nonReasoning = getBundledModel("openai", "gpt-4o-mini");
		const originalNonReasoningName = nonReasoning.name;
		const refreshedNonReasoning = refreshModelThinking(nonReasoning);
		expect(refreshedNonReasoning).not.toBe(nonReasoning);
		refreshedNonReasoning.name = "Mutated 4o-mini";
		expect(getBundledModel("openai", "gpt-4o-mini").name).toBe(originalNonReasoningName);
	});
});
