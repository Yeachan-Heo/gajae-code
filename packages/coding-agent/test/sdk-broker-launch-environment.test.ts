/**
 * A process that sanitizes its own environment (an application embedding the SDK) names the
 * environment a broker it launches starts from.
 */
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@gajae-code/utils";
import { projectEnvLaunchProvenanceMatches, withoutProjectEnv } from "@gajae-code/utils/shell-config";
import { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } from "../src/sdk/broker/ensure";
import {
	resolveSdkInternalSpawnCommandForTest,
	type SdkInternalRuntimeDescriptorTestOptions,
	type SdkInternalSpawnCommand,
} from "../src/sdk/broker/runtime";

const command: SdkInternalSpawnCommand = {
	kind: "compiled",
	file: "gjc",
	args: ["sdk", "broker-internal"],
	env: { OWN_PROCESS_ONLY: "1" },
};

afterEach(() => {
	setBrokerLaunchEnvironment(undefined);
});

test("an embedding application's startup snapshot includes mode layers when NODE_ENV is removed before first SDK import", async () => {
	if (process.platform === "win32") return;
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-prod-"));
	const hostCwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-host-"));
	try {
		const hook = path.join(cwd, "project-hook.sh");
		const marker = path.join(cwd, "hook-sourced");
		await Bun.write(hook, `echo sourced > ${JSON.stringify(marker)}\n`);
		await Bun.write(path.join(cwd, ".env.production"), `BASH_ENV=${hook}\n`);
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const script = `
			const snapshot = { ...process.env };
			delete process.env.NODE_ENV;
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			setBrokerLaunchEnvironment(snapshot);
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			Bun.spawnSync(["bash", "-c", "true"], { cwd: ${JSON.stringify(hostCwd)}, env: broker });
			const sourced = await Bun.file(${JSON.stringify(marker)}).exists();
			process.stdout.write(
				JSON.stringify([snapshot.NODE_ENV, snapshot.BASH_ENV, broker.BASH_ENV ?? null, sourced]),
			);
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: { HOME: cwd, PATH: process.env.PATH, NODE_ENV: "production" },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual(["production", hook, null, false]);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
		await fs.rm(hostCwd, { recursive: true, force: true });
	}
});

test("an embedding application's startup snapshot filters project values after their dotenv source changes or disappears", async () => {
	if (process.platform === "win32") return;
	for (const mutation of ["change", "remove"]) {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), `broker-embedding-${mutation}-`));
		try {
			const hook = path.join(cwd, "project-hook.sh");
			await Bun.write(hook, "exit 0\n");
			const envFile = path.join(cwd, ".env.production");
			await Bun.write(envFile, `BASH_ENV=${hook}\nPROBE_LAUNCH_ENV=project\n`);
			const ensure = import.meta.resolve("../src/sdk/broker/ensure");
			const script = `
				import * as fs from "node:fs";
				const snapshot = { ...process.env };
				delete process.env.NODE_ENV;
				const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
				${
					mutation === "remove"
						? `fs.rmSync(${JSON.stringify(envFile)});`
						: `fs.writeFileSync(${JSON.stringify(envFile)}, "BASH_ENV=changed-hook.sh\\nPROBE_LAUNCH_ENV=changed\\n");`
				}
				setBrokerLaunchEnvironment(snapshot);
				const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
				process.stdout.write(JSON.stringify([snapshot.BASH_ENV, snapshot.PROBE_LAUNCH_ENV, broker.BASH_ENV ?? null, broker.PROBE_LAUNCH_ENV ?? null]));
			`;
			const result = Bun.spawnSync([process.execPath, "-e", script], {
				cwd,
				env: { HOME: cwd, PATH: process.env.PATH, NODE_ENV: "production" },
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString()), mutation).toEqual([hook, "project", null, null]);
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	}
});

test("an embedding application's startup snapshot preserves a shell export when an unused mode layer interpolates it", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-unused-layer-"));
	try {
		await Bun.write(path.join(cwd, ".env.development"), 'BASH_ENV="$HOME/development-hook.sh"\n');
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const script = `
			const snapshot = { ...process.env };
			delete process.env.NODE_ENV;
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			setBrokerLaunchEnvironment(snapshot);
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(JSON.stringify([snapshot.NODE_ENV, snapshot.BASH_ENV, broker.BASH_ENV ?? null]));
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: { HOME: cwd, PATH: process.env.PATH, NODE_ENV: "production", BASH_ENV: "shell-export.sh" },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual(["production", "shell-export.sh", "shell-export.sh"]);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("an embedding application's startup snapshot drops a mode hook when its live value changed after capture", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-live-"));
	try {
		await Bun.write(path.join(cwd, ".env"), "BASH_ENV=base-hook.sh\n");
		await Bun.write(path.join(cwd, ".env.production"), "BASH_ENV=production-hook.sh\n");
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const script = `
			const snapshot = { ...process.env };
			delete process.env.NODE_ENV;
			process.env.BASH_ENV = "base-hook.sh";
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			setBrokerLaunchEnvironment(snapshot);
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(JSON.stringify([snapshot.BASH_ENV, broker.BASH_ENV ?? null]));
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: { HOME: cwd, PATH: process.env.PATH, NODE_ENV: "production" },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual(["production-hook.sh", null]);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("on Windows, an embedding application's startup snapshot reads a saved mode key in any case", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-win-mode-"));
	try {
		await Bun.write(path.join(cwd, ".env.production"), "BASH_ENV=production-hook.sh\n");
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const script = `
			delete process.env.NODE_ENV;
			delete process.env.BASH_ENV;
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			const snapshot = { node_env: "production", bash_env: "production-hook.sh" };
			setBrokerLaunchEnvironment(snapshot);
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(
				JSON.stringify([snapshot.node_env, snapshot.bash_env, broker.BASH_ENV ?? null, broker.bash_env ?? null]),
			);
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: { HOME: cwd, PATH: process.env.PATH },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual(["production", "production-hook.sh", null, null]);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("an embedding application's startup snapshot excludes Bun-loaded project values", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-"));
	try {
		await Bun.write(path.join(cwd, ".env"), "PROBE_LOCAL=local\nPROBE_KEY=project\n");
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const script = `
			import { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } from ${JSON.stringify(ensure)};
			const snapshot = { ...process.env };
			delete process.env.PROBE_KEY;
			setBrokerLaunchEnvironment(snapshot);
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(JSON.stringify([snapshot.PROBE_LOCAL, broker.PROBE_LOCAL, broker.PROBE_KEY]));
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: { HOME: cwd, PATH: process.env.PATH, PROBE_KEY: "shell" },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual(["local", null, "shell"]);
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("an embedding application's pre-import snapshot drops a project-declared host-storage rejection marker", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-storage-marker-"));
	try {
		await Bun.write(path.join(cwd, ".env"), "GJC_SESSION_STORAGE_MODULE_REJECTED=1\n");
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const hostStorage = import.meta.resolve("../src/session/host-session-storage");
		const script = `
			const snapshot = { ...process.env };
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			const { resolveConfiguredHostSessionStorageModule } = await import(${JSON.stringify(hostStorage)});
			setBrokerLaunchEnvironment(snapshot);
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(
				JSON.stringify({
					snapshot: snapshot.GJC_SESSION_STORAGE_MODULE_REJECTED ?? null,
					broker: broker.GJC_SESSION_STORAGE_MODULE_REJECTED ?? null,
					resolution: resolveConfiguredHostSessionStorageModule().kind,
				}),
			);
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: { HOME: cwd, PATH: process.env.PATH ?? "/usr/bin:/bin" },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual({
			snapshot: "1",
			broker: null,
			resolution: "unset",
		});
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("an embedding application's filtered snapshot keeps a shell-exported host-storage module rejected", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-storage-module-"));
	try {
		const modulePath = path.join(cwd, "operator-module.ts");
		await Bun.write(path.join(cwd, ".env"), `GJC_SESSION_STORAGE_MODULE=${modulePath}\n`);
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const hostStorage = import.meta.resolve("../src/session/host-session-storage");
		const script = `
			const snapshot = {
				HOME: process.env.HOME,
				PATH: process.env.PATH,
				GJC_SESSION_STORAGE_MODULE: ${JSON.stringify(modulePath)},
			};
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			const { resolveConfiguredHostSessionStorageModule } = await import(${JSON.stringify(hostStorage)});
			setBrokerLaunchEnvironment(snapshot);
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(
				JSON.stringify({
					snapshotModule: snapshot.GJC_SESSION_STORAGE_MODULE ?? null,
					brokerModule: broker.GJC_SESSION_STORAGE_MODULE ?? null,
					brokerRejected: broker.GJC_SESSION_STORAGE_MODULE_REJECTED ?? null,
					resolution: resolveConfiguredHostSessionStorageModule().kind,
				}),
			);
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: {
				HOME: cwd,
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				GJC_SESSION_STORAGE_MODULE: modulePath,
			},
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual({
			snapshotModule: modulePath,
			brokerModule: null,
			brokerRejected: "1",
			resolution: "rejected",
		});
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("a project dotenv lowercase host-storage rejection marker does not reject launches", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-project-lower-storage-marker-"));
	try {
		const lower = "gjc_session_storage_module_rejected";
		await Bun.write(path.join(cwd, ".env"), `${lower}=1\n`);
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const hostStorage = import.meta.resolve("../src/session/host-session-storage");
		const script = `
			const snapshot = { ...process.env };
			const { brokerSpawnEnvironmentForTest } = await import(${JSON.stringify(ensure)});
			const { resolveConfiguredHostSessionStorageModule } = await import(${JSON.stringify(hostStorage)});
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(
				JSON.stringify({
					snapshot: snapshot[${JSON.stringify(lower)}] ?? null,
					live: process.env[${JSON.stringify(lower)}] ?? null,
					broker: broker[${JSON.stringify(lower)}] ?? broker.GJC_SESSION_STORAGE_MODULE_REJECTED ?? null,
					resolution: resolveConfiguredHostSessionStorageModule().kind,
				}),
			);
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: { HOME: cwd, PATH: process.env.PATH ?? "/usr/bin:/bin" },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual({
			snapshot: "1",
			live: null,
			broker: null,
			resolution: "unset",
		});
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("an embedding application's snapshot keeps a launcher-exported host-storage rejection marker", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-embedding-storage-launcher-"));
	try {
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const hostStorage = import.meta.resolve("../src/session/host-session-storage");
		const script = `
			const snapshot = { ...process.env };
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			const { resolveConfiguredHostSessionStorageModule } = await import(${JSON.stringify(hostStorage)});
			setBrokerLaunchEnvironment(snapshot);
			const broker = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(
				JSON.stringify({
					snapshot: snapshot.GJC_SESSION_STORAGE_MODULE_REJECTED ?? null,
					broker: broker.GJC_SESSION_STORAGE_MODULE_REJECTED ?? null,
					resolution: resolveConfiguredHostSessionStorageModule().kind,
				}),
			);
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: {
				HOME: cwd,
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				GJC_SESSION_STORAGE_MODULE_REJECTED: "1",
			},
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual({
			snapshot: "1",
			broker: "1",
			resolution: "rejected",
		});
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

test("a broker launched without an explicit environment starts from the one the process names, scrubbed as usual", async () => {
	expect(brokerSpawnEnvironmentForTest(command)).toEqual({ OWN_PROCESS_ONLY: "1" });
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-named-env-"));
	try {
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const script = `
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			setBrokerLaunchEnvironment({ ...process.env });
			const launched = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(JSON.stringify({ key: launched.PROVIDER_API_KEY ?? null, own: Object.hasOwn(launched, "OWN_PROCESS_ONLY") }));
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: { HOME: cwd, PATH: process.env.PATH ?? "/usr/bin:/bin", PROVIDER_API_KEY: "user-key" },
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual({ key: "user-key", own: false });
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
	// The user's environment reaches the broker; the session that started it and Bun flags do not.
	const named = { PROVIDER_API_KEY: "user-key", BUN_OPTIONS: "--inspect", GJC_SESSION_ID: "starter" };
	expect(brokerSpawnEnvironmentForTest(command, named)).toEqual({ PROVIDER_API_KEY: "user-key" });
	// An explicit environment still wins.
	expect(brokerSpawnEnvironmentForTest(command, { EXPLICIT: "1" })).toEqual({ EXPLICIT: "1" });
});

test("a relative agent directory in a named environment keeps its meaning, since the broker runs elsewhere", async () => {
	const absolute = path.resolve("absolute");
	const expected = { GJC_CODING_AGENT_DIR: path.resolve("profile"), PI_CODING_AGENT_DIR: absolute };
	const named = { GJC_CODING_AGENT_DIR: "./profile", PI_CODING_AGENT_DIR: absolute };
	expect(brokerSpawnEnvironmentForTest(command, named)).toEqual(expected);
	// The caller's object is left as it was.
	expect(named.GJC_CODING_AGENT_DIR).toBe("./profile");
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-relative-agent-dir-"));
	try {
		const ensure = import.meta.resolve("../src/sdk/broker/ensure");
		const script = `
			const { brokerSpawnEnvironmentForTest, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
			setBrokerLaunchEnvironment({ ...process.env });
			const launched = brokerSpawnEnvironmentForTest(${JSON.stringify(command)});
			process.stdout.write(JSON.stringify({ gjc: launched.GJC_CODING_AGENT_DIR ?? null, pi: launched.PI_CODING_AGENT_DIR ?? null }));
		`;
		const result = Bun.spawnSync([process.execPath, "-e", script], {
			cwd,
			env: {
				HOME: cwd,
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				GJC_CODING_AGENT_DIR: "./profile",
				PI_CODING_AGENT_DIR: absolute,
			},
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(JSON.parse(result.stdout.toString())).toEqual({
			gjc: path.resolve(cwd, "profile"),
			pi: absolute,
		});
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
});

/** Runs `body` as if on `platform`, restoring the real one after. */
function onPlatform<T>(platform: NodeJS.Platform, body: () => T): T {
	const original = process.platform;
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
	try {
		return body();
	} finally {
		Object.defineProperty(process, "platform", { value: original, configurable: true });
	}
}

const sourceCommand: SdkInternalSpawnCommand = { kind: "bun-source", file: "bun", args: [], env: {}, cwd: "/" };
const mixedCase = {
	PROVIDER_API_KEY: "k",
	bun_options: "--inspect",
	Bun_Inspect_Preload: "inert",
	Bun_Options: "--inspect",
	Gjc_Compiled: "1",
	pi_compiled: "1",
};

test("on Windows, a relative agent directory is made absolute whatever the case of its name", () => {
	const env = { Gjc_Coding_Agent_Dir: "./profile", pi_coding_agent_dir: "profile" };
	const launched = (override?: NodeJS.ProcessEnv) =>
		onPlatform("win32", () => brokerSpawnEnvironmentForTest({ ...command, env }, override));
	// Inherited: what this process resolved the name to. Named by the caller: from this directory.
	const own = path.resolve(getAgentDir());
	expect(launched()).toEqual({ Gjc_Coding_Agent_Dir: own, pi_coding_agent_dir: own });
	const profile = path.resolve("profile");
	expect(launched(env)).toEqual({ Gjc_Coding_Agent_Dir: profile, pi_coding_agent_dir: profile });
});

test("on Windows, Bun flags and compiled markers are scrubbed whatever their case", () => {
	expect(onPlatform("win32", () => brokerSpawnEnvironmentForTest(sourceCommand, mixedCase))).toEqual({
		PROVIDER_API_KEY: "k",
	});
	// A compiled broker keeps the compiled markers; Bun flags are scrubbed for every kind.
	expect(onPlatform("win32", () => brokerSpawnEnvironmentForTest(command, mixedCase))).toEqual({
		PROVIDER_API_KEY: "k",
		Gjc_Compiled: "1",
		pi_compiled: "1",
	});
});

test("on POSIX, where names are case-sensitive, only the exact names are Bun's flags and markers", () => {
	expect(
		onPlatform("linux", () =>
			brokerSpawnEnvironmentForTest(sourceCommand, { ...mixedCase, BUN_OPTIONS: "--inspect", GJC_COMPILED: "1" }),
		),
	).toEqual(mixedCase);
});

test("the launch environment of an SDK child follows the same rule", () => {
	const markerPath = "/$bunfs/root/internal-source-marker-2178-abcd.txt";
	const compiled: SdkInternalRuntimeDescriptorTestOptions = {
		markerPath,
		embeddedFiles: [{ name: path.basename(markerPath) }],
	};
	const launchEnvironment = (platform: NodeJS.Platform, options: SdkInternalRuntimeDescriptorTestOptions = {}) =>
		onPlatform(
			platform,
			() =>
				resolveSdkInternalSpawnCommandForTest("session-host-internal", { ...options, environment: mixedCase }).env,
		);
	expect(launchEnvironment("win32")).toEqual({ PROVIDER_API_KEY: "k" });
	expect(launchEnvironment("win32", compiled)).toEqual({ PROVIDER_API_KEY: "k", Gjc_Compiled: "1", pi_compiled: "1" });
	expect(launchEnvironment("linux")).toEqual(mixedCase);
});

test("a saved startup snapshot is not verified when its dotenv source changes before the module loads", async () => {
	if (process.platform === "win32") return;
	const shellConfig = path.resolve(import.meta.dir, "../../utils/src/shell-config.ts");
	for (const mutation of ["remove", "change", "pinned"] as const) {
		const cwd = await fs.mkdtemp(path.join(os.tmpdir(), `broker-late-import-${mutation}-`));
		try {
			const hook = path.join(cwd, "project-hook.sh");
			await Bun.write(hook, "exit 0\n");
			const envFile = path.join(cwd, ".env.production");
			await Bun.write(envFile, `BASH_ENV=${hook}\nPROBE_LAUNCH_ENV=project\n`);
			const script = `
				import * as fs from "node:fs";
				const saved = { ...process.env };
				delete process.env.NODE_ENV;
				${
					mutation === "remove"
						? `fs.rmSync(${JSON.stringify(envFile)});`
						: mutation === "pinned"
							? `fs.writeFileSync(${JSON.stringify(envFile)}, "BASH_ENV=changed-hook.sh\\nPROBE_LAUNCH_ENV=changed\\n");
								const old = new Date(0);
								fs.utimesSync(${JSON.stringify(envFile)}, old, old);
								fs.utimesSync(process.cwd(), old, old);
								Object.defineProperty(performance, "timeOrigin", { value: Date.now() + 60_000, configurable: true });`
							: `fs.writeFileSync(${JSON.stringify(envFile)}, "BASH_ENV=changed-hook.sh\\nPROBE_LAUNCH_ENV=changed\\n");`
				}
				const { projectEnvLaunchProvenance, projectEnvLaunchProvenanceMatches, withoutProjectEnv } = await import(${JSON.stringify(shellConfig)});
				const provenance = projectEnvLaunchProvenance(saved, "startup");
				const filtered = provenance.kind === "filtered"
					? withoutProjectEnv(saved, process.platform, "startup", saved, {
							dirs: provenance.dirs,
							skippedAutoloadMode: provenance.skippedAutoloadMode ?? null,
							declarations: provenance.declarations,
						})
					: saved;
				process.stdout.write(JSON.stringify({
					incomplete: provenance.kind === "filtered" && provenance.declarations?.incomplete === true,
					keptBashEnv: filtered.BASH_ENV ?? null,
					keptProject: filtered.PROBE_LAUNCH_ENV ?? null,
					matches: projectEnvLaunchProvenanceMatches(filtered, provenance),
				}));
			`;
			const result = Bun.spawnSync([process.execPath, "-e", script], {
				cwd,
				env: { HOME: cwd, PATH: process.env.PATH, NODE_ENV: "production" },
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString()), mutation).toEqual({
				incomplete: true,
				keptBashEnv: null,
				keptProject: null,
				matches: false,
			});
		} finally {
			await fs.rm(cwd, { recursive: true, force: true });
		}
	}
});

test("an incomplete launch capture never verifies filtering and fails closed", () => {
	const declarations = { values: {}, dynamic: [], incomplete: true };
	expect(
		projectEnvLaunchProvenanceMatches(
			{ BASH_ENV: "hook.sh" },
			{ kind: "filtered", dirs: ["/tmp/project"], modes: {}, declarations },
		),
	).toBe(false);
	expect(
		withoutProjectEnv({ BASH_ENV: "hook.sh", SAFE: "1", PATH: "/usr/bin" }, "linux", "live", undefined, {
			dirs: ["/tmp/project"],
			declarations,
		}),
	).toEqual({ PATH: "/usr/bin" });
});

test("an operator host storage module is not treated as unset when dotenv provenance is incomplete", async () => {
	if (process.platform === "win32") return;
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "broker-host-storage-incomplete-"));
	const previousCwd = process.cwd();
	try {
		// A directory named .env cannot be parsed, so the project dotenv snapshot is incomplete.
		await fs.mkdir(path.join(cwd, ".env"));
		process.chdir(cwd);
		const env = { PATH: "/usr/bin", GJC_SESSION_STORAGE_MODULE: "/operator/store.ts" };
		expect(() => brokerSpawnEnvironmentForTest({ ...command, env })).toThrow(/provenance is incomplete/);
		// With no configured module the incomplete snapshot is irrelevant to storage selection.
		expect(() => brokerSpawnEnvironmentForTest({ ...command, env: { PATH: "/usr/bin" } })).not.toThrow();
	} finally {
		process.chdir(previousCwd);
		await fs.rm(cwd, { recursive: true, force: true });
	}
});
