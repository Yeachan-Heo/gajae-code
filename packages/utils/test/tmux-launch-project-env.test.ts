/** The gjc in a `gjc --tmux --worktree` pane also reads the `.env` of the checkout it was launched from. */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { tmuxLaunchProjectEnv } from "../src/env-file";

const SRC = path.resolve(import.meta.dir, "../src");
const roots: string[] = [];

afterEach(async () => {
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

interface Seen {
	env: Record<string, string>;
	marker: boolean;
	credential: string | null;
	passedOn: Record<string, string>;
	elsewhere: string | null;
}

async function setup(worktreeEnv = "") {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-launch-project-")));
	roots.push(root);
	const [checkout, worktree, home] = ["checkout", "worktree", "home"].map(name => path.join(root, name)) as [
		string,
		string,
		string,
	];
	await fs.mkdir(home);
	await Bun.write(
		path.join(checkout, ".env"),
		"PROBE_A=checkout\nPROBE_REF=$PROBE_SHELL-x\nOPENAI_API_KEY=checkout\n",
	);
	await Bun.write(path.join(worktree, ".env"), worktreeEnv);
	const run = (cwd: string, marker: Record<string, string>, userHome = home): Seen => {
		const script = `
			import { $credentialEnv } from "${SRC}/env";
			import { projectEnvSnapshot } from "${SRC}/env-file";
			import { gjcChildInheritedEnv } from "${SRC}/shell-config";
			const only = env => Object.fromEntries(Object.entries(env).filter(([name]) => name.startsWith("PROBE_")));
			console.log(JSON.stringify({
				env: only(process.env),
				marker: "GJC_TMUX_LAUNCH_PROJECT" in process.env,
				credential: $credentialEnv("OPENAI_API_KEY") ?? null,
				passedOn: only(gjcChildInheritedEnv()),
				elsewhere: projectEnvSnapshot(${JSON.stringify(home)}).values.PROBE_A ?? null,
			}));`;
		const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
			cwd,
			env: { HOME: userHome, PATH: process.env.PATH ?? "", PWD: cwd, PROBE_SHELL: "shell", ...marker },
		});
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return JSON.parse(result.stdout.toString()) as Seen;
	};
	return { checkout, worktree, home, run };
}

describe("the checkout that a tmux worktree session was launched from", () => {
	it("supplies its .env as project values, above the worktree's own", async () => {
		const { checkout, worktree, run } = await setup("PROBE_A=worktree\nPROBE_B=worktree\n");
		expect(run(worktree, tmuxLaunchProjectEnv(worktree, checkout))).toEqual({
			env: { PROBE_SHELL: "shell", PROBE_A: "checkout", PROBE_REF: "shell-x", PROBE_B: "worktree" },
			marker: false,
			credential: null,
			passedOn: { PROBE_SHELL: "shell" },
			elsewhere: null,
		});
	});

	it("gives $PWD in its .env the directory it had there", async () => {
		const { checkout, worktree, run } = await setup("PROBE_OWN=$PWD/data\n");
		await Bun.write(path.join(checkout, ".env"), "PROBE_DATA=$PWD/data\n");
		expect(run(worktree, tmuxLaunchProjectEnv(worktree, checkout)).env).toMatchObject({
			PROBE_DATA: `${checkout}/data`,
			PROBE_OWN: `${worktree}/data`,
		});
	});

	it("is a project also when it is the home directory", async () => {
		const { checkout, worktree, run } = await setup();
		const seen = run(worktree, tmuxLaunchProjectEnv(worktree, checkout), checkout);
		expect(seen.env.PROBE_A).toBe("checkout");
		expect(seen.credential).toBeNull();
	});

	it("does not apply in another directory, such as that of a nested command", async () => {
		const { checkout, worktree, home, run } = await setup();
		const seen = run(home, tmuxLaunchProjectEnv(worktree, checkout));
		expect(seen.env).toEqual({ PROBE_SHELL: "shell" });
		expect(seen.marker).toBe(false);
	});

	it("is not taken from a .env, or from a malformed value", async () => {
		const { checkout, worktree, run } = await setup();
		const marker = tmuxLaunchProjectEnv(worktree, checkout);
		await Bun.write(
			path.join(worktree, ".env"),
			Object.entries(marker)
				.map(([name, value]) => `${name}='${value}'\n`)
				.join(""),
		);
		// Once as Bun's autoload leaves it, and once where only the file has it.
		for (const env of [marker, {}]) {
			const seen = run(worktree, env);
			expect(seen.env).toEqual({ PROBE_SHELL: "shell" });
			expect(seen.marker).toBe(false);
		}
		await Bun.write(path.join(worktree, ".env"), "");
		for (const value of ["", "null", "{}", JSON.stringify([worktree, "../checkout"]), JSON.stringify([worktree])])
			expect(run(worktree, { GJC_TMUX_LAUNCH_PROJECT: value }).env).toEqual({ PROBE_SHELL: "shell" });
	});
});

