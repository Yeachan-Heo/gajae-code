import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai/models";
import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { disposeAllShellSessions } from "@gajae-code/coding-agent/exec/bash-executor";
import {
	DEFAULT_DEEP_INTERVIEW_AMBIGUITY_THRESHOLD,
	resolveConfiguredAmbiguityThreshold,
} from "@gajae-code/coding-agent/gjc-runtime/deep-interview-threshold";
import { modeStatePath } from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import { createUltragoalPlan, readUltragoalLedger } from "@gajae-code/coding-agent/gjc-runtime/ultragoal-runtime";
import { createAgentSession } from "@gajae-code/coding-agent/sdk/session";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { ToolSession } from "@gajae-code/coding-agent/tools";
import { AskTool } from "@gajae-code/coding-agent/tools/ask";
import { BashTool } from "@gajae-code/coding-agent/tools/bash";
import { stubBashExecutorSettings } from "./helpers/tool-session-settings";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length) await cleanups.pop()?.();
});

async function listFiles(root: string, prefix = ""): Promise<string[]> {
	const entries = await fs.readdir(path.join(root, prefix), { withFileTypes: true });
	const files: string[] = [];
	for (const entry of entries) {
		const relative = path.join(prefix, entry.name);
		if (entry.isDirectory()) files.push(...(await listFiles(root, relative)));
		else files.push(relative);
	}
	return files.sort();
}

interface SettingsFixture {
	root: string;
	cwd: string;
	agentDir: string;
}

async function fixture(options: { projectFiles?: boolean } = {}): Promise<SettingsFixture> {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gjc-user-settings-only-")));
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await Promise.all([fs.mkdir(cwd, { recursive: true }), fs.mkdir(agentDir, { recursive: true })]);
	cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
	await Bun.write(path.join(agentDir, "config.yml"), "startup:\n  networkPrewarm: false\n");
	if (options.projectFiles) {
		const gjc = path.join(cwd, ".gjc");
		await fs.mkdir(gjc, { recursive: true });
		await Bun.write(path.join(gjc, "config.yml"), "temperature: 0.9\n");
		await Bun.write(path.join(gjc, "settings.json"), JSON.stringify({ "gjc.ralplan.maxIterations": 7 }));
	}
	return { root, cwd, agentDir };
}

const SETTINGS_CHILD_SCRIPT = String.raw`
import { vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

const spec = JSON.parse(process.argv[2]);
const monitored = [
	{ key: "homeReads", root: path.resolve(spec.home) },
	{ key: "projectReads", root: path.resolve(spec.projectRoot) },
];
const reads = { homeReads: [], projectReads: [] };
const twoPathMethods = new Set(["rename", "copyFile", "link", "symlink"]);

function recordAccess(method, value) {
	let target;
	if (typeof value === "string") target = value;
	else if (value instanceof URL) target = value.pathname;
	else if (Buffer.isBuffer(value)) target = value.toString();
	else return;
	if (!target) return;
	const resolved = path.resolve(target);
	for (const { key, root } of monitored) {
		const relative = path.relative(root, resolved);
		if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
			reads[key].push(method + ":" + resolved);
		}
	}
}

function wrapMethods(target, methods, label) {
	if (!target) return;
	for (const method of methods) {
		const original = target[method];
		if (typeof original !== "function") {
			throw new Error("Cannot observe " + label + "." + method + ": method is missing");
		}
		vi.spyOn(target, method).mockImplementation(function (...args) {
			recordAccess(label + "." + method, args[0]);
			if (twoPathMethods.has(method)) recordAccess(label + "." + method, args[1]);
			return original.apply(this, args);
		});
	}
}

const asyncMethods = [
	"stat", "lstat", "readdir", "readFile", "realpath", "open", "access", "readlink",
	"writeFile", "appendFile", "rename", "rm", "unlink", "mkdir", "copyFile", "link",
	"symlink", "truncate", "chmod", "utimes", "opendir",
];
const syncMethods = [
	"existsSync", "statSync", "lstatSync", "readdirSync", "readFileSync", "realpathSync",
	"readlinkSync", "accessSync", "openSync", "writeFileSync", "appendFileSync", "renameSync",
	"rmSync", "unlinkSync", "mkdirSync", "copyFileSync", "linkSync", "symlinkSync", "truncateSync",
	"chmodSync", "utimesSync", "opendirSync",
];
const { Settings } = await import(spec.settingsUrl);
const { getAgentDir, getConfigRootDir, getTrustedHomeDir } = await import(spec.dirsUrl);
const { resolveSkillActivationAmbiguityThreshold } = await import(spec.thresholdUrl);
const identity = {
	home: getTrustedHomeDir(),
	configRoot: getConfigRootDir(),
	agentDir: getAgentDir(),
};

wrapMethods(fsPromises, asyncMethods, "fs.promises");
if (nodeFs.promises !== fsPromises) wrapMethods(nodeFs.promises, asyncMethods, "nodeFs.promises");
wrapMethods(nodeFs, syncMethods, "fs");

const originalBunFile = Bun.file.bind(Bun);
vi.spyOn(Bun, "file").mockImplementation(function (...args) {
	recordAccess("Bun.file", args[0]);
	return originalBunFile(...args);
});
const originalBunWrite = Bun.write.bind(Bun);
vi.spyOn(Bun, "write").mockImplementation(function (...args) {
	recordAccess("Bun.write", args[0]);
	return originalBunWrite(...args);
});

// Positive control: the required stat observation must record a known target
// before the isolated load is measured, so a failed spy cannot look like silence.
reads.homeReads.length = 0;
reads.projectReads.length = 0;
await nodeFs.promises.stat(path.resolve(spec.projectRoot));
if (!reads.projectReads.some(entry => entry.startsWith("nodeFs.promises.stat:"))) {
	throw new Error("nodeFs.promises.stat observation did not record the positive control");
}
reads.homeReads.length = 0;
reads.projectReads.length = 0;

const settings = await Settings.loadForScope({
	cwd: spec.cwd,
	agentDir: getAgentDir(),
	skipProjectSettings: spec.skipProjectSettings === true,
});
const skipsProjectSettings = settings.skipsProjectSettings;
const temperature = settings.get("temperature");
const threshold = await resolveSkillActivationAmbiguityThreshold(spec.cwd, {
	agentDir: getAgentDir(),
	skipProjectSettings: spec.skipProjectSettings === true,
});
await settings.close();
process.stdout.write(
	"\n__GJC_SETTINGS_CHILD__" +
		JSON.stringify({
			...identity,
			skipsProjectSettings,
			temperature,
			threshold: threshold.threshold,
			thresholdSource: threshold.source,
			...reads,
		}) +
		"\n",
);
`;

