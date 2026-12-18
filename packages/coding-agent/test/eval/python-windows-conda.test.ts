import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";

it("prefers Windows Conda over managed Python and prepends its activation directories", async () => {
	using cwd = TempDir.createSync("@gjc-conda-");
	const prefix = cwd.join("conda env");
	const pythonPath = path.join(prefix, "python.exe");
	await Bun.write(pythonPath, "");
	await Bun.write(cwd.join(".gjc", "python-env", "Scripts", "python.exe"), "");
	// Isolate platform and launch-environment changes from the test runner.
	const probe = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			`
		import { resolvePythonRuntime, ensurePythonRuntime } from "../../src/eval/py/runtime";
		process.platform = "win32";
		const results = [];
		for (const resolve of [resolvePythonRuntime, ensurePythonRuntime]) {
			results.push(await resolve(process.env.PROBE_CWD, { PATH: "original" }, { managedWorkspaceVenv: true, seedPackages: [] }));
		}
		process.stdout.write(JSON.stringify(results));
	`,
		],
		{
			cwd: import.meta.dir,
			env: {
				...process.env,
				PROBE_CWD: path.resolve(cwd.join(".")),
				CONDA_PREFIX: path.resolve(prefix),
				VIRTUAL_ENV: "",
			},
		},
	);
	expect(probe.exitCode, probe.stderr.toString()).toBe(0);
	const results = JSON.parse(probe.stdout.toString());
	expect(results).toHaveLength(2);
	for (const runtime of results) {
		expect(runtime.pythonPath).toBe(pythonPath);
		expect(runtime.env.PATH).toBe(
			[prefix, path.join(prefix, "Library", "bin"), path.join(prefix, "Scripts"), "original"].join(path.delimiter),
		);
	}
});
