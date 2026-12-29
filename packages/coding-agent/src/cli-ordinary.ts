/** Ordinary CLI graph: everything the inert entry must not load eagerly.
 *
 * This module owns the effectful bootstrap (startup timing, stderr drainer,
 * bash-shell worker protocol) plus the unchanged ordinary routing order:
 * bash-shell workers -> darwin malloc re-exec -> internal smoke -> tmux owner
 * isolation -> managed-owner supervisor/admission/recovery -> broker hop ->
 * private sdk stderr drainer -> public family dispatch -> doctor worker /
 * probe / cli -> full registry. `cli.ts` imports it lazily, only after argv has
 * been proven not to be a `sdk diagnostics` observation. */

import { APP_NAME, VERSION } from "@gajae-code/utils/cli-metadata";
import { commands } from "./cli-commands";
import {
	BASH_SHELL_RUNTIME_ARG,
	BASH_SHELL_SUPERVISOR_ARG,
	BASH_SHELL_WORKER_ARG,
	isHelperArgv,
} from "./exec/bash-shell-worker-protocol";
import { CONFINE_WALK_WORKER_ARG } from "./tools/confine-walk-protocol";

export { commands };

const MANAGED_OWNER_SUPERVISOR_ARG = "--internal-managed-owner-supervisor";
const MANAGED_OWNER_CHILD_TOKEN_ENV = "GJC_MANAGED_OWNER_CHILD_TOKEN";
const TMUX_OWNER_ISOLATION_ARG = "--internal-tmux-owner-isolation";

let startupTimingInitialized = false;

async function installRuntimeGlobals(writeNoFileWarning?: (text: string) => void): Promise<void> {
	// fetch() deliberately stays on HTTP/1.1. Bun's HTTP/2 client (per-request
	// `protocol: "http2"`) wedges a pooled connection while uploading large
	// request bodies (~300KB): every later request on it waits forever for
	// response headers. Do not re-enable HTTP/2 without re-running that probe.

	const { warnIfMacOSNoFileLimitTooLow } = await import("./cli/nofile-limit");
	warnIfMacOSNoFileLimitTooLow({ writeStderr: writeNoFileWarning });

	// Secondary in-process scrub of the macOS malloc-stack-logging vars. The real
	// boundary is the darwin re-exec guard at the top of runOrdinaryCli(): Bun snapshots
	// the spawn-default environment at startup, so deleting these here does NOT clean the
	// env children inherit by default — it only tidies `process.env` for code that
	// reads it directly. Kept as belt-and-braces for the rare re-exec-unavailable
	// fallback; managed spawns already use filterProcessEnv and the native PTY lane
	// strips them independently.
	delete process.env.MallocStackLogging;
	delete process.env.MallocStackLoggingNoCompact;
}

async function dispatchPublicFamily(argv: string[]): Promise<void> {
	const family = argv[0];
	if (family !== "sdk" && family !== "daemon") return;
	const { dispatchPublicCommand } = await import("./cli/public-command-entry");
	const load = commands.find(entry => entry.name === family)!.load;
	await dispatchPublicCommand(argv.slice(1), {
		bin: APP_NAME,
		version: VERSION,
		command: family,
		load,
		setup: report => installRuntimeGlobals(text => report({ code: "macos_nofile_limit_low", successStderr: text })),
	});
}

function isDoctorArgv(argv: readonly string[]): boolean {
	return argv[0] === "doctor";
}

async function runDoctor(argv: string[]): Promise<void> {
	const { runDoctorCli } = await import("./cli/doctor-cli");
	await runDoctorCli(argv.slice(1));
}

