import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { getBundledModel, type Model } from "@gajae-code/ai";
import { restoreConcurrentProfileOverrides } from "@gajae-code/coding-agent/config/model-profile-activation";
import type { ModelProfileDefinition } from "@gajae-code/coding-agent/config/model-profiles";
import type { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import type { ModelSelectorValue } from "@gajae-code/coding-agent/config/model-selector-value";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	type ModelRoleDefaultsChange,
	type ModelRoleProfileChainChange,
	ModelSelectorComponent,
	type ModelSelectorSelection,
} from "@gajae-code/coding-agent/modes/components/model-selector";
import { setThemeInstance, theme } from "@gajae-code/coding-agent/modes/theme/theme";
import { getKeybindings, setKeybindings, type TUI, visibleWidth } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { KeybindingsManager } from "../src/config/keybindings";
import { loadTestTheme } from "./helpers/test-theme";

const o3 = getBundledModel("openai", "o3")!;
const gpt4o = getBundledModel("openai", "gpt-4o")!;
const gpt4oMini = getBundledModel("openai", "gpt-4o-mini")!;
const claude = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const DEFAULT_MODELS: Model[] = [o3, gpt4o, gpt4oMini, claude];
const id = (model: Model): string => `${model.provider}/${model.id}`;
const down = "\x1b[B";
const enter = "\r";
const esc = "\x1b";
const enterText = (text: string): string[] => [...text];

function invertedBadge(label: string, color: Parameters<typeof theme.getFgAnsi>[0]): string {
	const bgAnsi = theme.getFgAnsi(color).replace(/\x1b\[38;/g, "\x1b[48;");
	return `${bgAnsi}\x1b[30m ${label} \x1b[39m\x1b[49m`;
}

function roleRow(rawLines: string[], tag: string): { plain: string; raw: string } {
	const plainLines = rawLines.map(line => Bun.stripANSI(line));
	const index = plainLines.findIndex(line => line.includes(tag));
	expect(index).toBeGreaterThanOrEqual(0);
	return { plain: plainLines[index]!, raw: rawLines[index]! };
}

function expectAssignHeader(
	rawLines: string[],
	label: string,
	color: Parameters<typeof theme.getFgAnsi>[0],
	slot: string,
): void {
	const plainLines = rawLines.map(line => Bun.stripANSI(line));
	const index = plainLines.findIndex(line => line.includes("Assign"));
	expect(index).toBeGreaterThanOrEqual(0);
	expect(plainLines[index]).toContain(`Assign ${label} · ${slot}`);
	expect(rawLines[index]).toContain(invertedBadge(label, color));
	expect(rawLines[index]).toContain(slot);
}

let previousTheme: typeof theme;
beforeAll(async () => {
	previousTheme = theme;
	setThemeInstance(await loadTestTheme());
});
afterAll(() => setThemeInstance(previousTheme));

async function settle(): Promise<void> {
	for (let i = 0; i < 8; i++) await Bun.sleep(0);
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for settings update");
		await Bun.sleep(5);
	}
}

function createSelector(
	settings: Settings,
	models: readonly Model[] = DEFAULT_MODELS,
	options: {
		temporaryOnly?: boolean;
		currentThinkingLevel?: ThinkingLevel;
		activeModelProfile?: string;
		profiles?: ReadonlyMap<string, ModelProfileDefinition>;
		roleRate?: (model: Model) => number | null;
		configuredDefaultChain?: readonly string[];
		currentModel?: Model;
		sessionDefaultChain?: readonly string[];
		/** When set, the catalog stays empty until this promise resolves. */
		catalogGate?: Promise<void>;
		onRoleDefaultsChanged?: (change: ModelRoleDefaultsChange) => void;
		getAgentModelOverrides?: () => Readonly<Record<string, ModelSelectorValue>> | undefined;
		onProfileRoleChainCommit?: (change: ModelRoleProfileChainChange) => boolean | Promise<boolean>;
	} = {},
) {
	const profiles = options.profiles ?? new Map<string, ModelProfileDefinition>();
	const catalogGate = options.catalogGate;
	let catalogReady = !catalogGate;
	void catalogGate?.then(() => {
		catalogReady = true;
	});
	const registry = {
		getAll: () => (catalogReady ? models : []),
		getAvailable: () => (catalogReady ? models : []),
		getCanonicalModelSelections: () => [],
		getDiscoverableProviders: () => [],
		hasConfiguredProviderAuth: () => false,
		getModelProfile: (name: string) => profiles.get(name),
		getModelProfiles: () => profiles,
		getError: () => undefined,
		refresh: async () => {
			await catalogGate;
			catalogReady = true;
		},
		refreshProvider: async () => {},
		onCatalogChanged: () => () => {},
	} as unknown as ModelRegistry;
	const selections: ModelSelectorSelection[] = [];
	const changes: ModelRoleDefaultsChange[] = [];
	let cancelled = 0;
	const selector = new ModelSelectorComponent(
		{ requestRender() {}, requestLayoutRender() {} } as unknown as TUI,
		options.currentModel ?? models[0],
		settings,
		registry,
		options.catalogGate ? [] : models.map(model => ({ model })),
		selection => {
			selections.push(selection);
		},
		() => {
			cancelled++;
		},
		{
			rolesFirst: true,
			temporaryOnly: options.temporaryOnly,
			currentThinkingLevel: options.currentThinkingLevel,
			activeModelProfile: options.activeModelProfile,
			roleRate: options.roleRate,
			configuredDefaultChain: options.configuredDefaultChain,
			sessionDefaultChain: options.sessionDefaultChain,
			getAgentModelOverrides: options.getAgentModelOverrides,
			onProfileRoleChainCommit: options.onProfileRoleChainCommit,
			onRoleDefaultsChanged: change => {
				changes.push(change);
				options.onRoleDefaultsChanged?.(change);
			},
		},
	);
	const press = (...keys: string[]) => {
		for (const key of keys) selector.handleInput(key);
	};
	const view = (width = 120) => {
		const lines = selector.render(width);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		return Bun.stripANSI(lines.join("\n"));
	};
	return { selector, settings, selections, changes, press, view, cancelled: () => cancelled };
}

