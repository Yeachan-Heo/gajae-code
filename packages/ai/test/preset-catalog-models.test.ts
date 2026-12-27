import { describe, expect, test } from "bun:test";
import { isRetiredModelKey } from "../src/model-retirements";
import { Effort, getSupportedEfforts } from "../src/model-thinking";
import type { GeneratedProvider } from "../src/models";
import { getBundledModel, getBundledModels, getBundledProviders } from "../src/models";
import modelsJson from "../src/models.json" with { type: "json" };
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "../src/provider-models/descriptors";

function gemini37SiblingId(modelId: string): string {
	return modelId.replaceAll("gemini-3.6-flash", "gemini-3.7-flash").replaceAll("gemini-3-6-flash", "gemini-3-7-flash");
}

describe("preset catalog model entries", () => {
	test("bundles Astra and Fable 5.1 with the thinking ladders used by model profiles", () => {
		const astra = getBundledModel("openai-codex", "gpt-6-astra");
		expect(astra).toMatchObject({
			id: "gpt-6-astra",
			name: "GPT-6 Astra",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
		});
		expect(astra.thinking).toEqual({ mode: "effort", minLevel: Effort.Low, maxLevel: Effort.Max });
		expect(getSupportedEfforts(astra)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);

		const fable = getBundledModel("anthropic", "claude-fable-5-1");
		expect(fable).toMatchObject({
			id: "claude-fable-5-1",
			name: "Anthropic Fable 5.1",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
		});
		expect(fable.thinking).toEqual({
			mode: "anthropic-adaptive",
			minLevel: Effort.Minimal,
			maxLevel: Effort.XHigh,
		});
		expect(getSupportedEfforts(fable)).toEqual([
			Effort.Minimal,
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
		]);
	});

	test("bundles GPT-6.2 Astra and Sol with the thinking ladders used by model profiles", () => {
		for (const [id, name] of [
			["gpt-6.2-astra", "GPT-6.2 Astra"],
			["gpt-6.2-sol", "GPT-6.2 Sol"],
		] as const) {
			const model = getBundledModel("openai-codex", id);
			expect(model).toMatchObject({
				id,
				name,
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_050_000,
				maxTokens: 128_000,
			});
			expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
		}
	});

	test("bundles GPT-6.3 Astra only on verified base-model routes with low through max and first-party persistent support", () => {
		const baseEfforts = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
		for (const [provider, id, supportsPersistent] of [
			["openai", "gpt-6.3-astra", true],
			["openai-codex", "gpt-6.3-astra", true],
			["opencode-zen", "gpt-6.3-astra", false],
			["openrouter", "openai/gpt-6.3-astra", false],
			["kilo", "openai/gpt-6.3-astra", false],
			["vercel-ai-gateway", "openai/gpt-6.3-astra", false],
			["cloudflare-ai-gateway", "openai/gpt-6.3-astra", false],
		] as const) {
			const model = getBundledModel(provider, id);
			expect(model).toMatchObject({
				reasoning: true,
				input:
					provider === "openai" || provider === "openai-codex" ? ["text", "image", "audio"] : ["text", "image"],
				contextWindow: 1_050_000,
				maxTokens: 128_000,
			});
			expect(getSupportedEfforts(model)).toEqual(
				supportsPersistent ? [...baseEfforts, Effort.Persistent] : baseEfforts,
			);
			expect(model.compat).not.toHaveProperty("supportsUltrafastTier", true);
		}
		for (const models of Object.values(modelsJson)) {
			const ids = Object.keys(models).filter(id => id.includes("gpt-6.3"));
			expect(ids.every(id => id === "gpt-6.3-astra" || id === "openai/gpt-6.3-astra")).toBe(true);
		}
	});

	test("bundles Claude Fable 5.2 as a first-party Anthropic model with published pricing", () => {
		const fable = getBundledModel("anthropic", "claude-fable-5-2");
		expect(fable).toMatchObject({
			id: "claude-fable-5-2",
			name: "Anthropic Fable 5.2",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			compat: { toolChoiceSupport: "auto" },
		});
		expect(fable.cost).toEqual({ input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 });
		expect(getSupportedEfforts(fable)).toEqual([
			Effort.Minimal,
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
			Effort.Max,
		]);
	});

	test("bundles Claude Opus 5.6 and Sonnet 5.6 with documented limits, pricing, and adaptive thinking", () => {
		const cases = [
			{
				id: "claude-opus-5-6",
				name: "Anthropic Opus 5.6",
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
				bedrockMaxLevel: Effort.Max,
			},
			{
				id: "claude-sonnet-5-6",
				name: "Anthropic Sonnet 5.6",
				cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
				bedrockMaxLevel: Effort.High,
			},
		] as const;

		for (const entry of cases) {
			const model = getBundledModel("anthropic", entry.id);
			expect(model).toMatchObject({
				id: entry.id,
				name: entry.name,
				api: "anthropic-messages",
				provider: "anthropic",
				baseUrl: "https://api.anthropic.com",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			});
			expect(model.cost).toEqual(entry.cost);
			expect(model.thinking).toEqual({
				mode: "anthropic-adaptive",
				minLevel: Effort.Minimal,
				maxLevel: Effort.Max,
				defaultLevel: Effort.Medium,
			});
			expect(getSupportedEfforts(model)).toEqual([
				Effort.Minimal,
				Effort.Low,
				Effort.Medium,
				Effort.High,
				Effort.XHigh,
				Effort.Max,
			]);

			const bedrock = getBundledModel("amazon-bedrock", `global.anthropic.${entry.id}`);
			expect(bedrock).toMatchObject({
				id: `global.anthropic.${entry.id}`,
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			});
			expect(bedrock.cost).toEqual(entry.cost);
			expect(bedrock.thinking).toMatchObject({
				mode: "anthropic-adaptive",
				minLevel: Effort.Minimal,
				maxLevel: entry.bedrockMaxLevel,
				defaultLevel: Effort.Medium,
			});
			// Only the documented Bedrock global inference profile is bundled.
			expect(getBundledModel("amazon-bedrock", `anthropic.${entry.id}`)).toBeUndefined();
			expect(getBundledModel("amazon-bedrock", `us.anthropic.${entry.id}`)).toBeUndefined();
		}
	});

	test("bundles Kilo Ox Alpha with its reviewed capability contract", () => {
		const model = getBundledModel("kilo", "stealth/ox-alpha");

		expect(model.id).toBe("stealth/ox-alpha");
		expect(model.provider).toBe("kilo");
		expect(model.name).toBe("Ox Alpha");
		expect(model.reasoning).toBe(true);
		expect(model.input).toEqual(["text", "image"]);
		expect(model.contextWindow).toBe(1_048_576);
		expect(model.maxTokens).toBe(131_072);
		expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(model.thinking).toEqual({
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			defaultLevel: Effort.Max,
			levels: [Effort.Low, Effort.High, Effort.Max],
		});
	});

	test("keeps Groq compound systems reasoning-control free", () => {
		for (const id of ["groq/compound", "groq/compound-mini"] as const) {
			const model = getBundledModel("groq", id);
			expect(model.reasoning).toBe(false);
			expect(model.thinking).toBeUndefined();
		}
	});

	test("bundles kimi-code/kimi-k2.7-code", () => {
		const model = getBundledModel("kimi-code", "kimi-k2.7-code");

		expect(model.id).toBe("kimi-k2.7-code");
		expect(model.provider).toBe("kimi-code");
		expect(model.name).toBe("Kimi K2.7 Code");
		expect(model.reasoning).toBe(true);
		expect(model.input).toContain("text");
		expect(model.thinking).toEqual({ mode: "effort", minLevel: Effort.Minimal, maxLevel: Effort.High });
	});

	test("bundles zai/glm-5.3 flagship", () => {
		const model = getBundledModel("zai", "glm-5.3");

		expect(model.id).toBe("glm-5.3");
		expect(model.provider).toBe("zai");
		expect(model.name).toBe("GLM-5.3");
		expect(model.reasoning).toBe(true);
		expect(model.input).toContain("text");
		expect(model.contextWindow).toBe(1_000_000);
		expect(model.maxTokens).toBe(131_072);
		expect(model.thinking).toEqual({
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			defaultLevel: Effort.Max,
			levels: [Effort.Low, Effort.High, Effort.Max],
		});
	});

	test("bundles zai/glm-5.3-flash with the canonical multimodal contract", () => {
		const model = getBundledModel("zai", "glm-5.3-flash");

		expect(model.api).toBe("anthropic-messages");
		expect(model.baseUrl).toBe("https://api.z.ai/api/anthropic");
		expect(model.reasoning).toBe(true);
		expect(model.input).toEqual(["text", "image"]);
		expect(model.contextWindow).toBe(1_000_000);
		expect(model.maxTokens).toBe(131_072);
		expect(model.thinking).toEqual({
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			defaultLevel: Effort.Max,
			levels: [Effort.Low, Effort.High, Effort.Max],
		});
	});

	test("bundles google/gemini-3.7-flash flagship", () => {
		const model = getBundledModel("google", "gemini-3.7-flash");

		expect(model.id).toBe("gemini-3.7-flash");
		expect(model.provider).toBe("google");
		expect(model.api).toBe("google-generative-ai");
		expect(model.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
		expect(model.name).toBe("Gemini 3.7 Flash");
		expect(model.reasoning).toBe(true);
		expect(model.input).toContain("image");
		expect(model.contextWindow).toBe(1_048_576);
		expect(model.maxTokens).toBe(65_536);
		expect(model.cost).toEqual({ input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 });
		expect(model.thinking).toEqual({ mode: "google-level", minLevel: Effort.Low, maxLevel: Effort.High });
	});

	test("mirrors every bundled Gemini 3.6 Flash selector onto 3.7", () => {
		const missing: string[] = [];
		const mismatched: string[] = [];

		for (const provider of getBundledProviders()) {
			const models = getBundledModels(provider as GeneratedProvider);
			for (const source of models) {
				if (!/gemini-3[.-]6-flash/.test(source.id)) continue;
				if (source.id.endsWith("-minimal")) continue;
				const siblingId = gemini37SiblingId(source.id);
				if (isRetiredModelKey(provider, siblingId)) continue;
				const sibling = getBundledModel(provider as GeneratedProvider, siblingId);
				if (!sibling) {
					missing.push(`${provider}/${siblingId}`);
					continue;
				}
				if (
					sibling.api !== source.api ||
					sibling.provider !== source.provider ||
					sibling.baseUrl !== source.baseUrl
				) {
					mismatched.push(`${provider}/${siblingId}`);
				}
			}
		}

		expect(missing).toEqual([]);
		expect(mismatched).toEqual([]);
		expect(getBundledModel("cursor", "gemini-3.7-flash-minimal")).toBeUndefined();
	});

	test("pins google-level Gemini 3.7 Flash thinking to low/medium/high", () => {
		const selectors = [
			["google", "gemini-3.7-flash"],
			["opencode-zen", "gemini-3.7-flash"],
		] as const;

		for (const [provider, id] of selectors) {
			const model = getBundledModel(provider, id);
			expect(model, `${provider}/${id}`).toBeDefined();
			expect(model.thinking, `${provider}/${id}`).toEqual({
				mode: "google-level",
				minLevel: Effort.Low,
				maxLevel: Effort.High,
			});
		}
	});

	test("pins first-party MiniMax-M3 thinking in the bundled catalog source", () => {
		const sourceCatalog = modelsJson as Record<string, Record<string, { thinking?: unknown }>>;
		const selectors = [
			["minimax", "MiniMax-M3"],
			["minimax", "MiniMax-M3[1m]"],
			["minimax-cn", "MiniMax-M3"],
			["minimax-cn", "MiniMax-M3[1m]"],
			["minimax-code", "MiniMax-M3"],
			["minimax-code-cn", "MiniMax-M3"],
		] as const;

		for (const [provider, id] of selectors) {
			expect(sourceCatalog[provider]?.[id]?.thinking, `${provider}/${id}`).toEqual({
				mode: "effort",
				minLevel: Effort.High,
				maxLevel: Effort.High,
			});
		}
	});

	test("bundles minimax-code/MiniMax-M3 canonical id (issue #3896)", () => {
		const model = getBundledModel("minimax-code", "MiniMax-M3");

		expect(model.id).toBe("MiniMax-M3");
		expect(model.provider).toBe("minimax-code");
		expect(model.name).toBe("MiniMax-M3");
		expect(model.reasoning).toBe(true);
		expect(model.contextWindow).toBe(1_000_000);
		expect(model.maxTokens).toBe(512_000);
		expect(model.thinking).toEqual({ mode: "effort", minLevel: Effort.High, maxLevel: Effort.High });
	});

	// #830
	test("uses Sonnet 5 as the first-class Anthropic default while preserving older Sonnet entries", () => {
		const descriptor = PROVIDER_DESCRIPTORS.find(item => item.providerId === "anthropic");
		expect(descriptor).toBeDefined();
		expect(descriptor?.defaultModel).toBe("claude-sonnet-5");
		expect(DEFAULT_MODEL_PER_PROVIDER.anthropic).toBe("claude-sonnet-5");

		const sonnet5 = getBundledModel("anthropic", "claude-sonnet-5");
		const sonnet46 = getBundledModel("anthropic", "claude-sonnet-4-6");
		expect(sonnet5?.api).toBe("anthropic-messages");
		expect(sonnet5?.reasoning).toBe(true);
		expect(sonnet46?.api).toBe("anthropic-messages");
	});
});
