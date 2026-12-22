import { describe, expect, test } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core/thinking";
import { Effort, getBundledModel, type Model } from "@gajae-code/ai";
import {
	expandRoleAlias,
	findInitialModel,
	managedCursorFallbackUnavailableReason,
	parseModelPattern,
	parseModelString,
	resolveAgentModelPatterns,
	resolveCliModel,
	resolveModelChainWithAuth,
	resolveModelFromString,
	resolveModelOverride,
	resolveModelRoleValue,
	resolveModelScope,
	resolveSelector,
} from "@gajae-code/coding-agent/config/model-resolver";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { modelSupportsThinkingOff, resolveThinkingLevelForModel } from "../src/thinking";

test("rejects Cursor transports from retryable managed fallback chains at resolution", () => {
	const cursor = { ...mockModels[0], api: "cursor-agent", provider: "cursor" } as Model;
	expect(managedCursorFallbackUnavailableReason(cursor, "cursor/claude-4-sonnet")).toBe(
		"Cursor model cursor/claude-4-sonnet requires provider-side tool execution and cannot be used in a retryable fallback chain",
	);
	expect(managedCursorFallbackUnavailableReason(mockModels[0], "anthropic/claude-sonnet-4-5")).toBeUndefined();
});

test("skips a Cursor chain head during managed auth-aware resolution", async () => {
	const cursor = { ...mockModels[0], api: "cursor-agent", provider: "cursor" } as Model;
	const resolution = await resolveModelChainWithAuth(
		["cursor/claude-sonnet-4-5", "openai/gpt-4o"],
		{
			getAvailable: () => [cursor, mockModels[1]],
			getApiKey: async () => "key",
			isSelectorCircuitOpen: () => false,
		} as never,
		undefined,
		undefined,
		{ managedFallback: true },
	);
	expect(resolution.model).toBe(mockModels[1]);
	expect(resolution.activeIndex).toBe(1);
	expect(resolution.skips[0]?.reason).toContain("cannot be used in a retryable fallback chain");
});

test("does not skip a Cursor single-entry selection when managed fallback is requested", async () => {
	const cursor = { ...mockModels[0], api: "cursor-agent", provider: "cursor" } as Model;
	const resolution = await resolveModelChainWithAuth(
		["cursor/claude-sonnet-4-5"],
		{ getAvailable: () => [cursor], getApiKey: async () => "key" } as never,
		undefined,
		undefined,
		{ managedFallback: true },
	);
	expect(resolution.model).toBe(cursor);
	expect(resolution.activeIndex).toBe(0);
	expect(resolution.skips).toEqual([]);
});

