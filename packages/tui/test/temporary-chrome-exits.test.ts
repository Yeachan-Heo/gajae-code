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

const HERDR: HostOptions = { reflow: "all", anchor: "bottom" };
const TMUX: HostOptions = { reflow: "all" };
const PLAIN: HostOptions = { reflow: undefined, reflowCursorLine: false };

interface ExitContext {
	term: Host;
	tui: TUI;
	editor: { height: number };
	expected: string[];
	streaming: boolean;
	append: (count: number) => Promise<void>;
	addCard: (prefix: string, index: number) => void;
	resetTranscript: (prefix: string, count: number) => Promise<void>;
	setRevision: (revision: bigint) => void;
	getRevision: () => bigint;
}

interface ExitCase {
	name: string;
	action: (context: ExitContext) => Promise<void>;
	skipPostAppend?: boolean;
}

function extractMarkers(lines: string[]): string[] {
	return lines.map(line => /\[(?:b|s2)-\d+\]/.exec(line)?.[0]).filter((value): value is string => value !== undefined);
}

function expectMarkersOnceInOrder(lines: string[], expected: string[]): void {
	expect(extractMarkers(lines)).toEqual(expected);
	const first = lines.findIndex(line => line.length > 0);
	const last = lines.findLastIndex(line => line.length > 0);
	expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
}

async function runExitCase(options: HostOptions, exitCase: ExitCase, streaming: boolean): Promise<void> {
	const term = new Host(120, 24, options);
	const tui = new TUI(term, undefined, { widthSettleMs: 0 });
	const chat = new Container();
	const expected: string[] = [];
	let revision = 0n;
	let identity = "s1";
	let nextIndex = 10;
	const addCard = (prefix: string, index: number) => {
		const marker = `[${prefix}-${index}]`;
		expected.push(marker);
		chat.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => [`${prefix}-top-${index}`, marker, `${prefix}-bot-${index}`],
		});
	};
	for (let index = 0; index < 10; index++) addCard("b", index);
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
	tui.setViewportOutputSource({ identity, revision });
	const append = async (count: number) => {
		for (let i = 0; i < count; i++) addCard("b", nextIndex++);
		revision += 1n;
		tui.setViewportOutputSource({ identity, revision });
		tui.requestRender();
		await term.waitForRender();
	};
	const resetTranscript = async (prefix: string, count: number) => {
		tui.resetViewportAnchorIntent();
		chat.clear();
		expected.length = 0;
		for (let index = 0; index < count; index++) addCard(prefix, index);
		identity = "s2";
		revision += 1n;
		tui.setViewportOutputSource({ identity, revision });
		tui.requestRender();
		await term.waitForRender();
	};
	const context: ExitContext = {
		term,
		tui,
		editor,
		expected,
		streaming,
		append,
		addCard,
		resetTranscript,
		setRevision: value => {
			revision = value;
		},
		getRevision: () => revision,
	};
	try {
		tui.start();
		await term.waitForRender();
		editor.height = 19;
		tui.setTemporaryBottomChrome(true);
		tui.requestRender();
		await term.waitForRender();
		if (streaming) await append(1);
		await exitCase.action(context);
		if (!tui.isRunning) {
			await term.flush();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			expectMarkersOnceInOrder(lines, expected);
			return;
		}
		if (!exitCase.skipPostAppend) await append(2);
		tui.setTemporaryBottomChrome(false);
		editor.height = 2;
		tui.requestRender();
		await term.waitForRender();
		if (exitCase.name === "manual-scroll") {
			tui.followLiveViewport();
			tui.requestRender();
			await term.waitForRender();
		}
		const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
		expectMarkersOnceInOrder(lines, expected);
	} finally {
		if (tui.isRunning) tui.stop();
	}
}

