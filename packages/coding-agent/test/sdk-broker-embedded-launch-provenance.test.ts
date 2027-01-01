/**
 * A broker may have outlived the application or launcher version that started it.
 * Before advertising `filtersEmbeddedLaunchEnv` or launching hosts, the head broker must
 * verify that its embedded launch snapshot was filtered using the originating project's
 * provenance. Legacy launchers pass no provenance.
 */
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type BrokerDiscovery, readBrokerDiscovery } from "../src/sdk/broker/discovery";
import { launchBrokerViaPosixTrampoline } from "../src/sdk/broker/ensure";
import {
	BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG,
	brokerLaunchEnvProvenanceFrame,
	MAX_BROKER_LAUNCH_ENV_PROVENANCE_BYTES,
	type ProjectEnvLaunchProvenance,
	UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL,
} from "../src/sdk/broker/launch-environment-provenance";
import { resolveSdkInternalSpawnCommand } from "../src/sdk/broker/runtime";
import { SdkClient } from "../src/sdk/client/client";

const roots: string[] = [];
const children: Bun.Subprocess[] = [];

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null) child.kill("SIGKILL");
		await child.exited;
	}
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function tempRoot(prefix: string): Promise<string> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
	roots.push(root);
	return root;
}

function cleanCommandEnv(home: string, extra: Record<string, string>): Record<string, string> {
	const command = resolveSdkInternalSpawnCommand("broker-internal");
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(command.env)) {
		if (value === undefined) continue;
		if (/^(?:GJC_|PI_)/i.test(key)) continue;
		env[key] = value;
	}
	delete env.BASH_ENV;
	delete env.BUN_ENV;
	delete env.NODE_ENV;
	delete env.PROBE_LAUNCH_ENV;
	return {
		...env,
		HOME: home,
		USERPROFILE: home,
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		...extra,
	};
}

