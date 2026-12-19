import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const MODULE = path.resolve(import.meta.dir, "../src/exported-env.ts");
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"tells an exported value from one that Bun loaded from a .env or the process assigned",
	async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-exported-env-"));
		roots.push(root);
		await Bun.write(path.join(root, ".env"), "PROBE_BOTH=same\nPROBE_FILE=file\nPROBE_BLANK=file\n");
		const script = `
			import { exportedEnvValue } from ${JSON.stringify(MODULE)};
			process.env.PROBE_ASSIGNED = "assigned";
			process.env.PROBE_SHELL = "assigned";
			process.title = "gjc ".repeat(64);
			const names = ["BOTH", "FILE", "BLANK", "ASSIGNED", "SHELL", "UNSET"].map(name => "PROBE_" + name);
			console.log(JSON.stringify(names.map(name => [process.env[name] ?? "unset", exportedEnvValue(name) ?? "unset"])));`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd: root,
			env: { PATH: process.env.PATH ?? "", PROBE_BOTH: "same", PROBE_BLANK: "", PROBE_SHELL: "é=1" },
		});
		expect(result.stderr.toString()).toBe("");
		expect(JSON.parse(result.stdout.toString())).toEqual([
			["same", "same"],
			["file", "unset"],
			["", ""],
			["assigned", "unset"],
			["assigned", "é=1"],
			["unset", "unset"],
		]);
	},
);
