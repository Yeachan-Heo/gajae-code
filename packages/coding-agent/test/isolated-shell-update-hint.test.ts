import { describe, expect, it } from "bun:test";
import { IsolatedShell } from "@gajae-code/coding-agent/exec/isolated-shell";

const LONG_RUNNING_SCRIPT = "process.stdin.resume(); setInterval(() => {}, 1000);";

async function firstReadyError(script: string): Promise<Error> {
	const shell = new IsolatedShell(undefined, {
		workerArgv: [process.execPath, "-e", `${script}\n${LONG_RUNNING_SCRIPT}`],
	});
	try {
		await shell.ready();
		throw new Error("expected the isolated shell worker to fail");
	} catch (error) {
		return error as Error;
	} finally {
		await shell.close().catch(() => undefined);
	}
}

describe("isolated shell worker update hint (issue #9105)", () => {
	it.skipIf(process.platform === "win32")(
		"hints that gjc may have been updated when the worker prints CLI help",
		async () => {
			const error = await firstReadyError(
				'process.stdout.write("Red-claw AI coding assistant\\n\\nUSAGE\\n  $ gjc launch [MESSAGES]\\n");',
			);
			expect(error.message).toContain(
				"Isolated shell worker emitted invalid protocol output: Red-claw AI coding assistant",
			);
			expect(error.message).toContain("gjc may have been updated while this session was open");
			expect(error.message).toContain("restart this session");
		},
		10_000,
	);

	it.skipIf(process.platform === "win32")(
		"keeps the ordinary protocol error for genuinely broken worker output",
		async () => {
			const error = await firstReadyError('process.stdout.write("worker boot failure\\n");');
			expect(error.message).toBe("Isolated shell worker emitted invalid protocol output: worker boot failure");
			expect(error.message).not.toContain("updated");
			expect(error.message).not.toContain("restart");
		},
		10_000,
	);

	it.skipIf(process.platform === "win32")(
		"hints an update when the updated binary rejects the worker argument",
		async () => {
			const error = await firstReadyError(
				'process.stderr.write("Unknown option: --internal-bash-shell-worker\\n"); setTimeout(() => process.stdout.write("worker boot failure\\n"), 50);',
			);
			expect(error.message).toContain("gjc may have been updated while this session was open");
		},
		10_000,
	);
});