const exitCases: ExitCase[] = [
	{
		name: "width",
		action: async ({ term }) => {
			term.resize(90, 24);
			await term.waitForRender();
		},
	},
	{
		name: "height",
		action: async ({ term }) => {
			term.resize(120, 36);
			await term.waitForRender();
		},
	},
	{
		name: "height-no-output",
		action: async ({ term }) => {
			term.resize(120, 36);
			await term.waitForRender();
		},
		skipPostAppend: true,
	},
	{
		name: "manual-scroll",
		action: async ({ tui, term }) => {
			tui.scrollViewportPages(-1);
			tui.requestRender();
			await term.waitForRender();
		},
	},
	{
		name: "overlay",
		action: async ({ tui, term }) => {
			const handle = tui.showOverlay({
				invalidate() {},
				render: () => Array.from({ length: 20 }, (_, i) => `[overlay-${i}]`),
			});
			await term.waitForRender();
			handle.hide();
			tui.requestRender();
			await term.waitForRender();
		},
	},
	{
		name: "session-switch",
		action: async ({ resetTranscript }) => {
			await resetTranscript("s2", 3);
		},
	},
	{
		name: "suspend-resume",
		action: async ({ tui, term }) => {
			tui.suspend();
			await term.flush();
			tui.start();
			await term.waitForRender();
		},
	},
	{
		name: "stop",
		action: async ({ tui }) => {
			tui.stop();
		},
		skipPostAppend: true,
	},
	{
		name: "close-then-stop",
		action: async ({ tui, editor }) => {
			editor.height = 2;
			tui.setTemporaryBottomChrome(false);
			tui.stop();
		},
		skipPostAppend: true,
	},
	{
		name: "ctrl-c",
		action: async ({ tui, term }) => {
			const input = {
				focused: false,
				invalidate() {},
				render: () => [],
				handleInput(data: string) {
					if (data === "\x03") tui.stop();
				},
			};
			tui.setFocus(input);
			term.sendInput("\x03");
			await term.flush();
		},
		skipPostAppend: true,
	},
];

describe("temporary bottom chrome exits", () => {
	for (const exitCase of exitCases) {
		it(`preserves rows across ${exitCase.name} while selector is idle`, async () => {
			await runExitCase(HERDR, exitCase, false);
		});
		it(`preserves rows across ${exitCase.name} while output is streaming`, async () => {
			await runExitCase(HERDR, exitCase, true);
		});
	}

	it("preserves rows across width and height changes on tmux and plain hosts", async () => {
		for (const options of [TMUX, PLAIN]) {
			for (const name of ["width", "height"] as const) {
				const exitCase = exitCases.find(candidate => candidate.name === name)!;
				await runExitCase(options, exitCase, false);
				await runExitCase(options, exitCase, true);
			}
		}
	});
});

describe("temporary bottom chrome activation on unstable frames", () => {
	it("preserves rows when opened and closed during live output without history pull", async () => {
		const term = new Host(120, 24, PLAIN);
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		const expected: string[] = [];
		for (let index = 0; index < 7; index++) {
			const marker = `[b-${index}]`;
			expected.push(marker);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => [`b-top-${index}`, marker, `b-bot-${index}`],
			});
		}
		let liveStatus = "[live-running]";
		const live = {
			moveToTranscriptTail() {},
			isTranscriptSettled: () => false,
			invalidate() {},
			render: () => ["live-top", liveStatus, "live-bot"],
		};
		const status = { render: () => ["[status]"], invalidate() {} };
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, index) => `[editor-${index}]`),
			invalidate() {},
		};
		tui.addChild(chat);
		tui.addChild(live);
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
			liveStatus = "[live-running-2]";
			tui.requestRender();
			await term.waitForRender();
			// Close while the live output is still unsettled.
			editor.height = 2;
			tui.setTemporaryBottomChrome(false);
			liveStatus = "[live-running-3]";
			tui.requestRender();
			await term.waitForRender();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			expect(lines.filter(line => line === "[live-running-3]")).toHaveLength(1);
			expect(lines.filter(line => line.startsWith("[live-running"))).toEqual(["[live-running-3]"]);
			expect(
				lines.map(line => /\[b-\d+\]/.exec(line)?.[0]).filter((value): value is string => value !== undefined),
			).toEqual(expected);
			const first = lines.findIndex(line => line.length > 0);
			const last = lines.findLastIndex(line => line.length > 0);
			expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
			expect(lines.filter(line => line === "b-top-6")).toHaveLength(1);
			expect(lines.filter(line => line === "b-bot-6")).toHaveLength(1);
		} finally {
			tui.stop();
		}
	});

	it("preserves rows when opened and closed across resize without history pull", async () => {
		const term = new Host(120, 24, PLAIN);
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		for (let index = 0; index < 7; index++) {
			const lines = Array.from({ length: 5 }, (_, row) => `[r${index}-${row}]`);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => lines,
			});
		}
		const status = { render: () => ["[status]"], invalidate() {} };
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, index) => `[editor-${index}]`),
			invalidate() {},
		};
		tui.addChild(chat);
		tui.addChild(status);
		tui.addChild(editor);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(status);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			tui.start();
			await term.waitForRender();
			term.resize(90, 24);
			editor.height = 19;
			tui.setTemporaryBottomChrome(true);
			tui.requestRender();
			await term.waitForRender();
			editor.height = 2;
			tui.setTemporaryBottomChrome(false);
			tui.requestRender();
			await term.waitForRender();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			for (let index = 0; index < 7; index++) {
				expect(lines.filter(line => line === `[r${index}-0]`)).toHaveLength(1);
				expect(lines.filter(line => line === `[r${index}-4]`)).toHaveLength(1);
			}
			const first = lines.findIndex(line => line.length > 0);
			const last = lines.findLastIndex(line => line.length > 0);
			expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
			expect(lines.slice(-3)).toEqual(["[status]", "[editor-0]", "[editor-1]"]);
		} finally {
			tui.stop();
		}
	});
});

