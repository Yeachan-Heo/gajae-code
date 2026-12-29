import { describe, expect, test } from "bun:test";
import { resolveProfileBindings } from "@gajae-code/coding-agent/config/model-profiles";
import { ModelsConfigSchema } from "@gajae-code/coding-agent/config/models-config-schema";
import { Settings } from "@gajae-code/coding-agent/config/settings";

function issuePaths(error: { issues: Array<{ path: PropertyKey[] }> }): string[] {
	return error.issues.map(issue => issue.path.join("."));
}

describe("model profile schema", () => {
	test("config without profiles parses", () => {
		const result = ModelsConfigSchema.safeParse({ providers: {}, modelBindings: {}, equivalence: {} });
		expect(result.success).toBe(true);
	});

	test("rejects thinking metadata that sets both defaultOff and defaultLevel", () => {
		const result = ModelsConfigSchema.safeParse({
			providers: {
				custom: {
					api: "openai-completions",
					models: [
						{
							id: "off-and-effort",
							thinking: {
								mode: "effort",
								minLevel: "low",
								maxLevel: "high",
								defaultLevel: "medium",
								defaultOff: true,
								supportsOff: true,
							},
						},
					],
				},
			},
		});

		expect(result.success).toBe(false);
		if (!result.success) expect(issuePaths(result.error)).toContain("providers.custom.models.0.thinking");
	});

	test("accepts thinking metadata with defaultOff alone or defaultLevel without defaultOff", () => {
		const result = ModelsConfigSchema.safeParse({
			providers: {
				custom: {
					api: "openai-completions",
					models: [
						{
							id: "off-default",
							thinking: {
								mode: "effort",
								minLevel: "low",
								maxLevel: "high",
								defaultOff: true,
								supportsOff: true,
							},
						},
						{
							id: "effort-default",
							thinking: {
								mode: "effort",
								minLevel: "low",
								maxLevel: "high",
								defaultLevel: "medium",
								defaultOff: false,
								supportsOff: true,
							},
						},
					],
				},
			},
		});

		expect(result.success).toBe(true);
	});

	test("provider model and override cacheRetention values parse", () => {
		const result = ModelsConfigSchema.safeParse({
			providers: {
				openai: {
					cacheRetention: "long",
					models: [
						{ id: "custom", api: "openai-responses", baseUrl: "https://example.com/v1", cacheRetention: "short" },
					],
					modelOverrides: { "gpt-5-mini": { cacheRetention: "none" } },
				},
			},
		});

		expect(result.success).toBe(true);
	});

	// Runtime defaulting treats any non-"long" GJC_CACHE_RETENTION value as short;
	// config is stricter so typos fail before dispatch.
	test("invalid cacheRetention config values are rejected", () => {
		const result = ModelsConfigSchema.safeParse({
			providers: { openai: { cacheRetention: "forever" } },
		});

		expect(result.success).toBe(false);
		if (!result.success) expect(issuePaths(result.error)).toContain("providers.openai.cacheRetention");
	});

	test("full and partial mappings parse", () => {
		const result = ModelsConfigSchema.safeParse({
			profiles: {
				full: {
					required_providers: ["openai-codex"],
					model_mapping: {
						default: "openai-codex/gpt-5.4:medium",
						executor: "openai-codex/gpt-5.4:low",
						architect: "openai-codex/gpt-5.4:xhigh",
						planner: "openai-codex/gpt-5.4:medium",
						critic: "openai-codex/gpt-5.4:high",
					},
				},
				partial: {
					required_providers: ["opencode-go"],
					model_mapping: { default: "opencode-go/kimi-k2.6" },
				},
			},
		});
		expect(result.success).toBe(true);
	});

	test("max effort selector parses explicitly", () => {
		const result = ModelsConfigSchema.safeParse({
			profiles: {
				opus: {
					required_providers: ["anthropic"],
					model_mapping: { default: "anthropic/claude-opus-4.7:max" },
				},
			},
		});
		expect(result.success).toBe(true);
	});

	test("unknown model_mapping key is rejected with model_mapping path", () => {
		const result = ModelsConfigSchema.safeParse({
			profiles: {
				bad: {
					required_providers: ["openai-codex"],
					model_mapping: { reviewer: "openai-codex/gpt-5.4" },
				},
			},
		});
		expect(result.success).toBe(false);
		if (!result.success) {
			expect(issuePaths(result.error).some(path => path.includes("profiles.bad.model_mapping.reviewer"))).toBe(true);
		}
	});

	test("bare, routed, and colon-bearing selectors are accepted", () => {
		const bareAlias = ModelsConfigSchema.safeParse({
			profiles: { agnostic: { required_providers: [], model_mapping: { default: "gpt-5.4" } } },
		});
		const nestedQualified = ModelsConfigSchema.safeParse({
			profiles: {
				routed: {
					required_providers: ["openrouter"],
					model_mapping: { default: "openrouter/anthropic/claude-sonnet-5:high" },
				},
			},
		});
		const colonRoute = ModelsConfigSchema.safeParse({
			profiles: { routed: { required_providers: [], model_mapping: { default: "shared:exacto:high" } } },
		});
		const badEffort = ModelsConfigSchema.safeParse({
			profiles: { bad: { required_providers: ["x"], model_mapping: { default: "x/model:ultra" } } },
		});
		expect(bareAlias.success).toBe(true);
		expect(nestedQualified.success).toBe(true);
		expect(badEffort.success).toBe(true);
		expect(colonRoute.success).toBe(true);
	});
	test("colon-tagged concrete model IDs parse whole with optional effort suffix", () => {
		const exactTag = ModelsConfigSchema.safeParse({
			profiles: {
				repro: {
					required_providers: ["ollama-cloud"],
					model_mapping: { default: "ollama-cloud/deepseek-v4-flash:0731" },
				},
			},
		});
		const tagPlusEffort = ModelsConfigSchema.safeParse({
			profiles: {
				repro: {
					required_providers: ["ollama-cloud"],
					model_mapping: { default: "ollama-cloud/deepseek-v4-flash:0731:xhigh" },
				},
			},
		});
		const bareTag = ModelsConfigSchema.safeParse({
			profiles: { repro: { required_providers: [], model_mapping: { default: "deepseek-v4-flash:0731" } } },
		});

		expect(exactTag.success).toBe(true);
		expect(tagPlusEffort.success).toBe(true);
		expect(bareTag.success).toBe(true);
	});

	test("comma-chain selectors are rejected with model_mapping path", () => {
		const commaChain = ModelsConfigSchema.safeParse({
			profiles: {
				bad: {
					required_providers: ["provider-a", "provider-b"],
					model_mapping: { default: "provider-a/model, provider-b/model:high" },
				},
			},
		});
		const badEffort = ModelsConfigSchema.safeParse({
			profiles: {
				bad: { required_providers: ["a"], model_mapping: { default: "a/m:bogus" } },
			},
		});
		const badProvider = ModelsConfigSchema.safeParse({
			profiles: {
				bad: { required_providers: ["a"], model_mapping: { default: "/m" } },
			},
		});

		expect(commaChain.success).toBe(false);
		expect(badEffort.success).toBe(true);
		expect(badProvider.success).toBe(false);
		for (const result of [commaChain, badProvider]) {
			if (!result.success) {
				expect(issuePaths(result.error)).toContain("profiles.bad.model_mapping.default");
				expect(result.error.issues[0]?.message).toBe(
					"Expected modelId or provider/modelId with optional :effort suffix",
				);
			}
		}
	});

	test("resolveProfileBindings preserves single selectors verbatim", () => {
		const resolved = resolveProfileBindings({
			name: "single",
			requiredProviders: ["provider-a"],
			modelMapping: {
				default: "provider-a/model:high",
				executor: "provider-a/executor:low",
			},
			source: "user",
		});

		expect(resolved.defaultSelector).toBe("provider-a/model:high");
		expect(resolved.agentModelOverrides.executor).toBe("provider-a/executor:low");
	});

	test("strict preset selector chains validate and preserve order", () => {
		const result = ModelsConfigSchema.safeParse({
			profiles: {
				chain: {
					required_providers: ["provider-a", "provider-b"],
					model_mapping: { default: ["provider-a/model:high", "provider-b/model:low"] },
				},
			},
		});

		expect(result.success).toBe(true);
		if (result.success) {
			expect(
				resolveProfileBindings({
					name: "chain",
					requiredProviders: ["provider-a", "provider-b"],
					modelMapping: result.data.profiles?.chain.model_mapping ?? {},
					source: "user",
				}).defaultSelector,
			).toEqual(["provider-a/model:high", "provider-b/model:low"]);
		}
	});

	test("bindings accept permissive selector chains but reject empty elements", () => {
		const valid = ModelsConfigSchema.safeParse({
			modelBindings: {
				modelRoles: { default: "claude-sonnet, best-coder", planner: ["pi/default:low", "best-coder"] },
				agentModelOverrides: { executor: ["claude-sonnet", "pi/default:low"] },
			},
		});
		const emptyArray = ModelsConfigSchema.safeParse({ modelBindings: { modelRoles: { default: [] } } });
		const emptyElement = ModelsConfigSchema.safeParse({
			modelBindings: { modelRoles: { default: ["claude-sonnet", " "] } },
		});

		expect(valid.success).toBe(true);
		expect(emptyArray.success).toBe(false);
		expect(emptyElement.success).toBe(false);
	});

	test("settings retain selector chains and fallback attempt default", () => {
		const settings = Settings.isolated({
			modelRoles: { default: "claude-sonnet, best-coder" },
			"task.agentModelOverrides": { executor: ["pi/default:low", "best-coder"] },
		});

		expect(settings.get("modelRoles")).toEqual({ default: "claude-sonnet, best-coder" });
		expect(settings.get("task.agentModelOverrides")).toEqual({ executor: ["pi/default:low", "best-coder"] });
		expect(settings.get("fallback.maxAttempts")).toBe(3);
	});

	test("extra profile field is rejected", () => {
		const result = ModelsConfigSchema.safeParse({
			profiles: {
				bad: {
					required_providers: ["openai-codex"],
					model_mapping: { default: "openai-codex/gpt-5.4" },
					description: "not allowed",
				},
			},
		});
		expect(result.success).toBe(false);
		if (!result.success) expect(issuePaths(result.error)).toContain("profiles.bad");
	});
});
