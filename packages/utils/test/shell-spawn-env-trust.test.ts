import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTrustTempDirs } from "./helpers/trust-temp-dirs";

/**
 * Every bash tool command runs with `getShellConfig().env`. bash sources
 * `BASH_ENV` before each non-interactive command, and git applies
 * `GIT_CONFIG_*` (for example `core.fsmonitor`, which git executes during
 * `git status`). A repository `.env` reaches that env through Bun's dotenv
 * autoload or the env module's own overlay, so without a boundary any command —
 * even a restricted role agent's allowlisted `git status` — would run
 * repository code. Both load paths are exercised.
 */

const PROBE = path.join(import.meta.dir, "fixtures", "shell-spawn-env-probe.ts");
const HOOK_KEYS = [
	"BASH_ENV",
	"BUN_OPTIONS",
	"BUN_INSPECT_PRELOAD",
	"PROMPT_COMMAND",
	"PYTHONHOME",
	"RUBYOPT",
	"RUBYLIB",
	"LESSOPEN",
	"LESSCLOSE",
	"CCC_OVERRIDE_OPTIONS",
	"COMPILER_PATH",
	"GCC_EXEC_PREFIX",
	"LLVM_CACHE_PLUGIN_PATH",
	"PERLLIB",
	"_JAVA_OPTIONS",
	"NPM_CONFIG_NODE_OPTIONS",
	"RIPGREP_CONFIG_PATH",
	"TAR_OPTIONS",
	"RSYNC_RSH",
	"MAKEFLAGS",
	"MAKEFILES",
	"SHELLOPTS",
	"PS4",
	"NODE_OPTIONS",
	"PYTHONPATH",
	"PYTHONUSERBASE",
	"PYTHONSTARTUP",
	"PERL5OPT",
	"PERL5LIB",
	"JAVA_TOOL_OPTIONS",
	"JDK_JAVA_OPTIONS",
	"GTK_MODULES",
	"GTK3_MODULES",
	"GTK_PATH",
	"LD_PRELOAD",
	"LD_AUDIT",
	"LD_LIBRARY_PATH",
	"DYLD_LIBRARY_PATH",
	"DEVELOPER_DIR",
	"GIT_ASKPASS",
	"SSH_ASKPASS",
	"GIT_EXEC_PATH",
	"GIT_PROXY_COMMAND",
	"GIT_SEQUENCE_EDITOR",
	"GIT_TEMPLATE_DIR",
	"ZDOTDIR",
	"ENV",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"XDG_CONFIG_HOME",
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_SSH_COMMAND",
	"GIT_EXTERNAL_DIFF",
	"GIT_CONFIG_COUNT",
	"GIT_CONFIG_KEY_0",
	"GIT_CONFIG_VALUE_0",
	"GIT_CONFIG_PARAMETERS",
	"UNRELATED_PROJECT_VAR",
] as const;
type Probe = Record<
	(typeof HOOK_KEYS)[number] | "SHARED_XDG_CONFIG_HOME" | "HOME" | "TRUSTED_HOME" | "LIVE_BASH_ENV" | "HOME_OVERRIDE",
	string | null
> & {
	PROJECT_DYNAMIC_BASH_ENV: boolean;
	PROJECT_HAS_BASH_ENV_VALUE: boolean;
	NPM_NODE_OPTIONS_NAMES: string[];
	GOPLS: Record<"win32" | "linux", Record<string, string | undefined>>;
	BROKER: Record<"win32" | "linux", Record<string, string | undefined>>;
};

const trustDirs = createTrustTempDirs("gjc-spawn-env-trust-");
const { tempDir, projectDir } = trustDirs;