test("skips an unavailable credential without probing another account, but accepts an explicit fallback", async () => {
	const calls: string[] = [];
	const registry = {
		getAvailable: () => [mockModels[0], mockModels[1]],
		getApiKey: async (model: Model) => {
			calls.push(model.provider);
			return "key";
		},
		isSelectorCircuitOpen: () => false,
	} as never;
	const options = { managedFallback: true, isCredentialUnavailable: (provider: string) => provider === "anthropic" };
	const resolution = await resolveModelChainWithAuth(
		["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
		registry,
		undefined,
		"resumed-session",
		options,
	);
	expect(resolution.model).toBe(mockModels[1]);
	expect(resolution.skips).toEqual([{ selector: "anthropic/claude-sonnet-4-5", reason: "credential_unavailable" }]);
	expect(calls).toEqual(["openai"]);

	const unresolved = await resolveModelChainWithAuth(
		["anthropic/claude-sonnet-4-5"],
		registry,
		undefined,
		"resumed-session",
		options,
	);
	expect(unresolved.model).toBeUndefined();
	expect(calls).toEqual(["openai"]);

	const available = await resolveModelChainWithAuth(["anthropic/claude-sonnet-4-5"], registry);
	expect(available.model).toBe(mockModels[0]);
	expect(calls).toEqual(["openai", "anthropic"]);
});

test("continues an explicit chain when an OAuth lookup invalidates its pin", async () => {
	let unavailable = false;
	const calls: string[] = [];
	const registry = {
		getAvailable: () => [mockModels[0], mockModels[1]],
		getApiKey: async (candidate: Model) => {
			calls.push(candidate.provider);
			if (candidate.provider === "anthropic") {
				unavailable = true;
				throw new Error("Selected credential for anthropic (id:13) is unavailable");
			}
			return "key";
		},
		isSelectorCircuitOpen: () => false,
	} as never;
	const resolution = await resolveModelChainWithAuth(
		["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
		registry,
		undefined,
		"resumed-session",
		{ isCredentialUnavailable: provider => provider === "anthropic" && unavailable },
	);
	expect(resolution.model).toBe(mockModels[1]);
	expect(resolution.skips).toEqual([{ selector: "anthropic/claude-sonnet-4-5", reason: "credential_unavailable" }]);
	expect(calls).toEqual(["anthropic", "openai"]);
});

test("propagates lookup failures that did not invalidate a pin", async () => {
	const failure = new Error("OAuth broker failed");
	await expect(
		resolveModelChainWithAuth(
			["anthropic/claude-sonnet-4-5"],
			{
				getAvailable: () => [mockModels[0]],
				getApiKey: async () => {
					throw failure;
				},
			} as never,
			undefined,
			"resumed-session",
			{ isCredentialUnavailable: () => false },
		),
	).rejects.toBe(failure);
});

test("uses provider credential session separately from canonical stickiness", async () => {
	const alpha = { ...mockModels[1], provider: "alpha", id: "org/shared-model" } as Model;
	const beta = { ...mockModels[1], provider: "beta", id: "org/shared-model" } as Model;
	let observedCredentialSessionId: string | undefined;
	const resolution = await resolveModelChainWithAuth(
		["shared-model"],
		{
			getAvailable: () => [alpha, beta],
			lookupAliasExists: () => true,
			resolveModelByLookupAlias: (
				_alias: string,
				options?: { credentialSessionId?: string; candidates?: readonly Model[] },
			) => {
				observedCredentialSessionId = options?.credentialSessionId;
				return options?.credentialSessionId === "provider-session" ? beta : alpha;
			},
			getApiKey: async () => "key",
		} as never,
		undefined,
		"provider-session",
		{ canonicalSessionId: "logical-session", aliasIntent: "preset-equivalent" },
	);

	expect(observedCredentialSessionId).toBe("provider-session");
	expect(resolution.model).toBe(beta);
});

test("resolves preset aliases with credential context but without canonical mutation", async () => {
	const alpha = { ...mockModels[1], provider: "alpha", id: "shared-model" } as Model;
	const beta = { ...mockModels[1], provider: "beta", id: "vendor/shared-model" } as Model;
	let observedCanonicalSessionId: string | undefined;
	let observedCredentialSessionId: string | undefined;
	let observedApiKeySessionId: string | undefined;
	const resolution = await resolveModelChainWithAuth(
		["shared-model"],
		{
			getAvailable: () => [alpha, beta],
			lookupAliasExists: () => true,
			resolveModelByLookupAlias: (
				_alias: string,
				options?: { sessionId?: string; credentialSessionId?: string; candidates?: readonly Model[] },
			) => {
				observedCanonicalSessionId = options?.sessionId;
				observedCredentialSessionId = options?.credentialSessionId;
				return options?.candidates?.find(candidate => candidate === beta);
			},
			getApiKey: async (candidate: Model, sessionId?: string) => {
				observedApiKeySessionId = sessionId;
				return candidate === beta ? "key" : undefined;
			},
		} as never,
		undefined,
		"live-session",
		{
			managedFallback: true,
			aliasIntent: "preset-equivalent",
			canonicalSessionId: null,
			credentialSessionId: "live-session",
		},
	);

	expect(resolution.model).toBe(beta);
	expect(observedCanonicalSessionId).toBeUndefined();
	expect(observedCredentialSessionId).toBe("live-session");
	expect(observedApiKeySessionId).toBe("live-session");
});

test("retries an equivalent alias provider after the preferred candidate fails authentication", async () => {
	const alpha = { ...mockModels[1], provider: "alpha", id: "org/shared-model" } as Model;
	const beta = { ...mockModels[1], provider: "beta", id: "org/shared-model" } as Model;
	const cleared: string[] = [];
	const resolution = await resolveModelChainWithAuth(
		["shared-model"],
		{
			getAvailable: () => [alpha, beta],
			lookupAliasExists: () => true,
			resolveModelByLookupAlias: (
				_alias: string,
				options?: { credentialSessionId?: string; candidates?: readonly Model[] },
			) => options?.candidates?.[0],
			clearCanonicalVariant: (sessionId: string) => {
				cleared.push(sessionId);
				return true;
			},
			getApiKey: async (candidate: Model) => (candidate.provider === "beta" ? "key" : undefined),
		} as never,
		undefined,
		"provider-session",
		{ canonicalSessionId: "logical-session", aliasIntent: "preset-equivalent" },
	);

	expect(resolution.model).toBe(beta);
	expect(resolution.activeIndex).toBe(0);
	expect(resolution.skips).toEqual([{ selector: "shared-model", reason: "unauthenticated" }]);
	expect(cleared).toEqual(["logical-session"]);
});

test("retries colon-bearing equivalent aliases without treating route text as thinking", async () => {
	const alpha = { ...mockModels[1], provider: "alpha", id: "org/shared:exacto" } as Model;
	const beta = { ...mockModels[1], provider: "beta", id: "org/shared:exacto" } as Model;
	const observedAliases: string[] = [];
	const resolution = await resolveModelChainWithAuth(
		["shared:exacto"],
		{
			getAvailable: () => [alpha, beta],
			lookupAliasExists: (alias: string) => alias === "shared:exacto",
			resolveModelByLookupAlias: (alias: string, options?: { candidates?: readonly Model[] }) => {
				observedAliases.push(alias);
				return options?.candidates?.[0];
			},
			clearCanonicalVariant: () => true,
			getApiKey: async (candidate: Model) => (candidate.provider === "beta" ? "key" : undefined),
		} as never,
		undefined,
		"credential-session",
		{ canonicalSessionId: "canonical-session", aliasIntent: "preset-equivalent" },
	);

	expect(resolution.model).toBe(beta);
	expect(observedAliases).toEqual(["shared:exacto", "shared:exacto"]);
});

// Mock models for testing
const mockModels: Model<"anthropic-messages">[] = [
	{
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinking: {
			mode: "budget",
			minLevel: Effort.Minimal,
			maxLevel: Effort.High,
		},
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 8192,
	},
	{
		id: "gpt-4o",
		name: "GPT-4o",
		api: "anthropic-messages", // Using same type for simplicity
		provider: "openai",
		baseUrl: "https://api.openai.com",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
		contextWindow: 128000,
		maxTokens: 4096,
	},
];

// Mock OpenRouter models with colons in IDs
const mockOpenRouterModels: Model<"anthropic-messages">[] = [
	{
		id: "qwen/qwen3-coder:exacto",
		name: "Qwen3 Coder Exacto",
		api: "anthropic-messages",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		thinking: {
			mode: "budget",
			minLevel: Effort.Minimal,
			maxLevel: Effort.High,
		},
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
		contextWindow: 128000,
		maxTokens: 8192,
	},
	{
		id: "openai/gpt-4o:extended",
		name: "GPT-4o Extended",
		api: "anthropic-messages",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 5 },
		contextWindow: 128000,
		maxTokens: 4096,
	},
	{
		id: "z-ai/glm-4.7",
		name: "GLM 4.7",
		api: "anthropic-messages",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		thinking: {
			mode: "budget",
			minLevel: Effort.Minimal,
			maxLevel: Effort.High,
		},
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
		contextWindow: 128000,
		maxTokens: 8192,
	},
];

const mockProviderOverlapModels: Model<"anthropic-messages">[] = [
	{
		id: "kimi-k2.5",
		name: "Kimi K2.5",
		api: "anthropic-messages",
		provider: "kimi-code",
		baseUrl: "https://api.kimi.ai",
		reasoning: false,
		input: ["text"],
		cost: { input: 2, output: 6, cacheRead: 0.2, cacheWrite: 2 },
		contextWindow: 128000,
		maxTokens: 8192,
	},
	{
		id: "moonshotai/kimi-k2.5",
		name: "Kimi K2.5 (OpenRouter)",
		api: "anthropic-messages",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 2.2, output: 6.2, cacheRead: 0.22, cacheWrite: 2.2 },
		contextWindow: 128000,
		maxTokens: 8192,
	},
];

