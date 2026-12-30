import { describe, expect, it } from "bun:test";
import { Container, CURSOR_MARKER, isUnderTerminalMultiplexer, ProcessTerminal, Text, TUI } from "@gajae-code/tui";
import { getDefaultTabWidth, setDefaultTabWidth } from "@gajae-code/utils";
import { VirtualTerminal, visible } from "./virtual-terminal";

const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

const psmuxMarkers = {
	GJC_TMUX_LAUNCHED: "1",
	PSMUX_SESSION: "0",
	TMUX: "/tmp/psmux-123/default,5678,0",
	TMUX_PANE: "%0",
};

function appleTerminal(markers: NodeJS.ProcessEnv = {}) {
	const saved = new Map(
		[
			"TERM_PROGRAM",
			"TERM",
			"COLORTERM",
			"TMUX",
			"TMUX_PANE",
			"PSMUX_SESSION",
			"GJC_TMUX_LAUNCHED",
			"STY",
			"ZELLIJ",
			"KITTY_WINDOW_ID",
			"GHOSTTY_RESOURCES_DIR",
			"WEZTERM_PANE",
			"ITERM_SESSION_ID",
			"VSCODE_PID",
			"ALACRITTY_WINDOW_ID",
			"PASEO_TERMINAL_ID",
		].map(key => [key, Bun.env[key]] as const),
	);
	try {
		for (const key of saved.keys()) delete Bun.env[key];
		Bun.env.TERM_PROGRAM = "Apple_Terminal";
		Bun.env.TERM = "xterm-256color";
		Object.assign(Bun.env, markers);
		return new ProcessTerminal();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	}
}

