import { describe, expect, it } from "bun:test";
import { NonZeroExitError, ptree } from "../src/index";

/** A child that writes far more stderr than the raw retention ceiling, then exits. */
function noisyStderr(exitCode: number): string[] {
	const script = `
const fs = require("node:fs");
const chunk = Buffer.alloc(65536, "x");
fs.writeSync(2, "HEAD");
for (let i = 0; i < 32; i++) fs.writeSync(2, chunk);
fs.writeSync(2, "TAIL-MARK");
process.exit(${exitCode});
`;
	return [process.execPath, "-e", script];
}

describe("ptree stderr retention", () => {
	it("returns lossless full stderr for wait({ stderr: 'full' })", async () => {
		const child = ptree.spawn(noisyStderr(0));
		const result = await child.wait({ stderr: "full" });
		expect(result.exitCode).toBe(0);
		expect(Buffer.byteLength(result.stderr, "utf8")).toBe(4 + 32 * 65536 + 9);
		expect(result.stderr.startsWith("HEAD")).toBe(true);
		expect(result.stderr.endsWith("TAIL-MARK")).toBe(true);
	});

	it("keeps a bounded diagnostic tail for a noisy failing child", async () => {
		const child = ptree.spawn(noisyStderr(7));
		const error = await child.wait().then(
			() => undefined,
			(reason: unknown) => reason,
		);
		expect(error).toBeInstanceOf(NonZeroExitError);
		const failure = error as NonZeroExitError;
		expect(failure.exitCode).toBe(7);
		expect(failure.stderr.length).toBeLessThanOrEqual(NonZeroExitError.MAX_TRACE);
		expect(failure.stderr.endsWith("TAIL-MARK")).toBe(true);
	});

	it("keeps only the bounded tail when spawn opts into tail retention", async () => {
		const child = ptree.spawn(noisyStderr(0), { stderrRetention: "tail" });
		const result = await child.wait();
		expect(result.exitCode).toBe(0);
		expect(result.stderr.length).toBeLessThanOrEqual(NonZeroExitError.MAX_TRACE);
		expect(result.stderr.endsWith("TAIL-MARK")).toBe(true);
		await child.exited;
	});

	it("rejects wait({ stderr: 'full' }) when spawn disabled raw retention", async () => {
		const child = ptree.spawn(noisyStderr(0), { stderrRetention: "tail" });
		await expect(child.wait({ stderr: "full" })).rejects.toThrow('stderr: "full" was requested');
		await child.exited;
	});
});
