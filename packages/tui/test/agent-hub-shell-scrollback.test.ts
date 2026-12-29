import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Component, Container, TUI, type TuiShellHost, type TuiShellView } from "../src/tui";
import { VirtualTerminal } from "./virtual-terminal";

const plain = (lines: string[]): string[] => lines.map(line => Bun.stripANSI(line).trimEnd());

class WrappedLines implements Component {
	lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(width: number): string[] {
		const w = Math.max(1, width);
		const out: string[] = [];
		for (const line of this.lines) {
			let chunk = "";
			let used = 0;
			for (const ch of line) {
				const cw = Bun.stringWidth(ch);
				if (used > 0 && used + cw > w) {
					out.push(chunk);
					chunk = "";
					used = 0;
				}
				chunk += ch;
				used += cw;
			}
			out.push(chunk);
		}
		return out;
	}
	invalidate() {}
}

function combined(term: VirtualTerminal): string[] {
	const all = plain(term.getScrollBuffer());
	return [...all.slice(0, -term.rows), ...plain(term.getViewport())];
}

function markerProblems(term: VirtualTerminal, markers: string[]): string[] {
	const joined = combined(term).join("\n");
	const problems: string[] = [];
	let previousPosition = -1;
	for (const marker of markers) {
		const first = joined.indexOf(marker);
		const second = first < 0 ? -1 : joined.indexOf(marker, first + 1);
		if (first < 0) problems.push(`missing-${marker}`);
		else if (second >= 0) problems.push(`duplicate-${marker}`);
		else if (first < previousPosition) problems.push(`order-${marker}`);
		previousPosition = first;
	}
	return problems;
}

function makeShellHost(): TuiShellHost {
	return {
		view(width: number, height: number): TuiShellView {
			return {
				lines: Array.from({ length: height }, (_, i) => `chrome-${i}`.slice(0, width)),
				mainPane: { x: 0, y: 0, width, height },
			};
		},
		handleInput: () => false,
	};
}

async function waitForShellRender(term: VirtualTerminal): Promise<void> {
	await term.waitForRender();
}

test("fixed-size shell cycles keep settled Main markers once and in order", async () => {
	const scenarios = [
		{ name: "growth", initial: 46, cardInitial: 1, cardAfter: 5, cycleCard: [1, 4] },
		{ name: "contraction", initial: 36, cardInitial: 8, cardAfter: 1, cycleCard: [6, 2] },
		{ name: "viewport-boundary contraction", initial: 30, cardInitial: 4, cardAfter: 1, cycleCard: [3, 1] },
	];
	for (const scenario of scenarios) {
		const term = new VirtualTerminal(117, 41, { isProcessTerminal: true });
		term.write("shell-history-0\r\nshell-history-1\r\n");
		await term.flush();
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const card = new WrappedLines(Array.from({ length: scenario.cardInitial }, (_, i) => `CARD-line-${i}`));
		const fillerIds = Array.from({ length: scenario.initial }, (_, i) => `F${String(i).padStart(3, "0")}`);
		const filler = new WrappedLines(fillerIds.map(id => `M${id}E older main output`));
		const stream = new WrappedLines([]);
		chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
		chat.addChild(card);
		chat.addChild(filler);
		chat.addChild(stream);
		const status = new WrappedLines(["status-0", "status-1", "status-2", "status-3"]);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(status);
		ui.setBottomPinnedComponent(status);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		const markers = [...fillerIds];
		let revision = 0n;
		const push = (count: number) => {
			for (let i = 0; i < count; i++) {
				const id = `S${String(markers.length).padStart(3, "0")}`;
				markers.push(id);
				stream.lines.push(`M${id}E RIVER 한글 wrap ${"a".repeat(60)}`);
			}
			revision++;
			ui.setViewportOutputSource({ identity: "chat", revision });
			ui.requestRender();
		};
		const host = makeShellHost();
		ui.start();
		ui.requestRender();
		await waitForShellRender(term);
		push(5);
		await waitForShellRender(term);
		const failures: string[] = [];
		try {
			for (let cycle = 0; cycle < 4; cycle++) {
				ui.enterShell(host);
				await waitForShellRender(term);
				card.lines = Array.from(
					{ length: cycle % 2 === 0 ? scenario.cardAfter : scenario.cycleCard[cycle % 2]! },
					(_, i) => `CARD-line-${i}`,
				);
				status.lines =
					cycle % 2 === 0
						? ["status-new-0", "status-new-1", "status-new-2", "status-new-3", "status-new-4"]
						: ["status-new-0", "status-new-1", "status-new-2", "status-new-3"];
				push(2 + (cycle % 2));
				await waitForShellRender(term);
				ui.exitShell();
				await waitForShellRender(term);
				failures.push(
					...markerProblems(term, markers).map(problem => `${scenario.name}:cycle-${cycle}:exit:${problem}`),
				);
				push(3);
				await waitForShellRender(term);
				failures.push(
					...markerProblems(term, markers).map(problem => `${scenario.name}:cycle-${cycle}:post:${problem}`),
				);
			}
		} finally {
			ui.stop();
		}
		expect(failures).toEqual([]);
	}
}, 60_000);

