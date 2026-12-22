import { expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { runBashPreflight } from "../../src/tools/bash-preflight";
import { ToolAbortError } from "../../src/tools/tool-errors";

const options = { cwd: process.cwd(), sessionRoot: process.cwd(), brushBash: true, env: { TARGET: "build" } };
const request = { command: "git status; ".repeat(1_000), options, overlay: {} };

it("uses the module-relative source worker even when PI_COMPILED is exported", async () => {
	const entry = path.resolve(import.meta.dir, "../../src/tools/bash-preflight.ts");
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`
		import { runBashPreflight } from ${JSON.stringify(entry)};
		const result = await runBashPreflight({command: "echo ok", options: {cwd: process.cwd(), env: {}}, overlay: {}});
		if (result.block) process.exitCode = 1;
	`,
		],
		{ cwd: os.tmpdir(), env: { ...process.env, PI_COMPILED: "true" }, stderr: "pipe" },
	);
	expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
});

it("cancels an outstanding preflight without cancelling a sibling check", async () => {
	const controller = new AbortController();
	const pending = runBashPreflight(request, controller.signal);
	const sibling = runBashPreflight({ ...request, command: "bash -c 'echo ok'" });
	controller.abort();
	await expect(pending).rejects.toBeInstanceOf(ToolAbortError);
	expect(await sibling).toEqual({ block: false, requiresFreshShell: true });
});

it("bounds the preflight wait before execution and accepts later checks", async () => {
	await expect(runBashPreflight(request, undefined, 1)).rejects.toThrow(/preflight timed out.*not run/i);
	expect(await runBashPreflight({ ...request, command: "echo ok" })).toEqual({
		block: false,
		requiresFreshShell: false,
	});
});

it("fails closed when a request cannot be sent to the worker", async () => {
	const overlay = new Proxy({ TARGET: "build" }, {});
	await expect(runBashPreflight({ ...request, overlay })).rejects.toThrow(/preflight failed.*not run/i);
});

it("checks the per-command overlay without changing the caller's environment", async () => {
	const result = await runBashPreflight({ command: 'rm -rf "$TARGET"', options, overlay: { TARGET: options.cwd } });
	expect(result.block).toBe(true);
	expect(options.env.TARGET).toBe("build");
});
