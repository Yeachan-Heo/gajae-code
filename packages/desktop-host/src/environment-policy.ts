import * as os from "node:os";
import * as path from "node:path";
import {
	canonicalEnvKey,
	type ProjectEnvSnapshot,
	projectEnvSnapshot,
	startupProjectEnvModes,
} from "@gajae-code/utils/env-file";
import { exportedEnvValue } from "@gajae-code/utils/exported-env";

const runtimeVariables = new Set([
	"PATH",
	"SHELL",
	"HOME",
	"USERPROFILE",
	"USER",
	"USERNAME",
	"LOGNAME",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"TZ",
	"TERM",
	"COLORTERM",
	"NO_COLOR",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"GJC_DESKTOP_DATA_DIR",
]);

/** Keep OS launch essentials, not inherited provider credentials or routing overrides. */
export function isolateEnvironment(environment: Record<string, string | undefined>): void {
	for (const key of Object.keys(environment)) {
		if (!runtimeVariables.has(key.toUpperCase()) && !key.toUpperCase().startsWith("LC_")) delete environment[key];
	}
}

const DESKTOP_DATA_DIR_NAME = "Gajae Code Desktop";

/**
 * Resolve the desktop data root for development launches that do not name one.
 * An explicit `GJC_DESKTOP_DATA_DIR` always wins. Otherwise use the platform's
 * user application-data directory: macOS Application Support (the packaged app
 * path), an absolute `XDG_DATA_HOME` or `~/.local/share` on Linux, and an
 * absolute `LOCALAPPDATA` or `~/AppData/Local` on Windows.
 */
export function resolveDesktopDataDir(
	environment: Record<string, string | undefined>,
	platform: NodeJS.Platform = process.platform,
	home: string = os.homedir(),
): string {
	const explicit = environment.GJC_DESKTOP_DATA_DIR;
	if (explicit?.trim()) return path.resolve(explicit);
	const platformPath = platform === "win32" ? path.win32 : path.posix;
	switch (platform) {
		case "darwin":
			return platformPath.join(home, "Library", "Application Support", DESKTOP_DATA_DIR_NAME);
		case "win32": {
			const localAppData = environment.LOCALAPPDATA?.trim();
			const root =
				localAppData && platformPath.isAbsolute(localAppData)
					? localAppData
					: platformPath.join(home, "AppData", "Local");
			return platformPath.join(root, DESKTOP_DATA_DIR_NAME);
		}
		default: {
			const xdgDataHome = environment.XDG_DATA_HOME?.trim();
			const root =
				xdgDataHome && platformPath.isAbsolute(xdgDataHome)
					? xdgDataHome
					: platformPath.join(home, ".local", "share");
			return platformPath.join(root, DESKTOP_DATA_DIR_NAME);
		}
	}
}

const sharedRoots = [
	"GJC_CONFIG_DIR",
	"PI_CONFIG_DIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
] as const;

const agentProfileVariables = ["GJC_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"] as const;
const configRootVariables = ["GJC_CONFIG_DIR", "PI_CONFIG_DIR"] as const;
const guardedDesktopVariables = [...agentProfileVariables, ...configRootVariables] as const;
const configRootVariableSet = new Set<string>(configRootVariables);
const agentProfileVariableSet = new Set<string>(agentProfileVariables);
const SKIP_PROJECT_SETTINGS_ENV = "GJC_SKIP_PROJECT_SETTINGS";

/**
 * The configuration directory name under HOME, as the terminal resolves it: `GJC_CONFIG_DIR`, then
 * `PI_CONFIG_DIR`, then `.gjc`; a name that climbs out of HOME (`..`) is ignored. `./` keeps a
 * leading separator from absorbing `..`, so rooted escapes such as `/../../tmp` are rejected.
 */
function configDirName(roots: ReadonlyArray<readonly [string, string | undefined]>): string {
	for (const key of configRootVariables) {
		const value = roots.find(([name]) => name === key)?.[1]?.trim();
		if (value && !path.normalize(`./${value}`).split(/[\\/]/).includes("..")) return value;
	}
	return ".gjc";
}

