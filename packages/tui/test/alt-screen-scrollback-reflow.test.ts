import { describe, expect, test } from "bun:test";
import { Markdown } from "../src/components/markdown";
import { type Component, Container, TUI, type TuiShellHost, type TuiShellView } from "../src/tui";
import { defaultMarkdownTheme } from "./test-themes";
import { VirtualTerminal } from "./virtual-terminal";

function plain(lines: string[]): string[] {
	return lines.map(line => Bun.stripANSI(line).trimEnd());
}

function markerParagraph(marker: string, style: "en" | "cjk" | "code" | "table"): string {
	switch (style) {
		case "en":
			return `Sentence ${marker} explains how ordinary English prose wraps across several display rows when the viewport narrows or widens, and it deliberately contains enough extra words to force multiple line breaks at every tested width.`;
		case "cjk":
			return `中文段落${marker}包含足够多的中文字符来触发语义换行与字符换行的差异以便观察滚动历史中的标记顺序和唯一性并确保重排后的内容仍然完整。`;
		case "code":
			return `\`\`\`ts\nconst ${marker} = computeSomethingVeryLongForWrapping("argument", "another argument to exceed narrow columns");\n\`\`\``;
		case "table":
			return `| name | value |\n| --- | --- |\n| ${marker} | value with extra words to widen the cell |`;
	}
}

function buildMarkdown(group: string, count: number, startIndex = 0): { text: string; markers: string[] } {
	const parts: string[] = [];
	const markers: string[] = [];
	const styles: Array<"en" | "cjk" | "code" | "table"> = ["en", "cjk", "code", "table"];
	for (let i = 0; i < count; i++) {
		const marker = `MK${group}${String(startIndex + i).padStart(2, "0")}`;
		markers.push(marker);
		parts.push(markerParagraph(marker, styles[i % styles.length]!));
	}
	return { text: parts.join("\n\n"), markers };
}

class MutableMarkdown implements Component {
	#md: Markdown;
	constructor(
		text: string,
		private readonly settled: () => boolean = () => true,
	) {
		this.#md = new Markdown("", 0, 0, defaultMarkdownTheme);
		this.setText(text);
	}
	setText(text: string): void {
		this.#md.setText(text);
	}
	isTranscriptSettled(): boolean {
		return this.settled();
	}
	render(width: number): string[] {
		return this.#md.render(width);
	}
	invalidate(): void {
		this.#md.invalidate();
	}
}

