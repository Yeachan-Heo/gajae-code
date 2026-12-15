import { beforeAll, describe, expect, test } from "bun:test";
import { getBundledModel, type Model } from "@gajae-code/ai";
import { visibleWidth } from "@gajae-code/tui";
import { RoleModelPicker } from "../src/modes/components/role-model-picker";
import { setThemeInstance } from "../src/modes/theme/theme";
import { loadTestTheme } from "./helpers/test-theme";

const base = getBundledModel("openai", "gpt-4o");
const alpha: Model = {
	...base,
	id: "alpha",
	name: "Shared name",
	provider: "openai",
	input: ["text"],
	reasoning: false,
};
const beta: Model = {
	...base,
	id: "beta",
	name: "Shared name",
	provider: "anthropic",
	input: ["text", "image"],
	reasoning: true,
	cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 3 },
	contextWindow: 200000,
	maxTokens: 4096,
};
const down = "\x1b[B";
const up = "\x1b[A";
const enter = "\r";
const text = (picker: RoleModelPicker, width = 140): string =>
	picker
		.render(width)
		.map(line => Bun.stripANSI(line))
		.join("\n");
const picker = (initial?: Model): RoleModelPicker =>
	new RoleModelPicker(
		[alpha, beta],
		["anthropic/beta", "missing/model"],
		new Map([["anthropic/beta", "planner, critic"]]),
		model => (model === beta ? 42.25 : null),
		initial,
	);

beforeAll(async () => setThemeInstance(await loadTestTheme()));

describe("role model picker key/render harness", () => {
	test("initial identity, wrapped navigation, Enter and unconditional Escape", () => {
		const catalog = picker({ ...beta });
		expect(catalog.handleInput(enter)).toBe(beta);
		catalog.handleInput(down);
		expect(catalog.handleInput(enter)).toBe(alpha);
		catalog.handleInput(up);
		expect(catalog.handleInput(enter)).toBe(beta);
		catalog.handleInput("not a model");
		expect(catalog.handleInput(enter)).toBeUndefined();
		expect(catalog.handleInput("\x1b")).toBe("cancel");
	});

	test("provider sidebar and Recent contain only supplied authorized models", () => {
		const catalog = picker();
		catalog.handleInput("\t");
		catalog.handleInput(down);
		expect(text(catalog)).toContain("Provider: Recent");
		expect(text(catalog, 28)).toContain("> Provider: Recent");
		expect(text(catalog, 28)).toContain("Enter pick · Esc cancel");
		expect(text(catalog, 28)).toContain("Ctrl+P pin/unpin");
		expect(text(catalog, 28)).toContain("Ctx 200000 max 4096");
		expect(text(catalog)).not.toContain("missing/model");
		expect(catalog.handleInput(enter)).toBeUndefined();
		expect(catalog.handleInput(enter)).toBe(beta);
		catalog.handleInput("\t");
		catalog.handleInput(down);
		expect(text(catalog)).toContain("Provider: anthropic");
		catalog.handleInput(down);
		expect(text(catalog)).toContain("Provider: openai");
		catalog.handleInput("\t");
		expect(catalog.handleInput(enter)).toBe(alpha);
	});

	test("search distinguishes provider IDs and backspace restores the catalog", () => {
		const catalog = picker();
		catalog.handleInput("ANTHROPIC/beta");
		expect(catalog.handleInput(enter)).toBe(beta);
		expect(text(catalog)).toContain("1/1");
		for (let i = 0; i < "ANTHROPIC/beta".length; i++) catalog.handleInput("\x7f");
		expect(text(catalog)).toContain("1/2");
	});

	test("capability toggles intersect with search without stealing printable text", () => {
		const catalog = picker();
		catalog.handleInput("\x16");
		expect(text(catalog)).toContain("Image on");
		expect(catalog.handleInput(enter)).toBe(beta);
		catalog.handleInput("\x12");
		expect(text(catalog)).toContain("Reasoning on");
		catalog.handleInput("alpha");
		expect(text(catalog)).toContain("No matching models");
		catalog.handleInput("\x16");
		expect(catalog.handleInput(enter)).toBeUndefined();
		catalog.handleInput("\x12");
		expect(catalog.handleInput(enter)).toBe(alpha);
	});

	test("role badges, catalog detail and session rate remain distinct from comparison", () => {
		const catalog = picker(beta);
		expect(text(catalog)).toContain("[planner, critic]");
		expect(text(catalog)).toContain("Catalog $/1M: input 2 / output 8");
		expect(text(catalog)).toContain("Cache read 0.2 / write 3");
		expect(text(catalog)).toContain("Context 200000 / max output 4096");
		expect(text(catalog)).toContain("Session output: 42.3 tok/s");
		catalog.handleInput("\x10");
		catalog.handleInput(up);
		expect(text(catalog)).toContain("Selected: openai/alpha");
		expect(text(catalog)).toContain("Pinned comparison: anthropic/beta");
		expect(text(catalog)).toContain("Session output: unknown");
		catalog.handleInput(down);
		catalog.handleInput("\x10");
		expect(text(catalog)).not.toContain("Pinned comparison:");
	});

	test("empty catalogs, unknown rates and invalid widths have explicit safe output", () => {
		const empty = new RoleModelPicker([], [], new Map(), () => null);
		expect(text(empty)).toContain("No matching models");
		expect(empty.handleInput(down)).toBeUndefined();
		expect(empty.handleInput(enter)).toBeUndefined();
		for (const width of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(empty.render(width)).toEqual([]);
		for (const rate of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
			expect(text(new RoleModelPicker([alpha], [], new Map(), () => rate))).toContain("Session output: unknown");
		}
	});

	test("large catalog scrolls both lists with bounded height at narrow and wide widths", () => {
		const models = Array.from(
			{ length: 100 },
			(_, index): Model => ({
				...alpha,
				id: `model-${index}`,
				provider: `provider-${String(index).padStart(3, "0")}`,
			}),
		);
		const catalog = new RoleModelPicker(models, [], new Map(), () => 0, models[99]);
		catalog.handleInput("\x10");
		for (const width of [1, 2, 20, 40, 72, 100, 160]) {
			const lines = catalog.render(width);
			expect(lines.length).toBeLessThanOrEqual(24);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
		expect(text(catalog)).toContain("provider-099/model-99");
		catalog.handleInput("\t");
		catalog.handleInput(up);
		expect(text(catalog)).toContain("> Back to Roles");
		catalog.handleInput(up);
		expect(text(catalog)).toContain("> provider-099");
		expect(text(catalog, 40)).toContain("Provider: provider-099");
	});

	test("untrusted catalog and badge text cannot inject terminal controls or rows", () => {
		const dirty: Model = {
			...beta,
			id: "漢字\n\x1b[31mID\t",
			name: "name\r\x1b]0;owned\x07",
			provider: "provider\n\x1b[2J",
		};
		const catalog = new RoleModelPicker(
			[dirty],
			[],
			new Map([[`${dirty.provider}/${dirty.id}`, "role\n\x1b[2J\tbadge"]]),
			() => null,
		);
		const rendered = catalog.render(100);
		expect(rendered.join("")).not.toContain("\x1b[2J");
		expect(rendered.join("")).not.toContain("\x1b]0;");
		for (const line of rendered) {
			expect(line).not.toMatch(/[\r\n\t\x07]/);
			expect(visibleWidth(line)).toBeLessThanOrEqual(100);
		}
		expect(catalog.handleInput(enter)).toBe(dirty);
	});
});
