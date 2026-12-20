import { beforeAll, describe, expect, test, vi } from "bun:test";
import type { Model } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai";
import type { TUI } from "@gajae-code/tui";
import { getKeybindings, setKeybindings, visibleWidth } from "@gajae-code/tui";
import { KeybindingsManager } from "../src/config/keybindings";
import type { ModelProfileDefinition } from "../src/config/model-profiles";
import type { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { ModelSelectorComponent, type ModelSelectorInitialView } from "../src/modes/components/model-selector";
import { setThemeInstance } from "../src/modes/theme/theme";
import { loadTestTheme } from "./helpers/test-theme";

const bundled = getBundledModel("openai", "gpt-4o");
if (!bundled) throw new Error("Expected bundled openai/gpt-4o");
const base = bundled;

function model(provider: string, id: string, name = id): Model {
	return { ...base, provider, id, name, output: ["text"], input: ["text", "image"] } as Model;
}
const alpha = model("provider-a", "default", "Default A");
const beta = model("provider-b", "shared", "Shared B");
const alphaShared = model("provider-a", "shared", "Shared A");

function profile(name: string, displayName?: string): ModelProfileDefinition {
	return {
		name,
		...(displayName ? { displayName } : {}),
		requiredProviders: ["provider-a"],
		modelMapping: { default: `${alpha.provider}/${alpha.id}` },
		source: "user",
	} as ModelProfileDefinition;
}

function createRegistry(
	models: readonly Model[] = [alpha, beta],
	profiles: readonly ModelProfileDefinition[] = [],
): ModelRegistry & { refresh: ReturnType<typeof vi.fn>; refreshStatic: ReturnType<typeof vi.fn> } {
	const profileMap = new Map(profiles.map(item => [item.name, item] as const));
	return {
		refresh: vi.fn(async () => {}),
		refreshStatic: vi.fn(async () => {}),
		getError: () => undefined,
		getAvailable: () => [...models],
		getAll: () => [...models],
		hasConfiguredProviderAuth: (provider: string) => models.some(item => item.provider === provider),
		getDiscoverableProviders: () => [],
		getCanonicalModels: () => [],
		getCanonicalModelSelections: () => [],
		resolveCanonicalModel: () => undefined,
		getModelProfiles: () => new Map(profileMap),
		getModelProfile: (name: string) => profileMap.get(name),
		getAvailableModelProfileNames: () => [...profileMap.keys()],
		getApiKeyForProvider: async () => "key",
		getApiKey: async () => "key",
		onCatalogChanged: () => () => {},
		getProviderDiscoveryState: () => undefined,
	} as unknown as ModelRegistry & { refresh: ReturnType<typeof vi.fn>; refreshStatic: ReturnType<typeof vi.fn> };
}

function createSelector(
	options: {
		registry?: ModelRegistry;
		settings?: Settings;
		models?: readonly Model[];
		profiles?: readonly ModelProfileDefinition[];
		currentModel?: Model;
		activeModelProfile?: string;
		initialView?: ModelSelectorInitialView;
		temporaryOnly?: boolean;
		onSelect?: (selection: unknown) => void | Promise<void>;
		onCancel?: () => void;
		roleRate?: (model: Model) => number | null;
	} = {},
) {
	const onSelect = vi.fn(options.onSelect ?? (() => {}));
	const onCancel = vi.fn(options.onCancel ?? (() => {}));
	const ui = { requestRender: vi.fn(), requestLayoutRender: vi.fn() } as unknown as TUI;
	const registry = options.registry ?? createRegistry(options.models ?? [alpha, beta], options.profiles ?? []);
	const selector = new ModelSelectorComponent(
		ui,
		options.currentModel,
		options.settings ?? Settings.isolated(),
		registry,
		[],
		onSelect,
		onCancel,
		{
			initialView: options.initialView,
			activeModelProfile: options.activeModelProfile,
			roleRate: options.roleRate,
			temporaryOnly: options.temporaryOnly,
		},
	);
	return { selector, onSelect, onCancel, ui, registry };
}

const rendered = (selector: ModelSelectorComponent, width = 140): string =>
	selector
		.render(width)
		.map(line => Bun.stripANSI(line))
		.join("\n");

beforeAll(async () => {
	setThemeInstance(await loadTestTheme());
});

describe("roles-first /model landing", () => {
	test("default view renders the Models sidebar and Model roles pane", async () => {
		const settings = Settings.isolated();
		settings.setGlobalModelRole("default", `${alpha.provider}/${alpha.id}:high`);
		settings.set("task.agentModelOverrides", { executor: `${beta.provider}/${beta.id}:low` });
		const { selector } = createSelector({ settings });
		await Bun.sleep(0);

		const text = rendered(selector);
		expect(text).toContain("Models");
		expect(text).toMatch(/Roles 2\/\d+/);
		expect(text).toContain("All models 2");
		expect(text).toMatch(/provider-a 1/);
		expect(text).toMatch(/provider-b 1/);
		expect(text).toContain("Model roles");
		expect(text).toContain("Preset: custom");
		expect(text).toContain("Roles: all | assigned | auto | agents | cycle");
		expect(text).toContain("DEFAULT");
		expect(text).toContain(`${alpha.provider}/${alpha.id}`);
		expect(text).toContain("high");
		expect(text).toContain("EXECUTOR");
		expect(text).toContain(`${beta.provider}/${beta.id}`);
		expect(text).toContain("low");
		expect(text).toContain("ARCHITECT");
		expect(text).toContain("Inherited:");
		expect(text).toContain("IMAGE");
		expect(text).toContain("+ New role...");
		expect(text).toContain("↑↓ rows");
		expect(text).toContain("f fallback");
		expect(text).toContain("s save preset");
		expect(text).not.toContain("Model presets");
		selector.dispose();
	});

	test("Enter opens the picker preselected to the exact assignment and Escape leaves settings unchanged", async () => {
		const settings = Settings.isolated();
		settings.setGlobalModelRole("default", `${beta.provider}/${beta.id}:high`);
		const before = settings.getGlobal("modelRoles");
		const { selector, onSelect } = createSelector({ settings, models: [alpha, beta] });
		await Bun.sleep(0);

		selector.handleInput("\r");
		const picker = rendered(selector);
		expect(picker).toContain("Choose role model");
		expect(picker).toContain("Selected:");
		expect(picker).toContain(`${beta.provider}/${beta.id}`);
		expect(picker).not.toContain("Selected: provider-a/default");

		selector.handleInput("no such model");
		const noMatch = rendered(selector);
		expect(noMatch).toContain("No matching models");
		selector.handleInput("\r");
		expect(rendered(selector)).toContain("No matching models");
		selector.handleInput("\x1b");
		expect(rendered(selector)).toContain("Model roles");
		expect(rendered(selector)).not.toContain("Choose role model");
		expect(onSelect).not.toHaveBeenCalled();
		expect(settings.getGlobal("modelRoles")).toEqual(before);
		selector.dispose();
	});

	test("duplicate model ids stay provider-qualified and selection applies to the target role only", async () => {
		const settings = Settings.isolated();
		settings.setGlobalModelRole("default", `${alpha.provider}/${alpha.id}:high`);
		settings.set("task.agentModelOverrides", { executor: `${beta.provider}/${beta.id}:low` });
		const { selector, onSelect } = createSelector({
			settings,
			models: [alpha, alphaShared, beta],
		});
		await Bun.sleep(0);

		// Move from DEFAULT to EXECUTOR.
		selector.handleInput("\x1b[B");
		selector.handleInput("\r");
		const picker = rendered(selector);
		expect(picker).toContain("Selected:");
		expect(picker).toContain(`${beta.provider}/${beta.id}`);
		expect(picker).not.toContain("Selected: provider-a/shared");

		// Move up from preselect provider-b/shared to provider-a/shared and apply once.
		selector.handleInput("\x1b[A");
		selector.handleInput("\r");
		expect(rendered(selector)).toContain("Model roles");
		selector.handleInput("s");
		await Bun.sleep(0);

		expect(settings.getGlobal("modelRoles")?.default).toBe(`${alpha.provider}/${alpha.id}:high`);
		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: `${alphaShared.provider}/${alphaShared.id}`,
		});
		expect(onSelect).not.toHaveBeenCalled();
		selector.dispose();
	});

	test("Escape discards draft edits (fallback, thinking, clear, cycle, limit) without touching defaults", async () => {
		const settings = Settings.isolated();
		settings.setGlobalModelRole("default", `${alpha.provider}/${alpha.id}:high`);
		const beforeRoles = settings.getGlobal("modelRoles");
		const beforeCycle = settings.getGlobal("cycleOrder");
		const beforeLimit = settings.getGlobal("compaction.thresholdTokens");
		const { selector } = createSelector({ settings });
		await Bun.sleep(0);

		selector.handleInput("f"); // append fallback
		selector.handleInput("\r");
		selector.handleInput("\x1b[A");
		selector.handleInput("\r");
		selector.handleInput("t"); // thinking cycle
		selector.handleInput("c"); // cycle toggle
		selector.handleInput("l"); // compaction limit
		selector.handleInput("x"); // clear primary draft
		selector.handleInput("\x1b");

		expect(settings.getGlobal("modelRoles")).toEqual(beforeRoles);
		expect(settings.getGlobal("cycleOrder")).toEqual(beforeCycle);
		expect(settings.getGlobal("compaction.thresholdTokens")).toEqual(beforeLimit);
		selector.dispose();
	});

	test("sidebar switches to All models and provider-filtered model browsing", async () => {
		const settings = Settings.isolated();
		const first = createSelector({ settings, models: [alpha, beta] });
		await Bun.sleep(0);
		// Left focuses the sidebar (Roles -> All models -> Enter).
		first.selector.handleInput("\x1b[D");
		first.selector.handleInput("\x1b[B");
		first.selector.handleInput("\r");
		await Bun.sleep(10);
		expect(first.selector.__testViewMode()).toBe("models");
		expect(rendered(first.selector)).toContain(`${alpha.provider}/${alpha.id}`);
		first.selector.dispose();

		const second = createSelector({ settings, models: [alpha, beta] });
		await Bun.sleep(0);
		second.selector.handleInput("\x1b[D");
		second.selector.handleInput("\x1b[B");
		second.selector.handleInput("\x1b[B"); // provider-a
		second.selector.handleInput("\r");
		await Bun.sleep(10);
		expect(second.selector.__testViewMode()).toBe("models");
		const text = rendered(second.selector);
		expect(text).toContain("Default A");
		expect(text).not.toContain("Shared B");
		second.selector.dispose();
	});

	test("narrow widths truncate every line without control injection", async () => {
		const settings = Settings.isolated();
		const dirty = model("provider\n\u001b[2J", "id\t", "name\r");
		settings.setGlobalModelRole("default", `${dirty.provider}/${dirty.id}`);
		const { selector } = createSelector({ settings, models: [dirty, alpha, beta] });
		await Bun.sleep(0);
		for (const width of [1, 2, 20, 28, 40, 71, 72, 80, 140]) {
			const lines = selector.render(width);
			if (width > 0) {
				for (const line of lines) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
					expect(line).not.toMatch(/[\r\n\t\x07]/);
				}
			}
		}
		const narrow = rendered(selector, 28);
		expect(narrow).toContain("Model roles");
		expect(narrow).toContain("DEFAULT");
		selector.dispose();
	});

	test("remapped selection keys still drive the roles landing and picker", async () => {
		const previous = getKeybindings();
		try {
			setKeybindings(
				KeybindingsManager.inMemory({ "tui.select.down": "j", "tui.select.up": "k", "tui.select.confirm": "f" }),
			);
			const settings = Settings.isolated();
			settings.setGlobalModelRole("default", `${alpha.provider}/${alpha.id}`);
			const { selector } = createSelector({ settings, models: [alpha, beta] });
			await Bun.sleep(0);
			selector.handleInput("j");
			selector.handleInput("k");
			selector.handleInput("f");
			expect(rendered(selector)).toContain("Choose role model");
			selector.handleInput("j");
			selector.handleInput("f");
			selector.handleInput("s");
			await Bun.sleep(0);
			expect(settings.getGlobal("modelRoles")?.default).toBe(`${beta.provider}/${beta.id}`);
			selector.dispose();
		} finally {
			setKeybindings(previous);
		}
	});

	test("p opens the saved preset switcher from the Roles landing", async () => {
		const settings = Settings.isolated();
		const { selector } = createSelector({
			settings,
			profiles: [profile("alpha-one", "Alpha One"), profile("beta-one", "Beta One")],
		});
		await Bun.sleep(0);
		expect(rendered(selector)).toContain("Model roles");
		selector.handleInput("p");
		const text = rendered(selector);
		expect(text).toContain("Switch to model preset");
		expect(text).toContain("alpha-one");
		selector.dispose();
	});

	test("temporary-only browsing remains a session-scoped model pick instead of the roles landing", async () => {
		const settings = Settings.isolated();
		settings.setGlobalModelRole("default", `${alpha.provider}/${alpha.id}:high`);
		const before = settings.getGlobal("modelRoles");
		const { selector, onSelect } = createSelector({
			settings,
			models: [alpha],
			initialView: "roles",
			temporaryOnly: true,
		});
		await Bun.sleep(0);
		expect(rendered(selector)).not.toContain("Model roles");
		expect(rendered(selector)).toContain(`${alpha.provider}/${alpha.id}`);
		selector.handleInput("\r");
		expect(settings.getGlobal("modelRoles")).toEqual(before);
		expect(onSelect).toHaveBeenCalledTimes(1);
		selector.dispose();
	});
});

