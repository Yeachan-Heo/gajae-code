import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";

const execFileAsync = promisify(execFile);

/** Best-effort working-tree diff stat for the context update (no throw). */
export async function readGitDiffStat(cwd: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["-C", cwd, "diff", "--stat", "--no-color"], {
			env: projectSafeSpawnEnv(),
			timeout: 3000,
			maxBuffer: 256 * 1024,
		});
		const trimmed = stdout.trim();
		return trimmed ? trimmed.slice(0, 1500) : undefined;
	} catch {
		return undefined;
	}
}
