import { beforeAll, describe, expect, test, vi } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { Effort, getBundledModel, type Model } from "@gajae-code/ai";
import type { GjcModelAssignmentTargetId, ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { ModelSelectorComponent } from "@gajae-code/coding-agent/modes/components/model-selector";
import { ThinkingSelectorComponent } from "@gajae-code/coding-agent/modes/components/thinking-selector";
import { setSymbolPreset, setTheme, setThemeInstance, theme } from "@gajae-code/coding-agent/modes/theme/theme";
import type { TUI } from "@gajae-code/tui";
import { loadTestTheme } from "./helpers/test-theme";

function normalizeRenderedText(text: string): string {
	return (
		text
			// strip ANSI escapes
			.replace(/\x1b\[[0-9;]*m/g, "")
			// collapse whitespace
			.replace(/\s+/g, " ")
			.trim()
	);
}

interface SelectionCapture {
	model: Model;
	role: GjcModelAssignmentTargetId | null;
	thinkingLevel?: ThinkingLevel;
	selector?: string;
	roles?: readonly GjcModelAssignmentTargetId[];
}

type TestModelSelectorSelection = {
	kind: "assignment";
	model: Model;
	role: GjcModelAssignmentTargetId | null;
	thinkingLevel?: ThinkingLevel;
	selector?: string;
	roles?: readonly GjcModelAssignmentTargetId[];
};

interface CreateSelectorOptions {
	modelRegistry?: ModelRegistry;
	temporaryOnly?: boolean;
	thinkingLevel?: ThinkingLevel | null;
	explicitThinkingLevel?: boolean;
}

function createSelector(
	model: Model,
	settings: Settings,
	onSelect: (selection: TestModelSelectorSelection) => void = () => {},
	options: CreateSelectorOptions = {},
): ModelSelectorComponent {
	const modelRegistry =
		options.modelRegistry ??
		({
			getAll: () => [model],
			hasConfiguredProviderAuth: () => false,
			getDiscoverableProviders: () => [],
			getCanonicalModels: () => [],
			getCanonicalModelSelections: () => [],
			resolveCanonicalModel: () => undefined,
		} as unknown as ModelRegistry);
	const ui = {
		requestRender: vi.fn(),
	} as unknown as TUI;
	const scopedModel =
		options.thinkingLevel === null
			? { model, explicitThinkingLevel: options.explicitThinkingLevel }
			: {
					model,
					thinkingLevel: options.thinkingLevel ?? ThinkingLevel.Off,
					explicitThinkingLevel: options.explicitThinkingLevel,
				};

	return new ModelSelectorComponent(
		ui,
		model,
		settings,
		modelRegistry,
		[scopedModel],
		selection => onSelect(selection as TestModelSelectorSelection),
		() => {},
		{
			temporaryOnly: options.temporaryOnly,
		},
	);
}

function createOpenAIModel(provider: "openai" | "openai-codex", id: string, reasoning = true): Model {
	return {
		id,
		name: id,
		api: provider === "openai-codex" ? "openai-codex-responses" : "openai-responses",
		provider,
		baseUrl: provider === "openai-codex" ? "https://chatgpt.com/backend-api" : "https://api.openai.com/v1",
		reasoning,
		thinking: reasoning
			? {
					minLevel: Effort.Low,
					maxLevel: Effort.High,
					defaultLevel: Effort.Medium,
					mode: "effort",
				}
			: undefined,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8192,
	};
}

function createCustomOpenAIReasoningModel(id: string, supportsReasoningEffort: boolean): Model {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "custom-proxy",
		baseUrl: "https://proxy.example.com/v1",
		reasoning: true,
		thinking: {
			minLevel: Effort.Low,
			maxLevel: Effort.High,
			mode: "effort",
		},
		compat: { supportsReasoningEffort },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 32_000,
	};
}

function createAnthropicReasoningModel(id: string): Model {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinking: {
			minLevel: Effort.Low,
			maxLevel: Effort.XHigh,
			mode: "anthropic-adaptive",
		},
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 64000,
	} as Model;
}

function createOllamaCloudModel(id: string): Model {
	return {
		id,
		name: "DeepSeek V4 Pro",
		api: "ollama-chat",
		provider: "ollama-cloud",
		baseUrl: "https://ollama.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 8192,
	};
}
let testTheme = await loadTestTheme();

