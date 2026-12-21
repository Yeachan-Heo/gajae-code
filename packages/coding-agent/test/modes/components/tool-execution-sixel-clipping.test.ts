import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentTool } from "@gajae-code/agent-core";
import { type Component, ImageProtocol, TERMINAL, type TUI } from "@gajae-code/tui";
import { resetSettingsForTest, Settings } from "../../../src/config/settings";
import { ToolExecutionComponent } from "../../../src/modes/components/tool-execution";
import { initTheme } from "../../../src/modes/theme/theme";

const ESC = String.fromCharCode(27);
const ST = `${ESC}\\`;
const SIXEL_FULL_START = new RegExp(`${ESC}P(?:[0-9;]*)q`, "g");
const SIXEL_TERMINATOR = new RegExp(`${ESC}\\\\`, "g");
const SIXEL_COMPLETE = new RegExp(`${ESC}P(?:[0-9;]*)q[\\s\\S]*?(?:${ESC}\\\\|\\x07)`, "g");

function sixelBlock(lines: string[]): string[] {
	return lines.map((line, index) => {
		const prefix = index === 0 ? `${ESC}Pq` : "";
		const suffix = index === lines.length - 1 ? ST : "";
		return `${prefix}${line}${suffix}`;
	});
}

function countMatches(text: string, pattern: RegExp): number {
	return text.match(pattern)?.length ?? 0;
}

function expectCompleteSixelFraming(lines: string[]): void {
	const text = lines.join("\n");
	const starts = countMatches(text, SIXEL_FULL_START);
	const terminators = countMatches(text, SIXEL_TERMINATOR);
	const complete = countMatches(text, SIXEL_COMPLETE);
	expect(complete).toBe(starts);
	expect(terminators).toBe(complete);
}

function fixedComponent(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

function budgetUi(budget: number): TUI {
	return { getLiveTranscriptRowBudget: () => budget, requestRender: () => {} } as unknown as TUI;
}

describe("ToolExecutionComponent live preview SIXEL clipping", () => {
	const mutableTerminal = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };
	const originalForceProtocol = Bun.env.PI_FORCE_IMAGE_PROTOCOL;
	const originalAllowPassthrough = Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;
	const originalProtocol = mutableTerminal.imageProtocol;

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		await initTheme(false, undefined, undefined, "red-claw", "blue-crab");
		Bun.env.PI_FORCE_IMAGE_PROTOCOL = "sixel";
		Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = "1";
		mutableTerminal.imageProtocol = ImageProtocol.Sixel;
	});

	afterEach(() => {
		if (originalForceProtocol === undefined) delete Bun.env.PI_FORCE_IMAGE_PROTOCOL;
		else Bun.env.PI_FORCE_IMAGE_PROTOCOL = originalForceProtocol;
		if (originalAllowPassthrough === undefined) delete Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;
		else Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = originalAllowPassthrough;
		mutableTerminal.imageProtocol = originalProtocol;
		resetSettingsForTest();
	});

	it("omits an oversized multiline SIXEL block instead of emitting a partial tail", () => {
		const block = sixelBlock(["abc", "def", "ghi", "jkl", "mno"]);
		const output = [...Array.from({ length: 20 }, (_, index) => `before-${index}`), ...block].join("\n");
		const tool = new ToolExecutionComponent("bash", { command: "cat sixel" }, {}, undefined, budgetUi(8));
		try {
			tool.updateResult({ content: [{ type: "text", text: output }] }, true);
			const rendered = tool.render(80);
			expect(rendered.length).toBeLessThanOrEqual(8);
			expectCompleteSixelFraming(rendered);
			expect(rendered.join("\n")).not.toContain(`${ESC}P`);
		} finally {
			tool.dispose();
		}
	});

	it("retains a complete SIXEL block when it fits the live preview budget", () => {
		const block = sixelBlock(["abc", "def", "ghi", "jkl"]);
		const output = [...Array.from({ length: 20 }, (_, index) => `before-${index}`), ...block].join("\n");
		const tool = new ToolExecutionComponent("bash", { command: "cat sixel" }, {}, undefined, budgetUi(12));
		try {
			tool.updateResult({ content: [{ type: "text", text: output }] }, true);
			const rendered = tool.render(80);
			expect(rendered.length).toBeLessThanOrEqual(12);
			expectCompleteSixelFraming(rendered);
			const text = rendered.join("\n");
			expect(text).toContain(`${ESC}Pqabc`);
			expect(text).toContain(`jkl${ST}`);
			expect(countMatches(text, SIXEL_COMPLETE)).toBe(1);
		} finally {
			tool.dispose();
		}
	});

	it("keeps a SIXEL block crossing the head boundary whole or drops it completely", () => {
		const block = sixelBlock(["abc", "def", "ghi", "jkl"]);
		const resultLines = [...block, ...Array.from({ length: 20 }, (_, index) => `after-${index}`)];
		const customTool = {
			name: "custom_sixel",
			label: "Custom Sixel",
			description: "test",
			parameters: {},
			execute: async () => ({ content: [] }),
			renderResult: () => fixedComponent(resultLines),
		} as unknown as AgentTool;
		const tool = new ToolExecutionComponent("custom_sixel", { command: "x" }, {}, customTool, budgetUi(8));
		try {
			tool.updateResult({ content: [{ type: "text", text: "x" }] }, true);
			const rendered = tool.render(80);
			expect(rendered.length).toBeLessThanOrEqual(8);
			expectCompleteSixelFraming(rendered);
			const text = rendered.join("\n");
			const starts = countMatches(text, SIXEL_FULL_START);
			if (starts > 0) {
				expect(text).toContain(`${ESC}Pqabc`);
				expect(text).toContain(`jkl${ST}`);
			}
		} finally {
			tool.dispose();
		}
	});
});
