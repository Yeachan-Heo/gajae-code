import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { executeBash } from "../src/exec/bash-executor";
import * as confineSandbox from "../src/tools/confine-sandbox";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("--confine shell launcher", () => {
	it.skipIf(process.platform === "darwin")(
		"refuses a sandboxed command where this build has no process sandbox, without running it",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-no-sandbox-"));
			try {
				const marker = path.join(root, "ran");
				const outcome = await executeBash(`touch ${JSON.stringify(marker)}`, { cwd: root, sandboxRoot: root }).then(
					result => `ran: ${result.output}`,
					error => String(error),
				);
				expect(outcome).toContain("require a process sandbox");
				expect(await Bun.file(marker).exists()).toBe(false);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
	);

	it("gives the unsandboxed launcher none of the call's environment variables", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-launcher-env-"));
		try {
			// Stand in for `env -i ... sandbox-exec ...` with a command that reports what the
			// launcher shell itself sees before any sandbox applies.
			const sandboxed = vi
				.spyOn(confineSandbox, "sandboxedShellCommand")
				.mockReturnValue(`printf '%s' "\${GJC_LAUNCHER_PROBE-absent}"`);
			const result = await executeBash("true", {
				cwd: root,
				sandboxRoot: root,
				env: { GJC_LAUNCHER_PROBE: "from-the-model" },
			});
			expect(result.output.trim()).toBe("absent");
			// The variables still reach the sandboxed command, through the command line.
			expect(sandboxed).toHaveBeenCalledWith(
				"true",
				root,
				expect.objectContaining({ GJC_LAUNCHER_PROBE: "from-the-model" }),
				undefined,
			);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