test("role row actions edit the displayed session default chain instead of hidden settings", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(claude));
	const s = createSelector(settings, DEFAULT_MODELS, {
		currentThinkingLevel: ThinkingLevel.High,
		sessionDefaultChain: [`${id(o3)}:high`, `${id(gpt4o)}:low`],
	});
	await settle();

	const rendered = s.view(140);
	expect(rendered).toContain(`${id(o3)} (high)`);
	expect(rendered).toContain("retry 1");
	expect(rendered).toContain(`${id(gpt4o)} (low)`);
	s.press(down, "x");
	await settle();
	expect(settings.getModelRole("default")).toBe(`${id(o3)}:high`);
});

test("Roles renders fallback retry rows, cycle/compaction footer, and stays bounded at narrow widths", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", [id(o3), id(gpt4o)]);
	settings.set("task.agentModelOverrides", { executor: id(gpt4oMini) });
	const s = createSelector(settings);
	await settle();

	const rendered = s.view(140);
	expect(rendered).toContain("Role       Model / thinking");
	expect(rendered).toContain("DEFAULT");
	expect(rendered).toContain("retry 1");
	expect(rendered).toContain(id(gpt4o));
	expect(rendered).toContain("Cycle: default");
	expect(rendered).toContain("Compaction: default");
	expect(rendered).toContain("[ ] reorder");
	expect(rendered).toContain("c cycle");

	// Narrow terminals keep every line bounded and still show the selected role cursor.
	const narrow = s.view(28);
	expect(narrow).toContain("›  DEFAULT");
});

test("Roles preserves an unresolved retry label and keeps black badges readable", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", [id(o3), "inherits.invalid/missing"]);
	const s = createSelector(settings);
	await settle();
	expect(
		s
			.view()
			.split("\n")
			.find(line => line.includes("retry 1")),
	).toMatch(/retry 1\s+inherits\.invalid\/missing \(unavailable\)/);
	const palette = theme.getSvgPalette();
	const colors = spyOn(theme, "getSvgPalette").mockReturnValue({ ...palette, muted: "#000000" });
	try {
		expect(roleRow(s.selector.render(120), "ARCHITECT").raw).toContain("\x1b[97m ARCHITECT ");
	} finally {
		colors.mockRestore();
	}
});

test("Roles renders built-in roles as 11-cell badges and keeps role colors through selection", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(o3));
	settings.setGlobalModelRole("image", id(o3));
	settings.setGlobalModelRole("fast", id(o3));
	settings.set("task.agentModelOverrides", {
		executor: id(o3),
		architect: id(o3),
		planner: id(o3),
		critic: id(o3),
	});
	const s = createSelector(settings);
	await settle();

	const builtins = [
		["DEFAULT", "success"],
		["EXECUTOR", "accent"],
		["ARCHITECT", "muted"],
		["PLANNER", "warning"],
		["CRITIC", "error"],
		["IMAGE", "mdLink"],
	] as const;
	const assertRows = (selectedTag: string): void => {
		const rawLines = s.selector.render(80);
		for (const [tag, color] of builtins) {
			const row = roleRow(rawLines, tag);
			expect(row.raw).toContain(invertedBadge(tag.padEnd(9), color));
			expect(row.plain.indexOf(tag)).toBe(3);
			expect(row.plain.indexOf("openai/")).toBe(14);
			if (tag === selectedTag) {
				expect(row.plain.startsWith("› ")).toBe(true);
				expect(row.raw).toContain(theme.fg("accent", "› "));
				expect(row.raw).toContain(theme.fg("dim", "openai/") + theme.fg("accent", "o3"));
			} else {
				expect(row.raw).not.toContain(theme.fg("accent", "› "));
				expect(row.raw).toContain(theme.fg("dim", "openai/") + theme.fg("text", "o3"));
				expect(row.raw).not.toContain(theme.fg("accent", "o3"));
			}
		}
		const customRow = roleRow(rawLines, "fast");
		expect(customRow.plain.indexOf("fast")).toBe(2);
		expect(customRow.plain).not.toContain("FAST");
		expect(customRow.raw).not.toContain("\x1b[48;");
		expect(customRow.plain.indexOf("openai/")).toBe(14);
	};

	assertRows("DEFAULT");
	for (const [tag] of builtins.slice(1)) {
		s.press(down);
		assertRows(tag);
	}
});

