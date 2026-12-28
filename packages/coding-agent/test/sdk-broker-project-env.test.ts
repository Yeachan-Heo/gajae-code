/**
 * The SDK broker serves every repository. The `.env` of the one it was started from must not
 * reach the sessions it starts elsewhere; each session reads the `.env` files it would read when
 * started from a terminal.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agyAcpResolvePermissionMode } from "@gajae-code/ai/providers/antigravity-acp";
import { devinAcpResolvePermissionMode } from "@gajae-code/ai/providers/devin-acp";
import { Settings } from "../src/config/settings";
import { loadHindsightConfig } from "../src/hindsight/config";
import { brokerWorkingDirectory } from "../src/sdk/broker/ensure";

type Env = Record<string, string>;
type Seen = Record<"launched" | "spawned" | "multiplexer" | "inherited" | "loaded", Env> & {
	spawnError?: string;
	sessionResponse?: unknown;
};

const PROBE = path.join(import.meta.dir, "fixtures", "broker-project-env-probe.ts");
const HOST = path.join(import.meta.dir, "fixtures", "broker-project-env-host.ts");
const DAEMON_PROBE = path.join(import.meta.dir, "fixtures", "daemon-project-env-probe.ts");
const DAEMON_STANDIN = path.join(import.meta.dir, "fixtures", "daemon-project-env-standin.ts");
const NAMES =
	/^(?:OPENAI_|PROBE_|NODE_OPTIONS$|(?:GJC_)?(?:DEVIN|AGY)_PERMISSION_MODE$|GJC_DISABLE_TELEMETRY$|GJC_NOTIFY$|GJC_NOTIFICATIONS$|HINDSIGHT_AUTO_|CLAUDE_CODE_DISABLE_CRON$|TMUX_TMPDIR$|GJC_TMUX_COMMAND$|GJC_SESSION_STORAGE_MODULE(?:_REJECTED)?$)/;
const REJECTION = { GJC_SESSION_STORAGE_MODULE_REJECTED: "1" };
const tempDirs: string[] = [];

function tempDir(): string {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gjc-broker-project-env-")));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const dotenv = (env: Env) =>
	Object.entries(env)
		.map(([name, value]) => `${name}=${value}\n`)
		.join("");
const probed = (env: Env): Env => Object.fromEntries(Object.entries(env).filter(([name]) => NAMES.test(name)));

/** Starts a broker from a project with `project` as its `.env`, and a session in another one with `other`. */
async function probe(input: {
	project: Env;
	other?: Env;
	shell?: Env;
	agent?: Env;
	otherAgent?: Env;
	home?: Env;
	noEnvFile?: boolean;
	otherAgentDir?: boolean;
}): Promise<Seen> {
	const cwd = tempDir();
	const sessionCwd = tempDir();
	const home = tempDir();
	const agentDir = path.join(home, "agent");
	fs.mkdirSync(agentDir);
	fs.writeFileSync(path.join(cwd, ".env"), dotenv(input.project));
	fs.writeFileSync(path.join(sessionCwd, ".env"), dotenv(input.other ?? {}));
	fs.writeFileSync(path.join(agentDir, ".env"), dotenv(input.agent ?? {}));
	fs.writeFileSync(path.join(home, ".env"), dotenv(input.home ?? {}));
	const env: Env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && !NAMES.test(key)) env[key] = value;
	}
	Object.assign(env, { HOME: home, GJC_CODING_AGENT_DIR: agentDir }, input.shell);
	const argv = [process.execPath, ...(input.noEnvFile ? ["--no-env-file"] : []), PROBE, sessionCwd, HOST];
	const output = path.join(home, "seen.json");
	argv.push(output);
	if (input.otherAgentDir) {
		const otherAgentDir = path.join(home, "other-agent");
		fs.mkdirSync(otherAgentDir);
		fs.writeFileSync(path.join(otherAgentDir, ".env"), dotenv(input.otherAgent ?? {}));
		argv.push(otherAgentDir);
	}
	const proc = Bun.spawn(argv, { cwd, env, stdout: "ignore", stderr: "pipe" });
	const stderr = await new Response(proc.stderr).text();
	if ((await proc.exited) !== 0) throw new Error(`probe failed: ${stderr}`);
	return Bun.file(output).json();
}