describe("temporary bottom chrome exit with a compensating header height change", () => {
	it.each([
		["grows as the chrome tail shrinks", 14],
		["shrinks further", 2],
	] as const)("preserves transcript rows when the header %s", async (_, closedHeaderHeight) => {
		const term = new Host(120, 24, HERDR);
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		let headerHeight = 14;
		const header = {
			invalidate() {},
			render: () => Array.from({ length: headerHeight }, (_, index) => `[header-${index}]`),
		};
		const chat = new Container();
		const expected: string[] = [];
		const addRow = (index: number) => {
			const marker = `[b-${index}]`;
			expected.push(marker);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => [`b-top-${index}`, marker, `b-bot-${index}`],
			});
		};
		const status = { render: () => ["[status]"], invalidate() {} };
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, index) => `[editor-${index}]`),
			invalidate() {},
		};
		tui.addChild(header);
		tui.addChild(chat);
		tui.addChild(status);
		tui.addChild(editor);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(status);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			tui.start();
			await term.waitForRender();
			// Opening the selector reserves bottom rows and shrinks the header,
			// while the transcript fills in behind it.
			headerHeight = 4;
			editor.height = 14;
			tui.setTemporaryBottomChrome(true);
			tui.requestRender();
			await term.waitForRender();
			for (let index = 0; index < 12; index++) addRow(index);
			tui.setViewportOutputSource({ identity: "chat", revision: 1n });
			tui.requestRender();
			await term.waitForRender();
			await term.waitForRender();
			// At 14 rows the header growth cancels the chrome tail shrink, so the
			// frame length stays unchanged.
			headerHeight = closedHeaderHeight;
			editor.height = 4;
			tui.setTemporaryBottomChrome(false);
			tui.requestRender();
			await term.waitForRender();
			await term.waitForRender();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			expectMarkersOnceInOrder(lines, expected);
		} finally {
			tui.stop();
		}
	});
});

describe("temporary bottom chrome stop with an unsettled child preview", () => {
	it("does not commit live preview rows when stop flushes a tall pinned suffix", async () => {
		const term = new Host(120, 24, HERDR);
		const tui = new TUI(term, undefined, { widthSettleMs: 0 });
		const chat = new Container();
		for (let index = 0; index < 10; index++) {
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => [`b-top-${index}`, `[b-${index}]`, `b-bot-${index}`],
			});
		}
		const live = {
			moveToTranscriptTail() {},
			isTranscriptSettled: () => false,
			invalidate() {},
			render: () => Array.from({ length: 6 }, (_, index) => `preview-${index}`),
		};
		const status = { render: () => ["[status]"], invalidate() {} };
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, index) => `[editor-${index}]`),
			invalidate() {},
		};
		tui.addChild(chat);
		tui.addChild(live);
		tui.addChild(status);
		tui.addChild(editor);
		tui.setViewportAnchorComponent(chat);
		tui.setBottomPinnedComponent(status);
		tui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			tui.start();
			await term.waitForRender();
			editor.height = 24;
			tui.setTemporaryBottomChrome(true);
			tui.requestRender();
			await term.waitForRender();
			await term.waitForRender();
			tui.stop();
			await term.flush();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			expect(lines.filter(line => line.startsWith("preview-"))).toEqual([]);
		} finally {
			if (tui.isRunning) tui.stop();
		}
	});
});

