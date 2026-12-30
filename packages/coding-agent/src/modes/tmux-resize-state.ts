import type { HostResizeState, Terminal } from "@gajae-code/tui";
import { resolveGjcTmuxCommand } from "../gjc-runtime/tmux-common";

const HISTORY_TAIL_ROWS = 256;

function integerField(value: string | undefined): number | undefined {
	if (value === undefined || value.length === 0) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseTmuxState(output: string): HostResizeState | undefined {
	const lines = output.split("\n");
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const header = lines.shift();
	if (!header) return undefined;
	const fields = header.split("\t");
	if (fields.length < 5) return undefined;
	const columns = integerField(fields[0]);
	const rows = integerField(fields[1]);
	const historySize = integerField(fields[2]);
	const cursorColumns = integerField(fields[3]);
	const cursorRows = integerField(fields[4]);
	if (
		columns === undefined ||
		rows === undefined ||
		historySize === undefined ||
		cursorColumns === undefined ||
		cursorRows === undefined ||
		columns <= 0 ||
		rows <= 0 ||
		cursorColumns >= columns ||
		cursorRows >= rows
	) {
		return undefined;
	}
	if (historySize > 0 && lines.length === 0) return undefined;
	return {
		columns,
		rows,
		historySize,
		cursorColumns,
		cursorRows,
		historyLines: historySize > 0 ? lines : [],
	};
}

/**
 * Build the authoritative tmux pane-state query used after a resize.
 *
 * A cursor-position round trip drains all earlier frame output into tmux before
 * the single chained display-message/capture-pane command reads the pane. The
 * caller holds frame writes for the duration, so the history and geometry are
 * stable unless another resize arrives; the TUI re-asks when they disagree.
 */
export function createTmuxResizeStateQuery(
	terminal: Terminal,
	env: NodeJS.ProcessEnv = process.env,
): (options: { signal: AbortSignal }) => Promise<HostResizeState | undefined> {
	return async ({ signal }) => {
		const pane = env.TMUX_PANE?.trim();
		if (!env.TMUX || !pane || signal.aborted || !terminal.drainOutput) return undefined;
		const drained = await terminal.drainOutput(signal);
		if (!drained || signal.aborted) return undefined;
		let tmuxCommand: string;
		try {
			tmuxCommand = resolveGjcTmuxCommand(env);
		} catch {
			return undefined;
		}
		const format = "#{pane_width}\t#{pane_height}\t#{history_size}\t#{cursor_x}\t#{cursor_y}";
		const args = [
			"display-message",
			"-p",
			"-t",
			pane,
			format,
			";",
			"capture-pane",
			"-p",
			"-t",
			pane,
			"-S",
			`-${HISTORY_TAIL_ROWS}`,
			"-E",
			"-1",
		];
		try {
			const proc = Bun.spawn([tmuxCommand, ...args], {
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
			});
			let aborted = false;
			const onAbort = () => {
				aborted = true;
				try {
					proc.kill();
				} catch {
					// Process may already have exited.
				}
			};
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
				if (aborted || signal.aborted || exitCode !== 0) return undefined;
				return parseTmuxState(stdout);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
		} catch {
			return undefined;
		}
	};
}