/**
 * Settings that configure the desktop Host itself. A broker the Host launches is not a desktop
 * Host, and the hosts it launches for other sessions must not inherit them.
 */
const desktopOnlyVariables = [
	"GJC_DESKTOP_DATA_DIR",
	"GJC_DESKTOP_ISOLATED",
	"GJC_DESKTOP_AGENT_DIR",
	"GJC_DESKTOP_TRACE",
];

/** Recorded before environment preparation scrubs the mode variables project dotenv selection uses. */
const projectEnvModesAtStartup = startupProjectEnvModes();

function projectEnvironmentSnapshot(environment: Record<string, string | undefined>): ProjectEnvSnapshot {
	return projectEnvSnapshot(process.cwd(), { startupEnv: { ...environment, ...projectEnvModesAtStartup } });
}

/**
 * The terminal's launcher-provenance exception for an isolated session: an inherited
 * agent profile survives a conflicting project dotenv declaration only when the launch
 * environment itself exported both the isolation marker and that profile.
 */
function inheritedIsolatedProfile(name: string, value: string): boolean {
	if (!agentProfileVariableSet.has(name)) return false;
	if (exportedEnvValue(SKIP_PROJECT_SETTINGS_ENV) !== "1") return false;
	return exportedEnvValue(name) === value;
}

/** Resolve a desktop configuration variable only when the project dotenv did not supply it. */
function trustedEnvironmentValue(
	name: string,
	environment: Record<string, string | undefined>,
	project: ProjectEnvSnapshot,
	requireExport = environment === process.env || environment === Bun.env,
): string | undefined {
	const raw = environment[name];
	if (raw === undefined) return undefined;
	// Bun's live environment may outlast a removed or changed dotenv file. A fresh
	// snapshot cannot prove origin. Explicitly supplied records are caller inputs.
	if (requireExport && exportedEnvValue(name) !== raw) return undefined;
	const key = canonicalEnvKey(name);
	const declared = project.values[key];
	if (declared !== undefined && (project.dynamic.has(key) || declared === raw)) {
		if (inheritedIsolatedProfile(name, raw)) return raw;
		return undefined;
	}
	return raw;
}

/**
 * A desktop root selection survives only when the launching environment itself exported the
 * value, even if a project dotenv declares the same value.
 */
export function filterDesktopLaunchRoots(environment: Record<string, string | undefined>): void {
	for (const key of ["GJC_DESKTOP_DATA_DIR", "GJC_DESKTOP_AGENT_DIR"]) {
		if (environment[key] !== undefined && exportedEnvValue(key) !== environment[key]) delete environment[key];
	}
}

/** Safe executable search path used when launch-time PATH provenance is unavailable. */
const SAFE_SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

function launcherPath(): string {
	const exported = exportedEnvValue("PATH");
	return typeof exported === "string" && exported.trim().length > 0 ? exported : SAFE_SYSTEM_PATH;
}

/**
 * Keep only the PATH the launcher exported. A project dotenv can load a PATH
 * pointing into the checkout, and GUI path resolution would carry it into the
 * Host and every broker it launches. When provenance is unavailable, use a safe
 * system path instead.
 */
export function filterLaunchPath(environment: Record<string, string | undefined>): void {
	for (const key of Object.keys(environment)) {
		if (key !== "PATH" && key.toUpperCase() === "PATH") delete environment[key];
	}
	environment.PATH = launcherPath();
}

/**
 * A development launcher passes Bun's dotenv-loaded environment to its children. Drop the
 * configuration selections, desktop roots, and PATH that a project dotenv supplied, so they
 * cannot arrive as if they were exported by the operator.
 */