const mockCodexOverlapModels: Model<"anthropic-messages">[] = [
	{
		id: "gpt-5.3-codex",
		name: "GPT-5.3 Codex",
		api: "anthropic-messages",
		provider: "openai-codex",
		baseUrl: "https://api.openai.com",
		reasoning: true,
		thinking: {
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.XHigh,
		},
		input: ["text"],
		cost: { input: 1.5, output: 6, cacheRead: 0.15, cacheWrite: 1.5 },
		contextWindow: 200000,
		maxTokens: 8192,
	},
	{
		id: "gpt-5.3-codex-spark",
		name: "GPT-5.3 Codex Spark",
		api: "anthropic-messages",
		provider: "openai-codex",
		baseUrl: "https://api.openai.com",
		reasoning: true,
		thinking: {
			mode: "effort",
			minLevel: Effort.Low,
			maxLevel: Effort.XHigh,
		},
		input: ["text"],
		cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
		contextWindow: 200000,
		maxTokens: 8192,
	},
];

const canonicalVariantModels: Model<"anthropic-messages">[] = [
	{
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet 4.5",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinking: {
			mode: "budget",
			minLevel: Effort.Minimal,
			maxLevel: Effort.High,
		},
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 8192,
	},
	{
		id: "anthropic/claude-sonnet-4.5",
		name: "Claude Sonnet 4.5 (Copilot)",
		api: "anthropic-messages",
		provider: "github-copilot",
		baseUrl: "https://api.githubcopilot.com",
		reasoning: true,
		thinking: {
			mode: "budget",
			minLevel: Effort.Minimal,
			maxLevel: Effort.High,
		},
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 8192,
	},
];

const canonicalRegistry = {
	resolveCanonicalModel: (canonicalId: string, options?: { candidates?: Model<"anthropic-messages">[] }) => {
		if (canonicalId !== "claude-sonnet-4-5") return undefined;
		const candidates = options?.candidates ?? canonicalVariantModels;
		return (
			candidates.find(model => model.provider === "github-copilot") ??
			candidates.find(model => model.provider === "anthropic")
		);
	},
	getCanonicalVariants: (canonicalId: string, options?: { candidates?: Model<"anthropic-messages">[] }) => {
		if (canonicalId !== "claude-sonnet-4-5") return [];
		const candidates = options?.candidates ?? canonicalVariantModels;
		return candidates.map(model => ({
			canonicalId,
			selector: `${model.provider}/${model.id}`,
			model,
			source: model.id === canonicalId ? "bundled" : "heuristic",
		}));
	},
	getCanonicalId: () => "claude-sonnet-4-5",
	getAvailable: () => canonicalVariantModels,
} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

const allModels = [...mockModels, ...mockOpenRouterModels, ...mockProviderOverlapModels, ...mockCodexOverlapModels];

