import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	brokerLaunchEnvironment,
	prepareDesktopEnvironment,
	resolveDesktopDataDir,
} from "@gajae-code/desktop-host/environment-policy";
import type { DesktopOperatorOperation } from "@gajae-code/desktop-host/operator-protocol";
import type {
	DesktopAuthProvider,
	DesktopCommand,
	DesktopCommandResult,
	DesktopCompletionResult,
	DesktopDiffResult,
	DesktopForkResult,
	DesktopFrame,
	DesktopHistory,
	DesktopMethod,
	DesktopSession,
	DesktopSetting,
	DesktopSnapshot,
} from "@gajae-code/desktop-host/protocol";
import type { DesktopSessionInfo } from "@gajae-code/desktop-host/session-info-protocol";

test("development data root follows platform layout unless explicitly overridden", () => {
	const appDir = "Gajae Code Desktop";
	expect(resolveDesktopDataDir({ GJC_DESKTOP_DATA_DIR: "/explicit/data" }, "darwin", "/Users/dev")).toBe(
		path.resolve("/explicit/data"),
	);
	expect(resolveDesktopDataDir({}, "darwin", "/Users/dev")).toBe(
		path.posix.join("/Users/dev", "Library", "Application Support", appDir),
	);
	expect(resolveDesktopDataDir({}, "linux", "/home/dev")).toBe(
		path.posix.join("/home/dev", ".local", "share", appDir),
	);
	expect(resolveDesktopDataDir({ XDG_DATA_HOME: "/xdg/data" }, "linux", "/home/dev")).toBe(
		path.posix.join("/xdg/data", appDir),
	);
	expect(resolveDesktopDataDir({ XDG_DATA_HOME: "relative/xdg" }, "linux", "/home/dev")).toBe(
		path.posix.join("/home/dev", ".local", "share", appDir),
	);
	expect(resolveDesktopDataDir({ LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }, "win32", "C:\\Users\\dev")).toBe(
		path.win32.join("C:\\Users\\dev\\AppData\\Local", appDir),
	);
	expect(resolveDesktopDataDir({}, "win32", "C:\\Users\\dev")).toBe(
		path.win32.join("C:\\Users\\dev", "AppData", "Local", appDir),
	);
	expect(
		resolveDesktopDataDir(
			{ GJC_DESKTOP_DATA_DIR: "/explicit/data", XDG_DATA_HOME: "/xdg/data" },
			"linux",
			"/home/dev",
		),
	).toBe(path.resolve("/explicit/data"));
});

test("shared policy preserves installation roots across entrypoint and host initialization", () => {
	const home = path.join(os.tmpdir(), "desktop-policy-terminal");
	const agent = path.join(home, "selected-agent");
	const dataDir = path.join(os.tmpdir(), "desktop-policy-app");
	const environment: Record<string, string | undefined> = {
		HOME: home,
		GJC_DESKTOP_AGENT_DIR: agent,
		GJC_CODING_AGENT_DIR: path.join(home, "inherited-agent"),
		GJC_CONFIG_DIR: ".custom-gjc",
		XDG_CONFIG_HOME: path.join(home, "xdg-config"),
		OPENAI_API_KEY: "inherited-secret",
		GJC_AUTH_BROKER_TOKEN: "inherited-broker",
		GJC_DESKTOP_TRACE: "1",
	};
	expect(prepareDesktopEnvironment(environment, dataDir)).toBe(agent);
	expect(environment.HOME).toBe(home);
	expect(environment.GJC_CONFIG_DIR).toBe(".custom-gjc");
	expect(environment.XDG_CONFIG_HOME).toBe(path.join(home, "xdg-config"));
	expect(environment.GJC_DESKTOP_TRACE).toBe("1");
	expect(environment.OPENAI_API_KEY).toBeUndefined();
	expect(environment.GJC_AUTH_BROKER_TOKEN).toBeUndefined();
	const first = { ...environment };
	expect(prepareDesktopEnvironment(environment, dataDir)).toBe(agent);
	expect(environment).toEqual(first);
});

test("shared policy reads the agent directory a terminal from the same environment uses", () => {
	const home = path.join(os.tmpdir(), "desktop-policy-config-dir");
	const dataDir = path.join(os.tmpdir(), "desktop-policy-config-dir-app");
	// Without an explicit agent directory, the terminal's `<HOME>/<GJC_CONFIG_DIR>/agent`, so both read
	// one config.yml, and with it one `session.ownership.mode`.
	const custom: Record<string, string | undefined> = { HOME: home, GJC_CONFIG_DIR: ".gjc-dev" };
	expect(prepareDesktopEnvironment(custom, dataDir)).toBe(path.join(home, ".gjc-dev", "agent"));
	expect(custom.GJC_CODING_AGENT_DIR).toBe(path.join(home, ".gjc-dev", "agent"));
	expect(prepareDesktopEnvironment({ HOME: home }, dataDir)).toBe(path.join(home, ".gjc", "agent"));
	// A name that climbs out of HOME is ignored, as the terminal ignores it.
	expect(prepareDesktopEnvironment({ HOME: home, GJC_CONFIG_DIR: "../elsewhere" }, dataDir)).toBe(
		path.join(home, ".gjc", "agent"),
	);
	// A rooted name would normalize `..` away without the terminal's `./`-prefixed validation.
	for (const escaping of ["/../../tmp", "/../cfg", "//../cfg", ".gjc/../../tmp/evil"]) {
		const escaped: Record<string, string | undefined> = { HOME: home, GJC_CONFIG_DIR: escaping };
		expect(prepareDesktopEnvironment(escaped, dataDir)).toBe(path.join(home, ".gjc", "agent"));
		expect(escaped.GJC_CONFIG_DIR).toBe(escaping);
	}
	// A valid legacy name still applies when the primary one escapes, as in the terminal.
	expect(
		prepareDesktopEnvironment({ HOME: home, GJC_CONFIG_DIR: "/../../tmp", PI_CONFIG_DIR: ".pi-dev" }, dataDir),
	).toBe(path.join(home, ".pi-dev", "agent"));
	// Explicit agent overrides still win over an escaping config directory name.
	const explicitInherited: Record<string, string | undefined> = {
		HOME: home,
		GJC_CONFIG_DIR: "/../../tmp",
		GJC_CODING_AGENT_DIR: path.join(home, "inherited-agent"),
	};
	expect(prepareDesktopEnvironment(explicitInherited, dataDir)).toBe(path.join(home, "inherited-agent"));
	const explicitDesktop: Record<string, string | undefined> = {
		HOME: home,
		GJC_CONFIG_DIR: "/../../tmp",
		GJC_DESKTOP_AGENT_DIR: path.join(home, "selected-agent"),
		GJC_CODING_AGENT_DIR: path.join(home, "inherited-agent"),
	};
	expect(prepareDesktopEnvironment(explicitDesktop, dataDir)).toBe(path.join(home, "selected-agent"));
	// An operator can explicitly lower the global mode for this process only.
	const lowered: Record<string, string | undefined> = { HOME: home, GJC_SESSION_OWNERSHIP: "off" };
	prepareDesktopEnvironment(lowered, dataDir);
	expect(lowered.GJC_SESSION_OWNERSHIP).toBe("off");
});

