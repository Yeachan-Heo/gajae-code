import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { getBundledModel, type Model } from "@gajae-code/ai";
import type { ModelProfileDefinition } from "@gajae-code/coding-agent/config/model-profiles";
import type { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	ModelSelectorComponent,
	type ModelSelectorSelection,
} from "@gajae-code/coding-agent/modes/components/model-selector";
import { setThemeInstance, Theme, theme } from "@gajae-code/coding-agent/modes/theme/theme";
import { type TUI, visibleWidth } from "@gajae-code/tui";
import { loadTestTheme } from "./helpers/test-theme";

const KEY = {
	left: "\x1b[D",
	right: "\x1b[C",
	down: "\x1b[B",
	up: "\x1b[A",
	shiftUp: "\x1b[1;2A",
	shiftDown: "\x1b[1;2B",
	altLeft: "\x1b[1;3D",
	altRight: "\x1b[1;3C",
	backspace: "\x7f",
	space: " ",
} as const;

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

function bracketedPaste(text: string): string {
	return `${PASTE_START}${text}${PASTE_END}`;
}

const MODEL_CURSOR = "›";
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

let previous: typeof theme;
beforeEach(async () => {
	previous = theme;
	setThemeInstance(await loadTestTheme());
});
afterEach(() => setThemeInstance(previous));

function stripAnsiLines(rawLines: string[]): string[] {
	return rawLines.map(line => Bun.stripANSI(line));
}

function countCursors(text: string): number {
	expect(text).not.toContain("❯");
	return text.split(MODEL_CURSOR).length - 1;
}

function totalCursorCount(rawLines: string[]): number {
	return rawLines.reduce((count, line) => count + countCursors(Bun.stripANSI(line)), 0);
}

function railCell(rawLine: string): { plain: string; raw: string } | undefined {
	const plain = Bun.stripANSI(rawLine);
	const separator = plain.indexOf("│");
	if (separator < 0) return undefined;
	return { plain: plain.slice(0, separator), raw: rawLine.slice(0, rawLine.indexOf("│")) };
}

function railCursorLabels(rawLines: string[]): string[] {
	const labels: string[] = [];
	for (const rawLine of rawLines) {
		const rail = railCell(rawLine);
		if (!rail || countCursors(rail.plain) === 0) continue;
		const label = rail.plain.split(MODEL_CURSOR).join("");
		labels.push(label.trim());
	}
	return labels;
}

function contentCursorCount(rawLines: string[]): number {
	let count = 0;
	for (const rawLine of rawLines) {
		const plain = Bun.stripANSI(rawLine);
		const separator = plain.indexOf("│");
		count += countCursors(separator >= 0 ? plain.slice(separator + 1) : plain);
	}
	return count;
}

function contentLines(rawLines: string[]): string[] {
	return rawLines.map(rawLine => {
		const plain = Bun.stripANSI(rawLine);
		const separator = plain.indexOf("│");
		return separator >= 0 ? plain.slice(separator + 1) : plain;
	});
}

function findRailLine(rawLines: string[], label: string): string | undefined {
	return rawLines.find(rawLine => railCell(rawLine)?.plain.includes(label) === true);
}

function expectActiveRail(rawLine: string | undefined): { plain: string; raw: string } {
	expect(rawLine).toBeDefined();
	const rail = railCell(rawLine!);
	expect(rail).toBeDefined();
	expect(rail!.raw).toContain(theme.getFgAnsi("accent"));
	return rail!;
}

function invertedBadge(label: string, color: Parameters<typeof theme.getFgAnsi>[0]): string {
	const bgAnsi = theme.getFgAnsi(color).replace(/\x1b\[38;/g, "\x1b[48;");
	return `${bgAnsi}\x1b[30m ${label} \x1b[39m\x1b[49m`;
}

function roleRow(rawLines: string[], tag: string): { plain: string; raw: string } {
	const plainLines = stripAnsiLines(rawLines);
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
	const plainLines = stripAnsiLines(rawLines);
	const index = plainLines.findIndex(line => line.includes("Assign"));
	expect(index).toBeGreaterThanOrEqual(0);
	expect(plainLines[index]).toContain(`Assign ${label} · ${slot}`);
	expect(rawLines[index]).toContain(invertedBadge(label, color));
	expect(rawLines[index]).toContain(slot);
}

type BrowserFixture = {
	selector: ModelSelectorComponent;
	settings: Settings;
	selections: ModelSelectorSelection[];
	press: (...keys: string[]) => void;
	raw: (width?: number) => string[];
	lines: (width?: number) => string[];
	render: (width?: number) => string;
	cancelled: () => number;
	models: Model[];
};

function selectedContentLine(b: BrowserFixture, width = 110): string {
	return contentLines(b.raw(width)).find(line => line.includes(MODEL_CURSOR)) ?? "";
}

function pressUntilContentSelected(b: BrowserFixture, predicate: (line: string) => boolean): void {
	for (let i = 0; i < 100; i++) {
		const line = selectedContentLine(b);
		if (predicate(line)) return;
		b.press(KEY.down);
	}
	throw new Error("role row not reachable");
}

function selectRoleRow(b: BrowserFixture, tag: string): void {
	pressUntilContentSelected(b, line => line.includes(tag));
}

function selectRoleAction(b: BrowserFixture, text: string): void {
	pressUntilContentSelected(b, line => line.includes(text));
}

function switchToCategory(b: BrowserFixture, label: string): void {
	for (let i = 0; i < 40; i++) {
		if (b.render(110).includes(`Models · ${label}`)) return;
		b.press("\t");
	}
	throw new Error(`category ${label} not reachable`);
}

const RAIL_ORDER = ["Roles", "Presets", "All models", "Recent", "Canonical", "ALPHA", "BETA"] as const;

function focusRailDestination(b: BrowserFixture, label: string): void {
	b.press(KEY.left);
	for (let i = 0; i < 12; i++) {
		const current = railCursorLabels(b.raw())[0];
		if (current === label) return;
		let key: string = "\t";
		if (label !== "Roles" && current && RAIL_ORDER.includes(current as (typeof RAIL_ORDER)[number])) {
			const currentIndex = RAIL_ORDER.indexOf(current as (typeof RAIL_ORDER)[number]);
			const targetIndex = RAIL_ORDER.indexOf(label as (typeof RAIL_ORDER)[number]);
			if (targetIndex >= 0) {
				let forwardPassesRoles = false;
				for (
					let step = (currentIndex + 1) % RAIL_ORDER.length;
					step !== targetIndex;
					step = (step + 1) % RAIL_ORDER.length
				) {
					if (step === 0) forwardPassesRoles = true;
				}
				if (forwardPassesRoles) key = "\x1b[Z";
			}
		}
		b.press(key);
	}
	throw new Error(`rail destination ${label} not reachable: ${railCursorLabels(b.raw()).join(", ")}`);
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for selector state");
		await Bun.sleep(2);
	}
}

const RAIL_MATRIX_DESTINATIONS = ["Roles", "Presets", "All models", "Canonical", "Recent", "BETA"] as const;
const RAIL_MATRIX_HEADERS = {
	assignment: "Assign EXECUTOR · primary model",
	retry: "Assign EXECUTOR · retry 1",
	image: "Assign IMAGE · primary model",
} as const;
type RailMatrixState = "plain" | keyof typeof RAIL_MATRIX_HEADERS | "pendingClear" | "existingQuery";
const RAIL_MATRIX_STATES: RailMatrixState[] = [
	"plain",
	"assignment",
	"retry",
	"image",
	"pendingClear",
	"existingQuery",
];

