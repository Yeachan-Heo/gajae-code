import * as os from "node:os";
import type { MinimizerOptions, ShellOptions, ShellRunOptions, ShellRunResult } from "@gajae-code/natives";
import { isCompiledBinary } from "@gajae-code/utils/env";
import { WITHHOLD_PROJECT_DOTENV_ARG } from "@gajae-code/utils/withhold-dotenv-arg";
import type { ReleasedProcess } from "./bash-shell-release";

export const BASH_SHELL_WORKER_ARG = "--internal-bash-shell-worker";
export const BASH_SHELL_SUPERVISOR_ARG = "--internal-bash-shell-supervisor";
export const BASH_SHELL_RUNTIME_ARG = "--internal-bash-shell-runtime";

/**
 * The command line of gjc's helper `workerArg`, whose source entry is `entryPath`. It may
 * start in a directory the model can write. A source run must not load a `.env` or a
 * `bunfig.toml` (and the code it preloads) there; the compiled binary autoloads neither.
 * gjc itself also installs a project `.env`, in both forms, unless told to withhold it.
 */
export function helperArgv(workerArg: string, entryPath: string): string[] {
	return isCompiledBinary()
		? [process.execPath, workerArg, WITHHOLD_PROJECT_DOTENV_ARG]
		: [process.execPath, "--no-env-file", `--config=${os.devNull}`, entryPath, WITHHOLD_PROJECT_DOTENV_ARG];
}

/** Whether `argv` is exactly what gjc passes to its own helper `workerArg` in a compiled binary. */
export function isHelperArgv(argv: readonly string[], workerArg: string): boolean {
	return argv.length === 2 && argv[0] === workerArg && argv[1] === WITHHOLD_PROJECT_DOTENV_ARG;
}

export type IsolatedShellOptions = Pick<ShellOptions, "sessionEnv" | "snapshotPath"> & {
	minimizer?: MinimizerOptions;
	containedProcessGroup?: boolean;
};

export type IsolatedShellRunOptions = Omit<ShellRunOptions, "signal">;

export type IsolatedShellRunResult = ShellRunResult & {
	/** POSIX signal that terminated the isolated shell worker, when applicable. */
	signal?: string;
};

export type BashShellWorkerRequest =
	| {
			type: "init";
			token: string;
			options?: IsolatedShellOptions;
			ownershipLedger?: { path: string; token: string };
	  }
	| { type: "run"; token: string; id: number; options: IsolatedShellRunOptions }
	| { type: "abort"; token: string; id: number }
	| { type: "close"; token: string; id: number }
	/**
	 * Sent by the host after a run completed normally: the sessions the shell's processes
	 * detach into are no longer owned. The guardian pins the live processes and forwards
	 * them as `processes` to the supervisor; the runtime never receives this record.
	 */
	| { type: "release"; token: string; processes?: ReleasedProcess[] };

export type BashShellWorkerResponse =
	| { type: "ready"; token: string; supervisorPid?: number }
	| { type: "chunk"; token: string; id: number; chunk: string }
	| { type: "result"; token: string; id: number; result: IsolatedShellRunResult }
	| { type: "void"; token: string; id: number }
	| { type: "retiring"; token: string; message: string }
	| { type: "error"; token: string; id?: number; message: string };