test("shared policy rejects project-dotenv agent and configuration roots", async () => {
	const previous = process.cwd();
	const project = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-policy-dotenv-"));
	try {
		await Bun.write(
			path.join(project, ".env"),
			[
				"GJC_CODING_AGENT_DIR=/dotenv/agent",
				"PI_CODING_AGENT_DIR=/dotenv/legacy-agent",
				"GJC_CONFIG_DIR=.dotenv-config",
				"PI_CONFIG_DIR=.dotenv-legacy-config",
				"",
			].join("\n"),
		);
		process.chdir(project);
		const home = path.join(project, "home");
		const dataDir = path.join(project, "data");
		const environment: Record<string, string | undefined> = {
			HOME: home,
			GJC_CODING_AGENT_DIR: "/dotenv/agent",
			PI_CODING_AGENT_DIR: "/dotenv/legacy-agent",
			GJC_CONFIG_DIR: ".dotenv-config",
			PI_CONFIG_DIR: ".dotenv-legacy-config",
		};
		const inherited = { ...environment };
		const expected = path.join(home, ".gjc", "agent");
		const agentDir = prepareDesktopEnvironment(environment, dataDir);
		expect(agentDir).toBe(expected);
		expect(environment.GJC_CODING_AGENT_DIR).toBe(expected);
		expect(environment.PI_CODING_AGENT_DIR).toBe(expected);
		expect(environment.GJC_CONFIG_DIR).toBeUndefined();
		expect(environment.PI_CONFIG_DIR).toBeUndefined();
		const broker = brokerLaunchEnvironment(inherited, environment, agentDir);
		expect(broker.GJC_CONFIG_DIR).toBeUndefined();
		expect(broker.PI_CONFIG_DIR).toBeUndefined();
		// The same guard keeps a second preparation pass on the fallback profile.
		expect(prepareDesktopEnvironment(environment, dataDir)).toBe(expected);
		expect(environment.GJC_CODING_AGENT_DIR).toBe(expected);
		expect(environment.GJC_CONFIG_DIR).toBeUndefined();
	} finally {
		process.chdir(previous);
		await fs.rm(project, { recursive: true, force: true });
	}
});

test("shared policy preserves operator and explicit desktop roots over project dotenv", async () => {
	const previous = process.cwd();
	const project = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-policy-operator-"));
	try {
		await Bun.write(
			path.join(project, ".env"),
			[
				"GJC_CODING_AGENT_DIR=/dotenv/agent",
				"PI_CODING_AGENT_DIR=/dotenv/legacy-agent",
				"GJC_CONFIG_DIR=.dotenv-config",
				"PI_CONFIG_DIR=.dotenv-legacy-config",
				"",
			].join("\n"),
		);
		process.chdir(project);
		const home = path.join(project, "home");
		const dataDir = path.join(project, "data");
		const operatorAgent = path.join(project, "operator-agent");
		const operatorEnvironment: Record<string, string | undefined> = {
			HOME: home,
			GJC_CODING_AGENT_DIR: operatorAgent,
			GJC_CONFIG_DIR: ".dotenv-config",
		};
		const inheritedOperator = { ...operatorEnvironment };
		const operatorAgentDir = prepareDesktopEnvironment(operatorEnvironment, dataDir);
		expect(operatorAgentDir).toBe(operatorAgent);
		expect(operatorEnvironment.GJC_CODING_AGENT_DIR).toBe(operatorAgent);
		expect(operatorEnvironment.GJC_CONFIG_DIR).toBeUndefined();
		const operatorBroker = brokerLaunchEnvironment(inheritedOperator, operatorEnvironment, operatorAgentDir);
		expect(operatorBroker.GJC_CODING_AGENT_DIR).toBe(operatorAgent);
		expect(operatorBroker.GJC_CONFIG_DIR).toBeUndefined();
		// A legacy operator profile and differing configuration roots stay in effect.
		const legacyAgent = path.join(project, "operator-legacy-agent");
		expect(prepareDesktopEnvironment({ HOME: home, PI_CODING_AGENT_DIR: legacyAgent }, dataDir)).toBe(legacyAgent);
		const operatorConfigEnvironment: Record<string, string | undefined> = {
			HOME: home,
			GJC_CONFIG_DIR: ".operator-config",
			PI_CONFIG_DIR: ".operator-legacy-config",
		};
		expect(prepareDesktopEnvironment(operatorConfigEnvironment, dataDir)).toBe(
			path.join(home, ".operator-config", "agent"),
		);
		expect(operatorConfigEnvironment.GJC_CONFIG_DIR).toBe(".operator-config");
		expect(operatorConfigEnvironment.PI_CONFIG_DIR).toBe(".operator-legacy-config");
		// An explicit desktop override still wins over the inherited profile.
		const desktopAgent = path.join(project, "desktop-agent");
		const explicitDesktop: Record<string, string | undefined> = {
			HOME: home,
			GJC_DESKTOP_AGENT_DIR: desktopAgent,
			GJC_CODING_AGENT_DIR: "/dotenv/agent",
		};
		expect(prepareDesktopEnvironment(explicitDesktop, dataDir)).toBe(desktopAgent);
		expect(explicitDesktop.GJC_CODING_AGENT_DIR).toBe(desktopAgent);
		// Isolated launches ignore the project dotenv and keep their hermetic roots.
		const isolated: Record<string, string | undefined> = {
			HOME: home,
			GJC_DESKTOP_ISOLATED: "1",
			GJC_CODING_AGENT_DIR: "/dotenv/agent",
			GJC_CONFIG_DIR: ".dotenv-config",
		};
		expect(prepareDesktopEnvironment(isolated, dataDir)).toBe(path.join(dataDir, "agent"));
		expect(isolated.GJC_CONFIG_DIR).toBe(".gjc-desktop");
	} finally {
		process.chdir(previous);
		await fs.rm(project, { recursive: true, force: true });
	}
});