test("Roles shows full long resolved labels at wide widths, truncates to one line when narrow, and restores on widen", async () => {
	const longModel: Model = {
		...o3,
		provider: "opengateway",
		id: "deepseek/deepseek-v4.1-flash-eco",
		name: "DeepSeek V4.1 Flash Eco",
	};
	const fullLabel = "opengateway/deepseek/deepseek-v4.1-flash-eco (high)";
	expect(fullLabel.length).toBeGreaterThan(48);
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", `${id(longModel)}:high`);
	const s = createSelector(settings, [...DEFAULT_MODELS, longModel]);
	await settle();

	const wide = s.view(140);
	expect(wide.split("\n").filter(line => line.includes("opengateway"))).toEqual([expect.stringContaining(fullLabel)]);

	const narrowRows = s
		.view(48)
		.split("\n")
		.filter(line => line.includes("opengateway"));
	expect(narrowRows).toHaveLength(1);
	expect(narrowRows[0]).toContain("…");
	expect(narrowRows[0]).not.toContain(fullLabel);

	expect(s.view(140)).toBe(wide);
});

test("f adds a fallback retry, rejects duplicates, Esc cancels without settings changes", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(o3));
	const s = createSelector(settings);
	await settle();

	// Open picker from Roles default, search a model, and confirm.
	s.press("f", ...enterText("mini"), enter);
	await settle();
	expect(settings.getModelRole("default")).toEqual([id(o3), id(gpt4oMini)]);
	expect(s.view()).toContain("retry 1");
	expect(s.selections).toEqual([]);

	// Escape from a picker backs out to Roles without modifying settings.
	const before = structuredClone(settings.getGlobal("modelRoles"));
	// Selected row is now retry 1; move to primary and try to add a duplicate fallback.
	s.press("\x1b[A");
	s.press("f", ...enterText("mini"), enter);
	await settle();
	expect(s.view()).toContain("Already in chain");
	expect(settings.getModelRole("default")).toEqual([id(o3), id(gpt4oMini)]);

	// Add then cancel; disk/global state must remain unchanged.
	s.press("f", ...enterText("gpt-4o"), esc);
	await settle();
	expect(s.view()).toContain("retry 1");
	expect(settings.getGlobal("modelRoles")).toEqual(before);

	// Clearing a retry row preserves the primary and clamps focus to it; clearing the primary removes the role.
	s.press(down, "x");
	await settle();
	expect(settings.getModelRole("default")).toBe(id(o3));
	s.press("x");
	await settle();
	expect(settings.getModelRole("default")).toBeUndefined();
	expect(s.view()).toContain("Unassigned");
});

test("retry rows replace, reorder, and cycle role thinking effort", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", [id(o3), id(gpt4o), id(gpt4oMini)]);
	const s = createSelector(settings);
	await settle();
	expect(s.view()).toContain("retry 2");

	s.press(down, down, "[");
	await settle();
	expect(settings.getModelRole("default")).toEqual([id(o3), id(gpt4oMini), id(gpt4o)]);
	expect(s.view()).toContain("retry 2");

	s.press("]");
	await settle();
	expect(settings.getModelRole("default")).toEqual([id(o3), id(gpt4o), id(gpt4oMini)]);

	// Replace retry 1 with a different model while preserving the tail.
	s.press("\x1b[A", enter, ...enterText("claude-sonnet-4-5"), enter);
	await settle();
	expect(settings.getModelRole("default")).toEqual([id(o3), id(claude), id(gpt4oMini)]);

	// Cycle thinking effort on the primary o3 row: Inherit -> off.
	s.press("\x1b[A", "t");
	await settle();
	expect(settings.getModelRole("default")).toEqual([`${id(o3)}:off`, id(claude), id(gpt4oMini)]);
	expect(s.view()).toContain("(off)");
	s.press("t");
	await settle();
	expect(settings.getModelRole("default")).toEqual([`${id(o3)}:minimal`, id(claude), id(gpt4oMini)]);
});

test("cycle membership, cycle order, compaction limit, and custom roles persist", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(o3));
	settings.setGlobalModelRole("fast", id(gpt4o));
	const s = createSelector(settings);
	await settle();

	// default is in the initial cycle; toggling removes and re-adding restores it.
	s.press("c");
	await settle();
	expect(settings.get("cycleOrder")).toEqual([]);
	s.press("c");
	await settle();
	expect(settings.get("cycleOrder")).toEqual(["default"]);

	// Agent override rows (not modelRoles) cannot join the cycle.
	s.press(down, "c");
	expect(s.view()).toContain("Cycle uses text model roles only");

	// Add the custom fast role to the cycle and move it ahead of default.
	const selectFast = () => {
		for (let i = 0; i < 10; i++) {
			if (s.view().includes("› fast")) return;
			s.press(down);
		}
		throw new Error("fast row not reachable");
	};
	selectFast();
	s.press("c");
	await settle();
	expect(settings.get("cycleOrder")).toEqual(["default", "fast"]);
	s.press("[");
	await settle();
	expect(settings.get("cycleOrder")).toEqual(["fast", "default"]);
	expect(s.view()).toContain("Cycle: fast > default");

	// l cycles compaction threshold from default (-1) to 25000.
	s.press("l");
	await settle();
	expect(settings.get("compaction.thresholdTokens")).toBe(25000);
	expect(s.view()).toContain("Compaction: 25000 tokens");

	// n creates a lowercase custom role and immediately opens its picker.
	s.press("n", ...enterText("deep"), enter, ...enterText("mini"), enter);
	await settle();
	expect(settings.getModelRole("deep")).toBe(id(gpt4oMini));
	expect(s.view()).toContain("deep");

	// Invalid/duplicate names are rejected without changing settings.
	s.press("n", ...enterText("deep"), enter);
	expect(s.view()).toContain("Choose a unique lowercase name");
	s.press(esc);
});

