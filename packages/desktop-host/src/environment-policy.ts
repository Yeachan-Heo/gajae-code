import * as os from "node:os";
import * as path from "node:path";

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

const sharedRoots = [
	"GJC_CONFIG_DIR",
	"PI_CONFIG_DIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
] as const;

/**
 * The configuration directory name under HOME, as the terminal resolves it: `GJC_CONFIG_DIR`, then
 * `PI_CONFIG_DIR`, then `.gjc`; a name that climbs out of HOME (`..`) is ignored.
 */
function configDirName(roots: ReadonlyArray<readonly [string, string | undefined]>): string {
	for (const key of ["GJC_CONFIG_DIR", "PI_CONFIG_DIR"]) {
		const value = roots.find(([name]) => name === key)?.[1]?.trim();
		if (value && !path.normalize(value).split(/[\\/]/).includes("..")) return value;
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

/**
 * The environment an SDK broker the Host launches starts from. The broker outlives the Host and
 * launches hosts for other sessions (a phone or a chat resuming one), which must see the user's
 * environment as a terminal-launched broker's hosts do (provider keys, PATH), not the sanitized
 * one the Host keeps for itself. It is the environment the Host inherited, except:
 * - the desktop-only settings (`GJC_DESKTOP_DATA_DIR`, `GJC_DESKTOP_ISOLATED`,
 *   `GJC_DESKTOP_AGENT_DIR`, `GJC_DESKTOP_TRACE`), which configure the Host, not a broker;
 * - the agent directory (`GJC_CODING_AGENT_DIR`, `PI_CODING_AGENT_DIR`), set to the one the Host
 *   resolved, so the broker and its hosts use the Host's (`GJC_DESKTOP_AGENT_DIR` may have chosen
 *   it).
 * - project plugin suppression stays on the Desktop Host's own sessions; the broker's
 *   lifecycle children share the broker with independent ACP/CLI clients and must not inherit it,
 *   while a broker-owned project-MCP opt-in policy is propagated to all of its children.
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
	// The broker-owned policy applies to Desktop lifecycle children without disabling
	// project plugins for independent clients that share this broker.
	environment.GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN = "1";
	environment.GJC_CODING_AGENT_DIR = agentDir;
	environment.PI_CODING_AGENT_DIR = agentDir;
	return environment;
}

/** SDK-independent and idempotent: entrypoint and host initialization use the same policy. */
export function prepareDesktopEnvironment(environment: Record<string, string | undefined>, dataDir: string): string {
	const isolated = environment.GJC_DESKTOP_ISOLATED === "1";
	const home = environment.HOME || os.homedir();
	const explicitAgent = environment.GJC_DESKTOP_AGENT_DIR?.trim();
	const inheritedAgent = environment.GJC_CODING_AGENT_DIR?.trim() || environment.PI_CODING_AGENT_DIR?.trim();
	const trace = environment.GJC_DESKTOP_TRACE === "1";
	const roots = sharedRoots.map(key => [key, environment[key]] as const);
	const root = path.resolve(dataDir);
	// Match utils/env's restrictive settings before loading the SDK. Dropping deny (or
	// a malformed nonempty mode) would restore the ACP providers' permissive default.
	const deny = ["GJC_AGY_PERMISSION_MODE", "GJC_DEVIN_PERMISSION_MODE"].filter(key => {
		const mode = environment[key]?.trim().toLowerCase();
		return mode && mode !== "allow";
	});
	const normal = environment.DEVIN_PERMISSION_MODE?.trim().toLowerCase() === "normal";
	isolateEnvironment(environment);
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