describe("parseModelPattern", () => {
	describe("simple patterns without colons", () => {
		test("exact match returns model with undefined thinking level", () => {
			const result = parseModelPattern("claude-sonnet-4-5", allModels);
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("partial match returns best model with undefined thinking level", () => {
			const result = parseModelPattern("sonnet", allModels);
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("no match returns undefined model and thinking level", () => {
			const result = parseModelPattern("nonexistent", allModels);
			expect(result.model).toBeUndefined();
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});
	});

	describe("patterns with valid thinking levels", () => {
		test("sonnet:high returns sonnet with high thinking level", () => {
			const result = parseModelPattern("sonnet:high", allModels);
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.thinkingLevel).toBe(Effort.High);
			expect(result.warning).toBeUndefined();
		});

		test("gpt-4o:medium returns gpt-4o with medium thinking level", () => {
			const result = parseModelPattern("gpt-4o:medium", allModels);
			expect(result.model?.id).toBe("gpt-4o");
			expect(result.thinkingLevel).toBe(Effort.Medium);
			expect(result.warning).toBeUndefined();
		});

		test("all valid thinking levels work", () => {
			const levels = [
				"off",
				Effort.Minimal,
				Effort.Low,
				Effort.Medium,
				Effort.High,
				Effort.XHigh,
				Effort.Max,
			] as const;
			for (const level of levels) {
				const result = parseModelPattern(`sonnet:${level}`, allModels);
				expect(result.model?.id).toBe("claude-sonnet-4-5");
				expect(result.thinkingLevel).toBe(level);
				expect(result.warning).toBeUndefined();
			}
		});
	});

	describe("patterns with invalid thinking levels", () => {
		test("sonnet:random returns sonnet with undefined thinking level and warning", () => {
			const result = parseModelPattern("sonnet:random", allModels);
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toContain("Invalid thinking level");
			expect(result.warning).toContain("random");
		});

		test("gpt-4o:invalid returns gpt-4o with undefined thinking level and warning", () => {
			const result = parseModelPattern("gpt-4o:invalid", allModels);
			expect(result.model?.id).toBe("gpt-4o");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toContain("Invalid thinking level");
		});
	});

	test("strict preset alias resolution rejects an invalid thinking suffix", () => {
		const candidate = mockModels[0];
		const result = parseModelPattern("claude-sonnet-4-5:ultra", [candidate], undefined, {
			allowInvalidThinkingSelectorFallback: false,
			aliasIntent: "preset-equivalent",
			modelRegistry: {
				lookupAliasExists: alias => alias === "claude-sonnet-4-5",
				resolveModelByLookupAlias: () => candidate,
			},
		});

		expect(result.model).toBeUndefined();
		expect(result.warning).toBeUndefined();
	});

	describe("OpenRouter models with colons in IDs", () => {
		test("qwen3-coder:exacto matches the model with undefined thinking level", () => {
			const result = parseModelPattern("qwen/qwen3-coder:exacto", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("openrouter/qwen/qwen3-coder:exacto matches with provider prefix", () => {
			const result = parseModelPattern("openrouter/qwen/qwen3-coder:exacto", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.model?.provider).toBe("openrouter");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("qwen3-coder:exacto:high matches model with high thinking level", () => {
			const result = parseModelPattern("qwen/qwen3-coder:exacto:high", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.thinkingLevel).toBe(Effort.High);
			expect(result.explicitThinkingLevel).toBe(true);
			expect(result.warning).toBeUndefined();
		});

		test("openrouter/qwen/qwen3-coder:exacto:high matches with provider and thinking level", () => {
			const result = parseModelPattern("openrouter/qwen/qwen3-coder:exacto:high", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.model?.provider).toBe("openrouter");
			expect(result.thinkingLevel).toBe(Effort.High);
			expect(result.explicitThinkingLevel).toBe(true);
			expect(result.warning).toBeUndefined();
		});

		test("gpt-4o:extended matches the extended model with undefined thinking level", () => {
			const result = parseModelPattern("openai/gpt-4o:extended", allModels);
			expect(result.model?.id).toBe("openai/gpt-4o:extended");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("supports OpenRouter route suffixes that are not present in the catalog", () => {
			const result = parseModelPattern("openrouter/z-ai/glm-4.7-20251222:nitro", allModels);
			expect(result.model?.provider).toBe("openrouter");
			expect(result.model?.id).toBe("z-ai/glm-4.7-20251222:nitro");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});

		test("supports OpenRouter route suffixes with an appended thinking level", () => {
			const result = parseModelPattern("openrouter/z-ai/glm-4.7-20251222:nitro:high", allModels);
			expect(result.model?.provider).toBe("openrouter");
			expect(result.model?.id).toBe("z-ai/glm-4.7-20251222:nitro");
			expect(result.thinkingLevel).toBe(Effort.High);
			expect(result.explicitThinkingLevel).toBe(true);
			expect(result.warning).toBeUndefined();
		});
	});

	describe("invalid thinking levels with OpenRouter models", () => {
		test("qwen3-coder:exacto:random returns model with undefined thinking level and warning", () => {
			const result = parseModelPattern("qwen/qwen3-coder:exacto:random", allModels);
			expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toContain("Invalid thinking level");
			expect(result.warning).toContain("random");
		});

		test("does not recursively consume multiple suffixes", () => {
			const result = parseModelPattern("qwen/qwen3-coder:exacto:high:random", allModels);
			expect(result.model).toBeUndefined();
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
			expect(result.warning).toBeUndefined();
		});
	});

	describe("edge cases", () => {
		test("empty pattern matches via partial matching", () => {
			// Empty string is included in all model IDs, so partial matching finds a match
			const result = parseModelPattern("", allModels);
			expect(result.model).not.toBeNull();
			expect(result.thinkingLevel).toBeUndefined();
			expect(result.explicitThinkingLevel).toBe(false);
		});

		test("pattern ending with colon treats empty suffix as invalid", () => {
			const result = parseModelPattern("sonnet:", allModels);
			// Empty string after colon is not a valid thinking level
			// So it tries to match "sonnet:" which won't match, then tries "sonnet"
			expect(result.model?.id).toBe("claude-sonnet-4-5");
			expect(result.warning).toContain("Invalid thinking level");
		});
	});

	describe("preference logic", () => {
		test("prefers most recently used model when multiple providers match", () => {
			const result = parseModelPattern("k2.5", allModels, {
				usageOrder: ["kimi-code/kimi-k2.5"],
			});
			expect(result.model?.provider).toBe("kimi-code");
		});

		test("falls back to deprioritizing openrouter when no usage data", () => {
			const result = parseModelPattern("k2.5", allModels, { usageOrder: [] });
			expect(result.model?.provider).toBe("kimi-code");
		});

		test("respects most recently used provider even if openrouter", () => {
			const result = parseModelPattern("k2.5", allModels, {
				usageOrder: ["openrouter/moonshotai/kimi-k2.5"],
			});
			expect(result.model?.provider).toBe("openrouter");
			expect(result.model?.id).toBe("moonshotai/kimi-k2.5");
		});
	});

	describe("canonical ids", () => {
		test("resolves an exact canonical id through the registry before bare-id matching", () => {
			const result = parseModelPattern("claude-sonnet-4-5", canonicalVariantModels, undefined, {
				modelRegistry: canonicalRegistry,
			});
			expect(result.model?.provider).toBe("github-copilot");
			expect(result.model?.id).toBe("anthropic/claude-sonnet-4.5");
		});

		test("forwards session identity for canonical resolution", () => {
			let sessionId: string | undefined;
			const result = resolveModelRoleValue("claude-sonnet-4-5", canonicalVariantModels, {
				modelRegistry: {
					resolveCanonicalModel: (_canonicalId, options) => {
						sessionId = options?.sessionId;
						return canonicalVariantModels[0];
					},
				},
				sessionId: "stable-session-id",
			});
			expect(result.model).toBe(canonicalVariantModels[0]);
			expect(sessionId).toBe("stable-session-id");
		});
	});
});

describe("resolveModelRoleValue", () => {
	test("resolves pi/<role>:<thinking> by expanding role alias before parsing thinking", () => {
		const settings = {
			getModelRole: (role: string) => (role === "default" ? "openrouter/qwen/qwen3-coder:exacto" : undefined),
		} as NonNullable<Parameters<typeof resolveModelRoleValue>[2]>["settings"];

		const result = resolveModelRoleValue("pi/default:high", allModels, { settings });

		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
		expect(result.thinkingLevel).toBe(Effort.High);
		expect(result.explicitThinkingLevel).toBe(true);
	});

	test("resolves pi/default through configured default role alias", () => {
		const settings = {
			getModelRole: (role: string) => (role === "default" ? "openrouter/qwen/qwen3-coder:exacto" : undefined),
		} as NonNullable<Parameters<typeof resolveModelRoleValue>[2]>["settings"];

		const result = resolveModelRoleValue("pi/default", allModels, { settings });

		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
		expect(result.thinkingLevel).toBeUndefined();
		expect(result.explicitThinkingLevel).toBe(false);
		expect(result.warning).toBeUndefined();
	});

	test("does not resolve exact codex role values to codex-spark via substring matching", () => {
		const providerQualified = resolveModelRoleValue("openai-codex/gpt-5.3-codex:xhigh", allModels);
		expect(providerQualified.model?.provider).toBe("openai-codex");
		expect(providerQualified.model?.id).toBe("gpt-5.3-codex");
		expect(providerQualified.thinkingLevel).toBe(Effort.XHigh);
		expect(providerQualified.explicitThinkingLevel).toBe(true);

		const idOnly = resolveModelRoleValue("gpt-5.3-codex:xhigh", allModels);
		expect(idOnly.model?.provider).toBe("openai-codex");
		expect(idOnly.model?.id).toBe("gpt-5.3-codex");
		expect(idOnly.thinkingLevel).toBe(Effort.XHigh);
		expect(idOnly.explicitThinkingLevel).toBe(true);
	});

	test("clamps explicit thinking selectors from model metadata", () => {
		const result = resolveModelRoleValue("anthropic/claude-sonnet-4-5:xhigh", allModels);

		expect(result.model?.provider).toBe("anthropic");
		expect(result.model?.id).toBe("claude-sonnet-4-5");
		expect(result.thinkingLevel).toBe(Effort.High);
		expect(result.explicitThinkingLevel).toBe(true);
	});
});
describe("resolveAgentModelPatterns", () => {
	test("falls back to the active session model when the agent inherits via pi/default", () => {
		const settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5" },
		});

		const result = resolveAgentModelPatterns({
			agentModel: "pi/default",
			settings,
			activeModelPattern: "openai/gpt-4o",
		});

		expect(result).toEqual(["openai/gpt-4o"]);
	});

	test("uses an explicit provider/model agent override instead of inheriting", () => {
		const settings = Settings.isolated({
			modelRoles: { default: "openai/gpt-4o" },
		});

		const result = resolveAgentModelPatterns({
			agentModel: "anthropic/claude-sonnet-4-5:high",
			settings,
			activeModelPattern: "openai/gpt-4o",
		});

		expect(result).toEqual(["anthropic/claude-sonnet-4-5:high"]);
	});
});

describe("resolveModelFromString", () => {
	test("falls back to pattern parsing for provider/model:thinking when strict provider+id miss", () => {
		const resolved = resolveModelFromString("openrouter/qwen/qwen3-coder:exacto:high", allModels);
		expect(resolved?.provider).toBe("openrouter");
		expect(resolved?.id).toBe("qwen/qwen3-coder:exacto");
	});

	test("treats colon-containing model IDs without thinking suffix as exact IDs", () => {
		const resolved = resolveModelFromString("openrouter/qwen/qwen3-coder:exacto", allModels);
		expect(resolved?.provider).toBe("openrouter");
		expect(resolved?.id).toBe("qwen/qwen3-coder:exacto");
	});
	test("resolves a concrete colon-tagged model id whole and consumes only a recognized effort suffix", () => {
		const catalog = [
			...allModels,
			{ ...mockModels[0], provider: "ollama-cloud", id: "deepseek-v4-flash:0731" },
		] as Model[];

		const exact = resolveModelFromString("ollama-cloud/deepseek-v4-flash:0731", catalog);
		expect(exact?.provider).toBe("ollama-cloud");
		expect(exact?.id).toBe("deepseek-v4-flash:0731");

		const withEffort = resolveSelector("ollama-cloud/deepseek-v4-flash:0731:xhigh", catalog);
		expect(withEffort.model?.provider).toBe("ollama-cloud");
		expect(withEffort.model?.id).toBe("deepseek-v4-flash:0731");
		expect(withEffort.thinkingLevel).toBe(Effort.XHigh);
		expect(withEffort.explicitThinkingLevel).toBe(true);

		const parsed = parseModelString("ollama-cloud/deepseek-v4-flash:0731:xhigh");
		expect(parsed).toEqual({
			provider: "ollama-cloud",
			id: "deepseek-v4-flash:0731",
			thinkingLevel: Effort.XHigh,
		});
	});
});

describe("resolveModelOverride", () => {
	test("preserves explicit off and explicit-thinking metadata", () => {
		const registry = {
			getAvailable: () => allModels,
		} as Parameters<typeof resolveModelOverride>[1];

		const result = resolveModelOverride(["sonnet:off"], registry);

		expect(result.model?.id).toBe("claude-sonnet-4-5");
		expect(result.thinkingLevel).toBe("off");
		expect(result.explicitThinkingLevel).toBe(true);
	});

	test("resolves colon-containing model IDs with appended thinking suffix", () => {
		const registry = {
			getAvailable: () => allModels,
		} as Parameters<typeof resolveModelOverride>[1];

		const result = resolveModelOverride(["openrouter/qwen/qwen3-coder:exacto:high"], registry);

		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("qwen/qwen3-coder:exacto");
		expect(result.thinkingLevel).toBe(Effort.High);
		expect(result.explicitThinkingLevel).toBe(true);
	});
});
describe("resolveCliModel", () => {
	test("resolves exact canonical ids to the preferred concrete provider", () => {
		const result = resolveCliModel({
			cliModel: "claude-sonnet-4-5",
			modelRegistry: {
				...canonicalRegistry,
				getAll: () => canonicalVariantModels,
				withConsumerLease: async <T>(body: () => T | Promise<T>): Promise<T> => await body(),
			} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"],
		});

		expect(result.error).toBeUndefined();
		expect(result.selector).toBe("claude-sonnet-4-5");
		expect(result.model?.provider).toBe("github-copilot");
		expect(result.model?.id).toBe("anthropic/claude-sonnet-4.5");
	});

	test("resolves --model provider/id without --provider", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "openai/gpt-4o",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openai");
		expect(result.model?.id).toBe("gpt-4o");
	});

	test("resolves fuzzy patterns within an explicit provider", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliProvider: "openai",
			cliModel: "4o",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openai");
		expect(result.model?.id).toBe("gpt-4o");
	});

	test("supports --model <pattern>:<thinking> (without explicit --thinking)", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "sonnet:high",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.id).toBe("claude-sonnet-4-5");
		expect(result.thinkingLevel).toBe(Effort.High);
	});

	test("prefers exact model id match over provider inference (OpenRouter-style ids)", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "openai/gpt-4o:extended",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("openai/gpt-4o:extended");
	});

	test("does not strip invalid :suffix as thinking level in --model (fail fast)", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliProvider: "openai",
			cliModel: "gpt-4o:extended",
			modelRegistry: registry,
		});

		expect(result.model).toBeUndefined();
		expect(result.error).toContain("not found");
	});

	test("supports provider-prefixed OpenRouter route suffixes even when the base model is cataloged without them", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "openrouter/z-ai/glm-4.7-20251222:nitro",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("z-ai/glm-4.7-20251222:nitro");
	});

	test("supports explicit OpenRouter provider with route suffixes that are not in the catalog", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliProvider: "openrouter",
			cliModel: "z-ai/glm-4.7-20251222:nitro",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("openrouter");
		expect(result.model?.id).toBe("z-ai/glm-4.7-20251222:nitro");
	});

	test("returns a clear error when there are no models", () => {
		const registry = {
			getAll: () => [],
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliProvider: "openai",
			cliModel: "gpt-4o",
			modelRegistry: registry,
		});

		expect(result.model).toBeUndefined();
		expect(result.error).toContain("No models available");
	});

	test("fails closed for provider-qualified patterns that do not exactly match", () => {
		const registry = {
			getAll: () => allModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "openrouter/qwen",
			modelRegistry: registry,
		});

		expect(result.model).toBeUndefined();
		expect(result.error).toContain('Model "openrouter/qwen" not found');
	});

	test("prefers decomposed provider+id over flat id match when ambiguous", () => {
		// Simulates the zai/glm-5 bug: vercel-ai-gateway has id="zai/glm-5",
		// zai has id="glm-5". Input "zai/glm-5" should resolve to provider=zai.
		const ambiguousModels: Model<"anthropic-messages">[] = [
			{
				id: "zai/glm-5",
				name: "GLM-5 (Vercel)",
				api: "anthropic-messages",
				provider: "vercel-ai-gateway",
				baseUrl: "https://vercel.ai",
				reasoning: false,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
			{
				id: "glm-5",
				name: "GLM-5",
				api: "anthropic-messages",
				provider: "zai",
				baseUrl: "https://api.z.ai",
				reasoning: false,
				input: ["text"],
				cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
		];
		const registry = {
			getAll: () => ambiguousModels,
		} as unknown as Parameters<typeof resolveCliModel>[0]["modelRegistry"];

		const result = resolveCliModel({
			cliModel: "zai/glm-5",
			modelRegistry: registry,
		});

		expect(result.error).toBeUndefined();
		expect(result.model?.provider).toBe("zai");
		expect(result.model?.id).toBe("glm-5");
	});
});

