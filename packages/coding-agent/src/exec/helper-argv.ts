import * as os from "node:os";
import { isCompiledBinary } from "@gajae-code/utils/env";
import { WITHHOLD_PROJECT_DOTENV_ARG } from "@gajae-code/utils/withhold-dotenv-arg";

/**
 * The command line of gjc's helper `workerArg`, whose source entry is `entryPath`. It may
 * start in a directory the model can write. A source run must not load a `.env` or a
 * `bunfig.toml` (and the code it preloads) there; the compiled binary autoloads neither.
 * gjc itself also installs a project `.env`, in both forms, unless told to withhold it.
 *
 * Kept apart from the worker protocol, which the CLI loads before routing: importing
 * `utils/env` there would install a project `.env` ahead of the malloc-guard re-exec.
 */
export function helperArgv(workerArg: string, entryPath: string): string[] {
	return isCompiledBinary()
		? [process.execPath, workerArg, WITHHOLD_PROJECT_DOTENV_ARG]
		: [process.execPath, "--no-env-file", `--config=${os.devNull}`, entryPath, WITHHOLD_PROJECT_DOTENV_ARG];
}