describe("Switch to model preset picker", () => {
	test("renders plain saved names with the current row highlighted", async () => {
		const settings = Settings.isolated();
		const { selector } = createSelector({
			settings,
			profiles: [profile("alpha-one", "Alpha One"), profile("beta-one", "Beta One")],
			initialView: "preset-picker",
			activeModelProfile: "beta-one",
		});
		const text = rendered(selector);
		expect(text).toContain("Switch to model preset");
		expect(text).toContain("alpha-one");
		expect(text).toContain("beta-one");
		expect(text).toContain("(current)");
		expect(text).toContain("up/down navigate  enter select  esc cancel");
		const currentLine = selector
			.render(80)
			.map(line => Bun.stripANSI(line))
			.find(line => line.includes("(current)"));
		expect(currentLine).toContain("❯");
		selector.dispose();
	});

	test("up/down wraps, Enter switches exactly once and Escape cancels without selection", async () => {
		const settings = Settings.isolated();
		const selected: unknown[] = [];
		const { selector, onCancel } = createSelector({
			settings,
			profiles: [profile("alpha-one", "Alpha One"), profile("beta-one", "Beta One")],
			initialView: "preset-picker",
			activeModelProfile: "beta-one",
			onSelect: selection => {
				selected.push(selection);
			},
		});
		selector.handleInput("\x1b[B"); // wrap beta -> alpha
		selector.handleInput("\x1b[A"); // alpha -> beta
		selector.handleInput("\r");
		selector.handleInput("\r");
		selector.handleInput("\x1b");
		expect(selected).toEqual([{ kind: "profile", profileName: "beta-one", setDefault: false }]);
		expect(onCancel).not.toHaveBeenCalled();
		selector.dispose();

		const cancelSelection = vi.fn();
		const cancel = createSelector({
			settings,
			profiles: [profile("alpha-one")],
			initialView: "preset-picker",
			onSelect: cancelSelection,
		});
		cancel.selector.handleInput("\x1b");
		expect(cancel.onCancel).toHaveBeenCalledTimes(1);
		expect(cancelSelection).not.toHaveBeenCalled();
		cancel.selector.dispose();
	});

	test("empty presets show guidance and cannot be selected", async () => {
		const settings = Settings.isolated();
		const { selector, onSelect, onCancel } = createSelector({
			settings,
			profiles: [],
			initialView: "preset-picker",
		});
		const text = rendered(selector);
		expect(text).toContain("Switch to model preset");
		expect(text).toContain("No saved model presets.");
		expect(text).toContain("~/.gjc/agent/models.yml");
		expect(text).toContain("gjc --mpreset");
		selector.handleInput("\x1b[B");
		selector.handleInput("\r");
		expect(onSelect).not.toHaveBeenCalled();
		selector.handleInput("\x1b");
		expect(onCancel).toHaveBeenCalledTimes(1);
		selector.dispose();
	});

	test("narrow preset picker lines stay within width", async () => {
		const { selector } = createSelector({
			settings: Settings.isolated(),
			profiles: [profile("alpha-one-with-a-very-long-preset-name", "Alpha One With A Long Name")],
			initialView: "preset-picker",
		});
		for (const width of [1, 10, 24, 40, 80]) {
			for (const line of selector.render(width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
		selector.dispose();
	});
});
