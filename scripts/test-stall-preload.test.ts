import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const preload = path.join(import.meta.dir, "test-stall-preload.ts");
const fixture = `import { afterEach, test } from "bun:test";
let current = 0;
afterEach(() => {
	if (current !== 2) throw new Error("intended teardown failure " + current);
});
test("first", () => { current = 1; });
test("middle", () => {
	current = 2;
	Bun.sleepSync(200);
});
test("last", () => { current = 3; });
`;

test("serial stall samples include the final gap and mark skipped teardown incomplete", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-test-stall-preload-"));
	try {
		await Bun.write(path.join(cwd, "fixture.test.ts"), fixture);
		const child = Bun.spawnSync([process.execPath, "test", "--preload", preload, "./fixture.test.ts"], { cwd });
		const stderr = Bun.stripANSI(child.stderr.toString());
		expect(child.exitCode).toBe(1);
		const errors = [...stderr.matchAll(/^error: (.+)$/gm)].map(match => match[1]);
		expect(errors).toEqual(["intended teardown failure 1", "intended teardown failure 3"]);
		const records = [...stderr.matchAll(/^\[test-stall\] (.+)$/gm)].map(match => JSON.parse(match[1]));
		expect(records).toHaveLength(3);
		expect(records[0]).toEqual({ ordinal: 1, incomplete: true });
		expect(records[2]).toEqual({ ordinal: 3, incomplete: true });
		// A synchronous sleep at the end cannot be sampled by a timer until the test returns.
		expect(records[1].ordinal).toBe(2);
		expect(records[1].maxDelayMs).toBeGreaterThan(150);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});