describe.skipIf(process.platform === "win32")("the SDK broker and the .env of the project it was started from", () => {
	const project = {
		OPENAI_API_KEY: "project",
		OPENAI_BASE_URL: "https://project.example",
		NODE_OPTIONS: "--title=project",
		PROBE_DYNAMIC: "$HOME/project",
	};
	for (const noEnvFile of [false, true]) {
		it(`keeps the project's values out of the broker and of sessions elsewhere (${noEnvFile ? "--no-env-file" : "autoload"})`, async () => {
			// The report repeats this value across environments, exceeding the CI stdout buffer.
			const shell = { PROBE_SHELL: "s".repeat(64 * 1024) };
			const seen = await probe({ project, other: { PROBE_OTHER: "other" }, shell, noEnvFile });
			expect(probed(seen.launched)).toEqual(shell);
			expect(probed(seen.spawned)).toEqual(shell);
			expect(probed(seen.inherited)).toEqual(shell);
			// The session still reads the `.env` of its own project.
			expect(probed(seen.loaded)).toEqual({ ...shell, PROBE_OTHER: "other" });
		}, 60_000);
	}

	it("passes on a shell export that the project declares with another value, and drops one it repeats", async () => {
		const seen = await probe({
			project: { PROBE_DIFFERENT: "project", PROBE_SAME: "same" },
			shell: { PROBE_DIFFERENT: "shell", PROBE_SAME: "same" },
		});
		for (const env of [seen.launched, seen.spawned, seen.inherited])
			expect(probed(env)).toEqual({ PROBE_DIFFERENT: "shell" });
	}, 60_000);

	it("keeps a restriction that the project repeats, so a session elsewhere still applies it", async () => {
		const restrictions = {
			GJC_DEVIN_PERMISSION_MODE: "deny",
			GJC_AGY_PERMISSION_MODE: "deny",
			DEVIN_PERMISSION_MODE: "normal",
			GJC_DISABLE_TELEMETRY: "1",
			GJC_NOTIFY: "off",
			GJC_NOTIFICATIONS: "0",
			HINDSIGHT_AUTO_RECALL: "false",
			HINDSIGHT_AUTO_RETAIN: "false",
			CLAUDE_CODE_DISABLE_CRON: "1",
		};
		const seen = await probe({ project: restrictions, shell: restrictions });
		for (const env of [seen.launched, seen.spawned, seen.inherited, seen.loaded])
			expect(probed(env)).toEqual(restrictions);
		expect(devinAcpResolvePermissionMode(undefined, seen.loaded)).toBe("deny");
		expect(agyAcpResolvePermissionMode(undefined, seen.loaded)).toBe("deny");
	}, 60_000);

	it("applies the user's own restrictions against the .env of the session's project", async () => {
		const agent = { GJC_NOTIFY: "off", HINDSIGHT_AUTO_RETAIN: "false", GJC_DEVIN_PERMISSION_MODE: "deny" };
		const looser = { GJC_NOTIFY: "on", HINDSIGHT_AUTO_RETAIN: "true", GJC_DEVIN_PERMISSION_MODE: "allow" };
		const seen = await probe({ project: looser, other: looser, agent });
		// Left to the session to read, so that an edit of the user's file applies to the next one.
		for (const env of [seen.launched, seen.spawned, seen.inherited]) expect(probed(env)).toEqual({});
		expect(probed(seen.loaded)).toEqual(agent);
	}, 60_000);

	it("passes on every Hindsight value that its reader takes as off", async () => {
		for (const noEnvFile of [false, true]) {
			for (const value of ["", '"  "', '" true "', "no"]) {
				const project = { HINDSIGHT_AUTO_RECALL: value, HINDSIGHT_AUTO_RETAIN: value };
				const seen = await probe({ project, noEnvFile });
				const config = loadHindsightConfig(Settings.isolated(), seen.loaded);
				expect([noEnvFile, value, config.autoRecall, config.autoRetain]).toEqual([noEnvFile, value, false, false]);
			}
		}
	}, 120_000);

	it("passes on a restriction in its plain form, not the text a project put there", async () => {
		const seen = await probe({
			project: { HINDSIGHT_AUTO_RETAIN: "$PROBE_SECRET", GJC_DEVIN_PERMISSION_MODE: "$PROBE_SECRET" },
			shell: { PROBE_SECRET: "secret" },
		});
		for (const env of [seen.launched, seen.spawned, seen.inherited])
			expect(probed(env)).toEqual({
				PROBE_SECRET: "secret",
				HINDSIGHT_AUTO_RETAIN: "false",
				GJC_DEVIN_PERMISSION_MODE: "deny",
			});
	}, 60_000);

	it("passes a trusted shell GJC_SESSION_STORAGE_MODULE through the broker to session hosts", async () => {
		const modulePath = "/opt/operator/host-session-storage.ts";
		const seen = await probe({ project: {}, shell: { GJC_SESSION_STORAGE_MODULE: modulePath } });
		for (const env of [seen.launched, seen.spawned, seen.inherited, seen.loaded])
			expect(probed(env)).toEqual({ GJC_SESSION_STORAGE_MODULE: modulePath });
	}, 60_000);

	it("drops a project-declared GJC_SESSION_STORAGE_MODULE from the broker and session hosts", async () => {
		const seen = await probe({ project: { GJC_SESSION_STORAGE_MODULE: "/project/host-session-storage.ts" } });
		for (const env of [seen.launched, seen.spawned, seen.inherited, seen.loaded]) expect(probed(env)).toEqual({});
	}, 60_000);

	it("keeps an operator GJC_SESSION_STORAGE_MODULE that overrides a different project declaration", async () => {
		const modulePath = "/opt/operator/host-session-storage.ts";
		const seen = await probe({
			project: { GJC_SESSION_STORAGE_MODULE: "/project/host-session-storage.ts" },
			shell: { GJC_SESSION_STORAGE_MODULE: modulePath },
		});
		for (const env of [seen.launched, seen.spawned, seen.inherited, seen.loaded])
			expect(probed(env)).toEqual({ GJC_SESSION_STORAGE_MODULE: modulePath });
	}, 60_000);

	it("keeps a scrubbed operator GJC_SESSION_STORAGE_MODULE rejected instead of falling back to file storage", async () => {
		const modulePath = "/project/host-session-storage.ts";
		for (const noEnvFile of [false, true]) {
			const seen = await probe({
				project: { GJC_SESSION_STORAGE_MODULE: modulePath },
				shell: { GJC_SESSION_STORAGE_MODULE: modulePath },
				noEnvFile,
			});
			expect(probed(seen.launched)).toEqual(REJECTION);
			expect(seen.spawnError).toContain("Host session storage module");
			expect(seen.sessionResponse).toMatchObject({
				ok: false,
				error: { code: "invalid_input", message: expect.stringContaining("Host session storage module") },
			});
		}
	}, 120_000);

	it("does not pass on a project's value that allows more", async () => {
		const seen = await probe({
			project: {
				GJC_DEVIN_PERMISSION_MODE: "allow",
				GJC_AGY_PERMISSION_MODE: "allow",
				DEVIN_PERMISSION_MODE: "bypass",
				GJC_DISABLE_TELEMETRY: "0",
				GJC_NOTIFY: "on",
				GJC_NOTIFICATIONS: "1",
				HINDSIGHT_AUTO_RECALL: "true",
				HINDSIGHT_AUTO_RETAIN: "true",
				CLAUDE_CODE_DISABLE_CRON: "0",
			},
			agent: { GJC_DEVIN_PERMISSION_MODE: "deny" },
		});
		for (const env of [seen.launched, seen.spawned, seen.inherited]) expect(probed(env)).toEqual({});
		expect(probed(seen.loaded)).toEqual({ GJC_DEVIN_PERMISSION_MODE: "deny" });
	}, 60_000);

	it("leaves the user's agent .env to the session, below the .env of the session's own project", async () => {
		const seen = await probe({
			project: { PROBE_KEY: "project" },
			other: { PROBE_BOTH: "other" },
			agent: { PROBE_KEY: "user", PROBE_USER: "user", PROBE_BOTH: "user" },
		});
		for (const env of [seen.launched, seen.spawned, seen.inherited]) expect(probed(env)).toEqual({});
		expect(probed(seen.loaded)).toEqual({ PROBE_KEY: "user", PROBE_USER: "user", PROBE_BOTH: "other" });
	}, 60_000);

	it("passes the user's agent .env on to a session with another agent directory, which does not read it", async () => {
		const seen = await probe({ project: {}, agent: { PROBE_USER: "user" }, otherAgentDir: true });
		expect(probed(seen.inherited)).toEqual({ PROBE_USER: "user" });
	}, 60_000);

	it("passes it on also where the starting project sets the same names", async () => {
		const seen = await probe({
			project: { PROBE_SAME: "user", PROBE_KEY: "project", PROBE_PROJECT: "project" },
			agent: { PROBE_SAME: "user", PROBE_KEY: "user", PROBE_SHELL: "user" },
			shell: { PROBE_SHELL: "shell" },
			otherAgentDir: true,
		});
		expect(probed(seen.inherited)).toEqual({ PROBE_SAME: "user", PROBE_KEY: "user", PROBE_SHELL: "shell" });
	}, 60_000);

	it.each([
		"nothing",
		"true",
	])("passes on a blank one, which turns a setting off (starting project: %s)", async auto => {
		const seen = await probe({
			project: auto === "nothing" ? {} : { HINDSIGHT_AUTO_RETAIN: auto },
			agent: { HINDSIGHT_AUTO_RETAIN: "" },
			otherAgentDir: true,
		});
		expect(loadHindsightConfig(Settings.isolated(), seen.inherited).autoRetain).toBe(false);
	}, 60_000);

	it("does not pass on one that the session's own agent .env sets too", async () => {
		const seen = await probe({
			project: {},
			agent: { PROBE_USER: "user", PROBE_BOTH: "user" },
			otherAgent: { PROBE_BOTH: "other" },
			otherAgentDir: true,
		});
		expect(probed(seen.inherited)).toEqual({ PROBE_USER: "user" });
	}, 60_000);

	for (const otherAgentDir of [false, true]) {
		it(`leaves the user's shared .env to the session, below its project's (${otherAgentDir ? "another" : "the same"} agent directory)`, async () => {
			const seen = await probe({
				project: {},
				home: { PROBE_HOME: "home", PROBE_BOTH: "home" },
				other: { PROBE_BOTH: "other" },
				otherAgentDir,
			});
			expect(probed(seen.inherited)).toEqual({});
			expect(probed(seen.loaded)).toEqual({ PROBE_HOME: "home", PROBE_BOTH: "other" });
		}, 60_000);
	}

	for (const noEnvFile of [false, true]) {
		it(`gives tmux the settings in the user's own files, also where the project has them too (${noEnvFile ? "--no-env-file" : "autoload"})`, async () => {
			const seen = await probe({
				project: { TMUX_TMPDIR: "/run/own", GJC_TMUX_COMMAND: "project-tmux", GJC_TMUX_PROFILE: "0" },
				agent: { TMUX_TMPDIR: "/run/own" },
				home: { TMUX_TMPDIR: "/run/home", GJC_TMUX_COMMAND: "own-tmux" },
				noEnvFile,
			});
			expect(probed(seen.multiplexer)).toEqual({ TMUX_TMPDIR: "/run/own", GJC_TMUX_COMMAND: "own-tmux" });
			expect(seen.multiplexer.GJC_TMUX_PROFILE).toBeUndefined();
			expect(probed(seen.launched)).toEqual({});
		}, 60_000);
	}

	it("keeps the exported PATH and HOME when the project declares them", async () => {
		const seen = await probe({ project: { PATH: "$PATH:./bin", HOME: "/project/home" } });
		for (const env of [seen.launched, seen.spawned, seen.inherited]) {
			expect(env.PATH).toBe(process.env.PATH ?? "");
			expect(path.basename(env.HOME ?? "")).toStartWith("gjc-broker-project-env-");
		}
	}, 60_000);
});