test("image role rows use alternative labels, image-only picker filtering, and availability-only note", async () => {
	const imageOne: Model = {
		...gpt4o,
		id: "img-one",
		name: "Image One",
		input: ["text", "image"],
		output: ["image"],
	};
	const imageTwo: Model = { ...imageOne, id: "img-two", name: "Image Two" };
	const models = [...DEFAULT_MODELS, imageOne, imageTwo];
	const settings = Settings.isolated();
	settings.setGlobalModelRole("image", [id(imageOne), id(imageTwo)]);
	const s = createSelector(settings, models);
	await settle();
	// Move from default to the image role row (default, executor, architect, planner, critic, image).
	s.press(down, down, down, down, down);
	const rendered = s.view(140);
	expect(rendered).toContain("alt 1");
	expect(rendered).toContain("f add alternative");
	expect(rendered).toContain("no retry on request failure");

	s.press("f");
	const picker = s.view(140);
	expectAssignHeader(s.selector.render(140), "IMAGE", "mdLink", "alternative 2");
	expect(picker).toContain("img-one");
	expect(picker).not.toContain("claude-sonnet-4-5");
});

test("active preset shows the effective preset default instead of the catalog-first model", async () => {
	const deepseek: Model = {
		...gpt4o,
		provider: "deepseek",
		id: "deepseek-v3",
		name: "DeepSeek V3",
	};
	const profile: ModelProfileDefinition = {
		name: "deepseekmaxxing",
		displayName: "DeepSeek Maxxing",
		requiredProviders: ["deepseek"],
		modelMapping: { default: id(deepseek) },
		source: "user",
	};
	const settings = Settings.isolated({ modelRoles: { default: id(claude) } });
	settings.override("modelRoles", { default: id(deepseek) });
	const s = createSelector(settings, [claude, deepseek], {
		activeModelProfile: profile.name,
		profiles: new Map([[profile.name, profile]]),
		configuredDefaultChain: [id(deepseek)],
		currentModel: deepseek,
	});
	await settle();
	const rendered = s.view(120);
	expect(rendered).toContain("Preset: DeepSeek Maxxing");
	const defaultRow = rendered.split("\n").find(line => line.includes("DEFAULT"));
	expect(defaultRow).toContain(id(deepseek));
	expect(defaultRow).not.toContain(id(claude));
});

test("image role picker keeps first-party OpenAI Responses image-generation models", async () => {
	const imageOne: Model = {
		...gpt4o,
		id: "img-one",
		name: "Image One",
		output: ["image"],
	};
	const gpt55: Model = {
		...gpt4o,
		provider: "openai",
		id: "gpt-5.5",
		name: "GPT-5.5",
		api: "openai-responses",
		output: ["text"],
	};
	const settings = Settings.isolated();
	settings.setGlobalModelRole("image", id(imageOne));
	const s = createSelector(settings, [imageOne, gpt55]);
	await settle();
	// Move from default to the image role row, then add an alternative image model.
	s.press(down, down, down, down, down, "f");
	expect(s.view(140)).toContain("gpt-5.5");
	s.press(...enterText("gpt-5.5"), enter);
	await settle();
	expect(settings.getModelRole("image")).toEqual([id(imageOne), id(gpt55)]);
});

test("role picker shows catalog cost, session rate, filters, pin comparison, and Esc cancels", async () => {
	const alpha: Model = { ...gpt4o, id: "alpha", provider: "openai", name: "Alpha", input: ["text"] };
	const beta: Model = {
		...gpt4o,
		id: "beta",
		provider: "anthropic",
		name: "Beta",
		input: ["text", "image"],
		reasoning: true,
		cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 3 },
		contextWindow: 200_000,
		maxTokens: 4096,
	};
	const models = [alpha, beta];
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(alpha));
	settings.set("task.agentModelOverrides", { executor: id(beta) });
	const s = createSelector(settings, models, {
		roleRate: model => (model === beta ? 42.25 : null),
	});
	await settle();

	// Open executor role picker; beta is preselected and its catalog/rate details render.
	s.press(down, enter);
	expectAssignHeader(s.selector.render(140), "EXECUTOR", "accent", "primary model");
	let picker = s.view(140);
	expect(picker).toContain("Catalog $/1M in 2 out 8 · Cache R 0.2 W 3");
	expect(picker).toContain("Session output: 42.3 tok/s");

	// Pin beta, move to alpha, and compare details.
	s.press("\x10");
	expect(s.view()).toContain("pinned");
	s.press("\x1b[A");
	picker = s.view(140);
	expect(picker).toContain("Model Name: Alpha");
	expect(picker).toContain("Pinned comparison: anthropic/beta");
	expect(picker).toContain("Pinned $/1M in 2 out 8 · Cache R 0.2 W 3");
	expect(picker).toContain("Pinned context 200000 · max output 4096 · Session 42.3 tok/s");
	s.press(down, "\x10");
	expect(s.view()).not.toContain("Pinned comparison:");

	// Ctrl+V image-input filter keeps only beta; Ctrl+R reasoning filter intersects.
	s.press("\x16");
	expect(s.view()).toContain("Filters: image input");
	expect(s.view()).toContain("Beta");
	expect(s.view()).not.toContain("Alpha");
	s.press("\x16", "\x12");
	expect(s.view()).toContain("Filters: reasoning");
	expect(s.view()).not.toContain("Alpha");
	s.press("\x12");

	// Esc backs out to Roles without applying a selection or mutating settings.
	s.press("z", esc);
	expect(s.view()).toContain("›  EXECUTOR");
	expect(s.selections).toEqual([]);
	expect(settings.getGlobal("task.agentModelOverrides")?.executor).toBe(id(beta));

	// A second Esc closes the selector.
	s.press(esc);
	expect(s.cancelled()).toBe(1);
});

