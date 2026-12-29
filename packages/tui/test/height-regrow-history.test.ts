import { describe, expect, it } from "bun:test";
import { Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

interface HostOptions {
	reflow?: "all" | "except-cursor" | "clip";
	anchor?: "bottom";
	reflowCursorLine?: boolean;
}

class Host extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
	constructor(cols: number, rows: number, options: HostOptions) {
		super(cols, rows, {
			isProcessTerminal: true,
			reflowCursorLine: options.reflowCursorLine ?? options.reflow === "all",
		});
		this.resizeReflow = options.reflow;
		this.resizeAnchor = options.anchor;
	}
}

describe("height regrow scrollback history", () => {
	it("keeps each transcript row once across a height shrink and restore without a cursor", async () => {
		for (const options of [
			{ reflow: "all", anchor: "bottom", reflowCursorLine: true },
			{ reflow: "all" },
			{ reflow: undefined, reflowCursorLine: false },
		] satisfies HostOptions[]) {
			const term = new Host(120, 24, options);
			const tui = new TUI(term, undefined, { widthSettleMs: 0 });
			const chat = new Container();
			const expected: string[] = [];
			for (let index = 0; index < 10; index++) {
				const marker = `[c-${index}]`;
				expected.push(marker);
				chat.addChild({
					moveToTranscriptTail() {},
					isTranscriptSettled: () => true,
					invalidate() {},
					render: () => [
						`c-top-${index}`,
						`c-mid1-${index}`,
						`c-mid2-${index}`,
						`c-mid3-${index}`,
						marker,
						`c-bot-${index}`,
					],
				});
			}
			const status = { render: () => ["[status]"], invalidate() {} };
			const editor = {
				height: 2,
				render: () => Array.from({ length: editor.height }, (_, i) => `[editor-${i}]`),
				invalidate() {},
			};
			tui.addChild(chat);
			tui.addChild(status);
			tui.addChild(editor);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(status);
			tui.setViewportOutputSource({ identity: "chat", revision: 0n });
			const read = () => term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			try {
				tui.start();
				await term.waitForRender();
				term.resize(120, 18);
				await term.waitForRender();
				term.resize(120, 24);
				await term.waitForRender();
				const lines = read();
				const markers = lines
					.map(line => /\[c-\d+\]/.exec(line)?.[0])
					.filter((value): value is string => value !== undefined);
				expect(markers).toEqual(expected);
				expect(lines.length).toBe(63);
				expect(lines.filter(line => line.length === 0)).toEqual([]);
			} finally {
				tui.stop();
			}
		}
	});

	it("keeps history pull across streaming updates and mixed width and height resizes", async () => {
		for (const options of [
			{ reflow: "all", anchor: "bottom", reflowCursorLine: true },
			{ reflow: undefined, reflowCursorLine: false },
		] satisfies HostOptions[]) {
			const term = new Host(120, 24, options);
			const tui = new TUI(term, undefined, { widthSettleMs: 0 });
			const body = new Container();
			const rows = Array.from({ length: 40 }, (_, i) => `row-${i}`);
			let appended: string[] = [];
			body.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => [...rows, ...appended],
			});
			const status = { render: () => ["[status]"], invalidate() {} };
			const editor = {
				height: 2,
				render: () => ["[editor-0]", "[editor-1]"],
				invalidate() {},
			};
			tui.addChild(body);
			tui.addChild(status);
			tui.addChild(editor);
			tui.setViewportAnchorComponent(body);
			tui.setBottomPinnedComponent(status);
			tui.setViewportOutputSource({ identity: "chat", revision: 0n });
			try {
				tui.start();
				await term.waitForRender();
				term.resize(120, 18);
				await term.waitForRender();
				appended = ["stream-1"];
				tui.requestRender();
				await term.waitForRender();
				term.resize(60, 20);
				await term.waitForRender();
				term.resize(120, 24);
				await term.waitForRender();
				const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
				expect(lines).toEqual([...rows, "stream-1", "[status]", "[editor-0]", "[editor-1]"]);
			} finally {
				tui.stop();
			}
		}
	});
});