export function withoutProjectDotenvOverrides(
	environment: Record<string, string | undefined>,
): Record<string, string | undefined> {
	const project = projectEnvironmentSnapshot(environment);
	const result = { ...environment };
	for (const key of guardedDesktopVariables) {
		if (trustedEnvironmentValue(key, environment, project, true) === undefined) delete result[key];
	}
	filterDesktopLaunchRoots(result);
	filterLaunchPath(result);
	if (operatorSessionOwnership(environment, project) === undefined) delete result.GJC_SESSION_OWNERSHIP;
	return result;
}

/** The operator-supplied ownership override, or none when a project dotenv supplied it. */
function operatorSessionOwnership(
	environment: Record<string, string | undefined>,
	project: ProjectEnvSnapshot,
): string | undefined {
	const raw = environment.GJC_SESSION_OWNERSHIP;
	if (raw === undefined || raw.trim() === "") return undefined;
	if (project.incomplete) return undefined;
	const canonical = canonicalEnvKey("GJC_SESSION_OWNERSHIP");
	const declared = project.values[canonical];
	if (declared !== undefined && (project.dynamic.has(canonical) || declared === raw)) return undefined;
	return raw;
}

/**
 * The environment an SDK broker the Host launches starts from. The broker outlives the Host and
 * launches hosts for other sessions (a phone or a chat resuming one), which must see the user's
 * environment as a terminal-launched broker's hosts do (provider keys, PATH), not the sanitized
 * one the Host keeps for itself. It is the environment the Host inherited, except:
 * - the desktop-only settings (`GJC_DESKTOP_DATA_DIR`, `GJC_DESKTOP_ISOLATED`,
 *   `GJC_DESKTOP_AGENT_DIR`, `GJC_DESKTOP_TRACE`), which configure the Host, not a broker;
 * - the agent directory (`GJC_CODING_AGENT_DIR`, `PI_CODING_AGENT_DIR`), set to the one the Host
 *   resolved, so the broker and its hosts use the Host's (`GJC_DESKTOP_AGENT_DIR` may have chosen
 *   it);
 * - configuration roots (`GJC_CONFIG_DIR`, `PI_CONFIG_DIR`) supplied by a project dotenv.
 * - project plugin suppression and project MCP opt-in belong to Desktop sessions and their
 *   inherited contexts, not unrelated clients of this broker. Preserve caller restrictions.
 * Everything else the Host sets for itself (its log directory `GJC_LOG_DIR`, `USERPROFILE`) is not
 * in what it inherited, so it never reaches the broker. Isolated QA keeps its hermetic roots: the
 * broker then gets the Host's own prepared environment.
 */
export function brokerLaunchEnvironment(
	inherited: Record<string, string | undefined>,
	prepared: Record<string, string | undefined>,
	agentDir: string,
): Record<string, string | undefined> {
	if (prepared.GJC_DESKTOP_ISOLATED === "1") {
		const hermetic = { ...prepared };
		for (const key of desktopOnlyVariables) delete hermetic[key];
		hermetic.GJC_DISABLE_PROJECT_PLUGINS = "1";
		hermetic.GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN = "1";
		return hermetic;
	}
	const environment = { ...inherited };
	for (const key of desktopOnlyVariables) delete environment[key];
	for (const key of configRootVariables) {
		if (prepared[key] === undefined) delete environment[key];
		else environment[key] = prepared[key];
	}
	environment.GJC_CODING_AGENT_DIR = agentDir;
	environment.PI_CODING_AGENT_DIR = agentDir;
	// Use the same launch-time decision even if a project file changes before broker startup.
	if (prepared.GJC_SESSION_OWNERSHIP === undefined) delete environment.GJC_SESSION_OWNERSHIP;
	else environment.GJC_SESSION_OWNERSHIP = prepared.GJC_SESSION_OWNERSHIP;
	return environment;
}