test("reporter resize sequence keeps Main markers once and in order", async () => {
	const sequences: Array<{ name: string; sizes: Array<[number, number]> }> = [
		{
			name: "ends-at-original-size",
			sizes: [
				[52, 20],
				[47, 13],
				[119, 42],
				[50, 19],
				[117, 41],
				[50, 19],
				[117, 41],
				[50, 19],
				[117, 41],
			],
		},
		{
			name: "ends-small",
			sizes: [
				[52, 20],
				[47, 13],
				[119, 42],
				[50, 19],
				[52, 20],
			],
		},
		{
			name: "ends-47x13",
			sizes: [
				[52, 20],
				[47, 13],
			],
		},
	];
	for (const sequence of sequences) {
		const term = new VirtualTerminal(117, 41, { isProcessTerminal: true });
		term.write("shell-history-0\r\nshell-history-1\r\n");
		await term.flush();
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const card = new WrappedLines(["CARD-line-0", "CARD-line-1"]);
		const fillerIds = Array.from({ length: 40 }, (_, i) => `F${String(i).padStart(3, "0")}`);
		const stream = new WrappedLines([]);
		chat.addChild(new WrappedLines(["PROMPT-1", "PROMPT-2"]));
		chat.addChild(card);
		chat.addChild(new WrappedLines(fillerIds.map(id => `M${id}E older main output`)));
		chat.addChild(stream);
		const status = new WrappedLines(["status-0", "status-1", "status-2", "status-3"]);
		ui.addChild(chat);
		ui.setViewportAnchorComponent(chat);
		ui.addChild(status);
		ui.setBottomPinnedComponent(status);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		const markers = [...fillerIds];
		let revision = 0n;
		const push = (count: number) => {
			for (let i = 0; i < count; i++) {
				const id = `S${String(markers.length).padStart(3, "0")}`;
				markers.push(id);
				stream.lines.push(`M${id}E RIVER 한글 wrap ${"a".repeat(60)}`);
			}
			revision++;
			ui.setViewportOutputSource({ identity: "chat", revision });
			ui.requestRender();
		};
		const host = makeShellHost();
		ui.start();
		ui.requestRender();
		await waitForShellRender(term);
		push(5);
		await waitForShellRender(term);
		const failures: string[] = [];
		try {
			ui.enterShell(host);
			await waitForShellRender(term);
			card.lines = ["CARD-line-0"];
			status.lines = ["status-new-0", "status-new-1", "status-new-2", "status-new-3", "status-new-4"];
			push(2);
			await waitForShellRender(term);
			for (const [cols, rows] of sequence.sizes) {
				term.resize(cols, rows);
				ui.requestResizeRender();
				await waitForShellRender(term);
				push(2);
				await waitForShellRender(term);
			}
			ui.exitShell();
			await waitForShellRender(term);
			failures.push(...markerProblems(term, markers).map(problem => `${sequence.name}:exit:${problem}`));
			push(3);
			await waitForShellRender(term);
			failures.push(...markerProblems(term, markers).map(problem => `${sequence.name}:post:${problem}`));
			ui.enterShell(host);
			await waitForShellRender(term);
			ui.exitShell();
			await waitForShellRender(term);
			failures.push(...markerProblems(term, markers).map(problem => `${sequence.name}:reopen:${problem}`));
		} finally {
			ui.stop();
		}
		expect(failures).toEqual([]);
	}
}, 60_000);

