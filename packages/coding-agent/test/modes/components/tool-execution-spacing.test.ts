import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { type IrcSidebarTheme, IrcSplitViewComponent } from "@gajae-code/coding-agent/modes/components/irc-sidebar";
import { ToolExecutionComponent } from "@gajae-code/coding-agent/modes/components/tool-execution";
import { IrcObservationLedger } from "@gajae-code/coding-agent/modes/irc-observation-ledger";
import * as themeModule from "@gajae-code/coding-agent/modes/theme/theme";
import { type Component, Container, ImageProtocol, TERMINAL, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	await themeModule.initTheme(false, undefined, undefined, "red-claw", "blue-crab");
});

const uiStub = { requestRender() {} } as unknown as TUI;

const sidebarTheme = {
	fg: (_color: "dim" | "accent", text: string) => text,
	bold: (text: string) => text,
	boxSharp: { vertical: "|" },
} satisfies IrcSidebarTheme;

const originalForceProtocol = Bun.env.PI_FORCE_IMAGE_PROTOCOL;
const originalAllowPassthrough = Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;
const originalImageProtocol = TERMINAL.imageProtocol;
const terminal = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };

afterEach(() => {
	if (originalForceProtocol === undefined) delete Bun.env.PI_FORCE_IMAGE_PROTOCOL;
	else Bun.env.PI_FORCE_IMAGE_PROTOCOL = originalForceProtocol;
	if (originalAllowPassthrough === undefined) delete Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;
	else Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = originalAllowPassthrough;
	terminal.imageProtocol = originalImageProtocol;
});

function renderTool(command: string): string[] {
	const component = new ToolExecutionComponent("bash", { command }, {}, undefined, uiStub);
	component.updateResult({ content: [{ type: "text", text: `output of ${command}` }], isError: false }, false);
	return component.render(80).map(line => Bun.stripANSI(line));
}

function countEdgeBlanks(lines: string[]): { leading: number; trailing: number } {
	let leading = 0;
	for (let i = 0; i < lines.length && lines[i].trim() === ""; i++) leading++;
	let trailing = 0;
	for (let i = lines.length - 1; i >= 0 && lines[i].trim() === ""; i--) trailing++;
	return { leading, trailing };
}

// 083.2: block separation is exactly the leading Spacer (1 blank line above each
// block); the content box itself has no vertical padding. Two consecutive tools
// must be separated by exactly 1 blank line.
describe("ToolExecutionComponent spacing", () => {
	it("renders exactly one blank line above and none below a tool block", () => {
		const lines = renderTool("ls -la");
		const { leading, trailing } = countEdgeBlanks(lines);
		expect(leading).toBe(1);
		expect(trailing).toBe(0);
	});

	it("separates consecutive tool blocks by exactly one blank line", () => {
		const a = renderTool("ls -la");
		const b = renderTool("git status");
		const { trailing } = countEdgeBlanks(a);
		const { leading } = countEdgeBlanks(b);
		expect(trailing + leading).toBe(1);
	});
});

describe("ToolExecutionComponent partial await animation", () => {
	it("keeps subagent await rows producer-gated", () => {
		vi.useFakeTimers();
		const requestRender = vi.fn();
		const ui = { requestRender, terminal: { columns: 80 } } as unknown as TUI;
		const component = new ToolExecutionComponent("subagent", {}, {}, undefined, ui);
		try {
			component.updateResult(
				{
					content: [],
					details: {
						subagents: [
							{
								id: "0-child",
								jobId: "0-child",
								status: "running",
								label: "child",
								agent: "executor",
								agentSource: "bundled",
								durationMs: 0,
								liveProgressAvailable: true,
								progress: {
									id: "0-child",
									status: "running",
									toolCount: 1,
									contextTokens: 50,
									contextWindow: 100,
									lastActivityMs: Date.now(),
								},
							},
						],
					},
				},
				true,
			);
			const initialRequests = requestRender.mock.calls.length;

			vi.advanceTimersByTime(80 * 5);

			expect(requestRender).toHaveBeenCalledTimes(initialRequests);
		} finally {
			component.stopAnimation();
			component.dispose();
			vi.useRealTimers();
		}
	});
});
it("preserves manual expansion through automatic updates and drops it on remount", () => {
	const component = new ToolExecutionComponent("custom", { path: "/tmp/example.ts" }, {}, undefined, uiStub);
	component.setManuallyExpanded(true);
	component.setExpanded(false);

	expect(Bun.stripANSI(component.render(80).join("\n"))).toContain("Args");

	const remounted = new ToolExecutionComponent("custom", { path: "/tmp/example.ts" }, {}, undefined, uiStub);
	remounted.setExpanded(false);
	expect(Bun.stripANSI(remounted.render(80).join("\n"))).not.toContain("Args");
});