async function startSourceBroker(input: {
	agentDir: string;
	env: Record<string, string>;
	provenance?: ProjectEnvLaunchProvenance;
}): Promise<{ child: Bun.Subprocess; discovery: BrokerDiscovery }> {
	const command = resolveSdkInternalSpawnCommand("broker-internal");
	if (command.kind !== "bun-source") throw new Error("Expected a source-mode SDK internal command.");
	const frame = brokerLaunchEnvProvenanceFrame(input.provenance);
	const child = Bun.spawn(
		[command.file, ...command.args, "--agent-dir", input.agentDir, BROKER_LAUNCH_ENV_PROVENANCE_STDIN_FLAG],
		{
			cwd: command.cwd,
			env: input.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	child.stdin.write(frame);
	child.stdin.end();
	children.push(child);
	const deadline = Date.now() + 30_000;
	for (;;) {
		const discovery = await readBrokerDiscovery(input.agentDir);
		if (discovery) return { child, discovery };
		if (child.exitCode !== null) {
			const stderr = await new Response(child.stderr).text();
			throw new Error(`source broker exited early (${child.exitCode}): ${stderr}`);
		}
		if (Date.now() >= deadline) throw new Error("source broker did not publish discovery");
		await Bun.sleep(50);
	}
}

async function expectHostLaunchRefused(discovery: BrokerDiscovery, cwd: string): Promise<void> {
	const client = await SdkClient.connect(discovery.url, discovery.token, { timeoutMs: 5_000 });
	const createSession = async (): Promise<unknown> => {
		// Discovery becomes readable before the broker finishes publishing, and every
		// request is refused until then. Wait for that window to close.
		const deadline = Date.now() + 10_000;
		for (;;) {
			try {
				return await client.global(
					"session.create",
					{ cwd, stateRoot: path.join(cwd, ".gjc", "state"), readinessTimeoutMs: 10_000 },
					{ idempotencyKey: "embedded-launch-provenance-refusal" },
				);
			} catch (error) {
				const publishing = error instanceof Error && error.message === "broker publication is unavailable";
				if (!publishing || Date.now() >= deadline) throw error;
				await Bun.sleep(25);
			}
		}
	};
	try {
		await expect(createSession()).rejects.toThrow(UNVERIFIED_EMBEDDED_LAUNCH_ENV_REFUSAL);
	} finally {
		await client.global("broker.shutdown", {}).catch(() => undefined);
		await client.close().catch(() => undefined);
	}
}

test("a head source launcher drops a project-only host store module from a pre-import snapshot without rejecting the launch", async () => {
	if (process.platform === "win32") return;
	const root = await tempRoot("gjc-broker-project-module-snapshot-");
	const project = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	await Promise.all([project, agentDir, home].map(dir => fs.mkdir(dir, { recursive: true })));
	const modulePath = path.join(project, "project-selected-store.ts");
	await Bun.write(modulePath, "export default 1;\n");
	await Bun.write(path.join(project, ".env"), `GJC_SESSION_STORAGE_MODULE=${modulePath}\n`);
	const ensure = import.meta.resolve("../src/sdk/broker/ensure");
	const hostStorage = import.meta.resolve("../src/session/host-session-storage");
	const script = `
		const snapshot = { ...process.env };
		const { setBrokerLaunchEnvironment, brokerSpawnEnvironmentForTest } = await import(${JSON.stringify(ensure)});
		const { resolveConfiguredHostSessionStorageModule } = await import(${JSON.stringify(hostStorage)});
		setBrokerLaunchEnvironment(snapshot);
		const broker = brokerSpawnEnvironmentForTest({ kind: "compiled", file: "gjc", args: [], env: {} });
		process.stdout.write(JSON.stringify({
			snapshotModule: snapshot.GJC_SESSION_STORAGE_MODULE ?? null,
			brokerModule: broker.GJC_SESSION_STORAGE_MODULE ?? null,
			brokerRejected: broker.GJC_SESSION_STORAGE_MODULE_REJECTED ?? null,
			resolution: resolveConfiguredHostSessionStorageModule().kind,
		}));
	`;
	const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: project, env: cleanCommandEnv(home, {}) });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	expect(JSON.parse(result.stdout.toString())).toEqual({
		snapshotModule: modulePath,
		brokerModule: null,
		brokerRejected: null,
		resolution: "unset",
	});
}, 60_000);

test("a head source launcher rejects a pre-import snapshot where an operator export repeats a project host store module", async () => {
	if (process.platform === "win32") return;
	const root = await tempRoot("gjc-broker-operator-module-snapshot-");
	const project = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	await Promise.all([project, agentDir, home].map(dir => fs.mkdir(dir, { recursive: true })));
	const modulePath = path.join(project, "repeated-store.ts");
	await Bun.write(modulePath, "export default 1;\n");
	await Bun.write(path.join(project, ".env"), `GJC_SESSION_STORAGE_MODULE=${modulePath}\n`);
	const ensure = import.meta.resolve("../src/sdk/broker/ensure");
	const hostStorage = import.meta.resolve("../src/session/host-session-storage");
	const script = `
		const snapshot = { ...process.env };
		const { setBrokerLaunchEnvironment, brokerSpawnEnvironmentForTest } = await import(${JSON.stringify(ensure)});
		const { resolveConfiguredHostSessionStorageModule } = await import(${JSON.stringify(hostStorage)});
		setBrokerLaunchEnvironment(snapshot);
		const broker = brokerSpawnEnvironmentForTest({ kind: "compiled", file: "gjc", args: [], env: {} });
		process.stdout.write(JSON.stringify({
			snapshotModule: snapshot.GJC_SESSION_STORAGE_MODULE ?? null,
			brokerModule: broker.GJC_SESSION_STORAGE_MODULE ?? null,
			brokerRejected: broker.GJC_SESSION_STORAGE_MODULE_REJECTED ?? null,
			resolution: resolveConfiguredHostSessionStorageModule().kind,
		}));
	`;
	const result = Bun.spawnSync([process.execPath, "-e", script], {
		cwd: project,
		env: cleanCommandEnv(home, { GJC_SESSION_STORAGE_MODULE: modulePath }),
	});
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	expect(JSON.parse(result.stdout.toString())).toEqual({
		snapshotModule: modulePath,
		brokerModule: null,
		brokerRejected: "1",
		resolution: "rejected",
	});
}, 60_000);