test("small shell Main pane keeps a transcript row above an overflowing pinned suffix", async () => {
	const term = new VirtualTerminal(47, 13, { isProcessTerminal: true });
	await term.flush();
	const ui = new TUI(term, true, { widthSettleMs: 0 });
	const transcript = new WrappedLines(["TRANSCRIPT-HISTORY", "TRANSCRIPT-LATEST-ROW"]);
	const chat = new Container();
	chat.addChild(transcript);
	const suffix = new WrappedLines([
		"status-0",
		"status-1",
		"editor-0",
		"editor-1",
		"editor-2",
		"editor-3",
		"editor-4",
		"editor-5",
	]);
	ui.addChild(chat);
	ui.addChild(suffix);
	ui.setViewportAnchorComponent(chat);
	ui.setBottomPinnedComponent(suffix);
	ui.setViewportOutputSource({ identity: "main", revision: 0n });
	const host: TuiShellHost = {
		view(width, height): TuiShellView {
			return {
				lines: Array.from({ length: height }, () => " ".repeat(width)),
				mainPane: { x: 0, y: 5, width, height: 6 },
			};
		},
		handleInput: () => false,
	};
	ui.start();
	ui.enterShell(host);
	ui.requestRender();
	await term.waitForRender();
	const view = plain(term.getViewport()).join("\n");
	ui.stop();
	expect(view).toContain("TRANSCRIPT-LATEST-ROW");
});

interface ResizeHostOptions {
	reflow: "all" | "clip";
	anchor?: "bottom";
}

class ReflowVirtualTerminal extends VirtualTerminal {
	override readonly resizeReflow: VirtualTerminal["resizeReflow"];
	readonly resizeAnchor: "bottom" | undefined;
	constructor(cols: number, rows: number, options: ResizeHostOptions) {
		super(cols, rows, { isProcessTerminal: true, reflowCursorLine: options.reflow === "all" });
		this.resizeReflow = options.reflow;
		this.resizeAnchor = options.anchor;
	}
}

