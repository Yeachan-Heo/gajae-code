import * as path from "node:path";
import type { HostResizeState, Terminal } from "@gajae-code/tui";
import { resolveGjcTmuxBinaryWithPath, tmuxTrustedPathEnvironment } from "../gjc-runtime/tmux-common";

const HISTORY_TAIL_ROWS = 256;

function resolveTmuxProbe(env: NodeJS.ProcessEnv): { executable: string; env: NodeJS.ProcessEnv } | undefined {
	try {
		const { executablePath } = resolveGjcTmuxBinaryWithPath({ env });
		if (!executablePath || !path.isAbsolute(executablePath)) return undefined;
		return { executable: executablePath, env: tmuxTrustedPathEnvironment(env) };
	} catch {
		return undefined;
	}
}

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
 * Lightweight pane geometry check for tmux's pre-SIGWINCH resize window.
 *
 * tmux applies a window resize to its pane grid before updating the child PTY
 * winsize and delivering SIGWINCH. A synchronous display-message probe lets
 * the renderer notice that gap before writing an old-width frame into the new
 * grid. Failures and timeouts return undefined so callers fall back to normal
 * host-resize reconciliation.
 */
export function queryTmuxPaneGeometry(
	env: NodeJS.ProcessEnv = process.env,
): { columns: number; rows: number } | undefined {
	const pane = env.TMUX_PANE?.trim();
	if (!env.TMUX || !pane) return undefined;
	const probe = resolveTmuxProbe(env);
	if (!probe) return undefined;
	try {
		const proc = Bun.spawnSync(
			[probe.executable, "display-message", "-p", "-t", pane, "#{pane_width}\t#{pane_height}"],
			{
				env: probe.env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
				timeout: 50,
			},
		);
		if (proc.exitCode !== 0) return undefined;
		const line = proc.stdout.toString().split("\n")[0]?.trim();
		if (!line) return undefined;
		const [columnsField, rowsField] = line.split("\t");
		const columns = integerField(columnsField);
		const rows = integerField(rowsField);
		if (columns === undefined || rows === undefined || columns <= 0 || rows <= 0) return undefined;
		return { columns, rows };
	} catch {
		return undefined;
	}
}

/**
 * Build the authoritative tmux pane-state query used after a resize.
 *
 * A terminal status-report round trip drains all earlier frame output into tmux
 * before the single chained display-message/capture-pane command reads the pane. The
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
		const probe = resolveTmuxProbe(env);
		if (!probe) return undefined;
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
			const proc = Bun.spawn([probe.executable, ...args], {
				env: probe.env,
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