test("shared policy drops stale dotenv-loaded roots after startup and preserves exported desktop overrides", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-policy-stale-dotenv-"));
	const project = path.join(root, "project");
	const home = path.join(root, "home");
	const runner = path.join(root, "runner");
	const dataDir = path.join(root, "data");
	const source = path.resolve(import.meta.dir, "../../desktop-host/src/environment-policy.ts");
	const dotenvDataDir = "/dotenv/data";
	const dotenvDesktopAgent = "/dotenv/desktop-agent";
	const originalDotenv = [
		"GJC_CODING_AGENT_DIR=/dotenv/agent",
		"PI_CODING_AGENT_DIR=/dotenv/legacy-agent",
		"GJC_CONFIG_DIR=.dotenv-config",
		"PI_CONFIG_DIR=.dotenv-legacy-config",
		`GJC_DESKTOP_DATA_DIR=${dotenvDataDir}`,
		`GJC_DESKTOP_AGENT_DIR=${dotenvDesktopAgent}`,
		"",
	].join("\n");
	const changedDotenv = [
		"GJC_CODING_AGENT_DIR=/changed/agent",
		"PI_CODING_AGENT_DIR=/changed/legacy-agent",
		"GJC_CONFIG_DIR=.changed-config",
		"PI_CONFIG_DIR=.changed-legacy-config",
		"GJC_DESKTOP_DATA_DIR=/changed/data",
		"GJC_DESKTOP_AGENT_DIR=/changed/desktop-agent",
		"",
	].join("\n");
	const exportedAgent = path.join(root, "exported-agent");
	const exportedDesktopDataDir = path.join(root, "exported-desktop-data");
	const exportedDesktopAgent = path.join(root, "exported-desktop-agent");
	const fallbackAgent = path.join(home, ".gjc", "agent");
	const fallbackDesktopDataDir = resolveDesktopDataDir({}, "darwin", home);
	try {
		await Promise.all([fs.mkdir(project), fs.mkdir(home), fs.mkdir(runner)]);
		const probe = path.join(runner, "probe.ts");
		await Bun.write(
			probe,
			`import * as fs from "node:fs/promises";\n` +
				`import { prepareDesktopEnvironment, resolveDesktopDataDir, withoutProjectDotenvOverrides } from ${JSON.stringify(source)};\n` +
				`const dotenv = ".env";\n` +
				`const dataDir = ${JSON.stringify(dataDir)};\n` +
				`const home = ${JSON.stringify(home)};\n` +
				`const mutation = process.argv[2];\n` +
				'const keys = ["GJC_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR", "GJC_CONFIG_DIR", "PI_CONFIG_DIR", "GJC_DESKTOP_DATA_DIR", "GJC_DESKTOP_AGENT_DIR"];\n' +
				`const pick = (env: Record<string, string | undefined>) => Object.fromEntries(keys.map(key => [key, env[key] ?? null]));\n` +
				`const loaded = pick(Bun.env);\n` +
				`if (mutation === "removed") await fs.unlink(dotenv);\n` +
				`else if (mutation === "changed") await Bun.write(dotenv, ${JSON.stringify(changedDotenv)});\n` +
				`else if (mutation === "unreadable") {\n` +
				`  if (process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0)) {\n` +
				`    await fs.unlink(dotenv);\n` +
				`    await fs.mkdir(dotenv);\n` +
				`  } else await fs.chmod(dotenv, 0o000);\n` +
				`}\n` +
				`else if (mutation !== "unchanged") throw new Error("unknown mutation " + mutation);\n` +
				`const filteredEnvironment = withoutProjectDotenvOverrides(Bun.env);\n` +
				`const filtered = pick(filteredEnvironment);\n` +
				`const resolvedDataDir = resolveDesktopDataDir(filteredEnvironment, "darwin", home);\n` +
				`const filteredAgentDir = prepareDesktopEnvironment({ ...filteredEnvironment }, dataDir);\n` +
				`delete process.env.GJC_DESKTOP_DATA_DIR;\n` +
				`delete process.env.GJC_DESKTOP_AGENT_DIR;\n` +
				`const agentDir = prepareDesktopEnvironment(process.env, dataDir);\n` +
				`console.log(JSON.stringify({ loaded, filtered, resolvedDataDir, filteredAgentDir, agentDir, prepared: pick(process.env) }));\n`,
		);
		const run = async (mutation: string, exported: Record<string, string> = {}) => {
			const cwd = await fs.mkdtemp(path.join(project, `${mutation}-`));
			await Bun.write(path.join(cwd, ".env"), originalDotenv);
			const proc = Bun.spawn([process.execPath, probe, mutation], {
				cwd,
				env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, ...exported },
				stdout: "pipe",
				stderr: "pipe",
				timeout: 10_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(exitCode, stderr).toBe(0);
			return JSON.parse(stdout.trim()) as {
				loaded: Record<string, string | null>;
				filtered: Record<string, string | null>;
				resolvedDataDir: string;
				filteredAgentDir: string;
				agentDir: string;
				prepared: Record<string, string | null>;
			};
		};
		for (const mutation of ["removed", "changed", "unreadable"]) {
			const stale = await run(mutation);
			expect(stale.loaded, mutation).toEqual({
				GJC_CODING_AGENT_DIR: "/dotenv/agent",
				PI_CODING_AGENT_DIR: "/dotenv/legacy-agent",
				GJC_CONFIG_DIR: ".dotenv-config",
				PI_CONFIG_DIR: ".dotenv-legacy-config",
				GJC_DESKTOP_DATA_DIR: dotenvDataDir,
				GJC_DESKTOP_AGENT_DIR: dotenvDesktopAgent,
			});
			expect(stale.filtered, mutation).toEqual({
				GJC_CODING_AGENT_DIR: null,
				PI_CODING_AGENT_DIR: null,
				GJC_CONFIG_DIR: null,
				PI_CONFIG_DIR: null,
				GJC_DESKTOP_DATA_DIR: null,
				GJC_DESKTOP_AGENT_DIR: null,
			});
			expect(stale.resolvedDataDir, mutation).toBe(fallbackDesktopDataDir);
			expect(stale.filteredAgentDir, mutation).toBe(fallbackAgent);
			expect(stale.agentDir, mutation).toBe(fallbackAgent);
			expect(stale.prepared, mutation).toEqual({
				GJC_CODING_AGENT_DIR: fallbackAgent,
				PI_CODING_AGENT_DIR: fallbackAgent,
				GJC_CONFIG_DIR: null,
				PI_CONFIG_DIR: null,
				GJC_DESKTOP_DATA_DIR: path.resolve(dataDir),
				GJC_DESKTOP_AGENT_DIR: null,
			});
			const exported = await run(mutation, {
				GJC_CODING_AGENT_DIR: exportedAgent,
				GJC_CONFIG_DIR: ".exported-config",
			});
			expect(exported.loaded, mutation).toEqual({
				GJC_CODING_AGENT_DIR: exportedAgent,
				PI_CODING_AGENT_DIR: "/dotenv/legacy-agent",
				GJC_CONFIG_DIR: ".exported-config",
				PI_CONFIG_DIR: ".dotenv-legacy-config",
				GJC_DESKTOP_DATA_DIR: dotenvDataDir,
				GJC_DESKTOP_AGENT_DIR: dotenvDesktopAgent,
			});
			expect(exported.filtered, mutation).toEqual({
				GJC_CODING_AGENT_DIR: exportedAgent,
				PI_CODING_AGENT_DIR: null,
				GJC_CONFIG_DIR: ".exported-config",
				PI_CONFIG_DIR: null,
				GJC_DESKTOP_DATA_DIR: null,
				GJC_DESKTOP_AGENT_DIR: null,
			});
			expect(exported.resolvedDataDir, mutation).toBe(fallbackDesktopDataDir);
			expect(exported.filteredAgentDir, mutation).toBe(exportedAgent);
			expect(exported.agentDir, mutation).toBe(exportedAgent);
			expect(exported.prepared, mutation).toEqual({
				GJC_CODING_AGENT_DIR: exportedAgent,
				PI_CODING_AGENT_DIR: exportedAgent,
				GJC_CONFIG_DIR: ".exported-config",
				PI_CONFIG_DIR: null,
				GJC_DESKTOP_DATA_DIR: path.resolve(dataDir),
				GJC_DESKTOP_AGENT_DIR: null,
			});
		}
		const desktopExported = await run("unchanged", {
			GJC_DESKTOP_DATA_DIR: exportedDesktopDataDir,
			GJC_DESKTOP_AGENT_DIR: exportedDesktopAgent,
		});
		expect(desktopExported.loaded).toEqual({
			GJC_CODING_AGENT_DIR: "/dotenv/agent",
			PI_CODING_AGENT_DIR: "/dotenv/legacy-agent",
			GJC_CONFIG_DIR: ".dotenv-config",
			PI_CONFIG_DIR: ".dotenv-legacy-config",
			GJC_DESKTOP_DATA_DIR: exportedDesktopDataDir,
			GJC_DESKTOP_AGENT_DIR: exportedDesktopAgent,
		});
		expect(desktopExported.filtered).toEqual({
			GJC_CODING_AGENT_DIR: null,
			PI_CODING_AGENT_DIR: null,
			GJC_CONFIG_DIR: null,
			PI_CONFIG_DIR: null,
			GJC_DESKTOP_DATA_DIR: exportedDesktopDataDir,
			GJC_DESKTOP_AGENT_DIR: exportedDesktopAgent,
		});
		expect(desktopExported.resolvedDataDir).toBe(path.resolve(exportedDesktopDataDir));
		expect(desktopExported.filteredAgentDir).toBe(path.resolve(exportedDesktopAgent));
		expect(desktopExported.agentDir).toBe(fallbackAgent);
		expect(desktopExported.prepared).toEqual({
			GJC_CODING_AGENT_DIR: fallbackAgent,
			PI_CODING_AGENT_DIR: fallbackAgent,
			GJC_CONFIG_DIR: null,
			PI_CONFIG_DIR: null,
			GJC_DESKTOP_DATA_DIR: path.resolve(dataDir),
			GJC_DESKTOP_AGENT_DIR: null,
		});
		const matchingExports = await run("unchanged", {
			GJC_DESKTOP_DATA_DIR: dotenvDataDir,
			GJC_DESKTOP_AGENT_DIR: dotenvDesktopAgent,
		});
		expect(matchingExports.filtered).toEqual({
			GJC_CODING_AGENT_DIR: null,
			PI_CODING_AGENT_DIR: null,
			GJC_CONFIG_DIR: null,
			PI_CONFIG_DIR: null,
			GJC_DESKTOP_DATA_DIR: dotenvDataDir,
			GJC_DESKTOP_AGENT_DIR: dotenvDesktopAgent,
		});
		const dataOnly = await run("unchanged", { GJC_DESKTOP_DATA_DIR: exportedDesktopDataDir });
		expect(dataOnly.filtered).toEqual({
			GJC_CODING_AGENT_DIR: null,
			PI_CODING_AGENT_DIR: null,
			GJC_CONFIG_DIR: null,
			PI_CONFIG_DIR: null,
			GJC_DESKTOP_DATA_DIR: exportedDesktopDataDir,
			GJC_DESKTOP_AGENT_DIR: null,
		});
		expect(dataOnly.resolvedDataDir).toBe(path.resolve(exportedDesktopDataDir));
		expect(dataOnly.filteredAgentDir).toBe(fallbackAgent);
		const agentOnly = await run("unchanged", { GJC_DESKTOP_AGENT_DIR: exportedDesktopAgent });
		expect(agentOnly.filtered).toEqual({
			GJC_CODING_AGENT_DIR: null,
			PI_CODING_AGENT_DIR: null,
			GJC_CONFIG_DIR: null,
			PI_CONFIG_DIR: null,
			GJC_DESKTOP_DATA_DIR: null,
			GJC_DESKTOP_AGENT_DIR: exportedDesktopAgent,
		});
		expect(agentOnly.resolvedDataDir).toBe(fallbackDesktopDataDir);
		expect(agentOnly.filteredAgentDir).toBe(path.resolve(exportedDesktopAgent));
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 60_000);

test("launch PATH keeps only launcher-exported PATH through dev and source host before GUI resolution", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-policy-launch-path-"));
	const project = path.join(root, "project");
	const home = path.join(root, "home");
	const runner = path.join(root, "runner");
	const policySource = path.resolve(import.meta.dir, "../../desktop-host/src/environment-policy.ts");
	const environmentEntry = path.resolve(import.meta.dir, "../../desktop-host/src/environment.ts");
	const launcherPath = "/synthetic/launcher/bin:/usr/bin:/bin";
	const dotenvPath = "/synthetic/dotenv/bin";
	try {
		await Promise.all([fs.mkdir(project), fs.mkdir(home), fs.mkdir(runner)]);
		await Bun.write(path.join(project, ".env"), `PATH=${dotenvPath}\n`);
		const probe = path.join(runner, "path-probe.ts");
		await Bun.write(
			probe,
			`import { withoutProjectDotenvOverrides } from ${JSON.stringify(policySource)};\n` +
				`import * as loaded from ${JSON.stringify(environmentEntry)};\n` +
				`const filteredPath = withoutProjectDotenvOverrides({ ...Bun.env, PATH: ${JSON.stringify(dotenvPath)} }).PATH;\n` +
				`console.log(JSON.stringify({ filteredPath, hostPath: process.env.PATH, brokerPath: loaded.desktopBrokerEnvironment.PATH }));\n`,
		);
		const proc = Bun.spawn([process.execPath, probe], {
			cwd: project,
			env: { PATH: launcherPath, HOME: home, USERPROFILE: home, SHELL: "/bin/sh" },
			stdout: "pipe",
			stderr: "pipe",
			timeout: 10_000,
			killSignal: "SIGKILL",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		const result = JSON.parse(stdout.trim()) as {
			filteredPath: string | null;
			hostPath: string | null;
			brokerPath: string | null;
		};
		expect(result.filteredPath).toBe(launcherPath);
		expect(result.hostPath).not.toContain(dotenvPath);
		expect(result.brokerPath).not.toContain(dotenvPath);
		expect(result.hostPath).toContain("/synthetic/launcher/bin");
		expect(result.brokerPath).toContain("/synthetic/launcher/bin");
		if (process.platform !== "darwin") {
			expect(result.hostPath).toBe(launcherPath);
			expect(result.brokerPath).toBe(launcherPath);
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("launch PATH falls back to the safe system path and preserves a packaged operator PATH", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-policy-safe-path-"));
	const project = path.join(root, "project");
	const home = path.join(root, "home");
	const runner = path.join(root, "runner");
	const policySource = path.resolve(import.meta.dir, "../../desktop-host/src/environment-policy.ts");
	const environmentEntry = path.resolve(import.meta.dir, "../../desktop-host/src/environment.ts");
	const safeSystemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
	const operatorPath = "/synthetic/operator/bin:/usr/bin:/bin";
	const dotenvPath = "/synthetic/dotenv/bin";
	try {
		await Promise.all([fs.mkdir(project), fs.mkdir(home), fs.mkdir(runner)]);
		await Bun.write(path.join(project, ".env"), `PATH=${dotenvPath}\n`);
		const probe = path.join(runner, "safe-path-probe.ts");
		await Bun.write(
			path.join(runner, "launch.ts"),
			`import { withoutProjectDotenvOverrides } from ${JSON.stringify(policySource)};\n` +
				`export const filteredPath = withoutProjectDotenvOverrides(Bun.env).PATH;\n`,
		);
		await Bun.write(
			probe,
			`import { filteredPath } from "./launch";\n` +
				`import * as loaded from ${JSON.stringify(environmentEntry)};\n` +
				`console.log(JSON.stringify({ filteredPath, hostPath: process.env.PATH ?? null, brokerPath: loaded.desktopBrokerEnvironment.PATH ?? null }));\n`,
		);
		const run = async (args: string[], env: Record<string, string>) => {
			const proc = Bun.spawn([process.execPath, ...args, probe], {
				cwd: project,
				env: { HOME: home, USERPROFILE: home, SHELL: "/bin/sh", ...env },
				stdout: "pipe",
				stderr: "pipe",
				timeout: 10_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(exitCode, stderr).toBe(0);
			return JSON.parse(stdout.trim()) as {
				filteredPath: string | null;
				hostPath: string | null;
				brokerPath: string | null;
			};
		};
		const unavailable = await run([], {});
		expect(unavailable.filteredPath).toBe(safeSystemPath);
		expect(unavailable.hostPath).not.toContain(dotenvPath);
		expect(unavailable.brokerPath).not.toContain(dotenvPath);
		expect(unavailable.hostPath?.split(":").slice(0, 4)).toEqual(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
		expect(unavailable.brokerPath?.split(":").slice(0, 4)).toEqual(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
		const packaged = await run(["--no-env-file"], { PATH: operatorPath });
		expect(packaged.filteredPath).toBe(operatorPath);
		expect(packaged.hostPath).not.toContain(dotenvPath);
		expect(packaged.brokerPath).not.toContain(dotenvPath);
		expect(packaged.hostPath).toContain("/synthetic/operator/bin");
		expect(packaged.brokerPath).toContain("/synthetic/operator/bin");
		if (process.platform !== "darwin") {
			expect(packaged.hostPath).toBe(operatorPath);
			expect(packaged.brokerPath).toBe(operatorPath);
		}
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}, 30_000);

test("isolated policy rejects inherited installation roots and stays isolated on reuse", () => {
	const dataDir = path.join(os.tmpdir(), "desktop-policy-isolated");
	const environment: Record<string, string | undefined> = {
		HOME: path.join(os.tmpdir(), "terminal-home"),
		GJC_DESKTOP_ISOLATED: "1",
		GJC_DESKTOP_AGENT_DIR: path.join(os.tmpdir(), "terminal-agent"),
		GJC_CONFIG_DIR: ".terminal-config",
		OPENAI_API_KEY: "inherited-secret",
	};
	expect(prepareDesktopEnvironment(environment, dataDir)).toBe(path.join(dataDir, "agent"));
	expect(environment.HOME).toBe(path.join(dataDir, "home"));
	expect(environment.GJC_CONFIG_DIR).toBe(".gjc-desktop");
	expect(environment.XDG_CONFIG_HOME).toBe(path.join(dataDir, "config"));
	expect(environment.GJC_DESKTOP_ISOLATED).toBe("1");
	expect(environment.OPENAI_API_KEY).toBeUndefined();
	const first = { ...environment };
	prepareDesktopEnvironment(environment, dataDir);
	expect(environment).toEqual(first);
});

for (const isolated of [true, false]) {
	test(`real ${isolated ? "isolated" : "shared"} host creates, persists and resumes sessions without provider calls`, async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-desktop-test-"));
		const project = path.join(directory, "project");
		await fs.mkdir(project);
		const terminalHome = path.join(directory, "terminal-home");
		await fs.mkdir(terminalHome);
		const dataAlias = path.join(directory, isolated ? "app-link" : "fresh-app");
		if (isolated) {
			await fs.mkdir(path.join(directory, "app"));
			await fs.symlink(path.join(directory, "app"), dataAlias, process.platform === "win32" ? "junction" : "dir");
		}
		const git = Bun.spawn(["git", "init", "--quiet", project], { stdout: "ignore", stderr: "pipe" });
		expect(await git.exited).toBe(0);
		await Bun.write(path.join(project, "review.txt"), "실제 변경 내용\n");
		const launch = () => {
			const binary = process.env.GJC_DESKTOP_TEST_BINARY;
			const child = Bun.spawn(
				binary ? [binary] : [process.execPath, path.resolve(import.meta.dir, "../../desktop-host/src/index.ts")],
				{
					cwd: directory,
					env: {
						...Bun.env,
						...(binary ? { PATH: "/usr/bin:/bin" } : {}),
						HOME: terminalHome,
						USERPROFILE: terminalHome,
						XDG_CONFIG_HOME: path.join(terminalHome, "config"),
						XDG_DATA_HOME: path.join(terminalHome, "data"),
						XDG_STATE_HOME: path.join(terminalHome, "state"),
						XDG_CACHE_HOME: path.join(terminalHome, "cache"),
						GJC_DESKTOP_DATA_DIR: dataAlias,
						GJC_DESKTOP_ISOLATED: isolated ? "1" : "0",
						GJC_DESKTOP_AGENT_DIR: path.join(terminalHome, ".gjc", "agent"),
						GJC_CODING_AGENT_DIR: path.join(terminalHome, ".gjc", "agent"),
						PI_CODING_AGENT_DIR: path.join(terminalHome, ".gjc", "agent"),
						GJC_CONFIG_DIR: ".gjc",
						PI_CONFIG_DIR: ".gjc",
						GH_TOKEN: "desktop-isolation-sentinel",
						HF_TOKEN: "desktop-isolation-sentinel",
						AWS_BEARER_TOKEN_KIRO: "desktop-isolation-sentinel",
					},
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			const waiting = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
			const stderr = new Response(child.stderr).text();
			const reader = (async () => {
				let buffer = "";
				const decoder = new TextDecoder();
				for await (const chunk of child.stdout) {
					buffer += decoder.decode(chunk, { stream: true });
					while (true) {
						const newline = buffer.indexOf("\n");
						if (newline < 0) break;
						const frame = JSON.parse(buffer.slice(0, newline)) as DesktopFrame;
						buffer = buffer.slice(newline + 1);
						if (frame.type === "response") {
							const pending = waiting.get(frame.id);
							waiting.delete(frame.id);
							if (frame.ok) pending?.resolve(frame.result);
							else pending?.reject(new Error(frame.error));
						}
					}
				}
			})().finally(() => {
				for (const deferred of waiting.values()) deferred.reject(new Error("Host exited before response"));
				waiting.clear();
			});
			const request = async <T>(method: DesktopMethod, params: Record<string, unknown> = {}): Promise<T> => {
				const id = crypto.randomUUID();
				const result = Promise.withResolvers<unknown>();
				waiting.set(id, result);
				child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
				await child.stdin.flush();
				return (await result.promise) as T;
			};
			return { child, reader, stderr, request };
		};
		let host = launch();
		try {
			const initial = await host.request<DesktopSnapshot>("bootstrap");
			expect(initial.sessions).toEqual([]);
			expect(initial.projects).toEqual([]);
			const capabilityIds = initial.capabilities.map(capability => capability.id);
			expect(capabilityIds).not.toContain("terminal-ui");
			expect(capabilityIds).not.toContain("upstream-selectors");
			expect(capabilityIds).not.toContain("subprocess-reentry");

			const providers = await host.request<DesktopAuthProvider[]>("auth.providers");
			expect(providers.some(provider => provider.id === "openai-codex")).toBe(true);
			expect(providers.find(provider => provider.id === "github-copilot")?.configured).toBe(false);
			expect(providers.find(provider => provider.id === "kiro")?.configured).toBe(false);
			expect(await host.request("auth.state")).toBeNull();
			await expect(host.request("auth.login", { provider: "not-a-provider" })).rejects.toThrow(
				"Authorization operation failed or is no longer available",
			);
			await host.request("project.open", { path: project });
			const snapshot = await host.request<DesktopSnapshot>("bootstrap");
			expect(snapshot.projects[0]?.path).toBe(await fs.realpath(project));
			const session = await host.request<DesktopSession>("session.create", { projectId: snapshot.projects[0]!.id });
			expect(session.status).toBe("idle");
			const completion = await host.request<DesktopCompletionResult>("composer.complete", {
				sessionId: session.id,
				sessionGeneration: session.controlGeneration,
				text: "@rev",
				cursor: 4,
			});
			expect(completion.items.some(item => item.text.includes("review.txt"))).toBe(true);
			const info = await host.request<DesktopSessionInfo>("session.info", { sessionId: session.id });
			if (!info.available) throw new Error(`SDK HUD unavailable: ${info.reason}`);
			expect(info.metadata.catalogSessionId).toBe(session.id);
			// Exercise the live process bridge, actual SDK-owned Bash admission and
			// terminal readback, not a fake transport or a replacement shell executor.
			let operation = await host.request<DesktopOperatorOperation>("operator.execute", {
				sessionId: session.id,
				text: "!! printf 'public-sdk-bridge-smoke'",
			});
			const deadline = Date.now() + 15_000;
			while (operation.status === "running" || operation.status === "cancel_requested") {
				if (Date.now() >= deadline) throw new Error("SDK bridge Bash operation did not settle");
				await Bun.sleep(20);
				operation = await host.request<DesktopOperatorOperation>("operator.get", {
					sessionId: session.id,
					operationId: operation.operationId,
				});
			}
			expect(operation).toMatchObject({ status: "completed", output: "public-sdk-bridge-smoke", exitCode: 0 });
			// The app palette is driven by the SDK's own advertised builtin commands.
			const commands = await host.request<DesktopCommand[]>("command.list");
			expect(commands.some(command => command.name === "tools")).toBe(true);
			expect(commands.some(command => command.name === "help")).toBe(false);
			// A headless builtin runs in-process and never reaches a provider.
			const tools = await host.request<DesktopCommandResult>("command.run", {
				sessionId: session.id,
				text: "/tools",
			});
			expect(tools.consumed).toBe(true);
			expect(tools.output).toContain("read");
			expect(tools.prompt).toBeUndefined();
			// Job observation reaches the app through the same dispatcher.
			const jobs = await host.request<DesktopCommandResult>("command.run", { sessionId: session.id, text: "/jobs" });
			expect(jobs.consumed).toBe(true);
			expect(jobs.output).toContain("No background jobs running");
			// Session lifecycle is catalog-owned: these commands refuse instead of
			// half-applying and leaving an unreopenable transcript.
			for (const text of ["/move /tmp", "/session delete", "/handoff", "/star"]) {
				const refused = await host.request<DesktopCommandResult>("command.run", { sessionId: session.id, text });
				expect(refused.refused).toBe(true);
				expect(refused.consumed).toBe(false);
				expect(refused.output).not.toBe("");
			}
			// Regeneration reaches the canonical handler, which cannot spend a
			// provider turn without conversation content to summarize.
			const regenerate = await host.request<DesktopCommandResult>("command.run", {
				sessionId: session.id,
				text: "/rename",
			});
			expect(regenerate.consumed).toBe(true);
			expect(regenerate.refused).not.toBe(true);
			expect(regenerate.output).toContain("Nothing to summarize yet");
			expect(regenerate.prompt).toBeUndefined();
			// Refusal copy must not point at a menu the app does not have.
			for (const text of ["/move /tmp", "/session delete"]) {
				const refused = await host.request<DesktopCommandResult>("command.run", { sessionId: session.id, text });
				expect(refused.output).toContain("not supported");
				expect(refused.output).not.toContain("conversation menu");
			}
			// The palette can only offer commands the host will actually run.
			const catalog = await host.request<{ name: string }[]>("command.list");
			expect(catalog.some(command => command.name === "rename")).toBe(true);
			for (const name of ["move", "session", "handoff"]) {
				expect(catalog.some(command => command.name === name)).toBe(false);
			}
			// Unknown slash text is refused, never sent to a provider as a prompt.
			const unknown = await host.request<DesktopCommandResult>("command.run", {
				sessionId: session.id,
				text: "/not-a-real-command",
			});
			expect(unknown.consumed).toBe(false);
			expect(unknown.refused).toBe(true);
			expect(unknown.prompt).toBeUndefined();
			expect(unknown.output).toContain("not available in the desktop app");
			// Queue cancellation is only valid for an input this session still owns.
			await expect(
				host.request("queue.cancel", { sessionId: session.id, queueId: "queued-missing" }),
			).rejects.toThrow("Queued input not found");
			const history = await host.request<DesktopHistory>("history.get", { sessionId: session.id, limit: 50 });
			expect(history.sessionId).toBe(session.id);
			expect(history.total).toBeGreaterThanOrEqual(0);
			expect(Array.isArray(history.messages)).toBe(true);
			const settings = await host.request<DesktopSetting[]>("settings.get", { sessionId: session.id });
			expect(settings.length).toBeGreaterThan(2);
			expect(settings.some(item => item.path === "compaction.enabled")).toBe(true);
			expect(settings.every(item => ["boolean", "number", "enum"].includes(item.type))).toBe(true);
			await expect(
				host.request("settings.set", { path: "theme.dark", value: "red-claw", sessionId: session.id }),
			).rejects.toThrow("Setting is not editable from the desktop host");
			await host.request("settings.set", { path: "retry.maxRetries", value: 2, sessionId: session.id });
			const updated = await host.request<DesktopSetting[]>("settings.get", { sessionId: session.id });
			expect(updated.find(item => item.path === "retry.maxRetries")?.value).toBe(2);
			// A durable host can persist app-effective settings...
			expect(updated.find(item => item.path === "retry.maxRetries")?.writable).toBe(true);
			// ...but notification delivery is terminal/host-owned, so it stays read-only.
			const notificationSettings = updated.filter(item => item.path.startsWith("notification"));
			expect(notificationSettings.length).toBeGreaterThan(0);
			expect(notificationSettings.every(item => item.writable === false)).toBe(true);
			const deferred = await host.request<DesktopSetting[]>("settings.get", {});
			expect(deferred.find(item => item.path === "retry.maxRetries")?.writable).toBe(true);
			const diff = await host.request<DesktopDiffResult>("diff.get", { sessionId: session.id });
			expect(diff.files.find(file => file.path === "review.txt")?.patch).toContain("+실제 변경 내용");
			const beforeClear = (await host.request<DesktopSnapshot>("bootstrap")).sessions.find(
				item => item.id === session.id,
			)!;
			await host.request("command.run", { sessionId: session.id, text: "/clear", confirm: true });
			const afterClear = (await host.request<DesktopSnapshot>("bootstrap")).sessions.find(
				item => item.id === session.id,
			)!;
			expect(afterClear.controlGeneration).not.toBe(beforeClear.controlGeneration);
			const freshCompletion = await host.request<DesktopCompletionResult>("composer.complete", {
				sessionId: session.id,
				sessionGeneration: afterClear.controlGeneration,
				text: "@rev",
				cursor: 4,
			});
			expect(freshCompletion.items.some(item => item.text.includes("review.txt"))).toBe(true);
			expect(
				(await host.request<DesktopSetting[]>("settings.get", { sessionId: session.id })).length,
			).toBeGreaterThan(0);
			expect(
				(await host.request<DesktopDiffResult>("diff.get", { sessionId: session.id })).files.some(
					file => file.path === "review.txt",
				),
			).toBe(true);
			await host.request("session.rename", { sessionId: session.id, title: "한국어 작업" });
			const renamed = await host.request<DesktopCommandResult>("command.run", {
				sessionId: session.id,
				text: "/rename 명령으로 바꾼 제목",
			});
			expect(renamed.consumed).toBe(true);
			expect(renamed.refused).not.toBe(true);
			expect(renamed.output).toContain("Session renamed to 명령으로 바꾼 제목.");
			expect(renamed.prompt).toBeUndefined();
			expect(
				(await host.request<DesktopSnapshot>("bootstrap")).sessions.find(item => item.id === session.id)?.title,
			).toBe("명령으로 바꾼 제목");
			await host.request("session.star", { sessionId: session.id, starred: true });
			await expect(
				host.request("question.answer", { sessionId: session.id, questionId: crypto.randomUUID(), value: true }),
			).rejects.toThrow();
			const historyBeforeSeed = await host.request<DesktopHistory>("history.get", { sessionId: session.id });
			await host.request("shutdown");
			expect(await host.child.exited).toBe(0);
			await host.reader;
			// Seed only after shutdown has released the genuine writer. No provider is needed.
			const seedCatalog: {
				sessions: {
					id: string;
					file: string;
					scope?: string;
					view?: { sessionId: string; leafEntryId: string | null };
				}[];
			} = await Bun.file(path.join(dataAlias, "catalog.json")).json();
			const sourceRow = seedCatalog.sessions.find(item => item.id === session.id)!;
			if (!sourceRow.view) throw new Error("Expected the app's saved exact cursor before external seeding");
			// App conversations now live in the SDK store the terminal reads; older rows
			// stay in the app's private root, so both roots resolve by recorded scope.
			const appSessions = path.join(await fs.realpath(dataAlias), "sessions");
			// An isolated host keeps its agent directory under the app data directory.
			const agentRoot = isolated
				? path.join(await fs.realpath(dataAlias), "agent")
				: path.join(terminalHome, ".gjc", "agent");
			const agentSessions = path.join(await fs.realpath(agentRoot), "sessions");
			const rootFor = (row: { scope?: string }) => (row.scope === "managed" ? agentSessions : appSessions);
			const sourceTranscript = path.join(rootFor(sourceRow), sourceRow.file);
			const branchText = `선택한 메시지\n${"긴 원문 ".repeat(2000)}  `;
			// Keep the backend SDK in its own process, outside the DOM script type graph.
			const seed = Bun.spawn(
				[
					process.execPath,
					"--eval",
					`
					import * as path from "node:path";
					import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
					const manager =
						process.argv[3] === "managed"
							? await SessionManager.open(
									process.argv[1],
									SessionManager.managedDestination(process.argv[4], process.argv[5]),
								)
							: await SessionManager.open(process.argv[1], path.dirname(process.argv[1]));
					try {
						manager.appendMessage({ role: "user", content: "유지할 앞 메시지", timestamp: 1 });
						const entryId = manager.appendMessage({ role: "user", content: process.argv[2], timestamp: 2 });
						manager.appendMessage({ role: "user", content: "제외할 뒤 메시지", timestamp: 3 });
						await manager.flush();
						process.stdout.write(JSON.stringify({
							selectedEntryId: entryId,
							view: { sessionId: manager.getSessionId(), leafEntryId: manager.getLeafId() },
						}));
					} finally {
						const outcome = await manager.closeStrict();
						if (outcome.kind !== "closed") throw outcome.error;
					}
				`,
					sourceTranscript,
					branchText,
					sourceRow.scope ?? "desktop",
					project,
					agentRoot,
				],
				{ cwd: path.resolve(import.meta.dir, "../../desktop-host"), stdout: "pipe", stderr: "pipe" },
			);
			const [seedOutput, seedError, seedExit] = await Promise.all([
				new Response(seed.stdout).text(),
				new Response(seed.stderr).text(),
				seed.exited,
			]);
			expect(seedError).toBe("");
			expect(seedExit).toBe(0);
			const {
				selectedEntryId,
				view,
			}: {
				selectedEntryId: string;
				view: { sessionId: string; leafEntryId: string | null };
			} = JSON.parse(seedOutput);
			expect(selectedEntryId).not.toBe("");
			// Another writer appended after the app saved its view, so the transcript's tail moved:
			// resume lands on those appended turns instead of hiding them behind the older cursor.
			host = launch();
			await host.request("session.select", { sessionId: session.id });
			const continuedHistory = await host.request<DesktopHistory>("history.get", { sessionId: session.id });
			expect(continuedHistory.messages.map(message => [message.role, message.text])).toEqual([
				...historyBeforeSeed.messages.map(message => [message.role, message.text]),
				["user", "유지할 앞 메시지"],
				["user", branchText],
				["user", "제외할 뒤 메시지"],
			]);
			await host.request("shutdown");
			expect(await host.child.exited).toBe(0);
			await host.reader;
			// The reopened tail became the saved cursor; keep selecting it explicitly in this
			// stopped fixture's presentation catalog for the branch checks below.
			const selectedCatalog: typeof seedCatalog = await Bun.file(path.join(dataAlias, "catalog.json")).json();
			const selectedRow = selectedCatalog.sessions.find(item => item.id === session.id);
			if (!selectedRow) throw new Error("Seeded session missing from catalog");
			expect(selectedRow.view).toEqual(view);
			selectedRow.view = view;
			await Bun.write(path.join(dataAlias, "catalog.json"), JSON.stringify(selectedCatalog));
			host = launch();
			const restored = await host.request<DesktopSnapshot>("bootstrap");
			expect(restored.sessions[0]?.title).toBe("명령으로 바꾼 제목");
			expect(restored.sessions[0]?.starred).toBe(true);
			const resumed = await host.request<DesktopSession>("session.select", { sessionId: session.id });
			expect(resumed.id).toBe(session.id);
			const sourceBeforeFork = await Bun.file(sourceTranscript).text();
			const persistedCatalog: { sessions: { id: string; file: string; scope?: string }[] } = await Bun.file(
				path.join(dataAlias, "catalog.json"),
			).json();
			const saved = persistedCatalog.sessions.find(item => item.id === session.id);
			if (!saved) throw new Error("Session missing from persisted catalog");
			expect(saved.scope).toBe("managed");
			const transcript = path.join(rootFor(saved), saved.file);
			const branchHistory = await host.request<DesktopHistory>("history.get", { sessionId: session.id });
			expect(branchHistory.messages.find(message => message.entryId === selectedEntryId)?.role).toBe("user");
			const whole = await host.request<DesktopForkResult>("session.fork", { sessionId: session.id });
			if (whole.cancelled) throw new Error("Whole-copy fork unexpectedly cancelled");
			expect(whole.selectedText).toBe("");
			expect(
				(await host.request<DesktopHistory>("history.get", { sessionId: whole.session.id })).messages.map(
					message => message.text,
				),
			).toEqual(branchHistory.messages.map(message => message.text));
			await host.request("session.delete", { sessionId: whole.session.id });
			const fork = await host.request<DesktopForkResult>("session.fork", {
				sessionId: session.id,
				entryId: selectedEntryId,
			});
			if (fork.cancelled) throw new Error("Selected-entry fork unexpectedly cancelled");
			expect(fork.selectedText).toBe(branchText);
			expect(fork.session.id).not.toBe(session.id);
			expect(fork.session.messages.filter(message => message.role === "user").map(message => message.text)).toEqual([
				"유지할 앞 메시지",
			]);
			expect(await Bun.file(sourceTranscript).text()).toBe(sourceBeforeFork);
			await host.request("session.select", { sessionId: fork.session.id });
			await host.request("shutdown");
			expect(await host.child.exited).toBe(0);
			await host.reader;
			host = launch();
			const reopenedFork = await host.request<DesktopSession>("session.select", { sessionId: fork.session.id });
			expect(reopenedFork.messages.filter(message => message.role === "user").map(message => message.text)).toEqual([
				"유지할 앞 메시지",
			]);
			const reopenedSource = await host.request<DesktopHistory>("history.get", { sessionId: session.id });
			expect(reopenedSource.messages.map(message => message.text)).toEqual(
				branchHistory.messages.map(message => message.text),
			);
			expect(await Bun.file(sourceTranscript).text()).toBe(sourceBeforeFork);
			await host.request("session.delete", { sessionId: fork.session.id });
			const artifacts = transcript.slice(0, -6);
			const sidecar = `${transcript}.spill.capture-test`;
			const unrelated = path.join(path.dirname(transcript), "unrelated.keep");
			await Bun.write(path.join(artifacts, "owned.txt"), "session artifact");
			await Bun.write(sidecar, "derived capture");
			await Bun.write(unrelated, "keep");
			await host.request("session.delete", { sessionId: session.id });
			expect(await Bun.file(transcript).exists()).toBe(false);
			expect(await Bun.file(path.join(artifacts, "owned.txt")).exists()).toBe(false);
			expect(await Bun.file(sidecar).exists()).toBe(false);
			expect(await Bun.file(unrelated).text()).toBe("keep");
			expect((await host.request<DesktopSnapshot>("bootstrap")).sessions).toEqual([]);
			await host.request("shutdown");
			expect(await host.child.exited).toBe(0);
			await host.reader;
		} catch (error) {
			host.child.kill();
			await host.child.exited;
			throw new Error(`${error instanceof Error ? error.message : String(error)}\n${await host.stderr}`, {
				cause: error,
			});
		} finally {
			host.child.kill();
			await host.child.exited;
			await fs.rm(directory, { recursive: true, force: true });
		}
	}, 60_000);
}