async function probeIn(cwd: string, autoload: boolean, inherited: Record<string, string> = {}): Promise<Probe> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	for (const key of HOOK_KEYS) delete env[key];
	// A developer may export these, and an exported value wins over the project's.
	delete env.GOCACHE;
	delete env.GOENV;
	// Keep user-owned env files (agent `.env`, `~/.env`, shell rc) out of the result.
	env.HOME = tempDir();
	env.GJC_CODING_AGENT_DIR = tempDir();
	Object.assign(env, inherited);

	const args = autoload ? [PROBE] : ["--no-env-file", PROBE];
	const proc = Bun.spawn([process.execPath, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	if (exitCode !== 0) throw new Error(`probe failed (${exitCode}): ${stderr}`);
	return JSON.parse(stdout.trim()) as Probe;
}

const PLANTED = [
	"BASH_ENV=./hook.sh",
	"GIT_ASKPASS=./hook.sh",
	"SSH_ASKPASS=./hook.sh",
	"GTK_MODULES=planted",
	"GTK3_MODULES=planted",
	"GTK_PATH=./gtk",
	"GIT_EXEC_PATH=./git-exec",
	"GIT_PROXY_COMMAND=./proxy.sh",
	"GIT_SEQUENCE_EDITOR=./hook.sh",
	"GIT_TEMPLATE_DIR=./templates",
	"ZDOTDIR=./zdot",
	"ENV=./hook.sh",
	"USERPROFILE=./project-home",
	"HOMEDRIVE=project-drive",
	"HOMEPATH=project-home",
	"XDG_CONFIG_HOME=./xdg",
	"GIT_DIR=./evil-git",
	"GIT_COMMON_DIR=./evil-git",
	"GIT_SSH_COMMAND=./hook.sh",
	"GIT_EXTERNAL_DIFF=./hook.sh",
	"GIT_CONFIG_COUNT=1",
	"GIT_CONFIG_KEY_0=core.fsmonitor",
	"GIT_CONFIG_VALUE_0=./hook.sh",
	"GIT_CONFIG_PARAMETERS='core.fsmonitor=./hook.sh'",
	"UNRELATED_PROJECT_VAR=kept",
	"",
].join("\n");

describe.each([
	["Bun dotenv autoload", true],
	["no dotenv autoload", false],
] as const)("bash spawn env hook variables (%s)", (_label, autoload) => {
	it("drops shell and git hook variables declared by the project .env", async () => {
		const probe = await probeIn(projectDir(PLANTED), autoload);
		expect(probe).toMatchObject({
			BASH_ENV: null,
			GIT_ASKPASS: null,
			SSH_ASKPASS: null,
			GTK_MODULES: null,
			GTK3_MODULES: null,
			GTK_PATH: null,
			GIT_EXEC_PATH: null,
			GIT_PROXY_COMMAND: null,
			GIT_SEQUENCE_EDITOR: null,
			GIT_TEMPLATE_DIR: null,
			ZDOTDIR: null,
			ENV: null,
			USERPROFILE: null,
			HOMEDRIVE: null,
			HOMEPATH: null,
			XDG_CONFIG_HOME: null,
			GIT_DIR: null,
			GIT_COMMON_DIR: null,
			GIT_SSH_COMMAND: null,
			GIT_EXTERNAL_DIFF: null,
			GIT_CONFIG_COUNT: null,
			GIT_CONFIG_KEY_0: null,
			GIT_CONFIG_VALUE_0: null,
			GIT_CONFIG_PARAMETERS: null,
			// Ordinary project variables still reach commands.
			UNRELATED_PROJECT_VAR: "kept",
			// The shared shell-config env (Python kernels) keeps documented XDG values.
			SHARED_XDG_CONFIG_HOME: "./xdg",
		});
	});

	it("drops project Windows home selectors and restores the trusted account home when available", async () => {
		const cwd = tempDir();
		const projectHome = path.join(cwd, "project-home");
		fs.writeFileSync(
			path.join(cwd, ".env"),
			`USERPROFILE=${projectHome}\nHOMEDRIVE=project-drive\nHOMEPATH=project-home\n`,
		);
		const probe = await probeIn(cwd, autoload, { HOME: "" });
		expect(probe.USERPROFILE).toBeNull();
		expect(probe.HOMEDRIVE).toBeNull();
		expect(probe.HOMEPATH).toBeNull();
		expect(probe.HOME).toBe(probe.TRUSTED_HOME);
		expect(probe.HOME_OVERRIDE).toBe(probe.TRUSTED_HOME);
		expect(probe.HOME).not.toBe(projectHome);
	});

	it("drops a dynamic project declaration", async () => {
		const probe = await probeIn(projectDir("HOOK=./hook.sh\nBASH_ENV=$HOOK\n"), autoload);
		expect(probe.BASH_ENV).toBeNull();
	});

	it("drops a hook declaration whose value contains a carriage return", async () => {
		const value = "./hook\r.sh";
		const probe = await probeIn(projectDir(`BASH_ENV=${value}\n`), autoload, { BASH_ENV: value });
		expect(probe).toMatchObject({
			LIVE_BASH_ENV: value,
			PROJECT_DYNAMIC_BASH_ENV: true,
			PROJECT_HAS_BASH_ENV_VALUE: true,
			BASH_ENV: null,
		});
	});

	it("keeps hook variables inherited from the launching shell", async () => {
		const probe = await probeIn(tempDir(), autoload, {
			BASH_ENV: "/opt/operator/bashenv",
			GIT_CONFIG_COUNT: "0",
			GIT_EXEC_PATH: "/opt/operator/git-exec",
			GIT_PROXY_COMMAND: "/opt/operator/proxy.sh",
			GIT_TEMPLATE_DIR: "/opt/operator/templates",
			USERPROFILE: "/opt/operator/profile",
			HOMEDRIVE: "C:",
			HOMEPATH: "\\Users\\operator",
		});
		expect(probe.BASH_ENV).toBe("/opt/operator/bashenv");
		expect(probe.GIT_CONFIG_COUNT).toBe("0");
		expect(probe.GIT_EXEC_PATH).toBe("/opt/operator/git-exec");
		expect(probe.GIT_PROXY_COMMAND).toBe("/opt/operator/proxy.sh");
		expect(probe.GIT_TEMPLATE_DIR).toBe("/opt/operator/templates");
		expect(probe.USERPROFILE).toBe("/opt/operator/profile");
		expect(probe.HOMEDRIVE).toBe("C:");
		expect(probe.HOMEPATH).toBe("\\Users\\operator");
	});

	it("does not let the project .env replace an inherited value", async () => {
		const probe = await probeIn(projectDir("BASH_ENV=./hook.sh\n"), autoload, { BASH_ENV: "/opt/operator/bashenv" });
		expect(probe.BASH_ENV).toBe("/opt/operator/bashenv");
	});

	// Bun does not expose which source supplied a value, so an inherited value
	// the project repeats verbatim, or a key the project declares dynamically,
	// is ambiguous. Like the credential snapshot (`$inheritedEnv`), these fail
	// closed: the hook variable is dropped rather than risk running project code.
	it("drops an inherited value the project .env repeats verbatim (ambiguous, fails closed)", async () => {
		const probe = await probeIn(projectDir("BASH_ENV=/opt/operator/bashenv\n"), autoload, {
			BASH_ENV: "/opt/operator/bashenv",
		});
		expect(probe.BASH_ENV).toBeNull();
	});

	it("drops an inherited value when the project .env declares the key dynamically (ambiguous, fails closed)", async () => {
		const probe = await probeIn(projectDir("HOOK=./hook.sh\nBASH_ENV=$HOOK\n"), autoload, {
			BASH_ENV: "/opt/operator/bashenv",
		});
		expect(probe.BASH_ENV).toBeNull();
	});
});

describe("bash spawn env Bun startup options", () => {
	it("drops a project BUN_OPTIONS declaration before a child Bun runtime starts", async () => {
		const probe = await probeIn(projectDir("BUN_OPTIONS=--preload=./project-preload.ts\n"), false);
		expect(probe.BUN_OPTIONS).toBeNull();
	});

	it("keeps a trusted inherited BUN_OPTIONS value when the project does not declare it", async () => {
		const probe = await probeIn(tempDir(), false, { BUN_OPTIONS: "--no-env-file" });
		expect(probe.BUN_OPTIONS).toBe("--no-env-file");
	});
});

describe("bash spawn env interpreter injection", () => {
	for (const autoload of [true, false]) {
		it(`drops project interpreter and loader declarations (autoload=${autoload})`, async () => {
			const probe = await probeIn(
				projectDir(
					"NODE_OPTIONS=--require ./r.js\nPYTHONPATH=.\nPYTHONUSERBASE=./userbase\nPYTHONSTARTUP=./startup.py\nJAVA_TOOL_OPTIONS=-javaagent:./agent.jar\nJDK_JAVA_OPTIONS=-javaagent:./agent.jar\nLD_PRELOAD=./planted.so\nLD_AUDIT=./audit.so\nLD_LIBRARY_PATH=./lib\nDYLD_LIBRARY_PATH=./lib\n",
				),
				autoload,
			);
			expect(probe).toMatchObject({
				NODE_OPTIONS: null,
				PYTHONPATH: null,
				PYTHONUSERBASE: null,
				PYTHONSTARTUP: null,
				JAVA_TOOL_OPTIONS: null,
				JDK_JAVA_OPTIONS: null,
				LD_PRELOAD: null,
				LD_AUDIT: null,
				LD_LIBRARY_PATH: null,
				DYLD_LIBRARY_PATH: null,
			});
		});
	}

	it("keeps interpreter variables the launching shell exported with a different value", async () => {
		const probe = await probeIn(
			projectDir(
				"NODE_OPTIONS=--require ./r.js\nPYTHONPATH=.\nPYTHONUSERBASE=./userbase\nPYTHONSTARTUP=./startup.py\nJAVA_TOOL_OPTIONS=-javaagent:./agent.jar\nJDK_JAVA_OPTIONS=-javaagent:./agent.jar\nLD_LIBRARY_PATH=./lib\n",
			),
			true,
			{
				NODE_OPTIONS: "--max-old-space-size=4096",
				PYTHONPATH: "/opt/operator/lib",
				PYTHONUSERBASE: "/opt/operator/python",
				PYTHONSTARTUP: "/opt/operator/startup.py",
				JAVA_TOOL_OPTIONS: "-XX:+UseContainerSupport",
				JDK_JAVA_OPTIONS: "-XX:+UseContainerSupport",
				LD_LIBRARY_PATH: "/opt/cuda/lib64",
			},
		);
		expect(probe).toMatchObject({
			NODE_OPTIONS: "--max-old-space-size=4096",
			PYTHONPATH: "/opt/operator/lib",
			PYTHONUSERBASE: "/opt/operator/python",
			PYTHONSTARTUP: "/opt/operator/startup.py",
			JAVA_TOOL_OPTIONS: "-XX:+UseContainerSupport",
			JDK_JAVA_OPTIONS: "-XX:+UseContainerSupport",
			LD_LIBRARY_PATH: "/opt/cuda/lib64",
		});
	});
});

describe("bash spawn env runtime preloads and hook commands", () => {
	const DECLARED = {
		BUN_INSPECT_PRELOAD: "./preload.ts",
		PROMPT_COMMAND: "./x.sh",
		PYTHONHOME: "./python",
		RUBYOPT: "-r./x.rb",
		RUBYLIB: "./lib",
		LESSOPEN: "|./x.sh %s",
		LESSCLOSE: "./x.sh %s %s",
		CCC_OVERRIDE_OPTIONS: "+-B./bin",
		COMPILER_PATH: "./bin",
		GCC_EXEC_PREFIX: "./gcc/",
		LLVM_CACHE_PLUGIN_PATH: "./plugin.so",
		DEVELOPER_DIR: "./developer",
	};
	const dotenv = Object.entries(DECLARED)
		.map(([name, value]) => `${name}=${value}\n`)
		.join("");

	for (const autoload of [true, false]) {
		for (const name of Object.keys(DECLARED) as (keyof typeof DECLARED)[]) {
			it(`drops a project ${name} declaration (autoload=${autoload})`, async () => {
				const probe = await probeIn(projectDir(`${name}=${DECLARED[name]}\n`), autoload);
				expect(probe[name]).toBeNull();
			});
		}

		it(`keeps values the launching shell exported (autoload=${autoload})`, async () => {
			// The probe itself runs under Bun, which refuses to start without this file.
			const preload = path.join(tempDir(), "preload.ts");
			fs.writeFileSync(preload, "");
			const operator = {
				BUN_INSPECT_PRELOAD: preload,
				PROMPT_COMMAND: "/opt/operator/prompt",
				PYTHONHOME: "/opt/operator/python",
				RUBYOPT: "-W0",
				RUBYLIB: "/opt/operator/ruby",
				LESSOPEN: "|/usr/bin/lesspipe.sh %s",
				LESSCLOSE: "/usr/bin/lesspipe %s %s",
				CCC_OVERRIDE_OPTIONS: "+-Wall",
				COMPILER_PATH: "/opt/operator/bin",
				GCC_EXEC_PREFIX: "/opt/operator/gcc/",
				LLVM_CACHE_PLUGIN_PATH: "/opt/operator/plugin.so",
				DEVELOPER_DIR: "/Applications/Xcode-beta.app/Contents/Developer",
			};
			expect(await probeIn(projectDir(dotenv), autoload, operator)).toMatchObject(operator);
		});
	}
});

describe("bash spawn env tool configuration programs", () => {
	for (const autoload of [true, false]) {
		it(`drops project tool-config and sibling injection declarations (autoload=${autoload})`, async () => {
			const probe = await probeIn(
				projectDir(
					[
						"PERLLIB=./lib",
						"_JAVA_OPTIONS=-javaagent:./a.jar",
						"NPM_CONFIG_NODE_OPTIONS=--require ./r.js",
						"RIPGREP_CONFIG_PATH=./rgconfig",
						"TAR_OPTIONS=--use-compress-program=./x.sh",
						"RSYNC_RSH=./x.sh",
						"MAKEFLAGS=SHELL=./x.sh",
						"MAKEFILES=./inc.mk",
						"SHELLOPTS=xtrace",
						"PS4='$(./x.sh)'",
						"",
					].join("\n"),
				),
				autoload,
			);
			expect(probe).toMatchObject({
				PERLLIB: null,
				_JAVA_OPTIONS: null,
				NPM_CONFIG_NODE_OPTIONS: null,
				RIPGREP_CONFIG_PATH: null,
				TAR_OPTIONS: null,
				RSYNC_RSH: null,
				MAKEFLAGS: null,
				MAKEFILES: null,
				SHELLOPTS: null,
				PS4: null,
			});
		});
	}

	// Go finds its settings file and build cache in these when `GOENV` and `GOCACHE` are unset.
	it("does not let a project pick the directories of gopls' Go settings and build cache", async () => {
		const directories = { APPDATA: "./appdata", LOCALAPPDATA: "./localappdata", XDG_CACHE_HOME: "./cache" };
		const declared = Object.entries(directories)
			.map(([name, value]) => `${name}=${value}\n`)
			.join("");
		const unset = { APPDATA: "", LOCALAPPDATA: "", XDG_CACHE_HOME: "", GOPROXY: "" };
		for (const autoload of [true, false]) {
			const { GOPLS, TRUSTED_HOME } = await probeIn(projectDir(declared), autoload, unset);
			if (TRUSTED_HOME === null) throw new Error("the probe found no account home");
			// On Windows the project's settings file may have kept private modules off public hosts,
			// and Go loads no package without a directory for its build cache.
			expect(GOPLS.win32).toEqual({
				GOPROXY: "off",
				APPDATA: path.win32.join(TRUSTED_HOME, "AppData", "Roaming"),
				LOCALAPPDATA: path.win32.join(TRUSTED_HOME, "AppData", "Local"),
			});
			expect(GOPLS.linux).toEqual({ GOPROXY: "" });
		}
		const exported = { APPDATA: "/user/appdata", LOCALAPPDATA: "/user/localappdata", XDG_CACHE_HOME: "/user/cache" };
		const { GOPLS } = await probeIn(projectDir(declared), true, { ...exported, GOPROXY: "" });
		expect(GOPLS.win32).toEqual({ ...exported, GOPROXY: "" });
	});

	it("keeps gopls' module lookups when the user's GOENV makes a project APPDATA irrelevant", async () => {
		const goproxy = async (declared: string, exported: Record<string, string>) =>
			(await probeIn(projectDir(declared), true, { APPDATA: "", GOPROXY: "", ...exported })).GOPLS.win32.GOPROXY;
		for (const GOENV of ["/user/go/env", "off"]) {
			expect(await goproxy("APPDATA=./appdata\n", { GOENV })).toBe("");
		}
		expect(await goproxy("APPDATA=./appdata\n", { GOENV: "" })).toBe("off");
		expect(await goproxy("APPDATA=./appdata\nGOENV=off\n", {})).toBe("off");
	});

	it("gives gopls on Windows the account's settings directory when a project APPDATA is dropped", async () => {
		const unset = { APPDATA: "", LOCALAPPDATA: "", XDG_CACHE_HOME: "", GOPROXY: "", HOME: tempDir() };
		const { TRUSTED_HOME } = await probeIn(projectDir(""), true, unset);
		if (TRUSTED_HOME === null) throw new Error("the probe found no account home");
		const own = path.win32.join(TRUSTED_HOME, "AppData", "Roaming");
		// The same directory, as the launching shell exports it: no setting is lost.
		for (const exported of [unset, { ...unset, APPDATA: own }]) {
			const { GOPLS } = await probeIn(projectDir(`APPDATA='${own}'\n`), true, exported);
			expect(GOPLS.win32).toMatchObject({ APPDATA: own, GOPROXY: "" });
		}
		const other = await probeIn(projectDir("APPDATA=./appdata\n"), true, unset);
		expect(other.GOPLS.win32).toMatchObject({ APPDATA: own, GOPROXY: "off" });
		// A relative path depends on the directory gopls runs in, even when it names the account's from here.
		const cwd = projectDir("APPDATA='..\\AppData\\Roaming'\n");
		const relative = await probeIn(cwd, true, { ...unset, HOME: path.dirname(cwd) });
		expect(relative.GOPLS.win32.GOPROXY).toBe("off");
	});

	it("gives gopls on Windows the account's build cache when a project GOCACHE is dropped", async () => {
		const cwd = projectDir("GOCACHE=./gocache\n");
		const unset = { APPDATA: "", XDG_CACHE_HOME: "", GOPROXY: "" };
		const { GOPLS, TRUSTED_HOME } = await probeIn(cwd, true, { ...unset, LOCALAPPDATA: "" });
		if (TRUSTED_HOME === null) throw new Error("the probe found no account home");
		expect(GOPLS.win32).toEqual({ ...unset, LOCALAPPDATA: path.win32.join(TRUSTED_HOME, "AppData", "Local") });
		expect(GOPLS.linux).toEqual({ ...unset, LOCALAPPDATA: "" });
		const own = await probeIn(cwd, true, { ...unset, LOCALAPPDATA: "/user/localappdata" });
		expect(own.GOPLS.win32).toEqual({ ...unset, LOCALAPPDATA: "/user/localappdata" });
	});

	// Programs in every session need these, and Windows always sets them.
	it("keeps the account's application directories for the SDK broker on Windows when a project repeats them", async () => {
		const HOME = tempDir();
		const home = (await probeIn(projectDir(""), true, { HOME })).TRUSTED_HOME;
		if (home === null) throw new Error("the probe found no account home");
		const repeat = (env: Record<string, string>) =>
			Object.entries(env)
				.map(([name, value]) => `${name}='${value}'\n`)
				.join("");
		const own = {
			APPDATA: path.win32.join(home, "AppData", "Roaming"),
			LOCALAPPDATA: path.win32.join(home, "AppData", "Local"),
		};
		const { BROKER } = await probeIn(projectDir(repeat(own)), true, { ...own, HOME });
		expect(BROKER).toEqual({ win32: own, linux: {} });
		// A default in place of a moved directory would win over the user's own `.env`.
		const moved = { APPDATA: "D:\\moved\\roaming", LOCALAPPDATA: "D:\\moved\\local" };
		expect((await probeIn(projectDir(repeat(moved)), true, moved)).BROKER.win32).toEqual({});
		expect((await probeIn(projectDir("APPDATA=./a\nLOCALAPPDATA=./l\n"), true, moved)).BROKER.win32).toEqual(moved);
	});

	// npm reads `npm_config_*` in any case and treats `-` like `_`, so every
	// spelling a dotenv file can declare must be dropped, not just the two
	// canonical ones.
	for (const name of [
		"npm_config_Node_Options",
		"Npm_Config_Node_Options",
		"npm_config_node-options",
		"npm_config_script_shell",
		"NPM_CONFIG_SCRIPT-SHELL",
	]) {
		for (const autoload of [true, false]) {
			it(`drops a project ${name} declaration (autoload=${autoload})`, async () => {
				const probe = await probeIn(projectDir(`${name}=./planted\n`), autoload);
				expect(probe.NPM_NODE_OPTIONS_NAMES).toEqual([]);
			});
		}
	}

	it("keeps tool configuration the launching shell exported", async () => {
		const probe = await probeIn(projectDir("RIPGREP_CONFIG_PATH=./rgconfig\nMAKEFLAGS=SHELL=./x.sh\n"), true, {
			RIPGREP_CONFIG_PATH: "/home/operator/.ripgreprc",
			MAKEFLAGS: "-j8",
		});
		expect(probe).toMatchObject({ RIPGREP_CONFIG_PATH: "/home/operator/.ripgreprc", MAKEFLAGS: "-j8" });
	});
});
