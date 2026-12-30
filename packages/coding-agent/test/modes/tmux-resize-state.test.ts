import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { HostResizeState, Terminal } from "@gajae-code/tui/terminal";
import { clearPsmuxDetectionCache } from "../../src/gjc-runtime/tmux-common";
import { createTmuxResizeStateQuery } from "../../src/modes/tmux-resize-state";

function stubTerminal(drains: string[], drained = true): Terminal {
	return {
		drainOutput: async (signal?: AbortSignal) => {
			drains.push("drain");
			return drained && !signal?.aborted;
		},
	} as unknown as Terminal;
}

describe("createTmuxResizeStateQuery", () => {
	let tempDir: string | undefined;

	beforeEach(() => {
		clearPsmuxDetectionCache();
	});

	afterEach(async () => {
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("falls back without draining outside tmux", async () => {
		const drains: string[] = [];
		const query = createTmuxResizeStateQuery(stubTerminal(drains), {});
		expect(await query({ signal: new AbortController().signal })).toBeUndefined();
		expect(drains).toEqual([]);
	});

	it("falls back without draining when TMUX_PANE is unset", async () => {
		const drains: string[] = [];
		const env: NodeJS.ProcessEnv = { TMUX: "/tmp/outer,1,0" };
		const query = createTmuxResizeStateQuery(stubTerminal(drains), env);
		expect(await query({ signal: new AbortController().signal })).toBeUndefined();
		expect(drains).toEqual([]);
	});

	it("falls back when tmux is missing", async () => {
		const drains: string[] = [];
		const env: NodeJS.ProcessEnv = {
			TMUX: "/tmp/outer,1,0",
			TMUX_PANE: "%9",
			GJC_TMUX_COMMAND: "/definitely/not-a-tmux-binary",
		};
		const query = createTmuxResizeStateQuery(stubTerminal(drains), env);
		expect(await query({ signal: new AbortController().signal })).toBeUndefined();
		expect(drains).toEqual(["drain"]);
	});

	it("falls back when tmux exits non-zero (old or unsupported host)", async () => {
		const drains: string[] = [];
		const env: NodeJS.ProcessEnv = {
			TMUX: "/tmp/outer,1,0",
			TMUX_PANE: "%9",
			GJC_TMUX_COMMAND: "/bin/false",
		};
		const query = createTmuxResizeStateQuery(stubTerminal(drains), env);
		expect(await query({ signal: new AbortController().signal })).toBeUndefined();
		expect(drains).toEqual(["drain"]);
	});

	it("queries the nested tmux server and preserves blank history rows", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tmux-resize-"));
		const script = path.join(tempDir, "fake-tmux");
		const log = path.join(tempDir, "calls.log");
		await Bun.write(
			script,
			`#!/bin/sh
if [ "$1" = "-V" ] || [ "$1" = "--version" ]; then
  echo "tmux 3.2a"
  exit 0
fi
{
  printf 'TMUX=%s\n' "$TMUX"
  printf 'TMUX_PANE=%s\n' "$TMUX_PANE"
  printf 'ARGS=%s\n' "$*"
} >> "$TMUX_CALL_LOG"
printf '80\\t12\\t2\\t0\\t0\\n'
printf '\\n'
printf ' line one\\n'
`,
		);
		await fs.chmod(script, 0o755);
		const drains: string[] = [];
		const env: NodeJS.ProcessEnv = {
			TMUX: "/tmp/nested-tmux-socket,77,0",
			TMUX_PANE: "%9",
			GJC_TMUX_COMMAND: script,
			TMUX_CALL_LOG: log,
		};
		const query = createTmuxResizeStateQuery(stubTerminal(drains), env);
		const state: HostResizeState | undefined = await query({ signal: new AbortController().signal });
		expect(state).toEqual({
			columns: 80,
			rows: 12,
			historySize: 2,
			cursorColumns: 0,
			cursorRows: 0,
			historyLines: ["", " line one"],
		});
		expect(drains).toEqual(["drain"]);
		const calls = await Bun.file(log).text();
		expect(calls).toContain("TMUX=/tmp/nested-tmux-socket,77,0");
		expect(calls).toContain("TMUX_PANE=%9");
		expect(calls).toContain("display-message -p -t %9");
		expect(calls).toContain("capture-pane -p -t %9 -S -256 -E -1");
	});
});