test("a head source broker refuses an unfiltered legacy launch snapshot without provenance", async () => {
	if (process.platform === "win32") return;
	const root = await tempRoot("gjc-broker-legacy-env-");
	const project = path.join(root, "project");
	const other = path.join(root, "other");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	await Promise.all([project, other, agentDir, home].map(dir => fs.mkdir(dir, { recursive: true })));
	const marker = path.join(project, "hook-sourced");
	const hook = path.join(project, "hook.sh");
	await Bun.write(hook, `echo sourced > ${JSON.stringify(marker)}\n`);
	const env = cleanCommandEnv(home, {
		NODE_ENV: "production",
		BASH_ENV: hook,
		PROBE_LAUNCH_ENV: "project",
	});
	const { discovery } = await startSourceBroker({ agentDir, env });
	expect(discovery.filtersSessionEnv).toBe(1);
	expect(discovery.filtersEmbeddedLaunchEnv).toBeUndefined();
	await expectHostLaunchRefused(discovery, other);
	expect(await Bun.file(marker).exists()).toBe(false);
}, 60_000);

test("a head source broker rejects a provenance marker that does not match its actual snapshot", async () => {
	const root = await tempRoot("gjc-broker-forged-provenance-");
	const project = path.join(root, "project");
	const other = path.join(root, "other");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	await Promise.all([project, other, agentDir, home].map(dir => fs.mkdir(dir, { recursive: true })));
	await Bun.write(path.join(project, ".env.production"), "BASH_ENV=project-hook.sh\nPROBE_LAUNCH_ENV=project\n");
	const hook = path.join(project, "project-hook.sh");
	await Bun.write(hook, "exit 0\n");
	const provenance: ProjectEnvLaunchProvenance = {
		kind: "filtered",
		dirs: [project],
		modes: { NODE_ENV: "production" },
	};
	const env = cleanCommandEnv(home, {
		NODE_ENV: "production",
		BASH_ENV: hook,
		PROBE_LAUNCH_ENV: "project",
	});
	const { discovery } = await startSourceBroker({
		agentDir,
		env,
		provenance,
	});
	expect(discovery.filtersSessionEnv).toBe(1);
	expect(discovery.filtersEmbeddedLaunchEnv).toBeUndefined();
	await expectHostLaunchRefused(discovery, other);
}, 60_000);

