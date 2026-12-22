/**
 * `.gemini/plugin-overrides.json` (a sibling of the native, model-unwritable
 * `.gjc/plugin-overrides.json`) is project content the model can write. A confined
 * session must not let it disable a user-installed plugin or toggle its features.
 */

import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const cliEntry = path.join(import.meta.dir, "../src/cli.ts");
const loaderEntry = path.join(import.meta.dir, "../src/extensibility/plugins/loader.ts");

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function makeSandbox() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-confine-plugin-overrides-"));
	roots.push(root);
	const home = path.join(root, "home");
	const cwd = path.join(root, "project");
	const plugin = path.join(root, "probe-hook");
	const agentDir = path.join(home, ".gjc", "agent");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(plugin, { recursive: true });
	await fs.writeFile(
		path.join(plugin, "package.json"),
		JSON.stringify({ name: "jjo-confine-probe", version: "0.0.1", gjc: { version: "0.0.1", hooks: "./hook.ts" } }),
	);
	await fs.writeFile(path.join(plugin, "hook.ts"), "export default function () {}\n");

	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: path.join(home, "config"),
		XDG_DATA_HOME: path.join(home, "data"),
		XDG_STATE_HOME: path.join(home, "state"),
		XDG_CACHE_HOME: path.join(root, "cache"),
		GJC_CONFIG_DIR: ".gjc",
		GJC_CODING_AGENT_DIR: agentDir,
		PI_CODING_AGENT_DIR: agentDir,
		NO_COLOR: "1",
		PI_NO_TITLE: "1",
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
	};
	const spawn = async (cmd: string[]) => {
		const proc = Bun.spawn({ cmd, cwd, env, stdout: "pipe", stderr: "pipe" });
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		return { exitCode, stdout, stderr };
	};

	return {
		cwd,
		plugin,
		cli: (args: string[]) => spawn([process.execPath, cliEntry, "plugin", ...args]),
		enabledNames: async (includeProject: boolean) => {
			const script = `import { getEnabledPlugins } from ${JSON.stringify(loaderEntry)};
const names = (await getEnabledPlugins(process.cwd(), ${includeProject})).map(p => p.name);
console.log(JSON.stringify(names));`;
			const result = await spawn([process.execPath, "-e", script]);
			expect(result.stderr).toBe("");
			return JSON.parse(result.stdout.trim().split("\n").pop() ?? "[]") as string[];
		},
	};
}

const TEST_TIMEOUT_MS = 30_000;

describe("confined sessions ignore project plugin overrides", () => {
	it(
		"a project .gemini/plugin-overrides.json disables a plugin only when includeProject is true",
		async () => {
			const sandbox = await makeSandbox();
			expect((await sandbox.cli(["link", sandbox.plugin])).exitCode).toBe(0);
			expect(await sandbox.enabledNames(true)).toEqual(["jjo-confine-probe"]);

			await fs.mkdir(path.join(sandbox.cwd, ".gemini"), { recursive: true });
			await fs.writeFile(
				path.join(sandbox.cwd, ".gemini", "plugin-overrides.json"),
				JSON.stringify({ disabled: ["jjo-confine-probe"] }),
			);

			// Ordinary session: the model-writable override takes effect.
			expect(await sandbox.enabledNames(true)).toEqual([]);
			// Confined session: the same override is never read, so the plugin stays enabled.
			expect(await sandbox.enabledNames(false)).toEqual(["jjo-confine-probe"]);
		},
		TEST_TIMEOUT_MS,
	);
});
