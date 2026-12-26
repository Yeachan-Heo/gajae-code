import { describe, expect, it } from "bun:test";
import { TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

describe("rewind admission", () => {
	for (const mode of [
		"forced redraw",
		"manual history",
		"header change",
		"two-row header change",
		"shared separator",
	]) {
		it(`admits rebuilt rows exactly once after a ${mode}`, async () => {
			const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
			const tui = new TUI(term);
			tui.setClearOnShrink(false);
			const sameBody = mode.endsWith("header change");
			const headerSize = mode === "two-row header change" ? 2 : 1;
			const kept = rows("old", 60 - headerSize);
			let transcript = sameBody ? [...rows("before", headerSize), ...kept] : rows("old", 60);
			const separator = mode === "shared separator";
			if (separator) transcript[49] = "";
			let output: string[] = [];
			let settled = true;
			let reply: string[] = [];
			const pinned = { render: () => ["status", "editor"], invalidate() {} };
			tui.addChild({ render: () => transcript, invalidate() {} });
			tui.addChild({ render: () => output, isTranscriptSettled: () => settled, invalidate() {} });
			tui.addChild({ render: () => reply, invalidate() {} });
			tui.addChild(pinned);
			tui.setBottomPinnedComponent(pinned);
			const paint = async (force = false) => {
				tui.requestRender(force);
				await term.waitForRender();
			};
			try {
				tui.start();
				await term.waitForRender();
				if (mode === "manual history") expect(tui.scrollViewportPages(-1)).toBe(true);
				tui.prepareViewportAnchorForTranscriptRebuild();
				transcript = sameBody ? [...rows("after", headerSize), ...kept] : rows("new", 50);
				if (separator) transcript = [...rows("old", 48), "new-0", "", "new-1"];
				await paint(mode === "forced redraw");
				if (mode === "manual history") expect(tui.followLiveViewport()).toBe(true);
				settled = false;
				output = rows("live", 2);
				await paint();
				settled = true;
				output = rows("done", 2);
				await paint();
				reply = rows("reply", 24);
				await paint();
				const all = term.getScrollBuffer().map(line => line.trimEnd());
				expect(all.filter(line => /^(old|new|live|done|reply)-/.test(line))).toEqual([
					...(sameBody
						? kept
						: separator
							? [...rows("old", 49), "new-0", "new-1"]
							: [...rows("old", 50), ...transcript]),
					...output,
					...reply,
				]);
			} finally {
				tui.stop();
			}
		});
	}
});
