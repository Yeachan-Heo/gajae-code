import { describe, expect, test } from "bun:test";
import {
	type Component,
	Container,
	CURSOR_MARKER,
	TUI,
	type TuiShellHost,
	type TuiShellView,
	visibleWidth,
} from "../src/tui";
import { VirtualTerminal } from "./virtual-terminal";

function fixed(lines: string[]): Component {
	return { render: () => lines, invalidate() {} };
}

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

function padCell(text: string, width: number): string {
	const clipped = visibleWidth(text) > width ? text : text;
	const cells = visibleWidth(clipped);
	return cells > width ? clipped : clipped + " ".repeat(width - cells);
}

function displayChrome(width: number, height: number): TuiShellView {
	const lines = Array.from({ length: height }, () => "");
	const inner = Math.max(1, width - 2);
	lines[0] = `╭${"─".repeat(inner)}╮`;
	if (height > 1) lines[1] = `│ ${padCell("Agent Hub · 主会话 · 😀", width - 4)} │`;
	if (height > 2) lines[2] = `╰${"─".repeat(inner)}╯`;
	const mainTop = Math.min(3, Math.max(0, height - 1));
	const mainHeight = Math.max(1, height - mainTop - Math.min(2, Math.max(0, height - mainTop)));
	const sidebar = Math.max(1, Math.min(25, width - 13));
	const mainLeft = sidebar + 3;
	for (let row = mainTop; row < mainTop + mainHeight; row++) {
		lines[row] = `${padCell("名单😀", sidebar)} │ `;
	}
	if (height >= 3) lines[Math.max(0, height - 2)] = padCell(`提示 ${"─".repeat(Math.max(0, width - 10))}`, width);
	if (height >= 2) lines[height - 1] = padCell("状态 中文😀 · 就绪", width);
	return {
		lines,
		mainPane:
			mainHeight > 0 ? { x: mainLeft, y: mainTop, width: Math.max(1, width - mainLeft), height: mainHeight } : null,
	};
}

function translatedCellWidth(line: string): number {
	const stripped = Bun.stripANSI(line);
	const emoji = stripped.match(/\p{Extended_Pictographic}/gu)?.length ?? 0;
	return visibleWidth(line) - emoji;
}

const sizes: Array<[number, number]> = [
	[160, 48],
	[120, 30],
	[100, 24],
	[80, 24],
	[70, 24],
	[40, 12],
	[20, 6],
];

describe("shell display correctness at target terminal sizes", () => {
	for (const [columns, rows] of sizes) {
		test(`renders aligned CJK/emoji, cursor and panes at ${columns}x${rows}`, async () => {
			const term = new VirtualTerminal(columns, rows, { isProcessTerminal: true });
			const ui = new TUI(term, true, { widthSettleMs: 0 });
			const chat = new Container();
			const transcript = [
				"│ 用户：请检查中文与emoji😀对齐 │",
				"│ 结果：表格边界与列宽保持一致   │",
				...Array.from({ length: 30 }, (_, index) => `transcript-${index} 😀 中文`),
			];
			chat.addChild(fixed(transcript));
			const editor = fixed([`输入中文😀${CURSOR_MARKER}`]);
			ui.addChild(chat);
			ui.setViewportAnchorComponent(chat);
			ui.addChild(editor);
			ui.setBottomPinnedComponent(editor);
			const host: TuiShellHost = {
				view: (width, height) => displayChrome(width, height),
				handleInput: () => false,
			};
			ui.start();
			ui.requestRender();
			await term.waitForRender();
			ui.enterShell(host);
			await term.flush();
			const viewportRaw = term.getViewport();
			const viewport = plain(viewportRaw);
			expect(viewport).toHaveLength(rows);
			for (const line of viewportRaw)
				expect(translatedCellWidth(line), Bun.stripANSI(line)).toBeLessThanOrEqual(columns);
			expect(viewport.join("\n")).not.toContain("\x1b[2J");
			if (rows >= 6) {
				expect(viewport.join("\n")).toContain("名单");
				expect(viewport.join("\n")).toContain("中文😀");
			}
			if (rows >= 12) expect(viewport.join("\n")).toContain("输入中文😀");
			if (rows >= 24) expect(viewport.join("\n")).toContain("就绪");
			// Every roster separator cell stays at the same visual column.
			const separatorCols = viewport
				.slice(3, Math.min(rows - 2, 3 + Math.max(1, rows - 7)))
				.map(line => {
					const index = line.indexOf("│");
					if (index < 0) return -1;
					return visibleWidth(line.slice(0, index));
				})
				.filter(col => col >= 0);
			if (columns >= 70 && separatorCols.length > 0) {
				const sidebar = Math.max(1, Math.min(25, columns - 13));
				expect(separatorCols.every(col => col === sidebar + 1)).toBe(true);
			}
			const cursor = term.getCursorPosition();
			expect(cursor.row).toBeGreaterThanOrEqual(0);
			expect(cursor.row).toBeLessThan(rows);
			expect(cursor.col).toBeGreaterThanOrEqual(0);
			expect(cursor.col).toBeLessThan(columns);
			ui.exitShell({ sync: true });
			await term.flush();
			ui.stop();
		});
	}
});

