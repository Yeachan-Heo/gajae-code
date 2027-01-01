import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { ToolExecutionComponent } from "@gajae-code/coding-agent/modes/components/tool-execution";
import * as themeModule from "@gajae-code/coding-agent/modes/theme/theme";
import {
	type CellDimensions,
	getCellDimensions,
	ImageProtocol,
	resetKittyTransmissions,
	setCellDimensions,
	setKittyTransmitWriter,
	setTerminalImageProtocol,
	TERMINAL,
	TUI,
} from "@gajae-code/tui";
import { settle, VirtualTerminal } from "../../../../tui/test/virtual-terminal";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

describe("tool result image residency across screen clears", () => {
	const originalProtocol = TERMINAL.imageProtocol;
	let originalCellDims: CellDimensions;

	beforeEach(async () => {
		originalCellDims = { ...getCellDimensions() };
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		await themeModule.initTheme(false, undefined, undefined, "red-claw", "blue-crab");
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		setTerminalImageProtocol(ImageProtocol.Kitty);
		resetKittyTransmissions();
	});

	afterEach(() => {
		setCellDimensions(originalCellDims);
		setTerminalImageProtocol(originalProtocol);
		resetKittyTransmissions();
		setKittyTransmitWriter(sequence => process.stdout.write(sequence));
		resetSettingsForTest();
	});

	it("retransmits a tool result image after the full clear sequence", async () => {
		const term = new VirtualTerminal(40, 10);
		setKittyTransmitWriter(sequence => term.write(sequence));
		const tui = new TUI(term);
		const component = new ToolExecutionComponent(
			"read",
			{ path: "image.png" },
			{},
			undefined,
			{ requestRender() {} } as unknown as TUI,
			process.cwd(),
		);
		component.updateResult(
			{ content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }], details: {} },
			false,
		);
		tui.addChild(component);

		try {
			tui.start();
			await settle(term, 30);
			expect(term.getWriteLog().join("")).toContain("\x1b_Ga=p,");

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
});
