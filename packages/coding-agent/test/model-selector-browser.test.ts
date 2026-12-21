import { afterEach, beforeEach, expect, test } from "bun:test";
import { getBundledModel } from "@gajae-code/ai";
import type { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	ModelSelectorComponent,
	type ModelSelectorSelection,
} from "@gajae-code/coding-agent/modes/components/model-selector";
import { setThemeInstance, theme } from "@gajae-code/coding-agent/modes/theme/theme";
import { type TUI, visibleWidth } from "@gajae-code/tui";
import { loadTestTheme } from "./helpers/test-theme";

let previous: typeof theme;
beforeEach(async () => {
	previous = theme;
	setThemeInstance(await loadTestTheme());
});
afterEach(() => setThemeInstance(previous));

async function browser(temporaryOnly = true, reasoning = false) {
	const base = reasoning ? getBundledModel("openai", "o3") : getBundledModel("openai", "gpt-4o");
	const models = ["alpha", "beta"].map(provider => ({
		...base,
		provider: reasoning && provider === "alpha" ? "openai" : provider,
		id: "shared",
		name: provider === "alpha" ? "Orchid" : "漢字".repeat(40),
		reasoning,
	}));
	const settings = Settings.isolated(
		temporaryOnly
			? {}
			: {
					modelRoles: { default: "alpha/shared" },
					"task.agentModelOverrides": { executor: "beta/shared" },
				},
	);
	const registry = {
		getAll: () => models,
		getCanonicalModelSelections: () => [],
		getDiscoverableProviders: () => [],
		hasConfiguredProviderAuth: () => false,
	} as unknown as ModelRegistry;
	const selections: ModelSelectorSelection[] = [];
	let cancelled = 0;
	const selector = new ModelSelectorComponent(
		{ requestRender() {} } as unknown as TUI,
		models[1],
		settings,
		registry,
		models.map(model => ({ model })),
		selection => {
			selections.push(selection);
		},
		() => {
			cancelled++;
		},
		{ temporaryOnly, rolesFirst: true },
	);
	await Bun.sleep(0);
	const press = (...keys: string[]) => {
		for (const key of keys) selector.handleInput(key);
	};
	const render = (width = 110) => Bun.stripANSI(selector.render(width).join("\n"));
	return { selector, settings, selections, press, render, cancelled: () => cancelled, models };
}

test("Roles opens the exact executor assignment and applies once without a second target menu", async () => {
	const b = await browser(false);
	expect(b.render()).toMatch(/› Roles[\s\S]*All models/);
	expect(b.render()).toMatch(/executor\s+beta\/shared/);
	b.press("\x1b[B", "\r");
	expect(b.render()).toContain("Assign executor");
	b.press("\r", "\r");
	expect(b.selections).toEqual([
		expect.objectContaining({ role: "executor", selector: "beta/shared", model: b.models[1] }),
	]);
});

test("Esc backs through effort and empty search to the same role without changing settings", async () => {
	const b = await browser(false, true);
	b.press("\x1b[B", "\r", ..."orchid", "\r");
	expect(b.render()).toContain("Reasoning for Executor");
	b.press("\x1b", "z", "\r");
	expect(b.render()).toContain("No matching models");
	b.press("\x1b");
	expect(b.render(32)).toContain("› executor");
	expect(b.cancelled()).toBe(0);
	b.press("\x1b");
	expect(b.cancelled()).toBe(1);
	expect(b.selections).toEqual([]);
	expect(b.settings.get("task.agentModelOverrides").executor).toBe("beta/shared");
	expect(b.settings.getModelRole("default")).toBe("alpha/shared");
});

test("current session preselection distinguishes duplicate ids and commits once", async () => {
	const b = await browser();
	expect(b.render()).toContain("beta/shared");
	b.press("\r");
	expect(b.selections).toEqual([expect.objectContaining({ role: null, selector: "beta/shared", model: b.models[1] })]);
});

test("Alt+Right previews effort and Enter sends it only to the session", async () => {
	const b = await browser(true, true);
	b.press("\x1b[1;3C");
	const level = b.render().match(/\[(low|medium|high|off|minimal|xhigh)\]/)?.[1];
	expect(level).toBeDefined();
	expect(b.selections).toEqual([]);
	b.press("\r");
	expect(b.selections).toEqual([
		expect.objectContaining({ role: null, selector: "beta/shared", thinkingLevel: level }),
	]);
});

test("page navigation changes the highlighted provider; Escape cancels an actionable row", async () => {
	const b = await browser();
	b.press("\x1b[5~");
	expect(b.render()).toContain("Model Name: Orchid");
	b.press("\x1b");
	expect(b.cancelled()).toBe(1);
	expect(b.selections).toEqual([]);
});

test("Tab retains the search when moving between providers", async () => {
	const b = await browser();
	b.press(..."shared", "\t", "\t");
	expect(b.render()).toContain("ALPHA");
	expect(b.render()).toContain("Orchid");
	b.press("\t", "\r");
	expect(b.selections).toEqual([expect.objectContaining({ role: null, selector: "beta/shared" })]);
});

test("role filter searches configured assignments only", async () => {
	const b = await browser();
	b.press(..."@nonexistent", "\r");
	expect(b.render()).toContain("No matching models");
	expect(b.selections).toEqual([]);
});
test("search uses display name and qualified id; empty results and Escape never apply", async () => {
	const b = await browser();
	const before = b.settings.getModelRole("default");
	b.press(..."orchid");
	expect(b.render()).toContain("alpha/shared");
	expect(b.render()).not.toContain("beta/shared");
	b.press("z", "\r");
	expect(b.render()).toContain("No matching models");
	b.press("\x1b");
	expect(b.cancelled()).toBe(1);
	expect(b.selections).toEqual([]);
	expect(b.settings.getModelRole("default")).toEqual(before);
});
test("wide assignment rail collapses on resize; qualified search targets saved default only after confirmation", async () => {
	const b = await browser(false);
	expect(b.render()).toContain("Scopes");
	expect(b.render(32)).not.toContain("Scopes");
	for (const line of b.selector.render(32)) expect(visibleWidth(line)).toBeLessThanOrEqual(32);
	b.press(..."beta/shared", "\r");
	expect(b.selections).toEqual([]);
	b.press("\r");
	expect(b.selections).toEqual([
		expect.objectContaining({ role: "default", selector: "beta/shared", model: b.models[1] }),
	]);
});