function paddedCardLines(id: string, body: string[], width: number): string[] {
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

test("shell exit retains width-refresh trailing-padding and height-growth fills", async () => {
	// Width refresh with styled padded cards must not wrap their trailing pad into blank rows.
	{
		const term = new ReflowVirtualTerminal(180, 24, { reflow: "all", anchor: "bottom" });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const expected: string[] = [];
		for (let index = 0; index < 5; index++) {
			const body = [`[card-${index}-cmd]`, `[card-${index}-a]`, `[card-${index}-b]`, `[card-${index}-more]`];
			expected.push(`card-${index}`, ...body);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: (width: number) => paddedCardLines(`card-${index}`, body, width),
			});
		}
		const footer = { render: () => ["status", "editor"], invalidate() {} };
		ui.addChild(chat);
		ui.addChild(footer);
		ui.setViewportAnchorComponent(chat);
		ui.setBottomPinnedComponent(footer);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			ui.start();
			await term.waitForRender();
			ui.enterShell(makeShellHost());
			ui.requestRender();
			await term.waitForRender();
			term.resize(179, 24);
			ui.requestResizeRender();
			await term.waitForRender();
			ui.exitShell();
			await term.waitForRender();
			const narrowed = combined(term);
			expect(narrowed.filter(line => line.length === 0)).toEqual([]);
			const markers = narrowed
				.map(line => /\[card-\d+-[a-z]+\]|card-\d+/.exec(line)?.[0])
				.filter((value): value is string => value !== undefined);
			expect(markers).toEqual(expected);
		} finally {
			ui.stop();
		}
	}
	// Height growth while the shell is open must restore a filled viewport on exit.
	{
		const term = new ReflowVirtualTerminal(90, 14, { reflow: "all", anchor: "bottom" });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		chat.addChild({
			moveToTranscriptTail() {},
			isTranscriptSettled: () => true,
			invalidate() {},
			render: () => Array.from({ length: 34 }, (_, i) => `ROW-${String(i).padStart(2, "0")}`),
		});
		const footer = { render: () => ["status", "editor"], invalidate() {} };
		ui.addChild(chat);
		ui.addChild(footer);
		ui.setViewportAnchorComponent(chat);
		ui.setBottomPinnedComponent(footer);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			ui.start();
			await term.waitForRender();
			ui.enterShell(makeShellHost());
			ui.requestRender();
			await term.waitForRender();
			term.resize(90, 22);
			ui.requestResizeRender();
			await term.waitForRender();
			ui.exitShell();
			await term.waitForRender();
			const lines = combined(term);
			expect(lines.filter(line => /^ROW-\d/.test(line.trim())).length).toBeGreaterThanOrEqual(20);
			const first = lines.findIndex(line => /^ROW-/.test(line.trim()));
			const last = lines.findLastIndex(line => /^ROW-/.test(line.trim()));
			expect(lines.slice(first, last + 1).filter(line => line.length === 0)).toEqual([]);
			expect(lines.slice(-term.rows).filter(line => /^ROW-\d/.test(line.trim())).length).toBeGreaterThanOrEqual(18);
		} finally {
			ui.stop();
		}
	}
}, 60_000);

test("shell exit keeps temporary selector chrome out of scrollback", async () => {
	for (const { preOpen, resize } of [
		{ preOpen: false, resize: null },
		{ preOpen: false, resize: [112, 26] as [number, number] },
		{ preOpen: false, resize: [120, 16] as [number, number] },
		{ preOpen: true, resize: null },
		{ preOpen: true, resize: [112, 26] as [number, number] },
	]) {
		const term = new ReflowVirtualTerminal(120, 24, { reflow: "all", anchor: "bottom" });
		const ui = new TUI(term, true, { widthSettleMs: 0 });
		const chat = new Container();
		const expected: string[] = [];
		for (let index = 0; index < 14; index++) {
			const marker = `[b-${index}]`;
			expected.push(marker);
			chat.addChild({
				moveToTranscriptTail() {},
				isTranscriptSettled: () => true,
				invalidate() {},
				render: () => [`b-top-${index}`, marker, `b-bot-${index}`],
			});
		}
		const editor = {
			height: 2,
			render: () => Array.from({ length: editor.height }, (_, i) => `[editor-${i}]`),
			invalidate() {},
		};
		const status = { render: () => ["[status]"], invalidate() {} };
		ui.addChild(chat);
		ui.addChild(status);
		ui.addChild(editor);
		ui.setViewportAnchorComponent(chat);
		ui.setBottomPinnedComponent(status);
		ui.setViewportOutputSource({ identity: "chat", revision: 0n });
		try {
			ui.start();
			await term.waitForRender();
			if (preOpen) {
				editor.height = 12;
				ui.setTemporaryBottomChrome(true);
				ui.requestRender();
				await term.waitForRender();
			}
			ui.enterShell(makeShellHost());
			ui.requestRender();
			await term.waitForRender();
			if (!preOpen) {
				editor.height = 12;
				ui.setTemporaryBottomChrome(true);
				ui.requestRender();
				await term.waitForRender();
			}
			if (resize) {
				term.resize(resize[0], resize[1]);
				ui.requestResizeRender();
				await term.waitForRender();
			}
			ui.exitShell();
			await term.waitForRender();
			const during = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const scrollback = during.slice(0, -term.rows);
			expect(scrollback.some(line => /\[editor-(?:[2-9]|1[01])\]/.test(line))).toBe(false);
			ui.setTemporaryBottomChrome(false);
			editor.height = 2;
			ui.requestRender();
			await term.waitForRender();
			const lines = term.getScrollBuffer().map(line => Bun.stripANSI(line).trimEnd());
			const markers = lines
				.map(line => /\[b-\d+\]/.exec(line)?.[0])
				.filter((value): value is string => value !== undefined);
			expect(markers).toEqual(expected);
			expect(lines.some(line => /\[editor-(?:[2-9]|1[01])\]/.test(line))).toBe(false);
		} finally {
			ui.stop();
		}
	}
}, 60_000);

