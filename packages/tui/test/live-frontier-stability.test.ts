import { describe, expect, it } from "bun:test";
import { Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "./virtual-terminal";

const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
const footer = ["status", "editor"];

async function exercise(isProcessTerminal: boolean, rebuild: boolean, prefix: string, resultSize: number, length = 20) {
	const term = new VirtualTerminal(40, 12, { isProcessTerminal });
	const shell = rows("shell", 4);
	term.write(`${shell.join("\r\n")}\r\n`);
	await term.flush();
	const tui = new TUI(term);
	tui.setClearOnShrink(false);
	let transcript = rows("old", 60);
	let output: string[] = [];
	let live = false;
	let reply: string[] = [];
	const pinned = { render: () => footer, invalidate() {} };
	tui.addChild({ render: () => transcript, invalidate() {} });
	tui.addChild({ render: () => output, isTranscriptSettled: () => !live, invalidate() {} });
	tui.addChild({ render: () => reply, invalidate() {} });
	tui.addChild(pinned);
	tui.setBottomPinnedComponent(pinned);
	const viewport = () => term.getViewport().map(line => line.trimEnd());
	const history = () =>
		term
			.getScrollBuffer()
			.slice(0, -term.rows)
			.map(line => line.trimEnd());
	const paint = async () => {
		tui.requestRender();
		await term.waitForRender();
		expect(viewport().slice(-2)).toEqual(footer);
		expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
		expect(history().filter(line => line.startsWith("shell-"))).toEqual(shell);
	};
	try {
		tui.start();
		await term.waitForRender();
		// The last ten rows are on screen, not in native history. A rewind replaces them.
		const committed = rows("old", 50);
		expect(history().filter(line => line.startsWith("old-"))).toEqual(committed);
		if (rebuild) tui.prepareViewportAnchorForTranscriptRebuild();
		transcript = rows(prefix, length);
		await paint();
		expect(viewport()).toEqual([...transcript.slice(-10), ...footer]);
		live = true;
		for (const [tick, size] of [2, 2, 2, 7, 2, 2].entries()) {
			output = rows(`live-${tick}`, size);
			await paint();
			expect(viewport().slice(-size - 2)).toEqual([...output, ...footer]);
			if (tick < 3) expect(viewport()).toEqual([...transcript, ...output, ...footer].slice(-12));
			const beforeScroll = history();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			await term.flush();
			expect(viewport()).toContain(transcript[length - 11]);
			expect(viewport().slice(-2)).toEqual(footer);
			expect(tui.scrollViewportPages(1)).toBe(true);
			await term.flush();
			expect(viewport().slice(-size - 2)).toEqual([...output, ...footer]);
			expect(history()).toEqual(beforeScroll);
		}
		live = false;
		output = rows("result", resultSize);
		await paint();
		expect(viewport().at(-3)).toBe(output.at(-1));
		reply = rows("reply", 24);
		await paint();
		const all = [...history(), ...viewport()].filter(line => /^(shell|old|new|live|result|reply)-/.test(line));
		expect(all).toEqual([...shell, ...committed, ...(prefix === "new" ? transcript : []), ...output, ...reply]);
		expect(viewport()).toEqual([...reply.slice(-10), ...footer]);
	} finally {
		tui.stop();
	}
}

describe("first transcript paint", () => {
	it.each([
		"regular",
		"anchored",
		"shrink",
		"repeated shrink",
		"grow then shrink",
	])("recovers messages around a failed first render (%s)", async mode => {
		const anchored = mode !== "regular";
		const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
		const tui = new TUI(term);
		tui.setClearOnShrink(false);
		const body = new Container();
		const original = rows("message", 18);
		const sibling = rows("sibling", 8);
		const recovered = rows("recovered", 3);
		let failing = true;
		const render = () => {
			if (failing) throw new Error("first paint failed");
			return recovered;
		};
		const child = {
			render,
			renderWithViewportAnchorSource() {
				const lines = render();
				return { lines, anchors: lines.map(() => null) };
			},
			invalidate() {},
		};
		body.addChild({ render: () => original, invalidate() {} });
		body.addChild(child);
		if (anchored) body.setViewportAnchorSource(child, { id: "recovering" });
		body.addChild({ render: () => sibling, invalidate() {} });
		const pinned = { render: () => footer, invalidate() {} };
		tui.addChild(body);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "chat", revision: 1n });
		try {
			term.write("shell\r\n");
			await term.flush();
			tui.start();
			await term.waitForRender();
			expect(term.getScrollBuffer().slice(0, -term.rows).join("")).not.toContain("render error");
			expect(term.getViewport().map(line => line.trimEnd())).toEqual([...sibling.slice(-4), ...footer]);
			if (mode.endsWith("shrink")) {
				const heights = mode === "shrink" ? [4] : mode === "grow then shrink" ? [10, 4] : [5, 4];
				for (const height of heights) {
					term.resize(40, height);
					await term.waitForRender();
					expect(term.getViewport().map(line => line.trimEnd())).toEqual([
						...sibling.slice(2 - height),
						...footer,
					]);
				}
			}
			failing = false;
			tui.requestRender();
			await term.waitForRender();
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([
				"shell",
				...original,
				...recovered,
				...sibling,
				...footer,
			]);
		} finally {
			tui.stop();
		}
	});

	it.each([false, true])("keeps a failed live render out of history (full suffix: %s)", async full => {
		const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
		const tui = new TUI(term);
		tui.setClearOnShrink(false);
		const original = rows("message", 18);
		let failing = true;
		const pinned = { render: () => (full && failing ? rows("footer", 6) : footer), invalidate() {} };
		tui.addChild({ render: () => original, invalidate() {} });
		tui.addChild({
			render() {
				if (failing) throw new Error("broken live renderer");
				return ["done"];
			},
			isTranscriptSettled: () => !failing,
			invalidate() {},
		});
		tui.addChild(pinned);
		tui.setBottomPinnedComponent(pinned);
		try {
			tui.start();
			await term.waitForRender();
			expect(term.getScrollBuffer().slice(0, -term.rows).join("")).not.toContain("render error");
			if (!full) expect(term.getViewport().join("")).toContain("render error");
			failing = false;
			tui.requestRender();
			await term.waitForRender();
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([...original, "done", ...footer]);
		} finally {
			tui.stop();
		}
	});

	it("limits the first unbacked preview even with clear-on-shrink enabled", async () => {
		const term = new VirtualTerminal(40, 6, { isProcessTerminal: true });
		const tui = new TUI(term);
		tui.setClearOnShrink(true);
		const original = rows("message", 18);
		const running = rows("running", 12);
		const pinned = { render: () => footer, invalidate() {} };
		tui.addChild({ render: () => original, invalidate() {} });
		tui.addChild({ render: () => running, isTranscriptSettled: () => false, invalidate() {} });
		tui.addChild(pinned);
		tui.setBottomPinnedComponent(pinned);
		try {
			tui.start();
			await term.waitForRender();
			expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([
				...original,
				...running.slice(-4),
				...footer,
			]);
		} finally {
			tui.stop();
		}
	});
});