test("role picker Enter applies the exact provider/model once for duplicate ids and session mode keeps saved defaults", async () => {
	const alpha: Model = { ...gpt4o, id: "shared", provider: "alpha", name: "Alpha Shared", reasoning: false };
	const beta: Model = { ...gpt4o, id: "shared", provider: "beta", name: "Beta Shared", reasoning: false };
	const models = [alpha, beta];
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(alpha));
	settings.set("task.agentModelOverrides", { executor: id(alpha) });
	const s = createSelector(settings, models);
	await settle();

	s.press(down, enter, ...enterText("beta/shared"), enter);
	await settle();
	expect(s.selections).toHaveLength(1);
	expect(s.selections[0]).toEqual(
		expect.objectContaining({ kind: "assignment", role: "executor", selector: "beta/shared", model: beta }),
	);

	const sessionOnly = createSelector(settings, models, { temporaryOnly: true });
	await settle();
	sessionOnly.press(...enterText("beta/shared"), enter);
	expect(sessionOnly.selections).toHaveLength(1);
	expect(sessionOnly.selections[0]).toEqual(expect.objectContaining({ role: null, selector: "beta/shared" }));
	expect(settings.getModelRole("default")).toBe(id(alpha));
	expect(settings.get("task.agentModelOverrides")?.executor).toBe(id(alpha));
});

for (const [path, role, sibling, navigation] of [
	["modelRoles", "default", "image", []],
	["task.agentModelOverrides", "executor", "planner", [down]],
] as const) {
	test(`Roles saves and removes only the edited ${path} override without claiming omissions`, async () => {
		const settings = Settings.isolated();
		settings.set(path, { [role]: id(gpt4o) });
		settings.override(path, { [role]: id(gpt4o), [sibling]: id(o3) });
		const original = settings.getOverrideEntryRevision(path, role);
		const untouched = settings.getOverrideEntryRevision(path, sibling);
		const replacement = settings.getOverrideReplacementRevision(path);
		expect(original).toBeDefined();
		expect(untouched).toBeDefined();
		expect(replacement).toBeDefined();
		const s = createSelector(settings);
		await settle();

		s.press(...navigation, "f", ...enterText("mini"), enter);
		await settle();
		const chain = [id(gpt4o), id(gpt4oMini)];
		expect(settings.getGlobal(path)?.[role]).toEqual(chain);
		expect(settings.getOverride(path)).toEqual({ [role]: chain, [sibling]: id(o3) });
		expect(settings.getOverrideEntryRevision(path, role)).toBeDefined();
		expect(settings.getOverrideEntryRevision(path, role)).not.toBe(original);
		expect(settings.getOverrideEntryRevision(path, sibling)).toBe(untouched);
		expect(settings.getOverrideReplacementRevision(path)).toBe(replacement);

		s.press("x");
		await settle();
		expect(settings.getGlobal(path)?.[role]).toBe(id(gpt4o));
		s.press("x");
		await settle();
		expect(settings.getGlobal(path)?.[role]).toBeUndefined();
		expect(settings.getOverride(path)).toEqual({ [sibling]: id(o3) });
		expect(settings.getOverrideEntryRevision(path, role)).toBeUndefined();
		expect(settings.getOverrideEntryRevision(path, sibling)).toBe(untouched);
		expect(settings.getOverrideReplacementRevision(path)).toBe(replacement);
	});
}