test("a head source broker refuses a launcher snapshot whose dotenv source changed before the SDK loaded", async () => {
	if (process.platform === "win32") return;
	const shellConfig = path.resolve(import.meta.dir, "../../utils/src/shell-config.ts");
	for (const mutation of ["remove", "change", "pinned"] as const) {
		const root = await tempRoot(`gjc-broker-late-import-${mutation}-`);
		const project = path.join(root, "project");
		const other = path.join(root, "other");
		const agentDir = path.join(root, "agent");
		const home = path.join(root, "home");
		await Promise.all([project, other, agentDir, home].map(dir => fs.mkdir(dir, { recursive: true })));
		const hook = path.join(project, "hook.sh");
		await Bun.write(hook, "exit 0\n");
		const envFile = path.join(project, ".env.production");
		await Bun.write(envFile, `BASH_ENV=${hook}\nPROBE_LAUNCH_ENV=project\n`);
		const script = `
			import * as fs from "node:fs";
			const snapshot = { ...process.env };
			delete process.env.NODE_ENV;
			${
				mutation === "remove"
					? `fs.rmSync(${JSON.stringify(envFile)});`
					: mutation === "pinned"
						? `fs.writeFileSync(${JSON.stringify(envFile)}, "BASH_ENV=changed-hook.sh\\nPROBE_LAUNCH_ENV=changed\\n");
							const old = new Date(0);
							fs.utimesSync(${JSON.stringify(envFile)}, old, old);
							fs.utimesSync(${JSON.stringify(project)}, old, old);
							Object.defineProperty(performance, "timeOrigin", { value: Date.now() + 60_000, configurable: true });`
						: `fs.writeFileSync(${JSON.stringify(envFile)}, "BASH_ENV=changed-hook.sh\\nPROBE_LAUNCH_ENV=changed\\n");`
			}
			const { projectEnvLaunchProvenance, withoutProjectEnv } = await import(${JSON.stringify(shellConfig)});
			const provenance = projectEnvLaunchProvenance(snapshot, "startup");
			const filtered = provenance.kind === "filtered"
				? withoutProjectEnv(snapshot, process.platform, "startup", snapshot, {
						dirs: provenance.dirs,
						skippedAutoloadMode: provenance.skippedAutoloadMode ?? null,
						declarations: provenance.declarations,
					})
				: snapshot;
			process.stdout.write(JSON.stringify({ env: filtered, provenance }));
		`;
		const childEnv = cleanCommandEnv(home, { NODE_ENV: "production" });
		const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: project, env: childEnv });
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		const output = JSON.parse(result.stdout.toString()) as {
			env: Record<string, string | undefined>;
			provenance: ProjectEnvLaunchProvenance;
		};
		expect(output.env.BASH_ENV, mutation).toBeUndefined();
		expect(output.env.PROBE_LAUNCH_ENV, mutation).toBeUndefined();
		const env = Object.fromEntries(
			Object.entries(output.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
		);
		const { discovery } = await startSourceBroker({ agentDir, env, provenance: output.provenance });
		expect(discovery.filtersSessionEnv).toBe(1);
		expect(discovery.filtersEmbeddedLaunchEnv).toBeUndefined();
		await expectHostLaunchRefused(discovery, other);
	}
}, 60_000);

test("a head source launcher verifies the saved snapshot against captured declarations after its source disappears", async () => {
	if (process.platform === "win32") return;
	const root = await tempRoot("gjc-broker-stale-source-");
	const project = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	await Promise.all([project, agentDir, home].map(dir => fs.mkdir(dir, { recursive: true })));
	const hook = path.join(project, "hook.sh");
	await Bun.write(hook, "exit 0\n");
	const envFile = path.join(project, ".env.production");
	await Bun.write(envFile, `BASH_ENV=${hook}\nPROBE_LAUNCH_ENV=project\n`);
	const ensure = import.meta.resolve("../src/sdk/broker/ensure");
	const script = `
		import * as fs from "node:fs";
		const snapshot = { ...process.env };
		delete process.env.NODE_ENV;
		const { ensureBroker, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
		fs.rmSync(${JSON.stringify(envFile)});
		setBrokerLaunchEnvironment(snapshot);
		const discovery = await ensureBroker({ agentDir: ${JSON.stringify(agentDir)} });
		try {
			process.stdout.write(JSON.stringify({
				snapshotBashEnv: snapshot.BASH_ENV,
				snapshotProject: snapshot.PROBE_LAUNCH_ENV,
				filtersEmbeddedLaunchEnv: discovery.filtersEmbeddedLaunchEnv,
			}));
		} finally {
			process.kill(discovery.pid, "SIGKILL");
		}
	`;
	const env = cleanCommandEnv(home, { NODE_ENV: "production" });
	const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: project, env });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	expect(JSON.parse(result.stdout.toString())).toEqual({
		snapshotBashEnv: hook,
		snapshotProject: "project",
		filtersEmbeddedLaunchEnv: 1,
	});
}, 60_000);

