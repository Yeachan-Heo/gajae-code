/**
 * A broker can be replaced by one whose environment names another tmux server, for example after
 * TMUX_TMPDIR changed. Sessions that the earlier one started must stay reachable.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { tmuxSocketFlags, tmuxSocketPath } from "../src/gjc-runtime/tmux-common";
import { verifyManagedGjcTmuxSession } from "../src/gjc-runtime/tmux-sessions";
import { createSpawnSubstrateProvider, parsePaneTmux } from "../src/sdk/broker/spawn-substrate";

const tmux = process.platform === "win32" ? null : Bun.which("tmux");
const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const directories: string[] = [];

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function socketDirectory(prefix = "gjc-ts-"): Promise<string> {
	// Short, so that the socket path stays within the system's limit.
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	directories.push(directory);
	return directory;
}

describe("the TMUX value of a pane's process", () => {
	it("is read from /proc/<pid>/environ", () => {
		const environ = (...entries: string[]) => `${entries.join("\0")}\0`;
		const decoys = ["GJC_TMUX=/run/a,1,0", "NOTE=x TMUX=/run/b,2,0", "TMUX_PANE=%3"];
		expect(parsePaneTmux(environ(...decoys, "TMUX=/run/my dir,x/default,700,0", "Z=1"), "linux")).toEqual([
			"/run/my dir,x/default,700,0",
		]);
		expect(parsePaneTmux(environ(...decoys), "linux")).toEqual([]);
	});

	it("is read from the output of ps -E", () => {
		const line = "/opt/bun cli.ts --internal GJC_TMUX=/run/a,1,0 TMUX_PANE=%3";
		expect(parsePaneTmux(`${line} TMUX=/private/tmp/my dir/default,700,12 Z=1`, "darwin")).toEqual([
			"/private/tmp/my dir/default,700,12",
		]);
		expect(parsePaneTmux(line, "darwin")).toEqual([]);
		// A space does not prove that the value ends there.
		expect(parsePaneTmux(`${line} TMUX=/private/tmp/a,1,2 dir/default,700,0 Z=1`, "darwin")).toEqual([
			"/private/tmp/a,1,2",
			"/private/tmp/a,1,2 dir/default,700,0",
		]);
	});
});

describe("the socket path in TMUX", () => {
	it("keeps its commas and is passed explicitly only then", () => {
		expect(tmuxSocketPath({ TMUX: "/run/a,1,2/default,700,0" })).toBe("/run/a,1,2/default");
		expect(tmuxSocketFlags({ TMUX: "/run/a,1,2/default,700,0" })).toEqual(["-S", "/run/a,1,2/default"]);
		expect(tmuxSocketPath({ TMUX: "/run/a/default,700,0" })).toBe("/run/a/default");
		expect(tmuxSocketFlags({ TMUX: "/run/a/default,700,0" })).toEqual([]);
		expect(tmuxSocketFlags({ TMUX: "/run/a, /s ,700,0" })).toEqual(["-S", "/run/a, /s "]);
		expect(tmuxSocketFlags({})).toEqual([]);
	});
});

// Linux launches first need a cgroup that is proven safe, which a test runner may not have.
describe.skipIf(!tmux || process.platform !== "darwin")("a tmux session and a broker with other tmux settings", () => {
	afterEach(async () => {
		for (const directory of directories.splice(0)) {
			Bun.spawnSync([tmux!, "kill-server"], {
				stdout: "ignore",
				stderr: "ignore",
				env: { TMUX_TMPDIR: directory },
			});
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	const commands = [
		["", "gjc-ts-", false],
		[" and through another tmux command", "gjc-ts-", true],
		[" when its socket path has a comma", "gjc,ts-", false],
		[" when its socket path reads like the end of TMUX", "a,1,2 ts-", false],
	] as const;
	it.each(commands)(
		"finds and closes it on the server it runs in%s",
		async (_label, prefix, otherCommand) => {
			const first = await socketDirectory(prefix);
			const second = await socketDirectory();
			const cwd = path.join(first, "workspace");
			await fs.mkdir(cwd);
			const env = (TMUX_TMPDIR: string): Record<string, string> => ({
				HOME: first,
				PATH: process.env.PATH ?? "",
				SHELL: "/bin/sh",
				TMPDIR: first,
				TMUX_TMPDIR,
			});
			const link = path.join(first, "own-tmux");
			await fs.symlink(tmux!, link);
			const started = { ...env(first), ...(otherCommand ? { GJC_TMUX_COMMAND: link } : {}) };
			const provider = (settings: Record<string, string>) =>
				createSpawnSubstrateProvider({
					env: settings,
					selectMultiplexer: () => "tmux",
					// The stand-in child is no gjc host, so it cannot confirm an orderly shutdown.
					closeManaged: async (proof, closeEnv) => {
						// The real close starts with this check too.
						if (verifyManagedGjcTmuxSession(proof, closeEnv) !== "verified") throw new Error("not proven");
						const killed = Bun.spawnSync(
							[tmux!, ...tmuxSocketFlags(closeEnv), "kill-session", "-t", proof.nativeSessionId],
							{ env: closeEnv },
						);
						if (killed.exitCode !== 0) throw new Error(killed.stderr.toString());
						for (let attempt = 0; attempt < 100 && isAlive(proof.pid); attempt++) await Bun.sleep(50);
					},
				});
			// The pane runs the supervisor from `process.argv[1]`, which is this file under `bun test`.
			const testEntry = process.argv[1];
			process.argv[1] = cliEntry;
			// tmux starts in this process's directory, which an earlier test file may have removed.
			const previousCwd = process.cwd();
			process.chdir(first);
			const launched = await provider(started)
				.launch({ childSessionId: crypto.randomUUID(), cwd, argv: ["/bin/sleep", "20"], inheritedEnv: started })
				.finally(() => {
					process.argv[1] = testEntry!;
					try {
						process.chdir(previousCwd);
					} catch {
						process.chdir(import.meta.dir);
					}
				});
			if (!launched.ok) throw new Error(launched.message);
			expect(launched.proof.substrateKind).toBe("tmux");

			const replacement = provider(env(second));
			expect(await replacement.verify(launched.proof)).toBe("verified");
			expect(await replacement.close(launched.proof)).toEqual({ ok: true });
			expect(await replacement.verify(launched.proof)).toBe("gone");
			expect(isAlive(launched.proof.pid!)).toBe(false);
		},
		60_000,
	);
});