for (const [path, role, sibling, navigation] of [
	["modelRoles", "default", "plan", []],
	["task.agentModelOverrides", "executor", "planner", [down]],
] as const) {
	test(`Roles deletion of omitted ${role} survives profile rollback while ${sibling} restores`, async () => {
		const settings = Settings.isolated();
		settings.set(path, { [role]: id(gpt4o) });
		const previous = settings.override(path, { [role]: id(claude), [sibling]: id(o3) });
		const published = settings.override(path, { reviewer: id(gpt4oMini) }, Symbol(), {
			claimedKeys: ["reviewer"],
			claimOmissions: true,
		});
		const s = createSelector(settings);
		await settle();
		expect(settings.get(path)?.[role]).toBe(id(gpt4o));
		s.press(...navigation, "x");
		await settle();
		expect(settings.getGlobal(path)?.[role]).toBeUndefined();
		expect(settings.get(path)?.[role]).toBeUndefined();

		const restored = restoreConcurrentProfileOverrides(
			previous.value,
			published.value,
			settings.getOverride(path),
			previous.entryRevisions,
			settings.getOverrideEntryRevisions(path),
			published.entryRevisions,
			settings.rollbackOverrideReplacement(path, published),
		);
		if (restored.override === undefined) settings.clearOverride(path, { preserveReplacement: true });
		else {
			settings.override(path, restored.override, Symbol(), {
				claimedKeys: Object.keys(restored.override),
				...(restored.entryRevisions ? { entryRevisions: restored.entryRevisions } : {}),
			});
		}
		expect(settings.getOverride(path)).toEqual({ [sibling]: id(o3) });
		expect(settings.get(path)?.[role]).toBeUndefined();
		expect(settings.get(path)?.[sibling]).toBe(id(o3));
		expect(settings.getOverrideEntryRevision(path, sibling)).toBe(previous.entryRevisions.get(sibling));
	});
}

test("task agent override chain edits use the separate overrides path and emit a change", async () => {
	const settings = Settings.isolated();
	settings.set("task.agentModelOverrides", { executor: id(gpt4o) });
	const s = createSelector(settings);
	await settle();

	s.press(down, "f", ...enterText("mini"), enter);
	await settle();
	expect(settings.get("task.agentModelOverrides")?.executor).toEqual([id(gpt4o), id(gpt4oMini)]);
	expect(settings.getGlobal("modelRoles")?.executor).toBeUndefined();
	expect(s.changes).toEqual([
		expect.objectContaining({
			role: "executor",
			target: "task.agentModelOverrides",
			chain: [id(gpt4o), id(gpt4oMini)],
		}),
	]);
});

test("inline thinking edit under an active preset reads the preset override chain instead of global defaults", async () => {
	const gpt5 = getBundledModel("openai", "gpt-5")!;
	const settings = Settings.isolated({
		modelRoles: { default: id(o3) },
		"task.agentModelOverrides": { executor: id(gpt5) },
	});
	settings.override("task.agentModelOverrides", { executor: `${id(gpt5)}:low` });
	const s = createSelector(settings, [o3, gpt5], { activeModelProfile: "deepseek" });
	await settle();
	s.press(down, "t");
	await settle();
	expect(s.changes).toEqual([
		expect.objectContaining({
			role: "executor",
			target: "task.agentModelOverrides",
			chain: [`${id(gpt5)}:medium`],
		}),
	]);
	expect(s.view()).not.toContain("No selectable effort");
});

test("active preset task role display and edit use the session-merged overrides", async () => {
	const gpt5 = getBundledModel("openai", "gpt-5")!;
	const settings = Settings.isolated({
		modelRoles: { default: id(o3) },
		"task.agentModelOverrides": { executor: id(gpt4o) },
	});
	settings.override("task.agentModelOverrides", { executor: `${id(gpt4o)}:low` });
	const commits: ModelRoleProfileChainChange[] = [];
	const s = createSelector(settings, [o3, gpt4o, gpt4oMini, gpt5], {
		activeModelProfile: "deepseek",
		getAgentModelOverrides: () => ({ executor: `${id(gpt5)}:low` }),
		onProfileRoleChainCommit: change => {
			commits.push(change);
			return true;
		},
	});
	await settle();
	const executorRow = s
		.view(140)
		.split("\n")
		.find(line => line.includes("EXECUTOR"));
	expect(executorRow).toContain(id(gpt5));
	expect(executorRow).not.toContain(id(gpt4o));

	s.press(down, "t");
	await settle();
	expect(commits).toEqual([
		expect.objectContaining({
			role: "executor",
			target: "task.agentModelOverrides",
			chain: [`${id(gpt5)}:medium`],
			expectedChain: [`${id(gpt5)}:low`],
		}),
	]);
	expect(settings.get("task.agentModelOverrides").executor).toBe(`${id(gpt4o)}:low`);
});

test("cycle and compaction edits reject concurrent external settings updates", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(o3));
	settings.set("cycleOrder", ["default"]);
	settings.set("compaction.thresholdTokens", 25000);
	const s = createSelector(settings);
	await settle();
	const originalCommit = settings.commitAtomicBatchWithCurrent.bind(settings);
	const commit = spyOn(settings, "commitAtomicBatchWithCurrent");

	commit.mockImplementationOnce(async buildPatches =>
		originalCommit(async current => buildPatches({ ...current, cycleOrder: ["fast", "default"] })),
	);
	s.press("c");
	await settle();
	expect(s.view()).toContain("Save failed; check config or reopen");
	expect(settings.getGlobal("cycleOrder")).toEqual(["default"]);

	commit.mockImplementationOnce(async buildPatches =>
		originalCommit(async current => buildPatches({ ...current, compaction: { thresholdTokens: 50000 } })),
	);
	s.press("l");
	await settle();
	expect(s.view()).toContain("Save failed; check config or reopen");
	expect(settings.getGlobal("compaction.thresholdTokens")).toBe(25000);
});