async function runIsolatedGlobalSettingsChild(options: {
	fixtureRoot: string;
	home: string;
	projectRoot: string;
	cwd: string;
	agentDir: string;
	skipProjectSettings: boolean;
	useDefaultAgentDir?: boolean;
}) {
	const scriptPath = path.join(options.fixtureRoot, "global-settings-child.ts");
	const tmpDir = path.join(options.fixtureRoot, "tmp");
	const logDir = path.join(options.fixtureRoot, "logs");
	await Promise.all([
		Bun.write(scriptPath, SETTINGS_CHILD_SCRIPT),
		fs.mkdir(tmpDir, { recursive: true }),
		fs.mkdir(logDir, { recursive: true }),
	]);
	const settingsUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/config/settings.ts")).href;
	const dirsUrl = pathToFileURL(path.resolve(import.meta.dir, "../../utils/src/dirs.ts")).href;
	const thresholdUrl = pathToFileURL(
		path.resolve(import.meta.dir, "../src/gjc-runtime/deep-interview-threshold.ts"),
	).href;
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			scriptPath,
			JSON.stringify({
				home: options.home,
				projectRoot: options.projectRoot,
				cwd: options.cwd,
				skipProjectSettings: options.skipProjectSettings,
				settingsUrl,
				dirsUrl,
				thresholdUrl,
			}),
		],
		{
			cwd: options.fixtureRoot,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: options.home,
				USERPROFILE: options.home,
				TMPDIR: tmpDir,
				XDG_CACHE_HOME: path.join(tmpDir, "cache"),
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
				...(options.useDefaultAgentDir
					? {}
					: { GJC_CODING_AGENT_DIR: options.agentDir, PI_CODING_AGENT_DIR: options.agentDir }),
				GJC_LOG_DIR: logDir,
				...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "" } : {}),
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`Global settings child failed (${exitCode}): ${stderr}\n${stdout}`);
	const marker = "__GJC_SETTINGS_CHILD__";
	const line = stdout.split("\n").find(candidate => candidate.startsWith(marker));
	if (!line) throw new Error(`Global settings child returned no result: ${stdout}\n${stderr}`);
	return JSON.parse(line.slice(marker.length)) as {
		home: string;
		configRoot: string;
		agentDir: string;
		skipsProjectSettings: boolean;
		temperature: unknown;
		threshold: number;
		thresholdSource: string;
		homeReads: string[];
		projectReads: string[];
	};
}

test("project-isolated settings keep global values and skip project discovery across clone and snapshot", async () => {
	const f = await fixture();
	const globalConfig = `${["startup:", "  networkPrewarm: false", "temperature: 0.3"].join("\n")}\n`;
	const projectConfig = "temperature: 0.9\n";
	const projectSettings = `${JSON.stringify({ "gjc.ralplan.maxIterations": 7 })}\n`;
	await Bun.write(path.join(f.agentDir, "config.yml"), globalConfig);
	await fs.mkdir(path.join(f.cwd, ".gjc"), { recursive: true });
	await Bun.write(path.join(f.cwd, ".gjc", "config.yml"), projectConfig);
	await Bun.write(path.join(f.cwd, ".gjc", "settings.json"), projectSettings);
	const before = await listFiles(f.cwd);

	const scoped = await Settings.loadForScope({
		cwd: f.cwd,
		agentDir: f.agentDir,
		skipProjectSettings: true,
	});
	cleanups.push(() => scoped.close());
	expect(scoped.skipsProjectSettings).toBe(true);
	expect(scoped.get("temperature")).toBe(0.3);
	expect(scoped.get("startup.networkPrewarm")).toBe(false);

	const cloned = await scoped.cloneForCwd(f.cwd);
	cleanups.push(() => cloned.close());
	expect(cloned.skipsProjectSettings).toBe(true);
	expect(cloned.get("temperature")).toBe(0.3);

	const snapshot = scoped.snapshot();
	cleanups.push(() => snapshot.close());
	expect(snapshot.skipsProjectSettings).toBe(true);
	expect(snapshot.get("temperature")).toBe(0.3);

	const otherCwd = path.join(f.root, "other-project");
	await fs.mkdir(path.join(otherCwd, ".gjc"), { recursive: true });
	await Bun.write(path.join(otherCwd, ".gjc", "config.yml"), "temperature: 0.7\n");
	const beforeOther = await listFiles(otherCwd);
	const snapshotForCwd = await scoped.snapshotForCwd(otherCwd);
	cleanups.push(() => snapshotForCwd.close());
	expect(snapshotForCwd.skipsProjectSettings).toBe(true);
	expect(snapshotForCwd.get("temperature")).toBe(0.3);

	expect(await listFiles(f.cwd)).toEqual(before);
	expect(await listFiles(otherCwd)).toEqual(beforeOther);
	expect(await Bun.file(path.join(f.cwd, ".gjc", "config.yml")).text()).toBe(projectConfig);
	expect(await Bun.file(path.join(f.cwd, ".gjc", "settings.json")).text()).toBe(projectSettings);
	expect(await Bun.file(path.join(f.agentDir, "config.yml")).text()).toContain("temperature: 0.3");
});

test("normal settings scope still loads project values and runs workflow migration", async () => {
	const f = await fixture();
	await Bun.write(
		path.join(f.agentDir, "config.yml"),
		`${["startup:", "  networkPrewarm: false", "temperature: 0.3"].join("\n")}\n`,
	);
	await fs.mkdir(path.join(f.cwd, ".gjc"), { recursive: true });
	await Bun.write(path.join(f.cwd, ".gjc", "config.yml"), "temperature: 0.9\n");
	await Bun.write(
		path.join(f.cwd, ".gjc", "settings.json"),
		`${JSON.stringify({ "gjc.ralplan.maxIterations": 7 })}\n`,
	);

	const normal = await Settings.loadForScope({ cwd: f.cwd, agentDir: f.agentDir });
	cleanups.push(() => normal.close());
	expect(normal.skipsProjectSettings).toBe(false);
	expect(normal.get("temperature")).toBe(0.9);
	expect(normal.get("gjc.ralplan.maxIterations")).toBe(7);

	const migrated = await Bun.file(path.join(f.cwd, ".gjc", "config.yml")).text();
	expect(migrated).toContain("maxIterations: 7");
	expect(await listFiles(path.join(f.cwd, ".gjc", "state"))).toContain("settings.json.migrated-keys");
});

test("project-isolated settings with the global profile avoid project stats and reads", async () => {
	const f = await fixture({ projectFiles: true });
	await Bun.write(
		path.join(f.agentDir, "config.yml"),
		`${["startup:", "  networkPrewarm: false", "temperature: 0.3"].join("\n")}\n`,
	);
	const home = path.join(f.root, "home");
	await fs.mkdir(home, { recursive: true });
	const before = await listFiles(f.cwd);
	const result = await runIsolatedGlobalSettingsChild({
		fixtureRoot: f.root,
		home,
		projectRoot: f.cwd,
		cwd: f.cwd,
		agentDir: f.agentDir,
		skipProjectSettings: true,
	});
	expect(result.home).toBe(home);
	expect(result.configRoot).toBe(path.join(home, ".gjc"));
	expect(result.agentDir).toBe(f.agentDir);
	expect(result.skipsProjectSettings).toBe(true);
	expect(result.temperature).toBe(0.3);
	expect(result.projectReads).toEqual([]);
	expect(result.homeReads).toEqual([]);
	expect(await listFiles(f.cwd)).toEqual(before);
});

