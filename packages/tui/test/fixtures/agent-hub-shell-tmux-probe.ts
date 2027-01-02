import * as fs from "node:fs";
import { ProcessTerminal } from "../../src/terminal";
import { type Component, Container, CURSOR_MARKER, TUI, type TuiShellHost, type TuiShellView } from "../../src/tui";

const donePath = process.env.AGENT_HUB_TMUX_DONE ?? "/tmp/agent-hub-shell-tmux-done";
const session = process.env.AGENT_HUB_TMUX_SESSION ?? "";
const socket = process.env.AGENT_HUB_TMUX_SOCKET ?? "";

class Mut implements Component {
	lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	render(width: number) {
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

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function main() {
	try {
		fs.unlinkSync(donePath);
	} catch {}
	process.stdout.write(Array.from({ length: 40 }, (_, i) => `SHELL-MARK-${String(i).padStart(2, "0")}\r\n`).join(""));
	const terminal = new ProcessTerminal();
	const ui = new TUI(terminal, true, { widthSettleMs: 0 });
	const chat = new Container();
	chat.addChild(new Mut(["PROMPT-1", "PROMPT-2"]));
	chat.addChild(new Mut(["CARD-line-0", "CARD-line-1", "CARD-line-2", "CARD-line-3"]));
	const card = chat.children[1] as Mut;
	const stream = new Mut([]);
	chat.addChild(stream);
	const longStatus = (i: string | number) => [
		` ⬢ status-${i} ${"─".repeat(80)}`,
		`╭${"─".repeat(90)}╮`,
		`│ > Type your message. ${CURSOR_MARKER}`,
		`╰${"─".repeat(90)}╯`,
	];
	const status = new Mut(longStatus(0));
	ui.addChild(chat);
	ui.setViewportAnchorComponent(chat);
	ui.addChild(status);
	ui.setBottomPinnedComponent(status);
	let revision = 0n;
	ui.setViewportOutputSource({ identity: "chat", revision });
	const host: TuiShellHost = {
		view(width, height): TuiShellView {
			return {
				lines: Array.from({ length: height }, (_, i) => `chrome-${i}`.slice(0, width)),
				mainPane: { x: 0, y: height < 20 ? 0 : 3, width, height: height < 20 ? height : Math.max(3, height - 4) },
			};
		},
		handleInput: () => false,
	};
	ui.start();
	ui.requestRender();
	await sleep(120);
	let sequence = 0;
	const addTick = (count: number) => {
		for (let i = 0; i < count; i++) {
			const id = String(++sequence).padStart(3, "0");
			stream.lines.push(`RIVER-${id} 한글 wrap ${"a".repeat(60)}`);
		}
		revision++;
		ui.setViewportOutputSource({ identity: "chat", revision });
		ui.requestRender();
	};
	addTick(30);
	await sleep(80);
	const resize = async (cols: number, rows: number) => {
		const proc = Bun.spawn(
			["tmux", "-L", socket, "resize-window", "-t", `${session}:0`, "-x", String(cols), "-y", String(rows)],
			{ stderr: "pipe" },
		);
		await new Response(proc.stderr).text();
		await proc.exited;
		for (let i = 0; i < 30 && (terminal.columns !== cols || terminal.rows !== rows); i++) await sleep(50);
	};
	ui.enterShell(host);
	await sleep(100);
	card.lines = ["CARD-line-0"];
	status.lines = longStatus("new-0").concat(["status-new-1"]);
	addTick(6);
	await sleep(80);
	for (const [cols, rows] of [
		[52, 20],
		[47, 13],
		[119, 42],
		[50, 19],
		[117, 41],
		[50, 19],
		[117, 41],
		[50, 19],
		[117, 41],
	] as const) {
		await resize(cols, rows);
		addTick(2);
		await sleep(80);
	}
	ui.exitShell();
	await sleep(200);
	addTick(8);
	await sleep(100);
	ui.enterShell(host);
	await sleep(100);
	ui.exitShell();
	await sleep(200);
	addTick(5);
	await sleep(150);
	ui.stop();
	await sleep(200);
	fs.writeFileSync(donePath, "done\n");
	await sleep(30_000);
}

void main();