function recentUsageOrderSpy(b: BrowserFixture) {
	return vi.spyOn(b.settings, "getStorage").mockReturnValue({ getModelUsageOrder: () => ["beta/shared"] } as never);
}

async function setupRailMatrixState(state: RailMatrixState, extraModels = 0): Promise<BrowserFixture> {
	const b = await browser(false, false, extraModels, 26, 110, 0, new Map(), state === "image");
	switch (state) {
		case "plain":
			break;
		case "assignment":
			selectRoleRow(b, "EXECUTOR");
			b.press("\r");
			break;
		case "retry":
			selectRoleRow(b, "EXECUTOR");
			pressUntilContentSelected(b, line => line.includes("+ retry model"));
			b.press("\r");
			break;
		case "image":
			selectRoleRow(b, "IMAGE");
			b.press("\r");
			break;
		case "pendingClear":
			selectRoleRow(b, "DEFAULT");
			b.press(KEY.backspace);
			expect(b.render(110)).toContain("Press Backspace again");
			break;
		case "existingQuery":
			switchToCategory(b, "All models");
			b.press(..."share");
			expect(b.selector.getSearchInput().getValue()).toBe("share");
			break;
	}
	return b;
}

function expectNarrowCategory(b: BrowserFixture, label: string, width = 60): { plain: string; raw: string } {
	const rawLines = b.selector.render(width);
	for (const line of rawLines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	const plainLines = stripAnsiLines(rawLines);
	let index = plainLines.findIndex(line => line.includes("Models · "));
	const titled = index >= 0;
	if (!titled) {
		const assignIndex = plainLines.findIndex(line => line.includes("Assign"));
		if (assignIndex >= 0) index = assignIndex + 1;
	}
	expect(index).toBeGreaterThanOrEqual(0);
	const header = { plain: plainLines[index]!, raw: rawLines[index]! };
	if (titled) expect(header.plain).toContain(`Models · ${label}`);
	else expect(header.plain.trim()).toMatch(new RegExp(`^${label}`));
	expect(header.raw).toContain(theme.fg("accent", label));
	return header;
}

async function browser(
	temporaryOnly = true,
	reasoning = false,
	extraModels = 0,
	rows = 26,
	columns = 110,
	extraProviders = 0,
	profiles: ReadonlyMap<string, ModelProfileDefinition> = new Map(),
	imageCapable = false,
): Promise<BrowserFixture> {
	const bundled = reasoning ? getBundledModel("openai", "o3") : getBundledModel("openai", "gpt-4o");
	const base = imageCapable ? { ...bundled, output: ["text", "image"] as Array<"text" | "image"> } : bundled;
	const models = ["alpha", "beta"].map(provider => ({
		...base,
		provider: reasoning && provider === "alpha" ? "openai" : provider,
		id: "shared",
		name: provider === "alpha" ? "Orchid" : "漢字".repeat(40),
		reasoning,
	}));
	for (let index = 0; index < extraModels; index++) {
		models.push({
			...base,
			provider: "alpha",
			id: `extra-${index}`,
			name: `Extra model ${index}`,
			reasoning,
		});
	}
	for (let index = 0; index < extraProviders; index++) {
		models.push({
			...base,
			provider: `p${String(index).padStart(2, "0")}`,
			id: "shared",
			name: `Provider model ${index}`,
			reasoning,
		});
	}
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
		getAvailable: () => models,
		getError: () => undefined,
		getModelProfiles: () => profiles,
		getModelProfile: (name: string) => profiles.get(name),
		getCanonicalModelSelections: () => [],
		getDiscoverableProviders: () => [],
		getProviderDiscoveryState: () => undefined,
		hasConfiguredProviderAuth: () => true,
	} as unknown as ModelRegistry;
	const selections: ModelSelectorSelection[] = [];
	let cancelled = 0;
	const selector = new ModelSelectorComponent(
		{ terminal: { rows, columns }, requestRender() {} } as unknown as TUI,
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
	const raw = (width = 110) => selector.render(width);
	const lines = (width = 110) => stripAnsiLines(raw(width));
	const render = (width = 110) => lines(width).join("\n");
	return { selector, settings, selections, press, raw, lines, render, cancelled: () => cancelled, models };
}

test("Roles keeps the Scopes sidebar, Auto wording, and mock footer keymap", async () => {
	const b = await browser(false);
	const rendered = b.render(110);
	expect(rendered).toContain("Scopes");
	expect(rendered).toContain("Roles");
	expect(rendered).toContain("All models");
	expect(rendered).toContain("ALPHA");
	expect(rendered).toContain("Auto · inherits default");
	expect(b.lines(110).at(-2)).toContain("Enter pick · F2 presets · Esc cancel · ↑↓ move · Type to search all");
});

test("compact Roles layout keeps the primary footer keymap visible", async () => {
	const b = await browser(false, false, 0, 15, 110);
	const rendered = b.render(110);
	expect(rendered).toContain("Enter pick · F2 presets · Esc cancel · ↑↓ move · Type to search all");
});

test("narrow compact Roles layout keeps the complete wrapped primary keymap visible", async () => {
	const b = await browser(false, false, 0, 14, 60);
	const rendered = b.render(60);
	expect(rendered).toContain("Enter pick · F2 presets · Esc cancel · ↑↓ move");
	expect(rendered).toContain("Type to search all");
});

test("Roles opens the exact executor assignment and applies once without a second target menu", async () => {
	const b = await browser(false);
	expect(b.render()).toMatch(/Roles[\s\S]*All models/);
	expect(b.render()).toMatch(/EXECUTOR\s+beta\/shared/);
	selectRoleRow(b, "EXECUTOR");
	b.press("\r");
	expectAssignHeader(b.raw(), "EXECUTOR", "accent", "primary model");
	b.press("\r", "\r");
	expect(b.selections).toEqual([
		expect.objectContaining({ role: "executor", selector: "beta/shared", model: b.models[1] }),
	]);
});

test("Esc backs through effort and empty search to the same role without changing settings", async () => {
	const b = await browser(false, true);
	selectRoleRow(b, "EXECUTOR");
	b.press("\r", ..."orchid", "\r");
	expect(b.render()).toContain("Reasoning for Executor");
	b.press("\x1b", "z", "\r");
	expect(b.render()).toContain("No matching models");
	b.press("\x1b");
	expect(b.render(32)).toContain("›  EXECUTOR");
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

test("provider-scoped typing searches all models, ranks origin matches first, and clearing restores the provider", async () => {
	const b = await browser(false);
	switchToCategory(b, "BETA");
	expect(b.render()).toContain("Models · BETA");
	expect(b.render()).toContain("Model Name: 漢字");
	expect(b.render()).not.toContain("Orchid");

	b.press(..."shared");
	expect(b.render()).toContain("Models · All models");
	expect(b.render()).toContain("alpha/shared");
	expect(b.render()).toContain("beta/shared");
	expect(selectedContentLine(b)).toContain("beta/shared");

	for (let i = 0; i < "shared".length; i++) b.press(KEY.backspace);
	expect(b.render()).toContain("Models · BETA");
	expect(b.render()).toContain("Model Name: 漢字");
	expect(b.render()).not.toContain("Orchid");
});

test("Recent-scoped typing searches all models, ranks recent matches first, and clearing restores Recent", async () => {
	const b = await browser(false);
	const storage = vi
		.spyOn(b.settings, "getStorage")
		.mockReturnValue({ getModelUsageOrder: () => ["beta/shared"] } as never);
	try {
		switchToCategory(b, "Recent");
		expect(b.render()).toContain("Models · Recent");
		expect(b.render()).toContain("Model Name: 漢字");
		expect(b.render()).not.toContain("Orchid");

		b.press(..."shared");
		expect(b.render()).toContain("Models · All models");
		expect(b.render()).toContain("alpha/shared");
		expect(b.render()).toContain("beta/shared");
		expect(selectedContentLine(b)).toContain("beta/shared");

		for (let i = 0; i < "shared".length; i++) b.press(KEY.backspace);
		expect(b.render()).toContain("Models · Recent");
		expect(b.render()).toContain("Model Name: 漢字");
		expect(b.render()).not.toContain("Orchid");
	} finally {
		storage.mockRestore();
	}
});

test("role query from Roles still limits results to configured role assignments", async () => {
	const b = await browser(false);
	b.press(..."@default");
	expect(b.render()).toContain("Models · All models");
	expect(b.render()).toContain("alpha/shared");
	expect(b.render()).not.toContain("beta/shared");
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
	expect(b.render()).toContain("Browse");
	expect(b.render(32)).not.toContain("Browse");
	for (const line of b.selector.render(32)) expect(visibleWidth(line)).toBeLessThanOrEqual(32);
	b.press(..."beta/shared", "\r");
	expect(b.selections).toEqual([]);
	b.press("\r");
	expect(b.selections).toEqual([
		expect.objectContaining({ role: "default", selector: "beta/shared", model: b.models[1] }),
	]);
});

test("wide Browse opens with a single right-side cursor and color-only active category", async () => {
	const b = await browser(false);
	const raw = b.raw(110);
	expect(totalCursorCount(raw)).toBe(1);
	expect(railCursorLabels(raw)).toEqual([]);
	expect(contentCursorCount(raw)).toBe(1);
	const cursorLine = b.lines(110).find(line => countCursors(line) > 0);
	expect(cursorLine).toContain("DEFAULT");
	const rolesRail = expectActiveRail(findRailLine(raw, "Roles"));
	expect(countCursors(rolesRail.plain)).toBe(0);
	expect(b.lines(110).join("\n")).toContain("All models");
});

test("Roles rows keep uppercase fixed-width badges, aligned models, dim providers, and selection accents", async () => {
	const b = await browser(false);
	const roles = [
		{ tag: "DEFAULT", color: "success", model: "alpha/shared" },
		{ tag: "EXECUTOR", color: "accent", model: "beta/shared" },
		{ tag: "ARCHITECT", color: "muted", model: undefined },
		{ tag: "PLANNER", color: "warning", model: undefined },
		{ tag: "CRITIC", color: "error", model: undefined },
		{ tag: "IMAGE", color: "mdLink", model: undefined },
	] as const;
	const assertRows = (rawLines: string[], selectedTag: string): void => {
		for (const role of roles) {
			const row = roleRow(rawLines, role.tag);
			expect(row.raw).toContain(invertedBadge(role.tag.padEnd(9), role.color));
			expect(row.plain.indexOf(role.tag)).toBe(3);
			if (role.model) {
				const provider = role.model.slice(0, role.model.indexOf("/") + 1);
				const modelId = role.model.slice(role.model.indexOf("/") + 1);
				expect(row.plain.indexOf(role.model)).toBe(14);
				expect(row.raw).toContain(theme.fg("dim", provider));
				if (role.tag === selectedTag) {
					expect(row.plain.startsWith("› ")).toBe(true);
					expect(row.raw).toContain(theme.fg("accent", "› "));
					expect(row.raw).toContain(theme.fg("dim", provider) + theme.fg("accent", modelId));
				} else {
					expect(row.raw).not.toContain(theme.fg("accent", "› "));
					expect(row.raw).toContain(theme.fg("dim", provider) + theme.fg("text", modelId));
					expect(row.raw).not.toContain(theme.fg("accent", modelId));
				}
			} else {
				expect(row.plain.slice(14).startsWith("Auto · inherits default")).toBe(true);
			}
		}
	};

	const initial = b.raw(89);
	assertRows(initial, "DEFAULT");
	expect(roleRow(initial, "EXECUTOR").raw).not.toContain(theme.fg("accent", "shared"));

	b.press(KEY.down, KEY.down);
	const moved = b.raw(89);
	assertRows(moved, "EXECUTOR");
	const defaultRow = roleRow(moved, "DEFAULT");
	expect(defaultRow.raw).toContain(invertedBadge("DEFAULT  ", "success"));
	expect(defaultRow.raw).toContain(theme.fg("dim", "alpha/") + theme.fg("text", "shared"));
	expect(defaultRow.raw).not.toContain(theme.fg("accent", "shared"));
	expect(roleRow(moved, "EXECUTOR").raw).toContain(invertedBadge("EXECUTOR ", "accent"));
});

test("Browse rail paging steps by visible selectable rows instead of the content page size", async () => {
	const b = await browser(false, false, 0, 26, 110, 22);
	b.press(KEY.left);
	const before = b.raw(110);
	const visibleItems = before
		.map(railCell)
		.filter((cell): cell is { plain: string; raw: string } => cell !== undefined)
		.map(cell => cell.plain.trim())
		.filter(label => label !== "" && label !== "Scopes" && label !== "Browse" && label !== "Providers");
	expect(visibleItems).toHaveLength(18);
	expect(railCursorLabels(before)).toEqual(["Roles"]);
	b.press("\x1b[6~");
	expect(railCursorLabels(b.raw(110))).toEqual(["P11"]);

	const early = await browser(false, false, 0, 26, 110, 22);
	early.press("\x1bOQ", KEY.left, "\x1b[6~");
	expect(railCursorLabels(early.raw(110))).toEqual(["P12"]);
});

test("role table keeps selected, unselected, and header columns aligned with empty and two-cell custom cursors", async () => {
	const palette = theme.getSvgPalette() as ConstructorParameters<typeof Theme>[0] &
		ConstructorParameters<typeof Theme>[1];
	for (const cursor of ["", "◆◆"]) {
		setThemeInstance(new Theme(palette, palette, theme.getColorMode(), "unicode", { "nav.cursor": cursor }));
		const b = await browser(false);
		const assertAligned = (rawLines: string[], selectedTag: string): void => {
			const header = stripAnsiLines(rawLines).find(line => line.includes("Model / thinking"));
			expect(header).toBeDefined();
			const roleColumn = header!.indexOf("Role");
			const modelColumn = header!.indexOf("Model / thinking");
			expect(roleColumn).toBe(3);
			expect(modelColumn).toBe(14);
			for (const tag of ["DEFAULT", "EXECUTOR", "ARCHITECT"]) {
				const row = roleRow(rawLines, tag);
				expect(row.plain.indexOf(tag)).toBe(roleColumn);
			}
			const selected = roleRow(rawLines, selectedTag);
			const unselectedTag = selectedTag === "DEFAULT" ? "EXECUTOR" : "DEFAULT";
			const unselected = roleRow(rawLines, unselectedTag);
			const binding = (tag: string) => (tag === "DEFAULT" ? "alpha/shared" : "beta/shared");
			expect(selected.plain.indexOf(binding(selectedTag))).toBe(modelColumn);
			expect(unselected.plain.indexOf(binding(unselectedTag))).toBe(modelColumn);
			expect(roleRow(rawLines, "ARCHITECT").plain.slice(modelColumn).startsWith("Auto · inherits default")).toBe(
				true,
			);
		};
		assertAligned(b.raw(89), "DEFAULT");
		b.press(KEY.down, KEY.down);
		assertAligned(b.raw(89), "EXECUTOR");
	}
});

test("wide Browse rail moves from Roles to Presets then All models with one cursor", async () => {
	const b = await browser(false);
	b.press(KEY.left);
	const roles = b.raw(110);
	expect(totalCursorCount(roles)).toBe(1);
	expect(contentCursorCount(roles)).toBe(0);
	expect(railCursorLabels(roles)).toEqual(["Roles"]);
	expectActiveRail(findRailLine(roles, "Roles"));

	b.press(KEY.down);
	const presets = b.raw(110);
	expect(totalCursorCount(presets)).toBe(1);
	expect(contentCursorCount(presets)).toBe(0);
	expect(railCursorLabels(presets)).toEqual(["Presets"]);
	expect(expectActiveRail(findRailLine(presets, "Presets")).plain).toContain("Presets");

	b.press(KEY.down);
	const allModels = b.raw(110);
	expect(totalCursorCount(allModels)).toBe(1);
	expect(contentCursorCount(allModels)).toBe(0);
	expect(railCursorLabels(allModels)).toEqual(["All models"]);
	expect(expectActiveRail(findRailLine(allModels, "All models")).plain).toContain("All models");
});

test("Right and Enter focus All models content from the Browse rail without applying", async () => {
	for (const key of [KEY.right, "\r"]) {
		const b = await browser(false);
		b.press(KEY.left, KEY.down, KEY.down, key);
		expect(b.selections).toEqual([]);
		expect(b.cancelled()).toBe(0);
		expect(b.settings.getModelRole("default")).toBe("alpha/shared");
		expect(b.settings.get("task.agentModelOverrides").executor).toBe("beta/shared");
		expect(b.render(110)).toContain("shared");

		const raw = b.raw(110);
		expect(totalCursorCount(raw)).toBe(1);
		expect(railCursorLabels(raw)).toEqual([]);
		expect(contentCursorCount(raw)).toBe(1);
		const allModelsRail = expectActiveRail(findRailLine(raw, "All models"));
		expect(countCursors(allModelsRail.plain)).toBe(0);
		const cursorLine = contentLines(raw).find(line => countCursors(line) > 0);
		expect(cursorLine).toContain("shared");
	}
});

test("wide browser keeps a stable frame height for empty search results and long lists", async () => {
	const short = await browser(false);
	const baselineHeight = short.raw(110).length;
	short.press(KEY.left, KEY.down);
	expect(railCursorLabels(short.raw(110))).toEqual(["Presets"]);
	expect(short.raw(110).length).toBe(baselineHeight);
	short.press(KEY.down, KEY.right);
	expect(short.raw(110).length).toBe(baselineHeight);
	short.press(..."no-such-model");
	expect(short.render(110)).toContain("No matching models");
	expect(short.raw(110).length).toBe(baselineHeight);

	const long = await browser(false, false, 80);
	expect(long.raw(110).length).toBe(baselineHeight);
	long.press(KEY.left, KEY.down, KEY.down, KEY.right);
	expect(long.render(110)).toContain("shared");
	expect(long.raw(110).length).toBe(baselineHeight);
});

test("shrinking from 90 to 89 columns hides the Browse rail and returns focus to the content", async () => {
	const b = await browser(false);
	const raw90 = b.raw(90);
	expect(findRailLine(raw90, "Roles")).toBeDefined();
	b.press(KEY.left);
	expect(railCursorLabels(b.raw(90))).toEqual(["Roles"]);

	const raw89 = b.raw(89);
	for (const line of raw89) expect(visibleWidth(line)).toBeLessThanOrEqual(89);
	expect(b.render(89)).not.toContain("Browse");
	expect(b.render(89)).toContain("Roles");
	expect(totalCursorCount(raw89)).toBe(1);
	expect(contentCursorCount(raw89)).toBe(1);
	expect(railCursorLabels(raw89)).toEqual([]);
	const cursorLine = b.lines(89).find(line => countCursors(line) > 0);
	expect(cursorLine).toContain("DEFAULT");

	b.press(KEY.down, KEY.down);
	expect(b.render(89)).toMatch(/›\s+EXECUTOR/);
	expect(b.selections).toEqual([]);
});

test("short comparison panes show both sides and Right moves the search caret", async () => {
	for (const rows of [12, 13]) {
		const b = await browser(false, false, 30, rows);
		b.press("\t", "\t", "\x10", KEY.down);
		expect(b.render()).toContain("Pinned:");
		expect(b.render()).toContain("Current:");
		b.press("\x10", ..."Orhid", "\x01", KEY.right, KEY.right, "c");
		expect(b.render()).toContain("> Orchid");
	}
});

test("short terminals keep role validation and pinned comparisons visible", async () => {
	const roles = await browser(false, false, 0, 11);
	selectRoleAction(roles, "+ new role");
	roles.press("\r", ..."default", "\r");
	expect(roles.render()).toContain("New role: default");
	expect(roles.render()).toContain("Choose a unique lowercase name");
	expect(roles.raw().length).toBeLessThanOrEqual(11);
	const models = await browser(false, false, 30, 16);
	models.press("\t", "\t", "\x10", KEY.down);
	expect(models.render()).toContain("Pinned comparison:");
	expect(models.render()).toContain("Current:");
	expect(models.raw().length).toBeLessThanOrEqual(16);
});

test("explicit nav.cursor overrides the slim cursor on both panes", async () => {
	const palette = theme.getSvgPalette() as ConstructorParameters<typeof Theme>[0] &
		ConstructorParameters<typeof Theme>[1];
	setThemeInstance(new Theme(palette, palette, theme.getColorMode(), "unicode", { "nav.cursor": "◆" }));
	const b = await browser(false);
	expect(b.render()).toContain("◆  DEFAULT");
	b.press(KEY.left);
	expect(b.render()).toContain("◆ Roles");
});

test("short action menus follow the selection even when the cursor matches labels or is empty", async () => {
	const palette = theme.getSvgPalette() as ConstructorParameters<typeof Theme>[0] &
		ConstructorParameters<typeof Theme>[1];
	for (const cursor of ["S", ""]) {
		setThemeInstance(new Theme(palette, palette, theme.getColorMode(), "unicode", { "nav.cursor": cursor }));
		const b = await browser(false, false, 0, 11);
		b.press("\t", "\t", "\r", ...Array<string>(7).fill(KEY.down));
		expect(b.render(110)).toContain("Set for all targets");
	}
});

test("compact tabs accept Right before the first render", async () => {
	const b = await browser(false, false, 0, 26, 80);
	b.press(KEY.right);
	expect(b.render(80)).toContain("Models · Presets");
});

test("PageDown before the first render uses the visible role count on a short terminal", async () => {
	const b = await browser(false, false, 0, 10);
	b.press("\x1b[6~");
	expect(selectedContentLine(b)).toContain("+ retry model");
	b.press("\x1b[6~");
	expect(b.render()).toContain("›  EXECUTOR");
});

test("short scoped menus preserve Escape and narrow pickers advertise Tab", async () => {
	const b = await browser(false, false, 0, 11);
	b.press("\t", "\t", "\r");
	expect(b.lines(32).at(-2)).toContain("Esc back");
	for (const temporary of [true, false]) {
		const picker = await browser(temporary);
		expect(picker.render(80)).toContain(temporary ? "Tab next category" : "←/→ category · Tab/Shift+Tab next/prev");
	}
});

test("wrapped keyboard hints end immediately above the border regardless of focus", async () => {
	const b = await browser(false);
	const footer = () => b.lines(110).at(-2);
	expect(footer()).toContain("Type to search all");
	selectRoleAction(b, "+ new role");
	b.press("\r");
	expect(footer()).toContain("Enter pick · Esc cancel");
	b.press("\x1b", KEY.left);
	expect(footer()).toContain("Esc back");
	b.press(KEY.down, KEY.down, KEY.right);
	expect(footer()).toContain("Ctrl+P pin");
	b.press("\r");
	expect(footer()).toContain("Enter select");
});

test("navigation hints follow focus and the assignment menu owns the cursor", async () => {
	const b = await browser(false);
	expect(b.render()).toContain("← Browse");
	b.press(KEY.left);
	expect(b.render()).toContain("→/Enter open");
	expect(b.render()).not.toContain("Backspace clear");
	b.press(KEY.backspace, KEY.down, KEY.down, KEY.right);
	expect(b.settings.getModelRole("default")).toBe("alpha/shared");
	expect(b.render()).toContain("Ctrl+P pin");
	b.press("\r");
	expect(b.render()).toContain("Enter select");
	expect(totalCursorCount(b.raw())).toBe(1);
	b.press("\x1b[A");
	expect(b.render(32)).toContain("Set for all targets");
	expect(b.selections).toEqual([]);
});

test("printable input on the focused Browse rail starts global search across all models", async () => {
	const roles = await browser(false);
	roles.press(KEY.left);
	expect(railCursorLabels(roles.raw())).toEqual(["Roles"]);
	roles.press("x");
	const rolesRender = roles.render(110);
	expect(rolesRender).toContain("Models · All models");
	expect(rolesRender).toContain("> x");
	expect(railCursorLabels(roles.raw())).toEqual([]);
	expect(roles.settings.getModelRole("default")).toBe("alpha/shared");
	expect(roles.selections).toEqual([]);

	const space = await browser(false);
	space.press(KEY.left, KEY.space);
	expect(railCursorLabels(space.raw())).toEqual(["Roles"]);
	expect(space.render(110)).toContain("Models · Roles");

	const profile: ModelProfileDefinition = {
		name: "alpha-profile",
		displayName: "Alpha Profile",
		requiredProviders: ["alpha"],
		modelMapping: { default: "alpha/shared" },
		source: "registry",
	};
	const presets = await browser(false, false, 0, 26, 110, 0, new Map([[profile.name, profile]]));
	presets.press(KEY.left, KEY.down, KEY.right);
	presets.press("\r");
	presets.press(KEY.left);
	expect(railCursorLabels(presets.raw())).toEqual(["Presets"]);
	presets.press("d");
	const presetsRender = presets.render(110);
	expect(presetsRender).toContain("Models · All models");
	expect(presetsRender).toContain("> d");
	expect(presets.selections).toEqual([]);
	expect(railCursorLabels(presets.raw())).toEqual([]);

	const canonical = await browser(false);
	canonical.press(KEY.left);
	for (let step = 0; step < 4; step++) canonical.press("\t");
	expect(railCursorLabels(canonical.raw())).toEqual(["Canonical"]);
	canonical.press("o");
	const canonicalRender = canonical.render(110);
	expect(canonicalRender).toContain("Models · All models");
	expect(canonicalRender).toContain("> o");
	expect(railCursorLabels(canonical.raw())).toEqual([]);

	const provider = await browser(false);
	provider.press(KEY.left);
	for (let step = 0; step < 5; step++) provider.press("\t");
	expect(railCursorLabels(provider.raw())).toEqual(["ALPHA"]);
	provider.press("o");
	const providerRender = provider.render(110);
	expect(providerRender).toContain("Models · All models");
	expect(providerRender).toContain("> o");
	expect(railCursorLabels(provider.raw())).toEqual([]);
	provider.press(KEY.backspace);
	expect(provider.render(110)).toContain("Models · ALPHA");
	expect(provider.selections).toEqual([]);
});

test("focused Browse rail typing preserves the active role edit target", async () => {
	for (const [tag, slot, retry] of [
		["EXECUTOR", "primary model", false],
		["EXECUTOR", "retry 1", true],
		["IMAGE", "primary model", false],
	] as const) {
		const b = await browser(false);
		selectRoleRow(b, tag);
		if (retry) {
			pressUntilContentSelected(b, line => line.includes("+ retry model") || line.includes("+ alternative"));
			b.press("\r");
		} else {
			b.press("\r");
		}
		expect(b.render(110)).toContain(`Assign ${tag} · ${slot}`);
		b.press(KEY.left);
		expect(railCursorLabels(b.raw())).toEqual(["All models"]);
		b.press("o");
		const render = b.render(110);
		expect(render).toContain(`Assign ${tag} · ${slot}`);
		expect(render).toContain("> o");
		expect(railCursorLabels(b.raw())).toEqual([]);
	}
});

test("focused Browse rail typing from a preserved Presets preview keeps the role edit target", async () => {
	const b = await browser(false);
	selectRoleRow(b, "EXECUTOR");
	b.press("\r");
	expect(b.render(110)).toContain("Assign EXECUTOR · primary model");
	b.press(KEY.left, KEY.up);
	expect(railCursorLabels(b.raw())).toEqual(["Presets"]);
	b.press("o");
	expect(b.render(110)).toContain("Assign EXECUTOR · primary model");
	expect(b.render(110)).toContain("> o");
});

test("focused Browse rail typing resets the selection while All models is already active", async () => {
	const b = await browser(false, false, 4);
	switchToCategory(b, "All models");
	b.press(KEY.down, KEY.down, KEY.down);
	expect(selectedContentLine(b)).not.toContain("alpha/shared");
	b.press(KEY.left);
	expect(railCursorLabels(b.raw())).toEqual(["All models"]);
	b.press("s");
	expect(b.render(110)).toContain("> s");
	expect(selectedContentLine(b)).toContain("alpha/shared");
});

test("focused Browse rail typing matches the global search route across every destination and state", async () => {
	for (const state of RAIL_MATRIX_STATES) {
		for (const destination of RAIL_MATRIX_DESTINATIONS) {
			const b = await setupRailMatrixState(state);
			const storage = destination === "Recent" ? recentUsageOrderSpy(b) : undefined;
			try {
				focusRailDestination(b, destination);
				b.press(...(state === "existingQuery" ? "d" : "shared"));
				expect(b.selector.getSearchInput().getValue()).toBe("shared");
				const typed = b.render(110);
				expect(typed).toContain("> shared");
				expect(typed).toContain("All models");
				expect(typed).toContain("alpha/shared");
				expect(typed).toContain("beta/shared");
				const expectedFirst = destination === "BETA" || destination === "Recent" ? "beta/shared" : "alpha/shared";
				expect(selectedContentLine(b)).toContain(expectedFirst);
				const header =
					destination !== "Roles" && state in RAIL_MATRIX_HEADERS
						? RAIL_MATRIX_HEADERS[state as keyof typeof RAIL_MATRIX_HEADERS]
						: undefined;
				if (header) {
					expect(typed).toContain(header);
				} else {
					expect(typed).toContain("Models · All models");
					expect(typed).not.toContain("Assign ");
				}
				if (state === "pendingClear") expect(typed).not.toContain("Press Backspace again");

				for (let i = 0; i < "shared".length; i++) b.press(KEY.backspace);
				expect(b.selector.getSearchInput().getValue()).toBe("");
				const cleared = b.render(110);
				expect(cleared).not.toContain("> shared");
				if (header) expect(cleared).toContain(header);
				if (destination === "BETA" || destination === "Recent") {
					expect(cleared).toContain("shared");
					expect(cleared).not.toContain("Orchid");
				} else {
					if (!header) expect(cleared).toContain("Models · All models");
					expect(cleared).toContain("alpha/shared");
					expect(cleared).toContain("beta/shared");
				}
				expect(b.settings.getModelRole("default")).toBe("alpha/shared");
				expect(b.settings.get("task.agentModelOverrides").executor).toBe("beta/shared");
			} finally {
				storage?.mockRestore();
			}
		}
	}
});

test("focused Browse rail typing applies Enter to the preserved role target outside Roles", async () => {
	const cases = [
		{ state: "assignment", role: "executor" },
		{ state: "retry", role: "executor" },
		{ state: "image", role: "image" },
	] as const;
	for (const { state, role } of cases) {
		const header = RAIL_MATRIX_HEADERS[state];
		for (const destination of RAIL_MATRIX_DESTINATIONS) {
			const b = await setupRailMatrixState(state, 1);
			const storage = destination === "Recent" ? recentUsageOrderSpy(b) : undefined;
			try {
				focusRailDestination(b, destination);
				if (destination === "Roles") {
					b.press(..."extra");
					expect(b.selector.getSearchInput().getValue()).toBe("extra");
					expect(selectedContentLine(b)).toContain("alpha/extra-0");
					expect(b.render(110)).not.toContain(header);
					b.press("\r");
					expect(b.selections).toEqual([]);
					expect(b.settings.getModelRole("default")).toBe("alpha/shared");
					expect(b.settings.get("task.agentModelOverrides").executor).toBe("beta/shared");
					continue;
				}
				b.press(..."extra");
				expect(b.selector.getSearchInput().getValue()).toBe("extra");
				expect(b.render(110)).toContain(header);
				expect(selectedContentLine(b)).toContain("alpha/extra-0");
				if (state === "retry") {
					b.press("\r");
					await waitFor(() => {
						const value = (b.settings.get("task.agentModelOverrides") as Record<string, unknown>).executor;
						return Array.isArray(value) && value.includes("alpha/extra-0");
					});
					expect((b.settings.get("task.agentModelOverrides") as Record<string, unknown>).executor).toEqual([
						"beta/shared",
						"alpha/extra-0",
					]);
				} else {
					b.press("\r");
					if (b.selections.length === 0) b.press("\r");
					expect(b.selections.at(-1)).toMatchObject({ kind: "assignment", role, selector: "alpha/extra-0" });
				}
			} finally {
				storage?.mockRestore();
			}
		}
	}
});

test("focused Browse rail typing without a role target never assigns a role on Enter", async () => {
	for (const state of ["plain", "pendingClear", "existingQuery"] as const) {
		for (const destination of RAIL_MATRIX_DESTINATIONS) {
			const b = await setupRailMatrixState(state, 1);
			const storage = destination === "Recent" ? recentUsageOrderSpy(b) : undefined;
			try {
				focusRailDestination(b, destination);
				b.press(...(state === "existingQuery" ? "d" : "extra"));
				b.press("\r");
				expect(b.selections).toEqual([]);
				expect(b.settings.getModelRole("default")).toBe("alpha/shared");
				expect(b.settings.get("task.agentModelOverrides").executor).toBe("beta/shared");
			} finally {
				storage?.mockRestore();
			}
		}
	}
});

test("Space on the focused Browse rail never starts search for any destination", async () => {
	for (const destination of RAIL_MATRIX_DESTINATIONS) {
		const b = await browser(false);
		focusRailDestination(b, destination);
		const before = b.render(110);
		b.press(KEY.space);
		expect(b.selector.getSearchInput().getValue()).toBe("");
		expect(railCursorLabels(b.raw())).toEqual([destination]);
		expect(b.render(110)).toBe(before);
	}
});

test("focused Browse rail paste searches from Provider, Recent, and Presets rails and preserves the role edit target", async () => {
	for (const destination of ["BETA", "Recent", "Presets"] as const) {
		const b = await setupRailMatrixState("assignment");
		const storage = destination === "Recent" ? recentUsageOrderSpy(b) : undefined;
		try {
			focusRailDestination(b, destination);
			b.press(bracketedPaste("shared"));
			expect(b.selector.getSearchInput().getValue()).toBe("shared");
			expect(b.render(110)).toContain("> shared");
			expect(b.render(110)).toContain("Assign EXECUTOR · primary model");
			if (destination !== "Presets") {
				expect(selectedContentLine(b)).toContain("beta/shared");
				for (let i = 0; i < "shared".length; i++) b.press(KEY.backspace);
				expect(b.selector.getSearchInput().getValue()).toBe("");
				expect(b.render(110)).toContain("Assign EXECUTOR · primary model");
				expect(contentLines(b.raw(110)).map(line => line.trim())).toContain(destination);
				if (destination === "BETA") expect(contentLines(b.raw(110)).join("\n")).not.toContain("Orchid");
			} else {
				for (let i = 0; i < "shared".length; i++) b.press(KEY.backspace);
				expect(b.selector.getSearchInput().getValue()).toBe("");
				expect(b.render(110)).toContain("Assign EXECUTOR · primary model");
			}
			expect(b.selections).toEqual([]);
			b.press("\r", "\r");
			await waitFor(() => b.selections.length > 0);
			expect(b.selections.at(-1)).toMatchObject({ kind: "assignment", role: "executor" });
		} finally {
			storage?.mockRestore();
		}
	}
});

test("focused Browse rail paste split across input chunks matches a single paste", async () => {
	const b = await browser(false);
	focusRailDestination(b, "All models");
	b.press("\x1b[20", "0~sha");
	expect(b.selector.getSearchInput().getValue()).toBe("");
	b.press("red\x1b[20");
	expect(b.selector.getSearchInput().getValue()).toBe("");
	b.press("1~");
	expect(b.selector.getSearchInput().getValue()).toBe("shared");
	expect(b.render(110)).toContain("> shared");
	expect(b.selections).toEqual([]);
});

test("focused Browse rail split paste with newlines and spaces never triggers Enter, Space, or shortcuts", async () => {
	const b = await browser(false, false, 1);
	focusRailDestination(b, "All models");
	b.press(`${PASTE_START}sha`);
	b.press("\n");
	b.press("red");
	b.press(" ");
	b.press(`extra${PASTE_END}`);
	expect(b.selector.getSearchInput().getValue()).toBe("shared extra");
	expect(b.render(110)).toContain("> shared extra");
	expect(b.selections).toEqual([]);
	expect(b.cancelled()).toBe(0);
	expect(b.render(110)).not.toContain("Assign ");
	expect(b.settings.getModelRole("default")).toBe("alpha/shared");
	b.press("\r");
	expect(b.selections).toEqual([]);
});

test("paste containing newlines and spaces matches the focused search field result", async () => {
	const frame = bracketedPaste("Extra\n model");
	const direct = await browser(false, false, 2);
	switchToCategory(direct, "All models");
	direct.press(frame);
	const rail = await browser(false, false, 2);
	focusRailDestination(rail, "All models");
	rail.press(frame);
	expect(direct.selector.getSearchInput().getValue()).toBe("Extra model");
	expect(rail.selector.getSearchInput().getValue()).toBe(direct.selector.getSearchInput().getValue());
	expect(selectedContentLine(rail)).toBe(selectedContentLine(direct));
});

test("focused Browse rail paste of a space starts search instead of acting as the Space key", async () => {
	const b = await browser(false);
	focusRailDestination(b, "All models");
	b.press(bracketedPaste(" "));
	expect(b.selector.getSearchInput().getValue()).toBe(" ");
	b.press(KEY.backspace);
	expect(b.selector.getSearchInput().getValue()).toBe("");
});

test("bracketed paste on the Roles tab and narrow Presets landing starts search like typing", async () => {
	const roles = await browser(false);
	roles.press(bracketedPaste("shared"));
	expect(roles.selector.getSearchInput().getValue()).toBe("shared");
	expect(roles.render(110)).toContain("> shared");

	const narrow = await browser(false, false, 0, 26, 60);
	narrow.press("\t");
	expectNarrowCategory(narrow, "Presets");
	narrow.press(bracketedPaste("shared"));
	expect(narrow.selector.getSearchInput().getValue()).toBe("shared");
	expect(narrow.render(60)).toContain("> shared");
});

test("focused Browse rail non-paste keys keep existing behavior", async () => {
	const b = await browser(false);
	focusRailDestination(b, "All models");
	for (const key of [KEY.altLeft, KEY.altRight, KEY.shiftUp, KEY.shiftDown, KEY.backspace]) {
		const before = b.render(110);
		b.press(key);
		expect(b.selector.getSearchInput().getValue()).toBe("");
		expect(railCursorLabels(b.raw())).toEqual(["All models"]);
		expect(b.render(110)).toBe(before);
	}
	b.press(..."shared");
	expect(b.selector.getSearchInput().getValue()).toBe("shared");
});

test("Tab and Shift+Tab follow visible Browse order, including presets and providers", async () => {
	const b = await browser(false);
	b.press(KEY.left);
	for (const label of ["Presets", "All models", "Recent", "Canonical", "ALPHA", "BETA", "Roles"]) {
		b.press("\t");
		expect(railCursorLabels(b.raw())).toEqual([label]);
	}
	b.press("\x1b[Z");
	expect(railCursorLabels(b.raw())).toEqual(["BETA"]);
	expect(b.selections).toEqual([]);
});

test("narrow Tab and Shift+Tab follow the same Browse order and wrap", async () => {
	const b = await browser(false, false, 0, 26, 60);
	expectNarrowCategory(b, "Roles");
	for (const label of ["Presets", "All models", "Recent", "Canonical", "ALPHA", "BETA", "Roles"]) {
		b.press("\t");
		expectNarrowCategory(b, label);
	}
	b.press("\x1b[Z");
	const wrapped = expectNarrowCategory(b, "BETA");
	expect(wrapped.raw).toContain(theme.getFgAnsi("accent"));
	for (const label of ["ALPHA", "Canonical", "Recent", "All models", "Presets", "Roles"]) {
		b.press("\x1b[Z");
		expectNarrowCategory(b, label);
	}
	expect(b.selections).toEqual([]);
});

test("narrow left and right cycle categories in Browse order", async () => {
	const b = await browser(false, false, 0, 26, 60);
	b.press(KEY.right);
	expectNarrowCategory(b, "Presets");
	b.press("\t");
	expectNarrowCategory(b, "All models");
	b.press(KEY.right);
	expectNarrowCategory(b, "Recent");
	b.press(KEY.left);
	expectNarrowCategory(b, "All models");
	b.press(KEY.left);
	expectNarrowCategory(b, "Presets");
	b.press("\x1b[Z");
	expectNarrowCategory(b, "Roles");
	b.press(KEY.left);
	expectNarrowCategory(b, "BETA");
	b.press(KEY.right);
	expectNarrowCategory(b, "Roles");
	expect(b.selections).toEqual([]);
});

test("narrow Presets exposes its category and leaves through Tab and Shift+Tab", async () => {
	const b = await browser(false, false, 0, 26, 60);
	b.press("\t");
	const presets = expectNarrowCategory(b, "Presets");
	expect(presets.raw).toContain(theme.bold(theme.fg("accent", "Presets")));
	expect(b.render(60)).toContain("Model presets");
	b.press("\t");
	expectNarrowCategory(b, "All models");
	b.press("\x1b[Z");
	expectNarrowCategory(b, "Presets");
	b.press("\x1b[Z");
	expectNarrowCategory(b, "Roles");
});

test("resizing between wide and narrow while in Presets keeps Browse order and category visibility", async () => {
	const b = await browser(false);
	b.press(KEY.left, "\t");
	expect(railCursorLabels(b.raw(110))).toEqual(["Presets"]);
	expectNarrowCategory(b, "Presets");
	expect(b.render(60)).not.toContain("← Browse");
	b.press("\x1b[Z");
	expectNarrowCategory(b, "Roles");
	b.press("\t");
	expectNarrowCategory(b, "Presets");
	b.press("\t");
	expectNarrowCategory(b, "All models");
	const wide = b.raw(110);
	expect(expectActiveRail(findRailLine(wide, "All models")).plain).toContain("All models");
});

type RolePickingFlow = "assignment" | "retry";
type SelectorLayout = "wide" | "narrow";

const ROLE_PICKING_SLOTS: Record<RolePickingFlow, string> = {
	assignment: "primary model",
	retry: "retry 1",
};

function startRolePicking(b: BrowserFixture, flow: RolePickingFlow, width: number): void {
	selectRoleRow(b, "EXECUTOR");
	if (flow === "retry") pressUntilContentSelected(b, line => line.includes("+ retry model"));
	b.press("\r");
	expectAssignHeader(b.raw(width), "EXECUTOR", "accent", ROLE_PICKING_SLOTS[flow]);
}

function navigateToRoles(b: BrowserFixture, layout: SelectorLayout, width: number): void {
	if (layout === "wide") {
		b.press("\x1b[Z");
		expect(b.render(width)).toContain("Model presets");
		b.press("\x1b[Z");
		return;
	}
	for (const label of ["Recent", "Canonical", "ALPHA", "BETA"]) {
		b.press("\t");
		expectNarrowCategory(b, label);
	}
	b.press("\t");
	expectNarrowCategory(b, "Roles");
}

test("showing Roles clears role picking in wide and narrow layouts for assignment and chain targets", async () => {
	for (const layout of ["wide", "narrow"] as const) {
		const width = layout === "wide" ? 110 : 60;
		for (const flow of ["assignment", "retry"] as const) {
			const b = await browser(false, false, 1, 26, width);
			startRolePicking(b, flow, width);
			if (layout === "narrow") {
				for (const label of ["Recent", "Canonical", "ALPHA", "BETA"]) {
					b.press("\t");
					expectNarrowCategory(b, label);
					expectAssignHeader(b.raw(width), "EXECUTOR", "accent", ROLE_PICKING_SLOTS[flow]);
				}
				b.press("\t");
				expectNarrowCategory(b, "Roles");
			} else {
				navigateToRoles(b, layout, width);
			}
			const roles = b.render(width);
			expect(roles).not.toContain("Assign ");
			expect(roles).toContain("Cycle:");
			b.press("\x1b[Z");
			const after = b.render(width);
			expect(after).not.toContain("Assign ");
			expect(after).toContain("Models · BETA");
			expect(b.selections).toEqual([]);
		}
	}
});

test("typing and pasting on Roles after category navigation are plain searches with no role target", async () => {
	for (const layout of ["wide", "narrow"] as const) {
		const width = layout === "wide" ? 110 : 60;
		for (const flow of ["assignment", "retry"] as const) {
			for (const input of ["type", "paste"] as const) {
				const b = await browser(false, false, 1, 26, width);
				startRolePicking(b, flow, width);
				navigateToRoles(b, layout, width);
				expect(b.render(width)).not.toContain("Assign ");
				if (input === "paste") b.press(bracketedPaste("extra"));
				else b.press(..."extra");
				expect(b.selector.getSearchInput().getValue()).toBe("extra");
				expect(b.render(width)).toContain("> extra");
				expect(b.render(width)).not.toContain("Assign ");
				expect(b.selections).toEqual([]);
			}
		}
	}
});

test("narrow category hints match the real keys and stay bounded at 60 and 28 columns", async () => {
	for (const width of [60, 28]) {
		const b = await browser(false, false, 0, 26, width);
		const roles = b.render(width);
		expect(roles).toContain("←/→ category");
		expect(roles).toContain("Tab/Shift+Tab next/prev");
		for (const label of ["Presets", "All models", "Recent", "Canonical", "ALPHA", "BETA", "Roles"]) {
			b.press("\t");
			const raw = b.selector.render(width);
			for (const line of raw) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const rendered = stripAnsiLines(raw).join("\n");
			if (label === "Presets") {
				expect(rendered).toContain("Tab/Shift+Tab next/prev");
				expect(rendered).not.toContain("Tab browse");
			}
		}
	}
});

test("cycling through Presets preserves the assignment target and cycling through Roles preserves search", async () => {
	const role = await browser(false);
	selectRoleRow(role, "EXECUTOR");
	role.press("\r", "\x1b[Z");
	expect(role.render()).toContain("Model presets");
	role.press("\t");
	expectAssignHeader(role.raw(), "EXECUTOR", "accent", "primary model");
	role.press("\r", "\r");
	expect(role.selections).toEqual([expect.objectContaining({ role: "executor", selector: "beta/shared" })]);
	const search = await browser(false);
	search.press(..."Orchid", "\x1b[Z", "\x1b[Z");
	expect(search.render()).toContain("Cycle:");
	search.press(KEY.left, "\x1b", "\t", "\t");
	expect(search.render()).toContain("> Orchid");
});

test("role target stays prominent while tabbing across model categories", async () => {
	const b = await browser(false);
	selectRoleRow(b, "EXECUTOR");
	b.press("\r");
	for (const label of ["All models", "Recent", "CANONICAL", "ALPHA"]) {
		const rawLines = b.raw();
		expect(contentLines(rawLines).map(line => line.trim())).toContain(label);
		expectAssignHeader(rawLines, "EXECUTOR", "accent", "primary model");
		b.press("\t");
	}
	b.press("\x1b[Z");
	expectActiveRail(findRailLine(b.raw(), "ALPHA"));
	expect(b.render()).toContain("Orchid");
	expect(b.selections).toEqual([]);
});

test("bidi controls in provider IDs and model names are stripped while selection keeps raw IDs", async () => {
	const base = getBundledModel("openai", "gpt-4o");
	const rawProvider = "evil\u202Eprov\u2066";
	const rawModelName = "Model\u202Ename\u2066";
	const models = [
		{ ...base, provider: rawProvider, id: "bidi-model", name: rawModelName, reasoning: false },
		{ ...base, provider: "plain", id: "plain-model", name: "Plain Model", reasoning: false },
	];
	const registry = {
		getAll: () => models,
		getAvailable: () => models,
		getError: () => undefined,
		getModelProfiles: () => new Map(),
		getCanonicalModelSelections: () => [],
		getDiscoverableProviders: () => [],
		getProviderDiscoveryState: () => undefined,
		hasConfiguredProviderAuth: () => true,
	} as unknown as ModelRegistry;
	const settings = Settings.isolated({});
	const selections: ModelSelectorSelection[] = [];
	const selector = new ModelSelectorComponent(
		{ terminal: { rows: 26, columns: 110 }, requestRender() {} } as unknown as TUI,
		models[0],
		settings,
		registry,
		models.map(model => ({ model })),
		selection => selections.push(selection),
		() => {},
		{ temporaryOnly: true, rolesFirst: true },
	);
	await Bun.sleep(0);
	const rendered = stripAnsiLines(selector.render(110)).join("\n");
	expect(rendered).not.toMatch(BIDI_RE);
	expect(rendered).toContain("evilprov/bidi-model");
	expect(rendered).toContain("Modelname");
	selector.handleInput("\r");
	expect(selections).toEqual([
		expect.objectContaining({
			selector: `${rawProvider}/bidi-model`,
			model: expect.objectContaining({ provider: rawProvider, id: "bidi-model" }),
		}),
	]);
});

test("provider display names with bidi controls are stripped from sidebar tabs", async () => {
	const base = getBundledModel("openai", "gpt-4o");
	const bidiProvider = "evil\u202Eprov\u2066";
	const displayProvider = "display";
	const displayName = "Display\u202Ename\u2066";
	const models = [
		{ ...base, provider: bidiProvider, id: "bidi-model", name: "Bidi Model", reasoning: false },
		{ ...base, provider: displayProvider, id: "display-model", name: "Display Model", reasoning: false },
	];
	const registry = {
		getAll: () => models,
		getAvailable: () => models,
		getError: () => undefined,
		getModelProfiles: () => new Map(),
		getCanonicalModelSelections: () => [],
		getDiscoverableProviders: () => [],
		getProviderDisplayName: (provider: string) => (provider === displayProvider ? displayName : undefined),
		hasConfiguredProviderAuth: () => true,
	} as unknown as ModelRegistry;
	const selector = new ModelSelectorComponent(
		{ terminal: { rows: 26, columns: 110 }, requestRender() {} } as unknown as TUI,
		models[0],
		Settings.isolated({ modelRoles: { default: `${bidiProvider}/bidi-model` } }),
		registry,
		models.map(model => ({ model })),
		() => {},
		() => {},
		{ temporaryOnly: false, rolesFirst: true },
	);
	await Bun.sleep(0);
	const rendered = stripAnsiLines(selector.render(110)).join("\n");
	expect(rendered).not.toMatch(BIDI_RE);
	expect(rendered).toContain("EVILPROV");
	expect(rendered).toContain("Displayname");
});