test("normal global-profile settings record project reads and run workflow migration", async () => {
	const f = await fixture({ projectFiles: true });
	const home = path.join(f.root, "home");
	await fs.mkdir(home, { recursive: true });
	const result = await runIsolatedGlobalSettingsChild({
		fixtureRoot: f.root,
		home,
		projectRoot: f.cwd,
		cwd: f.cwd,
		agentDir: f.agentDir,
		skipProjectSettings: false,
	});
	expect(result.home).toBe(home);
	expect(result.configRoot).toBe(path.join(home, ".gjc"));
	expect(result.agentDir).toBe(f.agentDir);
	expect(result.skipsProjectSettings).toBe(false);
	expect(result.temperature).toBe(0.9);
	expect(result.projectReads.length).toBeGreaterThan(0);
	expect(result.homeReads.length).toBeGreaterThan(0);
	const migrated = await Bun.file(path.join(f.cwd, ".gjc", "config.yml")).text();
	expect(migrated).toContain("maxIterations: 7");
});

test("project-isolated settings preserve a config-root source colliding with the workspace", async () => {
	const f = await fixture();
	const home = path.join(f.root, "home");
	const configRoot = path.join(home, ".gjc");
	const source = path.join(configRoot, "settings.json");
	const strictEvidence = `${source}.strict-invalid`;
	const fallbackMarker = `${source}.config-root.fallback-invalid`;
	const sourceContent = JSON.stringify({ "gjc.ralplan.maxIterations": 7, theme: { dark: "red-claw" } });
	const evidenceContent = JSON.stringify({
		version: 2,
		keys: [{ key: "gjc.ralplan.maxIterations", value: "bad" }],
		source,
	});
	const fallbackContent = JSON.stringify([{ key: "gjc.ralplan.maxIterations", value: "bad" }]);
	await fs.mkdir(configRoot, { recursive: true });
	await Bun.write(source, sourceContent);
	await Bun.write(strictEvidence, evidenceContent);
	await Bun.write(fallbackMarker, fallbackContent);
	const before = await listFiles(home);
	const result = await runIsolatedGlobalSettingsChild({
		fixtureRoot: f.root,
		home,
		projectRoot: home,
		cwd: home,
		agentDir: f.agentDir,
		skipProjectSettings: true,
	});
	expect(result.home).toBe(home);
	expect(result.configRoot).toBe(configRoot);
	expect(result.agentDir).toBe(f.agentDir);
	expect(result.skipsProjectSettings).toBe(true);
	expect(result.homeReads).toEqual([]);
	expect(result.projectReads).toEqual([]);
	expect(await listFiles(home)).toEqual(before);
	expect(await fs.readFile(source, "utf8")).toBe(sourceContent);
	expect(await fs.readFile(strictEvidence, "utf8")).toBe(evidenceContent);
	expect(await fs.readFile(fallbackMarker, "utf8")).toBe(fallbackContent);
});

test("project-isolated workflow threshold ignores a config-root legacy alias of the project source", async () => {
	const f = await fixture();
	const home = path.join(f.root, "home");
	const configRoot = path.join(home, ".gjc");
	const projectDir = path.join(f.cwd, ".gjc");
	const projectLegacy = path.join(projectDir, "settings.json");
	const configLegacy = path.join(configRoot, "settings.json");
	const legacyContent = `${JSON.stringify({ "gjc.deepInterview.ambiguityThreshold": 0.7 })}\n`;
	await fs.mkdir(projectDir, { recursive: true });
	await fs.mkdir(configRoot, { recursive: true });
	await Bun.write(path.join(f.agentDir, "config.yml"), "startup:\n  networkPrewarm: false\n");
	await Bun.write(projectLegacy, legacyContent);
	await fs.link(projectLegacy, configLegacy);
	const beforeHome = await listFiles(home);
	const beforeProject = await listFiles(f.cwd);

	const result = await runIsolatedGlobalSettingsChild({
		fixtureRoot: f.root,
		home,
		projectRoot: f.cwd,
		cwd: f.cwd,
		agentDir: f.agentDir,
		skipProjectSettings: true,
	});
	expect(result.configRoot).toBe(configRoot);
	expect(result.agentDir).toBe(f.agentDir);
	expect(result.skipsProjectSettings).toBe(true);
	expect(result.threshold).toBe(DEFAULT_DEEP_INTERVIEW_AMBIGUITY_THRESHOLD);
	expect(result.thresholdSource).toBe("default");
	expect(result.homeReads).toEqual([]);
	expect(result.projectReads).toEqual([]);
	expect(await listFiles(home)).toEqual(beforeHome);
	expect(await listFiles(f.cwd)).toEqual(beforeProject);
	expect(await fs.readFile(projectLegacy, "utf8")).toBe(legacyContent);
	expect(await fs.readFile(configLegacy, "utf8")).toBe(legacyContent);
});

test("project-isolated settings accept the default global agent directory under the home config root", async () => {
	const f = await fixture({ projectFiles: true });
	const home = path.join(f.root, "home");
	const defaultAgentDir = path.join(home, ".gjc", "agent");
	await fs.mkdir(defaultAgentDir, { recursive: true });
	await Bun.write(path.join(defaultAgentDir, "config.yml"), "startup:\n  networkPrewarm: false\ntemperature: 0.3\n");
	const before = await listFiles(f.cwd);
	const result = await runIsolatedGlobalSettingsChild({
		fixtureRoot: f.root,
		home,
		projectRoot: f.cwd,
		cwd: f.cwd,
		agentDir: f.agentDir,
		skipProjectSettings: true,
		useDefaultAgentDir: true,
	});
	expect(result.home).toBe(home);
	expect(result.configRoot).toBe(path.join(home, ".gjc"));
	expect(result.agentDir).toBe(defaultAgentDir);
	expect(result.skipsProjectSettings).toBe(true);
	expect(result.temperature).toBe(0.3);
	expect(result.projectReads).toEqual([]);
	expect(await listFiles(f.cwd)).toEqual(before);
});

test("project-isolated settings reject an agent directory equal to an existing project settings directory", async () => {
	const f = await fixture();
	const projectSettingsDir = path.join(f.cwd, ".gjc");
	const configContent = "temperature: 0.9\n";
	await fs.mkdir(projectSettingsDir, { recursive: true });
	await Bun.write(path.join(projectSettingsDir, "config.yml"), configContent);
	const before = await listFiles(f.cwd);
	await expect(
		Settings.loadForScope({ cwd: f.cwd, agentDir: projectSettingsDir, skipProjectSettings: true }),
	).rejects.toThrow(/skipProjectSettings cannot use the project settings directory/);
	expect(await listFiles(f.cwd)).toEqual(before);
	expect(await Bun.file(path.join(projectSettingsDir, "config.yml")).text()).toBe(configContent);
});