test("failed atomic save surfaces an error and leaves settings unchanged", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(o3));
	const s = createSelector(settings);
	await settle();
	const commit = spyOn(settings, "commitAtomicBatchWithCurrent").mockRejectedValueOnce(new Error("conflict"));
	s.press("f", ...enterText("mini"), enter);
	await settle();
	expect(commit).toHaveBeenCalledTimes(1);
	expect(s.view()).toContain("Save failed; check config or reopen");
	expect(settings.getModelRole("default")).toBe(id(o3));
});

test("remapped confirm and cancel take precedence over role shortcuts and picker search", async () => {
	const previous = getKeybindings();
	try {
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.select.down": "j",
				"tui.select.up": "k",
				"tui.select.confirm": "f",
				"tui.select.cancel": "s",
			}),
		);
		const settings = Settings.isolated();
		settings.setGlobalModelRole("default", id(o3));
		const s = createSelector(settings);
		await settle();
		s.press("j", "k", "f");
		expectAssignHeader(s.selector.render(120), "DEFAULT", "success", "primary model");
		s.press(...enterText("mini"), "f");
		await settle();
		expect(s.selections).toHaveLength(1);
		expect(s.selections[0]).toEqual(expect.objectContaining({ role: "default", selector: id(gpt4oMini) }));

		s.press("n", "a", "s");
		expect(s.view()).not.toContain("New role:");
		expect(s.cancelled()).toBe(0);
		s.press("s");
		expect(s.cancelled()).toBe(1);
	} finally {
		setKeybindings(previous);
	}
});

test("temporary-only effort adjustments start from the current session thinking level", async () => {
	const highLeft = createSelector(Settings.isolated(), [claude], {
		temporaryOnly: true,
		currentThinkingLevel: ThinkingLevel.High,
	});
	await settle();
	highLeft.press("\x1b[1;3D", enter);
	expect(highLeft.selections).toHaveLength(1);
	expect(highLeft.selections[0]).toEqual(expect.objectContaining({ role: null, thinkingLevel: ThinkingLevel.Medium }));

	const highRight = createSelector(Settings.isolated(), [claude], {
		temporaryOnly: true,
		currentThinkingLevel: ThinkingLevel.High,
	});
	await settle();
	highRight.press("\x1b[1;3C", enter);
	expect(highRight.selections).toHaveLength(1);
	expect(highRight.selections[0]).toEqual(expect.objectContaining({ role: null, thinkingLevel: ThinkingLevel.XHigh }));
});

test("primary role replacement preserves the fallback tail on built-in roles", async () => {
	const settings = Settings.isolated();
	settings.set("task.agentModelOverrides", { executor: [id(gpt4o), id(gpt4oMini)] });
	const s = createSelector(settings);
	await settle();

	s.press(down, enter, ...enterText("claude-sonnet-4-5"), enter);
	await settle();
	expect(settings.get("task.agentModelOverrides")?.executor).toEqual([id(claude), id(gpt4oMini)]);
	expect(s.selections).toEqual([]);
});

test("role picker header sanitizes custom role names without changing the edited key", async () => {
	const badRole = "evil\u001b]52;c;dGVzdA==\u0007";
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(o3));
	settings.setGlobalModelRole(badRole, id(gpt4o));
	const s = createSelector(settings);
	await settle();
	for (let i = 0; i < 6; i++) s.press(down);
	s.press(enter);
	const rawLines = s.selector.render(140);
	const raw = rawLines.join("\n");
	expect(raw).not.toContain("\u001b]52");
	expect(raw).not.toContain("\u0007");
	expectAssignHeader(rawLines, "evil", "muted", "primary model");
});

test("role chain picker rejects confirmation after a config reload drops profile ownership", async () => {
	const profile: ModelProfileDefinition = {
		name: "profile-a",
		displayName: "Profile Alpha",
		requiredProviders: ["anthropic", "openai"],
		modelMapping: { default: id(o3), executor: id(claude) },
		source: "user",
	};
	const profiles = new Map([[profile.name, profile]]);
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(o3));
	settings.set("task.agentModelOverrides", { executor: id(gpt4o) });
	settings.override("task.agentModelOverrides", { executor: id(claude) });
	const s = createSelector(settings, DEFAULT_MODELS, {
		activeModelProfile: profile.name,
		profiles,
	});
	await settle();
	s.press(down, "f", ...enterText("mini"));
	// A reload removes the profile role binding while leaving the global value unchanged.
	profiles.delete(profile.name);
	s.selector.refreshRoleAssignments({ activeModelProfile: profile.name });
	s.press(enter);
	await settle();
	expect(s.view()).toContain("Save failed; check config or reopen");
	expect(settings.getGlobal("task.agentModelOverrides")?.executor).toBe(id(gpt4o));
	expect(settings.get("task.agentModelOverrides")?.executor).toBe(id(claude));
});

test("stale role chain confirmation is rejected after a newer same-role value loads", async () => {
	const settings = Settings.isolated();
	settings.setGlobalModelRole("default", id(o3));
	const s = createSelector(settings);
	await settle();

	s.press("f", ...enterText("mini"));
	settings.setGlobalModelRole("default", [id(o3), id(gpt4o)]);
	s.press(enter);
	await settle();
	expect(s.view()).toContain("Save failed; check config or reopen");
	expect(settings.getModelRole("default")).toEqual([id(o3), id(gpt4o)]);
});

