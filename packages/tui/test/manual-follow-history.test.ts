import { describe, expect, it } from "bun:test";
import { Container, Text, TUI } from "@gajae-code/tui";
import { VirtualTerminal, visible } from "./virtual-terminal";

class OutputCard extends Text {
	settled = false;

	isTranscriptSettled(): boolean {
		return this.settled;
	}
}

const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${i}`);

describe("native history after following a manual viewport", () => {
	it("maps a pending tool's settled prefix while reading history across a width change", async () => {
		const term = new VirtualTerminal(36, 12, { isProcessTerminal: true });
		const tui = new TUI(term, undefined, { widthSettleMs: 10 });
		const transcript = new Container();
		const original = rows("original", 80).map((line, i) => (i < 30 ? line.padEnd(40, "x") : line));
		const card = new OutputCard("", 0, 0);
		transcript.addChild(new Text(original.join("\n"), 0, 0));
		transcript.addChild(card);
		const pinned = new Text("status\neditor", 0, 0);
		tui.addChild(transcript);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(transcript);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			term.resize(48, 12);
			await term.waitForRender();
			const result = rows("result", 120);
			card.settled = true;
			card.setText(result.join("\n"));
			tui.setViewportOutputSource({ identity: "chat", revision: 2n });
			await term.waitForRender();
			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(
				term
					.getScrollBuffer()
					.map(line => line.trimEnd())
					.join(""),
			).toBe([...original, ...result, "status", "editor"].join(""));
		} finally {
			tui.stop();
		}
	});

	it.each([
		{ label: "incremental output", sizes: [1, 6, 11, 17, 24, 32], card: false },
		{ label: "a long batch", sizes: [120], card: false },
		{ label: "a deferred width repair", sizes: [120], card: false, resize: true },
		{ label: "a pending card replaced by its completed result", sizes: [3, 42, 25], card: true },
	])("keeps every settled row exactly once across $label and a later reply", async ({ sizes, card, resize }) => {
		const term = new VirtualTerminal(48, 12, { isProcessTerminal: true });
		const shell = rows("shell", 4);
		term.write(`${shell.join("\r\n")}\r\n`);
		await term.flush();

		const tui = new TUI(term, undefined, { widthSettleMs: 10 });
		const transcript = new Container();
		const original = rows("original", 80);
		const footer = ["status", "editor"];
		const pinned = new Text(footer.join("\n"), 0, 0);
		const append = (id: string, component: Text) => {
			transcript.addChild(component);
			transcript.setViewportAnchorSource(component, { id });
		};
		append("original", new Text(original.join("\n"), 0, 0));
		tui.addChild(transcript);
		tui.addChild(pinned);
		tui.setBottomPinnedComponent(pinned);
		if (resize) tui.setViewportAnchorComponent(transcript);
		tui.setViewportOutputSource({ identity: "assistant", revision: 0n });

		const expectLive = (body: string[]) => {
			expect(visible(term)).toEqual([...body.slice(-10), ...footer]);
			// xterm includes the screen in the buffer. Only the shell may have trailing blank lines.
			const buffer = term.getScrollBuffer().map(line => line.trimEnd());
			const start = buffer.indexOf(original[0]);
			expect(buffer.slice(0, start).filter(Boolean)).toEqual(shell);
			expect(buffer.slice(start)).toEqual([...body, ...footer]);
		};
		try {
			tui.start();
			await term.waitForRender();
			expectLive(original);
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			const page = original.slice(61, 71);
			expect(visible(term)).toEqual([...page, ...footer]);

			if (resize) {
				term.resize(36, 12);
				await term.waitForRender();
				term.resize(48, 12);
				await term.waitForRender();
				await Bun.sleep(35);
			}
			const output = new OutputCard("", 0, 0);
			append("assistant", output);
			let result: string[] = [];
			for (const [index, size] of sizes.entries()) {
				output.settled = !card || index === sizes.length - 1;
				result = rows(output.settled ? "result" : "pending", size);
				output.setText(result.join("\n"));
				tui.setViewportOutputSource({ identity: "assistant", revision: BigInt(index + 1) });
				tui.requestRender();
				await term.waitForRender();
				expect(visible(term)).toEqual([...page.slice(0, 9), "New output — type to follow", ...footer]);
			}

			const writes = term.getWriteLog().length;
			expect(tui.followLiveViewport()).toBe(true);
			// Inspect the synchronous transaction, not the deferred resize repair on the next tick.
			const follow = term.getWriteLog().slice(writes).join("");
			expect(follow.split("\x1b[?2026l")).toHaveLength(2);
			expect(follow.indexOf("\x1b[?2026h")).toBe(0);
			expect(follow.lastIndexOf("\x1bD")).toBeLessThan(follow.lastIndexOf("editor"));
			expect(follow.endsWith("\x1b[?2026l")).toBe(true);
			await term.flush();
			expectLive([...original, ...result]);

			const reply = rows("reply", 16);
			append("reply", new Text(reply.join("\n"), 0, 0));
			tui.requestRender();
			await term.waitForRender();
			expectLive([...original, ...result, ...reply]);
			expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
		} finally {
			tui.stop();
		}
	});
});
