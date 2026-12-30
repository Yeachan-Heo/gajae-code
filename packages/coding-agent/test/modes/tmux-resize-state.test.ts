import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { HostResizeState, Terminal } from "@gajae-code/tui/terminal";
import { __setBinaryResolverForTests } from "../../src/gjc-runtime/psmux-detect";
import { clearPsmuxDetectionCache } from "../../src/gjc-runtime/tmux-common";
import { createTmuxResizeStateQuery, queryTmuxPaneGeometry } from "../../src/modes/tmux-resize-state";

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

describe("tmux resize probe executable safety", () => {
	let tempDir: string | undefined;

	beforeEach(() => {
		clearPsmuxDetectionCache();
	});

	afterEach(async () => {
		__setBinaryResolverForTests(null);
		clearPsmuxDetectionCache();
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("runs the verified absolute tmux executable without project PATH", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tmux-probe-safety-"));
		const verified = path.join(tempDir, "verified-tmux");
		const evilDir = path.join(tempDir, "project-bin");
		const evil = path.join(evilDir, "tmux");
		const calls = path.join(tempDir, "calls.log");
		const marker = path.join(tempDir, "evil-ran");
		await fs.mkdir(evilDir);
		await Bun.write(
			verified,
			`#!/bin/sh
if [ "$1" = "-V" ] || [ "$1" = "--version" ]; then
  echo "tmux 3.2a"
  exit 0
fi
{
  printf 'PROBE_PATH=%s\n' "$PATH"
  printf 'ARGS=%s\n' "$*"
} >> "$TMUX_CALL_LOG"
case "$*" in
  *capture-pane*) printf '80\\t12\\t0\\t0\\t0\\n' ;;
  *) printf '52\\t20\\n' ;;
esac
`,
		);
		await Bun.write(evil, `#!/bin/sh\nprintf ran > "$EVIL_MARKER"\nexit 0\n`);
		await fs.chmod(verified, 0o755);
		await fs.chmod(evil, 0o755);
		__setBinaryResolverForTests(candidate => (candidate === "tmux" ? verified : null));
		const env: NodeJS.ProcessEnv = {
			TMUX: "/tmp/nested,77,0",
			TMUX_PANE: "%9",
			PATH: evilDir,
			TMUX_CALL_LOG: calls,
			EVIL_MARKER: marker,
		};

		expect(queryTmuxPaneGeometry(env)).toEqual({ columns: 52, rows: 20 });
		const drains: string[] = [];
		const state = await createTmuxResizeStateQuery(
			stubTerminal(drains),
			env,
		)({
			signal: new AbortController().signal,
		});
		expect(state).toEqual({
			columns: 80,
			rows: 12,
			historySize: 0,
			cursorColumns: 0,
			cursorRows: 0,
			historyLines: [],
		});
		expect(drains).toEqual(["drain"]);
		expect(await Bun.file(marker).exists()).toBe(false);
		const callLog = await Bun.file(calls).text();
		expect(callLog).not.toContain(evilDir);
		expect(callLog).toContain("ARGS=display-message -p -t %9");
		expect(callLog).toContain("capture-pane -p -t %9 -S -256 -E -1");
	});

	it("fails closed at both spawn sites when tmux has no verified executable", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tmux-probe-missing-"));
		const evilDir = path.join(tempDir, "project-bin");
		const evil = path.join(evilDir, "tmux");
		const marker = path.join(tempDir, "evil-ran");
		await fs.mkdir(evilDir);
		await Bun.write(evil, `#!/bin/sh\nprintf ran > "$EVIL_MARKER"\nexit 0\n`);
		await fs.chmod(evil, 0o755);
		__setBinaryResolverForTests(() => null);
		const env: NodeJS.ProcessEnv = {
			TMUX: "/tmp/nested,77,0",
			TMUX_PANE: "%9",
			PATH: evilDir,
			EVIL_MARKER: marker,
		};

		expect(queryTmuxPaneGeometry(env)).toBeUndefined();
		const drains: string[] = [];
		expect(
			await createTmuxResizeStateQuery(stubTerminal(drains), env)({ signal: new AbortController().signal }),
		).toBeUndefined();
		expect(drains).toEqual(["drain"]);
		expect(await Bun.file(marker).exists()).toBe(false);
	});
});

describe("queryTmuxPaneGeometry", () => {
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

	it("returns undefined outside tmux and without TMUX_PANE", () => {
		expect(queryTmuxPaneGeometry({})).toBeUndefined();
		expect(queryTmuxPaneGeometry({ TMUX: "/tmp/outer,1,0" })).toBeUndefined();
	});

	it("returns undefined when tmux is missing or fails", () => {
		expect(
			queryTmuxPaneGeometry({
				TMUX: "/tmp/outer,1,0",
				TMUX_PANE: "%9",
				GJC_TMUX_COMMAND: "/definitely/not-a-tmux-binary",
			}),
		).toBeUndefined();
		expect(
			queryTmuxPaneGeometry({
				TMUX: "/tmp/outer,1,0",
				TMUX_PANE: "%9",
				GJC_TMUX_COMMAND: "/bin/false",
			}),
		).toBeUndefined();
	});

	it("reads pane geometry from the nested tmux server", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tmux-geometry-"));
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
printf '52\\t20\\n'
`,
		);
		await fs.chmod(script, 0o755);
		const env: NodeJS.ProcessEnv = {
			TMUX: "/tmp/nested-tmux-socket,77,0",
			TMUX_PANE: "%9",
			GJC_TMUX_COMMAND: script,
			TMUX_CALL_LOG: log,
		};
		expect(queryTmuxPaneGeometry(env)).toEqual({ columns: 52, rows: 20 });
		const calls = await Bun.file(log).text();
		expect(calls).toContain("TMUX=/tmp/nested-tmux-socket,77,0");
		expect(calls).toContain("TMUX_PANE=%9");
		expect(calls).toContain("display-message -p -t %9 #{pane_width}\t#{pane_height}");
	});

	it("falls back when the tmux geometry query hangs", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tmux-geometry-timeout-"));
		const script = path.join(tempDir, "fake-tmux");
		await Bun.write(
			script,
			`#!/bin/sh
if [ "$1" = "-V" ] || [ "$1" = "--version" ]; then
  echo "tmux 3.2a"
  exit 0
fi
sleep 5
printf '52\\t20\\n'
`,
		);
		await fs.chmod(script, 0o755);
		const started = performance.now();
		expect(
			queryTmuxPaneGeometry({
				TMUX: "/tmp/outer,1,0",
				TMUX_PANE: "%9",
				GJC_TMUX_COMMAND: script,
			}),
		).toBeUndefined();
		expect(performance.now() - started).toBeLessThan(300);
	});
});