describe("temporary bottom chrome coalesced activation", () => {
	it("preserves rows when a transcript revision and selector mount share one frame", async () => {
		for (const options of [HERDR, TMUX, PLAIN]) {
			const term = new Host(120, 24, options);
			const tui = new TUI(term, undefined, { widthSettleMs: 0 });
			const chat = new Container();
			const expected: string[] = [];
			let revision = 0n;
			const addCard = (prefix: string, index: number) => {
				const marker = `[${prefix}-${index}]`;
				expected.push(marker);
				chat.addChild({
					moveToTranscriptTail() {},
					isTranscriptSettled: () => true,
					invalidate() {},
					render: () => [`${prefix}-top-${index}`, marker, `${prefix}-bot-${index}`],
				});
			};
			for (let index = 0; index < 7; index++) addCard("b", index);
			const status = { render: () => ["[status]"], invalidate() {} };
			const editor = {
				height: 2,
				render: () => Array.from({ length: editor.height }, (_, index) => `[editor-${index}]`),
				invalidate() {},
			};
			tui.addChild(chat);
			tui.addChild(status);
			tui.addChild(editor);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(status);
			tui.setViewportOutputSource({ identity: "chat", revision });
			try {
				tui.start();
				await term.waitForRender();
				// Coalesce a semantic transcript revision with selector mounting before
				// the queued frame paints, so the source is still pending on mount.
				addCard("b", 10);
				revision += 1n;
				tui.setViewportOutputSource({ identity: "chat", revision });
				editor.height = 12;
				tui.setTemporaryBottomChrome(true);
				tui.requestRender();
				await term.waitForRender();
				// Multiline growth while the selector remains open.
				editor.height = 19;
				tui.requestRender();
				await term.waitForRender();
				editor.height = 2;
				tui.setTemporaryBottomChrome(false);
				tui.requestRender();
				await term.waitForRender();
				const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
				expectMarkersOnceInOrder(lines, expected);
				expect(lines.filter(line => line.startsWith("[editor-"))).toEqual(["[editor-0]", "[editor-1]"]);
			} finally {
				tui.stop();
			}
		}
	});
});

describe("temporary bottom chrome across suspend and restart", () => {
	it("keeps a mounted hook editor's rows out of native scrollback after multiline growth", async () => {
		for (const options of [HERDR, TMUX, PLAIN]) {
			const term = new Host(120, 24, options);
			const tui = new TUI(term, undefined, { widthSettleMs: 0 });
			const chat = new Container();
			const expected: string[] = [];
			const revision = 0n;
			const addCard = (prefix: string, index: number) => {
				const marker = `[${prefix}-${index}]`;
				expected.push(marker);
				chat.addChild({
					moveToTranscriptTail() {},
					isTranscriptSettled: () => true,
					invalidate() {},
					render: () => [`${prefix}-top-${index}`, marker, `${prefix}-bot-${index}`],
				});
			};
			for (let index = 0; index < 6; index++) addCard("b", index);
			const status = { render: () => ["[status]"], invalidate() {} };
			const editor = {
				height: 2,
				render: () => Array.from({ length: editor.height }, (_, index) => `[hook-editor-${index}]`),
				invalidate() {},
			};
			tui.addChild(chat);
			tui.addChild(status);
			tui.addChild(editor);
			tui.setViewportAnchorComponent(chat);
			tui.setBottomPinnedComponent(status);
			tui.setViewportOutputSource({ identity: "chat", revision });
			try {
				tui.start();
				await term.waitForRender();
				// Hook editor mounts and takes temporary-chrome ownership once.
				editor.height = 3;
				tui.setTemporaryBottomChrome(true);
				tui.requestRender();
				await term.waitForRender();
				// Ctrl+G external-editor handoff suspends and restarts the TUI while
				// the hook editor stays mounted; no component reasserts ownership.
				tui.suspend();
				await term.flush();
				tui.start();
				await term.waitForRender();
				// Later multiline growth after the restart repaint saturates the screen.
				editor.height = 30;
				tui.requestRender();
				await term.waitForRender();
				const grownLines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
				expect(grownLines.slice(0, -term.rows).filter(line => line.startsWith("[hook-editor-"))).toEqual([]);
				editor.height = 2;
				tui.setTemporaryBottomChrome(false);
				tui.requestRender();
				await term.waitForRender();
				const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
				expectMarkersOnceInOrder(lines, expected);
				const history = lines.slice(0, -term.rows);
				expect(history.filter(line => line.startsWith("[hook-editor-"))).toEqual([]);
				expect(lines.filter(line => line.startsWith("[hook-editor-"))).toEqual([
					"[hook-editor-0]",
					"[hook-editor-1]",
				]);
			} finally {
				if (tui.isRunning) tui.stop();
			}
		}
	});
});