test("project-isolated settings reject a same-directory agent dir before migrating legacy settings.json", async () => {
	const f = await fixture();
	const projectSettingsDir = path.join(f.cwd, ".gjc");
	const legacyContent = `${JSON.stringify({ "gjc.ralplan.maxIterations": 7 })}\n`;
	await fs.mkdir(projectSettingsDir, { recursive: true });
	await Bun.write(path.join(projectSettingsDir, "settings.json"), legacyContent);
	const before = await listFiles(f.cwd);
	await expect(
		Settings.loadForScope({ cwd: f.cwd, agentDir: projectSettingsDir, skipProjectSettings: true }),
	).rejects.toThrow(/skipProjectSettings cannot use the project settings directory/);
	expect(await listFiles(f.cwd)).toEqual(before);
	expect(await Bun.file(path.join(projectSettingsDir, "settings.json")).text()).toBe(legacyContent);
});

test("project-isolated clone and snapshot reject target cwds whose project settings directory is the agent dir", async () => {
	const f = await fixture();
	const conflictCwd = path.join(f.root, "conflict-project");
	const agentDir = path.join(conflictCwd, ".gjc");
	await fs.mkdir(agentDir, { recursive: true });
	await Bun.write(path.join(agentDir, "config.yml"), "temperature: 0.3\n");
	const scoped = await Settings.loadForScope({ cwd: f.cwd, agentDir, skipProjectSettings: true });
	cleanups.push(() => scoped.close());
	const before = await listFiles(conflictCwd);
	await expect(scoped.cloneForCwd(conflictCwd)).rejects.toThrow(
		/skipProjectSettings cannot use the project settings directory/,
	);
	await expect(scoped.snapshotForCwd(conflictCwd)).rejects.toThrow(
		/skipProjectSettings cannot use the project settings directory/,
	);
	expect(await listFiles(conflictCwd)).toEqual(before);
});

test("an isolated singleton checks the retained profile when a new workspace requests isolation", async () => {
	const f = await fixture();
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			String.raw`
			import * as path from "node:path";
			import { Settings } from "./src/config/settings.ts";
			const root = process.env.HOME;
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, ".gjc");
			const first = await Settings.init({ cwd, agentDir, projectSettings: false, inMemory: true });
			try {
				const reused = await Settings.init({ cwd, agentDir, skipProjectSettings: true, inMemory: true });
				if (reused !== first) throw new Error("Expected the same isolated singleton");
				await Settings.init({ cwd: root, agentDir: path.join(root, "agent"), skipProjectSettings: true });
			} catch (error) {
				if (error.name !== "ProjectSettingsDirectoryConflictError") throw error;
				process.stdout.write("retained-profile-conflict");
			} finally {
				await first.close();
			}
		`,
		],
		{
			cwd: path.resolve(import.meta.dir, ".."),
			env: { ...process.env, HOME: f.root, GJC_CODING_AGENT_DIR: f.agentDir },
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [status, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
	expect(status, err).toBe(0);
	expect(out).toContain("retained-profile-conflict");
});

test("a supplied activation profile cannot reintroduce the current project's YAML", async () => {
	const f = await fixture();
	const profile = path.join(f.cwd, ".gjc");
	await Bun.write(path.join(profile, "config.yml"), "gjc:\n  deepInterview:\n    ambiguityThreshold: 0.7\n");
	expect(await resolveConfiguredAmbiguityThreshold(f.cwd, profile, true)).toBeUndefined();
	expect((await resolveConfiguredAmbiguityThreshold(f.cwd, profile))?.threshold).toBe(0.7);
});

async function runDeepInterviewActivation(options: { explicitProjectAgentDir?: boolean } = {}) {
	const f = await fixture();
	const projectDir = path.join(f.cwd, ".gjc");
	const projectConfig = path.join(projectDir, "config.yml");
	const projectLegacy = path.join(projectDir, "settings.json");
	const migratedMarker = path.join(projectDir, "state", "settings.json.migrated-keys");
	const agentConfig = path.join(f.agentDir, "config.yml");
	await fs.mkdir(path.dirname(migratedMarker), { recursive: true });
	await Bun.write(agentConfig, "gjc:\n  deepInterview:\n    ambiguityThreshold: 0.3\n");
	await Bun.write(projectConfig, "theme:\n  dark: red-claw\n");
	await Bun.write(projectLegacy, JSON.stringify({ "gjc.deepInterview.ambiguityThreshold": 0.7 }));
	await Bun.write(migratedMarker, JSON.stringify(["gjc.ralplan.maxIterations"]));

	const settings = await Settings.loadForScope({ cwd: f.cwd, agentDir: f.agentDir, skipProjectSettings: true });
	cleanups.push(() => settings.close());
	const authStorage = await AuthStorage.create(path.join(f.root, "auth.db"));
	cleanups.push(() => authStorage.close());
	authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	const sessionManager = SessionManager.inMemory(f.cwd);
	const session = new AgentSession({
		ownedAsyncJobManager: new AsyncJobManager({ onJobComplete: () => {} }),
		agent: new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		}),
		sessionManager,
		settings,
		modelRegistry: new ModelRegistry(authStorage),
		...(options.explicitProjectAgentDir ? { agentDir: projectDir } : {}),
	});
	cleanups.push(() => session.dispose());

	const projectSettingsPaths = new Set([projectConfig, projectLegacy, migratedMarker]);
	const touched: string[] = [];
	const record = (value: unknown) => {
		if (typeof value !== "string" && !(value instanceof URL)) return;
		const resolved = path.resolve(value instanceof URL ? value.pathname : value);
		if (projectSettingsPaths.has(resolved)) touched.push(resolved);
	};
	const originalBunFile = Bun.file.bind(Bun) as (...args: unknown[]) => Bun.BunFile;
	vi.spyOn(Bun, "file").mockImplementation(((...args: unknown[]) => {
		record(args[0]);
		return originalBunFile(...args);
	}) as typeof Bun.file);
	const originalStat = fs.stat;
	vi.spyOn(fs, "stat").mockImplementation(((...args: Parameters<typeof originalStat>) => {
		record(args[0]);
		return originalStat.apply(fs, args);
	}) as typeof fs.stat);

	session.agent.emitExternalEvent({
		type: "message_start",
		message: {
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "Run the deep-interview workflow.",
			display: false,
			timestamp: Date.now(),
			details: { name: "deep-interview" },
			attribution: "agent",
		},
	});
	await session.waitForIdle();
	const statePath = modeStatePath(f.cwd, sessionManager.getSessionId(), "deep-interview");
	const deadline = performance.now() + 5_000;
	while (!(await Bun.file(statePath).exists())) {
		if (performance.now() >= deadline) throw new Error("Missing deep-interview activation state");
		await Bun.sleep(10);
	}
	const state = JSON.parse(await fs.readFile(statePath, "utf8")) as {
		threshold?: number;
		threshold_source?: string;
	};
	return { state, touched };
}

