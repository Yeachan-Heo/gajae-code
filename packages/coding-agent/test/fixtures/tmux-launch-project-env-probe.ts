/**
 * Runs in a project like a terminal gjc there, and starts a tmux session on a real tmux server as
 * `gjc --tmux` (argument `launch`, with `gjc --worktree` arguments after it) or `gjc session create`
 * (argument `session`) does, without attaching. The gjc it starts in the pane is this file too: it
 * writes what it got and what it would pass on to the file in TMUX_ENV_PROBE_OUTPUT.
 * `record` prints the environments of the tmux commands of `gjc --tmux` without running them, and
 * `scope` what the process that starts tmux in a systemd scope gives it.
 */
// First: everything below may load `.env` files.

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $credentialEnv } from "@gajae-code/utils/env";
import { exportedEnvValue } from "@gajae-code/utils/exported-env";
import { gjcChildInheritedEnv } from "@gajae-code/utils/shell-config";
import { parseArgs } from "../../src/cli/args";
import { launchDefaultTmuxIfNeeded, type TmuxSpawnOptions } from "../../src/gjc-runtime/launch-tmux";
import { prepareLaunchWorktree } from "../../src/gjc-runtime/launch-worktree";
import {
	MANAGED_OWNER_SUPERVISOR_ARG,
	runManagedOwnerSupervisor,
} from "../../src/gjc-runtime/managed-owner-supervisor";
import { tmuxTrustedExecutable } from "../../src/gjc-runtime/tmux-common";
import { spawnTmuxServerCommand } from "../../src/gjc-runtime/tmux-owner-isolation-cli";
import { markedTrustedExportedPath } from "../../src/gjc-runtime/tmux-path-provenance";
import { __setCreateOwnerIsolationForTests, createGjcTmuxSession } from "../../src/gjc-runtime/tmux-sessions";
import { inherited } from "./broker-project-env-inherited";

const args = process.argv.slice(2);
if (args[0] === MANAGED_OWNER_SUPERVISOR_ARG) {
	await runManagedOwnerSupervisor(args);
} else if (process.env.GJC_TMUX_LAUNCHED === "1") {
	const output = process.env.TMUX_ENV_PROBE_OUTPUT;
	if (!output) {
		process.stdout.write("started");
		process.exit(0);
	}
	const seen = {
		cwd: process.cwd(),
		inherited,
		loaded: { ...process.env },
		credential: $credentialEnv("OPENAI_API_KEY") ?? null,
		passedOn: gjcChildInheritedEnv(),
		exportedPath: exportedEnvValue("PATH") ?? null,
		trustedPath: markedTrustedExportedPath() ?? null,
		resolvedTmux: tmuxTrustedExecutable("tmux", process.env),
	};
	await Bun.write(`${output}.tmp`, JSON.stringify(seen));
	await fs.rename(`${output}.tmp`, output);
	await Bun.sleep(60_000);
} else if (args[0] === "session") {
	createGjcTmuxSession();
} else if (args[0] === "session-scope") {
	__setCreateOwnerIsolationForTests({
		probe: {
			readCallerCgroup: () => "0::/system.slice/gjc-ci.service\n",
			probeServer: () => ({ state: "absent" }),
		},
		execute: (plan, deps) => {
			if (!plan.ok || plan.execution.mode !== "scoped") throw new Error("Expected scoped creation");
			const argv = [...plan.execution.argv];
			if (argv[0] === "systemd-run") argv[0] = path.join(process.cwd(), "systemd-run");
			const result = deps.spawn(argv, plan.execution.stdin_line);
			if (!result.stdout) throw new Error(result.stderr ?? "Missing scoped environment");
			process.stdout.write(result.stdout);
			process.exit(result.exitCode ?? 1);
		},
	});
	createGjcTmuxSession(process.env, { platform: "linux" });
} else if (args[0] === "scope") {
	const print = [args[1] ?? process.execPath, "--no-env-file", "-e", "console.log(JSON.stringify(process.env))"];
	process.stdout.write(spawnTmuxServerCommand(print).stdout);
} else if (args[0] === "record") {
	const environments: Record<string, TmuxSpawnOptions["env"]> = {};
	launchDefaultTmuxIfNeeded({
		parsed: parseArgs(["--tmux"], "deferred"),
		rawArgs: ["--tmux"],
		tty: { stdin: true, stdout: true },
		tmuxAvailable: true,
		existingBranchSessionName: null,
		diagnosticWriter: () => {},
		ownerIsolationProbe: {
			readCallerCgroup: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/gjc.scope\n",
			probeServer: () => ({ state: "absent" }),
			recordAttempt: () => {},
		},
		spawnSync: (_command, argv, options) => {
			environments[argv[0] ?? ""] = options.env;
			return { exitCode: 1, stdout: "", stderr: "" };
		},
	});
	process.stdout.write(`${JSON.stringify(environments["new-session"])}\n`);
} else {
	const started = process.cwd();
	const launch = prepareLaunchWorktree(started, args.slice(1));
	process.chdir(launch.cwd);
	const handled = launchDefaultTmuxIfNeeded({
		parsed: parseArgs([...launch.args], "deferred"),
		rawArgs: launch.args,
		cwd: launch.cwd,
		launchProjectDir: launch.worktree.enabled ? started : undefined,
		worktreeBranch: launch.worktree.enabled && !launch.worktree.detached ? launch.worktree.branchName : null,
		project: launch.cwd,
		tty: { stdin: true, stdout: true, columns: 120, rows: 40 },
		spawnSync: (command, argv, options) => {
			if (argv[0] === "attach-session") return { exitCode: 0, stdout: "", stderr: "" };
			const result = Bun.spawnSync([command, ...argv], {
				cwd: options.cwd,
				env: options.env,
				stdin: options.stdinLine === undefined ? "ignore" : Buffer.from(`${options.stdinLine}\n`),
				stdout: "pipe",
				stderr: "pipe",
			});
			return {
				exitCode: result.exitCode,
				signalCode: result.signalCode,
				stdout: result.stdout.toString(),
				stderr: result.stderr.toString(),
			};
		},
	});
	if (!handled) throw new Error("not started in tmux");
}
