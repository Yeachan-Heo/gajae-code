// Reports the Python interpreter the eval backend selects from the current
// (project) directory, plus the VIRTUAL_ENV a bash tool command sees. The caller
// plants a project `.env`, which is parsed at module load from `process.cwd()`.
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { checkPythonKernelAvailability } from "@gajae-code/coding-agent/eval/py/kernel";
import { executeBash } from "@gajae-code/coding-agent/exec/bash-executor";

const cwd = process.cwd();
const settings = await Settings.init({ inMemory: true, cwd });
const availability = await checkPythonKernelAvailability(cwd, undefined, undefined, settings);
const bash = await executeBash('printf %s "$VIRTUAL_ENV$CONDA_PREFIX"', {
	cwd,
	settings,
	timeout: 20_000,
	oneShot: true,
});
console.log(JSON.stringify({ pythonPath: availability.pythonPath ?? null, bash: bash.output.trim() }));
process.exit(0);