it("lets untouched components follow automatic expansion", () => {
	const component = new ToolExecutionComponent("custom", { path: "/tmp/example.ts" }, {}, undefined, uiStub);
	component.setExpanded(true);

	expect(Bun.stripANSI(component.render(80).join("\n"))).toContain("Args");
});

it("replaces generic SIXEL output while the IRC sidebar is visible and restores passthrough when hidden", () => {
	terminal.imageProtocol = ImageProtocol.Sixel;
	Bun.env.PI_FORCE_IMAGE_PROTOCOL = "sixel";
	Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = "1";
	const sixel = "\x1bPqcustom-image\x1b\\";
	const component = new ToolExecutionComponent("custom", {}, {}, undefined, uiStub);
	component.updateResult({ content: [{ type: "text", text: `before\n${sixel}\nafter` }], isError: false }, false);
	const split = new IrcSplitViewComponent(component, new IrcObservationLedger(), sidebarTheme);

	expect(split.render(120).join("\n")).toContain(sixel);
	split.setVisible(true);
	const visible = split.render(120).join("\n");
	expect(visible).not.toContain("\x1bP");
	expect(Bun.stripANSI(visible).split("[SIXEL image hidden while IRC sidebar is visible]").length - 1).toBe(1);
	split.setVisible(false);
	expect(split.render(120).join("\n")).toContain(sixel);
});

it("does not re-admit a committed SIXEL row or write the fallback placeholder to native history when toggling the IRC sidebar", async () => {
	terminal.imageProtocol = ImageProtocol.Sixel;
	Bun.env.PI_FORCE_IMAGE_PROTOCOL = "sixel";
	Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = "1";

	const width = 100;
	const rows = 10;
	// Leave exactly enough settled rows below the image to place it at the
	// committed frontier using the running card's bounded preview height.
	const RUNNING_BASH_PREVIEW_ROWS = 5;
	const fixedRow = (label: string) => label.padEnd(32, ".");
	const testTerminal = new VirtualTerminal(width, rows, { isProcessTerminal: true });
	const tui = new TUI(testTerminal, undefined, { widthSettleMs: 0 });
	const chat = new Container();
	const split = new IrcSplitViewComponent(chat, new IrcObservationLedger(), sidebarTheme);
	const footer: Component = { render: () => ["editor", "footer"], invalidate() {} };
	const settled = new ToolExecutionComponent("custom", {}, {}, undefined, tui);
	const running = new ToolExecutionComponent("bash", { command: "printf running" }, {}, undefined, tui);
	expect(running.render(width)).toHaveLength(RUNNING_BASH_PREVIEW_ROWS);
	const afterImageRows = rows - RUNNING_BASH_PREVIEW_ROWS - 2;
	chat.addChild(settled);
	chat.addChild(running);
	tui.addChild(split);
	tui.addChild(footer);
	tui.setBottomPinnedComponent(footer);

	settled.updateResult(
		{
			content: [
				{
					type: "text",
					text: [
						fixedRow("settled-before"),
						"\x1bPqcustom-image\x1b\\",
						...Array.from({ length: afterImageRows }, (_, index) =>
							fixedRow(`settled-after-${String(index).padStart(2, "0")}`),
						),
					].join("\n"),
				},
			],
			isError: false,
		},
		false,
	);
	settled.setExpanded(true);

	const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());
	const committedHistory = () => plain(testTerminal.getScrollBuffer()).slice(0, -rows);

	try {
		tui.start();
		await testTerminal.waitForRender();

		const imageRow = settled.render(width).findIndex(line => line.includes("\x1bPq"));
		expect(imageRow).toBeGreaterThan(0);
		const historyBefore = committedHistory();
		expect(historyBefore).toHaveLength(imageRow + 1);
		expect(historyBefore.some(line => line.includes("settled-before"))).toBe(true);
		expect(historyBefore.some(line => line.includes("settled-after-00"))).toBe(false);

		testTerminal.clearWriteLog();
		split.setVisible(true);
		tui.requestRender();
		await testTerminal.waitForRender();
		await testTerminal.waitForRender();

		const toggleWrites = testTerminal.getWriteLog().join("");
		expect(toggleWrites.split("\x1bD").length - 1).toBe(0);
		const historyAfter = committedHistory();
		expect(historyAfter).toEqual(historyBefore);
		expect(historyAfter.some(line => line.includes("[SIXEL image hidden while IRC sidebar is visible]"))).toBe(false);

		const splitFrame = split.render(width).join("\n");
		expect(splitFrame).not.toContain("\x1bP");
		expect(Bun.stripANSI(splitFrame)).toContain("[SIXEL image hidden while IRC sidebar is visible]");

		testTerminal.clearWriteLog();
		split.setVisible(false);
		tui.requestRender();
		await testTerminal.waitForRender();
		expect(testTerminal.getWriteLog().join("")).not.toContain("\x1bD");
		expect(committedHistory()).toEqual(historyBefore);
	} finally {
		settled.dispose();
		running.dispose();
		tui.stop();
	}
});
