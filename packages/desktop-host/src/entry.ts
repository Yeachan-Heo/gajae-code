// Compiled entrypoint for the desktop host and single-file remote binary.
//
// The SDK runs its isolated shell worker chain through `process.execPath`, which
// for the app is this same binary (guardian -> supervisor -> runtime). Those
// internal modes must be dispatched before any desktop host setup: without it the
// worker lane starts a second desktop host, and its frames arrive on the worker
// pipe as unauthenticated protocol records, so every bash call fails.
import * as path from "node:path";
import { runCli } from "@gajae-code/coding-agent/cli";
import {
	BASH_SHELL_RUNTIME_ARG,
	BASH_SHELL_SUPERVISOR_ARG,
	BASH_SHELL_WORKER_ARG,
	isHelperArgv,
} from "@gajae-code/coding-agent/exec/bash-shell-worker-protocol";
import { CONFINE_WALK_WORKER_ARG } from "@gajae-code/coding-agent/tools/confine-walk-protocol";

const argv = process.argv.slice(2);
const helpers = [BASH_SHELL_WORKER_ARG, BASH_SHELL_SUPERVISOR_ARG, BASH_SHELL_RUNTIME_ARG, CONFINE_WALK_WORKER_ARG];

function invokedAsGjc(): boolean {
	return [process.argv[0], process.execPath].some(candidate => {
		const name = path.basename(candidate?.trim() ?? "");
		return name === "gjc" || name === "gjc.exe";
	});
}

// Preserve the entire SDK invocation, including the project dotenv guard. The
// CLI already dispatches these helpers before ordinary startup and admission.
if (argv[0] === "sdk" || helpers.some(mode => isHelperArgv(argv, mode))) {
	await runCli(argv);
} else if (invokedAsGjc()) {
	// A private `gjc` hard link to the remote binary is the packaged CLI surface.
	await runCli(argv);
} else {
	// Imported here so the desktop environment policy runs only for a real host
	// launch, never inside an internal worker process.
	const { runDesktopHostProcess, runRemoteConnect, runRemoteDaemon } = await import("./index");
	if (argv[0] === "--remote-connect") await runRemoteConnect();
	else if (argv[0] === "--remote-daemon") await runRemoteDaemon();
	else await runDesktopHostProcess();
}
