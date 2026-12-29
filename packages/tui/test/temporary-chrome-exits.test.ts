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