describe("rewind admission", () => {
	it("does not infer full reflow from a shared launch marker or psmux compatibility variables", () => {
		for (const markers of [
			{ GJC_TMUX_LAUNCHED: "1" },
			{ PSMUX_SESSION: "0" },
			{ TMUX: psmuxMarkers.TMUX },
			{ ...psmuxMarkers, TMUX: "/custom/socket,5678,0", TERM: "tmux-256color" },
		]) {
			expect(isUnderTerminalMultiplexer(markers)).toBe(true);
			const host = appleTerminal(markers);
			expect(host.resizeReflow).toBeUndefined();
			expect(host.resizeAnchor).toBe(markers.PSMUX_SESSION || markers.TMUX ? "top" : undefined);
		}
		const tmux = appleTerminal({ GJC_TMUX_LAUNCHED: "1", TMUX: "/tmp/tmux-501/default,123,0" });
		expect(tmux.resizeReflow).toBe("all");
		expect(tmux.resizeAnchor).toBeUndefined();
		expect(tmux.reflowCursorLine).toBe(false);
		const herdr = appleTerminal({ TERM_PROGRAM: "herdr" });
		expect(herdr.resizeReflow).toBe("all");
		expect(herdr.resizeAnchor).toBe("bottom");
		expect(herdr.reflowCursorLine).toBe(true);
		expect(herdr.resizeRetainsHistory).toBe(true);
		const herdrUnderTmux = appleTerminal({ TERM_PROGRAM: "herdr", TMUX: "/tmp/tmux-501/default,123,0" });
		expect(herdrUnderTmux.reflowCursorLine).toBe(false);
		expect(herdrUnderTmux.resizeRetainsHistory).toBe(false);
	});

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

describe("anchored conversation during normal CLI interaction", () => {
	it("replaces the bootstrap prompt without wrapping the first banner into history", async () => {
		const term = new VirtualTerminal(40, 8, { isProcessTerminal: true });
		const tui = new TUI(term);
		const title = "GJC workspace".padEnd(39, "─");
		const body = new Container();
		const pinned = { render: () => ["status", "editor"], invalidate() {} };
		tui.addChild({ render: () => [title, ...rows("header", 5)], invalidate() {} });
		tui.addChild(body);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			term.write("shell\r\nGJC warming workspace\r\n\r\n> ");
			await term.flush();
			tui.start();
			await term.waitForRender();
			expect(term.getViewport()[0]).toBe(title);
			body.addChild({ render: () => rows("reply", 20), invalidate() {} });
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			await term.waitForRender();
			expect(term.getScrollBuffer().filter(line => /shell|GJC workspace/.test(line))).toEqual(["shell", title]);
		} finally {
			tui.stop();
		}
	});

	it("keeps selected and background-filled spaces when repainting the anchored viewport", async () => {
		const term = new VirtualTerminal(40, 8, { isProcessTerminal: true });
		const tui = new TUI(term);
		const body = new Container();
		const pinned = { render: () => ["status", "editor"], invalidate() {} };
		body.addChild({
			render: () => [...rows("row", 12), "\x1b[38;5;1;7mselected    ", "\x1b[38;2;1;2;3;44mcard    "],
			invalidate() {},
		});
		tui.addChild(body);
		tui.addChild(pinned);
		tui.setViewportAnchorComponent(body);
		tui.setBottomPinnedComponent(pinned);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			tui.start();
			await term.waitForRender();
			expect(tui.scrollViewportPages(-1)).toBe(true);
			expect(tui.followLiveViewport()).toBe(true);
			await term.flush();
			const screen = term.getViewportAnsi();
			expect(screen).toContain("\x1b[7;31mselected    \x1b[0m");
			expect(screen).toContain("\x1b[38;2;1;2;3;44mcard    \x1b[0m");
		} finally {
			tui.stop();
		}
	});

	for (const profile of ["all", "except-cursor"] as const) {
		for (const heights of [
			[10, 12, 14],
			[10, 8, 12],
		]) {
			it(`restores history after PageUp and 8→${heights.join("→")} handoffs (${profile})`, async () => {
				class Host extends VirtualTerminal {
					override readonly resizeReflow = profile;
				}
				const term = new Host(40, 8, { isProcessTerminal: true, reflowCursorLine: profile === "all" });
				const tui = new TUI(term);
				const chat = new Container();
				const text = rows("row", 24);
				const footer = { render: () => ["status", "editor"], invalidate() {} };
				chat.addChild({ render: () => text.slice(), invalidate() {} });
				tui.addChild(chat);
				tui.addChild(footer);
				tui.setViewportAnchorComponent(chat);
				tui.setBottomPinnedComponent(footer);
				tui.setViewportOutputSource({ identity: "chat", revision: 1n });
				const check = () =>
					expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual([
						"prior-shell",
						...text,
						"status",
						"editor",
					]);
				try {
					term.write("prior-shell\r\n");
					await term.flush();
					tui.start();
					await term.waitForRender();
					expect(tui.scrollViewportPages(-1)).toBe(true);
					await term.flush();
					for (const height of heights) {
						tui.suspend();
						await term.flush();
						term.resize(40, height);
						tui.start();
						await term.waitForRender();
					}
					expect(tui.followLiveViewport()).toBe(true);
					await term.flush();
					check();
					text.push("next reply");
					tui.setViewportOutputSource({ identity: "chat", revision: 2n });
					await term.waitForRender();
					check();
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const split of ["adjacent", "separated", "separated with header growth"]) {
		it(`consumes ${split} archived masks in physical order after repeated contractions`, async () => {
			const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
			const tui = new TUI(term, undefined, { widthSettleMs: 5 });
			const chat = new Container();
			const text = rows("row", 40);
			let busy = 4;
			let header: string[] = [];
			tui.addChild({ render: () => header, invalidate() {} });
			let revision = 1n;
			const footer = {
				render: () => [...Array(busy).fill("working"), "editor", `${CURSOR_MARKER}border`],
				invalidate() {},
			};
			chat.addChild({ render: () => text.slice(), invalidate() {} });
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision });
			const buffer = () => term.getScrollBuffer().map(line => line.trimEnd());
			const resize = async (height: number, width = term.columns) => {
				term.resize(width, height);
				await term.waitForRender();
				expect(buffer().filter(Boolean)).toEqual(["shell", ...text, "editor", "border"]);
			};
			const append = async (count: number) => {
				for (let i = 0; i < count; i++) text.push(`row-${text.length}`);
				tui.setViewportOutputSource({ identity: "chat", revision: ++revision });
				await term.waitForRender();
			};
			try {
				term.write("shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				busy = 0;
				tui.requestRender();
				await term.waitForRender();
				if (split === "adjacent") {
					await resize(11);
					await resize(10);
					await resize(11);
					await resize(12);
					expect(buffer().slice(0, -term.rows)).toEqual(["shell", ...text.slice(0, 34)]);
				} else {
					await resize(8);
					if (split === "separated with header growth") header = ["welcome"];
					await append(2);
					busy = 2;
					tui.requestRender();
					await term.waitForRender();
					await append(2);
					busy = 0;
					tui.requestRender();
					await term.waitForRender();
					await resize(6);
					await resize(6, 44);
					await resize(8);
					await resize(12);
					await resize(16);
					expect(buffer().slice(0, -term.rows)).toEqual(["shell", ...text.slice(0, 34), "", ""]);
				}
				await append(15);
				expect(buffer().filter(Boolean)).toEqual(["shell", ...text, "editor", "border"]);
				expect(visible(term)).toEqual([...text.slice(2 - term.rows), "editor", "border"]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [profile, growth, cursor, count = 40] of [
		["all", 3, "pulled", 10],
		["all", 2, "pulled"],
		["all", 5, "pulled"],
		["all", 5, "editor"],
		["all", 3, "bottom"],
		["except-cursor", 3, "pulled"],
		["except-cursor", 3, "editor"],
		["clip", 3, "bottom"],
	] as const) {
		it(`preserves a masked split on growth by ${growth} (${profile}, ${cursor})`, async () => {
			class Host extends VirtualTerminal {
				override readonly resizeReflow = profile;
			}
			const term = new Host(40, 12, {
				isProcessTerminal: true,
				reflowCursorLine: profile === "all",
				windowsMode: profile === "clip",
			});
			const tui = new TUI(term, undefined, { widthSettleMs: 5 });
			const chat = new Container();
			const text = rows("row", count);
			let busy = true;
			const footer = {
				render: () => [
					...(busy ? ["working", "cancel"] : []),
					...(cursor === "bottom" ? ["editor", `${CURSOR_MARKER}border`] : [`${CURSOR_MARKER}editor`, "border"]),
				],
				invalidate() {},
			};
			chat.addChild({ render: () => text.slice(), invalidate() {} });
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			try {
				tui.start();
				await term.waitForRender();
				busy = false;
				tui.requestRender();
				await term.waitForRender();
				const check = () => {
					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.filter(Boolean),
					).toEqual([...text, "editor", "border"]);
					expect(visible(term).slice(-3)).toEqual([...text.slice(-1), "editor", "border"]);
				};
				for (const width of [80, 40, 80]) {
					// Emulate hosts that pull history on split close even with
					// the editor cursor above the border.
					if (width === 80 && cursor === "pulled") {
						term.write("\x1b[12;1H");
						await term.flush();
					}
					term.resize(width, width === 80 ? 12 + growth : 12);
					await term.waitForRender();
					await term.waitForRender();
					check();
					if (text.length === count) {
						text.push("row-follow-up");
						tui.setViewportOutputSource({ identity: "chat", revision: 2n });
						await term.waitForRender();
						check();
					}
				}
			} finally {
				tui.stop();
			}
		});
	}

	for (const profile of ["all", "except-cursor"] as const) {
		for (const steps of [
			[11, 10, 12],
			[10, 8, 12],
			[10, 8, 10, 12],
			[9, 8, 14],
			[11, "reply", 10, 12],
		] as const) {
			it(`restores masked rows after repeated height changes (${profile}, ${steps.join(" → ")})`, async () => {
				class Host extends VirtualTerminal {
					override readonly resizeReflow = profile;
				}
				const term = new Host(40, 12, { isProcessTerminal: true, reflowCursorLine: profile === "all" });
				const tui = new TUI(term);
				const chat = new Container();
				const text = rows("row", 40);
				let revision = 1n;
				let busy = true;
				const footer = {
					render: () => [...(busy ? rows("busy", 4) : []), "editor", `${CURSOR_MARKER}border`],
					invalidate() {},
				};
				chat.addChild({ render: () => text.slice(), invalidate() {} });
				tui.addChild(chat);
				tui.addChild(footer);
				tui.setViewportAnchorComponent(chat);
				tui.setBottomPinnedComponent(footer);
				tui.setViewportOutputSource({ identity: "chat", revision });
				const check = () =>
					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.filter(Boolean),
					).toEqual([...text, "editor", "border"]);
				const reply = async () => {
					text.push(`reply-${revision}`);
					tui.setViewportOutputSource({ identity: "chat", revision: ++revision });
					await term.waitForRender();
				};
				try {
					tui.start();
					await term.waitForRender();
					busy = false;
					tui.requestRender();
					await term.waitForRender();
					for (const step of steps) {
						if (step === "reply") await reply();
						else {
							term.resize(40, step);
							await term.waitForRender();
						}
						check();
					}
					for (let index = 0; index < 3; index++) {
						await reply();
						check();
					}
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const [shape, cursor] of [
		["short", "bottom"],
		["short", "editor"],
		["ordinary", "bottom"],
		["narrower", "bottom"],
		["narrower", "editor"],
		["tab reset", "bottom"],
	] as const) {
		it(`does not double-scroll when a split grows (${shape}, ${cursor})`, async () => {
			const wrapping = shape === "narrower";
			const term = new VirtualTerminal(wrapping ? 80 : 40, 12, { isProcessTerminal: true });
			const tui = new TUI(term, undefined, { widthSettleMs: 5 });
			const chat = new Container();
			const text = rows("row", shape === "short" ? 11 : 40).map((line, i) =>
				wrapping && i >= 32 ? line.padEnd(80, "x") : line,
			);
			let busy = wrapping || shape === "tab reset";
			const originalTabWidth = getDefaultTabWidth();
			const footer = {
				render: () => [
					...(busy ? ["working", "cancel"] : []),
					...(cursor === "bottom" ? ["editor", `${CURSOR_MARKER}border`] : [`${CURSOR_MARKER}editor`, "border"]),
				],
				invalidate() {},
			};
			if (shape === "tab reset") {
				chat.addChild(new Text(text.map(line => `${line}\tvalue`).join("\n"), 0, 0));
			} else {
				chat.addChild({
					render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
					invalidate() {},
				});
			}
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			try {
				term.write("prior-shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				if (busy) {
					busy = false;
					tui.requestRender();
					await term.waitForRender();
				}
				if (shape === "tab reset") {
					term.resize(40, 10);
					await term.waitForRender();
					const expectedRows = (tabWidth: number) => [
						...text.map(line => `${line}${" ".repeat(tabWidth)}value`),
						"editor",
						"border",
					];
					expect(visible(term)).toEqual(expectedRows(originalTabWidth).slice(-10));
					const nextTabWidth = originalTabWidth === 8 ? 4 : 8;
					setDefaultTabWidth(nextTabWidth);
					await term.waitForRender();
					const expected = expectedRows(nextTabWidth);
					expect(visible(term)).toEqual(expected.slice(-10));
					term.resize(40, 12);
					await term.waitForRender();
					expect(term.getScrollBuffer().map(line => line.trimEnd())).toEqual(expected);
					return;
				}
				const expected = ["prior-shell", ...text, "editor", "border"];
				for (const width of wrapping ? [40] : [80, 40, 80]) {
					term.resize(width, wrapping ? 14 : width === 80 ? 15 : 12);
					await term.waitForRender();
					await term.waitForRender();
					const actual = term.getScrollBuffer().map(line => line.trimEnd());
					if (shape === "ordinary") expect(actual).toEqual(expected);
					else expect(actual.join("")).toBe(expected.join(""));
				}
			} finally {
				tui.stop();
				if (shape === "tab reset") setDefaultTabWidth(originalTabWidth);
			}
		});
	}

	for (const shape of [
		"short",
		"wrapped",
		"border",
		"border after suffix growth",
		"border after header swap",
		"border with retained cursor",
		"border with retained cursor and margin",
		"border with retained cursor and autocomplete",
	]) {
		it(`keeps the last body fragment once when a split reaches the editor (${shape})`, async () => {
			const retained = shape.startsWith("border with retained cursor");
			const maxBorder = shape.endsWith("margin") ? 11 : 12;
			const border = shape.startsWith("border");
			const swap = shape === "border after header swap";
			let compact = swap || retained || shape === "border after suffix growth";
			const history = swap ? ["shell", "H"] : ["shell"];
			class Host extends VirtualTerminal {
				override readonly resizeReflow = retained ? ("except-cursor" as const) : ("all" as const);
			}
			const term = new Host(12, border ? 5 : 3, { isProcessTerminal: true, reflowCursorLine: !retained });
			const tui = new TUI(term, undefined, { widthSettleMs: 5 });
			const chat = new Container();
			const text = border
				? ["A1234567", "B", "C", "D", "E", "F"]
				: ["A", "B", shape === "short" ? "C" : "C123456789"];
			chat.addChild({
				render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
				invalidate() {},
			});
			const footer = {
				render: (columns: number) => {
					const width = Math.min(columns, maxBorder);
					return compact
						? [`${CURSOR_MARKER}edit`, "=".repeat(width)]
						: border
							? [
									"-".repeat(width),
									shape.endsWith("autocomplete") ? "edit" : `${CURSOR_MARKER}edit`,
									"=".repeat(width),
								]
							: ["1", "2", `${CURSOR_MARKER}3`];
				},
				invalidate() {},
			};
			if (swap) tui.addChild({ render: () => (compact ? ["H"] : []), invalidate() {} });
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			const buffer = () => term.getScrollBuffer().map(row => row.trimEnd());
			try {
				term.write("shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				if (compact) {
					compact = false;
					tui.requestRender();
					await term.waitForRender();
					expect(buffer()).toEqual([...history, ...text, "-".repeat(maxBorder), "edit", "=".repeat(maxBorder)]);
				}
				term.resize(8, border ? 6 : 4);
				await term.waitForRender();
				await term.waitForRender();
				const body = shape === "wrapped" ? ["A", "B", "C1234567", "89"] : text.slice();
				let pinned = border ? ["--------", "edit", "========"] : ["1", "2", "3"];
				// Wrapped borders push the entire old body into history. A bottom
				// cursor instead pulls the final physical fragment into view.
				expect(buffer()).toEqual([...history, ...body, ...(border ? ["", "", ""] : []), ...pinned]);
				if (border) {
					// The first archived row now wraps too, moving the end of the mask.
					term.resize(7, 6);
					await term.waitForRender();
					await term.waitForRender();
					body.splice(0, 1, "A123456", "7");
					pinned = ["-------", "edit", "======="];
					expect(buffer()).toEqual([...history, ...body, "", "", "", "", "", ...pinned]);
					if (shape === "border after suffix growth") {
						compact = true;
						tui.requestRender();
						await term.waitForRender();
						expect(buffer()).toEqual([...history, ...body, "", "", "", "", "", "", "edit", "======="]);
						compact = false;
						tui.requestRender();
						await term.waitForRender();
					}
				}
				text.push("reply");
				tui.setViewportOutputSource({ identity: "chat", revision: 2n });
				await term.waitForRender();
				expect(buffer()).toEqual([...history, ...body, ...(border ? ["", "", "", ""] : []), "reply", ...pinned]);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [cursor, mask, size, clip, shrinkFirst = false] of [
		["editor", false, 28, false],
		["retained border", false, 28, false],
		["retained border", false, 28, false, true],
		["retained border", false, 39, false, true],
		["bottom", false, 14, false],
		["psmux", false, 14, true],
		["psmux", true, 64, true],
		["bottom", true, 39, false],
		["bottom", true, 64, false],
		["editor", true, 28, true],
	] as const) {
		it(`keeps a 32×12 → 20×16 split intact (${cursor}, ${size} columns, mask=${mask}, clip=${clip}, shrinkFirst=${shrinkFirst})`, async () => {
			class Host extends VirtualTerminal {
				override readonly resizeReflow: VirtualTerminal["resizeReflow"] =
					cursor === "psmux" ? undefined : clip ? "clip" : "except-cursor";
				readonly resizeAnchor: "top" | "bottom" | undefined =
					cursor === "psmux" ? "top" : cursor === "retained border" ? "bottom" : undefined;
			}
			const term = new Host(32, 12, { isProcessTerminal: true, windowsMode: clip });
			const tui = new TUI(term, undefined, { widthSettleMs: 5 });
			const chat = new Container();
			const text = rows("row", 40).map((row, i) => row.padEnd(size, String.fromCharCode(65 + (i % 26))));
			let busy: boolean = mask;
			const footer = {
				render: () => [
					...(busy ? ["working", "cancel"] : []),
					...(cursor === "bottom" || cursor === "psmux"
						? ["editor", `${CURSOR_MARKER}border`]
						: [`${CURSOR_MARKER}editor`, "border"]),
				],
				invalidate() {},
			};
			chat.addChild({
				render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
				invalidate() {},
			});
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			const check = () => {
				// The old archive and new viewport can split a row at different cells.
				const buffer = term.getScrollBuffer().map(row => row.trimEnd());
				expect(buffer.join("")).toBe(["prior-shell", ...text, "editor", "border"].join(""));
				expect(buffer.slice(-3)).toEqual([expect.stringMatching(/\S/), "editor", "border"]);
				if (size === 14) {
					// Only the mask between the archive and row 30 can be empty.
					const maskRows = buffer.length - text.length - 3;
					expect(buffer).toEqual([
						"prior-shell",
						...text.slice(0, 30),
						...Array(maskRows).fill(""),
						...text.slice(30),
						"editor",
						"border",
					]);
				} else if (size === 28) {
					const tail = text
						.slice(36)
						.flatMap(line =>
							term.columns === 20 && line.length > 20 ? [line.slice(0, 20), line.slice(20)] : [line],
						);
					expect(buffer.slice(-tail.length - 2)).toEqual([...tail, "editor", "border"]);
				}
			};
			try {
				term.write("prior-shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				if (busy) {
					busy = false;
					tui.requestRender();
					await term.waitForRender();
				}
				if (shrinkFirst) {
					for (const height of [11, 10, 12]) {
						// Herdr retains the border on shrink even with no existing mask.
						if (height < term.rows) {
							term.write(`\x1b[${term.rows};1H`);
							await term.flush();
						}
						term.resize(32, height);
						await term.waitForRender();
						check();
					}
				}
				term.resize(20, 16);
				await term.waitForRender();
				await term.waitForRender();
				check();
				text.push("follow-up");
				tui.setViewportOutputSource({ identity: "chat", revision: 2n });
				await term.waitForRender();
				check();
				if (term.resizeAnchor === "top") {
					// psmux drops the bottom on shrink. Park xterm above the cut
					// and discard those cells so it doesn't archive the top instead.
					term.write("\x1b[13;1H\x1b[J\x1b[H");
					await term.flush();
				} else if (term.resizeAnchor === "bottom") {
					// Model a pane that preserves the line under the IME caret.
					term.write("\x1b[16;1H");
					await term.flush();
				}
				term.resize(32, 12);
				await term.waitForRender();
				await term.waitForRender();
				check();
			} finally {
				tui.stop();
			}
		});
	}

	for (const change of ["shorter", "taller", "wrapped", "replaced", "header"] as const) {
		it(`preserves the body after a ${change} editor handoff and a later reply`, async () => {
			const term = new VirtualTerminal(40, 12, { isProcessTerminal: true });
			const tui = new TUI(term);
			tui.setClearOnShrink(false);
			const chat = new Container();
			const text = rows("row", 40).map(line => (change === "taller" ? line.padEnd(40, "x") : line));
			let header = ["welcome", "session", "help"];
			let editor = change === "wrapped" || change === "replaced" ? "z".repeat(40) : "editor";
			let busy = change === "shorter";
			const wrap = (line: string, width: number) => Bun.wrapAnsi(line, width, { hard: true }).split("\n");
			const footer = {
				render: (width: number) => [...(busy ? ["working", "cancel"] : []), "status", ...wrap(editor, width)],
				invalidate() {},
			};
			chat.addChild({ render: width => text.flatMap(line => wrap(line, width)), invalidate() {} });
			tui.addChild({ render: () => header, invalidate() {} });
			tui.addChild(chat);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			const check = () => {
				const buffer = term.getScrollBuffer().map(line => line.trimEnd());
				expect(buffer[0]).toBe("prior-shell");
				expect(buffer.filter(line => /^(row-|xx|reply)/.test(line)).join("")).toBe(text.join(""));
				expect(visible(term).slice(-footer.render(term.columns).length)).toEqual(footer.render(term.columns));
			};
			try {
				term.write("prior-shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				busy = change === "taller";
				if (change === "header") header = ["welcome"];
				tui.requestRender();
				await term.waitForRender();
				for (const width of [20, 40]) {
					tui.suspend();
					term.write("> ");
					await term.flush();
					term.resize(width, width === 20 ? 11 : 12);
					if (change === "replaced" && width === 20) {
						text.push("reply-during");
						tui.setViewportOutputSource({ identity: "chat", revision: 2n });
					}
					if (change !== "wrapped") editor = "editor-draft";
					tui.start();
					await term.waitForRender();
					check();
					editor = "editor";
					tui.requestRender();
					await term.waitForRender();
					check();
				}
				text.push(...rows("reply", 10));
				tui.setViewportOutputSource({ identity: "chat", revision: 3n });
				await term.waitForRender();
				check();
			} finally {
				tui.stop();
			}
		});
	}

	for (const profile of ["all", "except-cursor", "clip"] as const) {
		it(`follows a tool completed during a manual handoff while still narrow (${profile})`, async () => {
			class Host extends VirtualTerminal {
				override readonly resizeReflow = profile === "clip" ? undefined : profile;
			}
			const term = new Host(40, 8, {
				isProcessTerminal: true,
				reflowCursorLine: profile === "all",
				windowsMode: profile === "clip",
			});
			const tui = new TUI(term);
			const body = new Container();
			const text = rows("row", 24).map(line => line.padEnd(40, "x"));
			let done = false;
			body.addChild({
				render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
				invalidate() {},
			});
			body.addChild({
				render: () => [done ? "result" : "pending"],
				isTranscriptSettled: () => done,
				invalidate() {},
			});
			const footer = { render: () => ["status", "editor"], invalidate() {} };
			tui.addChild(body);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(body);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			try {
				term.write("prior-shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				expect(tui.scrollViewportPages(-1)).toBe(true);
				await term.flush();
				for (const width of [20, 40]) {
					tui.suspend();
					term.write("> ");
					await term.flush();
					expect(visible(term).filter(line => line.startsWith(">"))).toEqual([">"]);
					term.resize(width, 8);
					done = true;
					tui.setViewportOutputSource({ identity: "chat", revision: BigInt(width) });
					tui.start();
					await term.waitForRender();
					if (width === 20) {
						expect(tui.followLiveViewport()).toBe(true);
						await term.flush();
					}
					expect(
						term
							.getScrollBuffer()
							.map(line => line.trimEnd())
							.join(""),
					).toBe(["prior-shell", ...text, "result", "status", "editor"].join(""));
				}
			} finally {
				tui.stop();
			}
		});
	}

	for (const [profile, paging, height, narrow] of [
		["all", "reading", 10, 40],
		["except-cursor", "reading", 12, 60],
		["unknown", "reading", 16, 40],
		["clip", "reading", 9, 40],
		["all", "reading", 6, 17],
		["all", "followed", 10, 20],
		["except-cursor", "reading", 10, 17],
		["except-cursor", "live", 10, 20],
		["unknown", "live", 6, 20],
		["unknown", "reading", 10, 17],
		["clip", "reading", 6, 17],
		["clip", "live", 10, 17],
	] as const) {
		it(`resumes a ${paging} page after 40×8 → ${narrow}×${height} → 40×8 (${profile})`, async () => {
			class Host extends VirtualTerminal {
				override readonly resizeReflow = profile === "all" || profile === "except-cursor" ? profile : undefined;
			}
			const term = new Host(40, 8, {
				isProcessTerminal: true,
				reflowCursorLine: profile === "all",
				windowsMode: profile === "clip",
			});
			const tui = new TUI(term, undefined, { widthSettleMs: 10 });
			const body = new Container();
			const text = rows("row", 24).map(line => `${line}:`.padEnd(40, "x"));
			body.addChild({
				render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
				invalidate() {},
			});
			const footer = { render: () => ["status", "editor"], invalidate() {} };
			tui.addChild(body);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(body);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			const check = () =>
				expect(
					term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.join(""),
				).toBe(["prior-shell", ...text, "status", "editor"].join(""));
			try {
				term.write("prior-shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				if (paging !== "live") {
					expect(tui.scrollViewportPages(-1)).toBe(true);
					await term.flush();
					if (paging === "followed") expect(tui.followLiveViewport()).toBe(true);
				}
				const followWhileTall = narrow >= 40;
				for (const [cols, lines] of [
					[narrow, height],
					[40, 8],
				] as const) {
					tui.suspend();
					await term.flush();
					term.resize(cols, lines);
					if (!followWhileTall) text.push(`during-${cols}`);
					tui.setViewportOutputSource({ identity: "chat", revision: BigInt(text.length) });
					tui.start();
					await term.waitForRender();
					expect(tui.manualViewportActive).toBe(paging === "reading");
					expect(visible(term).some(line => line.includes("editor"))).toBe(true);
					if (followWhileTall) break;
				}
				if (paging === "reading") {
					expect(tui.followLiveViewport()).toBe(true);
					await term.waitForRender();
				}
				check();
				text.push("next");
				tui.setViewportOutputSource({ identity: "chat", revision: 99n });
				await term.waitForRender();
				check();
				expect(term.getWriteLog().join("")).not.toMatch(/\x1b\[(?:3J|\?1049h)/);
			} finally {
				tui.stop();
			}
		});
	}

	for (const [manual, resize, reflowCursorLine] of [
		[false, false, false],
		[true, false, false],
		[false, true, false],
		[true, true, true],
	] as const) {
		it(`preserves history on resume (paged: ${manual}, resize during suspend: ${resize}, full reflow: ${reflowCursorLine})`, async () => {
			class Host extends VirtualTerminal {
				override readonly resizeReflow = reflowCursorLine ? "all" : "except-cursor";
			}
			const term = new Host(40, 8, { isProcessTerminal: true, reflowCursorLine });
			const tui = new TUI(term, undefined, { widthSettleMs: 10 });
			const body = new Container();
			const text = rows("row", 24).map(line => `${line.padEnd(38, "x")}가`);
			body.addChild({
				render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
				invalidate() {},
			});
			const footer = { render: () => ["status", "editor"], invalidate() {} };
			tui.addChild(body);
			tui.addChild(footer);
			tui.setViewportAnchorComponent(body);
			tui.setBottomPinnedComponent(footer);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			const check = () =>
				expect(
					term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.join(""),
				).toBe(["prior-shell", ...text, "status", "editor"].join(""));
			try {
				term.write("prior-shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				if (manual) {
					expect(tui.scrollViewportPages(-1)).toBe(true);
					await term.flush();
				}
				for (const width of [17, 40]) {
					term.resize(width, 8);
					await term.waitForRender();
					await Bun.sleep(40);
				}
				if (manual) expect(tui.followLiveViewport()).toBe(true);
				await term.flush();
				check();
				for (const revision of [2n, 3n]) {
					tui.suspend();
					await term.flush();
					if (resize) {
						if (revision === 2n) term.resize(20, 6);
						else term.resize(40, 8);
					}
					if (revision === 3n) text.push("while suspended");
					tui.setViewportOutputSource({ identity: "chat", revision });
					tui.start();
					await term.waitForRender();
					check();
				}
				text.push("after resume");
				tui.setViewportOutputSource({ identity: "chat", revision: 4n });
				await term.waitForRender();
				check();
			} finally {
				tui.stop();
			}
		});
	}

	for (const [wide, narrow] of [
		[80, 79],
		[80, 40],
		[120, 60],
		[40, 17],
	]) {
		for (const mode of [
			"live",
			"manual",
			"Apple Terminal",
			"Apple Terminal with disabled markers",
			"psmux",
			"suspended psmux",
			"suspended shrink then live restore",
			"suspended shrink then live restore with cursor reflow",
		]) {
			it(`keeps full-width rows once across ${wide} → ${narrow} → ${wide} (${mode})`, async () => {
				const manual = mode === "manual";
				const suspendedShrink = mode.startsWith("suspended shrink");
				const psmux = mode === "suspended psmux" || mode === "psmux";
				const markers = mode.endsWith("disabled markers") ? { TMUX: "0", STY: "off" } : {};
				class ProfileTerminal extends VirtualTerminal {
					override readonly resizeReflow = appleTerminal(psmux ? psmuxMarkers : markers).resizeReflow;
				}
				const reflowCursorLine = mode.endsWith("with cursor reflow");
				const Host =
					psmux || mode.startsWith("Apple Terminal") || reflowCursorLine ? ProfileTerminal : VirtualTerminal;
				const term = new Host(wide, 24, { isProcessTerminal: true, windowsMode: psmux, reflowCursorLine });
				const tui = new TUI(term, undefined, { widthSettleMs: 10 });
				const body = new Container();
				const text = rows("row", 72).map(line => `${line}:`.padEnd(wide, "x"));
				body.addChild({
					render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
					invalidate() {},
				});
				const footer = ["status", "editor"];
				const pinned = { render: () => footer, invalidate() {} };
				tui.addChild(body);
				tui.addChild(pinned);
				tui.setViewportAnchorComponent(body);
				tui.setBottomPinnedComponent(pinned);
				tui.setViewportOutputSource({ identity: "chat", revision: 1n });
				const checkHistory = () => {
					const buffer = term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.join("");
					expect(buffer).toBe(["prior-shell", ...text, ...footer].join(""));
				};
				try {
					term.write("prior-shell\r\n");
					await term.flush();
					tui.start();
					await term.waitForRender();
					if (manual) {
						expect(tui.scrollViewportPages(-1)).toBe(true);
						await term.flush();
						expect(visible(term)).toEqual([...text.slice(29, 51), ...footer]);
					}
					for (const width of [narrow, wide]) {
						const suspended = mode === "suspended psmux" || (suspendedShrink && width === narrow);
						if (suspended) {
							tui.suspend();
							await term.flush();
						}
						term.resize(width, suspendedShrink && width === narrow ? 22 : 24);
						if (suspended) tui.start();
						await term.waitForRender();
						if (suspendedShrink && width === narrow) {
							// A no-op tick must not discard the retained wrap chain.
							tui.requestRender();
							await term.waitForRender();
						}
						await Bun.sleep(40);
						await term.flush();
						if (manual) {
							expect(visible(term).slice(-2)).toEqual(footer);
							expect(term.getScrollBuffer().slice(0, -24).join("")).toBe(
								`prior-shell${text.slice(0, 50).join("")}`,
							);
						} else if (psmux && width === narrow) {
							// The clipped suffixes are hidden, but no logical row can disappear.
							const buffer = term.getScrollBuffer().join("");
							expect(Array.from(buffer.matchAll(/row-\d+:/g), match => match[0])).toEqual(
								rows("row", 72).map(line => `${line}:`),
							);
							expect(visible(term).slice(-2)).toEqual(footer);
						} else checkHistory();
					}
					if (manual) {
						expect(tui.followLiveViewport()).toBe(true);
						await term.flush();
						checkHistory();
					}
					text.push("last reply");
					tui.setViewportOutputSource({ identity: "chat", revision: 2n });
					await term.waitForRender();
					checkHistory();
					expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
				} finally {
					tui.stop();
				}
			});
		}
	}

	for (const { position, live, wide } of [
		{ position: 0, live: false, wide: false },
		{ position: 1, live: false, wide: false },
		{ position: 0, live: true, wide: false },
		{ position: 0, live: false, wide: true },
	]) {
		it(`keeps a displaced row once at line ${position} (live: ${live}, wide glyph: ${wide})`, async () => {
			const term = new VirtualTerminal(158, 12, { isProcessTerminal: true });
			const tui = new TUI(term, undefined, { widthSettleMs: 10 });
			const body = new Container();
			const text = rows("line", live ? 9 : 10);
			text[position] = wide ? `${"a".repeat(69)}한${"b".repeat(29)}` : "a".repeat(70) + "b".repeat(30);
			let pending = live;
			body.addChild({
				render: width => text.flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n")),
				invalidate() {},
			});
			if (live)
				body.addChild({
					render: () => (pending ? ["running"] : []),
					isTranscriptSettled: () => !pending,
					invalidate() {},
				});
			const pinned = { render: () => ["status", "editor"], invalidate() {} };
			tui.addChild(body);
			tui.addChild(pinned);
			tui.setViewportAnchorComponent(body);
			tui.setBottomPinnedComponent(pinned);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			try {
				term.write("prior-shell\r\n");
				await term.flush();
				tui.start();
				await term.waitForRender();
				term.resize(70, 12);
				if (wide) text.push("coalesced");
				await term.waitForRender();
				await Bun.sleep(50);
				const all = () =>
					term
						.getScrollBuffer()
						.map(line => line.trimEnd())
						.filter(Boolean)
						.join("");
				expect(all()).toBe(["prior-shell", ...text, pending ? "running" : "", "status", "editor"].join(""));
				if (live) {
					pending = false;
					text.push("done");
					tui.requestRender();
					await term.waitForRender();
					expect(all()).toBe(["prior-shell", ...text, "status", "editor"].join(""));
				}
				// A second split can be wider or narrower than the already admitted fragment.
				for (const width of [158, 89, 158, 50, 158]) {
					term.resize(width, 12);
					await term.waitForRender();
					await Bun.sleep(50);
					expect(all()).toBe(["prior-shell", ...text, "status", "editor"].join(""));
				}
				text.push(...rows("next", 24));
				tui.setViewportOutputSource({ identity: "chat", revision: 2n });
				await term.waitForRender();
				expect(all()).toBe(["prior-shell", ...text, "status", "editor"].join(""));
				expect(term.getWriteLog().join("")).not.toContain("\x1b[3J");
			} finally {
				tui.stop();
			}
		});
	}

	it("keeps output once when Working, a multiline draft and a model picker resize the header", async () => {
		const term = new VirtualTerminal(52, 16, { isProcessTerminal: true });
		const tui = new TUI(term);
		const body = new Container();
		let busy = false;
		let editorRows = 1;
		let revision = 0n;
		const content = rows("history", 70);
		const editor = { render: () => ["status", ...rows("input", editorRows)], invalidate() {} };
		tui.addChild({ render: () => rows("header", 15 - editorRows - (busy ? 2 : 0)), invalidate() {} });
		body.addChild({ render: () => content.slice(), invalidate() {} });
		tui.addChild(body);
		tui.setViewportAnchorComponent(body);
		tui.addChild({ render: () => (busy ? ["", "Working"] : []), invalidate() {} });
		tui.addChild(editor);
		tui.setBottomPinnedComponent(editor);
		const record = () => tui.setViewportOutputSource({ identity: "chat", revision: revision++ });
		const paint = async () => {
			tui.requestRender();
			await term.waitForRender();
		};
		const assertBody = () => {
			const buffer = term.getScrollBuffer().map(line => line.trimEnd());
			expect(buffer.filter(line => /^(history|answer|error)-/.test(line))).toEqual(content);
			expect(term.getViewport().at(-3)?.trimEnd()).toBe(content.at(-1));
		};
		try {
			record();
			tui.start();
			await term.waitForRender();
			busy = true;
			content.push(...rows("error", 7));
			record();
			await paint();
			busy = false;
			await paint();
			assertBody();
			const before = term.getViewport();
			for (const count of [4, 12]) {
				editorRows = count;
				await paint();
				editorRows = 1;
				await paint();
				expect(term.getViewport()).toEqual(before);
				assertBody();
			}
			busy = true;
			content.push(...rows("answer", 35));
			record();
			await paint();
			busy = false;
			await paint();
			assertBody();
		} finally {
			tui.stop();
		}
	});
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
