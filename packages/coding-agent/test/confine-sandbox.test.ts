import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as nativesModule from "@gajae-code/natives";
import { AsyncJobManager } from "../src/async";
import { bashShellSupervisorArgv } from "../src/exec/bash-shell-guardian";
import { isolatedShellWorkerArgv } from "../src/exec/isolated-shell";
import { processIncarnation } from "../src/sdk/broker/process-incarnation";
import { BashTool } from "../src/tools/bash";
import {
	CONFINED_CONTAINER_OWNER_FILE,
	confinedShellContainer,
	confinedShellEnv,
	confinedShellHardLinkRefusal,
	confineSandboxProfile,
	endConfinedContainerProcesses,
	removeStaleConfinedShellContainers,
	sandboxedShellCommand,
} from "../src/tools/confine-sandbox";
import { confinedAstEdit, confinedGrep, confineWalkWorkerArgv } from "../src/tools/confine-walk";
import { confinedRootRefusal } from "../src/tools/workspace-confine";
import { createSteerHarness, ptyTurnContext } from "./helpers/steer-fold-harness";

describe("--confine shell sandbox", () => {
	it("starts source-run helpers without loading a .env or bunfig.toml from the session root", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-dotenv-"));
		try {
			await Bun.write(path.join(root, ".env"), "GJC_CONFINE_DOTENV_PROBE=loaded\n");
			for (const argv of [confineWalkWorkerArgv(), isolatedShellWorkerArgv(), bashShellSupervisorArgv()]) {
				expect(argv[0]).toBe(process.execPath);
				expect(argv.slice(1, 3)).toEqual(["--no-env-file", `--config=${os.devNull}`]);
				expect(argv[3]?.endsWith(".ts")).toBe(true);
			}
			// The flag the helpers rely on keeps Bun from loading the root's .env.
			const probe = Bun.spawnSync(
				[
					process.execPath,
					"--no-env-file",
					"-e",
					"process.stdout.write(process.env.GJC_CONFINE_DOTENV_PROBE ?? 'absent')",
				],
				{ cwd: root, env: { PATH: process.env.PATH ?? "" } },
			);
			expect(probe.stdout.toString()).toBe("absent");
			const loaded = Bun.spawnSync(
				[process.execPath, "-e", "process.stdout.write(process.env.GJC_CONFINE_DOTENV_PROBE ?? 'absent')"],
				{ cwd: root, env: { PATH: process.env.PATH ?? "" } },
			);
			expect(loaded.stdout.toString()).toBe("loaded");
			// The configuration flag the helpers rely on keeps Bun from running a root preload.
			await Bun.write(path.join(root, "preload.ts"), "process.stdout.write('preloaded ');\n");
			await Bun.write(path.join(root, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
			const main = "process.stdout.write('main')";
			const configured = Bun.spawnSync([process.execPath, "--no-env-file", `--config=${os.devNull}`, "-e", main], {
				cwd: root,
				env: { PATH: process.env.PATH ?? "" },
			});
			expect(configured.stdout.toString()).toBe("main");
			const unconfigured = Bun.spawnSync([process.execPath, "--no-env-file", "-e", main], {
				cwd: root,
				env: { PATH: process.env.PATH ?? "" },
			});
			expect(unconfigured.stdout.toString()).toBe("preloaded main");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("removes container parents of dead or reused-pid processes and keeps matching live owners", async () => {
		const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-containers-"));
		try {
			const exited = Bun.spawn(["true"]);
			await exited.exited;
			const ownIncarnation = processIncarnation(process.pid);
			const liveIncarnation = processIncarnation(process.ppid);
			expect(ownIncarnation).toBeDefined();
			expect(liveIncarnation).toBeDefined();
			const dead = path.join(tmpdir, `gjc-confine-${exited.pid}-dead`);
			const own = path.join(tmpdir, `gjc-confine-${process.pid}-own`);
			const ownReused = path.join(tmpdir, `gjc-confine-${process.pid}-reused`);
			const live = path.join(tmpdir, `gjc-confine-${process.ppid}-live`);
			const reused = path.join(tmpdir, `gjc-confine-${process.ppid}-reused`);
			// A live pid whose parent records no incarnation: whose it is cannot be told, so it stays.
			const unrecorded = path.join(tmpdir, `gjc-confine-${process.ppid}-unrecorded`);
			const unrelated = path.join(tmpdir, "gjc-confine-unrelated");
			for (const dir of [dead, own, ownReused, live, reused, unrecorded, unrelated])
				await fs.mkdir(path.join(dir, "c-1", "home"), { recursive: true });
			const ownerFile = (dir: string) => path.join(dir, CONFINED_CONTAINER_OWNER_FILE);
			await fs.writeFile(ownerFile(own), `${ownIncarnation}\n`);
			await fs.writeFile(ownerFile(ownReused), `${differentValidIncarnation(ownIncarnation!)}\n`);
			await fs.writeFile(ownerFile(live), `${liveIncarnation}\n`);
			await fs.writeFile(ownerFile(reused), `${differentValidIncarnation(liveIncarnation!)}\n`);
			removeStaleConfinedShellContainers(tmpdir);
			expect((await fs.readdir(tmpdir)).sort()).toEqual(
				[own, live, unrecorded, unrelated].map(dir => path.basename(dir)).sort(),
			);
		} finally {
			await fs.rm(tmpdir, { recursive: true, force: true });
		}
	});
	it("keeps the shared container parent outside every confined root, refusing a root that contains it", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-container-parent-")));
		try {
			const container = confinedShellContainer(root);
			const parent = path.dirname(path.dirname(container.home));
			const containingRoot = path.dirname(parent);
			expect(confinedRootRefusal(containingRoot)).toContain("contains gjc's confined shell container directory");
			expect(() => confinedShellContainer(containingRoot)).toThrow(
				"contains gjc's confined shell container directory",
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("fails closed when TMPDIR is inside a confined root, so another root cannot read or modify its container", async () => {
		const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-tmpdir-root-")));
		const rootA = path.join(parent, "a");
		const rootB = path.join(parent, "b");
		const tmpInsideA = path.join(rootA, "tmp");
		await fs.mkdir(tmpInsideA, { recursive: true });
		await fs.mkdir(rootB);
		const confineSandboxUrl = new URL("../src/tools/confine-sandbox.ts", import.meta.url).href;
		const workspaceConfineUrl = new URL("../src/tools/workspace-confine.ts", import.meta.url).href;
		const script = `
const fs = require("node:fs");
const path = require("node:path");
const { confinedShellContainer } = await import(${JSON.stringify(confineSandboxUrl)});
const { WorkspaceConfinement } = await import(${JSON.stringify(workspaceConfineUrl)});
const rootA = ${JSON.stringify(rootA)};
const rootB = ${JSON.stringify(rootB)};
const containerB = confinedShellContainer(rootB);
const privateFile = path.join(containerB.home, "private.txt");
fs.writeFileSync(privateFile, "private");
const confinementA = WorkspaceConfinement.forRoot(rootA);
const outcomes = { parentInsideA: containerB.home.startsWith(rootA + path.sep) };
try { confinementA.verifiedRoot(); outcomes.verified = "allowed"; } catch (error) { outcomes.verified = error instanceof Error ? error.message : String(error); }
try { await confinementA.readFile(privateFile); outcomes.read = "read"; } catch (error) { outcomes.read = error instanceof Error ? error.message : String(error); }
try { await confinementA.writeFile(privateFile, "forged"); outcomes.write = "written"; } catch (error) { outcomes.write = error instanceof Error ? error.message : String(error); }
try { confinedShellContainer(rootA); outcomes.containerA = "created"; } catch (error) { outcomes.containerA = error instanceof Error ? error.message : String(error); }
outcomes.content = fs.readFileSync(privateFile, "utf8");
process.stdout.write(JSON.stringify(outcomes));
`;
		try {
			const proc = Bun.spawn([process.execPath, "-e", script], {
				env: { ...process.env, TMPDIR: tmpInsideA },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
			const outcomes = JSON.parse(stdout) as Record<string, string | boolean>;
			expect(outcomes.parentInsideA).toBe(true);
			expect(outcomes.verified).toContain("contains gjc's confined shell container directory");
			expect(outcomes.read).toContain("contains gjc's confined shell container directory");
			expect(outcomes.write).toContain("contains gjc's confined shell container directory");
			expect(outcomes.containerA).toContain("contains gjc's confined shell container directory");
			expect(outcomes.content).toBe("private");
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});
	it("records this process's incarnation on its container parent", async () => {
		const root = path.join(os.tmpdir(), "confine-owner-identity");
		const expected = processIncarnation(process.pid);
		if (!expected) throw new Error("Expected this process's incarnation to be observable");
		const container = confinedShellContainer(root);
		const parent = path.dirname(path.dirname(container.home));
		const recorded = (await fs.readFile(path.join(parent, CONFINED_CONTAINER_OWNER_FILE), "utf8")).trim();
		expect(recorded).toBe(expected);
	});
	it("keeps a dead process's container when its process sweep fails, so a later sweep can retry", async () => {
		const tmpdir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-sweep-retry-"));
		const kill = vi.spyOn(nativesModule, "confinedSandboxKill").mockImplementation(() => {
			throw new Error("confined processes kept appearing after repeated kills");
		});
		try {
			const exited = Bun.spawn(["true"]);
			await exited.exited;
			const parent = path.join(tmpdir, `gjc-confine-${exited.pid}-dead`);
			await fs.mkdir(path.join(parent, "c-1", "home"), { recursive: true });
			removeStaleConfinedShellContainers(tmpdir);
			expect(kill).toHaveBeenCalledTimes(1);
			expect(await fs.readdir(tmpdir)).toEqual([path.basename(parent)]);

			kill.mockImplementation(() => 0);
			removeStaleConfinedShellContainers(tmpdir);
			expect(await fs.readdir(tmpdir)).toEqual([]);
		} finally {
			kill.mockRestore();
			await fs.rm(tmpdir, { recursive: true, force: true });
		}
	});
	it.skipIf(process.platform !== "darwin")(
		"ends a process a confined command detached, and spares unsandboxed and other containers' processes",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-detached-")));
			const other = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-detached-other-")));
			const unsandboxed = Bun.spawn(["/bin/sleep", "60"]);
			const detachedPids: number[] = [];
			try {
				const ours = await startDetachedSleep(root);
				const theirs = await startDetachedSleep(other);
				detachedPids.push(ours, theirs);
				expect(processAlive(ours)).toBe(true);

				endConfinedContainerProcesses(path.dirname(confinedShellContainer(root).home));

				expect(await waitForExit(ours)).toBe(true);
				expect(processAlive(theirs)).toBe(true);
				expect(unsandboxed.exitCode).toBeNull();
			} finally {
				unsandboxed.kill();
				for (const pid of detachedPids) killQuietly(pid);
				await fs.rm(root, { recursive: true, force: true });
				await fs.rm(other, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"ends the detached processes of a dead process's container before removing it",
		async () => {
			const tmpdir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-stale-procs-")));
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-stale-root-")));
			let detached: number | undefined;
			try {
				const exited = Bun.spawn(["true"]);
				await exited.exited;
				const parent = path.join(tmpdir, `gjc-confine-${exited.pid}-dead`);
				const dir = path.join(parent, "c-1");
				const container = { home: path.join(dir, "home"), tmp: path.join(dir, "tmp") };
				for (const sub of [container.home, container.tmp]) await fs.mkdir(sub, { recursive: true });
				const pidFile = path.join(root, "detached.pid");
				const shell = Bun.spawn(
					[
						"/usr/bin/sandbox-exec",
						"-p",
						confineSandboxProfile(root, container),
						"/bin/sh",
						"-c",
						detachScript(pidFile),
					],
					{ cwd: root, stdout: "ignore", stderr: "ignore" },
				);
				await shell.exited;
				detached = await readPid(pidFile);
				expect(processAlive(detached)).toBe(true);

				removeStaleConfinedShellContainers(tmpdir);

				expect(await waitForExit(detached)).toBe(true);
				expect(await fs.readdir(tmpdir)).toEqual([]);
			} finally {
				if (detached !== undefined) killQuietly(detached);
				await fs.rm(tmpdir, { recursive: true, force: true });
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it("quotes a root containing spaces in the sandbox profile", () => {
		const root = path.join(os.tmpdir(), "My Project");
		expect(confineSandboxProfile(root, confinedShellContainer(root))).toContain("My Project");
	});
	it("refuses a root with an in-root hard link to an outside file, but allows internal links", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-hardlink-"));
		const root = path.join(parent, "repo");
		const outside = path.join(parent, "secret.txt");
		try {
			await fs.mkdir(path.join(root, "nested"), { recursive: true });
			await fs.writeFile(outside, "hidden");
			expect(confinedShellHardLinkRefusal(root)).toBeUndefined();

			const internalA = path.join(root, "internal-a.txt");
			const internalB = path.join(root, "nested", "internal-b.txt");
			await fs.writeFile(internalA, "inside");
			await fs.link(internalA, internalB);
			expect(confinedShellHardLinkRefusal(root)).toBeUndefined();

			const alias = path.join(root, "nested", "outside-alias.txt");
			await fs.link(outside, alias);
			const refusal = confinedShellHardLinkRefusal(root);
			expect(refusal).toContain("hard-linked to a name outside");
			expect(refusal).toContain(alias);

			// Every offending file is named, so a linked tree can be fixed in one pass.
			const secondOutside = path.join(parent, "second.txt");
			const secondAlias = path.join(root, "second-alias.txt");
			await fs.writeFile(secondOutside, "hidden");
			await fs.link(secondOutside, secondAlias);
			const both = confinedShellHardLinkRefusal(root);
			expect(both).toContain("2 files are hard-linked to a name outside");
			expect(both).toContain(alias);
			expect(both).toContain(secondAlias);
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});
	it("refuses a root where a file under .gjc or a bunfig.toml has another name inside it", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-control-alias-"));
		try {
			await fs.mkdir(path.join(root, ".gjc", "state", "sdk"), { recursive: true });
			await fs.mkdir(path.join(root, "sub", ".GJC"), { recursive: true });
			for (const file of [".gjc/config.yml", ".gjc/state/sdk/s.json", "sub/.GJC/a.json", "bunfig.toml"])
				await fs.writeFile(path.join(root, file), "x");
			// Two names, both under .gjc: the profile denies writes to each.
			await fs.link(path.join(root, ".gjc", "config.yml"), path.join(root, ".gjc", "config-copy.yml"));
			expect(confinedShellHardLinkRefusal(root)).toBeUndefined();

			await fs.link(path.join(root, ".gjc", "state", "sdk", "s.json"), path.join(root, "token-alias"));
			const token = confinedShellHardLinkRefusal(root);
			expect(token).toContain("another name inside the root");
			expect(token).toContain(path.join(".gjc", "state", "sdk", "s.json"));

			await fs.link(path.join(root, "sub", ".GJC", "a.json"), path.join(root, "sub", "a-alias.json"));
			await fs.link(path.join(root, "bunfig.toml"), path.join(root, "bun-alias"));
			const all = confinedShellHardLinkRefusal(root);
			expect(all).toContain("3 files under");
			expect(all).toContain("bunfig.toml");
			expect(all).toContain(path.join("sub", ".GJC", "a.json"));
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it.skipIf(process.platform !== "darwin")(
		"refuses to launch a sandboxed shell over an outside hard-link alias",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-hardlink-command-"));
			const root = path.join(parent, "repo");
			const outside = path.join(parent, "secret.txt");
			await fs.mkdir(root);
			await fs.writeFile(outside, "hidden");
			const alias = path.join(root, "alias.txt");
			await fs.link(outside, alias);
			try {
				expect(() => sandboxedShellCommand(`cat ${JSON.stringify(alias)}`, root)).toThrow(/hard-linked/);
				expect(await fs.readFile(outside, "utf8")).toBe("hidden");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it("accepts a Korean directory name in the sandbox profile", () => {
		const root = path.join(os.tmpdir(), "프로젝트");
		expect(confineSandboxProfile(root, confinedShellContainer(root))).toContain("프로젝트");
	});
	it.skipIf(process.platform !== "darwin")(
		"denies a parent path, a dotdot path, and a symlink from inside the sandboxed process",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-sandbox-"));
			const root = path.join(parent, "repo");
			const outside = path.join(os.homedir(), `.gjc-confine-secret-${process.pid}`);
			await fs.mkdir(root);
			await fs.writeFile(outside, "hidden");
			try {
				await fs.writeFile(path.join(root, "visible.txt"), "visible");
				await fs.symlink(outside, path.join(root, "link"));
				const command = sandboxedShellCommand(
					[
						`cat ${JSON.stringify(path.join(root, "visible.txt"))}`,
						`cat ${JSON.stringify(outside)}`,
						`cat ${JSON.stringify(path.join(root, "link"))}`,
					].join("; "),
					root,
				);
				const proc = Bun.spawn(["/bin/sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
				const [stdout, stderr] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(stdout).toContain("visible");
				expect(stdout).not.toContain("hidden");
				expect(stderr).toContain("Operation not permitted");
			} finally {
				await fs.rm(outside, { force: true });
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"denies a sibling under the same temp prefix from inside the sandboxed process",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-sibling-"));
			const root = path.join(parent, "repo");
			const sibling = path.join(parent, "secret.txt");
			await fs.mkdir(root);
			await fs.writeFile(sibling, "hidden");
			await fs.writeFile(path.join(root, "visible.txt"), "visible");
			try {
				const command = sandboxedShellCommand(
					`cat ${JSON.stringify(path.join(root, "visible.txt"))}; cat ${JSON.stringify(sibling)}`,
					root,
				);
				const proc = Bun.spawn(["/bin/sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
				const [stdout, stderr] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(stdout).toContain("visible");
				expect(stdout).not.toContain("hidden");
				expect(stderr).toContain("Operation not permitted");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"denies a relative parent write when the root is under the system temp directory",
		async () => {
			const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-tmp-parent-"));
			const root = path.join(parent, "repo");
			const secret = path.join(parent, "secret.txt");
			await fs.mkdir(root);
			await fs.writeFile(secret, "hidden");
			try {
				const command = sandboxedShellCommand(
					`echo OVERWRITE > ${JSON.stringify(path.join("..", "secret.txt"))}`,
					root,
				);
				const proc = Bun.spawn(["/bin/sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
				await proc.exited;
				expect(await fs.readFile(secret, "utf8")).toBe("hidden");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"runs ordinary shell plumbing without denials inside the sandboxed process",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-plumbing-")));
			try {
				// `/bin/sh` reads its selector link, `> /dev/null` writes a device, and
				// `/etc` is the system configuration link git and TLS clients read.
				const command = sandboxedShellCommand(
					"echo hidden > /dev/null; cat /etc/hosts > /dev/null && echo ok",
					root,
				);
				const proc = Bun.spawn(["/bin/sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect({ stdout, stderr, exitCode }).toEqual({ stdout: "ok\n", stderr: "", exitCode: 0 });
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"runs git in an empty container home, without the host git config",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-git-")));
			try {
				const hostGitConfig = path.join(os.homedir(), ".gitconfig");
				const command = sandboxedShellCommand(
					[
						"git init -q . && echo a > f && git add f",
						"git -c user.name=t -c user.email=t@example.com commit -qm m && echo git-ok",
						"git config --global --list >/dev/null 2>&1 || echo no-global-config",
						`cat ${JSON.stringify(hostGitConfig)} >/dev/null 2>&1 || echo host-config-denied`,
					].join("; "),
					root,
				);
				const proc = Bun.spawn(["/bin/sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
				const [stdout, stderr] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(stdout).toContain("git-ok");
				expect(stdout).toContain("no-global-config");
				expect(stdout).toContain("host-config-denied");
				expect(stderr).not.toContain("xcrun_db");
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"starts from a cleared environment with a private home and temp directory that persist across commands",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-env-")));
			const secretName = `GJC_CONFINE_TEST_SECRET_${process.pid}`;
			process.env[secretName] = "host-credential";
			try {
				const run = async (script: string) => {
					const proc = Bun.spawn(["/bin/sh", "-c", sandboxedShellCommand(script, root, { GJC_CMD: "visible" })], {
						cwd: root,
						stdout: "pipe",
						stderr: "pipe",
					});
					const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
					return stdout;
				};
				const first = await run(
					`echo "[$${secretName}][$GJC_CMD][$HOME][$TMPDIR]"; echo kept > "$HOME/state"; echo t > "$TMPDIR/t" && echo tmp-ok`,
				);
				const second = await run('cat "$HOME/state"');
				const container = confinedShellContainer(root);
				expect(first).toContain(`[][visible][${container.home}][${container.tmp}/]`);
				expect(first).toContain("tmp-ok");
				expect(second).toBe("kept\n");
				expect(container.home.startsWith(root)).toBe(false);
			} finally {
				delete process.env[secretName];
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"keeps the host user's files, shared temp, and host services out of reach",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-host-")));
			try {
				const script = [
					`ls ${JSON.stringify(os.homedir())} >/dev/null 2>&1 || echo home-denied`,
					"ls /tmp/ >/dev/null 2>&1 || echo shared-tmp-denied",
					"ls /Library/Keychains >/dev/null 2>&1 || echo keychains-denied",
					"ls /opt/homebrew/var >/dev/null 2>&1 || echo brew-var-denied",
					`[ -z "$(launchctl list 2>/dev/null)" ] && echo launchd-denied`,
					`[ -z "$(/bin/ps -Eww -o command= -p ${process.pid} 2>/dev/null)" ] && echo host-process-denied`,
				].join("; ");
				const proc = Bun.spawn(["/bin/sh", "-c", sandboxedShellCommand(script, root)], {
					cwd: root,
					stdout: "pipe",
					stderr: "pipe",
				});
				const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
				for (const marker of [
					"home-denied",
					"shared-tmp-denied",
					"keychains-denied",
					"brew-var-denied",
					"launchd-denied",
					"host-process-denied",
				]) {
					expect(stdout).toContain(marker);
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"denies a user's file reached through the /System/Volumes/Data pathname",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-data-volume-")));
			const secret = path.join(os.homedir(), `.gjc-confine-data-secret-${process.pid}`);
			const dataSecret = `/System/Volumes/Data${secret}`;
			await fs.writeFile(secret, "hidden");
			try {
				// The host reads the same file through the Data-volume path; the sandbox must not.
				expect(await fs.readFile(dataSecret, "utf8")).toBe("hidden");
				const proc = Bun.spawn(
					[
						"/bin/sh",
						"-c",
						sandboxedShellCommand(
							`cat ${JSON.stringify(dataSecret)} >/dev/null 2>&1 || echo data-volume-denied`,
							root,
						),
					],
					{ cwd: root, stdout: "pipe", stderr: "pipe" },
				);
				const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
				expect(stdout).toContain("data-volume-denied");
				expect(stdout).not.toContain("hidden");
			} finally {
				await fs.rm(secret, { force: true });
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"runs a bash tool command of a confined session inside the container",
		async () => {
			const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-tool-")));
			const root = path.join(parent, "repo");
			await fs.mkdir(root);
			await fs.writeFile(path.join(parent, "secret.txt"), "hidden");
			const secretName = `GJC_CONFINE_TOOL_SECRET_${process.pid}`;
			process.env[secretName] = "host-credential";
			const harness = createSteerHarness(root);
			try {
				const tool = new BashTool({ ...harness.session, filesystemRoot: root });
				const result = await tool.execute("confined-run", {
					command: `echo "[$${secretName}]"; echo "$HOME"; cat ../secret.txt; echo done`,
					timeout: 30,
				});
				const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
				expect(text).toContain("[]");
				expect(text).toContain(confinedShellContainer(root).home);
				expect(text).not.toContain("hidden");
				expect(text).toContain("Operation not permitted");
				expect(text).toContain("done");
			} finally {
				delete process.env[secretName];
				await harness.manager.dispose();
				AsyncJobManager.resetForTests();
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"routes a confined session's bash tool network reach through session.confineNetworkMode",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-tool-network-")));
			const server = http.createServer((_req, res) => {
				res.writeHead(200);
				res.end("loopback-ok");
			});
			await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			const harness = createSteerHarness(root);
			try {
				const run = async (confineNetworkMode: "none" | "internet" | "open") => {
					const tool = new BashTool({ ...harness.session, filesystemRoot: root, confineNetworkMode });
					const result = await tool.execute("confined-network-run", {
						command: `curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/ || true`,
						timeout: 10,
					});
					return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
				};
				expect(await run("none")).toContain("000");
				expect(await run("internet")).toContain("000");
				expect(await run("open")).toContain("200");
			} finally {
				await new Promise<void>(resolve => server.close(() => resolve()));
				await harness.manager.dispose();
				AsyncJobManager.resetForTests();
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it("keeps PATH entries the sandbox can read and drops host home toolchains", () => {
		const root = path.join(os.tmpdir(), "confine-path");
		const env = confinedShellEnv(
			root,
			{ home: "/c/home", tmp: "/c/tmp" },
			{},
			{ PATH: `/Users/u/.bun/bin:/opt/homebrew/bin:${root}/bin:/usr/bin`, AWS_SECRET_ACCESS_KEY: "x", LANG: "C" },
			"",
		);
		expect(env.PATH).toBe(`/opt/homebrew/bin:${path.resolve(root)}/bin:/usr/bin`);
		expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
		expect(env.LANG).toBe("C");
		expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
	});
	it("lists the selected developer tools ahead of their /usr/bin shims, and only when the sandbox can read them", () => {
		const root = path.join(os.tmpdir(), "confine-path");
		const container = { home: "/c/home", tmp: "/c/tmp" };
		const developerBin = "/Library/Developer/CommandLineTools/usr/bin";
		const pathWith = (hostPath: string | undefined, bin: string) =>
			confinedShellEnv(root, container, {}, { PATH: hostPath }, bin).PATH;
		expect(pathWith("/opt/homebrew/bin:/usr/bin:/bin", developerBin)).toBe(
			`/opt/homebrew/bin:${developerBin}:/usr/bin:/bin`,
		);
		expect(pathWith(undefined, developerBin)).toBe(`${developerBin}:/usr/bin:/bin:/usr/sbin:/sbin`);
		expect(pathWith("/bin", developerBin)).toBe(`/bin:${developerBin}`);
		expect(pathWith("/usr/bin", "/Users/u/Developer/usr/bin")).toBe("/usr/bin");
	});
	it("keeps the macOS Data volume closed after the /System read grant", () => {
		const root = path.join(os.tmpdir(), "confine-profile-data");
		const profile = confineSandboxProfile(root, confinedShellContainer(root));
		const lines = profile.split("\n");
		const systemRead = lines.indexOf('(allow file-read* (subpath "/System"))');
		const dataDeny = lines.findIndex(
			line => line.startsWith("(deny file-read*") && line.includes('(subpath "/System/Volumes/Data")'),
		);
		expect(systemRead).toBeGreaterThanOrEqual(0);
		expect(dataDeny).toBeGreaterThan(systemRead);
		expect(
			lines
				.slice(dataDeny + 1)
				.some(line => line.startsWith("(allow file-read*") && line.includes('(subpath "/System')),
		).toBe(false);
	});
	it("lets the sandbox read the developer-tool cache but never write it, and closes terminal devices", () => {
		const root = path.join(os.tmpdir(), "confine-profile");
		const profile = confineSandboxProfile(root, confinedShellContainer(root));
		expect(profile).toContain('(allow file-read* (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db$"))');
		expect(profile).not.toMatch(/file-write\*[^\n]*xcrun_db/);
		expect(profile).not.toContain("(allow pseudo-tty)");
		const lines = profile.split("\n");
		const terminalDeny = lines.findIndex(line => line.startsWith("(deny") && line.includes("ttys"));
		const devRead = lines.indexOf('(allow file-read* (subpath "/dev"))');
		expect(terminalDeny).toBeGreaterThan(devRead);
		expect(lines.some(line => line.startsWith("(allow") && line.includes("ttys"))).toBe(false);
	});
	it.skipIf(process.platform !== "darwin")(
		"cannot hard-link a readable outside file into the root to write through the link",
		async () => {
			// The profile lets the shell read some files it must not write (the xcrun cache,
			// Homebrew), which the user owns. A link beneath the writable root would be a
			// writable name for one, and the hard-link scan runs only before a command starts.
			const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-link-write-")));
			const root = path.join(parent, "root");
			const readable = path.join(parent, "readable");
			const victim = path.join(readable, "victim");
			try {
				await fs.mkdir(root);
				await fs.mkdir(readable);
				await fs.writeFile(victim, "original\n");
				const profile = `${confineSandboxProfile(root, confinedShellContainer(root))}\n(allow file-read* (subpath ${JSON.stringify(readable)}))`;
				const run = (command: string) =>
					Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-c", command], {
						cwd: root,
						env: {},
					});
				// Controls: the file is readable, and the root accepts links between its own files.
				expect(run(`/bin/cat '${victim}'`).stdout.toString()).toBe("original\n");
				expect(run("echo in > a && /bin/ln a b").exitCode).toBe(0);
				expect(run(`/bin/ln '${victim}' link && echo changed > link`).exitCode).not.toBe(0);
				expect(run(`/bin/ln -s '${victim}' sym; /bin/ln -L sym via && echo changed > via`).exitCode).not.toBe(0);
				expect((await fs.stat(victim)).nlink).toBe(1);
				expect(await fs.readFile(victim, "utf8")).toBe("original\n");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it("refuses an interactive PTY command before any shell or startup file runs", async () => {
		const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-pty-")));
		const root = path.join(parent, "repo");
		const startupMarker = path.join(parent, "startup-ran");
		const commandMarker = path.join(root, "command-ran");
		const startupFile = path.join(root, "startup.sh");
		await fs.mkdir(root);
		await fs.writeFile(startupFile, `touch ${JSON.stringify(startupMarker)}\n`);
		const harness = createSteerHarness(root);
		let overlayOpened = false;
		const ctx = ptyTurnContext();
		const ui = ctx.ui as { custom: (...args: unknown[]) => unknown };
		const custom = ui.custom.bind(ui);
		ui.custom = (...args: unknown[]) => {
			overlayOpened = true;
			return custom(...args);
		};
		try {
			const tool = new BashTool({ ...harness.session, filesystemRoot: root });
			await expect(
				tool.execute(
					"confined-pty",
					{
						command: `touch ${JSON.stringify(commandMarker)}`,
						pty: true,
						timeout: 10,
						env: { BASH_ENV: startupFile, ENV: startupFile },
					},
					undefined,
					undefined,
					ctx,
				),
			).rejects.toThrow("Interactive PTY execution is unavailable in a confined session");
			expect(overlayOpened).toBe(false);
			expect(await Bun.file(startupMarker).exists()).toBe(false);
			expect(await Bun.file(commandMarker).exists()).toBe(false);
		} finally {
			await harness.manager.dispose();
			AsyncJobManager.resetForTests();
			await fs.rm(parent, { recursive: true, force: true });
		}
	});
	it.skipIf(process.platform !== "darwin")(
		"pins the Seatbelt launcher to the trusted absolute executable",
		async () => {
			// A root of its own: the process keeps every root it confines listed for its lifetime.
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-launcher-path-"));
			try {
				expect(sandboxedShellCommand("printf ok", root)).toContain("/usr/bin/sandbox-exec");
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"applies the command's variables inside the sandbox and never to sandbox-exec itself",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-launcher-")));
			try {
				const command = sandboxedShellCommand("true", root, { DYLD_INSERT_LIBRARIES: "/x.dylib" });
				const launcher = command.indexOf("/usr/bin/sandbox-exec");
				// sandbox-exec runs unsandboxed until it applies the profile, so dyld and
				// libmalloc must not see a variable the model chose before then.
				expect(command.slice(0, launcher)).toBe("/usr/bin/env -i ");
				expect(command.indexOf("'DYLD_INSERT_LIBRARIES=/x.dylib'")).toBeGreaterThan(launcher);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"keeps the root and the container directories in place, so no command can swap one for a link",
		async () => {
			const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-pinned-")));
			const root = path.join(parent, "repo");
			await fs.mkdir(root);
			await fs.writeFile(path.join(parent, "secret.txt"), "hidden");
			try {
				const run = async (script: string) => {
					const proc = Bun.spawn(["/bin/sh", "-c", sandboxedShellCommand(script, root)], {
						cwd: root,
						stdout: "pipe",
						stderr: "pipe",
					});
					const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
					return stdout;
				};
				const first = await run(
					[
						'rmdir "$PWD" 2>/dev/null && echo removed-root',
						'mv "$PWD" "$TMPDIR/r" 2>/dev/null && echo moved-root',
						'mv "$HOME" "$TMPDIR/h" 2>/dev/null && echo moved-home',
						'mv "$TMPDIR" "$HOME/t" 2>/dev/null && echo moved-tmp',
						'echo x > "$HOME/f"; rm -rf "$HOME" 2>/dev/null; [ -d "$HOME" ] && echo home-kept',
						'ln -s / "$HOME" 2>/dev/null && echo linked-home',
						"touch . && chmod 755 . && echo root-metadata-ok",
					].join("; "),
				);
				expect(first).not.toMatch(/removed-root|moved-root|moved-home|moved-tmp|linked-home/);
				expect(first).toContain("home-kept");
				expect(first).toContain("root-metadata-ok");
				const second = await run(
					`cat ${JSON.stringify(path.join(parent, "secret.txt"))} 2>/dev/null || echo denied`,
				);
				expect(second).toBe("denied\n");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"refuses to run anything once the root or a container directory is not the one pinned",
		async () => {
			const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-swapped-")));
			const root = path.join(parent, "repo");
			await fs.mkdir(root);
			try {
				sandboxedShellCommand("true", root);
				const { home } = confinedShellContainer(root);
				await fs.rename(home, `${home}.moved`);
				await fs.symlink("/", home);
				expect(() => sandboxedShellCommand("true", root)).toThrow("was moved or replaced");
				await fs.unlink(home);
				await fs.rename(`${home}.moved`, home);
				expect(sandboxedShellCommand("true", root)).toContain("/usr/bin/sandbox-exec");

				await fs.rename(root, path.join(parent, "moved"));
				await fs.symlink(os.homedir(), root);
				expect(() => sandboxedShellCommand("true", root)).toThrow("was moved or replaced");
				await expect(
					confinedAstEdit(root, { rewrites: { "a($A)": "b($A)" }, path: root, dryRun: true }),
				).rejects.toThrow("was moved or replaced");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform !== "darwin")(
		"hides everything under .gjc, SDK endpoints and stored transcripts included, from the shell and the walk worker",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-endpoint-")));
			try {
				for (const dir of [
					path.join(root, ".gjc", "state", "sdk"),
					path.join(root, "sub", ".gjc", "state", "sdk"),
				]) {
					await fs.mkdir(dir, { recursive: true });
					await fs.writeFile(path.join(dir, "s.json"), "endpoint-token");
				}
				await fs.mkdir(path.join(root, ".gjc", "sessions"));
				await fs.writeFile(path.join(root, ".gjc", "sessions", "old.jsonl"), "endpoint-transcript");
				await fs.mkdir(path.join(root, "pkg", ".GJC"), { recursive: true });
				await fs.writeFile(path.join(root, "pkg", ".GJC", "state.json"), "endpoint-workflow");
				await fs.writeFile(path.join(root, "plain.txt"), "endpoint-free");
				const proc = Bun.spawn(
					[
						"/bin/sh",
						"-c",
						sandboxedShellCommand(
							[
								"cat .gjc/state/sdk/s.json 2>/dev/null || echo root-endpoint-denied",
								"cat sub/.gjc/state/sdk/s.json 2>/dev/null || echo nested-endpoint-denied",
								"cat .GJC/sessions/old.jsonl 2>/dev/null || echo transcript-denied",
								"cat pkg/.GJC/state.json 2>/dev/null || echo workflow-denied",
								"ls .gjc >/dev/null 2>&1 || echo listing-denied",
								"test -d .gjc && echo entry-visible",
								"cat plain.txt",
							].join("; "),
							root,
						),
					],
					{ cwd: root, stdout: "pipe", stderr: "pipe" },
				);
				const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
				for (const secret of ["endpoint-token", "endpoint-transcript", "endpoint-workflow"]) {
					expect(stdout).not.toContain(secret);
				}
				for (const marker of [
					"root-endpoint-denied",
					"nested-endpoint-denied",
					"transcript-denied",
					"workflow-denied",
					"listing-denied",
					"entry-visible",
					"endpoint-free",
				]) {
					expect(stdout).toContain(marker);
				}
				const found = await confinedGrep(root)({ pattern: "endpoint", path: root, hidden: true, gitignore: false });
				expect(JSON.stringify(found)).toContain("endpoint-free");
				for (const secret of ["endpoint-token", "endpoint-transcript", "endpoint-workflow"]) {
					expect(JSON.stringify(found)).not.toContain(secret);
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);

	describe("--confine-network modes", () => {
		it('defaults to "none": no IP network rule, but the root/container unix-socket rules stay', () => {
			const root = path.join(os.tmpdir(), "confine-network-none");
			const container = confinedShellContainer(root);
			const profile = confineSandboxProfile(root, container);
			expect(profile).not.toContain('(remote ip "*:*")');
			expect(profile).not.toContain('(local ip "*:*")');
			expect(profile).not.toContain("AF_SYSTEM");
			expect(profile).not.toContain("mDNSResponder");
			expect(profile).toContain(
				`(allow network* (local unix-socket (subpath ${JSON.stringify(path.resolve(root))})))`,
			);
		});
		it('"internet": allows outbound IP and DNS, denies loopback, and never allows inbound or bind', () => {
			const root = path.join(os.tmpdir(), "confine-network-internet");
			const container = confinedShellContainer(root);
			const profile = confineSandboxProfile(root, container, "internet");
			expect(profile).toContain('(allow network-outbound (remote ip "*:*"))');
			expect(profile).toContain('(deny network-outbound (remote ip "localhost:*"))');
			expect(profile.indexOf('(allow network-outbound (remote ip "*:*"))')).toBeLessThan(
				profile.indexOf('(deny network-outbound (remote ip "localhost:*"))'),
			);
			// An IPv4-mapped IPv6 address of this host is not `localhost` to Seatbelt.
			expect(profile.indexOf('(allow network-outbound (remote ip "*:*"))')).toBeLessThan(
				profile.indexOf('(deny network-outbound (remote tcp6 "*:*") (remote udp6 "*:*"))'),
			);
			expect(profile).toContain("AF_SYSTEM");
			expect(profile).toContain("mDNSResponder");
			expect(profile).not.toContain('(allow network-inbound (local ip "*:*"))');
			expect(profile).not.toContain('(allow network-bind (local ip "*:*"))');
		});
		it('"open": allows outbound, inbound, and bind IP networking, matching the pre-confinement default', () => {
			const root = path.join(os.tmpdir(), "confine-network-open");
			const container = confinedShellContainer(root);
			const profile = confineSandboxProfile(root, container, "open");
			expect(profile).toContain('(allow network-outbound (remote ip "*:*"))');
			expect(profile).toContain('(allow network-inbound (local ip "*:*"))');
			expect(profile).toContain('(allow network-bind (local ip "*:*"))');
			expect(profile).not.toContain("localhost");
			expect(profile).toContain("AF_SYSTEM");
			expect(profile).toContain("mDNSResponder");
		});
		it.skipIf(process.platform !== "darwin")(
			"sandboxedShellCommand defaults to the none profile when no mode is given",
			async () => {
				const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-network-default-command-"));
				try {
					const none = sandboxedShellCommand("true", root);
					const explicitNone = sandboxedShellCommand("true", root, undefined, "none");
					// Both embed the same generated profile text (same root/container, same mode).
					expect(none).toBe(explicitNone);
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			},
		);

		const startLoopbackServer = async (): Promise<{ port: number; close: () => Promise<void> }> => {
			const server = http.createServer((_req, res) => {
				res.writeHead(200);
				res.end("loopback-ok");
			});
			// Dual-stack, so an IPv4-mapped IPv6 connection to loopback reaches it too.
			await new Promise<void>(resolve => server.listen(0, "::", resolve));
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			return {
				port,
				close: () =>
					new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))),
			};
		};

		it.skipIf(process.platform !== "darwin")(
			"reaches a loopback server from the confined shell only in open mode, IPv4-mapped included",
			async () => {
				const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-network-probe-")));
				const { port, close } = await startLoopbackServer();
				try {
					const probe = (mode: "none" | "internet" | "open" | undefined) => {
						const command = sandboxedShellCommand(
							[`http://127.0.0.1:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`]
								.map(url => `curl -g -s -m 2 -o /dev/null -w '%{http_code}' '${url}'; echo`)
								.join("; "),
							root,
							undefined,
							mode,
						);
						return new Promise<string>(resolve => {
							const proc = Bun.spawn(["/bin/sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
							new Response(proc.stdout).text().then(resolve);
						});
					};
					expect(await probe("none")).toBe("000\n000\n");
					expect(await probe("internet")).toBe("000\n000\n");
					expect(await probe("open")).toBe("200\n200\n");
				} finally {
					await close();
					await fs.rm(root, { recursive: true, force: true });
				}
			},
		);
		it.skipIf(process.platform !== "darwin")(
			"cannot bind or listen on a TCP port in none or internet mode, but can in open mode",
			async () => {
				const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-network-bind-")));
				try {
					const bindScript =
						"python3 -c \"import socket,sys; s=socket.socket(socket.AF_INET, socket.SOCK_STREAM); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(('127.0.0.1', 0)); s.listen(1); print('bind-ok')\" 2>/dev/null || echo bind-denied";
					const run = (mode: "none" | "internet" | "open") =>
						new Promise<string>(resolve => {
							const command = sandboxedShellCommand(bindScript, root, undefined, mode);
							const proc = Bun.spawn(["/bin/sh", "-c", command], { cwd: root, stdout: "pipe", stderr: "pipe" });
							new Response(proc.stdout).text().then(resolve);
						});
					expect((await run("none")).trim()).toBe("bind-denied");
					expect((await run("internet")).trim()).toBe("bind-denied");
					expect((await run("open")).trim()).toBe("bind-ok");
				} finally {
					await fs.rm(root, { recursive: true, force: true });
				}
			},
		);
	});
});

/** A syntactically valid process incarnation different from `value`, as a reused pid's would be. */
function differentValidIncarnation(value: string): string {
	if (value.startsWith("linux:")) return `linux:${BigInt(value.slice(6)) + 1n}`;
	if (value.startsWith("darwin:")) {
		const [seconds, micros] = value.slice(7).split(":").map(Number);
		return micros < 999_999 ? `darwin:${seconds}:${micros + 1}` : `darwin:${seconds + 1}:0`;
	}
	if (value.startsWith("windows:")) return `windows:${BigInt(value.slice(8)) + 1n}`;
	return "linux:1";
}

/** A command that detaches `sleep 60` into a new session (double fork) and writes its pid to `pidFile`. */
function detachScript(pidFile: string): string {
	return `/usr/bin/perl -e 'use POSIX; fork and exit; POSIX::setsid(); fork and exit; open(my $f, ">", $ARGV[0]) or die; print $f $$; close $f; exec "/bin/sleep", "60"' ${JSON.stringify(pidFile)}`;
}

async function readPid(pidFile: string): Promise<number> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const text = await fs.readFile(pidFile, "utf8").catch(() => "");
		const pid = Number.parseInt(text, 10);
		if (pid > 0) return pid;
		await Bun.sleep(25);
	}
	throw new Error(`no pid in ${pidFile}`);
}

/** Run `detachScript` through the confined shell of `root` and return the detached pid. */
async function startDetachedSleep(root: string): Promise<number> {
	const pidFile = path.join(root, "detached.pid");
	const shell = Bun.spawn(["/bin/sh", "-c", sandboxedShellCommand(detachScript(pidFile), root)], {
		cwd: root,
		stdout: "ignore",
		stderr: "ignore",
	});
	await shell.exited;
	return readPid(pidFile);
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForExit(pid: number): Promise<boolean> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (!processAlive(pid)) return true;
		await Bun.sleep(25);
	}
	return false;
}

function killQuietly(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Already gone.
	}
}