describe("resolveModelScope", () => {
	test("expands exact canonical ids into all concrete variants", async () => {
		const scoped = await resolveModelScope(["claude-sonnet-4-5"], {
			getAvailable: () => canonicalVariantModels,
			getCanonicalVariants: (canonicalId: string, options?: { candidates?: Model<"anthropic-messages">[] }) =>
				canonicalRegistry.getCanonicalVariants!(canonicalId, options),
		} as unknown as Parameters<typeof resolveModelScope>[1]);

		expect(scoped).toHaveLength(2);
		expect(scoped.map(entry => `${entry.model.provider}/${entry.model.id}`).sort()).toEqual([
			"anthropic/claude-sonnet-4-5",
			"github-copilot/anthropic/claude-sonnet-4.5",
		]);
	});
});

describe("parseModelString", () => {
	test("parses standard provider/id format", () => {
		const result = parseModelString("anthropic/claude-sonnet-4-5");
		expect(result).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5" });
	});

	test("returns undefined for strings without a slash", () => {
		expect(parseModelString("claude-sonnet-4-5")).toBeUndefined();
		expect(parseModelString("")).toBeUndefined();
		expect(parseModelString("sonnet:high")).toBeUndefined();
	});

	test("returns undefined for strings starting with slash", () => {
		expect(parseModelString("/claude-sonnet-4-5")).toBeUndefined();
	});

	describe("thinking level suffix extraction", () => {
		test("extracts valid thinking level from provider/id:level", () => {
			const result = parseModelString("anthropic/claude-sonnet-4-5:high");
			expect(result).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5", thinkingLevel: Effort.High });
		});

		test("extracts all valid thinking levels", () => {
			const levels = ["off", Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] as const;
			for (const level of levels) {
				const result = parseModelString(`anthropic/claude-sonnet-4-5:${level}`);
				expect(result?.id).toBe("claude-sonnet-4-5");
				expect(result?.thinkingLevel).toBe(level);
			}
		});

		test("does NOT strip invalid suffix — treats it as part of model ID", () => {
			const result = parseModelString("openrouter/qwen/qwen3-coder:exacto");
			expect(result).toEqual({ provider: "openrouter", id: "qwen/qwen3-coder:exacto" });
		});

		test("handles model ID with colon followed by valid thinking level", () => {
			// e.g. "openrouter/qwen/qwen3-coder:exacto:high" — last colon is thinking level
			const result = parseModelString("openrouter/qwen/qwen3-coder:exacto:high");
			expect(result).toEqual({
				provider: "openrouter",
				id: "qwen/qwen3-coder:exacto",
				thinkingLevel: Effort.High,
			});
		});

		test("does not extract thinking level from model ID with invalid suffix", () => {
			const result = parseModelString("openrouter/openai/gpt-4o:extended");
			// :extended is not a valid thinking level, so it stays as part of the ID
			expect(result).toEqual({ provider: "openrouter", id: "openai/gpt-4o:extended" });
		});

		test("handles empty suffix after colon", () => {
			const result = parseModelString("anthropic/claude-sonnet-4-5:");
			// Empty string is not a valid thinking level, so colon stays as part of ID
			expect(result).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5:" });
		});
	});
});