test("project-isolated deep-interview activation skips project settings and uses the agent profile", async () => {
	const { state, touched } = await runDeepInterviewActivation();
	expect(state.threshold).toBe(0.3);
	expect(state.threshold_source?.endsWith(path.join("agent", "config.yml"))).toBe(true);
	expect(touched).toEqual([]);
});

test("project-isolated deep-interview activation ignores project YAML when the explicit agent dir collides with it", async () => {
	const { state, touched } = await runDeepInterviewActivation({ explicitProjectAgentDir: true });
	expect(state.threshold).toBe(DEFAULT_DEEP_INTERVIEW_AMBIGUITY_THRESHOLD);
	expect(state.threshold_source).toBe("default");
	expect(touched).toEqual([]);
});

test("normal settings scope preserves same-path agent and project settings directory behavior", async () => {
	const f = await fixture();
	const projectSettingsDir = path.join(f.cwd, ".gjc");
	await fs.mkdir(projectSettingsDir, { recursive: true });
	await Bun.write(path.join(projectSettingsDir, "config.yml"), "temperature: 0.9\n");
	const settings = await Settings.loadForScope({ cwd: f.cwd, agentDir: projectSettingsDir });
	cleanups.push(() => settings.close());
	expect(settings.skipsProjectSettings).toBe(false);
	expect(settings.get("temperature")).toBe(0.9);
});

const CLI_ENTRY = path.resolve(import.meta.dir, "../src/cli.ts");
const SKIP_PROJECT_SETTINGS_ENV = "GJC_SKIP_PROJECT_SETTINGS";

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function cliEnv(
	f: { root: string; agentDir: string },
	home: string,
	options: { agentDir?: boolean; extra?: Record<string, string> } = {},
): Record<string, string> {
	const tmpDir = path.join(f.root, "tmp");
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		USERPROFILE: home,
		TMPDIR: tmpDir,
		XDG_CACHE_HOME: path.join(tmpDir, "cache"),
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_DATA_HOME: path.join(home, ".local", "share"),
		XDG_STATE_HOME: path.join(home, ".local", "state"),
		BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
		GJC_LOG_DIR: path.join(f.root, "logs"),
		...(options.agentDir ? { GJC_CODING_AGENT_DIR: f.agentDir, PI_CODING_AGENT_DIR: f.agentDir } : {}),
		...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "" } : {}),
		...(options.extra ?? {}),
	};
}

function parseCliJson(text: string): Record<string, unknown> {
	for (const line of text
		.split("\n")
		.map(entry => entry.trim())
		.filter(entry => entry.startsWith("{"))) {
		try {
			const parsed = JSON.parse(line) as Record<string, unknown>;
			if (parsed.verb === "read" || parsed.skill === "deep-interview") return parsed;
		} catch {
			// Ignore non-payload lines that happen to start with a brace.
		}
	}
	throw new Error(`Expected deep-interview JSON output, got: ${text}`);
}

interface CliFixture extends SettingsFixture {
	home: string;
	projectDir: string;
	legacy: string;
	legacyContent: string;
	projectConfig: string;
	migratedMarker: string;
}

async function prepareCliFixture(): Promise<CliFixture> {
	const f = await fixture();
	cleanups.push(() => disposeAllShellSessions());
	const home = path.join(f.root, "home");
	await Promise.all([
		fs.mkdir(home, { recursive: true }),
		fs.mkdir(path.join(f.root, "tmp"), { recursive: true }),
		fs.mkdir(path.join(f.root, "logs"), { recursive: true }),
	]);
	const projectDir = path.join(f.cwd, ".gjc");
	const legacy = path.join(projectDir, "settings.json");
	const projectConfig = path.join(projectDir, "config.yml");
	const migratedMarker = path.join(projectDir, "state", "settings.json.migrated-keys");
	const legacyContent = `${JSON.stringify({ "gjc.deepInterview.ambiguityThreshold": 0.7 })}\n`;
	await fs.mkdir(projectDir, { recursive: true });
	await Bun.write(legacy, legacyContent);
	await Bun.write(
		path.join(f.agentDir, "config.yml"),
		"startup:\n  networkPrewarm: false\ngjc:\n  deepInterview:\n    ambiguityThreshold: 0.3\n",
	);
	return { ...f, home, projectDir, legacy, legacyContent, projectConfig, migratedMarker };
}

async function runCliViaBash(options: {
	fixture: CliFixture;
	sessionId: string;
	skipProjectSettings: boolean;
	args: string[];
	env?: Record<string, string>;
}) {
	const { fixture: f } = options;
	const shellConfig = stubBashExecutorSettings.getShellConfig();
	const session = {
		cwd: f.cwd,
		getSessionFile: () => null,
		getSessionId: () => options.sessionId,
		getSessionAgentDir: () => f.agentDir,
		settings: {
			get: () => undefined,
			has: () => false,
			getAgentDir: () => f.agentDir,
			getBashInterceptorRules: () => [],
			...stubBashExecutorSettings,
			skipsProjectSettings: options.skipProjectSettings,
			getShellConfig: () => ({
				...shellConfig,
				env: { ...shellConfig.env, HOME: f.home, USERPROFILE: f.home },
			}),
		},
	} as unknown as ToolSession;
	const command = [process.execPath, "--no-env-file", CLI_ENTRY, "deep-interview", ...options.args]
		.map(shellQuote)
		.join(" ");
	const result = await new BashTool(session).execute("cli-test", {
		command,
		cwd: f.cwd,
		env: cliEnv(f, f.home, { extra: options.env }),
	});
	const text = result.content.find(block => block.type === "text")?.text ?? "";
	return parseCliJson(text);
}