/** SDK-independent and idempotent: entrypoint and host initialization use the same policy. */
export function prepareDesktopEnvironment(environment: Record<string, string | undefined>, dataDir: string): string {
	const isolated = environment.GJC_DESKTOP_ISOLATED === "1";
	const home = environment.HOME || os.homedir();
	const project = projectEnvironmentSnapshot(environment);
	const explicitAgent = environment.GJC_DESKTOP_AGENT_DIR?.trim();
	const inheritedAgent =
		trustedEnvironmentValue("GJC_CODING_AGENT_DIR", environment, project)?.trim() ||
		trustedEnvironmentValue("PI_CODING_AGENT_DIR", environment, project)?.trim();
	const trace = environment.GJC_DESKTOP_TRACE === "1";
	const roots = sharedRoots.map(
		key =>
			[
				key,
				configRootVariableSet.has(key) ? trustedEnvironmentValue(key, environment, project) : environment[key],
			] as const,
	);
	const root = path.resolve(dataDir);
	// Match utils/env's restrictive settings before loading the SDK. Dropping deny (or
	// a malformed nonempty mode) would restore the ACP providers' permissive default.
	const deny = ["GJC_AGY_PERMISSION_MODE", "GJC_DEVIN_PERMISSION_MODE"].filter(key => {
		const mode = environment[key]?.trim().toLowerCase();
		return mode && mode !== "allow";
	});
	const normal = environment.DEVIN_PERMISSION_MODE?.trim().toLowerCase() === "normal";
	// The SDK consults these opt-outs in the client, before any broker is spawned.
	const disableSdk = environment.GJC_SDK_DISABLE === "1";
	const attachOnly = environment.GJC_SDK_BROKER_AUTOSTART === "0";
	// The SDK also checks this override's provenance itself; the Host keeps only the operator's.
	const sessionOwnership = operatorSessionOwnership(environment, project);
	isolateEnvironment(environment);
	if (disableSdk) environment.GJC_SDK_DISABLE = "1";
	if (attachOnly) environment.GJC_SDK_BROKER_AUTOSTART = "0";
	if (sessionOwnership !== undefined) environment.GJC_SESSION_OWNERSHIP = sessionOwnership;
	// Project plugin bundles are repository-controlled code; the Desktop Host has no
	// durable user consent flow for them, so every session in its process excludes them.
	environment.GJC_DISABLE_PROJECT_PLUGINS = "1";
	for (const key of deny) environment[key] = "deny";
	if (normal) environment.DEVIN_PERMISSION_MODE = "normal";
	environment.GJC_DESKTOP_DATA_DIR = root;
	environment.GJC_DESKTOP_ISOLATED = isolated ? "1" : "0";
	if (trace) environment.GJC_DESKTOP_TRACE = "1";
	let agentDir: string;
	if (isolated) {
		environment.HOME = path.join(root, "home");
		agentDir = path.join(root, "agent");
		environment.GJC_CONFIG_DIR = ".gjc-desktop";
		environment.PI_CONFIG_DIR = ".gjc-desktop";
		environment.XDG_CONFIG_HOME = path.join(root, "config");
		environment.XDG_DATA_HOME = path.join(root, "data");
		environment.XDG_STATE_HOME = path.join(root, "state");
		environment.XDG_CACHE_HOME = path.join(root, "cache");
	} else {
		environment.HOME = home;
		// Keep the explicit desktop selection for the second preparation pass. Its
		// derived GJC_CODING_AGENT_DIR is not an operator-exported profile selector.
		if (explicitAgent) environment.GJC_DESKTOP_AGENT_DIR = explicitAgent;
		// The same agent directory a terminal started from this environment uses, so both read one
		// config.yml (credentials, model profiles and `session.ownership.mode`).
		agentDir = path.resolve(explicitAgent || inheritedAgent || path.join(home, configDirName(roots), "agent"));
		for (const [key, value] of roots) if (value !== undefined) environment[key] = value;
	}
	environment.USERPROFILE = environment.HOME;
	environment.GJC_CODING_AGENT_DIR = agentDir;
	environment.PI_CODING_AGENT_DIR = agentDir;
	environment.GJC_LOG_DIR = path.join(root, "logs");
	return agentDir;
}
