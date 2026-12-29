import { describe, expect, it } from "bun:test";
import { CustomEditor } from "@gajae-code/coding-agent/modes/components/custom-editor";
import { Container, TUI } from "@gajae-code/tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { defaultEditorTheme } from "../../tui/test/test-themes";

interface HostOptions {
	reflow?: "all" | "except-cursor" | "clip";
	anchor?: "bottom";
	reflowCursorLine?: boolean;
	windowsMode?: boolean;
}

class Host extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
	constructor(cols: number, rows: number, options: HostOptions) {
		super(cols, rows, {
			isProcessTerminal: true,
			reflowCursorLine: options.reflowCursorLine ?? options.reflow === "all",
			windowsMode: options.windowsMode === true,
		});
		this.resizeReflow = options.reflow;
		this.resizeAnchor = options.anchor;
	}
}

const HOSTS: Array<[string, HostOptions]> = [
	["herdr", { reflow: "all", anchor: "bottom", reflowCursorLine: true }],
	["tmux", { reflow: "all", reflowCursorLine: false }],
	["plain", { reflow: "except-cursor", reflowCursorLine: false }],
	["clip", { reflow: "clip", reflowCursorLine: false, windowsMode: true }],
];

function streamMarkers(term: VirtualTerminal): number[] {
	return term
		.getScrollBuffer()
		.map(line => /^stream-(\d+)$/.exec(Bun.stripANSI(line).trimEnd())?.[1])
		.filter((value): value is string => value !== undefined)
		.map(Number);
}

async function setup(hostName: string, options: HostOptions) {
	const term = new Host(100, 24, options);
	const tui = new TUI(term, true, { widthSettleMs: 0 });
	const chat = new Container();
	let lines: string[] = [];
	let revision = 0n;
	chat.addChild({
		moveToTranscriptTail() {},
		isTranscriptSettled: () => true,
		invalidate() {},
		render: () => lines.slice(),
	});
	const editor = new CustomEditor(defaultEditorTheme);
	editor.setText("draft line 1\ndraft line 2\ndraft line 3");
	let submitted = "";
	editor.onSubmit = text => {
		submitted = text;
		editor.setText("");
	};
	const status = { render: () => ["[status]"], invalidate() {} };
	tui.addChild(chat);
	tui.addChild(status);
	tui.addChild(editor);
	tui.setViewportAnchorComponent(chat);
	tui.setBottomPinnedComponent(status);
	tui.setViewportOutputSource({ identity: "chat", revision });
	const append = async (count: number) => {
		for (let index = 0; index < count; index++) {
			lines.push(`stream-${lines.length}`);
			revision += 1n;
			tui.setViewportOutputSource({ identity: "chat", revision });
			tui.requestRender();
			await term.waitForRender();
		}
	};
	return {
		term,
		tui,
		editor,
		append,
		getSubmitted: () => submitted,
		setLines: (next: string[]) => {
			lines = next;
			revision += 1n;
			tui.setViewportOutputSource({ identity: "chat", revision });
		},
		hostName,
	};
}

describe("multi-line draft scrollback", () => {
	for (const [hostName, options] of HOSTS) {
		it(`keeps 130 streamed rows once in order across multiline draft submit, clear, resize and exit (${hostName})`, async () => {
			const { term, tui, editor, append, getSubmitted } = await setup(hostName, options);
			try {
				tui.start();
				await term.waitForRender();
				expect(editor.isTemporaryBottomChromeActive()).toBe(false);
				await append(130);
				const expected = Array.from({ length: 130 }, (_, index) => index);
				expect(streamMarkers(term)).toEqual(expected);

				term.resize(100, 18);
				await term.waitForRender();
				await term.waitForRender();
				expect(streamMarkers(term)).toEqual(expected);

				editor.handleInput("\r");
				expect(getSubmitted()).toBe("draft line 1\ndraft line 2\ndraft line 3");
				tui.requestRender();
				await term.waitForRender();
				editor.setText("");
				tui.requestRender();
				await term.waitForRender();
				expect(streamMarkers(term)).toEqual(expected);

				term.resize(100, 28);
				await term.waitForRender();
				await term.waitForRender();
				expect(streamMarkers(term)).toEqual(expected);
			} finally {
				tui.stop();
				await term.flush();
			}
			expect(streamMarkers(term)).toEqual(Array.from({ length: 130 }, (_, index) => index));
		});

		it(`keeps 130 streamed rows once in order when exiting with the multiline draft still open (${hostName})`, async () => {
			const { term, tui, append } = await setup(hostName, options);
			tui.start();
			await term.waitForRender();
			await append(130);
			term.resize(100, 18);
			await term.waitForRender();
			await term.waitForRender();
			tui.stop();
			await term.flush();
			expect(streamMarkers(term)).toEqual(Array.from({ length: 130 }, (_, index) => index));
			expect(hostName).toBeTruthy();
		});
	}
});
