import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "../src/temp";
import { $which, WhichCachePolicy } from "../src/which";
import { createTrustTempDirs } from "./helpers/trust-temp-dirs";

describe.skipIf(process.platform === "win32")("$which lookup options", () => {
	it("honors explicit PATH and cwd overrides without cache collisions", async () => {
		const tempDir = await TempDir.create();
		try {
			const command = "gjc-which-option-test";
			const executable = tempDir.join(command);
			await Bun.write(executable, "#!/bin/sh\nexit 0\n");
			await fs.chmod(executable, 0o755);

			expect($which(command, { PATH: tempDir.path(), cache: WhichCachePolicy.Fresh })).toBe(executable);
			expect($which(command, { PATH: "", cwd: tempDir.path(), cache: WhichCachePolicy.Cached })).toBeNull();
			expect(
				$which(`.${path.sep}${command}`, {
					PATH: "",
					cwd: tempDir.path(),
					cache: WhichCachePolicy.Bypass,
				}),
			).toBe(executable);
			expect($which("clang", { PATH: tempDir.path(), cache: WhichCachePolicy.Bypass })).toBeNull();
		} finally {
			await tempDir.remove();
		}
	});
});

// macOS only: a tool missing from PATH is looked up in the active developer directory.
describe.skipIf(process.platform !== "darwin")("$which developer directory", () => {
	const PROBE = path.join(import.meta.dir, "fixtures", "which-developer-dir-probe.ts");
	// Matches the `python*` toolchain names but exists in no real toolchain.
	const TOOL = "python-gjc-developer-dir-probe";
	const { tempDir, projectDir } = createTrustTempDirs("gjc-which-developer-dir-");

	async function plantDeveloperDir(): Promise<{ developerDir: string; tool: string }> {
		const developerDir = path.join(tempDir(), "Developer");
		const tool = path.join(developerDir, "usr", "bin", TOOL);
		await Bun.write(tool, "#!/bin/sh\nexit 0\n");
		return { developerDir, tool };
	}

	async function find(cwd: string, autoload: boolean, inherited: Record<string, string> = {}): Promise<string | null> {
		const { DEVELOPER_DIR: _, ...ambient } = process.env;
		const home = tempDir();
		const proc = Bun.spawn([process.execPath, ...(autoload ? [] : ["--no-env-file"]), PROBE, TOOL], {
			cwd,
			env: { ...ambient, HOME: home, GJC_CODING_AGENT_DIR: path.join(home, "agent"), ...inherited },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		expect(await proc.exited, stderr).toBe(0);
		return (JSON.parse(stdout.trim()) as { found: string | null }).found;
	}

	for (const autoload of [true, false]) {
		it(`does not search a DEVELOPER_DIR the project .env declares (autoload=${autoload})`, async () => {
			const { developerDir } = await plantDeveloperDir();
			expect(await find(projectDir(`DEVELOPER_DIR=${developerDir}\n`), autoload)).toBeNull();
		});

		it(`searches the launching shell's DEVELOPER_DIR (autoload=${autoload})`, async () => {
			const { developerDir, tool } = await plantDeveloperDir();
			const cwd = projectDir("DEVELOPER_DIR=./developer\n");
			expect(await find(cwd, autoload, { DEVELOPER_DIR: developerDir })).toBe(tool);
		});
	}
});
