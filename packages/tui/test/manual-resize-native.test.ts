import { expect, it } from "bun:test";
import { Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal, visible } from "./virtual-terminal";

for (const profile of ["all", undefined] as const) {
	// Change only the advertised policy: xterm still reflows the native buffer in both cases.
	class ProfileTerminal extends VirtualTerminal {
		override readonly resizeReflow = profile;
	}

	for (const [wide, narrow, short] of [
		[80, 79, 24],
		[40, 17, 24],
		[80, 40, 18],
		[120, 60, 30],
		[80, 80, 30],
	] as const) {
		for (const mode of ["live", "PageUp", "PageUp with repeats and blanks"]) {
			it(`preserves native history across ${wide}×24 → ${narrow}×${short} → ${wide}×24 (${profile ?? "unknown"}, ${mode})`, async () => {
				const term = new ProfileTerminal(wide, 24, { isProcessTerminal: true });
				const tui = new TUI(term, undefined, { widthSettleMs: 10 });
				const text = Array.from({ length: 72 }, (_, i) => `R${String(i).padStart(2, "0")}:`.padEnd(wide, "x"));
				if (mode === "PageUp with repeats and blanks") {
					const repeated = "repeat".padEnd(wide, "-");
					text.splice(47, 6, repeated, "", repeated, repeated, "", repeated);
				}
				const body = new Container();
				body.addChild({
					render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
					invalidate() {},
				});
				// The unrecognized xterm.js host still excludes the cursor line.
				// Fill it to the margin so counting an extra wrap would lose text.
				const footer = (width: number) => ["status", profile === undefined ? "e".repeat(width) : "editor"];
				const pinned = { render: footer, invalidate() {} };
				tui.addChild(body);
				tui.addChild(pinned);
				tui.setViewportAnchorComponent(body);
				tui.setBottomPinnedComponent(pinned);
				tui.setViewportOutputSource({ identity: "chat", revision: 1n });
				const checkHistory = (manual: boolean, restored = false) => {
					const buffer = term.getScrollBuffer();
					const actual = manual ? buffer.slice(0, -term.rows) : buffer;
					// On widening, already archived rows can't be placed back on screen.
					// Check top-of-screen slack separately from actual blank transcript rows.
					if (restored && !manual) {
						const top = actual.length - term.rows;
						const spare = actual.slice(top).findIndex(Boolean);
						expect(spare).toBeLessThan(term.rows - 2);
						if (spare > 0) actual.splice(top, spare);
					}
					const expected = manual ? text.slice(0, 50) : [...text, ...footer(term.columns)];
					// Ignore soft wraps but retain the positions of empty transcript rows.
					const contents = (lines: string[]) => lines.map(line => line || "\n").join("");
					expect(contents(actual)).toBe(contents(["prior-shell", ...expected]));
					expect(visible(term).slice(-2)).toEqual(footer(term.columns));
				};
				try {
					term.write("prior-shell\r\n");
					await term.flush();
					tui.start();
					await term.waitForRender();
					const manual = mode !== "live";
					if (manual) {
						expect(tui.scrollViewportPages(-1)).toBe(true);
						await term.flush();
						expect(visible(term)).toEqual([...text.slice(29, 51), ...footer(term.columns)]);
						checkHistory(true);
					}
					for (const [width, height] of [
						[narrow, short],
						[wide, 24],
					]) {
						term.resize(width, height);
						await term.waitForRender();
						await Bun.sleep(40);
						await term.flush();
						checkHistory(manual, width === wide);
					}
					if (manual) {
						expect(tui.followLiveViewport()).toBe(true);
						await term.flush();
						checkHistory(false);
					}
					text.push(...Array.from({ length: 24 }, (_, i) => `reply-${i}`));
					tui.setViewportOutputSource({ identity: "chat", revision: 2n });
					await term.waitForRender();
					checkHistory(false);
					const writes = term.getWriteLog().join("");
					for (const sequence of ["3J", "?47h", "?1047h", "?1049h"]) {
						expect(writes).not.toContain(`\x1b[${sequence}`);
					}
				} finally {
					tui.stop();
				}
			});
		}
	}
}
