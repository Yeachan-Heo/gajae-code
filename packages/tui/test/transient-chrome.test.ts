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

function cardLines(id: string, body: string[], width: number): string[] {
	const blockWidth = Math.max(1, width - 2);
	const inner = Math.max(1, blockWidth - 3);
	const left = "┌───";
	const label = ` ${id} `;
	const top = `${left}${label}${"─".repeat(Math.max(0, blockWidth - 4 - label.length - 1))}┐`;
	const rows = [
		top,
		...body.map(line => `│ ${line.padEnd(inner).slice(0, inner)}│`),
		`└${"─".repeat(Math.max(0, blockWidth - 2))}┘`,
	];
	return rows.map(row => ` \x1b[48;5;236m${row.padEnd(blockWidth).slice(0, blockWidth)}\x1b[49m `);
}

function makeCard(id: string, body: string[]) {
	return {
		moveToTranscriptTail() {},
		isTranscriptSettled: () => true,
		invalidate() {},
		render: (width: number, _height?: number) => cardLines(id, body, width),
	};
}

async function openCloseSelector(options: HostOptions, initialCards = 7) {
	const term = new Host(120, 24, options);
	const tui = new TUI(term, undefined, { widthSettleMs: 0 });
	const chat = new Container();
	const expectedMarkers: string[] = [];
	const appendCard = (index: number) => {
		const body = [`[card-${index}-a]`, `[card-${index}-b]`, `[card-${index}-c]`, `[card-${index}-d]`];
		expectedMarkers.push(...body);
		chat.addChild(makeCard(`card-${index}`, body));
	};
	for (let index = 0; index < initialCards; index++) appendCard(index);
	const editor = {
		height: 2,
		render: () => Array.from({ length: editor.height }, (_, i) => `[editor-${i}]`),
		invalidate() {},
	};
	const status = { render: () => ["[status]"], invalidate() {} };
	tui.addChild(chat);
	tui.addChild(status);
	tui.addChild(editor);
	tui.setViewportAnchorComponent(chat);
	tui.setBottomPinnedComponent(status);
	let revision = 0n;
	tui.setViewportOutputSource({ identity: "chat", revision });
	try {
		tui.start();
		await term.waitForRender();
		const before = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		editor.height = 19;
		tui.setTemporaryBottomChrome(true);
		tui.requestRender();
		await term.waitForRender();
		const opened = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(opened.length).toBe(before.length);
		if (initialCards > 2) expect(opened.filter(line => line.length === 0)).toEqual([]);

		tui.setTemporaryBottomChrome(false);
		editor.height = 2;
		tui.requestRender();
		await term.waitForRender();
		const closed = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(closed).toEqual(before);

		editor.height = 19;
		tui.setTemporaryBottomChrome(true);
		tui.requestRender();
		await term.waitForRender();
		for (let index = initialCards; index < initialCards + 3; index++) {
			appendCard(index);
			revision += 1n;
			tui.setViewportOutputSource({ identity: "chat", revision });
			tui.requestRender();
			await term.waitForRender();
		}
		const streamedOpen = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(streamedOpen.length).toBe((initialCards + 3) * 6 + 3);

		tui.setTemporaryBottomChrome(false);
		editor.height = 2;
		tui.requestRender();
		await term.waitForRender();
		const closedAfterStream = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		const expectedRowsAfterStream = (initialCards + 3) * 6 + 3;
		expect(closedAfterStream.length).toBe(expectedRowsAfterStream);
		expect(closedAfterStream.filter(line => line.length === 0)).toEqual([]);
		const markers = closedAfterStream
			.map(line => /\[card-\d+-[a-z]+\]/.exec(line)?.[0])
			.filter((value): value is string => value !== undefined);
		expect(markers).toEqual(expectedMarkers);

		for (let index = initialCards + 3; index < initialCards + 7; index++) {
			appendCard(index);
			revision += 1n;
			tui.setViewportOutputSource({ identity: "chat", revision });
			tui.requestRender();
			await term.waitForRender();
		}
		const afterMoreOutput = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expect(afterMoreOutput.length).toBe((initialCards + 7) * 6 + 3);
		expect(afterMoreOutput.filter(line => line.length === 0)).toEqual([]);
		const allMarkers = afterMoreOutput
			.map(line => /\[card-\d+-[a-z]+\]/.exec(line)?.[0])
			.filter((value): value is string => value !== undefined);
		expect(allMarkers).toEqual(expectedMarkers);
	} finally {
		tui.stop();
	}
}