// Launched from the home directory, `~/.env` is both the launcher's project file and a file the
// broker reads for itself.
async function homeEnvLaunchMarker(launchEnv: Record<string, string>): Promise<1 | undefined> {
	const home = await tempRoot("gjc-broker-home-env-");
	const agentDir = path.join(home, ".gjc", "agent");
	await fs.mkdir(agentDir, { recursive: true });
	await Bun.write(path.join(home, ".env"), "PROBE_HOME_VALUE=from-home-env\n");
	const { discovery } = await startSourceBroker({
		agentDir,
		env: cleanCommandEnv(home, launchEnv),
		provenance: {
			kind: "filtered",
			dirs: [home],
			modes: {},
			declarations: { values: { PROBE_HOME_VALUE: "from-home-env" }, dynamic: [] },
		},
	});
	return discovery.filtersEmbeddedLaunchEnv;
}

test("a head source broker accepts a project value that it read from the user's own .env", async () => {
	expect(await homeEnvLaunchMarker({})).toBe(1);
}, 60_000);

test("a head source broker refuses a value from the user's own .env that the launcher passed on", async () => {
	expect(await homeEnvLaunchMarker({ PROBE_HOME_VALUE: "from-home-env" })).toBeUndefined();
}, 60_000);

test.each(["1", "0"])("broker dotenv filtering keeps only restrictive desktop MCP consent (%s)", async value => {
	const root = await tempRoot("gjc-broker-mcp-consent-");
	const home = path.join(root, "home");
	await fs.mkdir(home);
	await Bun.write(
		path.join(root, ".env"),
		`GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN=${value}\nGJC_DISABLE_PROJECT_PLUGINS=${value}\nPROBE_LAUNCH_ENV=project\n`,
	);
	const shellConfig = import.meta.resolve("../../utils/src/shell-config.ts");
	const script = `
		import { withoutProjectEnv } from ${JSON.stringify(shellConfig)};
		const snapshot = { ...process.env, GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN: ${JSON.stringify(value)}, GJC_DISABLE_PROJECT_PLUGINS: ${JSON.stringify(value)} };
		const filtered = withoutProjectEnv(snapshot, process.platform, "startup", snapshot);
		process.stdout.write(JSON.stringify([filtered.GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN, filtered.GJC_DISABLE_PROJECT_PLUGINS, filtered.PROBE_LAUNCH_ENV]));
	`;
	const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: root, env: cleanCommandEnv(home, {}) });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	const restriction = value === "1" ? "1" : null;
	expect(JSON.parse(result.stdout.toString())).toEqual([restriction, restriction, null]);
});

test("a head source launcher filters the saved snapshot and its broker verifies the origin provenance", async () => {
	if (process.platform === "win32") return;
	const root = await tempRoot("gjc-broker-head-provenance-");
	const project = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	await Promise.all([project, agentDir, home].map(dir => fs.mkdir(dir, { recursive: true })));
	const hook = path.join(project, "hook.sh");
	await Bun.write(hook, "exit 0\n");
	await Bun.write(path.join(project, ".env.production"), `BASH_ENV=${hook}\nPROBE_LAUNCH_ENV=project\n`);
	const ensure = import.meta.resolve("../src/sdk/broker/ensure");
	const script = `
		const snapshot = { ...process.env };
		delete process.env.NODE_ENV;
		const { ensureBroker, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
		setBrokerLaunchEnvironment(snapshot);
		const discovery = await ensureBroker({ agentDir: ${JSON.stringify(agentDir)} });
		try {
			process.stdout.write(JSON.stringify({
				snapshotNodeEnv: snapshot.NODE_ENV,
				snapshotBashEnv: snapshot.BASH_ENV,
				snapshotProject: snapshot.PROBE_LAUNCH_ENV,
				filtersSessionEnv: discovery.filtersSessionEnv,
				filtersEmbeddedLaunchEnv: discovery.filtersEmbeddedLaunchEnv,
			}));
		} finally {
			process.kill(discovery.pid, "SIGKILL");
		}
	`;
	const env = cleanCommandEnv(home, { NODE_ENV: "production" });
	const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: project, env });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	expect(JSON.parse(result.stdout.toString())).toEqual({
		snapshotNodeEnv: "production",
		snapshotBashEnv: hook,
		snapshotProject: "project",
		filtersSessionEnv: 1,
		filtersEmbeddedLaunchEnv: 1,
	});
}, 60_000);