const codexDefaultModels: Model<"anthropic-messages">[] = [
	{
		id: "gpt-5.4",
		name: "GPT-5.4",
		api: "anthropic-messages",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000000,
		maxTokens: 128000,
	},
	{
		id: "gpt-5.5",
		name: "GPT-5.5",
		api: "anthropic-messages",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh, defaultLevel: Effort.XHigh },
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272000,
		maxTokens: 128000,
	},
];

const codexDefaultRegistry = {
	getAvailable: () => codexDefaultModels,
	find: (provider: string, id: string) =>
		codexDefaultModels.find(model => model.provider === provider && model.id === id),
	getApiKey: async () => "test-key",
};

describe("OpenAI Codex default resolution", () => {
	test("fresh startup prefers gpt-5.5 over gpt-5.4 when no persisted default exists", async () => {
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: false,
			modelRegistry: codexDefaultRegistry,
		});

		expect(result.model?.provider).toBe("openai-codex");
		expect(result.model?.id).toBe("gpt-5.5");
		expect(result.model?.thinking?.defaultLevel).toBe(Effort.XHigh);
	});

	test("does not replace an unavailable configured default with another provider's baseline", async () => {
		const result = await findInitialModel({
			defaultProvider: "opencode-go",
			defaultModelId: "glm-5.3-flash",
			scopedModels: [],
			isContinuing: false,
			modelRegistry: codexDefaultRegistry,
		});

		expect(result.model).toBeUndefined();
		expect(result.fallbackMessage).toBe("Model opencode-go/glm-5.3-flash not found");
	});

	test("keeps an available OpenCode Go catalog model as the configured default", async () => {
		const model = { ...codexDefaultModels[0]!, provider: "opencode-go" as const, id: "deepseek-v4-flash" };
		const result = await findInitialModel({
			defaultProvider: model.provider,
			defaultModelId: model.id,
			scopedModels: [],
			isContinuing: false,
			modelRegistry: { getAvailable: () => [model] },
		});

		expect(result.model).toBe(model);
		expect(result.fallbackMessage).toBeUndefined();
	});
});

