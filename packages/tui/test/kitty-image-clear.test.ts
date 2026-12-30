import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	type CellDimensions,
	type Component,
	extractKittyPlacementReferences,
	getCellDimensions,
	Image,
	ImageProtocol,
	resetKittyTransmissions,
	setCellDimensions,
	setKittyTransmitWriter,
	setTerminalImageProtocol,
	TERMINAL,
	TUI,
} from "@gajae-code/tui";
import { settle, VirtualTerminal } from "./virtual-terminal";

class MutableTextComponent implements Component {
	#lines: string[];

	constructor(lines: string[]) {
		this.#lines = [...lines];
	}

	setLines(lines: string[]): void {
		this.#lines = [...lines];
	}

	invalidate(): void {}

	render(width: number): string[] {
		return this.#lines.map(line => line.slice(0, width));
	}
}

const PNG_BASE64 = "AA==";
const IMAGE_DIMENSIONS = { widthPx: 20, heightPx: 20 };

function makeImage(): Image {
	return new Image(
		PNG_BASE64,
		"image/png",
		{ fallbackColor: value => value },
		{ maxWidthCells: 4, maxHeightCells: 2, refetch: () => PNG_BASE64 },
		IMAGE_DIMENSIONS,
	);
}

describe("kitty image residency across screen clears", () => {
	const originalProtocol = TERMINAL.imageProtocol;
	let originalCellDims: CellDimensions;

	beforeEach(() => {
		originalCellDims = { ...getCellDimensions() };
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
	});

	afterEach(() => {
		setCellDimensions(originalCellDims);
		setTerminalImageProtocol(originalProtocol);
		resetKittyTransmissions();
		setKittyTransmitWriter(sequence => process.stdout.write(sequence));
	});

	it("retransmits the same image after a full clear before the next placement", async () => {
		const term = new VirtualTerminal(40, 8);
		setKittyTransmitWriter(sequence => term.write(sequence));
		const tui = new TUI(term);
		const first = new Image(
			PNG_BASE64,
			"image/png",
			{ fallbackColor: value => value },
			{ maxWidthCells: 4, maxHeightCells: 2 },
			IMAGE_DIMENSIONS,
		);
		tui.addChild(first);

		try {
			tui.start();
			await settle(term, 30);
			expect(term.getWriteLog().join("")).toContain("\x1b_Ga=t,");

			term.clearWriteLog();
			tui.clear();
			tui.resetViewportAnchorIntent();
			tui.requestRender();
			await settle(term, 30);
			expect(term.getWriteLog().join("")).toContain("\x1b[3J");

			term.clearWriteLog();
			tui.addChild(makeImage());
			tui.requestRender();
			await settle(term, 30);

			const log = term.getWriteLog().join("");
			const transmitIndex = log.indexOf("\x1b_Ga=t,");
			const placementIndex = log.indexOf("\x1b_Ga=p,");
			expect(transmitIndex).toBeGreaterThanOrEqual(0);
			expect(placementIndex).toBeGreaterThan(transmitIndex);
		} finally {
			tui.stop();
		}
	});

	it("retransmits a retained image after the full clear sequence", async () => {
		const term = new VirtualTerminal(40, 8);
		setKittyTransmitWriter(sequence => term.write(sequence));
		const tui = new TUI(term);
		tui.addChild(makeImage());

		try {
			tui.start();
			await settle(term, 30);
			expect(extractKittyPlacementReferences(term.getWriteLog().join(""))).toHaveLength(1);

			term.clearWriteLog();
			tui.resetViewportAnchorIntent();
			tui.requestRender();
			await settle(term, 30);

			const log = term.getWriteLog().join("");
			const clearIndex = log.indexOf("\x1b[2J\x1b[H\x1b[3J");
			const transmitIndex = log.indexOf("\x1b_Ga=t,");
			const placementIndex = log.indexOf("\x1b_Ga=p,");
			expect(clearIndex).toBeGreaterThanOrEqual(0);
			expect(transmitIndex).toBeGreaterThan(clearIndex);
			expect(placementIndex).toBeGreaterThan(transmitIndex);
		} finally {
			tui.stop();
		}
	});

	it("frees a replaced image without a full clear", async () => {
		const term = new VirtualTerminal(40, 8);
		setKittyTransmitWriter(sequence => term.write(sequence));
		const tui = new TUI(term);
		tui.start();
		const replaced: WeakRef<Image>[] = [];
		const replaceImage = () => {
			const image = makeImage();
			replaced.push(new WeakRef(image));
			tui.clear();
			tui.addChild(image);
			tui.requestRender();
		};

		try {
			for (let i = 0; i < 20; i++) {
				replaceImage();
				await settle(term, 30);
			}
			Bun.gc(true);
			await settle(term, 30);
			Bun.gc(true);
			// The renderer may still hold the last frames; older images must be gone.
			expect(replaced.filter(ref => ref.deref()).length).toBeLessThan(10);
		} finally {
			tui.stop();
		}
	});

	it("does not retransmit on a normal repaint", async () => {
		const term = new VirtualTerminal(40, 8);
		setKittyTransmitWriter(sequence => term.write(sequence));
		const tui = new TUI(term);
		const image = makeImage();
		const text = new MutableTextComponent(["hello"]);
		tui.addChild(text);
		tui.addChild(image);

		try {
			tui.start();
			await settle(term, 30);
			expect(term.getWriteLog().join("")).toContain("\x1b_Ga=t,");

			term.clearWriteLog();
			text.setLines(["hello again"]);
			tui.requestRender();
			await settle(term, 30);
			expect(term.getWriteLog().join("")).not.toContain("\x1b_Ga=t,");

			term.clearWriteLog();
			text.setLines(["hello again", "second line"]);
			tui.requestRender();
			await settle(term, 30);
			const log = term.getWriteLog().join("");
			expect(log).not.toContain("\x1b_Ga=t,");
			expect(log).toContain("\x1b_Ga=p,");
		} finally {
			tui.stop();
		}
	});
});