async function runCliDirect(options: {
	fixture: CliFixture;
	args: string[];
	env?: Record<string, string>;
	includeAgentDir?: boolean;
}) {
	const { fixture: f } = options;
	const child = Bun.spawn([process.execPath, "--no-env-file", CLI_ENTRY, "deep-interview", ...options.args], {
		cwd: f.cwd,
		env: cliEnv(f, f.home, { agentDir: options.includeAgentDir !== false, extra: options.env }),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`Direct deep-interview CLI failed (${exitCode}): ${stderr}\n${stdout}`);
	return parseCliJson(stdout);
}

test("separate CLI read via BashTool isolates project settings for an isolated session", async () => {
	const f = await prepareCliFixture();
	const before = await listFiles(f.cwd);

	const read = await runCliViaBash({
		fixture: f,
		sessionId: "isolated-read",
		skipProjectSettings: true,
		args: ["read", "--json", "--session-id", "isolated-read"],
	});
	expect(read.ok).toBe(true);
	expect(read.verb).toBe("read");
	expect(read.session_id).toBe("isolated-read");
	expect(read.exists).toBe(false);
	expect(await fs.readFile(f.legacy, "utf8")).toBe(f.legacyContent);
	expect(await Bun.file(f.projectConfig).exists()).toBe(false);
	expect(await Bun.file(f.migratedMarker).exists()).toBe(false);
	expect(await listFiles(f.cwd)).toEqual(before);

	const kickoff = await runCliViaBash({
		fixture: f,
		sessionId: "isolated-kickoff",
		skipProjectSettings: true,
		args: ["--json", "--session-id", "isolated-kickoff", "Build a widget"],
	});
	expect(kickoff.threshold).toBe(0.3);
	expect(String(kickoff.threshold_source).endsWith(path.join("agent", "config.yml"))).toBe(true);
	expect(await fs.readFile(f.legacy, "utf8")).toBe(f.legacyContent);
	expect(await Bun.file(f.projectConfig).exists()).toBe(false);
	expect(await Bun.file(f.migratedMarker).exists()).toBe(false);
}, 60_000);

test("BashTool normal session CLI migrates project legacy settings and prefers project threshold", async () => {
	const f = await prepareCliFixture();

	const read = await runCliViaBash({
		fixture: f,
		sessionId: "normal-read",
		skipProjectSettings: false,
		args: ["read", "--json", "--session-id", "normal-read"],
	});
	expect(read.ok).toBe(true);
	expect(read.verb).toBe("read");
	expect(read.session_id).toBe("normal-read");
	expect(await fs.readFile(f.legacy, "utf8")).toBe(f.legacyContent);
	expect(await Bun.file(f.projectConfig).text()).toContain("ambiguityThreshold: 0.7");
	expect(await Bun.file(f.migratedMarker).text()).toContain("gjc.deepInterview.ambiguityThreshold");

	const kickoff = await runCliViaBash({
		fixture: f,
		sessionId: "normal-kickoff",
		skipProjectSettings: false,
		args: ["--json", "--session-id", "normal-kickoff", "Build a widget"],
	});
	expect(kickoff.threshold).toBe(0.7);
	expect(String(kickoff.threshold_source).endsWith(path.join(".gjc", "config.yml"))).toBe(true);
}, 60_000);

test("direct deep-interview CLI without GJC_SKIP_PROJECT_SETTINGS migrates project legacy settings", async () => {
	const f = await prepareCliFixture();

	const read = await runCliDirect({
		fixture: f,
		args: ["read", "--json", "--session-id", "direct-read"],
	});
	expect(read.ok).toBe(true);
	expect(read.verb).toBe("read");
	expect(read.session_id).toBe("direct-read");
	expect(await fs.readFile(f.legacy, "utf8")).toBe(f.legacyContent);
	expect(await Bun.file(f.projectConfig).text()).toContain("ambiguityThreshold: 0.7");
	expect(await Bun.file(f.migratedMarker).text()).toContain("gjc.deepInterview.ambiguityThreshold");

	const kickoff = await runCliDirect({
		fixture: f,
		args: ["--json", "--session-id", "direct-kickoff", "Build a widget"],
	});
	expect(kickoff.threshold).toBe(0.7);
	expect(String(kickoff.threshold_source).endsWith(path.join(".gjc", "config.yml"))).toBe(true);
}, 60_000);

test("BashTool session policy overrides conflicting GJC_SKIP_PROJECT_SETTINGS across isolated, normal, isolated runs", async () => {
	const f = await prepareCliFixture();

	const first = await runCliViaBash({
		fixture: f,
		sessionId: "order",
		skipProjectSettings: true,
		args: ["read", "--json", "--session-id", "order"],
		env: { [SKIP_PROJECT_SETTINGS_ENV]: "0" },
	});
	expect(first.ok).toBe(true);
	expect(await Bun.file(f.projectConfig).exists()).toBe(false);
	expect(await Bun.file(f.migratedMarker).exists()).toBe(false);

	const second = await runCliViaBash({
		fixture: f,
		sessionId: "order",
		skipProjectSettings: false,
		args: ["read", "--json", "--session-id", "order"],
		env: { [SKIP_PROJECT_SETTINGS_ENV]: "1" },
	});
	expect(second.ok).toBe(true);
	const migratedConfig = await Bun.file(f.projectConfig).text();
	expect(migratedConfig).toContain("ambiguityThreshold: 0.7");
	expect(await Bun.file(f.migratedMarker).exists()).toBe(true);

	const third = await runCliViaBash({
		fixture: f,
		sessionId: "order",
		skipProjectSettings: true,
		args: ["--json", "--session-id", "order", "Build a widget"],
		env: { [SKIP_PROJECT_SETTINGS_ENV]: "0" },
	});
	expect(third.threshold).toBe(0.3);
	expect(String(third.threshold_source).endsWith(path.join("agent", "config.yml"))).toBe(true);
	expect(await Bun.file(f.projectConfig).text()).toBe(migratedConfig);
	expect(await fs.readFile(f.legacy, "utf8")).toBe(f.legacyContent);
}, 60_000);

async function createAgentSessionForTest(
	f: SettingsFixture,
	settings: Settings,
	options: { agentDir?: string; toolRegistry?: Map<string, AgentTool>; confined?: boolean } = {},
): Promise<AgentSession> {
	const authStorage = await AuthStorage.create(path.join(f.root, "auth.db"));
	cleanups.push(() => authStorage.close());
	authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic model to exist");
	const sessionManager = SessionManager.inMemory(f.cwd);
	if (options.confined) sessionManager.confineToCwd();
	const session = new AgentSession({
		ownedAsyncJobManager: new AsyncJobManager({ onJobComplete: () => {} }),
		agent: new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		}),
		sessionManager,
		settings,
		modelRegistry: new ModelRegistry(authStorage),
		...(options.agentDir ? { agentDir: options.agentDir } : {}),
		...(options.toolRegistry ? { toolRegistry: options.toolRegistry } : {}),
	});
	cleanups.push(() => session.dispose());
	return session;
}

async function prepareUltragoalBudgetFixture(
	cwd: string,
	agentDir: string,
	projectBudget: number,
	agentBudget: number,
) {
	await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
	await Bun.write(path.join(cwd, ".gjc", "config.yml"), `gjc:\n  ultragoal:\n    nudgeBudget: ${projectBudget}\n`);
	await Bun.write(
		path.join(agentDir, "config.yml"),
		`startup:\n  networkPrewarm: false\ngjc:\n  ultragoal:\n    nudgeBudget: ${agentBudget}\n`,
	);
}