describe("ModelSelector canonical model selection", () => {
	beforeAll(async () => {
		testTheme = await loadTestTheme();
	});

	test("uses canonical GJC assignment actions while hiding legacy roles", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");

		const settings = Settings.isolated({
			cycleOrder: ["smol", "custom-fast", "default"],
			modelRoles: {
				default: `${model.provider}/${model.id}:low`,
				"custom-fast": `${model.provider}/${model.id}:high`,
				smol: `${model.provider}/${model.id}`,
			},
			"task.agentModelOverrides": {
				executor: `${model.provider}/${model.id}:high`,
			},
			modelTags: {
				smol: { name: "Quick", color: "error" },
			},
		});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(model, settings, selection => {
			if (selection.kind === "assignment") selected = selection;
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("DEFAULT (low)");
		expect(rendered).toContain("EXECUTOR (high)");
		expect(rendered).not.toContain("custom-fast");
		expect(rendered).not.toContain("SMOL");

		selector.handleInput("\n");
		setThemeInstance(testTheme);
		const actionRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(actionRendered).toContain("Action for:");
		expect(actionRendered).toContain("Set as DEFAULT (Default)");
		expect(actionRendered).toContain("Set as EXECUTOR (Executor)");
		expect(actionRendered).toContain("Set as ARCHITECT (Architect)");
		expect(actionRendered).toContain("Set as PLANNER (Planner)");
		expect(actionRendered).toContain("Set as CRITIC (Critic)");
		expect(actionRendered).toContain("Set for all role agents");
		expect(actionRendered).toContain("Set for all targets");
		expect(actionRendered).not.toContain("Set as custom-fast");
		expect(actionRendered).not.toContain("Set as SMOL");
		expect(actionRendered).not.toContain("Set as TASK");

		selector.handleInput("\n");
		// Reasoning-capable model on the DEFAULT target: the reasoning menu opens,
		// seeded from the existing DEFAULT (low) binding.
		expect(selected).toBeUndefined();
		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(thinkingRendered).toContain("Reasoning for Default: low");

		selector.handleInput("\n");
		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected Enter to select a model");
		expect(selectedAfterEnter.model).toBe(model);
		expect(selectedAfterEnter.role).toBe("default");
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.Low);
		expect(selectedAfterEnter.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("selects role-agent assignment without using stale task role", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");

		const settings = Settings.isolated({
			modelRoles: {
				default: `${model.provider}/${model.id}:medium`,
			},
			"task.agentModelOverrides": {
				executor: `${model.provider}/${model.id}:high`,
			},
		});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(model, settings, selection => {
			if (selection.kind === "assignment") selected = selection;
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");
		expect(selected).toBeUndefined();
		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		// Header must show the preselected reasoning level, not the model id.
		expect(thinkingRendered).toContain("Reasoning for Executor: high");
		expect(thinkingRendered).toContain("xhigh");
		// Cursor is seeded from the role badge (high), so Enter keeps high.
		selector.handleInput("\n");

		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected role-agent selection");
		expect(selectedAfterEnter.role).toBe("executor");
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.High);
		expect(selectedAfterEnter.selector).toBe(`${model.provider}/${model.id}:high`);
	});

	test("role assignment updates live runtime override for next selector render", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai", "gpt-live-override-test");
		const settings = Settings.isolated();
		settings.set("task.agentModelOverrides", {
			planner: `${model.provider}/${model.id}:low`,
		});
		settings.override("task.agentModelOverrides", {
			planner: `${model.provider}/${model.id}:low`,
		});

		const selector = createSelector(model, settings, selection => {
			if (selection.kind === "assignment" && selection.role) {
				settings.setAgentModelOverride(selection.role, selection.selector ?? `${model.provider}/${model.id}`);
			}
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");
		// Reasoning cursor is seeded on the badge level (low); two downs → high.
		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(thinkingRendered).toContain("Reasoning for Planner: low");
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");

		const nextSelector = createSelector(model, settings);
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const rendered = normalizeRenderedText(nextSelector.render(220).join("\n"));

		expect(rendered).toContain("PLANNER (high)");

		settings.clearOverride("task.agentModelOverrides");

		expect(settings.get("task.agentModelOverrides")).toEqual({
			planner: `${model.provider}/${model.id}:high`,
		});
	});

	test("selects batch role-agent assignment action", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");

		let selected: SelectionCapture | undefined;
		const selector = createSelector(model, Settings.isolated(), selection => {
			if (selection.kind === "assignment") selected = selection;
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		for (let i = 0; i < 6; i++) selector.handleInput("\x1b[B");
		selector.handleInput("\n");

		// Batch assignment of a reasoning model requires an explicit effort choice.
		expect(selected).toBeUndefined();
		expect(normalizeRenderedText(selector.render(220).join("\n"))).toContain("Reasoning for all role agents");
		selector.handleInput("\n");

		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected batch role-agent selection");
		expect(selectedAfterEnter.role).toBe("default");
		expect(selectedAfterEnter.roles).toEqual(["executor", "architect", "planner", "critic"]);
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.Off);
		expect(selectedAfterEnter.selector).toBe(`${model.provider}/${model.id}:off`);
	});

	test("selects batch all-targets assignment action", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");

		let selected: SelectionCapture | undefined;
		const selector = createSelector(model, Settings.isolated(), selection => {
			if (selection.kind === "assignment") selected = selection;
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		for (let i = 0; i < 7; i++) selector.handleInput("\x1b[B");
		selector.handleInput("\n");

		// Batch assignment of a reasoning model requires an explicit effort choice.
		expect(selected).toBeUndefined();
		expect(normalizeRenderedText(selector.render(220).join("\n"))).toContain("Reasoning for all targets");
		selector.handleInput("\n");

		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected all-targets selection");
		expect(selectedAfterEnter.role).toBe("default");
		expect(selectedAfterEnter.roles).toEqual(["default", "executor", "architect", "planner", "critic", "image"]);
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.Off);
		expect(selectedAfterEnter.selector).toBe(`${model.provider}/${model.id}:off`);
	});

	test("temporary scoped model selection carries selected reasoning", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");

		const settings = Settings.isolated({
			modelRoles: {
				default: `${model.provider}/${model.id}:high`,
			},
		});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ temporaryOnly: true, thinkingLevel: ThinkingLevel.Low },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");

		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected temporary selection");
		expect(selectedAfterEnter.role).toBeNull();
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.Low);
		expect(selectedAfterEnter.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("canonical scoped model assignment preserves selected reasoning", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");

		const settings = Settings.isolated({
			modelRoles: {
				default: `${model.provider}/${model.id}:high`,
			},
		});
		const selectorValue = `${model.provider}/${model.id}`;
		const modelRegistry = {
			getAll: () => [model],
			hasConfiguredProviderAuth: () => false,
			getDiscoverableProviders: () => [],
			getCanonicalModels: () => [
				{
					id: "claude-sonnet",
					name: "Claude Sonnet",
					variants: [{ canonicalId: "claude-sonnet", selector: selectorValue, model, source: "bundled" }],
				},
			],
			getCanonicalModelSelections: () => [
				{
					record: {
						id: "claude-sonnet",
						name: "Claude Sonnet",
						variants: [{ canonicalId: "claude-sonnet", selector: selectorValue, model, source: "bundled" }],
					},
					model,
				},
			],
			resolveCanonicalModel: () => model,
		} as unknown as ModelRegistry;

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ modelRegistry, thinkingLevel: ThinkingLevel.Medium },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\t");
		selector.handleInput("\n");
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");
		selector.handleInput("\n");

		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected canonical role-agent selection");
		expect(selectedAfterEnter.role).toBe("executor");
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.Medium);
		expect(selectedAfterEnter.selector).toBe("claude-sonnet:medium");
	});

	test("refreshes Ollama Cloud by provider id with the credential session", async () => {
		setThemeInstance(testTheme);
		const settings = Settings.isolated({});
		const discoveredModel = createOllamaCloudModel("deepseek-v4-pro");
		let availableModels: Model[] = [];
		const refreshProvider = vi.fn(async (providerId: string) => {
			if (providerId === "ollama-cloud") {
				availableModels = [discoveredModel];
			}
		});
		const modelRegistry = {
			getAll: () => availableModels,
			hasConfiguredProviderAuth: () => false,
			refresh: vi.fn(async () => {}),
			refreshProvider,
			getError: () => undefined,
			getAvailable: () => availableModels,
			getDiscoverableProviders: () => ["ollama-cloud"],
			getCanonicalModels: () => [],
			getCanonicalModelSelections: () => [],
			resolveCanonicalModel: () => undefined,
			getProviderDiscoveryState: () => ({
				provider: "ollama-cloud",
				status: "idle",
				optional: false,
				stale: false,
				models: [],
			}),
		} as unknown as ModelRegistry;
		const ui = {
			requestRender: vi.fn(),
		} as unknown as TUI;

		const selector = new ModelSelectorComponent(
			ui,
			undefined,
			settings,
			modelRegistry,
			[],
			() => {},
			() => {},
			{ sessionId: "selector-refresh-session", initialView: "models" },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		const initialRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(initialRendered).toContain("OLLAMA CLOUD");

		selector.handleInput("\t");
		selector.handleInput("\t");
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		expect(refreshProvider).toHaveBeenCalledWith("ollama-cloud", "online-if-uncached", "selector-refresh-session");
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("deepseek-v4-pro");
		expect(rendered).not.toContain("Provider has not been refreshed yet");
	});

	test("prompts for reasoning before assigning OpenAI reasoning default models", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai", "gpt-reasoning-test");
		const settings = Settings.isolated({});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		expect(selected).toBeUndefined();
		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		// Header shows the highlighted level (starts at off), never the model id.
		expect(thinkingRendered).toContain("Reasoning for Default: off");
		expect(thinkingRendered).not.toContain(`Reasoning for Default: ${model.id}`);
		expect(thinkingRendered).toContain("off");
		expect(thinkingRendered).toContain("high");

		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		const afterNav = normalizeRenderedText(selector.render(220).join("\n"));
		expect(afterNav).toContain("Reasoning for Default: high");
		selector.handleInput("\n");

		const selectedAfterThinking = selected;
		if (!selectedAfterThinking) throw new Error("Expected OpenAI selection after reasoning choice");
		expect(selectedAfterThinking.model).toBe(model);
		expect(selectedAfterThinking.role).toBe("default");
		expect(selectedAfterThinking.thinkingLevel).toBe(ThinkingLevel.High);
		expect(selectedAfterThinking.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("prompts and carries the selected effort for an explicitly eligible custom OpenAI-compatible model", async () => {
		setThemeInstance(testTheme);
		const model = createCustomOpenAIReasoningModel("eligible-reasoner", true);
		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			Settings.isolated({}),
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		expect(selected).toBeUndefined();
		expect(normalizeRenderedText(selector.render(220).join("\n"))).toContain("Reasoning for Default: off");
		for (let i = 0; i < 3; i++) selector.handleInput("\x1b[B");
		selector.handleInput("\n");

		const selection = selected;
		if (!selection) throw new Error("Expected custom reasoning selection");
		expect(selection.thinkingLevel).toBe(ThinkingLevel.High);
		expect(selection.selector).toBe("custom-proxy/eligible-reasoner");
	});

	test("keeps custom OpenAI-compatible reasoning controls unavailable when transport support is disabled", async () => {
		setThemeInstance(testTheme);
		const model = createCustomOpenAIReasoningModel("unsupported-reasoner", false);
		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			Settings.isolated({}),
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		const selection = selected;
		if (!selection) throw new Error("Expected direct unsupported-model selection");
		expect(selection.thinkingLevel).toBe(ThinkingLevel.Inherit);
		expect(selection.selector).toBe("custom-proxy/unsupported-reasoner");
		expect(normalizeRenderedText(selector.render(220).join("\n"))).not.toContain("Reasoning for Default");
	});

	test.each([
		["anthropic", "claude-fable-5"],
		["google", "gemini-reasoning-test"],
		["ollama-cloud", "deepseek-reasoning-test"],
	] as const)("prompts for reasoning before assigning %s reasoning default models", async (provider, id) => {
		setThemeInstance(testTheme);
		const model = { ...createAnthropicReasoningModel(id), provider } as Model;
		const settings = Settings.isolated({});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		// The reasoning menu must open instead of committing the assignment.
		expect(selected).toBeUndefined();
		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(thinkingRendered).toContain("Reasoning for Default: off");
		expect(thinkingRendered).toContain("xhigh");

		// Levels are [off, low, medium, high, xhigh]; pick xhigh.
		for (let i = 0; i < 4; i++) selector.handleInput("\x1b[B");
		const afterNav = normalizeRenderedText(selector.render(220).join("\n"));
		expect(afterNav).toContain("Reasoning for Default: xhigh");
		selector.handleInput("\n");

		const selectedAfterThinking = selected;
		if (!selectedAfterThinking) throw new Error("Expected Anthropic selection after reasoning choice");
		expect(selectedAfterThinking.model).toBe(model);
		expect(selectedAfterThinking.role).toBe("default");
		expect(selectedAfterThinking.thinkingLevel).toBe(ThinkingLevel.XHigh);
		expect(selectedAfterThinking.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("cancelling DEFAULT reasoning returns to the action menu without assignment", async () => {
		setThemeInstance(testTheme);
		const model = createAnthropicReasoningModel("claude-fable-cancel");
		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			Settings.isolated({}),
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");
		expect(normalizeRenderedText(selector.render(220).join("\n"))).toContain("Reasoning for Default");

		selector.handleInput("\x1b");

		expect(selected).toBeUndefined();
		const actionRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(actionRendered).toContain("Action for:");
		expect(actionRendered).toContain("Set as DEFAULT (Default)");
	});

	test("does not prompt when assigning Anthropic non-reasoning models to default", async () => {
		setThemeInstance(testTheme);
		const reasoningModel = createAnthropicReasoningModel("claude-plain-base");
		const model = {
			...reasoningModel,
			id: "claude-plain",
			name: "claude-plain",
			reasoning: false,
			thinking: undefined,
		} as Model;
		const settings = Settings.isolated({});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		const selectedDirect = selected;
		if (!selectedDirect) throw new Error("Expected direct non-reasoning selection");
		expect(selectedDirect.role).toBe("default");
		expect(selectedDirect.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("can explicitly choose off for OpenAI reasoning default models", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai", "gpt-reasoning-off-test");
		const settings = Settings.isolated({});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");
		selector.handleInput("\n");

		const selectedAfterThinking = selected;
		if (!selectedAfterThinking) throw new Error("Expected OpenAI selection after off choice");
		expect(selectedAfterThinking.role).toBe("default");
		expect(selectedAfterThinking.thinkingLevel).toBe(ThinkingLevel.Off);
		expect(selectedAfterThinking.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("prompts for reasoning before assigning OpenAI Codex role-agent models", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai-codex", "gpt-codex-reasoning-test");
		const settings = Settings.isolated({});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");

		expect(selected).toBeUndefined();
		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(thinkingRendered).toContain("Reasoning for Executor");

		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");

		const selectedAfterThinking = selected;
		if (!selectedAfterThinking) throw new Error("Expected OpenAI Codex selection after reasoning choice");
		expect(selectedAfterThinking.role).toBe("executor");
		expect(selectedAfterThinking.thinkingLevel).toBe(ThinkingLevel.High);
		expect(selectedAfterThinking.selector).toBe(`${model.provider}/${model.id}:high`);
	});

	test("shows only role assignment actions for OpenAI Codex reasoning models", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai-codex", "gpt-codex-actions-test");
		model.thinking = {
			minLevel: Effort.Low,
			maxLevel: Effort.XHigh,
			defaultLevel: Effort.Medium,
			mode: "effort",
		};
		const settings = Settings.isolated({});

		const selector = createSelector(model, settings, undefined, { thinkingLevel: null });
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		const actionRendered = normalizeRenderedText(selector.render(260).join("\n"));

		expect(actionRendered).toContain("Set as DEFAULT (Default)");
		expect(actionRendered).toContain("Set as EXECUTOR (Executor)");
		expect(actionRendered).toContain("Set as ARCHITECT (Architect)");
		expect(actionRendered).toContain("Set as PLANNER (Planner)");
		expect(actionRendered).toContain("Set as CRITIC (Critic)");
		expect(actionRendered).not.toContain("Apply OpenAI Codex role preset");
		expect(actionRendered).not.toContain(
			"Default medium, Executor low, Architect xhigh, Planner medium, Critic high",
		);
	});

	test("prompts for reasoning when scoped OpenAI thinking came from defaults", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai", "gpt-defaulted-scope-test");
		const settings = Settings.isolated({});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: ThinkingLevel.High, explicitThinkingLevel: false },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		expect(selected).toBeUndefined();
		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(thinkingRendered).toContain("Reasoning for Default");

		selector.handleInput("\n");

		const selectedAfterThinking = selected;
		if (!selectedAfterThinking) throw new Error("Expected OpenAI selection after scoped reasoning choice");
		expect(selectedAfterThinking.role).toBe("default");
		expect(selectedAfterThinking.thinkingLevel).toBe(ThinkingLevel.High);
		expect(selectedAfterThinking.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("does not prompt when scoped OpenAI thinking was explicit", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai", "gpt-explicit-scope-test");
		const settings = Settings.isolated({});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: ThinkingLevel.High, explicitThinkingLevel: true },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected direct explicit scoped selection");
		expect(selectedAfterEnter.role).toBe("default");
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.High);
		expect(selectedAfterEnter.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("limits missing OpenAI thinking metadata to off choice", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai", "gpt-missing-thinking-metadata");
		model.thinking = undefined;
		const settings = Settings.isolated({});

		const selector = createSelector(model, settings, () => {}, { thinkingLevel: null });
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(thinkingRendered).toContain("Reasoning for Default");
		expect(thinkingRendered).toContain("off");
		expect(thinkingRendered).not.toContain("high");
		expect(thinkingRendered).not.toContain("xhigh");
	});

	test("does not prompt for non-reasoning OpenAI models", async () => {
		setThemeInstance(testTheme);
		const model = createOpenAIModel("openai", "gpt-non-reasoning-test", false);
		const settings = Settings.isolated({});

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			model,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		selector.handleInput("\n");
		selector.handleInput("\n");

		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected direct non-reasoning selection");
		expect(selectedAfterEnter.role).toBe("default");
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.Inherit);
		expect(selectedAfterEnter.selector).toBe(`${model.provider}/${model.id}`);
	});

	test("seeds reasoning cursor from multi-effort role badge and keeps limited-effort catalog surface", async () => {
		setThemeInstance(testTheme);
		// Multi-effort Luna-class model (xhigh assigned on executor).
		const multiEffort = createOpenAIModel("openai-codex", "gpt-5.6-luna");
		multiEffort.thinking = {
			minLevel: Effort.Low,
			maxLevel: Effort.XHigh,
			defaultLevel: Effort.Medium,
			mode: "effort",
		};
		// Limited-effort Flash-class surface: only off + low.
		const limitedEffort = createOpenAIModel("openai", "deepseek-v4-flash");
		limitedEffort.thinking = {
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
			defaultLevel: Effort.Low,
			mode: "effort",
		};

		const settings = Settings.isolated({
			"task.agentModelOverrides": {
				executor: `${multiEffort.provider}/${multiEffort.id}:xhigh`,
			},
		});

		const modelRegistry = {
			getAll: () => [multiEffort, limitedEffort],
			hasConfiguredProviderAuth: () => false,
			getDiscoverableProviders: () => [],
			getCanonicalModels: () => [],
			getCanonicalModelSelections: () => [],
			resolveCanonicalModel: () => undefined,
		} as unknown as ModelRegistry;

		let selected: SelectionCapture | undefined;
		const selector = createSelector(
			multiEffort,
			settings,
			selection => {
				if (selection.kind === "assignment") selected = selection;
			},
			{ modelRegistry, thinkingLevel: null },
		);
		await Bun.sleep(0);
		setThemeInstance(testTheme);

		const badgeRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(badgeRendered).toContain("EXECUTOR (xhigh)");

		// Open action menu → Executor → reasoning menu.
		selector.handleInput("\n");
		selector.handleInput("\x1b[B");
		selector.handleInput("\n");
		expect(selected).toBeUndefined();

		const thinkingRendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(thinkingRendered).toContain("Reasoning for Executor: xhigh");
		expect(thinkingRendered).not.toContain(`Reasoning for Executor: ${multiEffort.id}`);
		// Provider-neutral max label (must not leak Opus wording onto non-Opus models).
		expect(thinkingRendered).not.toContain("Opus maximum");

		// Enter keeps the badge-aligned level.
		selector.handleInput("\n");
		const selectedAfterEnter = selected;
		if (!selectedAfterEnter) throw new Error("Expected executor selection seeded from badge");
		expect(selectedAfterEnter.role).toBe("executor");
		expect(selectedAfterEnter.thinkingLevel).toBe(ThinkingLevel.XHigh);
		expect(selectedAfterEnter.selector).toBe(`${multiEffort.provider}/${multiEffort.id}:xhigh`);

		// Limited-effort model only surfaces off + low (Flash-class completeness).
		const limitedSelector = createSelector(limitedEffort, Settings.isolated({}), () => {}, {
			thinkingLevel: null,
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		limitedSelector.handleInput("\n");
		limitedSelector.handleInput("\n");
		const limitedRendered = normalizeRenderedText(limitedSelector.render(220).join("\n"));
		expect(limitedRendered).toContain("Reasoning for Default: off");
		expect(limitedRendered).toContain("low");
		expect(limitedRendered).not.toContain("medium");
		expect(limitedRendered).not.toContain("high");
		expect(limitedRendered).not.toContain("xhigh");
	});
});

function countOccurrences(haystack: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let idx = haystack.indexOf(needle);
	while (idx !== -1) {
		count++;
		idx = haystack.indexOf(needle, idx + needle.length);
	}
	return count;
}

function createFastSelector(args: {
	models: Model[];
	settings: Settings;
	isFastForProvider: (provider?: string) => boolean;
	isFastForSubagentProvider?: (provider?: string) => boolean;
	isCurrentModelFastModeActive?: () => boolean;
	isUltrafastForProvider?: (provider?: string, supportsUltrafastTier?: boolean) => boolean;
	isUltrafastForSubagentProvider?: (provider?: string, supportsUltrafastTier?: boolean) => boolean;
	isCurrentModelUltrafastActive?: () => boolean;
	currentModel?: Model;
}): ModelSelectorComponent {
	const { models, settings, isFastForProvider, currentModel } = args;
	// Subagent roles default to the same predicate as the session unless a test
	// exercises the session-vs-subagent tier divergence explicitly.
	const isFastForSubagentProvider = args.isFastForSubagentProvider ?? isFastForProvider;
	const modelRegistry = {
		getAll: () => models,
		hasConfiguredProviderAuth: () => false,
		getDiscoverableProviders: () => [],
		getCanonicalModels: () => [],
		getCanonicalModelSelections: () => [],
		resolveCanonicalModel: () => undefined,
	} as unknown as ModelRegistry;
	const ui = { requestRender: vi.fn() } as unknown as TUI;
	const scoped = models.map(model => ({ model, thinkingLevel: ThinkingLevel.Off }));
	return new ModelSelectorComponent(
		ui,
		currentModel,
		settings,
		modelRegistry,
		scoped,
		() => {},
		() => {},
		{
			isFastForProvider,
			isFastForSubagentProvider,
			isCurrentModelFastModeActive: args.isCurrentModelFastModeActive,
			isUltrafastForProvider: args.isUltrafastForProvider,
			isUltrafastForSubagentProvider: args.isUltrafastForSubagentProvider,
			isCurrentModelUltrafastActive: args.isCurrentModelUltrafastActive,
		},
	);
}

describe("ModelSelector fast-mode indicator", () => {
	beforeAll(async () => {
		testTheme = await loadTestTheme();
	});

	for (const currentUltrafast of [false, true]) {
		test(`ultrafast role badges respect independent subagent tier (current ultrafast: ${currentUltrafast})`, async () => {
			setThemeInstance(testTheme);
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			const selector = createFastSelector({
				models: [model],
				settings: Settings.isolated({
					modelRoles: { default: `${model.provider}/${model.id}:low` },
					"task.agentModelOverrides": { executor: `${model.provider}/${model.id}:high` },
				}),
				isFastForProvider: () => true,
				isUltrafastForProvider: () => true,
				isUltrafastForSubagentProvider: () => !currentUltrafast,
				isCurrentModelUltrafastActive: () => currentUltrafast,
				currentModel: model,
			});
			await Bun.sleep(0);
			setThemeInstance(testTheme);
			const rendered = normalizeRenderedText(selector.render(220).join("\n"));
			expect(rendered).toContain(`DEFAULT (low) ${currentUltrafast ? theme.icon.ultrafast : theme.icon.fast}`);
			expect(rendered).toContain(`EXECUTOR (high) ${currentUltrafast ? theme.icon.fast : theme.icon.ultrafast}`);
			expect(countOccurrences(rendered, theme.icon.ultrafast)).toBe(1);
		});
	}

	test("standalone current-model glyph prefers effective ultrafast over fast", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		const selector = createFastSelector({
			models: [model],
			settings: Settings.isolated({}),
			isFastForProvider: () => true,
			isCurrentModelUltrafastActive: () => true,
			currentModel: model,
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(countOccurrences(rendered, theme.icon.ultrafast)).toBe(1);
	});

	test("AC-1: renders fast glyph after DEFAULT and EXECUTOR badges for priority tier", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { default: `${model.provider}/${model.id}:low` },
			"task.agentModelOverrides": { executor: `${model.provider}/${model.id}:high` },
		});
		const selector = createFastSelector({
			models: [model],
			settings,
			isFastForProvider: () => true,
			currentModel: model,
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const iconFast = theme.icon.fast;
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain(`DEFAULT (low) ${iconFast}`);
		expect(rendered).toContain(`EXECUTOR (high) ${iconFast}`);
		// Duplicate-glyph guard: the current model already carries role glyphs, so no
		// extra standalone active-row glyph is added.
		expect(countOccurrences(rendered, iconFast)).toBe(2);
		// Regression: each badge label and thinking label renders exactly once, in order.
		expect(countOccurrences(rendered, "DEFAULT")).toBe(1);
		expect(countOccurrences(rendered, "EXECUTOR")).toBe(1);
		expect(rendered.indexOf("DEFAULT")).toBeLessThan(rendered.indexOf("(low)"));
		expect(rendered.indexOf("(low)")).toBeLessThan(rendered.indexOf(iconFast));
	});

	test("subagent role glyph reflects the subagent tier, not the session tier", async () => {
		// Regression for #691 round-2 blocker: serviceTier=priority but
		// task.serviceTier=none. DEFAULT (modelRoles) runs in the main session and is
		// fast; EXECUTOR (task.agentModelOverrides) runs under the subagent tier and
		// must show no glyph even with the same anthropic model.
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { default: `${model.provider}/${model.id}:low` },
			"task.agentModelOverrides": { executor: `${model.provider}/${model.id}:high` },
		});
		const selector = createFastSelector({
			models: [model],
			settings,
			isFastForProvider: () => true,
			isFastForSubagentProvider: () => false,
			currentModel: model,
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const iconFast = theme.icon.fast;
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain(`DEFAULT (low) ${iconFast}`);
		expect(rendered).toContain("EXECUTOR (high)");
		expect(rendered).not.toContain(`EXECUTOR (high) ${iconFast}`);
		// Only the main-session DEFAULT row lights the glyph.
		expect(countOccurrences(rendered, iconFast)).toBe(1);
	});
	test("AC-2: claude-only renders fast glyph only on anthropic rows in mixed-provider selector", async () => {
		setThemeInstance(testTheme);
		const anthropic = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!anthropic) throw new Error("Expected anthropic model");
		const openai = createOpenAIModel("openai", "gpt-5-fast-mixed");
		const settings = Settings.isolated({
			modelRoles: { default: `${anthropic.provider}/${anthropic.id}:low` },
			"task.agentModelOverrides": { executor: `${openai.provider}/${openai.id}:high` },
		});
		const selector = createFastSelector({
			models: [anthropic, openai],
			settings,
			isFastForProvider: provider => provider === "anthropic",
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const iconFast = theme.icon.fast;
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain(`DEFAULT (low) ${iconFast}`);
		expect(rendered).toContain("EXECUTOR (high)");
		expect(rendered).not.toContain(`EXECUTOR (high) ${iconFast}`);
		expect(countOccurrences(rendered, iconFast)).toBe(1);
	});

	test("AC-3: none tier renders no fast glyph but keeps badges", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected model");
		const settings = Settings.isolated({
			modelRoles: { default: `${model.provider}/${model.id}:low` },
			"task.agentModelOverrides": { executor: `${model.provider}/${model.id}:high` },
		});
		const selector = createFastSelector({
			models: [model],
			settings,
			isFastForProvider: () => false,
			currentModel: model,
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const iconFast = theme.icon.fast;
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("DEFAULT (low)");
		expect(rendered).toContain("EXECUTOR (high)");
		expect(rendered).not.toContain(iconFast);
	});

	test("AC-4: active non-role current model row shows fast glyph via currentModel", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected model");
		const settings = Settings.isolated({});
		const selector = createFastSelector({
			models: [model],
			settings,
			isFastForProvider: () => true,
			currentModel: model,
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const iconFast = theme.icon.fast;
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).not.toContain("DEFAULT");
		expect(rendered).not.toContain("EXECUTOR");
		expect(rendered).toContain(iconFast);
		expect(countOccurrences(rendered, iconFast)).toBe(1);
	});

	test("AC-7: fast glyph uses theme.icon.fast variant, not a hardcoded emoji", async () => {
		await setTheme("red-claw");
		await setSymbolPreset("ascii");
		try {
			const asciiIcon = theme.icon.fast;
			expect(asciiIcon).not.toBe("\u26a1");
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected model");
			const settings = Settings.isolated({
				modelRoles: { default: `${model.provider}/${model.id}:low` },
			});
			const selector = createFastSelector({
				models: [model],
				settings,
				isFastForProvider: () => true,
				currentModel: model,
			});
			await Bun.sleep(0);
			const rendered = normalizeRenderedText(selector.render(220).join("\n"));
			expect(rendered).toContain(asciiIcon);
			expect(rendered).not.toContain("\u26a1");
		} finally {
			await setSymbolPreset("unicode");
			setThemeInstance(testTheme);
		}
	});

	test("AC-8: unset service tier renders no fast glyph", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected model");
		const settings = Settings.isolated({
			modelRoles: { default: `${model.provider}/${model.id}:low` },
		});
		// serviceTier === undefined is modeled as the predicate returning false everywhere.
		const selector = createFastSelector({
			models: [model],
			settings,
			isFastForProvider: () => false,
			currentModel: model,
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const iconFast = theme.icon.fast;
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		expect(rendered).toContain("DEFAULT (low)");
		expect(rendered).not.toContain(iconFast);
	});

	test("current model's DEFAULT badge uses EFFECTIVE state: no glyph after auto-disable, subagent still on", async () => {
		setThemeInstance(testTheme);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { default: `${model.provider}/${model.id}:low` },
			"task.agentModelOverrides": { executor: `${model.provider}/${model.id}:high` },
		});
		// Intent grants fast (isFastForProvider true), the subagent inherits it, but
		// the current model was auto-disabled (effective false). The DEFAULT badge on
		// the current row must drop its glyph while the EXECUTOR subagent badge keeps it.
		const selector = createFastSelector({
			models: [model],
			settings,
			isFastForProvider: () => true,
			isFastForSubagentProvider: () => true,
			isCurrentModelFastModeActive: () => false,
			currentModel: model,
		});
		await Bun.sleep(0);
		setThemeInstance(testTheme);
		const iconFast = theme.icon.fast;
		const rendered = normalizeRenderedText(selector.render(220).join("\n"));
		// Current-model DEFAULT badge: no glyph (effective off).
		expect(rendered).toContain("DEFAULT (low)");
		expect(rendered).not.toContain(`DEFAULT (low) ${iconFast}`);
		// Subagent EXECUTOR badge: glyph present (inherited intent).
		expect(rendered).toContain(`EXECUTOR (high) ${iconFast}`);
	});
});

describe("MiniMax reasoning menus", () => {
	for (const provider of ["minimax", "minimax-cn", "minimax-code", "minimax-code-cn"] as const) {
		for (const temporaryOnly of [false, true]) {
			test(`${provider}: M3 offers on/off for ${temporaryOnly ? "temporary" : "default"} selection`, async () => {
				setThemeInstance(testTheme);
				const model = getBundledModel(provider, "MiniMax-M3");
				let selected: SelectionCapture | undefined;
				const selector = createSelector(
					model,
					Settings.isolated({}),
					selection => {
						selected = selection;
					},
					{ temporaryOnly },
				);
				await Bun.sleep(0);
				setThemeInstance(testTheme);
				selector.handleInput("\n");
				if (!temporaryOnly) selector.handleInput("\n");
				expect(selected).toBeUndefined();
				const rendered = normalizeRenderedText(selector.render(220).join("\n"));
				expect(rendered).toContain("off — Disable thinking (disabled)");
				expect(rendered).toContain("on — Enable thinking (adaptive)");
				expect(rendered).not.toContain("Deep reasoning");
				expect(rendered).not.toContain("~16k");
				selector.handleInput("\x1b[B");
				selector.handleInput("\n");
				expect(selected?.thinkingLevel).toBe(ThinkingLevel.High);
				expect(selected?.role).toBe(temporaryOnly ? null : "default");
			});
		}

		test(`${provider}: M2.x explains always-on reasoning and skips effort selection`, async () => {
			setThemeInstance(testTheme);
			const model = getBundledModel(provider, "MiniMax-M2.7");
			let selected: SelectionCapture | undefined;
			const selector = createSelector(model, Settings.isolated({}), selection => {
				selected = selection;
			});
			await Bun.sleep(0);
			setThemeInstance(testTheme);
			selector.handleInput("\n");
			expect(normalizeRenderedText(selector.render(220).join("\n"))).toContain(
				"Reasoning: always on; effort control is unsupported",
			);
			selector.handleInput("\n");
			expect(selected?.model).toBe(model);
		});

		test(`${provider}: reasoning selector labels the enabled state on, including scope confirmation`, () => {
			setThemeInstance(testTheme);
			const selector = new ThinkingSelectorComponent(
				ThinkingLevel.High,
				[ThinkingLevel.Off, ThinkingLevel.High],
				() => {},
				() => {},
				getBundledModel(provider, "MiniMax-M3"),
			);
			const rendered = normalizeRenderedText(selector.render(120).join("\n"));
			expect(rendered).toContain("on");
			expect(rendered).toContain("adaptive");
			expect(rendered).not.toContain("Deep reasoning");
			selector.handleInput("\n");
			expect(normalizeRenderedText(selector.render(120).join("\n"))).toContain("Reasoning effort: on");
		});
	}
});