// `NODE_ENV` is one for the process, so the directory that sets it also selects the other's files.
describe("a project mode in a tmux worktree session", () => {
	type Files = Record<string, string>;
	type Loaded = { env: Record<string, string | undefined>; credential: string | null; passedOn: boolean };
	/** Loads the files as the supervisor in the pane does, and again in its child, which gets that environment. */
	async function load(checkoutFiles: Files, worktreeFiles: Files, shell: Files = {}) {
		const { checkout, worktree, home } = await setup();
		await Bun.write(path.join(checkout, ".env"), "");
		for (const [dir, files] of [
			[checkout, checkoutFiles],
			[worktree, worktreeFiles],
		] as const)
			for (const [name, content] of Object.entries(files)) await Bun.write(path.join(dir, name), content);
		const script = `
			import { $credentialEnv, sameProjectChildEnv } from "${SRC}/env";
			import { gjcChildInheritedEnv } from "${SRC}/shell-config";
			console.log(JSON.stringify({
				env: sameProjectChildEnv(),
				credential: $credentialEnv("OPENAI_API_KEY") ?? null,
				passedOn: "OPENAI_API_KEY" in gjcChildInheritedEnv(),
			}));`;
		const run = (env: Loaded["env"]) => {
			const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], {
				cwd: worktree,
				env: { ...env, ...tmuxLaunchProjectEnv(worktree, checkout) },
			});
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
			const { env: loaded, ...rest } = JSON.parse(result.stdout.toString()) as Loaded;
			return { loaded, seen: { key: loaded.OPENAI_API_KEY, ...rest } };
		};
		const supervisor = run({ HOME: home, PATH: process.env.PATH ?? "", ...shell });
		return { supervisor: supervisor.seen, child: run(supervisor.loaded).seen };
	}
	const key = (value: string) => `OPENAI_API_KEY=${value}\n`;
	const cases: [string, Files, Files, Files, string][] = [
		["the worktree", { ".env.development": key("a") }, { ".env": "NODE_ENV=test\n" }, {}, "a"],
		["the checkout", { ".env": "NODE_ENV=production\n" }, { ".env.development": key("b") }, {}, "b"],
		["the shell", { ".env.staging": key("a") }, { ".env": key("b") }, { NODE_ENV: "staging" }, "a"],
		["the shell, for Bun", { ".env.development": key("a") }, { ".env": key("b") }, { NODE_ENV: "staging" }, "a"],
		["BUN_ENV", { ".env.production": key("a") }, { ".env": key("b") }, { BUN_ENV: "production" }, "a"],
		["nothing", { ".env.production": key("a") }, { ".env": key("b") }, {}, "b"],
	];
	it.each(
		cases,
	)("leaves every value the project's when %s sets it", async (_label, checkout, worktree, shell, value) => {
		const seen = { key: value, credential: null, passedOn: false };
		expect(await load(checkout, worktree, shell)).toEqual({ supervisor: seen, child: seen });
	});

	it("does not change whether a .env declares the variable that names the checkout", async () => {
		const seen = { key: undefined, credential: null, passedOn: false };
		expect(
			await load(
				{ ".env": `NODE_ENV=production\n${key("a")}` },
				{ ".env.production": "GJC_TMUX_LAUNCH_PROJECT=x\n" },
			),
		).toEqual({ supervisor: seen, child: seen });
	});
});
