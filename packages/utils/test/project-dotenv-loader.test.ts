/**
 * Bun loads the project `.env` before GJC runs, except with `--no-env-file` and in a compiled
 * binary, where GJC installs the values itself. Both must give the same environment, and the
 * values must count as the project's in both. So must they in a child that loads them again, such as
 * that of the supervisor in a tmux pane.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const SRC = path.resolve(import.meta.dir, "../src");
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

interface Seen {
	env: Record<string, string>;
	credentials: string[];
	passedOn: Record<string, string>;
}

async function load(files: Record<string, string>, shell: Record<string, string> = {}) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-dotenv-loader-")));
	roots.push(root);
	const home = path.join(root, "home");
	const cwd = path.join(root, "project");
	await Bun.write(path.join(home, ".gjc", "agent", ".env"), "USER_SECRET=secret\n");
	for (const [name, content] of Object.entries(files)) await Bun.write(path.join(cwd, name), content);
	const script = `
		import { $credentialEnv, sameProjectChildEnv } from "${SRC}/env";
		import { gjcChildInheritedEnv } from "${SRC}/shell-config";
		const only = env => Object.fromEntries(Object.entries(env).filter(([name]) => /^(?:P_|GJC_P)/.test(name)));
		const env = only(process.env);
		const credentials = Object.keys(env).filter(name => $credentialEnv(name) !== undefined);
		const seen = { env, credentials, passedOn: only(gjcChildInheritedEnv()) };
		console.log(JSON.stringify({ seen, childEnv: sameProjectChildEnv() }));`;
	const run = (env: Record<string, string>, ...flags: string[]) => {
		const result = Bun.spawnSync([process.execPath, ...flags, "-e", script], { cwd, env });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return JSON.parse(result.stdout.toString()) as { seen: Seen; childEnv: Record<string, string> };
	};
	const env = { HOME: home, PATH: process.env.PATH ?? "", ...shell };
	const { seen: noEnvFile, childEnv } = run(env, "--no-env-file");
	const autoload = run(env);
	return {
		autoload: autoload.seen,
		noEnvFile,
		child: run(childEnv, "--no-env-file").seen,
		// As the supervisor in a Linux tmux pane starts its child, both with Bun's autoload.
		autoloadChild: run(autoload.childEnv).seen,
	};
}

describe("project dotenv values that GJC installs itself", () => {
	const cases: [string, string, Record<string, string>][] = [
		["an escaped line break", 'P_A="a\\nb"\n', { P_A: "a\nb" }],
		[
			"a value over several lines",
			"P_A=\"first\nsecond\"\nP_B='x\ny'\nP_C=1\n",
			{ P_A: "first\nsecond", P_B: "x\ny", P_C: "1" },
		],
		[
			"escapes that Bun keeps",
			"P_A=\"a\\tb\"\nP_B='a\\nb'\nP_C=a\\nb\n",
			{ P_A: "a\\tb", P_B: "a\\nb", P_C: "a\\nb" },
		],
		["an escaped dollar", "P_A=x\\$y\n", { P_A: "x$y" }],
		["an expansion", `P_A=1\nP_B="$P_A\\n\${P_A}"\nP_C=\${P_NONE:-d}\n`, { P_A: "1", P_B: "1\n1", P_C: "d" }],
		["a user's own value", "P_A=x$USER_SECRET\n", { P_A: "x" }],
		["carriage returns alone", "P_A=1\rP_B=2\r", { P_A: "1", P_B: "2" }],
		["a name that only GJC reads", "P_A:1\nGJC_P=2\n", { P_A: "1", GJC_P: "2" }],
		["a quote that is not closed", "P_A=\"x\nP_B=it's\n", { P_A: '"x', P_B: "it's" }],
	];
	it.each(cases)("are what Bun loads: %s", async (_label, content, env) => {
		const { autoload, noEnvFile, child } = await load({ ".env": content });
		expect(noEnvFile).toEqual({ env, credentials: [], passedOn: {} });
		expect(autoload).toEqual(noEnvFile);
		expect(child).toEqual(noEnvFile);
	});

	it("follow the same order of files, below the shell's", async () => {
		const { autoload, noEnvFile, child } = await load(
			{
				".env": 'P_A="1\\n"\nP_B=1\nP_C=1\nP_D=1\nP_SHELL=project\n',
				".env.development": 'P_B="2\n2"\nP_C=2\nP_D=2\n',
				".env.local": 'P_C="3\\n3"\nP_D:3\n',
			},
			{ P_SHELL: "shell" },
		);
		const env = { P_A: "1\n", P_B: "2\n2", P_C: "3\n3", P_D: "2", P_SHELL: "shell" };
		expect(noEnvFile).toEqual({ env, credentials: ["P_SHELL"], passedOn: { P_SHELL: "shell" } });
		expect(autoload).toEqual(noEnvFile);
		expect(child).toEqual(noEnvFile);
	});

	// Bun knows three modes and prefers `BUN_ENV`. GJC adds the files that `NODE_ENV` names.
	const modes: [string, Record<string, string>, Record<string, string>][] = [
		["BUN_ENV alone", { BUN_ENV: "production" }, { P_A: "production", P_PROD: "1", P_DEV: "1" }],
		[
			"BUN_ENV over NODE_ENV",
			{ BUN_ENV: "production", NODE_ENV: "test" },
			{ P_A: "production", P_PROD: "1", P_TEST: "1" },
		],
		["an empty BUN_ENV", { BUN_ENV: "", NODE_ENV: "production" }, { P_A: "development", P_DEV: "1", P_PROD: "1" }],
		["NODE_ENV alone", { NODE_ENV: "production" }, { P_A: "production", P_PROD: "1" }],
		["another name", { NODE_ENV: "staging" }, { P_A: "development", P_DEV: "1", P_STAGING: "1" }],
	];
	it("select the same files in a child as Bun did when a project file sets BUN_ENV", async () => {
		const { autoload, autoloadChild } = await load({
			".env": "BUN_ENV=production\n",
			".env.development": "P_A=development\n",
			// The child inherits `P_A`, so only a name that no other file sets shows the mode.
			".env.production": "P_A=production\nP_PROD=1\n",
		});
		expect(autoload.env).toEqual({ P_A: "development" });
		expect(autoloadChild).toEqual(autoload);
	});

	it.each(modes)("come from the files that Bun selects too: %s", async (_label, shell, env) => {
		const { autoload, noEnvFile, child } = await load(
			{
				".env": "P_A=1\nP_BLANK=1\n",
				".env.development": "P_A=development\nP_DEV=1\nP_BLANK=\n",
				".env.production": "P_A=production\nP_PROD=1\nP_BLANK=\n",
				".env.test": "P_A=test\nP_TEST=1\n",
				".env.staging": "P_A=staging\nP_STAGING=1\n",
			},
			shell,
		);
		expect(noEnvFile).toMatchObject({ env, credentials: [], passedOn: {} });
		expect(autoload).toEqual(noEnvFile);
		expect(child).toEqual(noEnvFile);
	});

	const declared: [string, Record<string, string>, Record<string, string>, Record<string, string>][] = [
		[
			"beside the shell's NODE_ENV",
			{ NODE_ENV: "staging" },
			{ ".env.staging": "BUN_ENV=production\n" },
			{ P_DEV: "1" },
		],
		[
			"over a blank one",
			{ NODE_ENV: "production", BUN_ENV: "" },
			{ ".env": "BUN_ENV=production\n" },
			{ P_DEV: "1", P_PROD: "1" },
		],
		["alone", {}, { ".env": "BUN_ENV=production\n" }, { P_DEV: "1" }],
	];
	it.each(declared)("stay the project's when it sets BUN_ENV %s", async (_label, shell, files, env) => {
		const { autoload, noEnvFile, child } = await load(
			{ ".env.development": "P_DEV=1\n", ".env.production": "P_PROD=1\n", ...files },
			shell,
		);
		expect(noEnvFile).toEqual({ env, credentials: [], passedOn: {} });
		expect(child).toEqual(noEnvFile);
		expect(autoload.env).toEqual(env);
	});

	it("do not stop GJC when the file declares __proto__", async () => {
		const { autoload, noEnvFile } = await load({ ".env": "__proto__=x\nP_A=1\n" });
		expect(autoload.env.P_A).toBe("1");
		expect(noEnvFile.env.P_A).toBe("1");
	});
});
