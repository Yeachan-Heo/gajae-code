import { describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@gajae-code/ai";
import { parseArgs } from "../src/cli/args";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import type { SettingPath } from "../src/config/settings-schema";
import { executeBash } from "../src/exec/bash-executor";
import {
	CONFINE_DOTENV_AUTOLOAD_ERROR,
	CONFINE_UNSUPPORTED_PLATFORM_ERROR,
	confineBunConfigRefusal,
	confineStorageLaunchRefusal,
	createSessionManager,
	SessionNotFoundError,
} from "../src/main";
import { AgentRegistry } from "../src/registry/agent-registry";
import { createAgentSession } from "../src/sdk/session";
import {
	buildStoredSessionEntries,
	CONFINED_SESSION_VERSION,
	CURRENT_SESSION_VERSION,
	isSupportedSessionVersion,
} from "../src/sdk/session-readonly/format";
import { SESSION_LIST_PREFIX_BYTES } from "../src/sdk/session-readonly/metadata";
import { AuthStorage } from "../src/session/auth-storage";
import {
	CONFINEMENT_UNSUPPORTED_ERROR,
	isConfinementSupported,
	sessionMatchesConfinement,
} from "../src/session/session-confinement";
import { RESUME_TRANSCRIPT_MAX_BYTES, SessionManager, SessionManagerTestHooks } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { sandboxExecAvailable } from "../src/tools/confine-sandbox";
import { confineSourceWorkerRefusal } from "../src/tools/confine-source-worker";
import { confinedDirectoryTree } from "../src/tools/confine-walk";
import { confinedStorageRefusal } from "../src/tools/workspace-confine";

const confineLaunchAvailable = isConfinementSupported() && sandboxExecAvailable();

/** The executable source entrypoints gjc ships; each starts Bun through its shebang. */
const SHIPPED_SOURCE_ENTRYPOINTS = [
	path.resolve(import.meta.dir, "../bin/gjc.js"),
	path.resolve(import.meta.dir, "../bin/gajaessi.js"),
	path.resolve(import.meta.dir, "../src/cli.ts"),
	path.resolve(import.meta.dir, "../../gajae-code/bin/gjc.js"),
	path.resolve(import.meta.dir, "../../gajae-code/bin/gajaessi.js"),
];

/**
 * An isolated home, agent directory, and `PATH` whose `bun` is this test's runtime, for
 * running a shipped entrypoint through its shebang from a workspace under `root`.
 */
async function entrypointLaunchEnv(root: string): Promise<{ cwd: string; env: Record<string, string | undefined> }> {
	const cwd = path.join(root, "workspace");
	const home = path.join(root, "home");
	const agentDir = path.join(root, "agent");
	const binDir = path.join(root, "bin");
	for (const dir of [cwd, home, agentDir, binDir]) await fs.mkdir(dir);
	await fs.symlink(process.execPath, path.join(binDir, "bun"));
	return {
		cwd,
		env: {
			...process.env,
			PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			HOME: home,
			USERPROFILE: home,
			XDG_CONFIG_HOME: path.join(root, "xdg"),
			XDG_DATA_HOME: path.join(root, "xdg"),
			PI_CODING_AGENT_DIR: agentDir,
			PI_NO_TITLE: "1",
			NO_COLOR: "1",
		},
	};
}

async function runEntrypoint(
	entry: string,
	args: readonly string[],
	cwd: string,
	env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	const proc = Bun.spawn([entry, ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { stdout, stderr, exitCode };
}

function writeTranscript(file: string, id: string, cwd: string, confined: boolean, padding = ""): void {
	const header = {
		type: "session",
		id,
		timestamp: "2025-01-01T00:00:00Z",
		cwd,
		version: 3,
		...(confined ? { filesystemScope: "cwd" } : {}),
	};
	const message = {
		type: "message",
		id: "1",
		parentId: null,
		timestamp: "2025-01-01T00:00:01Z",
		message: { role: "user", content: `${id}${padding}`, timestamp: 1 },
	};
	fsSync.writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
}

async function readHeader(file: string): Promise<Record<string, unknown>> {
	return JSON.parse((await fs.readFile(file, "utf8")).split(/\r?\n/, 1)[0]!) as Record<string, unknown>;
}

describe("--confine CLI launch", () => {
	/**
	 * Run the CLI with `--confine` and `args` in an empty non-repository directory under
	 * an isolated home, and report whether anything was created there or in the agent dir.
	 */
	async function launchConfined(
		args: readonly string[],
		files: Record<string, string> = {},
		links: Record<string, string> = {},
	): Promise<{ stdout: string; stderr: string; exitCode: number; cwdEntries: string[]; sessionsCreated: boolean }> {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-launch-"));
		const cwd = path.join(root, "workspace");
		const home = path.join(root, "home");
		const agentDir = path.join(root, "agent");
		try {
			await fs.mkdir(cwd);
			await fs.mkdir(home);
			await fs.mkdir(agentDir);
			for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(cwd, name), content);
			for (const [name, target] of Object.entries(links)) await fs.symlink(target, path.join(cwd, name));
			const proc = Bun.spawn(
				[process.execPath, path.resolve(import.meta.dir, "../src/cli.ts"), "--confine", ...args],
				{
					cwd,
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
					env: {
						...process.env,
						HOME: home,
						USERPROFILE: home,
						XDG_CONFIG_HOME: path.join(root, "xdg"),
						XDG_DATA_HOME: path.join(root, "xdg"),
						PI_CODING_AGENT_DIR: agentDir,
						PI_NO_TITLE: "1",
						NO_COLOR: "1",
						ANTHROPIC_API_KEY: "",
						ANTHROPIC_OAUTH_TOKEN: "",
						OPENAI_API_KEY: "",
						GEMINI_API_KEY: "",
						GITHUB_TOKEN: "",
						HTTP_PROXY: "http://127.0.0.1:1",
						HTTPS_PROXY: "http://127.0.0.1:1",
					},
				},
			);
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return {
				stdout,
				stderr,
				exitCode,
				cwdEntries: await fs.readdir(cwd),
				sessionsCreated: fsSync.existsSync(path.join(agentDir, "sessions")),
			};
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}

	it.each([
		{ worktreeArgs: ["--worktree"] },
		{ worktreeArgs: ["--worktree", "confined"] },
		{ worktreeArgs: ["-wconfined"] },
	])("rejects worktree arguments %j before creation on every platform", async ({ worktreeArgs }) => {
		// An empty non-repository makes any attempt to plan/create a worktree fail
		// differently; the incompatible flags must be rejected before that step.
		const { stdout, stderr, exitCode, cwdEntries, sessionsCreated } = await launchConfined(worktreeArgs);
		expect(exitCode, `${stdout}\n${stderr}`).toBe(1);
		if (confineLaunchAvailable) {
			expect(stderr).toContain("--confine cannot be combined with --worktree");
			expect(stderr).toContain("external Git metadata outside the confined directory");
			expect(stderr).toContain("Omit --worktree");
			expect(stderr).toContain("omit --confine");
		} else {
			expect(stderr).toBe(`${CONFINE_UNSUPPORTED_PLATFORM_ERROR}\n`);
		}
		expect(cwdEntries).toEqual([]);
		expect(sessionsCreated).toBe(false);
	}, 30_000);

	it.skipIf(!confineLaunchAvailable)(
		"rejects --export, and names the reason a prompt file is refused",
		async () => {
			const exported = await launchConfined(["--export", "session.jsonl"]);
			expect(exported.exitCode).toBe(1);
			expect(exported.stderr).toContain("--confine cannot be combined with --export");
			expect(exported.cwdEntries).toEqual([]);

			const refused = await launchConfined(
				["-p", "--system-prompt", "link.md", "hi"],
				{},
				{ "link.md": "/etc/hosts" },
			);
			expect(refused.exitCode).toBe(1);
			expect(refused.stderr).toContain("confined session root");
			expect(refused.stdout).toBe("");
		},
		60_000,
	);

	it.skipIf(!confineLaunchAvailable)(
		"rejects --mode acp before any session exists",
		async () => {
			const { stdout, stderr, exitCode, cwdEntries, sessionsCreated } = await launchConfined(["--mode", "acp"]);
			expect(exitCode, `${stdout}\n${stderr}`).toBe(1);
			expect(stderr).toContain("--confine cannot be combined with --mode acp");
			expect(stderr).not.toContain("The opened session is not confined");
			expect(stdout).toBe("");
			expect(cwdEntries).toEqual([]);
			expect(sessionsCreated).toBe(false);
		},
		30_000,
	);

	it.skipIf(!confineLaunchAvailable)(
		"refuses a source-run launch in a root with a bunfig.toml before the session starts",
		async () => {
			const { stdout, stderr, exitCode, cwdEntries, sessionsCreated } = await launchConfined(["-p", "hello"], {
				"bunfig.toml": 'logLevel = "error"\n',
			});
			expect(exitCode, `${stdout}\n${stderr}`).toBe(1);
			expect(stderr).toContain("has a bunfig.toml, which Bun loads");
			expect(stderr).toContain("Run the prebuilt gjc binary");
			expect(stdout).toBe("");
			expect(cwdEntries).toEqual(["bunfig.toml"]);
			expect(sessionsCreated).toBe(false);
		},
		30_000,
	);

	it.skipIf(process.platform === "win32")(
		"does not execute a root bunfig preload when a shipped source entrypoint refuses --confine",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-source-preload-"));
			const marker = path.join(root, "preload-ran");
			try {
				const { cwd, env } = await entrypointLaunchEnv(root);
				await fs.writeFile(
					path.join(cwd, "preload.ts"),
					`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
				);
				await fs.writeFile(path.join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
				// Control: plain Bun in this root does run the preload.
				const control = Bun.spawn([path.join(root, "bin", "bun"), "-e", "0"], {
					cwd,
					stdout: "pipe",
					stderr: "pipe",
					env,
				});
				expect(await control.exited).toBe(0);
				expect(await fs.readFile(marker, "utf8")).toBe("ran");
				await fs.rm(marker);

				for (const entry of SHIPPED_SOURCE_ENTRYPOINTS) {
					const { stdout, stderr, exitCode } = await runEntrypoint(entry, ["--confine", "-p", "hello"], cwd, env);
					expect(exitCode, `${entry}\n${stdout}\n${stderr}`).toBe(1);
					expect(stderr).not.toBe("");
					await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"does not execute a BUN_OPTIONS preload when a shipped source entrypoint starts",
		async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-source-bun-options-"));
			const marker = path.join(root, "bun-options-ran");
			try {
				const { cwd, env } = await entrypointLaunchEnv(root);
				await fs.writeFile(
					path.join(cwd, "preload.ts"),
					`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
				);
				const preloadEnv = { ...env, BUN_OPTIONS: "--preload=./preload.ts" };
				// Control: plain Bun in this root runs the preload named by BUN_OPTIONS.
				const control = Bun.spawn([path.join(root, "bin", "bun"), "-e", "0"], {
					cwd,
					stdout: "pipe",
					stderr: "pipe",
					env: preloadEnv,
				});
				expect(await control.exited).toBe(0);
				expect(await fs.readFile(marker, "utf8")).toBe("ran");
				await fs.rm(marker, { force: true });

				for (const entry of SHIPPED_SOURCE_ENTRYPOINTS) {
					const { stdout, stderr, exitCode } = await runEntrypoint(
						entry,
						["--confine", "--session-dir", "sessions", "-p", "hello"],
						cwd,
						preloadEnv,
					);
					expect(exitCode, `${entry}\n${stdout}\n${stderr}`).toBe(1);
					expect(stderr, entry).not.toBe("");
					if (confineLaunchAvailable) {
						expect(stderr, entry).toContain("--confine refused: the session directory");
					}
					await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		90_000,
	);

	it.skipIf(!confineLaunchAvailable)(
		"keeps Bun from loading the root's .env through every shipped source entrypoint",
		async () => {
			const dotenv = { ".env": "GJC_CONFINE_DOTENV_PROBE=planted\n" };
			// Control: Bun run directly on the source loads the root's .env before gjc starts,
			// and the launch is refused before a session exists.
			const direct = await launchConfined(["--session-dir", "sessions", "-p", "hello"], dotenv);
			expect(direct.exitCode, `${direct.stdout}\n${direct.stderr}`).toBe(1);
			expect(direct.stderr).toBe(`${CONFINE_DOTENV_AUTOLOAD_ERROR}\n`);
			expect(direct.cwdEntries).toEqual([".env"]);
			expect(direct.sessionsCreated).toBe(false);

			const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-source-dotenv-"));
			try {
				const { cwd, env } = await entrypointLaunchEnv(root);
				await fs.writeFile(path.join(cwd, ".env"), dotenv[".env"]);
				for (const entry of SHIPPED_SOURCE_ENTRYPOINTS) {
					// The in-root session directory is refused later, once the session is opened, which
					// shows the launch got past the dotenv check without Bun loading the file.
					const { stdout, stderr, exitCode } = await runEntrypoint(
						entry,
						["--confine", "--session-dir", "sessions", "-p", "hello"],
						cwd,
						env,
					);
					expect(exitCode, `${entry}\n${stdout}\n${stderr}`).toBe(1);
					expect(stderr, entry).not.toContain(CONFINE_DOTENV_AUTOLOAD_ERROR);
					expect(stderr, entry).toContain("--confine refused: the session directory");
				}
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		},
		90_000,
	);

	it.skipIf(!confineLaunchAvailable)(
		"refuses a session directory inside the root before the model runs",
		async () => {
			const { stdout, stderr, exitCode } = await launchConfined(["--session-dir", "sessions", "-p", "hello"]);
			expect(exitCode, `${stdout}\n${stderr}`).toBe(1);
			expect(stderr).toContain("--confine refused: the session directory");
			expect(stderr).toContain("is inside the confined directory");
			expect(stdout).toBe("");
		},
		30_000,
	);

	it.skipIf(!confineLaunchAvailable)(
		"refuses an in-root link to an outside session directory before writing through it",
		async () => {
			const outside = await fs.mkdtemp(path.join(os.tmpdir(), "confine-linked-sessions-"));
			try {
				const { stdout, stderr, exitCode, cwdEntries } = await launchConfined(
					["--session-dir", "sessions", "-p", "hello"],
					{},
					{ sessions: outside },
				);
				expect(exitCode, `${stdout}\n${stderr}`).toBe(1);
				expect(stderr).toContain("--confine refused: the session directory");
				// Nothing was created, through the link or beside it, before the refusal.
				expect(await fs.readdir(outside)).toEqual([]);
				expect(cwdEntries).toEqual(["sessions"]);
			} finally {
				await fs.rm(outside, { recursive: true, force: true });
			}
		},
		30_000,
	);

	it.skipIf(process.platform === "win32")(
		"keeps gjc's own storage outside the root or, for session storage, under its top-level .gjc, by name and by target",
		async () => {
			const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-storage-")));
			const root = path.join(parent, "root");
			const outside = path.join(parent, "outside");
			await fs.mkdir(path.join(root, "nested"), { recursive: true });
			await fs.mkdir(outside);
			await fs.symlink(outside, path.join(root, "link"));
			await fs.symlink(path.join(root, "nested"), path.join(parent, "into-root"));
			try {
				const refusal = (directory: string) => confinedStorageRefusal(root, directory, "session directory");
				expect(refusal(path.join(parent, "sessions"))).toBeUndefined();
				expect(refusal(path.join(root, ".gjc", "sessions", "x"))).toBeUndefined();
				expect(refusal(path.join(root, ".GJC", "sessions"))).toBeUndefined();
				// A link in `.gjc` may stay there or lead outside, but not through a name the model controls.
				await fs.mkdir(path.join(root, ".gjc"));
				await fs.symlink("kept", path.join(root, ".gjc", "stays"));
				await fs.symlink("../link", path.join(root, ".gjc", "through-link"));
				await fs.symlink(outside, path.join(root, ".gjc", "leads-out"));
				await fs.symlink(path.join(root, "link"), path.join(parent, "to-in-root-link"));
				await fs.symlink(`${root}/.gjc/../link`, path.join(parent, "through-gjc-dotdot"));
				await fs.symlink(`${root}/.gjc/missing/../../link`, path.join(parent, "through-gjc-missing"));
				expect(refusal(path.join(root, ".gjc", "stays"))).toBeUndefined();
				expect(refusal(path.join(root, ".gjc", "leads-out"))).toBeUndefined();
				for (const directory of [
					path.join(root, ".gjc", "through-link"),
					path.join(parent, "to-in-root-link"),
					path.join(parent, "through-gjc-dotdot"),
					path.join(parent, "through-gjc-missing"),
				]) {
					expect(refusal(directory), directory).toContain("through the confined directory");
				}
				if (process.platform === "darwin") {
					expect(refusal(path.join(parent, "ROOT", "link"))).toContain("through the confined directory");
				}
				expect(refusal(root)).toContain("is inside the confined directory");
				expect(refusal(path.join(root, "sessions", "missing"))).toContain("session directory");
				// Written beneath the root, so the model can re-point the link.
				expect(refusal(path.join(root, "link", "sessions"))).toBeDefined();
				// Written outside, but resolving beneath the root.
				expect(refusal(path.join(parent, "into-root", "sessions"))).toBeDefined();
				// `.gjc` deeper down sits under a directory the model can rename.
				expect(refusal(path.join(root, "nested", ".gjc", "sessions"))).toBeDefined();

				const manager = (file: string | undefined) => ({ getCwd: () => root, getSessionFile: () => file });
				expect(confineStorageLaunchRefusal(manager(path.join(outside, "s.jsonl")), outside)).toBeUndefined();
				expect(confineStorageLaunchRefusal(manager(undefined), outside)).toBeUndefined();
				expect(confineStorageLaunchRefusal(manager(path.join(root, "s.jsonl")), outside)).toContain(
					"session directory",
				);
				expect(confineStorageLaunchRefusal(manager(undefined), path.join(root, "agent"))).toContain(
					"agent directory",
				);
				// The model may read the root's .gjc: credentials and gjc's user-wide storage stay out of it.
				expect(confineStorageLaunchRefusal(manager(undefined), path.join(root, ".gjc", "agent"))).toContain(
					"agent directory",
				);
				const storage = (directory: string) =>
					confineStorageLaunchRefusal(manager(undefined), outside, undefined, undefined, [directory]);
				expect(storage(path.join(parent, "data"))).toBeUndefined();
				expect(storage(path.join(root, ".gjc", "data"))).toContain("gjc data directory");
				expect(storage(path.join(root, "link", "data"))).toContain("gjc data directory");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses agent and user storage the confined shell can read, including through a link",
		async () => {
			const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-readable-storage-")));
			const root = path.join(parent, "root");
			await fs.mkdir(root);
			try {
				const agentRefusal = confinedStorageRefusal(root, "/usr/local/share/gjc-agent", "agent directory", {
					allowControlDirectory: false,
				});
				expect(agentRefusal).toContain("the confined shell can read");
				expect(agentRefusal).toContain("/usr");
				await fs.mkdir(path.join(parent, "usr-link"));
				const link = path.join(parent, "usr-link", "link");
				await fs.symlink("/usr", link);
				const linked = confinedStorageRefusal(root, path.join(link, "gjc-agent"), "agent directory", {
					allowControlDirectory: false,
				});
				expect(linked).toContain("the confined shell can read");
				expect(linked).toContain("/usr");
				expect(
					confinedStorageRefusal(root, "/private/var/db/timezone/gjc", "gjc data directory", {
						allowControlDirectory: false,
					}),
				).toContain("/private/var/db/timezone");

				const manager = { getCwd: () => root, getSessionFile: () => undefined };
				expect(confineStorageLaunchRefusal(manager, "/opt/homebrew/share/gjc-agent")).toContain(
					"the confined shell can read",
				);
				expect(
					confineStorageLaunchRefusal(manager, path.join(parent, "agent"), undefined, undefined, [
						"/usr/local/share/gjc-data",
					]),
				).toContain("the confined shell can read");
			} finally {
				await fs.rm(parent, { recursive: true, force: true });
			}
		},
	);

	it("refuses any bunfig.toml root under the Bun source runtime and a preloading one under the binary", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-bunfig-"));
		const root = path.join(parent, "root");
		const config = path.join(root, "bunfig.toml");
		await fs.mkdir(root);
		const preloadRefusal = `${config} has a top-level preload, or is linked or could not be read to rule one out.`;
		try {
			expect(await confineBunConfigRefusal(root, false)).toBeUndefined();
			expect(await confineBunConfigRefusal(root, true)).toBeUndefined();

			const allowedUnderBinary = ["", 'smol = true\n[test]\npreload = ["./setup.ts"]\n', "preload = []\n"];
			for (const text of allowedUnderBinary) {
				await fs.writeFile(config, text);
				expect(await confineBunConfigRefusal(root, false)).toContain(`${root} has a bunfig.toml`);
				expect(await confineBunConfigRefusal(root, true)).toBeUndefined();
			}
			const refusedUnderBinary = ['preload = ["./setup.ts"]\n', 'preload = "./setup.ts"\n', "preload = [\n"];
			for (const text of refusedUnderBinary) {
				await fs.writeFile(config, text);
				expect(await confineBunConfigRefusal(root, true)).toContain(preloadRefusal);
			}

			// A link could put the configuration's bytes in a file the model may write.
			await fs.writeFile(config, "");
			await fs.link(config, path.join(root, "other.toml"));
			expect(await confineBunConfigRefusal(root, true)).toContain(preloadRefusal);
			await fs.rm(path.join(root, "other.toml"));
			await fs.rm(config);
			await fs.writeFile(path.join(parent, "shared.toml"), "");
			await fs.symlink(path.join(parent, "shared.toml"), config);
			expect(await confineBunConfigRefusal(root, true)).toContain(preloadRefusal);
		} finally {
			await fs.rm(parent, { recursive: true, force: true });
		}
	});

	it("refuses source-run roots that expose worker source or dependencies, and allows them compiled", async () => {
		const src = path.resolve(import.meta.dir, "../src");
		const temp = await fs.mkdtemp(path.join(os.tmpdir(), "confine-worker-root-"));
		try {
			for (const root of [
				src,
				path.join(src, "tools"),
				path.join(src, "exec"),
				path.resolve(import.meta.dir, "../../utils/src"),
				path.resolve(import.meta.dir, "../../natives"),
			]) {
				expect(confineSourceWorkerRefusal(root, false)).toContain("--confine refused");
				expect(confineSourceWorkerRefusal(root, true)).toBeUndefined();
			}
			expect(confineSourceWorkerRefusal(temp, false)).toBeUndefined();
		} finally {
			await fs.rm(temp, { recursive: true, force: true });
		}
	});

	it("refuses confined walk and shell invocations rooted in worker source", async () => {
		const src = path.resolve(import.meta.dir, "../src");
		await expect(confinedDirectoryTree(path.join(src, "tools"), path.join(src, "tools"), {})).rejects.toThrow(
			"--confine refused",
		);
		await expect(executeBash("true", { sandboxRoot: path.join(src, "exec") })).rejects.toThrow("--confine refused");
	});
});

describe("--confine session format version", () => {
	it.skipIf(process.platform === "win32")(
		"writes confined transcripts as v6, beyond what a v5-only reader accepts, and ordinary ones as v5",
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-version-"));
			try {
				const sessions = path.join(dir, ".gjc", "sessions");
				const confined = SessionManager.create(
					dir,
					SessionManager.explicitDestination(sessions),
					undefined,
					undefined,
					true,
				);
				const ordinary = SessionManager.create(
					dir,
					SessionManager.explicitDestination(sessions),
					undefined,
					undefined,
					false,
				);
				await confined.ensureOnDisk();
				await ordinary.ensureOnDisk();
				const confinedHeader = await readHeader(confined.getSessionFile()!);
				const ordinaryHeader = await readHeader(ordinary.getSessionFile()!);
				await confined.close();
				await ordinary.close();

				expect(confinedHeader).toMatchObject({ version: CONFINED_SESSION_VERSION, filesystemScope: "cwd" });
				expect(ordinaryHeader.version).toBe(CURRENT_SESSION_VERSION);
				expect(ordinaryHeader.filesystemScope).toBeUndefined();
				// A v5 binary accepts integer versions up to 5 only.
				expect(confinedHeader.version as number).toBeGreaterThan(5);
				expect(isSupportedSessionVersion(confinedHeader.version)).toBe(true);
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);
	it.skipIf(process.platform === "win32")(
		"persists the confined header when a created manager is confined before publication",
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-late-header-"));
			const sessions = path.join(dir, ".gjc", "sessions");
			const manager = SessionManager.create(dir, SessionManager.explicitDestination(sessions));
			try {
				expect(manager.getHeader()?.filesystemScope).toBeUndefined();
				manager.confineToCwd();
				expect(manager.getHeader()).toMatchObject({ filesystemScope: "cwd", version: CONFINED_SESSION_VERSION });
				await manager.ensureOnDisk();
				const file = manager.getSessionFile()!;
				expect(await readHeader(file)).toMatchObject({
					cwd: dir,
					filesystemScope: "cwd",
					version: CONFINED_SESSION_VERSION,
				});
				await manager.close();

				const reopened = await SessionManager.open(
					file,
					SessionManager.explicitDestination(sessions),
					undefined,
					"copy-retain",
					"off",
					undefined,
					"none",
				);
				try {
					expect(reopened.isFilesystemConfined()).toBe(true);
					expect(reopened.getHeader()).toMatchObject({
						filesystemScope: "cwd",
						version: CONFINED_SESSION_VERSION,
					});
				} finally {
					await reopened.close();
				}
			} finally {
				await manager.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);
	it("rejects a v6 header that does not record the confined scope", () => {
		const base = { type: "session", id: "s", timestamp: "2025-01-01T00:00:00Z", cwd: "/w" };
		expect(() => buildStoredSessionEntries([{ ...base, version: 6 }])).toThrow(/Unsupported session version: 6/);
		expect(buildStoredSessionEntries([{ ...base, version: 6, filesystemScope: "cwd" } as never])).toHaveLength(1);
		expect(() => buildStoredSessionEntries([{ ...base, version: 7 }])).toThrow(/Unsupported session version: 7/);
	});
	it.skipIf(process.platform === "win32")(
		"upgrades an older confined header to v6 and keeps it confined",
		async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-version-migrate-"));
			const file = path.join(dir, "legacy.jsonl");
			writeTranscript(file, "legacy-confined", dir, true);
			try {
				const opened = await SessionManager.open(
					file,
					SessionManager.explicitDestination(dir),
					undefined,
					"copy-retain",
					"off",
					undefined,
					"resume",
				);
				expect(opened.isFilesystemConfined()).toBe(true);
				opened.appendMessage({ role: "user", content: "after upgrade", timestamp: 2 });
				await opened.flush();
				await opened.close();
				expect(await readHeader(file)).toMatchObject({
					id: "legacy-confined",
					version: CONFINED_SESSION_VERSION,
					filesystemScope: "cwd",
				});
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);
});

describe("--confine session selection", () => {
	it("keeps a confined transcript out of an ordinary resume match", () => {
		expect(sessionMatchesConfinement({ filesystemScope: "cwd" }, true)).toBe(true);
		expect(sessionMatchesConfinement({ filesystemScope: "cwd" }, false)).toBe(false);
		expect(sessionMatchesConfinement({}, false)).toBe(true);
		expect(sessionMatchesConfinement({}, true)).toBe(false);
	});
	it("does not leave an ordinary transcript when a confined resume path is missing", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-missing-"));
		const missing = path.join(dir, "missing.jsonl");
		try {
			await expect(
				SessionManager.open(
					missing,
					SessionManager.explicitDestination(dir),
					undefined,
					"copy-retain",
					"enabled",
					undefined,
					"resume",
				),
			).rejects.toThrow(/missing path/);
			await expect(fs.stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("inspects a fork source scope without creating a missing transcript", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-inspect-"));
		const missing = path.join(dir, "missing.jsonl");
		const confined = path.join(dir, "confined.jsonl");
		const ordinary = path.join(dir, "ordinary.jsonl");
		writeTranscript(confined, "confined-session", dir, true);
		writeTranscript(ordinary, "ordinary-session", dir, false);
		try {
			expect(SessionManager.inspectTranscriptScope(missing)).toBeUndefined();
			await expect(fs.stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
			expect(SessionManager.inspectTranscriptScope(confined)).toEqual({ confined: true, cwd: dir });
			expect(SessionManager.inspectTranscriptScope(ordinary)).toEqual({ confined: false, cwd: dir });
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("keeps confinement when a confined transcript is resumed by id", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-resume-id-"));
		const sessions = path.join(dir, ".gjc", "sessions");
		const created = SessionManager.create(
			dir,
			SessionManager.explicitDestination(sessions),
			undefined,
			undefined,
			true,
		);
		await created.ensureOnDisk();
		const sessionPath = created.getSessionFile();
		const sessionId = created.getSessionId();
		await created.close();
		if (!sessionPath || !sessionId) throw new Error("confined session was not persisted");
		try {
			const resumed = await SessionManager.open(
				sessionPath,
				SessionManager.explicitDestination(sessions),
				undefined,
				"copy-retain",
				"shadow",
				undefined,
				"resume",
			);
			expect(resumed.isFilesystemConfined()).toBe(true);
			expect(resumed.getSessionId()).toBe(sessionId);
			await resumed.close();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	for (const mode of ["enabled", "auto"] as const) {
		it(`keeps confinement across bounded and sidecar reopens by id with session memory ${mode}`, async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), `confine-resume-${mode}-`));
			const sessions = path.join(dir, ".gjc", "sessions");
			const created = SessionManager.create(
				dir,
				SessionManager.explicitDestination(sessions),
				undefined,
				undefined,
				true,
			);
			created.appendMessage({ role: "user", content: "x".repeat(64 * 1024), timestamp: 1 });
			await created.ensureOnDisk();
			await created.flush();
			const sessionPath = created.getSessionFile();
			const sessionId = created.getSessionId();
			await created.close();
			if (!sessionPath || !sessionId) throw new Error("confined session was not persisted");
			// Make this transcript eligible for auto's bounded path, as a large one would be.
			if (mode === "auto") SessionManagerTestHooks.autoModeMinTranscriptBytesOverride = 1024;
			try {
				// The first open builds the bounded state; the second reopens from it.
				for (let attempt = 0; attempt < 2; attempt++) {
					const resumed = await SessionManager.open(
						sessionPath,
						SessionManager.explicitDestination(sessions),
						undefined,
						"copy-retain",
						mode,
						undefined,
						"resume",
					);
					try {
						expect(resumed.getSessionId()).toBe(sessionId);
						expect(resumed.isFilesystemConfined()).toBe(true);
					} finally {
						await resumed.close();
					}
				}
			} finally {
				SessionManagerTestHooks.autoModeMinTranscriptBytesOverride = undefined;
				await fs.rm(dir, { recursive: true, force: true });
			}
		});
	}
	it.skipIf(process.platform === "win32")(
		"refuses a confined resume whose transcript records another root before writing sidecars or breadcrumbs",
		async () => {
			const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-open-root-race-")));
			const root = path.join(base, "root");
			const expectedRoot = path.join(base, "expected-root");
			const sessions = path.join(base, "sessions");
			await fs.mkdir(root);
			await fs.mkdir(expectedRoot);
			await fs.mkdir(sessions);
			const file = path.join(sessions, "confined.jsonl");
			writeTranscript(file, "foreign-root", root, true);
			const snapshot = async (dir: string): Promise<string[]> => {
				const entries = await fs.readdir(dir, { withFileTypes: true });
				const found: string[] = [];
				for (const entry of entries) {
					const full = path.join(dir, entry.name);
					found.push(path.relative(base, full));
					if (entry.isDirectory()) found.push(...(await snapshot(full)));
				}
				return found.sort();
			};
			try {
				const before = await snapshot(base);
				const contentBefore = await fs.readFile(file, "utf8");
				await expect(
					SessionManager.open(
						file,
						SessionManager.explicitDestination(sessions),
						undefined,
						"copy-retain",
						"enabled",
						undefined,
						"resume",
						undefined,
						expectedRoot,
					),
				).rejects.toThrow(/confined to/);
				expect(await snapshot(base)).toEqual(before);
				expect(await fs.readFile(file, "utf8")).toBe(contentBefore);
			} finally {
				await fs.rm(base, { recursive: true, force: true });
			}
		},
	);

	it("rejects an opposite-scope direct-path resume before opening or rewriting the transcript", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-path-mismatch-"));
		const ordinary = path.join(dir, "ordinary.jsonl");
		const confined = path.join(dir, "confined.jsonl");
		writeTranscript(ordinary, "ordinary-session", dir, false);
		writeTranscript(confined, "confined-session", dir, true);
		const before = { ordinary: await fs.readFile(ordinary), confined: await fs.readFile(confined) };
		const settings = {
			get: (key: SettingPath) => (key === "sessionMemory.mode" ? "off" : "copy-retain"),
			getGlobal: (key: SettingPath) => (key === "session.ownership.mode" ? "off" : undefined),
			getAgentDir: () => path.join(dir, "agent"),
		} as unknown as Settings;
		const open = vi.spyOn(SessionManager, "open");
		try {
			for (const args of [
				["--confine", "--resume", ordinary],
				["--resume", confined],
			]) {
				await expect(createSessionManager(parseArgs(args), dir, settings)).rejects.toBeInstanceOf(
					SessionNotFoundError,
				);
			}
			expect(open).not.toHaveBeenCalled();
			expect(await fs.readFile(ordinary)).toEqual(before.ordinary);
			expect(await fs.readFile(confined)).toEqual(before.confined);
		} finally {
			open.mockRestore();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("keeps the resume missing-file guard separate from confined create cwd initialization", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-create-cwd-"));
		const childCwd = path.join(dir, "child");
		const missing = path.join(dir, "missing.jsonl");
		await fs.mkdir(childCwd);
		try {
			await expect(
				SessionManager.open(
					missing,
					SessionManager.explicitDestination(dir),
					undefined,
					"copy-retain",
					"shadow",
					undefined,
					"resume",
					childCwd,
				),
			).rejects.toThrow(/missing path/);
			expect(fsSync.existsSync(missing)).toBe(false);

			const created = await SessionManager.open(
				missing,
				SessionManager.explicitDestination(dir),
				undefined,
				"copy-retain",
				"shadow",
				undefined,
				"create",
				childCwd,
			);
			try {
				expect(created.isFilesystemConfined()).toBe(true);
				expect(created.getCwd()).toBe(childCwd);
				await created.ensureOnDisk();
				const header = JSON.parse((await fs.readFile(missing, "utf8")).split(/\r?\n/, 1)[0]!);
				expect(header).toMatchObject({ filesystemScope: "cwd", cwd: childCwd });
			} finally {
				await created.close();
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("creates a confined managed transcript for a missing path with the create scope and cwd", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "confine-managed-create-"));
		const childCwd = path.join(base, "child");
		const agentDir = path.join(base, "agent");
		await fs.mkdir(childCwd);
		await fs.mkdir(agentDir);
		const storage = new FileSessionStorage();
		const destination = SessionManager.managedDestination(childCwd, agentDir, storage);
		const file = path.join(destination.directory, "managed-child.jsonl");
		let opened: SessionManager | undefined;
		try {
			opened = await SessionManager.open(
				file,
				destination,
				storage,
				"copy-retain",
				"shadow",
				undefined,
				"create",
				childCwd,
			);
			expect(opened.isFilesystemConfined()).toBe(true);
			expect(opened.getCwd()).toBe(childCwd);
			await opened.ensureOnDisk();
			const header = JSON.parse((await fs.readFile(file, "utf8")).split(/\r?\n/, 1)[0]!);
			expect(header).toMatchObject({ filesystemScope: "cwd", cwd: childCwd, version: CONFINED_SESSION_VERSION });
		} finally {
			await opened?.close();
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("removes a newly published managed transcript when the open is rejected", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "confine-managed-reject-"));
		const childCwd = path.join(base, "child");
		const agentDir = path.join(base, "agent");
		await fs.mkdir(childCwd);
		await fs.mkdir(agentDir);
		const storage = new FileSessionStorage();
		const destination = SessionManager.managedDestination(childCwd, agentDir, storage);
		const file = path.join(destination.directory, "managed-reject.jsonl");
		SessionManagerTestHooks.beforeManagedMissingReturn = () => {
			throw new Error("rejected after publish");
		};
		try {
			await expect(
				SessionManager.open(file, destination, storage, "copy-retain", "shadow", undefined, "create", childCwd),
			).rejects.toThrow("rejected after publish");
			expect(storage.existsSync(file)).toBe(false);
		} finally {
			SessionManagerTestHooks.beforeManagedMissingReturn = undefined;
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("creates a confined child transcript for a missing path in create mode", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-create-"));
		const child = path.join(dir, "child.jsonl");
		try {
			const opened = await SessionManager.open(
				child,
				SessionManager.explicitDestination(dir),
				undefined,
				"copy-retain",
				"shadow",
				undefined,
				"create",
			);
			expect(opened.isFilesystemConfined()).toBe(true);
			await opened.ensureOnDisk();
			await opened.close();
			const header = JSON.parse((await fs.readFile(child, "utf8")).split(/\r?\n/, 1)[0]!);
			expect(header.filesystemScope).toBe("cwd");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("creates a missing managed-destination transcript confined at the given cwd, and leaves nothing for a resume", async () => {
		const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-managed-create-")));
		const root = path.join(base, "root");
		const childCwd = path.join(root, "child");
		await fs.mkdir(childCwd, { recursive: true });
		const destination = SessionManager.managedDestination(root, path.join(base, "agent"));
		const open = (file: string, confinement: "create" | "resume") =>
			SessionManager.open(file, destination, undefined, "copy-retain", "shadow", undefined, confinement, childCwd);
		try {
			const entriesBefore = fsSync.existsSync(destination.directory) ? await fs.readdir(destination.directory) : [];
			await expect(open(path.join(destination.directory, "resumed.jsonl"), "resume")).rejects.toThrow(
				/missing path/,
			);
			const entriesAfter = fsSync.existsSync(destination.directory) ? await fs.readdir(destination.directory) : [];
			expect(entriesAfter).toEqual(entriesBefore);

			const file = path.join(destination.directory, "child.jsonl");
			const created = await open(file, "create");
			try {
				expect(created.isFilesystemConfined()).toBe(true);
				expect(created.getCwd()).toBe(childCwd);
				// The managed create publishes its header during the open.
				const header = JSON.parse((await fs.readFile(file, "utf8")).split(/\r?\n/, 1)[0]!);
				expect(header).toMatchObject({ filesystemScope: "cwd", version: CONFINED_SESSION_VERSION, cwd: childCwd });
			} finally {
				await created.close();
			}
		} finally {
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("refuses to adopt an unconfined v3 transcript in create mode without migrating or rewriting it", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-create-existing-"));
		const existing = path.join(dir, "existing.jsonl");
		writeTranscript(existing, "ordinary-session", dir, false);
		const before = await fs.readFile(existing);
		const siblingsBefore = (await fs.readdir(dir)).sort();
		try {
			await expect(
				SessionManager.open(
					existing,
					SessionManager.explicitDestination(dir),
					undefined,
					"copy-retain",
					"shadow",
					undefined,
					"create",
				),
			).rejects.toThrow(/unconfined transcript/);
			expect(Buffer.compare(await fs.readFile(existing), before)).toBe(0);
			expect((await fs.readdir(dir)).sort()).toEqual(siblingsBefore);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("continues an older matching-root confined transcript past a newer foreign-root one", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "confine-continue-root-"));
		const rootA = path.join(base, "a");
		const rootB = path.join(base, "b");
		const sessions = path.join(base, "sessions");
		await fs.mkdir(rootA);
		await fs.mkdir(rootB);
		await fs.mkdir(sessions);
		const older = path.join(sessions, "older.jsonl");
		const newer = path.join(sessions, "newer.jsonl");
		writeTranscript(older, "root-a-session", rootA, true);
		writeTranscript(newer, "root-b-session", rootB, true);
		const past = new Date(Date.now() - 60_000);
		await fs.utimes(older, past, past);
		try {
			const resumed = await SessionManager.continueRecent(
				rootA,
				SessionManager.explicitDestination(sessions),
				undefined,
				"copy-retain",
				"shadow",
				undefined,
				undefined,
				true,
			);
			try {
				expect(resumed.getSessionId()).toBe("root-a-session");
				expect(resumed.getCwd()).toBe(rootA);
				expect(resumed.isFilesystemConfined()).toBe(true);
			} finally {
				await resumed.close();
			}
		} finally {
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("does not publish an ordinary transcript when a confined bounded candidate disappears", async () => {
		const base = await fs.mkdtemp(path.join(os.tmpdir(), "confine-continue-stale-"));
		const root = path.join(base, "root");
		const sessions = path.join(base, "sessions");
		await fs.mkdir(root);
		await fs.mkdir(sessions);
		const candidate = path.join(sessions, "candidate.jsonl");
		writeTranscript(candidate, "stale-confined", root, true);
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
		let removed = false;
		SessionManagerTestHooks.beforeExplicitSourceInspection = async filePath => {
			if (!removed && path.resolve(filePath) === path.resolve(candidate)) {
				removed = true;
				await fs.rm(candidate, { force: true });
			}
		};
		let resumed: SessionManager | undefined;
		try {
			resumed = await SessionManager.continueRecent(
				root,
				SessionManager.explicitDestination(sessions),
				undefined,
				"copy-retain",
				"enabled",
				undefined,
				undefined,
				true,
			);
			expect(resumed.getSessionId()).not.toBe("stale-confined");
			expect(resumed.isFilesystemConfined()).toBe(true);
			expect(fsSync.existsSync(candidate)).toBe(false);
		} finally {
			SessionManagerTestHooks.beforeExplicitSourceInspection = undefined;
			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = undefined;
			await resumed?.close();
			await fs.rm(base, { recursive: true, force: true });
		}
	});

	it("continues an older matching-scope transcript past a newer over-budget opposite-scope one", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-continue-"));
		const older = path.join(dir, "older.jsonl");
		const newer = path.join(dir, "newer.jsonl");
		writeTranscript(older, "confined-session", dir, true);
		writeTranscript(newer, "ordinary-session", dir, false, "x".repeat(16384));
		const past = new Date(Date.now() - 60_000);
		await fs.utimes(older, past, past);
		SessionManagerTestHooks.sessionContextBudgetBytesOverride = 4096;
		try {
			const resumed = await SessionManager.continueRecent(
				dir,
				SessionManager.explicitDestination(dir),
				undefined,
				"copy-retain",
				"shadow",
				undefined,
				undefined,
				true,
			);
			try {
				expect(resumed.getSessionId()).toBe("confined-session");
				expect(resumed.isFilesystemConfined()).toBe(true);
			} finally {
				await resumed.close();
			}
		} finally {
			SessionManagerTestHooks.sessionContextBudgetBytesOverride = undefined;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	for (const launchConfined of [true, false] as const) {
		it(`continues a matching-scope transcript past a newer oversized ${launchConfined ? "unconfined" : "confined"} one`, async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-continue-oversized-"));
			const older = path.join(dir, "older.jsonl");
			const newer = path.join(dir, "newer.jsonl");
			writeTranscript(older, "matching-session", dir, launchConfined);
			writeTranscript(newer, "opposite-session", dir, !launchConfined);
			const oversizedSize = RESUME_TRANSCRIPT_MAX_BYTES + 1;
			const fd = fsSync.openSync(newer, "r+");
			try {
				fsSync.ftruncateSync(fd, oversizedSize);
			} finally {
				fsSync.closeSync(fd);
			}
			const past = new Date(Date.now() - 60_000);
			await fs.utimes(older, past, past);
			const future = new Date();
			await fs.utimes(newer, future, future);
			try {
				const resumed = await SessionManager.continueRecent(
					dir,
					SessionManager.explicitDestination(dir),
					undefined,
					"copy-retain",
					"shadow",
					undefined,
					undefined,
					launchConfined,
				);
				try {
					expect(resumed.getSessionId()).toBe("matching-session");
					expect(resumed.isFilesystemConfined()).toBe(launchConfined);
				} finally {
					await resumed.close();
				}
			} finally {
				await fs.rm(dir, { recursive: true, force: true });
			}
		});
	}

	for (const confinement of ["resume", "create"] as const) {
		for (const prefix of ["\n", "invalid\n"]) {
			it(`rejects an unknown first-line scope before ${confinement} hydration or migration`, async () => {
				const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-unknown-header-"));
				const file = path.join(dir, "existing.jsonl");
				writeTranscript(file, "legacy-confined", dir, true);
				await fs.writeFile(file, prefix + (await fs.readFile(file, "utf8")));
				const before = await fs.readFile(file);
				const siblingsBefore = (await fs.readdir(dir)).sort();
				try {
					await expect(
						SessionManager.open(
							file,
							SessionManager.explicitDestination(dir),
							undefined,
							"copy-retain",
							"shadow",
							undefined,
							confinement,
						),
					).rejects.toThrow(/Cannot determine transcript confinement/);
					expect(await fs.readFile(file)).toEqual(before);
					expect((await fs.readdir(dir)).sort()).toEqual(siblingsBefore);
				} finally {
					await fs.rm(dir, { recursive: true, force: true });
				}
			});
		}
	}
	it("lists a v6 transcript as confined when its long cwd pushes the scope past the list prefix", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-long-header-"));
		const file = path.join(dir, "long.jsonl");
		const header = {
			type: "session",
			version: CONFINED_SESSION_VERSION,
			id: "long-confined",
			timestamp: "2025-01-01T00:00:00Z",
			cwd: "",
			filesystemScope: "cwd",
		};
		const fixedBytes = JSON.stringify(header).indexOf('"filesystemScope"');
		// The scope key starts a few bytes before the 4 KiB list prefix ends, so its value is cut.
		header.cwd = `/${"c".repeat(SESSION_LIST_PREFIX_BYTES - fixedBytes - 4)}`;
		const headerLine = JSON.stringify(header);
		const scopeAt = headerLine.indexOf('"filesystemScope"');
		expect(scopeAt).toBeLessThan(SESSION_LIST_PREFIX_BYTES);
		expect(scopeAt + '"filesystemScope":"cwd"'.length).toBeGreaterThan(SESSION_LIST_PREFIX_BYTES);
		const message = {
			type: "message",
			id: "1",
			parentId: null,
			timestamp: "2025-01-01T00:00:01Z",
			message: { role: "user", content: "hello", timestamp: 1 },
		};
		await fs.writeFile(file, `${headerLine}\n${JSON.stringify(message)}\n`);
		try {
			const [listed] = await SessionManager.list(header.cwd, dir);
			expect(listed).toMatchObject({ id: "long-confined", filesystemScope: "cwd" });
			expect(sessionMatchesConfinement(listed!, true)).toBe(true);
			expect(sessionMatchesConfinement(listed!, false)).toBe(false);
			const resumed = await SessionManager.continueRecent(
				header.cwd,
				SessionManager.explicitDestination(dir),
				undefined,
				"copy-retain",
				"off",
				undefined,
				undefined,
				true,
			);
			try {
				expect(resumed.getSessionId()).toBe("long-confined");
				expect(resumed.isFilesystemConfined()).toBe(true);
			} finally {
				await resumed.close();
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("lists the recorded cwd, not a fragment, when an escaped cwd crosses the list prefix", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-long-cwd-"));
		const writeHeader = async (name: string, id: string, cwd: string) => {
			const header = {
				type: "session",
				version: CONFINED_SESSION_VERSION,
				id,
				timestamp: "2025-01-01T00:00:00Z",
				cwd,
				filesystemScope: "cwd",
			};
			const message = {
				type: "message",
				id: "1",
				parentId: null,
				timestamp: "2025-01-01T00:00:01Z",
				message: { role: "user", content: "hello", timestamp: 1 },
			};
			await fs.writeFile(path.join(dir, name), `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
			return JSON.stringify(header);
		};
		try {
			// Each backslash is two bytes escaped, so the cwd's closing quote lies past the prefix.
			const cwd = `/work/${"\\".repeat(SESSION_LIST_PREFIX_BYTES / 2)}/root`;
			const line = await writeHeader("long.jsonl", "long-cwd", cwd);
			expect(line.indexOf('"cwd"')).toBeLessThan(SESSION_LIST_PREFIX_BYTES);
			expect(line.indexOf('"filesystemScope"')).toBeGreaterThan(SESSION_LIST_PREFIX_BYTES);
			// Past the header bound the cwd stays unknown rather than a fragment.
			const hugeCwd = `/work/${"d".repeat(70 * 1024)}`;
			await writeHeader("huge.jsonl", "huge-cwd", hugeCwd);

			const listed = await SessionManager.listForResumePickerReadOnly(cwd, dir);
			const byId = new Map(listed.map(session => [session.id, session]));
			expect(byId.get("long-cwd")).toMatchObject({ cwd, filesystemScope: "cwd" });
			expect(byId.get("huge-cwd")).toMatchObject({ cwd: "", filesystemScope: "cwd" });
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
describe("--confine scope adoption guard", () => {
	it("closes a replacement unconfined transcript without unlinking it", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-open-replace-"));
		const file = path.join(dir, "transcript.jsonl");
		const replacementFile = path.join(dir, "replacement.jsonl");
		writeTranscript(file, "confined-session", dir, true);
		writeTranscript(replacementFile, "replacement-session", dir, false);
		SessionManagerTestHooks.beforeExplicitSourceInspection = async () => {
			await fs.rename(replacementFile, file);
		};
		try {
			await expect(
				SessionManager.open(
					file,
					SessionManager.explicitDestination(dir),
					undefined,
					"copy-retain",
					"shadow",
					undefined,
					"resume",
				),
			).rejects.toThrow(/unconfined transcript/);
			expect(fsSync.existsSync(file)).toBe(true);
			const after = await fs.readFile(file, "utf8");
			expect(after).toContain('"id":"replacement-session"');
		} finally {
			SessionManagerTestHooks.beforeExplicitSourceInspection = undefined;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses late confinement after createAgentSession binds the manager", async () => {
		const temp = await fs.mkdtemp(path.join(os.tmpdir(), "confine-late-bind-"));
		const workspace = path.join(temp, "workspace");
		const agentDir = path.join(temp, "agent");
		await fs.mkdir(workspace);
		await fs.mkdir(agentDir);
		const auth = await AuthStorage.create(path.join(temp, "auth.db"));
		auth.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), undefined, {
			automaticRefresh: false,
		});
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
			const sessionManager = SessionManager.inMemory(workspace);
			const { session } = await createAgentSession({
				cwd: workspace,
				agentDir,
				authStorage: auth,
				modelRegistry,
				model,
				settings: Settings.isolated({ "compaction.enabled": false }),
				agentRegistry: new AgentRegistry(),
				sessionManager,
				disableExtensionDiscovery: true,
				toolNames: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
				skipIgnoreFiles: true,
			});
			try {
				expect(session.sessionManager).toBe(sessionManager);
				expect(() => session.sessionManager.confineToCwd()).toThrow(/bound this session/);
				expect(session.sessionManager.isFilesystemConfined()).toBe(false);
			} finally {
				await session.dispose();
			}
		} finally {
			await modelRegistry.dispose();
			auth.close();
			await fs.rm(temp, { recursive: true, force: true });
		}
	});

	it("rejects direct manager setSessionFile across scopes before migration or state changes", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-direct-switch-"));
		const root = path.join(parent, "project");
		const sessions = path.join(parent, "sessions");
		await fs.mkdir(root);
		const ordinaryFile = path.join(sessions, "ordinary.jsonl");
		const confinedFile = path.join(sessions, "confined.jsonl");
		const otherRoot = path.join(parent, "other");
		const otherConfinedFile = path.join(sessions, "other-confined.jsonl");
		await fs.mkdir(sessions);
		await fs.mkdir(otherRoot);
		writeTranscript(ordinaryFile, "ordinary-session", root, false);
		writeTranscript(confinedFile, "confined-session", root, true);
		writeTranscript(otherConfinedFile, "other-confined", otherRoot, true);
		const before = { ordinary: await fs.readFile(ordinaryFile), confined: await fs.readFile(confinedFile) };
		const destination = SessionManager.explicitDestination(sessions);
		const ordinary = SessionManager.create(root, destination);
		const confined = SessionManager.create(root, destination, undefined, undefined, true);
		try {
			await ordinary.ensureOnDisk();
			await confined.ensureOnDisk();
			const ordinaryId = ordinary.getSessionId();
			const ordinaryPath = ordinary.getSessionFile();
			const confinedId = confined.getSessionId();
			const confinedPath = confined.getSessionFile();

			await expect(ordinary.setSessionFile(confinedFile)).rejects.toThrow(
				/Cannot switch between confined and unconfined sessions/,
			);
			await expect(confined.setSessionFile(ordinaryFile)).rejects.toThrow(
				/Cannot switch between confined and unconfined sessions/,
			);
			await expect(confined.setSessionFile(otherConfinedFile)).rejects.toThrow(
				`Cannot switch a session confined to ${root} to one confined to ${otherRoot}.`,
			);

			expect(ordinary.getSessionId()).toBe(ordinaryId);
			expect(ordinary.getSessionFile()).toBe(ordinaryPath);
			expect(ordinary.isFilesystemConfined()).toBe(false);
			expect(confined.getSessionId()).toBe(confinedId);
			expect(confined.getSessionFile()).toBe(confinedPath);
			expect(confined.isFilesystemConfined()).toBe(true);
			expect(await fs.readFile(ordinaryFile)).toEqual(before.ordinary);
			expect(await fs.readFile(confinedFile)).toEqual(before.confined);
		} finally {
			await ordinary.close();
			await confined.close();
			await fs.rm(parent, { recursive: true, force: true });
		}
	});
});

describe("--confine storage placement admission", () => {
	it("refuses a confined factory destination inside the root and allows one under .gjc", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-create-placement-"));
		const sessions = path.join(root, "sessions");
		const allowed = path.join(root, ".gjc", "sessions");
		try {
			expect(() =>
				SessionManager.create(root, SessionManager.explicitDestination(sessions), undefined, undefined, true),
			).toThrow(/--confine refused: the session directory/);
			expect(fsSync.existsSync(sessions)).toBe(false);

			const allowedManager = SessionManager.create(
				root,
				SessionManager.explicitDestination(allowed),
				undefined,
				undefined,
				true,
			);
			try {
				expect(allowedManager.isFilesystemConfined()).toBe(true);
			} finally {
				await allowedManager.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("refuses to confine a manager whose transcript directory is inside the root", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "confine-late-placement-"));
		const sessions = path.join(root, "sessions");
		try {
			const manager = SessionManager.create(root, SessionManager.explicitDestination(sessions));
			try {
				expect(() => manager.confineToCwd()).toThrow(/--confine refused: the session directory/);
				expect(manager.isFilesystemConfined()).toBe(false);
			} finally {
				await manager.close();
			}
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("refuses a confined SDK manager whose transcript or agent directory is inside the root", async () => {
		const parent = await fs.mkdtemp(path.join(os.tmpdir(), "confine-sdk-placement-"));
		const root = path.join(parent, "project");
		const outsideAgent = path.join(parent, "agent");
		await fs.mkdir(root);
		const confinedFile = path.join(root, "confined.jsonl");
		writeTranscript(confinedFile, "confined-session", root, true);
		const opened = await SessionManager.open(
			confinedFile,
			SessionManager.explicitDestination(root),
			undefined,
			"copy-retain",
			"shadow",
			undefined,
			"resume",
		);
		try {
			await expect(
				createAgentSession({ cwd: root, agentDir: outsideAgent, sessionManager: opened }),
			).rejects.toThrow(/--confine refused: the session directory/);
		} finally {
			await opened.close();
		}
		const inMemory = SessionManager.inMemory(root);
		inMemory.confineToCwd();
		try {
			await expect(
				createAgentSession({ cwd: root, agentDir: path.join(root, "agent"), sessionManager: inMemory }),
			).rejects.toThrow(/--confine refused: the agent directory/);
		} finally {
			await inMemory.close();
			await fs.rm(parent, { recursive: true, force: true });
		}
	});

	it("refuses an SDK extension path inside a confined root before loading it", async () => {
		const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "confine-sdk-grants-")));
		const root = path.join(parent, "root");
		const sessions = path.join(parent, "sessions");
		const agentDir = path.join(parent, "agent");
		for (const dir of [root, sessions, agentDir]) await fs.mkdir(dir);
		const marker = path.join(parent, "ran-on-host");
		await fs.writeFile(
			path.join(root, "ext.ts"),
			`import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "loaded");\nexport default function register() {}\n`,
		);
		const manager = SessionManager.create(
			root,
			SessionManager.explicitDestination(sessions),
			undefined,
			undefined,
			true,
		);
		try {
			for (const extension of ["ext.ts", path.join(root, "sub", "..", "ext.ts")]) {
				await expect(
					createAgentSession({
						cwd: root,
						agentDir,
						sessionManager: manager,
						additionalExtensionPaths: [extension],
					}),
				).rejects.toThrow("--confine refused: the extension (");
			}
			expect(await fs.exists(marker)).toBe(false);
		} finally {
			await manager.close();
			await fs.rm(parent, { recursive: true, force: true });
		}
	});
});

describe("--confine session lifecycle", () => {
	it("refuses to confine a manager whose root is at or beneath .gjc before writing anything", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-gjc-root-"));
		const controlRoot = path.join(dir, ".gjc");
		const sessions = path.join(dir, "sessions");
		try {
			await fs.mkdir(path.join(controlRoot, "state", "sdk"), { recursive: true });
			await fs.writeFile(path.join(controlRoot, "mcp.json"), "{}");
			expect(() =>
				SessionManager.create(
					controlRoot,
					SessionManager.explicitDestination(sessions),
					undefined,
					undefined,
					true,
				),
			).toThrow(/is \.gjc or lies beneath a \.gjc control directory/);
			expect(await fs.exists(sessions)).toBe(false);
			const inMemory = SessionManager.inMemory(controlRoot);
			expect(() => inMemory.confineToCwd()).toThrow(/is \.gjc or lies beneath a \.gjc control directory/);
			await inMemory.close();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses to relabel a confined captured fork under another root, eagerly and bounded", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-fork-root-"));
		const sourceDir = path.join(dir, "source");
		const otherDir = path.join(dir, "other");
		const forkDir = path.join(dir, "fork");
		const boundedForkDir = path.join(dir, "bounded-fork");
		try {
			await fs.mkdir(sourceDir);
			await fs.mkdir(otherDir);
			const sessions = path.join(sourceDir, ".gjc", "sessions");
			const created = SessionManager.create(
				sourceDir,
				SessionManager.explicitDestination(sessions),
				undefined,
				undefined,
				true,
			);
			await created.ensureOnDisk();
			const sessionPath = created.getSessionFile();
			await created.close();
			if (!sessionPath) throw new Error("confined session was not persisted");

			const captured = SessionManager.captureTranscriptStrict(sessionPath);
			if (captured.kind !== "captured") throw new Error(captured.reason);
			try {
				const forked = await SessionManager.forkFromCaptured(
					captured.snapshot,
					otherDir,
					SessionManager.explicitDestination(forkDir),
					"copy-retain",
					"shadow",
				);
				expect(forked.kind).toBe("error");
				if (forked.kind === "error") expect(forked.message).toContain("Cannot fork a confined session");
				expect(await fs.exists(forkDir)).toBe(false);
			} finally {
				captured.snapshot.close();
			}

			// A confined source whose header records no root is refused as well.
			const lines = (await fs.readFile(sessionPath, "utf8")).split("\n");
			const header = JSON.parse(lines[0]!) as Record<string, unknown>;
			delete header.cwd;
			lines[0] = JSON.stringify(header);
			await fs.writeFile(sessionPath, lines.join("\n"));
			const rootless = SessionManager.captureTranscriptStrict(sessionPath);
			if (rootless.kind !== "captured") throw new Error(rootless.reason);
			try {
				const forked = await SessionManager.forkFromCaptured(
					rootless.snapshot,
					sourceDir,
					SessionManager.explicitDestination(forkDir),
					"copy-retain",
					"shadow",
				);
				expect(forked.kind).toBe("error");
				expect(await fs.exists(forkDir)).toBe(false);
			} finally {
				rootless.snapshot.close();
			}

			// Bounded fork path: a compacted enabled-memory source still checks the recorded root.
			await fs.mkdir(boundedForkDir);
			const now = new Date().toISOString();
			const boundedRecords = [
				{
					type: "session",
					version: CONFINED_SESSION_VERSION,
					id: "confined-compacted",
					timestamp: now,
					cwd: sourceDir,
					filesystemScope: "cwd",
				},
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: now,
					message: { role: "user", content: "hello", timestamp: 1 },
				},
				{
					type: "compaction",
					id: "c1",
					parentId: "m1",
					timestamp: now,
					summary: "summary",
					firstKeptEntryId: "m1",
					tokensBefore: 10,
				},
			];
			const compactedPath = path.join(dir, "compacted.jsonl");
			await fs.writeFile(compactedPath, `${boundedRecords.map(record => JSON.stringify(record)).join("\n")}\n`);
			const compacted = SessionManager.captureTranscriptStrict(compactedPath);
			if (compacted.kind !== "captured") throw new Error(compacted.reason);
			try {
				const forked = await SessionManager.forkFromCaptured(
					compacted.snapshot,
					otherDir,
					SessionManager.explicitDestination(boundedForkDir),
					"copy-retain",
					"enabled",
				);
				expect(forked.kind).toBe("error");
				if (forked.kind === "error") expect(forked.message).toContain("Cannot fork a confined session");
				expect(await fs.readdir(boundedForkDir)).toEqual([]);
			} finally {
				compacted.snapshot.close();
			}
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps a lifecycle fork of a confined transcript confined", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-fork-"));
		const sourceDir = path.join(dir, "source");
		const forkDir = path.join(dir, "fork");
		await fs.mkdir(sourceDir);
		const created = SessionManager.create(
			sourceDir,
			SessionManager.explicitDestination(path.join(sourceDir, ".gjc", "sessions")),
			undefined,
			undefined,
			true,
		);
		await created.ensureOnDisk();
		const sessionPath = created.getSessionFile();
		await created.close();
		if (!sessionPath) throw new Error("confined session was not persisted");
		try {
			const captured = SessionManager.captureTranscriptStrict(sessionPath);
			if (captured.kind !== "captured") throw new Error(captured.reason);
			const forked = await SessionManager.forkFromCaptured(
				captured.snapshot,
				sourceDir,
				SessionManager.explicitDestination(forkDir),
				"copy-retain",
				"shadow",
				undefined,
			);
			if (forked.kind !== "forked") throw new Error(forked.reason);
			expect(forked.manager.isFilesystemConfined()).toBe(true);
			const header = JSON.parse((await fs.readFile(forked.manager.getSessionFile()!, "utf8")).split(/\r?\n/, 1)[0]!);
			expect(header.filesystemScope).toBe("cwd");
			await forked.manager.close();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("restores state only between sessions with the same scope and, when confined, the same root", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-restore-"));
		const root = path.join(dir, "root");
		const other = path.join(dir, "other");
		const managers: SessionManager[] = [];
		const inMemory = (cwd: string, confined: boolean): SessionManager => {
			const manager = SessionManager.inMemory(cwd);
			if (confined) manager.confineToCwd();
			managers.push(manager);
			return manager;
		};
		try {
			const confined = inMemory(root, true);
			confined.appendMessage({ role: "user", content: "confined", timestamp: 1 });
			const confinedState = confined.captureState();
			const unconfined = inMemory(root, false);
			const unconfinedId = unconfined.getSessionId();

			expect(() => unconfined.restoreState(confinedState)).toThrow(
				"Cannot restore a confined session's state into an unconfined session.",
			);
			expect(() => inMemory(root, true).restoreState(unconfined.captureState())).toThrow(
				"Cannot restore an unconfined session's state into a confined session.",
			);
			expect(() => inMemory(other, true).restoreState(confinedState)).toThrow(
				`Cannot restore a session confined to ${root} into one confined to ${other}.`,
			);
			// A refused restore leaves the destination as it was.
			expect(unconfined.getSessionId()).toBe(unconfinedId);
			expect(unconfined.isFilesystemConfined()).toBe(false);

			const sameRoot = inMemory(root, true);
			sameRoot.restoreState(confinedState);
			expect(sameRoot.getSessionId()).toBe(confined.getSessionId());
			expect(sameRoot.isFilesystemConfined()).toBe(true);
		} finally {
			for (const manager of managers) await manager.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("--confine platform support", () => {
	it("supports confinement on Unix hosts only", () => {
		expect(isConfinementSupported("win32")).toBe(false);
		expect(isConfinementSupported("darwin")).toBe(true);
		expect(isConfinementSupported("linux")).toBe(true);
	});

	it("refuses a confined session on Windows at every public entry before writing anything", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "confine-win32-"));
		const sessions = path.join(dir, "sessions");
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		// Created while the real platform is in effect, as an SDK caller could on a Unix host.
		const supplied = process.platform === "win32" ? undefined : SessionManager.inMemory(dir);
		supplied?.confineToCwd();
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			expect(() =>
				SessionManager.create(dir, SessionManager.explicitDestination(sessions), undefined, undefined, true),
			).toThrow(CONFINEMENT_UNSUPPORTED_ERROR);
			expect(() => SessionManager.inMemory(dir).confineToCwd()).toThrow(CONFINEMENT_UNSUPPORTED_ERROR);
			await expect(
				SessionManager.open(
					path.join(sessions, "child.jsonl"),
					SessionManager.explicitDestination(sessions),
					undefined,
					undefined,
					undefined,
					"exempt",
					"create",
					dir,
				),
			).rejects.toThrow(CONFINEMENT_UNSUPPORTED_ERROR);
			if (supplied) {
				await expect(createAgentSession({ cwd: dir, sessionManager: supplied })).rejects.toThrow(
					CONFINEMENT_UNSUPPORTED_ERROR,
				);
			}
			expect(fsSync.existsSync(sessions)).toBe(false);
		} finally {
			if (platform) Object.defineProperty(process, "platform", platform);
			await supplied?.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
