import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

test.skipIf(process.platform !== "linux")(
	"cold prompt builds never spawn lspci",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-no-gpu-probe-"));
		const marker = path.join(root, "lspci-called");
		const executable = path.join(root, "lspci");
		await Bun.write(executable, '#!/bin/sh\nprintf called > "$GPU_PROBE_MARKER"\nprintf "VGA: Test GPU\\n"\n');
		await fs.chmod(executable, 0o700);
		const env = {
			PATH: `${root}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
			HOME: root,
			XDG_CONFIG_HOME: path.join(root, "config"),
			XDG_CACHE_HOME: path.join(root, "cache"),
			XDG_DATA_HOME: path.join(root, "data"),
			XDG_STATE_HOME: path.join(root, "state"),
			GPU_PROBE_MARKER: marker,
		};
		try {
			// Prove that the sentinel is executable and visible on the child's PATH.
			const control = Bun.spawn(["/bin/sh", "-c", "lspci"], { env, stdout: "pipe", stderr: "pipe" });
			expect(await control.exited).toBe(0);
			expect(await Bun.file(marker).text()).toBe("called");
			await fs.unlink(marker);
			const child = Bun.spawn(
				[
					process.execPath,
					"-e",
					`
				import { buildSystemPrompt } from "@gajae-code/coding-agent/system-prompt";
				const cwd = process.env.HOME;
				for (const subagent of [false, true]) {
					const { systemPrompt } = await buildSystemPrompt({
						cwd, contextFiles: [], skills: [], rules: [], toolNames: ["read"], subagent,
						workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
					});
					process.stdout.write(systemPrompt.join("\\n"));
				}
				`,
				],
				{ cwd: path.resolve(import.meta.dir, "../../.."), env, stdout: "pipe", stderr: "pipe" },
			);
			const timer = setTimeout(() => child.kill(), 20_000);
			try {
				const [stdout, stderr, code] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect(code, stderr).toBe(0);
				expect(stdout).toContain("<workstation>");
				expect(await Bun.file(marker).exists()).toBe(false);
				expect(stdout).not.toContain("- GPU:");
			} finally {
				clearTimeout(timer);
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);
