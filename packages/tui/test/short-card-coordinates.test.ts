import { describe, expect, it } from "bun:test";
import { type Component, CURSOR_MARKER, TUI } from "@gajae-code/tui";
import { VirtualTerminal, visible } from "./virtual-terminal";

class Lines implements Component {
	constructor(public lines: string[]) {}

	setLines(lines: string[]): void {
		this.lines = lines;
	}

	invalidate(): void {}

	render(): string[] {
		return this.lines;
	}
}

class LiveCard extends Lines {
	settled = false;

	isTranscriptSettled(): boolean {
		return this.settled;
	}
}

const WIDTH = 40;
const FOOTER = ["status", `${CURSOR_MARKER}editor`];

function createShortCardScene(height: number, options?: ConstructorParameters<typeof TUI>[2]) {
	const term = new VirtualTerminal(WIDTH, height);
	const tui = new TUI(term, undefined, options);
	const message = new Lines(["message"]);
	const card = new LiveCard(["running"]);
	const input = new Lines([...FOOTER]);
	tui.addChild(message);
	tui.addChild(card);
	tui.addChild(input);
	tui.setBottomPinnedComponent(input);
	return { term, tui, card };
}

describe("short live card coordinates", () => {
	it("preserves the single message and every settled result row across a height shrink", async () => {
		const { term, tui, card } = createShortCardScene(12);
		try {
			tui.start();
			await term.waitForRender();
			expect(visible(term).slice(8)).toEqual(["message", "running", "status", "editor"]);

			const result = Array.from({ length: 10 }, (_, index) => `result-${index}`);
			card.setLines(result);
			card.settled = true;
			term.resize(WIDTH, 8);
			tui.requestRender();
			await term.waitForRender();

			const recordedAndVisible = term.getScrollBuffer().map(line => line.trimEnd());
			expect(recordedAndVisible.filter(line => line === "message")).toEqual(["message"]);
			expect(recordedAndVisible.filter(line => line.startsWith("result-"))).toEqual(result);
		} finally {
			tui.stop();
		}
	});

	it("ignores drags starting in top padding and copies the message without leading newlines", async () => {
		const copied: string[] = [];
		const { term, tui } = createShortCardScene(12, {
			enableMouse: true,
			copySelection: text => {
				copied.push(text);
			},
		});
		try {
			tui.start();
			await term.waitForRender();
			expect(visible(term)).toEqual([...Array(8).fill(""), "message", "running", "status", "editor"]);

			// SGR coordinates are one-based: row 8 is padding, row 9 is the message.
			term.sendInput("\x1b[<0;1;8M");
			term.sendInput("\x1b[<32;7;9M");
			term.sendInput("\x1b[<0;7;9m");
			await term.waitForRender();
			expect(tui.getViewportObservation()?.selection).toBeNull();
			expect(copied).toEqual([]);

			term.sendInput("\x1b[<0;1;9M");
			term.sendInput("\x1b[<32;7;9M");
			term.sendInput("\x1b[<0;7;9m");
			await term.waitForRender();
			expect(tui.getViewportObservation()?.selection).toEqual({
				start: { line: 8, column: 0 },
				end: { line: 8, column: 6 },
			});
			expect(copied).toEqual(["message"]);
		} finally {
			tui.stop();
		}
	});

	it("keeps the selected message on row 7 when the live card grows to two rows", async () => {
		const { term, tui, card } = createShortCardScene(12, { copySelection: () => {} });
		try {
			tui.start();
			await term.waitForRender();
			expect(visible(term).slice(8)).toEqual(["message", "running", "status", "editor"]);

			tui.setViewportSelection({ line: 8, column: 0 }, { line: 8, column: 6 });
			await term.waitForRender();
			expect(tui.getViewportObservation()?.selection).toEqual({
				start: { line: 8, column: 0 },
				end: { line: 8, column: 6 },
			});

			card.setLines(["card-0", "card-1"]);
			tui.requestRender();
			await term.waitForRender();
			expect(visible(term).slice(7, -2)).toEqual(["message", "card-0", "card-1"]);
			expect(tui.getViewportObservation()?.selection).toEqual({
				start: { line: 7, column: 0 },
				end: { line: 7, column: 6 },
			});
		} finally {
			tui.stop();
		}
	});
});
