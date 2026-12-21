import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { BtwPanelComponent } from "@gajae-code/coding-agent/modes/components/btw-panel";
import * as themeModule from "@gajae-code/coding-agent/modes/theme/theme";
import { Markdown, type TUI } from "@gajae-code/tui";
import { __setMarkdownNowForTest } from "@gajae-code/tui/components/markdown";

let now = 1_000_000;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await themeModule.initTheme(false, undefined, undefined, "red-claw", "blue-crab");
	__setMarkdownNowForTest(() => now);
});

afterAll(() => {
	__setMarkdownNowForTest(undefined);
});

function makePanel(requestRender = vi.fn()): BtwPanelComponent {
	return new BtwPanelComponent({ question: "Explain", tui: { requestRender } as unknown as TUI });
}

function renderPanel(panel: BtwPanelComponent, width = 100): string {
	return Bun.stripANSI(panel.render(width).join("\n"));
}

function renderMarkdown(text: string, width = 100): string {
	return Bun.stripANSI(new Markdown(text, 1, 0, themeModule.getMarkdownTheme()).render(width).join("\n").trimEnd());
}

function collectMarkdown(component: { children?: readonly unknown[] }, found: Markdown[] = []): Markdown[] {
	for (const child of component.children ?? []) {
		if (child instanceof Markdown) found.push(child);
		else if (typeof child === "object" && child !== null)
			collectMarkdown(child as { children?: readonly unknown[] }, found);
	}
	return found;
}

describe("BtwPanelComponent streaming markdown", () => {
	it("renders markdown live while the side-chat answer is streaming", () => {
		const requestRender = vi.fn();
		const panel = makePanel(requestRender);
		const partial = "# Heading\n\n- item one\n- item two\n\n**bold** text";
		panel.appendText(partial);

		const liveMarkdown = collectMarkdown(panel);
		expect(liveMarkdown).toHaveLength(1);
		const output = renderPanel(panel);
		expect(output).toContain(renderMarkdown(partial));
		expect(output).not.toContain("# Heading");
		expect(output).not.toContain("**bold**");
		expect(requestRender).toHaveBeenCalled();
	});

	it("reuses the live markdown component across deltas and renders an unclosed fence before it closes", () => {
		const panel = makePanel();
		panel.appendText("# Heading\n\n- item one");
		const liveTemplate = collectMarkdown(panel)[0];
		expect(liveTemplate).toBeDefined();

		now += 100;
		renderPanel(panel);
		const unclosed = "# Heading\n\n- item one\n\n```ts\nconst x = 1;";
		panel.appendText("\n\n```ts\nconst x = 1;");
		expect(collectMarkdown(panel)[0]).toBe(liveTemplate);
		now += 100;
		expect(renderPanel(panel)).toContain(renderMarkdown(unclosed));

		const closed = `${unclosed}\n\`\`\`\n\nDone.`;
		panel.appendText("\n```\n\nDone.");
		expect(collectMarkdown(panel)[0]).toBe(liveTemplate);
		now += 100;
		const completedOutput = renderPanel(panel);
		expect(completedOutput).toContain(renderMarkdown(closed));
		expect(completedOutput).toContain("Done.");

		panel.markComplete();
		expect(renderPanel(panel)).toContain(renderMarkdown(closed));
	});
});