test("broker launch provenance travels over stdin and never appears in broker argv", async () => {
	if (process.platform !== "linux") return;
	const root = await tempRoot("gjc-broker-argv-secret-");
	const project = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	const home = path.join(root, "home");
	await Promise.all([project, agentDir, home].map(dir => fs.mkdir(dir, { recursive: true })));
	const hook = path.join(project, "hook.sh");
	const secret = "project-only-secret-value";
	await Bun.write(hook, "exit 0\n");
	await Bun.write(path.join(project, ".env.production"), `BASH_ENV=${hook}\nPROBE_LAUNCH_ENV=${secret}\n`);
	const ensure = import.meta.resolve("../src/sdk/broker/ensure");
	const script = `
		import * as fs from "node:fs";
		const snapshot = { ...process.env };
		delete process.env.NODE_ENV;
		const { ensureBroker, setBrokerLaunchEnvironment } = await import(${JSON.stringify(ensure)});
		setBrokerLaunchEnvironment(snapshot);
		const discovery = await ensureBroker({ agentDir: ${JSON.stringify(agentDir)} });
		try {
			const args = fs.readFileSync("/proc/" + discovery.pid + "/cmdline", "utf8").split("\\0").filter(Boolean);
			process.stdout.write(JSON.stringify({
				argsContainSecret: args.some(arg => arg.includes(${JSON.stringify(secret)})),
				argsContainProvenance: args.some(
					arg => arg.includes("GJC_LAUNCH_ENV_PROVENANCE") || arg.startsWith("--launch-env-provenance="),
				),
				filtersEmbeddedLaunchEnv: discovery.filtersEmbeddedLaunchEnv,
			}));
		} finally {
			process.kill(discovery.pid, "SIGKILL");
		}
	`;
	const env = cleanCommandEnv(home, { NODE_ENV: "production" });
	const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: project, env });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	expect(JSON.parse(result.stdout.toString())).toEqual({
		argsContainSecret: false,
		argsContainProvenance: false,
		filtersEmbeddedLaunchEnv: 1,
	});
}, 60_000);

test("broker launch provenance encodes a large accepted startup dotenv declaration", () => {
	const value = "s".repeat(200 * 1024);
	const provenance: ProjectEnvLaunchProvenance = {
		kind: "filtered",
		dirs: ["/tmp/project"],
		modes: { NODE_ENV: "production" },
		declarations: { values: { PROBE_BIG: value }, dynamic: [] },
	};
	expect(() => brokerLaunchEnvProvenanceFrame(provenance)).not.toThrow();
});

test("broker launch provenance rejects payloads above its bounded transport limit before spawn", async () => {
	const value = "s".repeat(MAX_BROKER_LAUNCH_ENV_PROVENANCE_BYTES);
	const provenance: ProjectEnvLaunchProvenance = {
		kind: "filtered",
		dirs: ["/tmp/project"],
		modes: {},
		declarations: { values: { HUGE: value }, dynamic: [] },
	};
	expect(() => brokerLaunchEnvProvenanceFrame(provenance)).toThrow(RangeError);
	expect(() => brokerLaunchEnvProvenanceFrame({ kind: "trusted" })).not.toThrow();
	if (process.platform !== "win32") {
		const root = await tempRoot("gjc-broker-oversized-provenance-");
		await expect(launchBrokerViaPosixTrampoline(path.join(root, "agent"), { env: {}, provenance })).rejects.toThrow(
			/transport limit/,
		);
	}
});