const tmuxAvailable = Bun.spawnSync(["tmux", "-V"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

test.skipIf(!tmuxAvailable)(
	"real tmux preserves Main markers once and in order outside alternate screen",
	async () => {
		const suffix = `${process.pid}-${Date.now()}`;
		const session = `gjc-hub-${suffix}`;
		const socket = `gjc-hub-${suffix}`;
		const donePath = `/tmp/agent-hub-shell-tmux-done-${suffix}`;
		const repoRoot = path.resolve(import.meta.dir, "../../..");
		const fixture = path.join(import.meta.dir, "fixtures/agent-hub-shell-tmux-probe.ts");
		const command = `cd '${repoRoot}' && stty rows 41 cols 117 && '${process.execPath}' '${fixture}'`;
		const tmux = (args: string[], env?: Record<string, string | undefined>) =>
			Bun.spawnSync(["tmux", "-L", socket, ...args], env ? { env } : undefined);
		try {
			const started = tmux(["new-session", "-d", "-s", session, "-x", "117", "-y", "41", command], {
				...process.env,
				AGENT_HUB_TMUX_SESSION: session,
				AGENT_HUB_TMUX_DONE: donePath,
				AGENT_HUB_TMUX_SOCKET: socket,
			});
			expect(started.exitCode).toBe(0);
			let done = false;
			for (let i = 0; i < 400; i++) {
				if (fs.existsSync(donePath)) {
					done = true;
					break;
				}
				await Bun.sleep(50);
			}
			expect(done).toBe(true);
			await Bun.sleep(200);
			const pane = tmux(["capture-pane", "-p", "-t", `${session}:0`, "-S", "-"]);
			expect(pane.exitCode).toBe(0);
			const screen = pane.stdout.toString();
			const alternate = tmux(["display-message", "-p", "-t", `${session}:0`, "#{alternate_on}"]);
			expect(alternate.stdout.toString().trim()).toBe("0");
			const shellMarkers = Array.from({ length: 40 }, (_, i) => `SHELL-MARK-${String(i).padStart(2, "0")}`);
			const riverMarkers = Array.from({ length: 67 }, (_, i) => `RIVER-${String(i + 1).padStart(3, "0")}`);
			for (const marker of [...shellMarkers, ...riverMarkers]) {
				const first = screen.indexOf(marker);
				expect({ marker, first }).not.toEqual({ marker, first: -1 });
				expect({ marker, second: screen.indexOf(marker, first + 1) }).toEqual({ marker, second: -1 });
			}
			const positions = [...shellMarkers, ...riverMarkers].map(marker => screen.indexOf(marker));
			expect(positions).toEqual([...positions].sort((a, b) => a - b));
		} finally {
			tmux(["kill-server"]);
			try {
				fs.unlinkSync(donePath);
			} catch {}
		}
	},
	60_000,
);
