import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { DesktopModel, DesktopThinking } from "@gajae-code/desktop-host/protocol";
import { filterDesktopModels, ModelPicker } from "../src/ModelPicker";
import { ReasoningSelect } from "../src/ReasoningSelect";
import { placeSelectMenu } from "../src/Select";

const models: DesktopModel[] = [
	{ id: "first/shared", provider: "first", name: "Shared code model", contextWindow: 128000, reasoning: false, thinking: { options: [] } },
	{ id: "second/shared", provider: "second", name: "Shared code model", contextWindow: 64000, reasoning: false, thinking: { options: [] } },
	{ id: "second/review-v2", provider: "second", name: "Review only", contextWindow: 32000, reasoning: false, thinking: { options: [] } },
];

const thinking: DesktopThinking = {
	level: "high",
	options: [
		{ value: "inherit", label: "Inherit" },
		{ value: "low", label: "Low" },
		{ value: "high", label: "High" },
	],
	available: true,
	scope: "session",
	mode: "effort",
};

describe("desktop model and reasoning controls", () => {
	test("combines provider, name and model-ID terms without conflating equal names", () => {
		expect(filterDesktopModels(models, "  SECOND   shared ").map(model => model.id)).toEqual(["second/shared"]);
		expect(filterDesktopModels(models, "review-V2 only").map(model => model.id)).toEqual(["second/review-v2"]);
		expect(filterDesktopModels(models, "first review")).toEqual([]);
		expect(models.map(model => model.id)).toEqual(["first/shared", "second/shared", "second/review-v2"]);
	});

	test("treats punctuation as literal search text and preserves empty-catalog state", () => {
		expect(filterDesktopModels(models, ".*")).toEqual([]);
		expect(filterDesktopModels([], "shared")).toEqual([]);
	});

	test("preserves configured model identity when its catalog entry is unavailable", () => {
		for (const catalog of [[], models]) {
			const html = renderToStaticMarkup(<ModelPicker models={catalog} selectedId="unlisted/configured" disabled onSelect={() => {}} />);
			expect(html).toContain('aria-label="Select model: unlisted/configured"');
			expect(html).toContain('title="unlisted/configured"');
			expect(html).toContain(">unlisted/configured</span>");
			expect(html).not.toContain("Not selected");
		}
		const absent = renderToStaticMarkup(<ModelPicker models={[]} onSelect={() => {}} />);
		expect(absent).toContain('aria-label="Select model: Not selected"');
	});

	test("model and reasoning triggers start with their labels and retain only the trailing chevron", () => {
		const controls = [
			{ control: <ModelPicker models={models} selectedId="first/shared" onSelect={() => {}} />, label: "Shared code model" },
			{ control: <ReasoningSelect thinking={thinking} onChange={() => {}} />, label: "High" },
		];
		for (const { control, label } of controls) {
			const html = renderToStaticMarkup(control);
			const trigger = html.match(/<button\b[^>]*>([\s\S]*?)<\/button>/u)?.[1];
			expect(trigger).toBeDefined();
			expect(trigger).toMatch(new RegExp(`^<span>${label}</span><svg\\b`, "u"));
			expect(trigger?.match(/<svg\b/gu)).toHaveLength(1);
			expect(trigger).toContain("lucide-chevron-down");
			expect(trigger).toMatch(/<\/svg>$/u);
		}
	});

	test("the model trigger carries the loading state instead of a separate line", () => {
		const loading = renderToStaticMarkup(
			<ModelPicker models={models} selectedId="first/shared" loading onSelect={() => {}} />,
		);
		// The catalog is not there yet, so the trigger names the state where the model name goes.
		expect(loading).toContain(">Loading models…</span>");
		expect(loading).not.toContain(">Shared code model</span>");
		expect(loading).toContain('aria-busy="true"');
		expect(loading).toContain('aria-label="Select model: Loading models…"');
		const ready = renderToStaticMarkup(<ModelPicker models={models} selectedId="first/shared" onSelect={() => {}} />);
		expect(ready).toContain(">Shared code model</span>");
		expect(ready).not.toContain('aria-busy="true"');
	});

	test("renders only SDK-declared discrete reasoning choices and actual selected value", () => {
		const html = renderToStaticMarkup(<ReasoningSelect thinking={thinking} onChange={() => {}} />);
		// The control is a button-triggered listbox, never a native system select.
		expect(html).not.toContain("<select");
		expect(html).toContain('aria-haspopup="listbox"');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain("Reasoning level: High");
		expect(html).not.toContain("Reasoning level: Inherit");
		expect(html).not.toContain('disabled=""');
	});

	test("keeps unsupported, always-on and pending controls disabled instead of promising a mutation", () => {
		const alwaysOn = renderToStaticMarkup(<ReasoningSelect thinking={{ level: null, options: [], available: false, scope: null, mode: "always-on" }} onChange={() => {}} />);
		expect(alwaysOn).toContain("Reasoning always on");
		expect(alwaysOn).toContain('disabled=""');
		const pending = renderToStaticMarkup(<ReasoningSelect thinking={thinking} pending onChange={() => {}} />);
		expect(pending).toContain('disabled=""');
		const absent = renderToStaticMarkup(<ReasoningSelect onChange={() => {}} />);
		expect(absent).toContain("No reasoning options");
		expect(absent).toContain('disabled=""');
	});
	describe("select listbox placement", () => {
		const viewport = { width: 1000, height: 800 };
		const menu = { width: 240, height: 200 };

		test("opens below a trigger with room under it and above one near the bottom edge", () => {
			expect(placeSelectMenu({ top: 100, bottom: 134, left: 40 }, menu, viewport)).toEqual({
				left: 40,
				width: 240,
				top: 138,
				maxHeight: 320,
			});
			// The composer's reasoning control sits at the bottom: the menu flips up and its bottom edge
			// stays 4px above the trigger.
			expect(placeSelectMenu({ top: 740, bottom: 774, left: 40 }, menu, viewport)).toEqual({
				left: 40,
				width: 240,
				bottom: 64,
				maxHeight: 320,
			});
		});

		test("clamps a menu that fits on neither side to the roomier side inside the viewport", () => {
			const short = { width: 1000, height: 500 };
			const tall = { width: 240, height: 1000 };
			// The cap is 200px (40% of 500). A 170px-tall trigger leaves 168px above and 138px below.
			const upper = placeSelectMenu({ top: 180, bottom: 350, left: 40 }, tall, short);
			expect(upper).toEqual({ left: 40, width: 240, bottom: 324, maxHeight: 168 });
			expect(500 - upper.bottom! - upper.maxHeight).toBe(8);
			// Moved up 20px, 148px above and 158px below: the menu now takes the lower side.
			const lower = placeSelectMenu({ top: 160, bottom: 330, left: 40 }, tall, short);
			expect(lower).toEqual({ left: 40, width: 240, top: 334, maxHeight: 158 });
			expect(lower.top! + lower.maxHeight).toBe(500 - 8);
		});

		test("keeps the menu inside the horizontal margins and never wider than the window", () => {
			expect(placeSelectMenu({ top: 100, bottom: 134, left: 900 }, menu, viewport).left).toBe(752);
			expect(placeSelectMenu({ top: 100, bottom: 134, left: -30 }, menu, viewport).left).toBe(8);
			const narrow = placeSelectMenu({ top: 100, bottom: 134, left: 10 }, menu, { width: 200, height: 800 });
			expect(narrow).toMatchObject({ left: 8, width: 184 });
		});
	});
});