for (const confined of [false, true]) {
	test(`SDK initial ask guard ignores project nudge budget (confined: ${confined})`, async () => {
		const f = await fixture();
		await prepareUltragoalBudgetFixture(f.cwd, f.agentDir, 5, 0);
		const settings = await Settings.loadForScope({
			cwd: f.cwd,
			agentDir: f.agentDir,
			skipProjectSettings: !confined,
		});
		cleanups.push(() => settings.close());
		const authStorage = await AuthStorage.create(path.join(f.root, "auth.db"));
		cleanups.push(() => authStorage.close());
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		const sessionManager = SessionManager.inMemory(f.cwd);
		if (confined) sessionManager.confineToCwd();
		const modelRegistry = new ModelRegistry(authStorage);
		cleanups.push(() => modelRegistry.dispose());
		// Capture the SDK's guard before AgentSession replaces the agent's initial tool set.
		const stateDescriptor = Object.getOwnPropertyDescriptor(Agent.prototype, "state");
		if (!stateDescriptor?.get) throw new Error("Expected Agent.state getter");
		const stateGetter = stateDescriptor.get as (this: Agent) => { tools: AgentTool[] };
		let initialAsk: AgentTool | undefined;
		Object.defineProperty(Agent.prototype, "state", {
			...stateDescriptor,
			get(this: Agent) {
				const state = stateGetter.call(this);
				initialAsk ??= state.tools.find(tool => tool.name === "ask");
				return state;
			},
		});
		cleanups.push(() => {
			Object.defineProperty(Agent.prototype, "state", stateDescriptor);
		});
		const { session } = await createAgentSession({
			cwd: f.cwd,
			agentDir: f.agentDir,
			sessionManager,
			settings,
			authStorage,
			modelRegistry,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			hasUI: true,
			toolNames: ["ask"],
			strictToolAllowlist: ["ask"],
			systemPrompt: ["Test"],
			disableExtensionDiscovery: true,
			loadGjcPlugins: false,
			enableMcpAutoload: false,
			enableLsp: false,
			skipPythonPreflight: true,
			deferOptionalModelRefresh: true,
			deferMemoryBackendStartup: true,
			sdkHostModeSupported: false,
			notificationHostModeSupported: false,
		});
		cleanups.push(() => session.dispose());
		Object.defineProperty(Agent.prototype, "state", stateDescriptor);
		const ask = initialAsk;
		if (!ask) throw new Error("Expected ask in the initial SDK tool set");
		const sessionId = sessionManager.getSessionId();
		await createUltragoalPlan({ cwd: f.cwd, brief: "Implement the story", sessionId });
		await expect(
			ask.execute("call", {
				questions: [{ id: "q", question: "Which option?", options: [{ label: "First" }, { label: "Second" }] }],
			}),
		).rejects.toThrow(/record-review-blockers/);
		const ledger = await readUltragoalLedger(f.cwd, sessionId);
		expect(ledger.filter(event => event.event === "nudge")).toEqual([]);
	}, 60_000);

	test(`AskTool consumes session isolation policy for the ultragoal nudge budget (confined: ${confined})`, async () => {
		const f = await fixture();
		const sessionId = "ask-policy-builtin";
		await prepareUltragoalBudgetFixture(f.cwd, f.agentDir, 5, 0);
		await createUltragoalPlan({ cwd: f.cwd, brief: "Implement the story", sessionId });
		const settings = {
			skipsProjectSettings: !confined,
			getAgentDir: () => f.agentDir,
			get: () => undefined,
			has: () => false,
		} as unknown as Settings;
		const tool = new AskTool({
			cwd: f.cwd,
			filesystemRoot: confined ? f.cwd : undefined,
			hasUI: true,
			getSessionFile: () => null,
			getSessionId: () => sessionId,
			getSessionAgentDir: () => f.agentDir,
			settings,
		} as unknown as ToolSession);

		await expect(tool.execute("call", {} as never)).rejects.toThrow(/record-review-blockers/);
		const ledger = await readUltragoalLedger(f.cwd, sessionId);
		expect(ledger.filter(event => event.event === "nudge")).toEqual([]);
	});

	test(`agent-session ask wrapper forwards session isolation policy to the ultragoal guard (confined: ${confined})`, async () => {
		const f = await fixture();
		await prepareUltragoalBudgetFixture(f.cwd, f.agentDir, 5, 0);
		const settings = confined
			? Settings.isolated()
			: await Settings.loadForScope({ cwd: f.cwd, agentDir: f.agentDir, skipProjectSettings: true });
		cleanups.push(() => settings.close());
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "asked" }], details: {} }));
		const askTool = {
			name: "ask",
			label: "Ask",
			summary: "Ask",
			description: "Ask",
			parameters: {} as never,
			strict: true,
			execute,
		} as unknown as AgentTool;
		const session = await createAgentSessionForTest(f, settings, {
			agentDir: f.agentDir,
			toolRegistry: new Map([["ask", askTool]]),
			confined,
		});
		const sessionId = session.sessionManager.getSessionId();
		await createUltragoalPlan({ cwd: f.cwd, brief: "Implement the story", sessionId });

		const guarded = session.getToolForExecution("ask");
		expect(guarded).toBeDefined();
		await expect(guarded!.execute("call", {} as never)).rejects.toThrow(/record-review-blockers/);
		expect(execute).not.toHaveBeenCalled();
		const ledger = await readUltragoalLedger(f.cwd, sessionId);
		expect(ledger.filter(event => event.event === "nudge")).toEqual([]);
	});
}

test("SDK direct shell forwards the effective session profile and isolation policy to deep-interview", async () => {
	const f = await fixture();
	cleanups.push(() => disposeAllShellSessions());
	const home = path.join(f.root, "home");
	const tmpDir = path.join(f.root, "tmp");
	const logDir = path.join(f.root, "logs");
	await Promise.all([
		fs.mkdir(home, { recursive: true }),
		fs.mkdir(tmpDir, { recursive: true }),
		fs.mkdir(logDir, { recursive: true }),
	]);
	const projectDir = path.join(f.cwd, ".gjc");
	const legacy = path.join(projectDir, "settings.json");
	const projectConfig = path.join(projectDir, "config.yml");
	const migratedMarker = path.join(projectDir, "state", "settings.json.migrated-keys");
	const legacyContent = `${JSON.stringify({ "gjc.deepInterview.ambiguityThreshold": 0.7 })}\n`;
	await fs.mkdir(projectDir, { recursive: true });
	await Bun.write(legacy, legacyContent);
	await Bun.write(
		path.join(f.agentDir, "config.yml"),
		"startup:\n  networkPrewarm: false\ngjc:\n  deepInterview:\n    ambiguityThreshold: 0.3\n",
	);
	const settings = await Settings.loadForScope({ cwd: f.cwd, agentDir: f.agentDir, skipProjectSettings: true });
	cleanups.push(() => settings.close());
	const session = await createAgentSessionForTest(f, settings, { agentDir: f.agentDir });
	const command = [
		`HOME=${shellQuote(home)}`,
		`USERPROFILE=${shellQuote(home)}`,
		`TMPDIR=${shellQuote(tmpDir)}`,
		`XDG_CACHE_HOME=${shellQuote(path.join(tmpDir, "cache"))}`,
		`XDG_CONFIG_HOME=${shellQuote(path.join(home, ".config"))}`,
		`XDG_DATA_HOME=${shellQuote(path.join(home, ".local", "share"))}`,
		`XDG_STATE_HOME=${shellQuote(path.join(home, ".local", "state"))}`,
		`GJC_LOG_DIR=${shellQuote(logDir)}`,
		"BUN_RUNTIME_TRANSPILER_CACHE_PATH=0",
		shellQuote(process.execPath),
		"--no-env-file",
		shellQuote(CLI_ENTRY),
		"deep-interview",
		"--json",
		"--session-id",
		"direct-shell",
		shellQuote("Build a widget"),
	].join(" ");

	const result = await session.executeBash(command);
	expect(result.exitCode).toBe(0);
	const kickoff = parseCliJson(result.output);
	expect(kickoff.threshold).toBe(0.3);
	expect(String(kickoff.threshold_source).endsWith(path.join("agent", "config.yml"))).toBe(true);
	expect(await fs.readFile(legacy, "utf8")).toBe(legacyContent);
	expect(await Bun.file(projectConfig).exists()).toBe(false);
	expect(await Bun.file(migratedMarker).exists()).toBe(false);
}, 60_000);