describe("streaming across width changes", () => {
	it("keeps the entire native history contiguous on each streaming frame", async () => {
		const term = new VirtualTerminal(80, 12, { isProcessTerminal: true });
		const tui = new TUI(term);
		const chat = new Container();
		const transcript = rows("history", 40);
		const pinned = { render: () => footer, invalidate() {} };
		chat.addChild({ render: () => transcript.slice(), invalidate() {} });
		tui.addChild(chat);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			term.write("shell\r\n");
			await term.flush();
			tui.start();
			await term.waitForRender();
			for (const [tick, width] of [40, 40, 80, 80].entries()) {
				if (width !== term.columns) term.resize(width, term.rows);
				transcript.push(...rows(`stream-${tick}`, 6));
				tui.setViewportOutputSource({ identity: "chat", revision: BigInt(tick + 1) });
				await term.waitForRender();
				expect(term.getScrollBuffer().map(row => row.trimEnd())).toEqual(["shell", ...transcript, ...footer]);
			}
		} finally {
			tui.stop();
		}
	});
});

describe("live transcript after a rewind", () => {
	for (const mode of ["overlay", "page before tool", "page during tool"]) {
		const backed = mode === "overlay";
		it(
			backed
				? "keeps the overlay above the contracted card"
				: `does not admit a transient frame by paging back to live (${mode})`,
			async () => {
				const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
				const tui = new TUI(term);
				const pinned = { render: () => footer, invalidate() {} };
				const history = rows("old", 60);
				let output: string[] = [];
				let settled = true;
				tui.addChild({ render: () => history, invalidate() {} });
				tui.addChild({
					render: () => output,
					isTranscriptSettled: () => settled,
					...(backed ? { renderTranscriptStatus: () => output } : {}),
					invalidate() {},
				});
				tui.addChild(pinned);
				tui.setBottomPinnedComponent(pinned);
				const paint = async () => {
					tui.requestRender();
					await term.waitForRender();
				};
				try {
					tui.start();
					await term.waitForRender();
					if (mode === "page before tool") expect(tui.scrollViewportPages(-1)).toBe(true);
					settled = false;
					output = rows("running", 10);
					await paint();
					if (!backed) {
						if (mode === "page during tool") expect(tui.scrollViewportPages(-1)).toBe(true);
						expect(tui.followLiveViewport()).toBe(true);
						await paint();
					}
					output = rows("done", 2);
					await paint();
					if (backed) {
						const overlay = tui.showOverlay({ render: () => ["overlay"], invalidate() {} }, { anchor: "center" });
						await paint();
						expect(term.getViewport().join("\n")).toContain("overlay");
						overlay.hide();
					}
					settled = true;
					await paint();
					settled = false;
					output = [...output, ...rows("next", 10)];
					await paint();
					settled = true;
					await paint();
					expect(
						term
							.getScrollBuffer()
							.map(row => row.trimEnd())
							.filter(row => row.startsWith("old-")),
					).toEqual(history);
				} finally {
					tui.stop();
				}
			},
		);
	}
	for (const isProcessTerminal of [false, true]) {
		for (const rebuild of [false, true]) {
			for (const prefix of ["old", "new"]) {
				for (const resultSize of [2, 50]) {
					it(`keeps the card and history (process=${isProcessTerminal}, rebuild=${rebuild}, prefix=${prefix}, result=${resultSize})`, async () => {
						await exercise(isProcessTerminal, rebuild, prefix, resultSize);
					});
				}
			}
		}
		for (const length of [50, 51]) {
			it(`records new rows when rebuilding at or beyond the old boundary (length=${length}, process=${isProcessTerminal})`, async () => {
				await exercise(isProcessTerminal, true, "new", 2, length);
			});
		}
		it(`keeps a short live and settled card next to the editor (process=${isProcessTerminal})`, async () => {
			const term = new VirtualTerminal(40, 12, { isProcessTerminal });
			const tui = new TUI(term);
			let live = true;
			const pinned = { render: () => footer, invalidate() {} };
			tui.addChild({ render: () => ["message"], invalidate() {} });
			const cards = new Container();
			cards.addChild({
				render: () => [live ? "running" : "done"],
				renderTranscriptStatus: () => "running",
				isTranscriptSettled: () => !live,
				invalidate() {},
			});
			tui.addChild(cards);
			tui.addChild(pinned);
			tui.setBottomPinnedComponent(pinned);
			try {
				tui.start();
				for (live of [false, true, false, false]) {
					tui.requestRender();
					await term.waitForRender();
					expect(
						term
							.getViewport()
							.map(s => s.trimEnd())
							.slice(-4),
					).toEqual(["message", live ? "running" : "done", ...footer]);
				}
			} finally {
				tui.stop();
			}
		});
	}
});