test("profile-owned role chain edits use and persist the effective binding", async () => {
	const profile: ModelProfileDefinition = {
		name: "profile-a",
		displayName: "Profile Alpha",
		requiredProviders: ["anthropic", "openai"],
		modelMapping: { default: id(o3), executor: id(gpt4o) },
		source: "user",
	};
	const profiles = new Map([[profile.name, profile]]);

	// Profile supplies executor while global settings have no executor assignment.
	const missingGlobal = Settings.isolated();
	missingGlobal.setGlobalModelRole("default", id(o3));
	missingGlobal.override("task.agentModelOverrides", { executor: id(gpt4o) });
	const missingGlobalSelector = createSelector(missingGlobal, DEFAULT_MODELS, {
		activeModelProfile: profile.name,
		profiles,
	});
	await settle();
	missingGlobalSelector.press(down, "f", ...enterText("mini"), enter);
	await settle();
	expect(missingGlobal.get("task.agentModelOverrides")?.executor).toEqual([id(gpt4o), id(gpt4oMini)]);
	expect(missingGlobal.getGlobal("task.agentModelOverrides")?.executor).toEqual([id(gpt4o), id(gpt4oMini)]);

	// Profile shadows an existing global chain; the edit follows the profile chain.
	const shadowed = Settings.isolated();
	shadowed.setGlobalModelRole("default", id(o3));
	shadowed.set("task.agentModelOverrides", { executor: id(gpt4o) });
	shadowed.override("task.agentModelOverrides", { executor: id(claude) });
	const shadowedSelector = createSelector(shadowed, DEFAULT_MODELS, {
		activeModelProfile: profile.name,
		profiles,
	});
	await settle();
	shadowedSelector.press(down, "f", ...enterText("mini"), enter);
	await settle();
	expect(shadowed.get("task.agentModelOverrides")?.executor).toEqual([id(claude), id(gpt4oMini)]);
	expect(shadowed.getGlobal("task.agentModelOverrides")?.executor).toEqual([id(claude), id(gpt4oMini)]);
});

test("agent role chain edit atomically reconciles legacy fallback tails after project override removal", async () => {
	const dir = TempDir.createSync("@model-role-browser-");
	try {
		const ids = [id(o3), id(gpt4oMini), id(claude)];
		const options = { agentDir: dir.path(), cwd: dir.path() };
		await Bun.write(`${dir.path()}/.cursor/settings.json`, JSON.stringify({ modelRoles: { fast: ids[1] } }));
		await Bun.write(
			`${dir.path()}/config.yml`,
			Bun.YAML.stringify({
				modelRoles: { default: ids[0], fast: ids[0] },
				retry: { fallbackChains: { fast: [ids[2]] } },
			}),
		);
		const settings = await Settings.loadForScope(options);
		expect(settings.getModelRole("default")).toBe(ids[0]);
		expect(settings.getModelRole("fast")).toEqual([ids[1], ids[2]]);
		const s = createSelector(settings, [o3, gpt4oMini, claude]);
		await settle();
		s.press("f", ...enterText("mini"), enter);
		await waitFor(() => {
			const configured = settings.getGlobal("modelRoles")?.default;
			return Array.isArray(configured) && configured.length === 2;
		});
		await Bun.write(`${dir.path()}/.cursor/settings.json`, JSON.stringify({}));
		await Bun.sleep(10);
		const loaded = await Settings.loadForScope(options);
		expect(loaded.getModelRole("default")).toEqual(ids.slice(0, 2));
		expect(loaded.getModelRole("fast")).toEqual([ids[0], ids[2]]);
	} finally {
		dir.removeSync();
	}
});

test("role picker restores the assigned model after a delayed catalog load", async () => {
	const settings = Settings.isolated();
	settings.set("task.agentModelOverrides", { planner: id(gpt4o) });
	const gate = Promise.withResolvers<void>();
	const s = createSelector(settings, DEFAULT_MODELS, { catalogGate: gate.promise });

	// The catalog is still empty when the picker opens, so the initial
	// preselection search cannot see gpt-4o (the second row in the catalog).
	s.press(down, down, down, enter);
	await settle();
	s.press(enter);
	expect(s.selections).toHaveLength(0);

	// Once the catalog arrives the picker must land on the planner assignment
	// instead of confirming row 0 (o3) and overwriting the role.
	gate.resolve();
	await settle();
	s.press(enter);
	await settle();
	expect(s.selections.at(-1)).toMatchObject({ kind: "assignment", role: "planner", model: gpt4o });
});

test("sanitizes an unknown active preset label before rendering it in the header", async () => {
	const settings = Settings.isolated();
	const esc = "\u001b";
	const bel = "\u0007";
	const osc52 = `${esc}]52;c;cGF5bG9hZA==${bel}`;
	const osc0 = `${esc}]0;pwned-title${bel}`;
	const activeModelProfile = `evil${osc52}preset${osc0}\nnext`;
	const s = createSelector(settings, DEFAULT_MODELS, { activeModelProfile });
	await settle();

	const raw = s.selector.render(180).join("\n");
	expect(raw).not.toContain(`${esc}]52;`);
	expect(raw).not.toContain(`${esc}]0;`);
	expect(raw).not.toContain(bel);
	expect(Bun.stripANSI(raw)).toContain("Preset: evilpreset next");
});