class ToolCard implements Component {
	#body: string;
	#status: string;
	#settled = true;
	constructor(body: string, status: string, settled = true) {
		this.#body = body;
		this.#status = status;
		this.#settled = settled;
	}
	setState(body: string, status: string, settled = true): void {
		this.#body = body;
		this.#status = status;
		this.#settled = settled;
	}
	isTranscriptSettled(): boolean {
		return this.#settled;
	}
	render(width: number): string[] {
		const inner = Math.max(1, width - 4);
		const md = new Markdown(this.#body, 0, 0, defaultMarkdownTheme);
		const body = md.render(inner).map(line => `${`│ ${line}`.padEnd(width - 1)}│`);
		const top = `╭${"─".repeat(Math.max(1, width - 2))}╮`;
		const bottom = `╰${"─".repeat(Math.max(1, width - 2))}╯`;
		return [top, ...body, `${`│ ${this.#status}`.padEnd(width - 1)}│`, bottom];
	}
	invalidate(): void {}
}

function makeHarness(options: { columns: number; rows: number; windowsMode?: boolean; reflow?: "all" | "clip" }) {
	const term = new VirtualTerminal(options.columns, options.rows, {
		isProcessTerminal: true,
		...(options.windowsMode ? { windowsMode: true } : {}),
	});
	if (options.reflow) Object.defineProperty(term, "resizeReflow", { value: options.reflow, configurable: true });
	const ui = new TUI(term, true, { widthSettleMs: 0 });
	const chat = new Container();
	const status: Component = { render: () => ["status-line"], invalidate() {} };
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	const host: TuiShellHost = {
		view(width, height): TuiShellView {
			return { lines: [], mainPane: { x: 0, y: 0, width, height } };
		},
		handleInput: () => false,
	};
	return { term, ui, chat, host };
}

function combined(term: VirtualTerminal): string[] {
	const all = plain(term.getScrollBuffer());
	return [...all.slice(0, -term.rows), ...plain(term.getViewport())];
}

function expectMarkers(term: VirtualTerminal, markers: string[]) {
	const rows = combined(term);
	const joined = rows.join("");
	const firstPositions: number[] = [];
	for (const marker of markers) {
		const matches: number[] = [];
		let from = 0;
		while (true) {
			const index = joined.indexOf(marker, from);
			if (index < 0) break;
			matches.push(index);
			from = index + 1;
		}
		expect({ marker, count: matches.length }).toEqual({ marker, count: 1 });
		firstPositions.push(matches[0]!);
	}
	expect(firstPositions).toEqual([...firstPositions].sort((a, b) => a - b));
}

const scenarios: Array<{
	name: string;
	start: [number, number];
	resizes: Array<[number, number]>;
	windowsMode?: boolean;
	reflow?: "all" | "clip";
}> = [
	{ name: "narrower", start: [92, 14], resizes: [[48, 16]] },
	{ name: "wider", start: [48, 14], resizes: [[112, 12]] },
	{
		name: "narrow-then-wide",
		start: [96, 16],
		resizes: [
			[46, 18],
			[118, 14],
		],
	},
	{ name: "height-only-shrink", start: [76, 16], resizes: [[76, 9]] },
	{ name: "both-dimensions", start: [58, 10], resizes: [[94, 18]] },
	{ name: "windows-clip", start: [86, 14], resizes: [[44, 10]], windowsMode: true },
	{ name: "tmux-all-reflow", start: [88, 14], resizes: [[50, 17]], reflow: "all" },
];

describe("shell exit scrollback reflow", () => {
	for (const scenario of scenarios) {
		test(`wrapped markdown, CJK, code, table and tool card markers survive ${scenario.name}`, async () => {
			const { term, ui, chat, host } = makeHarness({
				columns: scenario.start[0],
				rows: scenario.start[1],
				windowsMode: scenario.windowsMode,
				reflow: scenario.reflow,
			});
			const pre = buildMarkdown("PRE", 8);
			const open = buildMarkdown("OPEN", 5);
			const preCard = buildMarkdown("CARD", 3);
			const stream = new MutableMarkdown(pre.text);
			const card = new ToolCard(preCard.text, "running");
			chat.addChild(stream);
			chat.addChild(card);
			ui.start();
			ui.requestRender();
			await term.waitForRender();

			ui.enterShell(host);
			await term.waitForRender();
			chat.addChild(new MutableMarkdown(open.text));
			ui.requestRender();
			await term.waitForRender();

			for (const [columns, rows] of scenario.resizes) {
				term.resize(columns, rows);
				ui.requestResizeRender();
				await term.waitForRender();
			}
			ui.exitShell();
			await term.waitForRender();

			const allMarkers = [...pre.markers, ...preCard.markers, ...open.markers];
			if (process.env.DBG_SHELL_TEST) {
				const dbgRows = combined(term);
				console.log(
					"DBGROWS",
					dbgRows
						.map((l, i) => `${i}:${l}`)
						.filter(l => l.includes("MK") || l.includes("status"))
						.join("\n"),
				);
			}
			expect(plain(term.getScrollBuffer()).join("\n")).not.toContain("HUBCHROME");
			expectMarkers(term, allMarkers);
			ui.stop();
		});
	}

	test("stream added while the shell is open drains once across narrower and wider resizes", async () => {
		const { term, ui, chat, host } = makeHarness({ columns: 90, rows: 14 });
		const pre = buildMarkdown("PRE", 6);
		chat.addChild(new MutableMarkdown(pre.text));
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		ui.enterShell(host);
		await term.waitForRender();
		let settled = false;
		const streamA = buildMarkdown("STR", 2);
		const streamB = buildMarkdown("STR", 1, 2);
		const streamC = buildMarkdown("STR", 2, 3);
		const stream = new MutableMarkdown(streamA.text, () => settled);
		chat.addChild(stream);
		ui.requestRender();
		await term.waitForRender();
		stream.setText(`${streamA.text}\n\n${streamB.text}`);
		ui.requestRender();
		await term.waitForRender();
		term.resize(50, 16);
		ui.requestResizeRender();
		await term.waitForRender();
		stream.setText(`${streamA.text}\n\n${streamB.text}\n\n${streamC.text}`);
		ui.requestRender();
		await term.waitForRender();
		term.resize(104, 12);
		ui.requestResizeRender();
		await term.waitForRender();
		settled = true;
		ui.requestRender();
		await term.waitForRender();
		ui.exitShell();
		await term.waitForRender();
		expectMarkers(term, [...pre.markers, ...streamA.markers, ...streamB.markers, ...streamC.markers]);
		ui.stop();
	});

	test("unsettled streaming block present before opening survives update and resizes once", async () => {
		const { term, ui, chat, host } = makeHarness({ columns: 88, rows: 14 });
		const pre = buildMarkdown("PRE", 6);
		const partial = buildMarkdown("STR", 1);
		const more = buildMarkdown("STR", 3, 1);
		let settled = false;
		const stream = new MutableMarkdown(partial.text, () => settled);
		chat.addChild(new MutableMarkdown(pre.text));
		chat.addChild(stream);
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		ui.enterShell(host);
		await term.waitForRender();
		stream.setText(`${partial.text}\n\n${more.text}`);
		ui.requestRender();
		await term.waitForRender();
		term.resize(48, 16);
		ui.requestResizeRender();
		await term.waitForRender();
		settled = true;
		ui.requestRender();
		await term.waitForRender();
		ui.exitShell();
		await term.waitForRender();
		expectMarkers(term, [...pre.markers, ...partial.markers, ...more.markers]);
		ui.stop();
	});

	test("unsettled tool card changing state while open drains final markers once", async () => {
		const { term, ui, chat, host } = makeHarness({ columns: 88, rows: 14 });
		const pre = buildMarkdown("PRE", 6);
		const cardBody = buildMarkdown("CARD", 2);
		const cardMore = buildMarkdown("CARD", 2, 2);
		const card = new ToolCard(cardBody.text, "running", false);
		chat.addChild(new MutableMarkdown(pre.text));
		chat.addChild(card);
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		ui.enterShell(host);
		await term.waitForRender();
		card.setState(`${cardBody.text}\n\n${cardMore.text}`, "done", false);
		ui.requestRender();
		await term.waitForRender();
		term.resize(52, 16);
		ui.requestResizeRender();
		await term.waitForRender();
		card.setState(`${cardBody.text}\n\n${cardMore.text}`, "done", true);
		ui.requestRender();
		await term.waitForRender();
		ui.exitShell();
		await term.waitForRender();
		expectMarkers(term, [...pre.markers, ...cardBody.markers, ...cardMore.markers]);
		ui.stop();
	});

	test("transcript replacement while open drains replacement markers once across resize", async () => {
		const { term, ui, chat, host } = makeHarness({ columns: 88, rows: 14 });
		const oldContent = buildMarkdown("OLD", 4);
		const newContent = buildMarkdown("NEW", 6);
		chat.addChild(new MutableMarkdown(oldContent.text));
		ui.start();
		ui.requestRender();
		await term.waitForRender();
		ui.enterShell(host);
		await term.waitForRender();
		chat.clear();
		chat.addChild(new MutableMarkdown(newContent.text));
		ui.resetViewportAnchorIntent();
		ui.requestRender();
		await term.waitForRender();
		term.resize(50, 16);
		ui.requestResizeRender();
		await term.waitForRender();
		ui.exitShell();
		await term.waitForRender();
		expectMarkers(term, newContent.markers);
		ui.stop();
	});
});