describe("expandRoleAlias", () => {
	test("expands pi/default to the configured default role", () => {
		const settings = Settings.isolated();
		settings.setModelRole("default", "openai/gpt-4o");

		expect(expandRoleAlias("pi/default", settings)).toBe("openai/gpt-4o");
	});

	test("leaves an unknown role alias unchanged", () => {
		const settings = Settings.isolated();

		expect(expandRoleAlias("pi/vision", settings)).toBe("pi/vision");
	});
});
describe("preset-equivalent alias resolution", () => {
	const aliasVariantModels: Model<"anthropic-messages">[] = [
		{
			id: "claude-4-7",
			name: "Claude 4.7 Opus",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			thinking: { mode: "budget", minLevel: Effort.Minimal, maxLevel: Effort.High },
			input: ["text", "image"],
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200000,
			maxTokens: 8192,
		},
		{
			id: "claude-4-6",
			name: "Claude 4.6 Sonnet",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			thinking: { mode: "budget", minLevel: Effort.Minimal, maxLevel: Effort.High },
			input: ["text", "image"],
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
			contextWindow: 200000,
			maxTokens: 8192,
		},
	];
	const exactOpus: Model<"anthropic-messages"> = {
		...aliasVariantModels[0]!,
		id: "opus",
		provider: "openai",
	};

	const makeAliasRegistry = (aliases: Map<string, Model<"anthropic-messages">>, track?: { called: number }) => ({
		getAvailable: () => aliasVariantModels,
		lookupAliasExists: (alias: string) => {
			if (track) track.called += 1;
			return aliases.has(alias);
		},
		resolveModelByLookupAlias: (
			alias: string,
			options?: { availableOnly?: boolean; candidates?: readonly Model[]; sessionId?: string },
		) => {
			if (track) track.called += 1;
			const target = aliases.get(alias);
			if (!target) return undefined;
			return options?.candidates?.find(m => m.provider === target.provider && m.id === target.id);
		},
	});

	test("resolves a bare preset alias intent", () => {
		const result = parseModelPattern("opus", aliasVariantModels, undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: makeAliasRegistry(new Map([["opus", aliasVariantModels[0]!]])),
		});

		expect(result.model).toBe(aliasVariantModels[0]);
		expect(result.explicitThinkingLevel).toBe(false);
		expect(result.warning).toBeUndefined();
	});

	test("keeps slash-qualified preset assignments pinned to their provider", () => {
		const track = { called: 0 };
		const result = parseModelPattern("anthropic/opus", aliasVariantModels, undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: makeAliasRegistry(new Map([["opus", aliasVariantModels[0]!]]), track),
		});

		expect(result.model).toBeUndefined();
		expect(track.called).toBe(0);
	});

	test("fails closed for provider pins that collide with slash-embedded model ids", () => {
		const routerModel: Model<"anthropic-messages"> = {
			...aliasVariantModels[0]!,
			provider: "router",
			id: "openai/gpt-5",
			name: "Routed GPT-5",
		};
		const registry = makeAliasRegistry(new Map([["gpt-5", routerModel]]));

		const pinned = parseModelPattern("openai/gpt-5", [routerModel], undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: registry,
		});
		const pinnedWithThinking = parseModelPattern("openai/gpt-5:high", [routerModel], undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: registry,
		});
		const automatic = parseModelPattern("gpt-5", [routerModel], undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: registry,
		});

		expect(pinned.model).toBeUndefined();
		expect(pinnedWithThinking.model).toBeUndefined();
		expect(automatic.model).toBe(routerModel);
	});

	test("fails closed when a provider-qualified pin contains a colon in the provider id", () => {
		const routerModel: Model<"anthropic-messages"> = {
			...aliasVariantModels[0]!,
			provider: "router",
			id: "foo:bar/model",
		};

		const result = parseModelPattern("foo:bar/model", [routerModel], undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: makeAliasRegistry(new Map()),
		});

		expect(result.model).toBeUndefined();
	});

	test("fails closed when both a pinned provider and model id contain colons", () => {
		const routerModel: Model<"anthropic-messages"> = {
			...aliasVariantModels[0]!,
			provider: "router",
			id: "foo:bar/model:nitro",
		};

		const result = parseModelPattern("foo:bar/model:nitro", [routerModel], undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: makeAliasRegistry(new Map()),
		});

		expect(result.model).toBeUndefined();
	});

	test("exact selector precedence wins over a preset alias", () => {
		const candidates = [exactOpus, aliasVariantModels[0]!];
		const result = parseModelPattern("opus", candidates, undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: makeAliasRegistry(new Map([["opus", aliasVariantModels[0]!]])),
		});

		expect(result.model).toBe(exactOpus);
		expect(result.model?.provider).toBe("openai");
	});

	test("default and reject callers do not resolve preset aliases", () => {
		const track = { called: 0 };
		const registry = makeAliasRegistry(new Map([["opus", aliasVariantModels[0]!]]), track);

		const defaultResult = parseModelPattern("router/opus", aliasVariantModels, undefined, {
			modelRegistry: registry,
		});
		expect(defaultResult.model).toBeUndefined();
		expect(track.called).toBe(0);

		const rejectResult = parseModelPattern("router/opus", aliasVariantModels, undefined, {
			aliasIntent: "reject",
			modelRegistry: registry,
		});
		expect(rejectResult.model).toBeUndefined();
		expect(track.called).toBe(0);
	});

	test("known-but-unavailable preset aliases fail closed without glob fallback", () => {
		const opusMax: Model<"anthropic-messages"> = { ...aliasVariantModels[0]!, id: "opus-max", provider: "openai" };
		const result = parseModelPattern("opus*", [opusMax], undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: {
				lookupAliasExists: () => true,
				resolveModelByLookupAlias: () => undefined,
			},
		});

		expect(result.model).toBeUndefined();
	});

	test("preset alias resolves with a thinking suffix", () => {
		const result = parseModelPattern("opus:high", aliasVariantModels, undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: makeAliasRegistry(new Map([["opus", aliasVariantModels[0]!]])),
		});

		expect(result.model).toBe(aliasVariantModels[0]);
		expect(result.thinkingLevel).toBe(Effort.High);
		expect(result.explicitThinkingLevel).toBe(true);
		expect(result.warning).toBeUndefined();
	});

	test("unknown bare preset aliases with thinking fail closed before fuzzy matching", () => {
		const glm: Model<"anthropic-messages"> = { ...aliasVariantModels[0]!, id: "glm-5.2", name: "GLM 5.2" };
		const result = parseModelPattern("glm-5:high", [glm], undefined, {
			aliasIntent: "preset-equivalent",
			modelRegistry: makeAliasRegistry(new Map()),
		});

		expect(result.model).toBeUndefined();
	});

	test("forwards the active session id to preset alias lookup", () => {
		let receivedSessionId: string | undefined;
		const result = parseModelPattern("opus", aliasVariantModels, undefined, {
			aliasIntent: "preset-equivalent",
			sessionId: "session-abc",
			modelRegistry: {
				lookupAliasExists: () => true,
				resolveModelByLookupAlias: (_alias, options) => {
					receivedSessionId = options?.sessionId;
					return aliasVariantModels[0];
				},
			},
		});

		expect(result.model).toBe(aliasVariantModels[0]);
		expect(receivedSessionId).toBe("session-abc");
	});

	test("resolveModelRoleValue threads preset-equivalent alias intent", () => {
		const result = resolveModelRoleValue("opus", aliasVariantModels, {
			aliasIntent: "preset-equivalent",
			sessionId: "session-abc",
			modelRegistry: makeAliasRegistry(new Map([["opus", aliasVariantModels[0]!]])),
		});

		expect(result.model).toBe(aliasVariantModels[0]);
		expect(result.warning).toBeUndefined();
	});
});