async function runSdkDirectShellDeepInterview(options: {
	skipProjectSettings: boolean;
	noEnvFile: boolean;
	sessionId: string;
	projectDotenv?: (f: SettingsFixture) => string;
}) {
	const f = await fixture();
	cleanups.push(() => disposeAllShellSessions());
	const home = path.join(f.root, "home");
	const tmpDir = path.join(f.root, "tmp");
	const logDir = path.join(f.root, "logs");
	await Promise.all([
		fs.mkdir(home, { recursive: true }),
		fs.mkdir(tmpDir, { recursive: true }),
		fs.mkdir(logDir, { recursive: true }),
		fs.mkdir(path.join(home, ".gjc", "agent"), { recursive: true }),
	]);
	if (options.projectDotenv) await Bun.write(path.join(f.cwd, ".env"), options.projectDotenv(f));
	await Bun.write(
		path.join(f.agentDir, "config.yml"),
		"startup:\n  networkPrewarm: false\ngjc:\n  deepInterview:\n    ambiguityThreshold: 0.3\n",
	);
	await Bun.write(
		path.join(home, ".gjc", "agent", "config.yml"),
		"startup:\n  networkPrewarm: false\ngjc:\n  deepInterview:\n    ambiguityThreshold: 0.8\n",
	);
	const settings = await Settings.loadForScope({
		cwd: f.cwd,
		agentDir: f.agentDir,
		skipProjectSettings: options.skipProjectSettings,
	});
	cleanups.push(() => settings.close());
	const session = await createAgentSessionForTest(f, settings, { agentDir: f.agentDir });
	const command = [
		`HOME=${shellQuote(home)}`,
		`USERPROFILE=${shellQuote(home)}`,
		`TMPDIR=${shellQuote(tmpDir)}`,
		`XDG_CACHE_HOME=${shellQuote(path.join(tmpDir, "cache"))}`,
		`XDG_CONFIG_HOME=${shellQuote(path.join(home, ".config"))}`,
		`XDG_DATA_HOME=${shellQuote(path.join(home, ".local", "share"))}`,
		`XDG_STATE_HOME=${shellQuote(path.join(home, ".local", "state"))}`,
		`GJC_LOG_DIR=${shellQuote(logDir)}`,
		"BUN_RUNTIME_TRANSPILER_CACHE_PATH=0",
		"PI_CODING_AGENT_DIR=",
		shellQuote(process.execPath),
		...(options.noEnvFile ? ["--no-env-file"] : []),
		shellQuote(CLI_ENTRY),
		"deep-interview",
		"--json",
		"--session-id",
		options.sessionId,
		shellQuote("Build a widget"),
	].join(" ");

	const result = await session.executeBash(command);
	expect(result.exitCode).toBe(0);
	return { f, home, kickoff: parseCliJson(result.output) };
}

test("SDK direct shell keeps an inherited isolated profile against a same-value project dotenv declaration", async () => {
	const { kickoff } = await runSdkDirectShellDeepInterview({
		skipProjectSettings: true,
		noEnvFile: false,
		sessionId: "direct-shell-dotenv-same",
		projectDotenv: target => `GJC_CODING_AGENT_DIR=${target.agentDir}\n`,
	});
	expect(kickoff.threshold).toBe(0.3);
	expect(String(kickoff.threshold_source).endsWith(path.join("agent", "config.yml"))).toBe(true);
}, 60_000);

test("SDK direct shell keeps an inherited isolated profile against a dynamic project dotenv declaration", async () => {
	const { kickoff } = await runSdkDirectShellDeepInterview({
		skipProjectSettings: true,
		noEnvFile: true,
		sessionId: "direct-shell-dotenv-dynamic",
		projectDotenv: target => `PROJECT_AGENT_DIR=${target.agentDir}\nGJC_CODING_AGENT_DIR=$PROJECT_AGENT_DIR\n`,
	});
	expect(kickoff.threshold).toBe(0.3);
	expect(String(kickoff.threshold_source).endsWith(path.join("agent", "config.yml"))).toBe(true);
}, 60_000);

test("non-isolated SDK direct shell keeps project dotenv protection when the profile declaration conflicts", async () => {
	const { kickoff } = await runSdkDirectShellDeepInterview({
		skipProjectSettings: false,
		noEnvFile: false,
		sessionId: "direct-shell-dotenv-normal",
		projectDotenv: target => `GJC_CODING_AGENT_DIR=${target.agentDir}\n${SKIP_PROJECT_SETTINGS_ENV}=1\n`,
	});
	expect(kickoff.threshold).toBe(0.8);
	expect(String(kickoff.threshold_source).endsWith(path.join("agent", "config.yml"))).toBe(true);
}, 60_000);

test("isolated child CLI still rejects a profile supplied only by project dotenv", async () => {
	const f = await prepareCliFixture();
	await fs.mkdir(path.join(f.home, ".gjc", "agent"), { recursive: true });
	await Bun.write(
		path.join(f.home, ".gjc", "agent", "config.yml"),
		"startup:\n  networkPrewarm: false\ngjc:\n  deepInterview:\n    ambiguityThreshold: 0.8\n",
	);
	await Bun.write(path.join(f.cwd, ".env"), `GJC_CODING_AGENT_DIR=${f.agentDir}\n`);
	const kickoff = await runCliDirect({
		fixture: f,
		args: ["--json", "--session-id", "direct-dotenv-only", "Build a widget"],
		env: { [SKIP_PROJECT_SETTINGS_ENV]: "1" },
		includeAgentDir: false,
	});
	expect(kickoff.threshold).toBe(0.8);
}, 60_000);
