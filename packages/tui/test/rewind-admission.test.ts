import { describe, expect, it } from "bun:test";
import { Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

describe("rewind admission", () => {
	for (const mode of [
		"forced redraw",
		"manual history",
		"header change",
		"two-row header change",
		"second-line header change",
		"shared separator",
		"unanchored body edit",
		"header and body change",
	]) {
		it(`admits rebuilt rows exactly once after a ${mode}`, async () => {
			const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
			const tui = new TUI(term);
			tui.setClearOnShrink(false);
			const sameBody = mode.endsWith("header change");
			const headerSize = mode === "header change" ? 1 : 2;
			const kept = rows("old", 60 - headerSize);
			let transcript = sameBody ? [...rows("before", headerSize), ...kept] : rows("old", 60);
			const mixed = mode === "header and body change";
			const separator = mode === "shared separator" || mixed;
			if (separator) transcript[49] = "";
			let output: string[] = [];
			let settled = true;
			let reply: string[] = [];
			const pinned = { render: () => ["status", "editor"], invalidate() {} };
			if (sameBody || mixed) {
				// Match InteractiveMode: a header followed by the anchored transcript.
				tui.addChild({ render: () => transcript.slice(0, headerSize), invalidate() {} });
				const body = new Container();
				body.addChild({ render: () => transcript.slice(headerSize), invalidate() {} });
				tui.addChild(body);
				tui.setViewportAnchorComponent(body);
			} else {
				tui.addChild({ render: () => transcript, invalidate() {} });
			}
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
				if (mode === "second-line header change") transcript[0] = "before-0";
				if (mixed) {
					transcript = rows("old", 60);
					transcript[0] = "updated header";
					transcript[48] = "new-0";
					transcript[49] = "";
				} else if (separator) transcript = [...rows("old", 48), "new-0", "", "new-1"];
				if (mode === "unanchored body edit") {
					transcript = rows("old", 60);
					transcript[48] = "new-0";
				}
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
				if (mode === "unanchored body edit") {
					expect(all.filter(line => /^(new|live|done|reply)-/.test(line))).toEqual(["new-0", ...output, ...reply]);
					return;
				}
				expect(all.filter(line => /^(old|new|live|done|reply)-/.test(line))).toEqual([
					...(mixed
						? [...rows("old", 49), "new-0", ...transcript.slice(50)]
						: sameBody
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

describe("rewind admission review cases", () => {
	it("admits old-0 once after preparing a rebuild in the done frame", async () => {
		const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
		const tui = new TUI(term);
		tui.setClearOnShrink(false);
		let transcript = rows("old", 60);
		let output: string[] = [];
		let settled = true;
		let reply: string[] = [];
		const pinned = { render: () => ["status", "editor"], invalidate() {} };
		tui.addChild({ render: () => transcript, invalidate() {} });
		tui.addChild({ render: () => output, isTranscriptSettled: () => settled, invalidate() {} });
		tui.addChild({ render: () => reply, invalidate() {} });
		tui.addChild(pinned);
		tui.setBottomPinnedComponent(pinned);
		const paint = async () => {
			tui.requestRender();
			await term.waitForRender();
		};
		try {
			tui.start();
			await term.waitForRender();
			tui.prepareViewportAnchorForTranscriptRebuild();
			transcript = ["old-0"];
			settled = false;
			output = ["running-0"];
			await paint();
			settled = true;
			output = ["done-0"];
			await paint();
			tui.prepareViewportAnchorForTranscriptRebuild();
			await paint();
			reply = rows("reply", 24);
			await paint();
			const all = term.getScrollBuffer().map(line => line.trimEnd());
			expect(all.filter(line => line === "old-0")).toEqual(["old-0"]);
		} finally {
			tui.stop();
		}
	});

	it("follows live with a single flush after preparing from manual history", async () => {
		const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
		const tui = new TUI(term);
		tui.setClearOnShrink(false);
		let transcript = rows("old", 60);
		let output: string[] = [];
		let settled = true;
		const pinned = { render: () => ["status", "editor"], invalidate() {} };
		tui.addChild({ render: () => transcript, invalidate() {} });
		tui.addChild({ render: () => output, isTranscriptSettled: () => settled, invalidate() {} });
		tui.addChild(pinned);
		tui.setBottomPinnedComponent(pinned);
		const paint = async () => {
			tui.requestRender();
			await term.waitForRender();
		};
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			tui.prepareViewportAnchorForTranscriptRebuild();
			transcript = ["new"];
			settled = false;
			output = ["running"];
			await paint();
			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			expect(
				term
					.getViewport()
					.map(line => line.trimEnd())
					.slice(-4),
			).toEqual(["new", "running", "status", "editor"]);
		} finally {
			tui.stop();
		}
	});

	for (const size of [1, 2, 3, 14]) {
		it(`keeps displaced body rows when resizing with ${size} unsummarized preview rows`, async () => {
			const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
			const tui = new TUI(term);
			const body = rows("body", 60);
			const footer = { render: () => ["status", "editor"], invalidate() {} };
			let live = false;
			let output: string[] = [];
			let reply: string[] = [];
			tui.addChild({ render: () => body, invalidate() {} });
			tui.addChild({ render: () => output, isTranscriptSettled: () => !live, invalidate() {} });
			tui.addChild({ render: () => reply, invalidate() {} });
			tui.addChild(footer);
			tui.setBottomPinnedComponent(footer);
			const paint = async () => {
				tui.requestRender();
				await term.waitForRender();
			};
			try {
				tui.start();
				await term.waitForRender();
				live = true;
				output = rows("pending", size);
				await paint();
				tui.prepareViewportAnchorForTranscriptRebuild();
				term.resize(40, 8);
				await paint();
				live = false;
				output = rows("done", 2);
				await paint();
				reply = rows("reply", 24);
				await paint();
				const all = term.getScrollBuffer().map(line => line.trimEnd());
				expect(all.filter(line => /^(body|done|reply)-/.test(line))).toEqual([...body, ...output, ...reply]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const { anchored, heights, append, sameFrame, shrink, resize } of [
		{ anchored: true, heights: [1, 2], append: 0 },
		{ anchored: false, heights: [1, 2], append: 0 },
		{ anchored: false, heights: [1, 2], append: 0, sameFrame: true },
		{ anchored: false, heights: [1, 2], append: 1 },
		{ anchored: true, heights: [2, 1, 2], append: 1 },
		{ anchored: true, heights: [4, 1, 4], append: 3 },
		{ anchored: true, heights: [1, 3], append: 2, shrink: true },
		{ anchored: false, heights: [1, 2], append: 1, shrink: true },
		{ anchored: true, heights: [1, 2], append: 0, resize: true },
		{ anchored: true, heights: [1, 1], append: 1, resize: true },
		{ anchored: false, heights: [1, 2], append: 2, resize: true },
	]) {
		it(`keeps body rows once across ${heights.join("→")} header rows (anchor=${anchored}, added=${append}, same frame=${!!sameFrame}, editor shrank=${!!shrink}, resize=${!!resize})`, async () => {
			const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
			const tui = new TUI(term);
			tui.setClearOnShrink(false);
			let header = rows("header", heights[0]);
			let bodyRows = rows("body", 60);
			let output: string[] = [];
			let settled = true;
			let reply: string[] = [];
			let footer = rows("editor", shrink ? 4 : 2);
			const pinned = { render: () => footer, invalidate() {} };
			tui.addChild({ render: () => header, invalidate() {} });
			const body = new Container();
			body.addChild({ render: () => bodyRows, invalidate() {} });
			tui.addChild(body);
			if (anchored) tui.setViewportAnchorComponent(body);
			tui.addChild({ render: () => output, isTranscriptSettled: () => settled, invalidate() {} });
			tui.addChild({ render: () => reply, invalidate() {} });
			tui.addChild(pinned);
			tui.setBottomPinnedComponent(pinned);
			const paint = async () => {
				tui.requestRender();
				await term.waitForRender();
			};
			try {
				tui.start();
				await term.waitForRender();
				if (shrink) {
					footer = rows("editor", 2);
					await paint();
				}
				for (const count of heights.slice(1)) {
					tui.prepareViewportAnchorForTranscriptRebuild();
					header = rows("header", count);
					bodyRows = rows("body", bodyRows.length + append);
					if (resize) term.resize(40, 8);
					if (!sameFrame) await paint();
				}
				if (resize) {
					footer = rows("editor", 4);
					await paint();
				}
				settled = false;
				output = rows("live", 2);
				await paint();
				settled = true;
				output = rows("done", 2);
				await paint();
				reply = rows("reply", 24);
				await paint();
				const all = term.getScrollBuffer().map(line => line.trimEnd());
				expect(all.filter(line => line.startsWith("body-"))).toEqual(bodyRows);
				expect(all.filter(line => /^(live|done|reply)-/.test(line))).toEqual([...output, ...reply]);
				if (!anchored) expect(all.filter(line => line.startsWith("header-"))).toEqual(header);
			} finally {
				tui.stop();
			}
		});
	}
});
