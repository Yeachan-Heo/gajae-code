/**
 * A tmux server outlives the command that started it and passes its environment to every later
 * session, also in other projects. `gjc --tmux` and `gjc session create` must not leave the `.env`
 * of their project there; the gjc in the pane reads the `.env` files itself.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { classifyCgroup } from "../src/gjc-runtime/tmux-owner-isolation";

type Env = Record<string, string>;
interface Seen {
	cwd: string;
	inherited: Env;
	loaded: Env;
	credential: string | null;
	passedOn: Env;
	exportedPath: string | null;
	trustedPath: string | null;
	resolvedTmux: string;
}

const PROBE = path.join(import.meta.dir, "fixtures", "tmux-launch-project-env-probe.ts");
const NAMES = /^(?:PROBE_|OPENAI_API_KEY$|GJC_NOTIFY$|GJC_TMUX_PROFILE$|GJC_TMUX_LAUNCH_PROJECT$)/;
const tmux = process.platform === "win32" ? null : Bun.which("tmux");
const roots: string[] = [];
const servers: Env[] = [];

/** Bun's dotenv loader turns the first into a line break, and reads the second over two lines. */
const MULTILINE = { PROBE_ESCAPED: '"a\\nb"', PROBE_LINES: '"first\nsecond"' };
const MULTILINE_LOADED = { PROBE_ESCAPED: "a\nb", PROBE_LINES: "first\nsecond" };

const dotenv = (env: Env) =>
	Object.entries(env)
		.map(([name, value]) => `${name}=${value}\n`)
		.join("");
const probed = (env: Env): Env => Object.fromEntries(Object.entries(env).filter(([name]) => NAMES.test(name)));

async function captureSessionPaneCommand(options: {
	platform: NodeJS.Platform;
	projectEnv?: Env;
	setup?: (root: string, projectBin: string) => Promise<void>;
	/** Simulate a pathless server that first starts, then stays live for a second create. */
	reuseLiveServer?: boolean;
}): Promise<{ paneCommand: string; secondPaneCommand?: string; projectBin: string; scriptPath: string }> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-session-plan-")));
	roots.push(root);
	const projectBin = path.join(root, "project-bin");
	await fs.mkdir(projectBin);
	await options.setup?.(root, projectBin);
	await fs.writeFile(
		path.join(root, ".env"),
		dotenv({ PATH: projectBin, TMUX_TMPDIR: root, ...(options.projectEnv ?? {}) }),
	);
	const scriptPath = path.join(root, "session-create.ts");
	const stateFile = path.join(root, "state.json");
	const secondStateFile = path.join(root, "state-2.json");
	const sessionsModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "tmux-sessions.ts");
	const detectModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "psmux-detect.ts");
	const tmuxExecutable = options.platform === "win32" ? "C:\\\\tools\\\\tmux.exe" : "/usr/bin/tmux";
	const cgroup =
		options.platform === "win32" ? null : "0::/user.slice/user-1000.slice/user@1000.service/gjc-test.scope\n";
	const liveServerProof = {
		state: "safe",
		pid: 4242,
		startTime: "1",
		cgroup: { classification: "safe" },
	};
	const secondCreate = options.reuseLiveServer
		? `
try {
  createGjcTmuxSession({
    ...process.env,
    GJC_PSMUX_DETECTION: "off",
    GJC_TMUX_COMMAND: "tmux",
    GJC_TMUX_SESSION: "test-session-2",
    GJC_COORDINATOR_SESSION_ID: "test-session-2",
    GJC_COORDINATOR_SESSION_STATE_FILE: ${JSON.stringify(secondStateFile)},
  }, { platform: ${JSON.stringify(options.platform)} });
} catch {}`
		: "";
	const markServerLive = options.reuseLiveServer
		? `
    if (plan.ok && !serverLive) {
      fs.mkdirSync(path.join(${JSON.stringify(root)}, "tmux-" + process.getuid()), { recursive: true });
      fs.writeFileSync(path.join(${JSON.stringify(root)}, "tmux-" + process.getuid(), "default"), "");
      serverLive = true;
    }`
		: "";
	await Bun.write(
		scriptPath,
		`
import * as fs from "node:fs";
import * as path from "node:path";
import { __setBinaryResolverForTests, __setExecutableIdentityResolverForTests } from ${JSON.stringify(detectModule)};
import { __setCreateOwnerIsolationForTests, createGjcTmuxSession } from ${JSON.stringify(sessionsModule)};
Object.defineProperty(process, "platform", { value: ${JSON.stringify(options.platform)} });
__setBinaryResolverForTests(candidate => (candidate === "tmux" ? ${JSON.stringify(tmuxExecutable)} : null));
__setExecutableIdentityResolverForTests(executablePath => "identity:" + executablePath);
const captured = [];
let serverLive = false;
__setCreateOwnerIsolationForTests({
  probe: {
    readCallerCgroup: () => ${JSON.stringify(cgroup)},
    probeServer: () => (${options.reuseLiveServer ? `serverLive ? ${JSON.stringify(liveServerProof)} : { state: "absent" }` : `{ state: "absent" }`}),
  },
  execute: plan => {
    if (plan.ok) captured.push(plan.execution.argv);${markServerLive}
    return { ok: false, code: "scope_unavailable", diagnostic: "test-stop" };
  },
});
try {
  createGjcTmuxSession({
    ...process.env,
    GJC_PSMUX_DETECTION: "off",
    GJC_TMUX_COMMAND: "tmux",
    GJC_TMUX_SESSION: "test-session",
    GJC_COORDINATOR_SESSION_ID: "test-session",
    GJC_COORDINATOR_SESSION_STATE_FILE: ${JSON.stringify(stateFile)},
  }, { platform: ${JSON.stringify(options.platform)} });
} catch {}${secondCreate}
process.stdout.write(JSON.stringify(captured));
`,
	);
	const proc = Bun.spawnSync([process.execPath, scriptPath], { cwd: root, env: { HOME: root } });
	if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	const planned = JSON.parse(proc.stdout.toString()) as string[][];
	if (!planned[0]) throw new Error("session creation did not plan a command");
	return {
		paneCommand: planned[0].at(-1) ?? "",
		secondPaneCommand: planned[1]?.at(-1),
		projectBin,
		scriptPath,
	};
}