async function verifyLastingGrowth(
	options: HostOptions,
	grow: (context: { todo: { height: number }; editor: { height: number } }) => void,
	shrink: (context: { todo: { height: number }; editor: { height: number } }) => void,
) {
	const term = new Host(120, 24, options);
	const tui = new TUI(term, undefined, { widthSettleMs: 0 });
	const chat = new Container();
	const expected: string[] = [];
	let revision = 0n;
	const appendCard = (index: number) => {
		const body = [`[c${index}-a]`, `[c${index}-b]`, `[c${index}-c]`, `[c${index}-d]`];
		expected.push(...body);
		chat.addChild(makeCard(`card-${index}`, body));
		revision += 1n;
		tui.setViewportOutputSource({ identity: "chat", revision });
	};
	for (let index = 0; index < 7; index++) appendCard(index);
	const todo = {
		height: 0,
		render: () => Array.from({ length: todo.height }, (_, i) => `[todo-${i}]`),
		invalidate() {},
	};
	const status = { render: () => ["[status]"], invalidate() {} };
	const editor = {
		height: 2,
		render: () => Array.from({ length: editor.height }, (_, i) => `[editor-${i}]`),
		invalidate() {},
	};
	tui.addChild(chat);
	tui.addChild(todo);
	tui.addChild(status);
	tui.addChild(editor);
	tui.setViewportAnchorComponent(chat);
	tui.setBottomPinnedComponent(status);
	tui.setViewportOutputSource({ identity: "chat", revision });
	const snapshot = () => {
		const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		const markers = lines
			.map(line => /\[c\d+-[a-d]\]/.exec(line)?.[0])
			.filter((value): value is string => value !== undefined);
		return { lines, markers };
	};
	const expectRows = (context: string, expectedLength?: number, checkNoBlanks = true) => {
		const { lines, markers } = snapshot();
		expect(`${context}:${markers.join(",")}`).toBe(`${context}:${expected.join(",")}`);
		if (checkNoBlanks) {
			const first = lines.findIndex(line => line.length > 0);
			const last = lines.findLastIndex(line => line.length > 0);
			expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
		}
		if (expectedLength !== undefined) expect(lines.length).toBe(expectedLength);
	};
	try {
		tui.start();
		await term.waitForRender();
		expectRows("initial", 45);

		grow({ todo, editor });
		tui.requestRender();
		await term.waitForRender();
		expectRows("grown", 51);

		appendCard(7);
		appendCard(8);
		await term.waitForRender();
		expectRows("streamed while grown", 63);

		shrink({ todo, editor });
		tui.requestRender();
		await term.waitForRender();
		expectRows("shrunk", 63, false);

		appendCard(9);
		appendCard(10);
		await term.waitForRender();
		expectRows("streamed after shrink", 69);

		editor.height = 12;
		tui.setTemporaryBottomChrome(true);
		tui.requestRender();
		await term.waitForRender();
		editor.height = 2;
		tui.setTemporaryBottomChrome(false);
		tui.requestRender();
		await term.waitForRender();
		expectRows("selector restored", 69);

		grow({ todo, editor });
		tui.requestRender();
		await term.waitForRender();
		expectRows("grown after selector", 75);

		appendCard(11);
		appendCard(12);
		await term.waitForRender();
		expectRows("streamed after selector", 87);
	} finally {
		tui.stop();
	}
}