test("filters out image-only models from chat role fallback chains", async () => {
	const imageOnlyModel = { ...mockModels[0], output: ["image"] } as Model;
	const chatModel = mockModels[1];
	const resolution = await resolveModelChainWithAuth(
		["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
		{
			getAvailable: () => [imageOnlyModel, chatModel],
			isSelectorCircuitOpen: () => false,
			getApiKey: async () => "test-key",
			lookupAliasExists: () => false,
		} as unknown as Parameters<typeof resolveModelChainWithAuth>[1],
		undefined,
		undefined,
		{
			managedFallback: true,
			chatRoleFilter: "chat",
		},
	);
	// Should skip the image-only model and resolve to the chat model
	expect(resolution.model?.id).toBe("gpt-4o");
	expect(resolution.skips).toContainEqual({ selector: "anthropic/claude-sonnet-4-5", reason: "image_only_model" });
});

test("allows image-only models for image role fallback chains", async () => {
	const imageOnlyModel = { ...mockModels[0], output: ["image"] } as Model;
	const resolution = await resolveModelChainWithAuth(
		["anthropic/claude-sonnet-4-5"],
		{
			getAvailable: () => [imageOnlyModel],
			isSelectorCircuitOpen: () => false,
			getApiKey: async () => "test-key",
			lookupAliasExists: () => false,
		} as unknown as Parameters<typeof resolveModelChainWithAuth>[1],
		undefined,
		undefined,
		{
			managedFallback: true,
			chatRoleFilter: "image",
		},
	);
	// Should accept the image-only model when resolving for image role
	expect(resolution.model?.output).toEqual(["image"]);
	expect(resolution.skips).toHaveLength(0);
});

describe("Claude 5.6 model resolution", () => {
	test("Anthropic direct Opus 5.6 and Sonnet 5.6 resolve as always-on adaptive with medium default effort", () => {
		const models = ["claude-opus-5-6", "claude-sonnet-5-6"].map(id => {
			const model = getBundledModel("anthropic", id);
			if (!model) throw new Error(`Expected bundled anthropic/${id}`);
			return model;
		});
		for (const model of models) {
			expect(model.api).toBe("anthropic-messages");
			expect(model.provider).toBe("anthropic");
			expect(model.baseUrl).toBe("https://api.anthropic.com");
			expect(model.thinking).toMatchObject({ mode: "anthropic-adaptive", defaultLevel: Effort.Medium });
			expect(modelSupportsThinkingOff(model)).toBe(false);
			expect(resolveThinkingLevelForModel(model, model.thinking?.defaultLevel)).toBe(Effort.Medium);
			expect(resolveThinkingLevelForModel(model, ThinkingLevel.Off)).toBe(Effort.Minimal);
		}

		const opus = resolveModelRoleValue("anthropic/claude-opus-5-6", models);
		expect(opus.model?.id).toBe("claude-opus-5-6");
		expect(opus.thinkingLevel).toBeUndefined();
		const sonnet = resolveModelRoleValue("anthropic/claude-sonnet-5-6", models);
		expect(sonnet.model?.id).toBe("claude-sonnet-5-6");
		expect(sonnet.thinkingLevel).toBeUndefined();
	});

	test("preserves an explicit user pin to Claude 5.5", () => {
		const opus55 = getBundledModel("anthropic", "claude-opus-5-5");
		const sonnet55 = getBundledModel("anthropic", "claude-sonnet-5-5");
		if (!opus55 || !sonnet55) throw new Error("Expected bundled Claude 5.5 models");
		expect(resolveModelRoleValue("anthropic/claude-opus-5-5:medium", [opus55]).model?.id).toBe("claude-opus-5-5");
		expect(resolveModelRoleValue("anthropic/claude-sonnet-5-5", [sonnet55]).model?.id).toBe("claude-sonnet-5-5");
	});
});