/** Run every non-diagnostics command with the original admission order. */
export async function runOrdinaryCli(argv: string[]): Promise<void> {
	// Anchor startup timing only when explicitly enabled so `--version` / `--help`
	// never pull `@gajae-code/utils/logger` -> `dirs.ts` -> `.env` reads.
	if (!startupTimingInitialized && (process.env.GJC_TIMING || process.env.PI_TIMING)) {
		startupTimingInitialized = true;
		const { startTiming } = await import("@gajae-code/utils/logger");
		startTiming();
	}
	if (isHelperArgv(argv, BASH_SHELL_WORKER_ARG)) {
		const { runBashShellGuardian } = await import("./exec/bash-shell-guardian");
		await runBashShellGuardian();
		return;
	}
	if (isHelperArgv(argv, BASH_SHELL_SUPERVISOR_ARG)) {
		const { runBashShellSupervisor } = await import("./exec/bash-shell-supervisor");
		await runBashShellSupervisor();
		return;
	}
	if (isHelperArgv(argv, BASH_SHELL_RUNTIME_ARG)) {
		const { runBashShellWorker } = await import("./exec/bash-shell-worker");
		await runBashShellWorker();
		return;
	}
	if (isHelperArgv(argv, CONFINE_WALK_WORKER_ARG)) {
		const { runConfineWalkWorker } = await import("./tools/confine-walk-worker");
		await runConfineWalkWorker();
		return;
	}
	if (
		process.platform === "darwin" &&
		process.env.GJC_MALLOC_ENV_REEXEC === undefined &&
		(process.env.MallocStackLogging !== undefined || process.env.MallocStackLoggingNoCompact !== undefined)
	) {
		const { reexecWithScrubbedMallocEnv } = await import("./cli/malloc-env-guard");
		const code = await reexecWithScrubbedMallocEnv();
		if (code !== null) {
			process.exitCode = code;
			return;
		}
	}
	if (argv.length === 3 && argv[0] === "internal" && argv[1] === "memory-guard-native-smoke" && argv[2] === "--json") {
		const { runMemoryGuardNativeSmoke } = await import("./cli/native-smoke");
		await runMemoryGuardNativeSmoke();
		return;
	}
	if (argv.length === 1 && argv[0] === TMUX_OWNER_ISOLATION_ARG) {
		const { runTmuxOwnerIsolationCliFromStdin } = await import("./gjc-runtime/tmux-owner-isolation-cli");
		await runTmuxOwnerIsolationCliFromStdin();
		return;
	}
	if (argv[0] === MANAGED_OWNER_SUPERVISOR_ARG) {
		const { runManagedOwnerSupervisor } = await import("./gjc-runtime/managed-owner-supervisor");
		await runManagedOwnerSupervisor(argv);
		return;
	}
	if (process.env[MANAGED_OWNER_CHILD_TOKEN_ENV] !== undefined) {
		const { admitManagedOwnerBeforeCli, completeManagedOwnerRecovery } = await import(
			"./gjc-runtime/managed-owner-admission"
		);
		const admission = await admitManagedOwnerBeforeCli();
		if (admission.kind === "blocked") return;
		if (admission.kind === "recovery") {
			await completeManagedOwnerRecovery(admission.context);
			return;
		}
	}
	// Pure `--version` / `-v` fast exit after admission & malloc-env boundaries,
	// avoiding the `cli-main` and root-flags import graph entirely.
	if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
		process.stdout.write(`${APP_NAME}/${VERSION}\n`);
		return;
	}
	if (argv.length >= 2 && argv[0] === "internal" && argv[1] === "broker-hop") {
		const { runBrokerHopFromArgv } = await import("./sdk/broker/hop");
		await runBrokerHopFromArgv(argv.slice(2));
		return;
	}
	if (argv[0] === "sdk" && argv[1] === "stderr-drain-internal") {
		// Private lifecycle stderr drainer: must stay ahead of the public sdk family
		// dispatcher, which would otherwise reject the private argv as a usage error.
		try {
			const { runSdkStderrDrainerFromArgv } = await import("./sdk/broker/stderr-drainer");
			await runSdkStderrDrainerFromArgv(argv.slice(2));
		} catch {
			process.stderr.write("gjc sdk: invalid internal stderr drainer invocation\n");
			process.exitCode = 2;
		}
		return;
	}
	if (argv[0] === "sdk" || argv[0] === "daemon") {
		await dispatchPublicFamily(argv);
		return;
	}

	if (argv[0] === "--internal-doctor-worker") {
		// Non-forgeable route: reachable only with the exact per-spawn token env var
		// AND a non-TTY stdin (isRoutableDoctorWorkerInvocation), so a user's own
		// interactive terminal can never land on the worker's confirmation-refusal
		// path merely by passing this argv marker.
		const { isRoutableDoctorWorkerInvocation, runDoctorWorker } = await import("./cli/doctor-worker");
		if (argv.length !== 1 || !isRoutableDoctorWorkerInvocation(process.env, process.stdin.isTTY)) {
			process.stderr.write("gjc doctor: invalid internal worker invocation\n");
			process.exitCode = 2;
			return;
		}
		await runDoctorWorker();
		return;
	}
	if (argv[0] === "--internal-doctor-probe") {
		if (argv.length !== 2 || (argv[1] !== "native" && argv[1] !== "projection" && argv[1] !== "session-owners")) {
			process.stderr.write("gjc doctor: invalid internal probe invocation\n");
			process.exitCode = 2;
			return;
		}
		try {
			const { runDoctorProbe } = await import("./cli/doctor/probe");
			await runDoctorProbe(argv[1]);
		} catch {
			process.stderr.write("gjc doctor: internal probe unavailable\n");
			process.exitCode = 3;
		}
		return;
	}
	if (isDoctorArgv(argv)) {
		await runDoctor(argv);
		return;
	}
	const { runCliAfterAdmission } = await import("./cli-main");
	await runCliAfterAdmission(argv);
}