describe("transient bottom chrome", () => {
	it("restores transcript rows without committing them for a temporary selector", async () => {
		await openCloseSelector({ reflow: "all", anchor: "bottom" });
	});
	it("keeps deferred rows single-copy across temporary selector close for tmux and plain hosts", async () => {
		await openCloseSelector({ reflow: "all" });
		await openCloseSelector({ reflow: undefined, reflowCursorLine: false });
	});
	it("handles a transcript shorter than the screen", async () => {
		await openCloseSelector({ reflow: "all", anchor: "bottom" }, 2);
		await openCloseSelector({ reflow: undefined, reflowCursorLine: false }, 2);
	});
	it("commits lasting todo growth normally before and after a temporary selector", async () => {
		for (const options of [
			{ reflow: "all" as const, anchor: "bottom" as const },
			{ reflow: undefined, reflowCursorLine: false },
		]) {
			await verifyLastingGrowth(
				options,
				context => {
					context.todo.height = 6;
				},
				context => {
					context.todo.height = 0;
				},
			);
		}
	});
	it("commits lasting composer growth normally before and after a temporary selector", async () => {
		await verifyLastingGrowth(
			{ reflow: "all" },
			context => {
				context.editor.height = 8;
			},
			context => {
				context.editor.height = 2;
			},
		);
	});
	it("keeps lasting todo growth while the selector is open from blocking later output", async () => {
		const term = new Host(120, 24, { reflow: "all", anchor: "bottom" });
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		const expected: string[] = [];
		let revision = 0n;
		const appendCard = (index: number) => {
			const body = [`[c${index}-a]`, `[c${index}-b]`, `[c${index}-c]`, `[c${index}-d]`];
			expected.push(...body);
			chat.addChild(makeCard(`card-${index}`, body));
			revision += 1n;
			tui.setViewportOutputSource({ identity: "chat", revision });
		};
		for (let index = 0; index < 7; index++) appendCard(index);
		const todo = {
			height: 0,
			render: () => Array.from({ length: todo.height }, (_, i) => `[todo-${i}]`),
			invalidate() {},
		};
		const status = { render: () => ["[status]"], invalidate() {} };
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, i) => `[editor-${i}]`),
			invalidate() {},
		};
		tui.addChild(chat);
		tui.addChild(todo);
		tui.addChild(status);
		tui.addChild(editor);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(status);
		tui.setViewportOutputSource({ identity: "chat", revision });
		try {
			tui.start();
			await term.waitForRender();
			editor.height = 12;
			tui.setTemporaryBottomChrome(true);
			tui.requestRender();
			await term.waitForRender();
			todo.height = 4;
			tui.requestRender();
			await term.waitForRender();
			appendCard(7);
			await term.waitForRender();
			editor.height = 2;
			tui.setTemporaryBottomChrome(false);
			tui.requestRender();
			await term.waitForRender();
			appendCard(8);
			await term.waitForRender();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const markers = lines
				.map(line => /\[c\d+-[a-d]\]/.exec(line)?.[0])
				.filter((value): value is string => value !== undefined);
			expect(markers).toEqual(expected);
			const first = lines.findIndex(line => line.length > 0);
			const last = lines.findLastIndex(line => line.length > 0);
			expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
			expect(lines.filter(line => line.startsWith("[todo-"))).toEqual([
				"[todo-0]",
				"[todo-1]",
				"[todo-2]",
				"[todo-3]",
			]);
		} finally {
			tui.stop();
		}
	});
	it("restores rows when an editor-declared temporary suffix closes", async () => {
		const term = new Host(120, 24, { reflow: "all", anchor: "bottom" });
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		const expected: string[] = [];
		let revision = 0n;
		const appendCard = (index: number) => {
			const body = [`[c${index}-a]`, `[c${index}-b]`, `[c${index}-c]`, `[c${index}-d]`];
			expected.push(...body);
			chat.addChild(makeCard(`card-${index}`, body));
			revision += 1n;
			tui.setViewportOutputSource({ identity: "chat", revision });
		};
		for (let index = 0; index < 7; index++) appendCard(index);
		const editor = {
			height: 2,
			expanded: false,
			render: () => Array.from({ length: editor.height }, (_, i) => `[editor-${i}]`),
			invalidate() {},
			isTemporaryBottomChromeActive: () => editor.expanded,
		};
		const status = { render: () => ["[status]"], invalidate() {} };
		tui.addChild(chat);
		tui.addChild(status);
		tui.addChild(editor);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(status);
		tui.setViewportOutputSource({ identity: "chat", revision });
		try {
			tui.start();
			await term.waitForRender();
			editor.expanded = true;
			editor.height = 8;
			tui.requestRender();
			await term.waitForRender();
			appendCard(7);
			tui.requestRender();
			await term.waitForRender();
			editor.expanded = false;
			editor.height = 2;
			tui.requestRender();
			await term.waitForRender();
			appendCard(8);
			tui.requestRender();
			await term.waitForRender();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const markers = lines
				.map(line => /\[c\d+-[a-d]\]/.exec(line)?.[0])
				.filter((value): value is string => value !== undefined);
			expect(markers).toEqual(expected);
			const first = lines.findIndex(line => line.length > 0);
			const last = lines.findLastIndex(line => line.length > 0);
			expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
		} finally {
			tui.stop();
		}
	});
	it("keeps transcript rows deferred across an overlay component", async () => {
		const term = new Host(120, 24, { reflow: "all", anchor: "bottom" });
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		for (let index = 0; index < 7; index++) {
			chat.addChild(makeCard(`card-${index}`, [`[c${index}-a]`, `[c${index}-b]`, `[c${index}-c]`, `[c${index}-d]`]));
		}
		const status = { render: () => ["[status]"], invalidate() {} };
		const editor = { render: () => ["[editor]"], invalidate() {} };
		tui.addChild(chat);
		tui.addChild(status);
		tui.addChild(editor);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(status);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			tui.start();
			await term.waitForRender();
			const before = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const overlay = {
				invalidate() {},
				render: () => Array.from({ length: 20 }, (_, i) => `[overlay-${i}]`),
			};
			const handle = tui.showOverlay(overlay);
			await term.waitForRender();
			expect(term.getScrollBuffer().length).toBe(before.length);
			handle.hide();
			await term.waitForRender();
			const closed = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			expect(closed).toEqual(before);
		} finally {
			tui.stop();
		}
	});
});