describe("shell display overlays, selectors and post-close parity", () => {
	test("selector and dialog overlays stay inside the main pane at every size", async () => {
		for (const [columns, rows] of [
			[160, 48],
			[120, 30],
			[100, 24],
			[80, 24],
			[70, 24],
		] as Array<[number, number]>) {
			const term = new VirtualTerminal(columns, rows, { isProcessTerminal: true });
			const ui = new TUI(term, true, { widthSettleMs: 0 });
			const chat = new Container();
			chat.addChild(fixed(Array.from({ length: 40 }, (_, index) => `transcript-${index} 中文😀`)));
			ui.addChild(chat);
			ui.setViewportAnchorComponent(chat);
			ui.addChild(fixed([`composer${CURSOR_MARKER}`]));
			ui.setBottomPinnedComponent(ui.children[1]!);
			const host: TuiShellHost = {
				view: (width, height) => displayChrome(width, height),
				handleInput: () => false,
			};
			ui.start();
			ui.requestRender();
			await term.waitForRender();
			ui.enterShell(host);
			await term.flush();
			ui.showOverlay(
				{
					render: (width: number) => [
						`╭${"─".repeat(Math.max(1, width - 2))}╮`,
						`│ 选择模型 😀 ${"x".repeat(Math.max(0, width - 18))} │`,
						`╰${"─".repeat(Math.max(1, width - 2))}╯`,
					],
					invalidate() {},
				},
				{ anchor: "center", width: Math.min(40, columns - 20), maxHeight: 3, margin: 0 },
			);
			await term.waitForRender();
			const viewportRaw = term.getViewport();
			for (const line of viewportRaw)
				expect(translatedCellWidth(line), Bun.stripANSI(line)).toBeLessThanOrEqual(columns);
			const viewport = plain(viewportRaw).join("\n");
			expect(viewport).toContain("选择模型 😀");
			expect(viewport).not.toContain("\x1b[2J");
			ui.exitShell({ sync: true });
			await term.flush();
			ui.stop();
		}
	});

	test("normal screen after shell close matches the screen when the hub was never opened", async () => {
		const run = async (openHub: boolean) => {
			const term = new VirtualTerminal(100, 24, { isProcessTerminal: true });
			term.write("earlier-shell-history\r\n");
			await term.flush();
			const ui = new TUI(term, true, { widthSettleMs: 0 });
			const chat = new Container();
			const transcript = fixed(
				Array.from({ length: 25 }, (_, index) =>
					index === 0 ? "中文😀 main first row" : `main-row-${index} 中文 border │`,
				),
			);
			chat.addChild(transcript);
			const editor = fixed([`composer-content😀${CURSOR_MARKER}`]);
			const status = fixed(["status-line 中文😀"]);
			ui.addChild(chat);
			ui.setViewportAnchorComponent(chat);
			ui.addChild(status);
			ui.addChild(editor);
			ui.setBottomPinnedComponent(editor);
			const host: TuiShellHost = {
				view: (width, height) => displayChrome(width, height),
				handleInput: () => false,
			};
			ui.start();
			ui.requestRender();
			await term.waitForRender();
			if (openHub) {
				ui.enterShell(host);
				await term.flush();
				ui.exitShell({ sync: true });
				await term.flush();
			}
			await term.waitForRender();
			const result = {
				viewport: plain(term.getViewport()),
				cursor: term.getCursorPosition(),
				alternate: term.alternateScreenActive,
			};
			ui.stop();
			return result;
		};
		const neverOpened = await run(false);
		const opened = await run(true);
		expect(opened.alternate).toBe(false);
		expect(opened.viewport).toEqual(neverOpened.viewport);
		expect(opened.cursor).toEqual(neverOpened.cursor);
	});
});