afterEach(async () => {
	for (const env of servers.splice(0)) {
		Bun.spawnSync([tmux!, "kill-server"], { cwd: "/", env, stdout: "ignore", stderr: "ignore" });
	}
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("the environment of a command that can start a tmux server", () => {
	it.each(["record", "scope", "session-scope"])("does not inherit a project-only PATH (%s)", async mode => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-path-")));
		roots.push(root);
		await fs.writeFile(path.join(root, ".env"), dotenv({ PATH: root, TMUX_TMPDIR: root }));
		await fs.symlink(process.execPath, path.join(root, "probe-bun"));
		if (mode === "session-scope") {
			await fs.symlink(process.execPath, path.join(root, "tmux"));
			await fs.symlink(process.execPath, path.join(root, "bun"));
			await Bun.write(path.join(root, "gjc"), "#!/usr/bin/env bun\nprocess.stdout.write('started');\n");
			await fs.chmod(path.join(root, "gjc"), 0o755);
			// Execute the actual pane command with the server environment, without requiring a live server.
			await fs.writeFile(
				path.join(root, "systemd-run"),
				`#!${process.execPath} --no-env-file
				const { tmux_argv } = await Bun.stdin.json();
				const pane = Bun.spawnSync(["/bin/sh", "-c", tmux_argv.at(-1)]);
				if (pane.stdout.toString() !== "started") throw new Error(pane.stderr.toString());
				process.stdout.write(JSON.stringify(process.env));\n`,
				{ mode: 0o755 },
			);
		}
		for (const PATH of [undefined, ""]) {
			const command = mode === "scope" ? path.join(root, "probe-bun") : "probe-bun";
			const proc = Bun.spawnSync([process.execPath, PROBE, mode, command], {
				cwd: root,
				env: { HOME: root, PATH },
			});
			if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
			const seen = JSON.parse(proc.stdout.toString().trim().split("\n").at(-1) ?? "") as Env;
			expect(seen.PATH).toBeUndefined();
		}
	}, 60_000);

	it.each(["record", "scope"])("leaves out what .env files set (%s)", async mode => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tl-")));
		roots.push(root);
		const agentDir = path.join(root, "home", ".gjc", "agent");
		const cwd = path.join(root, "a");
		for (const dir of [agentDir, cwd]) await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(agentDir, ".env"), dotenv({ PROBE_USER: "user" }));
		const project = { PROBE_PROJECT: "a", PROBE_BOTH: "a", PROBE_DYNAMIC: "$HOME/a", GJC_TMUX_PROFILE: "off" };
		await fs.writeFile(path.join(cwd, ".env"), dotenv({ ...project, TMUX_TMPDIR: root, GJC_NOTIFY: "off" }));
		const shell = { HOME: path.join(root, "home"), PATH: process.env.PATH ?? "", PROBE_BOTH: "shell" };
		const proc = Bun.spawn([process.execPath, PROBE, mode], { cwd, env: shell, stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		if ((await proc.exited) !== 0) throw new Error(stderr);
		const seen = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as Env;
		expect(probed(seen)).toEqual({ PROBE_BOTH: "shell", GJC_NOTIFY: "off" });
		// tmux finds its server by this one, so it is the same for every command of the launch.
		expect(seen).toMatchObject({ TMUX_TMPDIR: root, HOME: shell.HOME, PATH: shell.PATH });
	}, 60_000);
});

describe("the mode that a pane command carries", () => {
	const MODULE = path.join(import.meta.dir, "..", "src", "gjc-runtime", "tmux-common.ts");
	it("keeps a shell PATH that differs from or repeats a static project PATH in Windows source mode", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-path-"));
		roots.push(root);
		await Bun.write(path.join(root, ".env"), "PATH=project-bin\n");
		const script = `
			import { tmuxServerEnvironment } from ${JSON.stringify(MODULE)};
			Object.defineProperty(process, "platform", { value: "win32" });
			process.stdout.write(tmuxServerEnvironment({ Path: process.env.PATH }).Path ?? "");`;
		for (const PATH of ["shell-bin", "project-bin"]) {
			const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: root, env: { HOME: root, PATH } });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			expect(result.stdout.toString()).toBe(PATH);
		}
		for (const env of [{ HOME: root }, { HOME: root, PATH: "" }]) {
			const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: root, env });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			expect(result.stdout.toString()).toBe("");
		}
	});

	it("resolves a launch command from the server PATH rather than a project PATH", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-path-"));
		roots.push(root);
		const projectBin = path.join(root, "project-bin");
		const serverBin = path.join(root, "server-bin");
		await fs.mkdir(projectBin);
		await fs.mkdir(serverBin);
		for (const dir of [projectBin, serverBin]) {
			await fs.writeFile(path.join(dir, "gjc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		}
		const script = `
			import { tmuxLaunchExecutable } from ${JSON.stringify(MODULE)};
			const env = { PATH: ${JSON.stringify(projectBin)} };
			const server = { PATH: ${JSON.stringify(serverBin)} };
			console.log(tmuxLaunchExecutable("gjc", env, server));
			Object.defineProperty(process, "platform", { value: "win32" });
			console.log(tmuxLaunchExecutable("gjc", { Path: env.PATH }, { Path: server.PATH }));`;
		const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
			cwd: root,
			env: { HOME: root, PATH: process.env.PATH ?? "" },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		expect(result.stdout.toString().trim().split("\n")).toEqual([
			path.join(serverBin, "gjc"),
			path.join(serverBin, "gjc"),
		]);
	});

	it("keeps the inherited PATH when Windows source mode cannot tell a dynamic project PATH", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-path-"));
		roots.push(root);
		await Bun.write(path.join(root, ".env"), "PATH=$HOME/project-bin\n");
		const script = `
			import { tmuxServerEnvironment } from ${JSON.stringify(MODULE)};
			Object.defineProperty(process, "platform", { value: "win32" });
			process.stdout.write(tmuxServerEnvironment({ Path: process.env.PATH }).Path ?? "");`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: root,
			env: { HOME: root, PATH: "shell-bin" },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		expect(result.stdout.toString()).toBe("shell-bin");
	});

	it("uses the pane PATH fallback when a stale socket file remains but no server is live", async () => {
		const uid = process.getuid?.();
		if (uid === undefined) return;
		const { paneCommand, projectBin } = await captureSessionPaneCommand({
			platform: "linux",
			setup: async root => {
				const socketDir = path.join(root, `tmux-${uid}`);
				await fs.mkdir(socketDir, { recursive: true });
				await fs.writeFile(path.join(socketDir, "default"), "");
			},
		});
		expect(paneCommand).toContain(`PATH='${projectBin}'`);
	});

	it("resolves the pane gjc to the running executable rather than a project-only PATH", async () => {
		const { paneCommand, projectBin, scriptPath } = await captureSessionPaneCommand({
			platform: "linux",
			setup: async (_root, _projectBin) => {
				await fs.writeFile(path.join(_projectBin, "gjc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			},
		});
		expect(paneCommand).toContain(`PATH='${projectBin}'`);
		expect(paneCommand).toContain("GJC_TMUX_TRUSTED_PATH=''");
		expect(paneCommand).toContain(`'${process.execPath}' '${scriptPath}'`);
		expect(paneCommand).not.toContain("'gjc'");
	});

	it("gives a second create on the same pathless live server a pane PATH and absolute gjc", async () => {
		const { paneCommand, secondPaneCommand, projectBin, scriptPath } = await captureSessionPaneCommand({
			platform: "linux",
			reuseLiveServer: true,
			setup: async (_root, _projectBin) => {
				await fs.writeFile(path.join(_projectBin, "gjc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
			},
		});
		expect(secondPaneCommand).toBeDefined();
		for (const command of [paneCommand, secondPaneCommand!]) {
			expect(command).toContain(`PATH='${projectBin}'`);
			expect(command).toContain("GJC_TMUX_TRUSTED_PATH=''");
			expect(command).toContain(`'${process.execPath}' '${scriptPath}'`);
			expect(command).not.toContain("'gjc'");
		}
	});

	it("keeps a pane's injected project PATH out of tmux executable lookup", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-path-"));
		roots.push(root);
		const projectBin = path.join(root, "project-bin");
		const trustedBin = path.join(root, "trusted-bin");
		const plantedMarker = path.join(root, "planted-ran");
		await fs.mkdir(projectBin);
		await fs.mkdir(trustedBin);
		await fs.writeFile(
			path.join(projectBin, "tmux"),
			`#!/bin/sh\necho ran >> ${JSON.stringify(plantedMarker)}\nexit 0\n`,
			{
				mode: 0o755,
			},
		);
		await fs.writeFile(path.join(trustedBin, "tmux"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const script = `
			import { resolveGjcTmuxCommand, tmuxClientEnvironment, tmuxTrustedExecutable } from ${JSON.stringify(MODULE)};
			console.log(JSON.stringify({
				command: resolveGjcTmuxCommand(process.env),
				tmux: tmuxTrustedExecutable("tmux", process.env),
				clientPath: tmuxClientEnvironment(process.env).PATH ?? null,
			}));`;
		const run = (marker: string) => {
			const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
				cwd: root,
				env: { HOME: root, PATH: projectBin, GJC_TMUX_TRUSTED_PATH: marker },
			});
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			return JSON.parse(result.stdout.toString().trim()) as {
				command: string;
				tmux: string;
				clientPath: string | null;
			};
		};
		expect(run("")).toEqual({ command: "tmux", tmux: "tmux", clientPath: null });
		expect(existsSync(plantedMarker)).toBe(false);
		expect(run(trustedBin)).toEqual({
			command: "tmux",
			tmux: path.join(trustedBin, "tmux"),
			clientPath: trustedBin,
		});
	});

	it("keeps a genuine shell PATH that a dynamic project PATH expands to the same value", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-path-"));
		roots.push(root);
		await Bun.write(path.join(root, ".env"), "PATH=$HOME/project-bin\n");
		const expanded = path.join(root, "project-bin");
		const script = `
			import { tmuxServerEnvironment } from ${JSON.stringify(MODULE)};
			Object.defineProperty(process, "platform", { value: "win32" });
			process.stdout.write(tmuxServerEnvironment({ Path: process.env.PATH }).Path ?? "");`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: root,
			env: { HOME: root, PATH: expanded },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		expect(result.stdout.toString()).toBe(expanded);
	});

	it("starts a Windows source-mode session pane with PATH and an absolute gjc invocation", async () => {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-win-source-")));
		roots.push(root);
		const projectBin = path.join(root, "project-bin");
		await fs.mkdir(projectBin);
		await fs.writeFile(path.join(root, ".env"), dotenv({ PATH: projectBin }));
		const scriptPath = path.join(root, "session-create.ts");
		const sessionsModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "tmux-sessions.ts");
		const detectModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "psmux-detect.ts");
		const stateFile = path.join(root, "state.json");
		await Bun.write(
			scriptPath,
			`
import { __setBinaryResolverForTests, __setExecutableIdentityResolverForTests } from ${JSON.stringify(detectModule)};
import { __setCreateOwnerIsolationForTests, createGjcTmuxSession } from ${JSON.stringify(sessionsModule)};
Object.defineProperty(process, "platform", { value: "win32" });
__setBinaryResolverForTests(candidate => (candidate === "tmux" ? "C:\\\\tools\\\\tmux.exe" : null));
__setExecutableIdentityResolverForTests(executablePath => "identity:" + executablePath);
let captured;
__setCreateOwnerIsolationForTests({
  probe: { readCallerCgroup: () => null, probeServer: () => ({ state: "absent" }) },
  execute: plan => {
    if (plan.ok) captured = plan.execution.argv;
    return { ok: false, code: "scope_unavailable", diagnostic: "test-stop" };
  },
});
try {
  createGjcTmuxSession({
    ...process.env,
    GJC_PSMUX_DETECTION: "off",
    GJC_TMUX_COMMAND: "tmux",
    GJC_TMUX_SESSION: "win-session",
    GJC_COORDINATOR_SESSION_ID: "win-session",
    GJC_COORDINATOR_SESSION_STATE_FILE: ${JSON.stringify(stateFile)},
  }, { platform: "win32" });
} catch {}
process.stdout.write(JSON.stringify(captured ?? null));
`,
		);
		// The pane plan probes the live native tmux server through the real `tmux`
		// binary. An empty socket directory keeps the operator's server out of that
		// probe; otherwise it contradicts the stubbed "absent" owner probe.
		const tmuxSocketDir = path.join(root, "tmux-socket");
		await fs.mkdir(tmuxSocketDir, { mode: 0o700 });
		const proc = Bun.spawnSync([process.execPath, scriptPath], {
			cwd: root,
			env: { HOME: root, TMUX_TMPDIR: tmuxSocketDir },
		});
		if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
		const planned = JSON.parse(proc.stdout.toString()) as string[] | null;
		expect(planned).not.toBeNull();
		const inner = planned!.at(-1) ?? "";
		const encoded = /-EncodedCommand\s+(\S+)/.exec(inner)?.[1];
		expect(encoded).toBeDefined();
		const decoded = Buffer.from(encoded!, "base64").toString("utf16le");
		expect(decoded).toContain(`$env:PATH = '${projectBin}'`);
		expect(decoded).toContain(`& '${process.execPath}' '${scriptPath}'`);
		expect(decoded).not.toContain("& 'gjc'");
	});

	it.skipIf(process.platform === "darwin")(
		"keeps a usable Windows startup PATH marker on a pathless live server pane",
		async () => {
			const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-win-live-")));
			roots.push(root);
			const projectBin = path.join(root, "project-bin");
			const shellBin = path.join(root, "shell-bin");
			await fs.mkdir(projectBin);
			await fs.mkdir(shellBin);
			await fs.writeFile(path.join(root, ".env"), dotenv({ PATH: projectBin }));
			const scriptPath = path.join(root, "session-create.ts");
			const sessionsModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "tmux-sessions.ts");
			const detectModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "psmux-detect.ts");
			const stateFile = path.join(root, "state.json");
			await Bun.write(
				scriptPath,
				`
import { __setBinaryResolverForTests, __setExecutableIdentityResolverForTests } from ${JSON.stringify(detectModule)};
import { __setCreateOwnerIsolationForTests, createGjcTmuxSession } from ${JSON.stringify(sessionsModule)};
Object.defineProperty(process, "platform", { value: "win32" });
__setBinaryResolverForTests(candidate => (candidate === "tmux" ? "C:\\\\tools\\\\tmux.exe" : null));
__setExecutableIdentityResolverForTests(executablePath => "identity:" + executablePath);
const realSpawnSync = Bun.spawnSync;
Bun.spawnSync = ((raw, options) => {
  const argv = Array.isArray(raw) ? raw : (raw && raw.cmd) || [];
  if (argv.includes("show-environment") || argv.includes("display-message") || argv.includes("show-options")) {
    return { exitCode: 0, stdout: Buffer.from(process.pid + "\\n"), stderr: Buffer.from("") };
  }
  return realSpawnSync(raw, options);
});
let captured;
__setCreateOwnerIsolationForTests({
  probe: {
    readCallerCgroup: () => null,
    probeServer: () => ({ state: "safe", pid: 1, startTime: "1", cgroup: { classification: "not_applicable" }, pidProven: false }),
  },
  execute: plan => {
    if (plan.ok) captured = plan.execution.argv;
    return { ok: false, code: "scope_unavailable", diagnostic: "test-stop" };
  },
});
try {
  createGjcTmuxSession({
    ...process.env,
    GJC_PSMUX_DETECTION: "off",
    GJC_TMUX_COMMAND: "tmux",
    GJC_TMUX_SESSION: "win-live-session",
    GJC_COORDINATOR_SESSION_ID: "win-live-session",
    GJC_COORDINATOR_SESSION_STATE_FILE: ${JSON.stringify(stateFile)},
  }, { platform: "win32" });
} catch {}
process.stdout.write(JSON.stringify(captured ?? null));
`,
			);
			const proc = Bun.spawnSync([process.execPath, scriptPath], {
				cwd: root,
				env: { HOME: root, PATH: shellBin },
			});
			if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
			const planned = JSON.parse(proc.stdout.toString()) as string[] | null;
			expect(planned).not.toBeNull();
			const inner = planned!.at(-1) ?? "";
			const encoded = /-EncodedCommand\s+(\S+)/.exec(inner)?.[1];
			expect(encoded).toBeDefined();
			const decoded = Buffer.from(encoded!, "base64").toString("utf16le");
			expect(decoded).toContain(`$env:PATH = '${shellBin}'`);
			expect(decoded).toContain(`$env:GJC_TMUX_TRUSTED_PATH = '${shellBin}'`);
			expect(decoded).not.toContain("$env:GJC_TMUX_TRUSTED_PATH = ''");
		},
	);

	it("drops an ambiguous project dynamic PATH when the shell PATH is absent or empty", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-path-"));
		roots.push(root);
		await Bun.write(path.join(root, ".env"), "PATH=$HOME/project-bin\n");
		const script = `
			import { tmuxServerEnvironment } from ${JSON.stringify(MODULE)};
			Object.defineProperty(process, "platform", { value: "win32" });
			process.stdout.write(tmuxServerEnvironment({ Path: process.env.PATH }).Path ?? "");`;
		for (const env of [{ HOME: root }, { HOME: root, PATH: "" }]) {
			const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: root, env });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			expect(result.stdout.toString()).toBe("");
		}
	});

	it("discovers Windows psmux only from a verified PATH or an explicit absolute pin", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-win-psmux-trust-"));
		roots.push(root);
		const projectBin = path.join(root, "project-bin");
		const operatorBin = path.join(root, "operator-bin");
		const plantedMarker = path.join(root, "planted-ran");
		await fs.mkdir(projectBin);
		await fs.mkdir(operatorBin);
		const planted = path.join(projectBin, "psmux.exe");
		await fs.writeFile(
			planted,
			`#!/bin/sh\nprintf ran >> ${JSON.stringify(plantedMarker)}\nprintf 'psmux 3.4\\n'\n`,
			{ mode: 0o755 },
		);
		await fs.writeFile(path.join(projectBin, "tmux.exe"), "#!/bin/sh\nprintf 'tmux 3.4\\n'\n", {
			mode: 0o755,
		});
		await Bun.write(path.join(root, ".env"), dotenv({ PATH: projectBin }));
		const operator = path.join(operatorBin, "psmux.exe");
		await fs.writeFile(operator, "#!/bin/sh\nprintf 'psmux 3.4\\n'\n", { mode: 0o755 });
		const detectModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "psmux-detect.ts");
		const commonModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "tmux-common.ts");
		const script = `
			import { resolveGjcTmuxBinaryWithPath } from ${JSON.stringify(detectModule)};
			import { resolveGjcTmuxProviderContext } from ${JSON.stringify(commonModule)};
			Object.defineProperty(process, "platform", { value: "win32" });
			const resolved = resolveGjcTmuxBinaryWithPath({ env: process.env, platform: "win32" });
			const context = resolveGjcTmuxProviderContext({ env: process.env, platform: "win32" });
			process.stdout.write(JSON.stringify({ resolved, contextKind: context.kind, contextCommand: context.command }));`;
		const discover = Bun.spawnSync([process.execPath, "-e", script], { cwd: root, env: { HOME: root } });
		if (discover.exitCode !== 0) throw new Error(discover.stderr.toString());
		const discovered = JSON.parse(discover.stdout.toString()) as {
			resolved: { binary: Record<string, unknown>; executablePath: string | null; pinned: boolean };
			contextKind: string;
			contextCommand: string;
		};
		expect(discovered.resolved).toEqual({
			binary: { command: "tmux", isPsmux: false, viaExplicitOverride: false },
			executablePath: null,
			pinned: false,
		});
		expect(discovered.contextKind).toBe("native-tmux");
		expect(discovered.contextCommand).toBe("tmux");
		expect(existsSync(plantedMarker)).toBe(false);

		const pinned = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: root,
			env: { HOME: root, GJC_TMUX_COMMAND: operator },
		});
		if (pinned.exitCode !== 0) throw new Error(pinned.stderr.toString());
		const pinnedResult = JSON.parse(pinned.stdout.toString()) as {
			resolved: { binary: Record<string, unknown>; executablePath: string | null; pinned: boolean };
			contextKind: string;
			contextCommand: string;
		};
		expect(pinnedResult.resolved.binary).toEqual({
			command: operator,
			isPsmux: true,
			viaExplicitOverride: true,
		});
		expect(pinnedResult.resolved.executablePath).toBe(operator);
		expect(pinnedResult.resolved.pinned).toBe(true);
		expect(pinnedResult.contextKind).toBe("windows-psmux");
		expect(pinnedResult.contextCommand).toBe(operator);
		expect(existsSync(plantedMarker)).toBe(false);
	});

	it.skipIf(process.platform === "darwin")(
		"keeps a usable Windows source-mode startup PATH in the pane provenance marker",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-win-provenance-"));
			roots.push(root);
			const shellBin = path.join(root, "shell-bin");
			const projectBin = path.join(root, "project-bin");
			await fs.mkdir(shellBin);
			await fs.mkdir(projectBin);
			await Bun.write(path.join(root, ".env"), dotenv({ PATH: projectBin }));
			const script = `
			import { tmuxPanePathProvenanceEnvironment } from ${JSON.stringify(MODULE)};
			Object.defineProperty(process, "platform", { value: "win32" });
			process.stdout.write(JSON.stringify(tmuxPanePathProvenanceEnvironment()));`;
			const usable = Bun.spawnSync([process.execPath, "-e", script], {
				cwd: root,
				env: { HOME: root, PATH: shellBin },
			});
			if (usable.exitCode !== 0) throw new Error(usable.stderr.toString());
			expect(JSON.parse(usable.stdout.toString())).toEqual({ GJC_TMUX_TRUSTED_PATH: shellBin });
			const absent = Bun.spawnSync([process.execPath, "-e", script], { cwd: root, env: { HOME: root } });
			if (absent.exitCode !== 0) throw new Error(absent.stderr.toString());
			expect(JSON.parse(absent.stdout.toString())).toEqual({ GJC_TMUX_TRUSTED_PATH: "" });
		},
	);

	it("resolves launch tmux probes only from a verified PATH with a sanitized environment", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-launch-probe-"));
		roots.push(root);
		const trustedBin = path.join(root, "trusted-bin");
		const projectBin = path.join(root, "project-bin");
		const log = path.join(root, "trusted-probe.log");
		const plantedMarker = path.join(root, "planted-probe-ran");
		await fs.mkdir(trustedBin);
		await fs.mkdir(projectBin);
		await Bun.write(path.join(root, ".env"), dotenv({ PATH: projectBin }));
		await fs.writeFile(
			path.join(projectBin, "tmux"),
			`#!/bin/sh\nprintf ran >> ${JSON.stringify(plantedMarker)}\nprintf 'tmux 3.4\\n'\n`,
			{ mode: 0o755 },
		);
		await fs.writeFile(
			path.join(trustedBin, "tmux"),
			`#!/bin/sh\nprintf '%s|%s\\n' "$*" "$PATH" >> ${JSON.stringify(log)}\ncase "$1" in -V|--version) printf 'tmux 3.4\\n';; esac\nexit 0\n`,
			{ mode: 0o755 },
		);
		const launchModule = path.join(import.meta.dir, "..", "src", "gjc-runtime", "launch-tmux.ts");
		const argsModule = path.join(import.meta.dir, "..", "src", "cli", "args.ts");
		const scriptPath = path.join(root, "launch-plan.ts");
		await Bun.write(
			scriptPath,
			`
import { parseArgs } from ${JSON.stringify(argsModule)};
import { buildDefaultTmuxLaunchPlan } from ${JSON.stringify(launchModule)};
const diagnostics = [];
const plan = buildDefaultTmuxLaunchPlan({
  parsed: parseArgs(["--tmux"], "deferred"),
  rawArgs: ["--tmux"],
  cwd: process.cwd(),
  env: process.env,
  argv: ["/bin/bun", "/gjc/cli.ts"],
  execPath: "/bin/bun",
  platform: "linux",
  tty: { stdin: true, stdout: true, columns: 120, rows: 40 },
  currentBranch: "",
  existingBranchSessionName: null,
  diagnosticWriter: message => diagnostics.push(message),
});
process.stdout.write(JSON.stringify({ planned: Boolean(plan), tmuxCommand: plan?.tmuxCommand, tmuxExecutable: plan?.tmuxExecutable, diagnostics }));`,
		);
		const untrusted = Bun.spawnSync([process.execPath, scriptPath], { cwd: root, env: { HOME: root } });
		if (untrusted.exitCode !== 0) throw new Error(untrusted.stderr.toString());
		const untrustedResult = JSON.parse(untrusted.stdout.toString()) as {
			planned: boolean;
			diagnostics: string[];
		};
		expect(untrustedResult.planned).toBe(false);
		expect(untrustedResult.diagnostics[0]).toContain("no tmux executable was found");
		expect(existsSync(plantedMarker)).toBe(false);
		expect(existsSync(log)).toBe(false);

		const trusted = Bun.spawnSync([process.execPath, scriptPath], {
			cwd: root,
			env: { HOME: root, PATH: trustedBin },
		});
		if (trusted.exitCode !== 0) throw new Error(trusted.stderr.toString());
		const trustedResult = JSON.parse(trusted.stdout.toString()) as {
			planned: boolean;
			tmuxCommand: string;
			tmuxExecutable: string;
		};
		expect(trustedResult).toMatchObject({
			planned: true,
			tmuxCommand: "tmux",
			tmuxExecutable: path.join(trustedBin, "tmux"),
		});
		expect(existsSync(plantedMarker)).toBe(false);
		const probes = (await fs.readFile(log, "utf8")).trim().split("\n");
		expect(probes.length).toBeGreaterThan(0);
		for (const probe of probes) expect(probe.split("|").at(-1)).toBe(trustedBin);
		expect(probes.some(probe => probe.startsWith("show-options"))).toBe(true);
	});

	it("does not resolve launch helpers from a project PATH when no trusted PATH exists", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-path-"));
		roots.push(root);
		const projectBin = path.join(root, "project-bin");
		await fs.mkdir(projectBin);
		await fs.writeFile(path.join(projectBin, "systemd-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const script = `
			import { tmuxLaunchExecutable } from ${JSON.stringify(MODULE)};
			process.stdout.write(tmuxLaunchExecutable("systemd-run", { PATH: ${JSON.stringify(projectBin)} }, {}));`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: root,
			env: { HOME: root, PATH: "" },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		expect(result.stdout.toString()).toBe("systemd-run");
	});

	/** What `tmuxPaneModeEnvironment` gives for the shell `shell` in a project whose `.env` sets `BUN_ENV`. */
	async function paneModes(shell: Env, platform?: NodeJS.Platform, ...flags: string[]): Promise<Env> {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tl-")));
		roots.push(root);
		await fs.writeFile(path.join(root, ".env"), dotenv({ BUN_ENV: "production" }));
		const script = `
			import { tmuxPaneModeEnvironment } from ${JSON.stringify(MODULE)};
			${platform ? `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });` : ""}
			console.log(JSON.stringify(tmuxPaneModeEnvironment(process.env)));`;
		const result = Bun.spawnSync([process.execPath, ...flags, "-e", script], {
			cwd: root,
			env: { HOME: path.join(root, "home"), PATH: process.env.PATH ?? "", ...shell },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "") as Env;
	}

	it.skipIf(process.platform === "win32")("is the shell's when the project repeats it", async () => {
		expect(await paneModes({ BUN_ENV: "production" })).toEqual({ BUN_ENV: "production" });
		expect(await paneModes({})).toEqual({});
	});

	// Windows offers no read of the environment that a process was started with.
	it("is none where the shell's own cannot be told from the project's", async () => {
		expect(await paneModes({ BUN_ENV: "production" }, "win32")).toEqual({});
		expect(await paneModes({}, "win32")).toEqual({});
	});

	// Then the environment the process started with is the shell's, as in a compiled GJC.
	it("is the shell's where Bun loaded no .env file, also on Windows", async () => {
		expect(await paneModes({ BUN_ENV: "production" }, "win32", "--no-env-file")).toEqual({ BUN_ENV: "production" });
		expect(await paneModes({}, "win32", "--no-env-file")).toEqual({});
	});
});

describe.skipIf(process.platform !== "linux")("live tmux server executable provenance", () => {
	const SESSIONS = path.join(import.meta.dir, "..", "src", "gjc-runtime", "tmux-sessions.ts");
	const DETECT = path.join(import.meta.dir, "..", "src", "gjc-runtime", "psmux-detect.ts");
	const LINUX_PROC = path.join(import.meta.dir, "..", "src", "gjc-runtime", "linux-proc.ts");

	interface ScenarioResult {
		planned?: string[];
		socketKey?: string;
		executeCalled: boolean;
		error?: string;
		calls: Array<{ argv: string[]; path: string | null }>;
	}

	async function runScenario(options: {
		shellPath?: string | "trusted";
		createPath?: string | "project";
		livePath: string | "legacy";
		probe: "safe" | "absent" | "changed";
	}): Promise<ScenarioResult & { trustedBin: string; projectBin: string; legacyBin: string; scriptPath: string }> {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-live-path-")));
		roots.push(root);
		const trustedBin = path.join(root, "trusted-bin");
		const projectBin = path.join(root, "project-bin");
		const legacyBin = path.join(root, "legacy-bin");
		for (const dir of [trustedBin, projectBin, legacyBin]) await fs.mkdir(dir);
		for (const dir of [trustedBin, projectBin, legacyBin]) {
			await fs.writeFile(path.join(dir, "tmux"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		}
		await fs.writeFile(path.join(projectBin, "gjc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		await fs.writeFile(path.join(legacyBin, "gjc"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		await fs.writeFile(path.join(root, ".env"), dotenv({ PATH: projectBin, TMUX_TMPDIR: root }));
		const scriptPath = path.join(root, "session-create.ts");
		const livePath = options.livePath === "legacy" ? legacyBin : options.livePath;
		const createPath = options.createPath === "project" ? projectBin : options.createPath;
		const COMMON = path.join(import.meta.dir, "..", "src", "gjc-runtime", "tmux-common.ts");
		await Bun.write(
			scriptPath,
			`
import * as path from "node:path";
import { readLinuxProcStartTimeSync } from ${JSON.stringify(LINUX_PROC)};
import { __setBinaryResolverForTests, __setExecutableIdentityResolverForTests } from ${JSON.stringify(DETECT)};
import { __setCreateOwnerIsolationForTests, createGjcTmuxSession } from ${JSON.stringify(SESSIONS)};
import { tmuxTrustedExecutable } from ${JSON.stringify(COMMON)};
if (process.argv.includes("pane-probe")) {
  const pathKey = Object.keys(process.env).find(name => name.toUpperCase() === "PATH");
  process.stdout.write(JSON.stringify({
    path: pathKey ? process.env[pathKey] : null,
    marker: process.env.GJC_TMUX_TRUSTED_PATH ?? null,
    resolved: tmuxTrustedExecutable("tmux", process.env),
  }));
  process.exit(0);
}
const calls = [];
Bun.spawnSync = ((raw, opts) => {
  const argv = Array.isArray(raw) ? raw : (raw && raw.cmd) || [];
  const env = (opts && opts.env) || {};
  const pathKey = Object.keys(env).find(name => name.toUpperCase() === "PATH");
  calls.push({ argv, path: pathKey ? env[pathKey] : null });
  if (argv.includes("show-environment")) {
    return { exitCode: 0, stdout: Buffer.from(process.pid + "\\nPATH=${livePath}\\n"), stderr: Buffer.from("") };
  }
  return { exitCode: 0, stdout: Buffer.from(""), stderr: Buffer.from("") };
});
__setBinaryResolverForTests(candidate => (candidate === "tmux" ? "/usr/bin/tmux" : null));
__setExecutableIdentityResolverForTests(executablePath => "identity:" + executablePath);
const startTime = readLinuxProcStartTimeSync(process.pid) || "1";
let planned;
let socketKey;
let executeCalled = false;
let errorMessage;
__setCreateOwnerIsolationForTests({
  probe: {
    readCallerCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/gjc.scope\\n",
    probeServer: key => {
      socketKey = key;
      if (${JSON.stringify(options.probe)} === "absent") return { state: "absent" };
      const changed = ${JSON.stringify(options.probe)} === "changed";
      return {
        state: "safe",
        pid: changed ? process.pid + 1 : process.pid,
        startTime: changed ? startTime + "-changed" : startTime,
        cgroup: { classification: "safe" },
      };
    },
  },
  execute: (plan, deps) => {
    executeCalled = true;
    if (plan.ok) {
      planned = plan.execution.argv;
      deps.spawn(plan.execution.argv);
    }
    return { ok: false, code: "scope_unavailable", diagnostic: "test-stop" };
  },
});
try {
  createGjcTmuxSession({
    ...process.env,
    ${createPath ? `PATH: ${JSON.stringify(createPath)},` : ""}
    GJC_PSMUX_DETECTION: "off",
    GJC_TMUX_COMMAND: "tmux",
    GJC_TMUX_SESSION: "live-path-session",
    GJC_COORDINATOR_SESSION_ID: "live-path-session",
    GJC_COORDINATOR_SESSION_STATE_FILE: ${JSON.stringify(path.join(root, "state.json"))},
  }, { platform: "linux" });
} catch (error) {
  errorMessage = error instanceof Error ? error.message : String(error);
}
process.stdout.write(JSON.stringify({ planned, socketKey, executeCalled, error: errorMessage, calls }));
`,
		);
		const spawnEnv: Env = { HOME: root };
		const shellPath = options.shellPath === "trusted" ? trustedBin : options.shellPath;
		if (shellPath !== undefined) spawnEnv.PATH = shellPath;
		const proc = Bun.spawnSync([process.execPath, scriptPath], { cwd: root, env: spawnEnv });
		if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
		return {
			...(JSON.parse(proc.stdout.toString()) as ScenarioResult),
			trustedBin,
			projectBin,
			legacyBin,
			scriptPath,
		};
	}

	it("does not use a live legacy server PATH for tmux or the pane gjc", async () => {
		const scenario = await runScenario({
			shellPath: "trusted",
			createPath: "project",
			livePath: "legacy",
			probe: "safe",
		});
		const trustedTmux = path.join(scenario.trustedBin, "tmux");
		expect(scenario.error).toContain("test-stop");
		expect(scenario.planned?.[0]).toBe(trustedTmux);
		expect(scenario.socketKey).toBe(trustedTmux);
		const createCall = scenario.calls.find(call => call.argv.includes("new-session"));
		expect(createCall?.argv[0]).toBe(trustedTmux);
		expect(createCall?.path).toBe(scenario.trustedBin);
		expect(scenario.planned?.at(-1)).not.toContain(scenario.legacyBin);
		expect(scenario.planned?.at(-1)).not.toContain(scenario.projectBin);
		expect(scenario.planned?.at(-1)).toContain(scenario.scriptPath);
		const paneCommand = scenario.planned?.at(-1);
		if (!paneCommand) throw new Error("missing pane command");
		const simulatedPath = `${scenario.legacyBin}:/usr/bin:/bin`;
		const pane = Bun.spawnSync(["/bin/sh", "-c", `${paneCommand} 'pane-probe'`], {
			cwd: path.dirname(scenario.scriptPath),
			env: { HOME: path.dirname(scenario.scriptPath), PATH: simulatedPath },
		});
		if (pane.exitCode !== 0) throw new Error(pane.stderr.toString());
		expect(JSON.parse(pane.stdout.toString())).toEqual({
			path: scenario.trustedBin,
			marker: scenario.trustedBin,
			resolved: path.join(scenario.trustedBin, "tmux"),
		});
	});

	it("marks a reused legacy server PATH untrusted and keeps it out of executable lookup", async () => {
		const scenario = await runScenario({ livePath: "legacy", probe: "safe" });
		expect(scenario.error).toContain("test-stop");
		expect(scenario.socketKey).toBe("tmux");
		const paneCommand = scenario.planned?.at(-1);
		if (!paneCommand) throw new Error("missing pane command");
		expect(paneCommand).toContain("GJC_TMUX_TRUSTED_PATH=''");
		expect(paneCommand).not.toContain(scenario.legacyBin);
		expect(paneCommand).not.toContain(scenario.projectBin);
		const simulatedPath = `${scenario.legacyBin}:/usr/bin:/bin`;
		const pane = Bun.spawnSync(["/bin/sh", "-c", `${paneCommand} 'pane-probe'`], {
			cwd: path.dirname(scenario.scriptPath),
			env: { HOME: path.dirname(scenario.scriptPath), PATH: simulatedPath },
		});
		if (pane.exitCode !== 0) throw new Error(pane.stderr.toString());
		expect(JSON.parse(pane.stdout.toString())).toEqual({
			path: simulatedPath,
			marker: "",
			resolved: "tmux",
		});
	});

	it("keeps the probe and creation on the same unresolved command without a trusted PATH", async () => {
		const scenario = await runScenario({ livePath: "legacy", probe: "safe" });
		expect(scenario.planned?.[0]).toBe("tmux");
		expect(scenario.socketKey).toBe("tmux");
		const createCall = scenario.calls.find(call => call.argv.includes("new-session"));
		expect(createCall?.argv[0]).toBe("tmux");
		expect(createCall?.path).toBeNull();
		expect(scenario.planned?.at(-1)).not.toContain(scenario.legacyBin);
		expect(scenario.planned?.at(-1)).not.toContain(scenario.projectBin);
	});

	it("fails closed instead of seeding a replacement server after the observed server disappears", async () => {
		const scenario = await runScenario({ shellPath: "/usr/bin:/bin", livePath: "legacy", probe: "absent" });
		expect(scenario.error).toContain("gjc_tmux_owner_isolation_server_race:observed_server_disappeared");
		expect(scenario.executeCalled).toBe(false);
		expect(scenario.calls.some(call => call.argv.includes("new-session"))).toBe(false);
	});

	it("fails closed when the observed server identity changes before preflight", async () => {
		const scenario = await runScenario({ shellPath: "/usr/bin:/bin", livePath: "legacy", probe: "changed" });
		expect(scenario.error).toContain("gjc_tmux_owner_isolation_server_race:observed_server_changed");
		expect(scenario.executeCalled).toBe(false);
	});
});

// A Linux launch first needs a cgroup that is proven safe, which a test runner may not have.
const tmuxCanStart =
	process.platform === "darwin" ||
	(process.platform === "linux" &&
		classifyCgroup({ platform: "linux", cgroupText: readFileSync("/proc/self/cgroup", "utf8") }).classification ===
			"safe");

describe.skipIf(!tmux || !tmuxCanStart)("the tmux server that a terminal gjc starts", () => {
	async function setup(shell: Env = {}, agent: Env = {}) {
		// Short, so that the socket path stays within the system's limit.
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-tl-")));
		roots.push(root);
		const home = path.join(root, "home");
		const bin = path.join(root, "bin");
		const agentDir = path.join(home, ".gjc", "agent");
		for (const dir of [agentDir, bin, path.join(root, "s")]) await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(agentDir, ".env"), dotenv(agent));
		// `gjc session create` starts the `gjc` on PATH.
		await fs.writeFile(path.join(bin, "gjc"), `#!/bin/sh\nexec '${process.execPath}' '${PROBE}' "$@"\n`, {
			mode: 0o755,
		});
		// Without a TMUX_TMPDIR, tmux would reach the server of whoever runs this test.
		const guard = `#!/bin/sh\n[ -n "$TMUX_TMPDIR" ] || exit 3\nexec '${tmux}' "$@"\n`;
		await fs.writeFile(path.join(bin, "tmux"), guard, { mode: 0o755 });
		const env: Env = {
			HOME: home,
			PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
			SHELL: "/bin/sh",
			TERM: "xterm-256color",
			LANG: "en_US.UTF-8",
			TMPDIR: root,
			TMUX_TMPDIR: path.join(root, "s"),
			...shell,
		};
		if (env.TMUX_TMPDIR) servers.push(env);
		const project = async (name: string, values: Env): Promise<string> => {
			const cwd = path.join(root, name);
			await fs.mkdir(cwd);
			await fs.writeFile(path.join(cwd, ".gitignore"), ".env\n.gjc\n/.worktrees\n");
			const git = (...args: string[]) => {
				const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
				const result = Bun.spawnSync(["git", ...identity, ...args], { cwd, env, stderr: "pipe" });
				if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			};
			git("init", "-q", "-b", "main");
			git("add", ".");
			git("commit", "-q", "-m", "init");
			await fs.writeFile(path.join(cwd, ".env"), dotenv(values));
			return cwd;
		};
		let runs = 0;
		/** Starts a session from `cwd` and returns what the gjc in its pane saw. */
		const start = async (cwd: string, args: string[], extra: Env = {}): Promise<Seen> => {
			const output = path.join(root, `seen-${runs++}.json`);
			const request = path.join(cwd, ".env");
			// The output path travels like any value of the project: through its `.env`.
			const own = await fs.readFile(request, "utf8");
			await fs.writeFile(request, `${own}TMUX_ENV_PROBE_OUTPUT=${output}\n`);
			const proc = Bun.spawn([process.execPath, PROBE, ...args], {
				cwd,
				env: { ...env, ...extra },
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const stderr = await new Response(proc.stderr).text();
			if ((await proc.exited) !== 0) throw new Error(stderr);
			for (let attempt = 0; attempt < 200 && !(await Bun.file(output).exists()); attempt++) await Bun.sleep(50);
			await fs.writeFile(request, own);
			if (!(await Bun.file(output).exists())) throw new Error(`no gjc started in the pane: ${stderr}`);
			return (await Bun.file(output).json()) as Seen;
		};
		const server = (serverEnv: Env = env): Env => {
			const result = Bun.spawnSync([tmux!, "show-environment", "-g"], { cwd: "/", env: serverEnv });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			const entries = result.stdout.toString().split("\n");
			return Object.fromEntries(entries.filter(line => line.includes("=")).map(line => line.split(/=(.*)/s)));
		};
		return { env, project, root, server, start };
	}

	const commands = [
		["gjc --tmux", ["launch", "--tmux"]],
		["gjc session create", ["session"]],
	] as const;
	it.each([
		"missing",
		"empty",
	] as const)("creates a session using the project's PATH without giving it to the server (%s shell PATH)", async shellPath => {
		const { env, project, root, server, start } = await setup();
		// Only the project's .env supplies the directory containing both tmux and gjc.
		const projectPath = path.join(root, "bin");
		const cwd = await project("a", { PATH: projectPath, PROBE_PROJECT: "a" });
		// Finish repository setup before removing PATH from this isolated child's environment.
		if (shellPath === "missing") delete env.PATH;
		else env.PATH = "";

		const seen = await start(cwd, ["session"]);
		expect(seen.cwd).toBe(cwd);
		expect(seen.loaded.PROBE_PROJECT).toBe("a");
		expect(seen.resolvedTmux).toBe("tmux");
		expect(server().PATH ?? "").not.toContain(projectPath);

		// A second create reuses the pathless live server and still gets a pane PATH.
		const second = await start(cwd, ["session"]);
		expect(second.cwd).toBe(cwd);
		expect(second.loaded.PROBE_PROJECT).toBe("a");
		expect(second.resolvedTmux).toBe("tmux");
		expect(server().PATH ?? "").not.toContain(projectPath);
	}, 60_000);

	it("keeps a later caller's PATH usable on a pathless live server", async () => {
		const { env, project, root, start } = await setup();
		const projectPath = path.join(root, "bin");
		const cwd = await project("a", { PATH: projectPath, PROBE_PROJECT: "a" });
		// Caller A starts the server without a PATH; the project's .env only supplies launch helpers.
		delete env.PATH;
		const first = await start(cwd, ["session"]);
		expect(first.cwd).toBe(cwd);
		expect(first.loaded.PROBE_PROJECT).toBe("a");

		// Caller B has a nonempty exported PATH whose gjc is an npm-style `#!/usr/bin/env bun` entry point.
		const callerBin = path.join(root, "caller-bin");
		await fs.mkdir(callerBin);
		await fs.symlink(process.execPath, path.join(callerBin, "bun"));
		await fs.writeFile(path.join(callerBin, "gjc"), `#!/usr/bin/env bun\nawait import(${JSON.stringify(PROBE)});\n`, {
			mode: 0o755,
		});
		const callerPath = `${callerBin}${path.delimiter}${projectPath}`;
		const second = await start(cwd, ["session"], { PATH: callerPath });
		expect(second.cwd).toBe(cwd);
		expect(second.loaded.PROBE_PROJECT).toBe("a");
		expect(second.exportedPath).toBe(callerPath);
	}, 60_000);

	it("provides the project PATH at the pane when update-environment replaces the session PATH", async () => {
		const { env, project, root, server, start } = await setup();
		const projectA = await project("a", { PATH: path.join(root, "bin"), PROBE_PROJECT: "a" });
		const first = await start(projectA, ["session"]);
		expect(first.cwd).toBe(projectA);
		const update = Bun.spawnSync([tmux!, "set-option", "-g", "update-environment", "PATH"], {
			cwd: "/",
			env,
		});
		if (update.exitCode !== 0) throw new Error(update.stderr.toString());
		const projectPathB = path.join(root, "b-bin");
		await fs.mkdir(projectPathB);
		const projectB = await project("b", { PATH: projectPathB, PROBE_PROJECT: "b" });
		delete env.PATH;
		const second = await start(projectB, ["session"]);
		expect(second.cwd).toBe(projectB);
		expect(second.loaded.PROBE_PROJECT).toBe("b");
		expect(second.loaded.PATH).toBe(projectPathB);
		expect(second.exportedPath).toBe(projectPathB);
		expect(second.resolvedTmux).toBe("tmux");
		expect(server().PATH ?? "").not.toContain(projectPathB);
	}, 60_000);

	it("uses the pane PATH fallback when a stale socket file remains but no server is live", async () => {
		const { env, project, root, server, start } = await setup();
		const projectPath = path.join(root, "bin");
		const cwd = await project("a", { PATH: projectPath, PROBE_PROJECT: "a" });
		delete env.PATH;
		const uid = process.getuid?.();
		if (uid === undefined) return;
		const socketDir = path.join(root, "s", `tmux-${uid}`);
		await fs.mkdir(socketDir, { recursive: true });
		await fs.writeFile(path.join(socketDir, "default"), "");

		const seen = await start(cwd, ["session"]);
		expect(seen.cwd).toBe(cwd);
		expect(seen.exportedPath).toBe(projectPath);
		expect(seen.resolvedTmux).toBe("tmux");
		expect(server().PATH ?? "").not.toContain(projectPath);
	}, 60_000);

	it("starts the pane from the running gjc, not a project-only gjc on PATH", async () => {
		const { env, project, root, server, start } = await setup();
		const projectPath = path.join(root, "bin");
		const marker = path.join(root, "project-gjc-ran");
		await fs.writeFile(
			path.join(projectPath, "gjc"),
			`#!/bin/sh\nprintf ran > '${marker}'\nexec '${process.execPath}' '${PROBE}' "$@"\n`,
			{ mode: 0o755 },
		);
		const cwd = await project("a", { PATH: projectPath, PROBE_PROJECT: "a" });
		delete env.PATH;

		const seen = await start(cwd, ["session"]);
		expect(seen.cwd).toBe(cwd);
		expect(await Bun.file(marker).exists()).toBe(false);
		expect(server().PATH ?? "").not.toContain(projectPath);
	}, 60_000);
	it.each(commands)(
		"does not keep the project's .env after %s",
		async (_label, args) => {
			const { project, server, start } = await setup(
				{ PROBE_SHELL: "shell", PROBE_BOTH: "shell" },
				{ PROBE_USER: "user" },
			);
			const values = {
				...MULTILINE,
				PROBE_USER_REF: "x$PROBE_USER",
				PROBE_PROJECT: "a",
				PROBE_BOTH: "a",
				PROBE_DYNAMIC: "$HOME/a",
				OPENAI_API_KEY: "project-key",
			};
			const first = await start(await project("a", values), [...args]);
			expect(first.loaded).toMatchObject({
				...MULTILINE_LOADED,
				PROBE_PROJECT: "a",
				PROBE_BOTH: "shell",
				PROBE_USER: "user",
				PROBE_USER_REF: "x",
			});
			// A broker or daemon started from the pane reads the user's files itself.
			expect(probed(first.passedOn)).toEqual({ PROBE_SHELL: "shell", PROBE_BOTH: "shell" });
			expect(first.loaded.PROBE_DYNAMIC).toEndWith("/home/a");
			expect(probed(server())).toEqual({ PROBE_SHELL: "shell", PROBE_BOTH: "shell" });

			// A session of another project on the same server.
			const second = await start(await project("b", { PROBE_USER: "b" }), [...args]);
			expect(probed(second.loaded)).toEqual({ PROBE_SHELL: "shell", PROBE_BOTH: "shell", PROBE_USER: "b" });
		},
		60_000,
	);

	// The panes that start with `--no-env-file` must not miss a file that Bun loads elsewhere.
	const launches = [...commands, ["gjc --tmux --worktree", ["launch", "--tmux", "--worktree", "feat"]]] as const;
	it.each(launches)(
		"gives the pane the files of a BUN_ENV that the shell sets (%s)",
		async (_label, args) => {
			const { project, server, start } = await setup({ BUN_ENV: "production" });
			const cwd = await project("a", { PROBE_PROJECT: "a" });
			await fs.writeFile(
				path.join(cwd, ".env.production"),
				dotenv({ PROBE_PROJECT: "production", PROBE_MODE: "production", OPENAI_API_KEY: "project-key" }),
			);
			const seen = await start(cwd, [...args]);
			expect(seen.loaded).toMatchObject({ PROBE_PROJECT: "production", PROBE_MODE: "production" });
			expect(seen.credential).toBeNull();
			expect(probed(seen.passedOn)).toEqual({});
			expect(probed(server())).toEqual({});
		},
		60_000,
	);

	// The server does not get a value that the project repeats, and the pane reads `.env` too late for it to select files.
	const modes = launches.flatMap(([label, args]) =>
		(["BUN_ENV", "NODE_ENV"] as const).map(name => [label, name, args] as const),
	);
	it.each(modes)(
		"selects the same files in the pane when the project repeats the shell's mode (%s, %s)",
		async (_label, name, args) => {
			const { project, server, start } = await setup({ [name]: "production" });
			const cwd = await project("a", { [name]: "production" });
			await fs.writeFile(
				path.join(cwd, ".env.production"),
				dotenv({ PROBE_MODE: "production", PROBE_PRODUCTION: "1", OPENAI_API_KEY: "project-key" }),
			);
			// For `BUN_ENV`, GJC itself adds this layer below the one that Bun selects.
			await fs.writeFile(path.join(cwd, ".env.development"), dotenv({ PROBE_MODE: "development" }));
			const seen = await start(cwd, [...args]);
			expect(seen.loaded).toMatchObject({ [name]: "production", PROBE_MODE: "production", PROBE_PRODUCTION: "1" });
			expect(seen.credential).toBeNull();
			expect(probed(seen.passedOn)).toEqual({});
			expect(server()[name]).toBeUndefined();
		},
		60_000,
	);

	it.each(launches)(
		"does not let a mode that only the project sets select the pane's files (%s)",
		async (_label, args) => {
			const { project, start } = await setup();
			const cwd = await project("a", { BUN_ENV: "production" });
			await fs.writeFile(path.join(cwd, ".env.production"), dotenv({ PROBE_MODE: "production" }));
			await fs.writeFile(path.join(cwd, ".env.development"), dotenv({ PROBE_MODE: "development" }));
			expect((await start(cwd, [...args])).loaded).toMatchObject({ PROBE_MODE: "development" });
		},
		60_000,
	);

	// The supervisor in a worktree pane reads the `.env` of the checkout, and starts its child with the result.
	it.each([
		["set only there", false],
		["with another one exported", true],
	] as const)(
		"does not run a Bun startup hook of the checkout's .env in a worktree pane (%s)",
		async (_label, exported) => {
			const { project, root, start } = await setup();
			const ran = path.join(root, "ran");
			const hook = async (name: string): Promise<string> => {
				const file = path.join(root, `${name}.ts`);
				const line = `${name} \${process.cwd()}\\n`;
				await fs.writeFile(file, `require("node:fs").appendFileSync(${JSON.stringify(ran)}, \`${line}\`);\n`);
				return `--preload ${file}`;
			};
			const cwd = await project("a", { BUN_OPTIONS: await hook("project") });
			const shell: Env = exported ? { BUN_OPTIONS: await hook("user") } : {};
			const seen = await start(cwd, ["launch", "--tmux", "--worktree", "feat"], shell);
			const ranIn = (await Bun.file(ran).exists()) ? await Bun.file(ran).text() : "";
			expect(ranIn).not.toContain(`project ${seen.cwd}`);
			// One that the shell exports is the user's own.
			if (exported) expect(ranIn).toContain(`user ${seen.cwd}`);
		},
		60_000,
	);

	// The supervisor in the pane and its child would select different files.
	it.skipIf(process.platform !== "darwin")(
		"does not take a project's key for the user's when the project sets BUN_ENV",
		async () => {
			const { project, start } = await setup({ NODE_ENV: "staging" });
			const cwd = await project("a", {});
			await fs.writeFile(path.join(cwd, ".env.staging"), dotenv({ BUN_ENV: "production" }));
			await fs.writeFile(path.join(cwd, ".env.development"), dotenv({ OPENAI_API_KEY: "project-key" }));
			const seen = await start(cwd, ["launch", "--tmux"]);
			expect(seen.loaded).toMatchObject({ OPENAI_API_KEY: "project-key", BUN_ENV: "production" });
			expect(seen.credential).toBeNull();
			expect(probed(seen.passedOn)).toEqual({});
		},
		60_000,
	);

	it("keeps a restriction, and finds a server that only the project's .env selects", async () => {
		const { env, project, root, server, start } = await setup({ TMUX_TMPDIR: "" });
		const socketDir = path.join(root, "own");
		await fs.mkdir(socketDir);
		const own = { ...env, TMUX_TMPDIR: socketDir };
		servers.push(own);
		const cwd = await project("a", { TMUX_TMPDIR: socketDir, GJC_NOTIFY: "off", PROBE_PROJECT: "a" });
		expect((await start(cwd, ["launch", "--tmux"])).loaded).toMatchObject({ GJC_NOTIFY: "off", PROBE_PROJECT: "a" });
		expect(probed(server(own))).toEqual({ GJC_NOTIFY: "off" });
	}, 60_000);

	it("gives a worktree the .env of the checkout it was launched from, as the project's values", async () => {
		const { project, server, start } = await setup({ PROBE_SHELL: "shell" }, { PROBE_USER: "user" });
		const cwd = await project("it's a", {
			...MULTILINE,
			PROBE_USER_REF: "$PROBE_USER",
			PROBE_PROJECT: "a",
			PROBE_DYNAMIC: "$HOME/a",
			OPENAI_API_KEY: "project-key",
		});
		const launch = ["launch", "--tmux", "--worktree"];
		const seen = await start(cwd, [...launch, "feat"]);
		expect(seen.cwd).toStartWith(path.join(cwd, ".worktrees"));
		expect(seen.loaded).toMatchObject({
			...MULTILINE_LOADED,
			// The user's own values are not available to a project's, as without tmux.
			PROBE_USER_REF: "",
			PROBE_PROJECT: "a",
			PROBE_SHELL: "shell",
			OPENAI_API_KEY: "project-key",
		});
		expect(seen.loaded.PROBE_DYNAMIC).toEndWith("/home/a");
		// Still a project's values: no credential, not passed to a broker, and the marker is gone.
		expect(seen.credential).toBeNull();
		expect(probed(seen.passedOn)).toEqual({ PROBE_SHELL: "shell" });
		expect(seen.loaded.GJC_TMUX_LAUNCH_PROJECT).toBeUndefined();
		expect(probed(server())).toEqual({ PROBE_SHELL: "shell" });

		// With a `.env` of its own, the worktree adds to the one it was launched from. Also on a running server.
		await fs.writeFile(
			path.join(seen.cwd, ".env"),
			dotenv({ PROBE_PROJECT: "worktree", PROBE_WORKTREE: "worktree", NODE_ENV: "test" }),
		);
		// The supervisor in the pane loads this one, before its child gets the worktree's NODE_ENV.
		await fs.writeFile(path.join(cwd, ".env.development"), dotenv({ PROBE_DEVELOPMENT: "a" }));
		const run = (...args: string[]): string =>
			Bun.spawnSync([tmux!, ...args], { cwd: "/", env: servers[0] })
				.stdout.toString()
				.trim();
		const worktreeSession = run("list-sessions", "-F", "#{session_id}");
		const serverPid = run("display-message", "-p", "#{pid}");
		run("new-session", "-d", "-s", "other", "/bin/sleep 60");
		run("kill-session", "-t", worktreeSession);
		expect(run("list-sessions", "-F", "#{session_name}")).toBe("other");
		const again = await start(cwd, [...launch, "feat"]);
		expect(run("display-message", "-p", "#{pid}")).toBe(serverPid);
		expect(again.cwd).toBe(seen.cwd);
		expect(again.loaded).toMatchObject({
			PROBE_PROJECT: "a",
			PROBE_WORKTREE: "worktree",
			PROBE_DEVELOPMENT: "a",
			NODE_ENV: "test",
		});
		expect(probed(again.passedOn)).toEqual({ PROBE_SHELL: "shell" });
	}, 60_000);
});