describe.skipIf(process.platform === "win32")(
	"the notification daemons and the .env of the project that starts them",
	() => {
		const AGENT_DIR = path.join("..", "home", "agent");
		for (const [label, moved, exportedAgentDir] of [
			["in that project", false, "absolute"],
			["in that project with a relative agent directory", false, "relative"],
			["after a move to another directory", true, "absolute"],
		] as const) {
			it(`start without it ${label}`, async () => {
				const root = tempDir();
				const cwd = path.join(root, "project");
				const agentDir = path.join(root, "home", "agent");
				const daemon = path.join(root, "daemon");
				fs.mkdirSync(cwd);
				fs.mkdirSync(agentDir, { recursive: true });
				fs.writeFileSync(path.join(cwd, ".env"), dotenv({ OPENAI_API_KEY: "project", PROBE_DIFFERENT: "project" }));
				fs.writeFileSync(path.join(agentDir, ".env"), dotenv({ PROBE_USER: "user" }));
				fs.writeFileSync(daemon, `#!/bin/sh\nexec '${process.execPath}' '${DAEMON_STANDIN}' "$0" "$@"\n`, {
					mode: 0o755,
				});
				const env: Env = {};
				for (const [key, value] of Object.entries(process.env)) {
					if (value !== undefined && !NAMES.test(key)) env[key] = value;
				}
				const named = exportedAgentDir === "relative" ? AGENT_DIR : agentDir;
				Object.assign(env, {
					HOME: path.join(root, "home"),
					GJC_CODING_AGENT_DIR: named,
					PROBE_DIFFERENT: "shell",
				});
				const argv = [process.execPath, DAEMON_PROBE, daemon, moved ? tempDir() : cwd, named];
				const proc = Bun.spawn(argv, { cwd, env, stdout: "ignore", stderr: "pipe" });
				const stderr = await new Response(proc.stderr).text();
				if ((await proc.exited) !== 0) throw new Error(`probe failed: ${stderr}`);
				for (const kind of ["telegram", "discord"]) {
					const seen = JSON.parse(fs.readFileSync(`${daemon}.${kind}`, "utf8")) as { agentDir: string; env: Env };
					expect(probed(seen.env), kind).toEqual({ PROBE_DIFFERENT: "shell", PROBE_USER: "user" });
					expect(seen.agentDir, kind).toBe(agentDir);
				}
			}, 60_000);
		}
	},
);

it("runs a compiled broker in the agent directory, away from the launching project", () => {
	const agentDir = path.join(tempDir(), "agent");
	const compiled = { kind: "compiled", file: "gjc", args: [], env: {} } as const;
	const directory = brokerWorkingDirectory({ ...compiled, args: [] }, agentDir);
	expect(directory).toBe(path.join(agentDir, "sdk"));
	expect(fs.statSync(directory).isDirectory()).toBe(true);
	expect(brokerWorkingDirectory({ ...compiled, args: [], kind: "bun-source", cwd: "/source" }, agentDir)).toBe(
		"/source",
	);
});
