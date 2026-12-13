import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gitVersionAtLeastInertRead } from "../../src/utils/git";

// Each child takes its own startup dotenv snapshot, before importing the Git wrapper.
const evidence = path.resolve(import.meta.dir, "../../src/fresh-audit/evidence.ts");
const version = Bun.spawnSync(["git", "--version"]).stdout.toString();
for (const mode of ["absent", "empty", "relative", "inherited"] as const) {
	it.skipIf(process.platform === "win32" || !gitVersionAtLeastInertRead(version))(
		`requires an absolute inherited Git path (${mode})`,
		() => {
			const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-audit-launch-"));
			try {
				const bin = path.join(cwd, "bin");
				fs.mkdirSync(bin);
				const marker = path.join(cwd, "invoked");
				fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho invoked > "$MARKER"\nexit 1\n`, { mode: 0o755 });
				expect(Bun.spawnSync(["git", "init", "-q", "--template="], { cwd }).exitCode).toBe(0);
				fs.writeFileSync(path.join(cwd, ".env"), `PATH=${bin}\n`);
				const env: NodeJS.ProcessEnv = { ...process.env, MARKER: marker };
				if (mode === "absent") delete env.PATH;
				if (mode === "empty") env.PATH = "";
				if (mode === "relative") env.PATH = ":bin:.";
				const script = `
				const { collectWorkspaceState } = await import(${JSON.stringify(evidence)});
				const calls = [];
				const spawn = Bun.spawn;
				Bun.spawn = (args, options) => { calls.push(args[0]); return spawn(args, options); };
				if (${mode === "inherited"}) process.env.PATH = ${JSON.stringify(bin)};
				const state = await collectWorkspaceState(process.cwd());
				console.log(JSON.stringify({ state, calls }));`;
				const child = Bun.spawnSync([process.execPath, "-e", script], { cwd, env });
				expect(child.exitCode, child.stderr.toString()).toBe(0);
				expect(fs.existsSync(marker)).toBe(false);
				const { state, calls } = JSON.parse(child.stdout.toString());
				if (mode === "inherited") {
					expect(state).toMatchObject({ kind: "git", status: expect.stringContaining("?? .env") });
					expect(calls.length).toBeGreaterThan(5);
					expect(new Set(calls)).toEqual(new Set([Bun.which("git")]));
				} else {
					expect(state).toMatchObject({
						kind: "git_error",
						message: expect.stringContaining("trusted launch PATH"),
					});
					expect(calls).toEqual([]);
				}
			} finally {
				fs.rmSync(cwd, { recursive: true, force: true });
			}
		},
	);
}
