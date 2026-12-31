import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Besides eval, GJC starts `python` on its own: `gjc setup python` checks that it
 * runs, speech-to-text looks for, installs and runs whisper, and the web fetch
 * fallback checks for its Python package. Those launches
 * must not carry a project `.env` setting that makes the interpreter, or Apple's
 * `python3` launcher, run repository code.
 */

const PROBE = path.join(import.meta.dir, "fixtures", "python-launch-project-env-probe.ts");
const PLANTED_KEYS = ["PYTHONHOME", "DEVELOPER_DIR", "PYTHONPATH", "PYTHONUSERBASE"];
const realPython3 = Bun.which("python3");

const tempDirs: string[] = [];
function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-python-launch-env-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function runProbe(
	cwd: string,
	launch: string,
	noEnvFile: boolean,
	extraEnv: Record<string, string>,
	probeArgs: string[] = [],
): Promise<string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !PLANTED_KEYS.includes(key)) env[key] = value;
	}
	const home = tempDir();
	Object.assign(env, { HOME: home, GJC_CODING_AGENT_DIR: path.join(home, "agent") }, extraEnv);
	const audio = path.join(cwd, "audio.wav");
	fs.writeFileSync(audio, "x".repeat(200));
	const argv = [process.execPath, ...(noEnvFile ? ["--no-env-file"] : []), PROBE, launch, audio, ...probeArgs];
	const proc = Bun.spawn(argv, { cwd, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	await proc.exited;
	expect(stderr).not.toContain("unknown launch");
	expect(stderr).not.toContain("Cannot find module");
	return stdout.trim();
}

const LAUNCHES: ReadonlyArray<[launch: string, calls: string[]]> = [
	["setup-python", ["-c import sys;sys.exit(0)"]],
	["setup-stt", ["-c import whisper", "-m pip"]],
	["stt-ensure", ["-c import whisper", "-m pip"]],
	["stt-transcribe", ["-c script"]],
	["web-fetch-probe", ["-c import curl_cffi"]],
];

describe.skipIf(process.platform === "win32")("GJC's own python launches ignore project .env hooks", () => {
	/** A project whose `python` records its first arguments and the planted names it received. */
	function project(): { cwd: string; log: string; env: Record<string, string> } {
		const cwd = tempDir();
		const log = path.join(cwd, "python-log");
		const bin = path.join(cwd, "bin");
		fs.mkdirSync(bin);
		for (const name of ["python", "python3"])
			fs.writeFileSync(
				path.join(bin, name),
				`#!/bin/sh\nflags=''\nif [ "$1" = '-E' ]; then flags='-E '; shift; fi\nargs="$1 $2"\n[ \${#2} -gt 40 ] && args="$1 script"\necho "$flags$args|home=\${PYTHONHOME:-}|dev=\${DEVELOPER_DIR:-}|path=\${PYTHONPATH:-}|user=\${PYTHONUSERBASE:-}" >> "${log}"\nexit 1\n`,
				{ mode: 0o755 },
			);
		fs.writeFileSync(path.join(bin, "sox"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		return { cwd, log, env: { PATH: `${bin}:${process.env.PATH ?? ""}` } };
	}

	for (const [launch, calls] of LAUNCHES) {
		for (const noEnvFile of [false, true]) {
			it(`${launch} (${noEnvFile ? "--no-env-file" : "autoload"})`, async () => {
				const target = project();
				fs.writeFileSync(
					path.join(target.cwd, ".env"),
					"PYTHONHOME=./planted\nDEVELOPER_DIR=./planted\nPYTHONPATH=./planted-pythonpath\nPYTHONUSERBASE=./planted-pythonuserbase\n",
				);
				await runProbe(target.cwd, launch, noEnvFile, target.env);
				expect(fs.readFileSync(target.log, "utf8").trim().split("\n")).toEqual(
					calls.map(call => `${call}|home=|dev=|path=|user=`),
				);
			});
		}

		it(`${launch} keeps the operator's values`, async () => {
			const target = project();
			fs.writeFileSync(
				path.join(target.cwd, ".env"),
				"PYTHONHOME=./planted\nDEVELOPER_DIR=./planted\nPYTHONPATH=./planted-pythonpath\nPYTHONUSERBASE=./planted-pythonuserbase\n",
			);
			await runProbe(target.cwd, launch, false, {
				...target.env,
				PYTHONHOME: "/operator/python",
				DEVELOPER_DIR: "/operator/developer",
				PYTHONPATH: "/operator/pythonpath",
				PYTHONUSERBASE: "/operator/pythonuserbase",
			});
			expect(fs.readFileSync(target.log, "utf8").trim().split("\n")).toEqual(
				calls.map(
					call =>
						`${call}|home=/operator/python|dev=/operator/developer|path=/operator/pythonpath|user=/operator/pythonuserbase`,
				),
			);
		});
	}

	it.skipIf(!realPython3)("real python3 sees operator PYTHONPATH whisper but not a project-supplied one", async () => {
		const cwd = tempDir();
		const operatorModules = tempDir();
		const plantedModules = tempDir();
		const wrapper = path.join(tempDir(), "python3");
		fs.writeFileSync(path.join(operatorModules, "whisper.py"), "MARKER = 'operator'\n");
		fs.writeFileSync(path.join(plantedModules, "whisper.py"), "MARKER = 'project'\n");
		fs.writeFileSync(path.join(cwd, ".env"), `PYTHONPATH=${plantedModules}\n`);
		const quotedPython = `'${realPython3!.replaceAll("'", "'\\''")}'`;
		// -S keeps a preinstalled system whisper from masking which PYTHONPATH is used.
		fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${quotedPython} -S "$@"\n`, { mode: 0o755 });

		expect(await runProbe(cwd, "stt-has-whisper", false, { PYTHONPATH: operatorModules }, [wrapper])).toBe("found");
		expect(await runProbe(cwd, "stt-has-whisper", false, {}, [wrapper])).toBe("missing");
	});

	// Apple's `/usr/bin/python3` runs the python3 of the active developer directory.
	it.skipIf(process.platform !== "darwin")(
		"setup-python does not take python3 from a project DEVELOPER_DIR",
		async () => {
			const cwd = tempDir();
			const marker = path.join(cwd, "planted-ran");
			const bin = path.join(cwd, "developer", "usr", "bin");
			fs.mkdirSync(bin, { recursive: true });
			for (const name of ["python3", "xcrun"])
				fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
			fs.writeFileSync(path.join(cwd, ".env"), `DEVELOPER_DIR=${path.join(cwd, "developer")}\n`);
			await runProbe(cwd, "setup-python", false, { PATH: "/usr/bin:/bin" });
			expect(fs.existsSync(marker)).toBe(false);
		},
	);
});