describe("temporary bottom chrome live preview admission", () => {
	for (const backed of [true, false] as const) {
		it(`does not commit mutable preview rows while chrome is open (backed=${backed})`, async () => {
			const term = new Host(120, 24, { reflow: undefined, reflowCursorLine: false });
			const tui = new TUI(term, undefined, { widthSettleMs: 0 });
			const chat = new Container();
			const expectedCards: string[] = [];
			for (let index = 0; index < 7; index++) {
				const markers = ["a", "b", "c", "d"].map(suffix => `[card-${index}-${suffix}]`);
				expectedCards.push(...markers);
				chat.addChild({
					moveToTranscriptTail() {},
					isTranscriptSettled: () => true,
					invalidate() {},
					render: () => [`card-${index}-top`, ...markers, `card-${index}-bot`],
				});
			}
			const todo = {
				height: 19,
				render: () => Array.from({ length: todo.height }, (_, index) => `[todo-${index}]`),
				invalidate() {},
			};
			const status = { render: () => ["[status]"], invalidate() {} };
			const editor = {
				height: 2,
				render: () => Array.from({ length: editor.height }, (_, index) => `[editor-${index}]`),
				invalidate() {},
			};
			let liveStatus = "[live-running-1]";
			let liveSettled = false;
			const liveRows = () => [liveStatus, "[live-2]", "[live-3]", "[live-4]"];
			const live = {
				moveToTranscriptTail() {},
				isTranscriptSettled: () => liveSettled,
				invalidate() {},
				...(backed ? { renderTranscriptStatus: () => liveRows() } : {}),
				render: () => liveRows(),
			};
			tui.addChild(chat);
			tui.addChild(todo);
			tui.addChild(status);
			tui.addChild(editor);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(status);
			tui.setViewportOutputSource({ identity: "chat", revision: 0n });
			try {
				tui.start();
				await term.waitForRender();
				editor.height = 19;
				tui.setTemporaryBottomChrome(true);
				tui.requestRender();
				await term.waitForRender();
				// Append a live tool while the selector remains open.
				chat.addChild(live);
				tui.setViewportOutputSource({ identity: "chat", revision: 1n });
				tui.requestRender();
				await term.waitForRender();
				// Repaint the mutable preview row.
				liveStatus = "[live-running-2]";
				tui.setViewportOutputSource({ identity: "chat", revision: 2n });
				tui.requestRender();
				await term.waitForRender();
				// Settle and close the selector.
				liveSettled = true;
				editor.height = 2;
				tui.setTemporaryBottomChrome(false);
				tui.setViewportOutputSource({ identity: "chat", revision: 3n });
				tui.requestRender();
				await term.waitForRender();
				const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
				expect(lines.filter(line => line === "[live-running-1]")).toEqual([]);
				expect(lines.filter(line => line === "[live-running-2]")).toHaveLength(1);
				const cardMarkers = lines
					.map(line => /\[card-\d+-[a-z]+\]/.exec(line)?.[0])
					.filter((value): value is string => value !== undefined);
				expect(cardMarkers).toEqual(expectedCards);
				const first = lines.findIndex(line => line.length > 0);
				const last = lines.findLastIndex(line => line.length > 0);
				expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
			} finally {
				tui.stop();
			}
		});
	}
});
