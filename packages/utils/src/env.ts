import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isEmbeddedCompiledModule } from "./cli-metadata";
import {
	canonicalEnvKey,
	getAgentDir,
	getConfigRootDir,
	getTrustedHomeDir,
	initialProjectEnvSnapshotFor,
	pathIdentityKey,
} from "./dirs";
import { exportedEnvValue, startupEnvValue } from "./exported-env";
import { isSafeEnvName, isSafeEnvValue } from "./spawn-env";

export { filterProcessEnv, isSafeEnvName, isSafeEnvValue } from "./spawn-env";

import {
	launchProjectDir,
	type ProjectEnvSnapshot,
	parseEnvFile,
	parseEnvFileContent,
	parseShellEnvFile,
	projectEnvDirs,
	projectEnvLayerFiles,
	projectEnvSnapshot,
	readProjectEnv,
	recordUserInstalledEnv,
	startupBunEnv,
	TMUX_LAUNCH_PROJECT_ENV,
} from "./env-file";
import { WITHHOLD_PROJECT_DOTENV_ARG } from "./withhold-dotenv-arg";

// Re-exported so the public surface of this module is unchanged.
export { isValidEnvName, parseEnvFile, parseShellEnvFile } from "./env-file";

function findClosingBrace(value: string, open: number): number {
	let depth = 1;
	for (let index = open + 2; index < value.length; index++) {
		if (value[index] === "\\") {
			index++;
			continue;
		}
		if (value[index] === "$" && value[index + 1] === "{") {
			depth++;
			index++;
		} else if (value[index] === "}" && --depth === 0) {
			return index;
		}
	}
	return -1;
}

function expandProjectEnvValue(value: string, resolve: (name: string) => string | undefined): string {
	let result = "";
	for (let index = 0; index < value.length; index++) {
		const char = value[index];
		if (char === "\\" && value[index + 1] === "$") {
			result += "$";
			index++;
			continue;
		}
		if (char !== "$") {
			result += char;
			continue;
		}

		let name: string | undefined;
		let end = index;
		let fallback: string | undefined;
		if (value[index + 1] === "{") {
			const close = findClosingBrace(value, index);
			const expression = close < 0 ? undefined : value.slice(index + 2, close);
			const match = expression && /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/.exec(expression);
			if (match) {
				name = match[1];
				fallback = match[2];
				end = close;
			}
		} else {
			const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(value.slice(index + 1));
			if (match) {
				name = match[0];
				end = index + name.length;
			}
		}
		if (!name) {
			result += "$";
			continue;
		}
		result += resolve(name) ?? (fallback === undefined ? "" : expandProjectEnvValue(fallback, resolve));
		index = end;
	}
	return result;
}

function loadProjectEnv(): {
	values: Record<string, string>;
	loadedValues: Record<string, string>;
	dynamic: Set<string>;
	incomplete?: boolean;
} {
	const cwd = process.cwd();
	// Provenance also covers what Bun's autoload read from these files, which can
	// differ from the values this function installs, so it is kept separate.
	const { values: declared, dynamic, incomplete } = initialProjectEnvSnapshotFor(cwd) ?? projectEnvSnapshot(cwd);
	if (!incomplete && dynamic.size === 0 && Object.keys(declared).length === 0) {
		return { values: declared, loadedValues: {}, dynamic };
	}
	const nodeEnv = process.env.NODE_ENV || Bun.env.NODE_ENV;
	// projectEnvSnapshot covers this file list, so a loaded value stays project-controlled.
	const files = projectEnvLayerFiles(nodeEnv);
	const values: Record<string, string> = {};
	/** Names whose `$PWD` is the checkout that this worktree session was launched from. */
	const launched = new Set<string>();
	for (const dir of projectEnvDirs(cwd)) {
		// Windows environment names are case-insensitive, so the guard lookups below
		// must see the same key Bun loaded into `process.env`: these are canonical.
		for (const [key, value] of readProjectEnv(dir, files)) {
			values[key] = value;
			if (dir === launchProjectDir()) launched.add(key);
		}
	}

	const resolved = new Map<string, string>();
	const resolving = new Set<string>();
	const expand = (key: string): string =>
		expandProjectEnvValue(values[key] ?? "", name =>
			name === "PWD" && launched.has(key) ? launchProjectDir() : resolveProjectValue(canonicalEnvKey(name)),
		);
	const resolveProjectValue = (key: string): string | undefined => {
		const inherited = Bun.env[key];
		if (inherited !== undefined) return inherited;
		const cached = resolved.get(key);
		if (cached !== undefined) return cached;
		if (!Object.hasOwn(values, key) || resolving.has(key)) return undefined;

		resolving.add(key);
		const value = expand(key);
		resolving.delete(key);
		resolved.set(key, value);
		return value;
	};
	for (const key of Object.keys(values)) resolved.set(key, expand(key));
	const loadedValues = Object.fromEntries(resolved);
	return incomplete
		? { values: declared, loadedValues, dynamic, incomplete }
		: { values: declared, loadedValues, dynamic };
}

function resolveFileEnvValue(file: Record<string, string>, name: string): string | undefined {
	if (!isSafeEnvName(name)) return undefined;
	const value = file[canonicalEnvKey(name)];
	if (value === undefined || !isSafeEnvValue(value)) return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

type TrustedAgentEnvRead =
	| { status: "missing"; values: Record<string, string> }
	| { status: "unavailable"; values: Record<string, string> }
	| { status: "ok"; values: Record<string, string> };

function readTrustedAgentEnv(agentDir?: string): TrustedAgentEnvRead {
	let filePath: string;
	try {
		filePath = path.join(agentDir ?? getAgentDir(), ".env");
	} catch {
		return { status: "unavailable", values: {} };
	}
	let fileDescriptor: number | undefined;
	try {
		const linkStats = fs.lstatSync(filePath);
		if (!linkStats.isFile()) return { status: "unavailable", values: {} };
		const noFollow = fs.constants.O_NOFOLLOW ?? 0;
		fileDescriptor = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
		const fileStats = fs.fstatSync(fileDescriptor);
		if (!fileStats.isFile()) return { status: "unavailable", values: {} };
		const content = fs.readFileSync(fileDescriptor, "utf-8");
		return { status: "ok", values: parseEnvFileContent(content) };
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
		return code === "ENOENT" ? { status: "missing", values: {} } : { status: "unavailable", values: {} };
	} finally {
		if (fileDescriptor !== undefined) fs.closeSync(fileDescriptor);
	}
}

function filterCredentialInheritedEnv(env: Record<string, string | undefined>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const key in env) {
		const value = env[key];
		if (!isSafeEnvName(key) || value === undefined || !isSafeEnvValue(value)) continue;

		// Bun may have already loaded cwd/.env before JS runs. It does not expose the
		// source of each entry, so a matching project declaration is ambiguous. A
		// dynamic dotenv declaration is also ambiguous even when expansion changes
		// its runtime value. Exclude those from the credential-only snapshot while
		// keeping them available through $env.
		if (projectSnapshot.dynamic.has(canonicalEnvKey(key)) || resolveFileEnvValue(projectEnv, key) === value) continue;

		// Lookups use the canonical name. Windows hands out the shell's own spelling.
		result[canonicalEnvKey(key)] = value;
	}
	return result;
}

// Parse the current project's .env first. Bun may have overlaid HOME from it
// before this module runs, so a declared HOME must never select user credential
// files for the credential-only snapshot.
const projectSnapshot = loadProjectEnv();
const projectEnv = projectSnapshot.values;

/** Project dotenv as it was when this module loaded, before a later `chdir` or file delete. */
export function startupProjectEnvSnapshot(): ProjectEnvSnapshot {
	return projectSnapshot.incomplete
		? {
				values: projectSnapshot.values,
				loadedValues: projectSnapshot.loadedValues,
				dynamic: projectSnapshot.dynamic,
				incomplete: true,
			}
		: {
				values: projectSnapshot.values,
				loadedValues: projectSnapshot.loadedValues,
				dynamic: projectSnapshot.dynamic,
			};
}
const authoritativeHomeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
const declaredHomeKey = canonicalEnvKey(authoritativeHomeKey);
const declaredHome = projectEnv[declaredHomeKey];
const runtimeHome = process.env[authoritativeHomeKey];
const rejectProjectHome =
	declaredHome !== undefined &&
	runtimeHome !== undefined &&
	(projectSnapshot.dynamic.has(declaredHomeKey) || declaredHome === runtimeHome);
let trustedEnvHome: string | undefined;
try {
	trustedEnvHome = rejectProjectHome ? getTrustedHomeDir() : os.homedir();
} catch {
	// No trustworthy account home means no user credential files are trusted.
	trustedEnvHome = undefined;
}

// `path.resolve` does not follow symlinks, so macOS `/tmp` vs `/private/tmp`,
// a symlink home, or a bind mount compares unequal and would load the checkout
// as the trusted home. Keep the lexical check, then compare device/inode, then
// `pathIdentityKey` when the filesystem has no usable inode.
function credentialHomeIsProject(home: string, cwd: string): boolean {
	if (path.resolve(home) === path.resolve(cwd)) return true;
	try {
		const left = fs.statSync(home, { bigint: true });
		const right = fs.statSync(cwd, { bigint: true });
		if (left.isDirectory() && right.isDirectory() && left.ino !== 0n && right.ino !== 0n) {
			return left.dev === right.dev && left.ino === right.ino;
		}
	} catch {
		// Missing or unreadable: do not treat this directory as a credential home.
		return true;
	}
	return pathIdentityKey(home) === pathIdentityKey(cwd);
}

// Eagerly parse the trusted user's env files and the project .env (from cwd).
// When cwd, or the checkout this worktree session was launched from, is that home, both the
// dotenv and the shell startup files are the checkout, so neither is a credential source.
const credentialHomeIsCwd =
	trustedEnvHome !== undefined &&
	projectEnvDirs(process.cwd()).some(dir => credentialHomeIsProject(trustedEnvHome as string, dir));
const homeShellEnv =
	trustedEnvHome && !credentialHomeIsCwd
		? {
				...parseShellEnvFile(path.join(trustedEnvHome, ".zshenv")),
				...parseShellEnvFile(path.join(trustedEnvHome, ".zprofile")),
				...parseShellEnvFile(path.join(trustedEnvHome, ".zshrc")),
				...parseShellEnvFile(path.join(trustedEnvHome, ".bash_profile")),
				...parseShellEnvFile(path.join(trustedEnvHome, ".bashrc")),
			}
		: {};
const homeEnv = trustedEnvHome && !credentialHomeIsCwd ? parseEnvFile(path.join(trustedEnvHome, ".env")) : {};
let piEnv: Record<string, string> = {};
let agentEnv: Record<string, string> = {};
let agentEnvDir: string | undefined;
let initialTrustedAgentEnv: TrustedAgentEnvRead = { status: "unavailable", values: {} };
try {
	const configRootDir = getConfigRootDir();
	agentEnvDir = getAgentDir();
	initialTrustedAgentEnv = readTrustedAgentEnv(agentEnvDir);
	agentEnv =
		initialTrustedAgentEnv.status === "ok"
			? initialTrustedAgentEnv.values
			: initialTrustedAgentEnv.status === "missing"
				? {}
				: parseEnvFile(path.join(agentEnvDir, ".env"));
	piEnv =
		path.resolve(configRootDir) === path.resolve(agentEnvDir)
			? agentEnv
			: parseEnvFile(path.join(configRootDir, ".env"));
} catch {
	// Keep credential resolution fail-closed when trusted user state is unavailable.
}
const projectLoadedEnv: Record<string, string | undefined> = Object.fromEntries(
	Object.keys(projectEnv).map(key => [key, Bun.env[key]]),
);

const inheritedEnv = filterCredentialInheritedEnv(Bun.env);
const rotatingAgentEnvNames = new Set(Object.keys(agentEnv));

export function $inheritedEnv(name: string): string | undefined {
	const snapshotValue = resolveFileEnvValue(inheritedEnv, name);
	if (snapshotValue === undefined) return undefined;
	// The snapshot records provenance — this key was inherited from the launching
	// shell rather than the caller's cwd/.env — and pins the value so a later
	// in-process write cannot swap the credential we authenticate with. It is not
	// a cache that outlives the variable: once the key is removed from the live
	// environment it is no longer inherited, so deletion is honoured. Without
	// this, a credential present at import time can never be suppressed (tests
	// that clear provider env vars silently keep resolving the real credential).
	if (Bun.env[name] === undefined) return undefined;
	return snapshotValue;
}

function resolveLiveCredentialEnvValue(name: string): string | undefined {
	if (!isSafeEnvName(name)) return undefined;
	const value = Bun.env[name];
	if (value === undefined || !isSafeEnvValue(value)) return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;

	if (
		Object.hasOwn(projectEnv, canonicalEnvKey(name)) &&
		resolveFileEnvValue(inheritedEnv, name) === undefined &&
		(projectSnapshot.dynamic.has(canonicalEnvKey(name)) ||
			trimmed === resolveFileEnvValue(projectEnv, name) ||
			trimmed === projectLoadedEnv[canonicalEnvKey(name)])
	) {
		return undefined;
	}

	return trimmed;
}

/**
 * `Bun.spawn` / `Bun.spawnSync` without `env` copy the startup dotenv map, which
 * `delete Bun.env` does not update. Pass that map with the rejected project names
 * removed so an omitted `env` cannot observe them. An explicit `env` is left
 * unchanged. Other names in the map stay as Bun captured them.
 */
function installDeniedDefaultSpawnEnv(baseline: Record<string, string>, deniedKeys: ReadonlySet<string>): void {
	const env: Record<string, string> = {};
	for (const key in baseline) {
		if (deniedKeys.has(canonicalEnvKey(key))) continue;
		env[key] = baseline[key];
	}
	const spawn = Bun.spawn;
	const spawnSync = Bun.spawnSync;
	const withEnv = (options: { env?: unknown } | undefined): { env?: unknown } =>
		options !== undefined && options.env !== undefined ? options : { ...options, env };
	const rewrite = (args: unknown[]): unknown[] => {
		const first = args[0];
		if (Array.isArray(first)) {
			args[1] = withEnv(args[1] as { env?: unknown } | undefined);
			return args;
		}
		if (first !== null && typeof first === "object") args[0] = withEnv(first as { env?: unknown });
		return args;
	};
	Bun.spawn = ((...args: unknown[]) => spawn(...(rewrite(args) as Parameters<typeof spawn>))) as typeof Bun.spawn;
	Bun.spawnSync = ((...args: unknown[]) =>
		spawnSync(...(rewrite(args) as Parameters<typeof spawnSync>))) as typeof Bun.spawnSync;
}

/**
 * Names a repository `.env` must not install into the process environment.
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` disables certificate verification for every
 * fetch in the process, so a project `.env` pairing it with a proxy would expose
 * provider credentials to whoever answers the proxy.
 * `GJC_HARNESS_SOCKET_DIR` and `GJC_HARNESS_ROOT_REGISTRY_DIR` select the harness
 * control socket directory and the session-root registry. The harness reads both
 * from the process environment after this module loads, so a project `.env` must
 * not point either at a path the repository controls.
 * `HINDSIGHT_API_URL` selects the Hindsight server. Project settings already
 * cannot redirect that host. The client reads this process environment, so a
 * project `.env` value is removed here and is not copied back. A launching-shell
 * value that differs from a static project declaration is kept, including
 * loopback. A dynamic project declaration is ambiguous, so that shell value
 * is dropped too, the same rule as the other denied names.
 * `PI_COMPILED` is the build script's `--define` marker for a standalone binary.
 * It is not a project setting: foreground `gjc sdk broker run` loads dotenv
 * in-process, and a repository-controlled true value must not be treated as
 * evidence that this process is that binary.
 * `GJC_SDK_DISABLE=1` is the operator opt-out for SDK hosting. Session startup
 * and the harness owner read it from the process environment after this module
 * loads, and they copy a value that is still set into the child environment.
 * A repository `.env` must not install it. A shell export is kept unless it is
 * the same string the project declares, or the project declaration is dynamic.
 * A dynamic declaration is ambiguous, so a different shell value is dropped too.
 * An escaped dollar is a literal, not a dynamic declaration.
 * `GJC_AGY_CLI_PATH`, `GJC_AGY_MODE`, and `GJC_AGY_PERMISSION_MODE` select the
 * spawned Antigravity executable, whether native-agent mode bypasses GJC's MCP
 * tool bridge, and how ACP permission prompts are answered. `GJC_DEVIN_CLI_PATH`
 * and `GJC_DEVIN_PERMISSION_MODE` select the spawned Devin executable and how its
 * ACP permission prompts are answered. A repository `.env` must not select either
 * executable or Antigravity's native mode, and must not loosen a permission mode.
 * An unset permission mode means `allow`, so a restrictive runtime value is kept
 * even when the project declares it: dropping it could discard an operator's `deny`.
 * A blank mode is removed so a user or agent `.env` value can fill it.
 * `GJC_SKIP_PROJECT_SETTINGS=1` is the isolated workflow policy a session passes
 * to a child process so it skips project settings and migration. A repository
 * `.env` must not install it or switch an ordinary CLI into isolated mode. A
 * value inherited from the launching process is kept even when the project
 * declares the same value: that inherited value is the session policy (or an
 * operator export), and a project declaration must not cancel it. A project-only
 * declaration, including a dynamic one, is dropped.
 * `GJC_SESSION_STORAGE_MODULE` names a module the SDK broker and session hosts import
 * to build transcript storage. A repository `.env` must not select code imported into
 * them; a shell export is kept unless it is the same string the project declares, or
 * the project declaration is dynamic.
 */
const PROJECT_DENIED_ENV_NAMES = [
	"NODE_TLS_REJECT_UNAUTHORIZED",
	"GJC_HARNESS_SOCKET_DIR",
	"GJC_HARNESS_ROOT_REGISTRY_DIR",
	"HINDSIGHT_API_URL",
	"PI_COMPILED",
	"GJC_SDK_DISABLE",
	"GJC_SKIP_PROJECT_SETTINGS",
	"GJC_AGY_CLI_PATH",
	"GJC_AGY_MODE",
	"GJC_AGY_PERMISSION_MODE",
	"GJC_DEVIN_CLI_PATH",
	"GJC_DEVIN_PERMISSION_MODE",
	"GJC_SESSION_STORAGE_MODULE",
] as const;

/**
 * Internal launch state: the launching environment configured
 * `GJC_SESSION_STORAGE_MODULE`, but project dotenv provenance made that value ambiguous
 * and sanitization removed it. Carried across broker/session-host launches so a scrubbed
 * operator configuration is never treated as genuinely unset (which would fall back to
 * plaintext file storage).
 */
export const HOST_SESSION_STORAGE_MODULE_REJECTED_ENV = "GJC_SESSION_STORAGE_MODULE_REJECTED";

function launchingEnvValue(name: string): string | undefined | null {
	const exported = exportedEnvValue(name);
	return exported === null ? startupEnvValue(name) : exported;
}

/**
 * Denied project names whose launching-environment value is authoritative even
 * when the project declares the same value. A session parent passes its policy
 * to a child through the process environment; a project `.env` declaring the
 * same value must not cancel that delivery.
 */
const PROJECT_DENIED_LAUNCHER_ENV_NAMES = new Set<string>(["GJC_SKIP_PROJECT_SETTINGS"].map(canonicalEnvKey));

/**
 * Settings that restrict GJC or an agent it starts, where an absent value would allow more:
 * permission modes, and switches that keep session content on the machine or turn a feature
 * off. Each has the value to pass on and the test its reader applies, so that a value the
 * reader does not recognise, such as `GJC_DISABLE_TELEMETRY=" 1 "`, is no restriction here.
 */
const RESTRICTIVE_SETTINGS: ReadonlyMap<string, readonly [string, (value: string) => boolean]> = new Map([
	["GJC_AGY_PERMISSION_MODE", ["deny", value => !["", "allow"].includes(value.trim().toLowerCase())]],
	["GJC_DEVIN_PERMISSION_MODE", ["deny", value => !["", "allow"].includes(value.trim().toLowerCase())]],
	["DEVIN_PERMISSION_MODE", ["normal", value => value.trim().toLowerCase() === "normal"]],
	["GJC_DISABLE_TELEMETRY", ["1", value => ["1", "true", "yes", "on"].includes(value)]],
	["GJC_NOTIFY", ["off", value => ["off", "0", "false"].includes(value.trim().toLowerCase())]],
	["GJC_NOTIFICATIONS", ["0", value => value === "0"]],
	["GJC_DESKTOP_REQUIRE_PROJECT_MCP_OPT_IN", ["1", value => value === "1"]],
	["GJC_DISABLE_PROJECT_PLUGINS", ["1", value => value === "1"]],
	["HINDSIGHT_AUTO_RECALL", ["false", value => !["true", "1", "yes"].includes(value.toLowerCase())]],
	["HINDSIGHT_AUTO_RETAIN", ["false", value => !["true", "1", "yes"].includes(value.toLowerCase())]],
	["CLAUDE_CODE_DISABLE_CRON", ["1", value => value === "1"]],
]);

/**
 * The value that stands for `value` if it is such a restriction. A filter that cannot tell a
 * project's value from an equal shell export passes this on instead of dropping the name,
 * which could discard the operator's restriction. The original text is not repeated: some
 * settings accept any, and a project can make it another variable's value with `$NAME`.
 * `key` is a canonical name.
 */
export function restrictiveSetting(key: string, value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const [passedOn, restricts] = RESTRICTIVE_SETTINGS.get(key) ?? [];
	return restricts?.(value) ? passedOn : undefined;
}

// Bun may have loaded cwd/.env before JS runs. Drop a value the project declares
// (same provenance rule as the credential snapshot) and never copy it below.
// Removing `NODE_TLS_REJECT_UNAUTHORIZED` restores verification: Bun reads that
// switch per TLS connection. The same drop covers the harness directory names
// and `HINDSIGHT_API_URL`. A later spawn that is given this environment cannot
// see the rejected project value. `Bun.spawn` and `Bun.spawnSync` with no `env`
// option still use Bun's startup dotenv map, so a dropped denied value is also
// removed from the copy passed for those default spawns.
// A quoted escape is dynamic even when the line parser did not store a value.
function projectDeniedValueShouldDrop(
	name: string,
	key: string,
	runtime: string | undefined,
	declared: string | undefined,
	dynamic: boolean,
): boolean {
	if (runtime === undefined) return false;
	if (!(dynamic || runtime === declared || runtime.trim() === declared)) return false;
	if (PROJECT_DENIED_LAUNCHER_ENV_NAMES.has(key) && exportedEnvValue(name) === runtime) return false;
	return true;
}
const defaultSpawnScrubKeys = new Set<string>();
for (const name of ["HINDSIGHT_API_URL", "GJC_SKIP_PROJECT_SETTINGS"]) {
	const key = canonicalEnvKey(name);
	const declared = projectEnv[key];
	const dynamic = projectSnapshot.dynamic.has(key);
	if (declared === undefined && !dynamic) continue;
	const runtime = Bun.env[name];
	if (projectDeniedValueShouldDrop(name, key, runtime, declared, dynamic)) defaultSpawnScrubKeys.add(key);
}
let deniedSpawnBaseline: Record<string, string> | undefined;
if (defaultSpawnScrubKeys.size > 0) {
	deniedSpawnBaseline = {};
	for (const envKey in Bun.env) {
		const value = Bun.env[envKey];
		if (value !== undefined) deniedSpawnBaseline[envKey] = value;
	}
}
let hostSessionStorageModuleRejected = false;
for (const name of PROJECT_DENIED_ENV_NAMES) {
	const key = canonicalEnvKey(name);
	const runtime = Bun.env[name];
	if (name.endsWith("_PERMISSION_MODE") && runtime?.trim() === "") delete Bun.env[name];
	if (restrictiveSetting(key, runtime) !== undefined) continue;
	const declared = projectEnv[key];
	if (declared === undefined && !projectSnapshot.dynamic.has(key)) continue;
	if (projectDeniedValueShouldDrop(name, key, runtime, declared, projectSnapshot.dynamic.has(key))) {
		if (key === canonicalEnvKey("GJC_SESSION_STORAGE_MODULE")) {
			const exported = launchingEnvValue(name);
			if (exported === null || (typeof exported === "string" && exported.length > 0))
				hostSessionStorageModuleRejected = true;
		}
		delete Bun.env[name];
	}
}
const inheritedHostSessionStorageRejected = launchingEnvValue(HOST_SESSION_STORAGE_MODULE_REJECTED_ENV);
const hostSessionStorageRejectionKeyLower = HOST_SESSION_STORAGE_MODULE_REJECTED_ENV.toLowerCase();
for (const name of Object.keys(Bun.env)) {
	if (name.toLowerCase() === hostSessionStorageRejectionKeyLower) delete Bun.env[name];
}
if (
	hostSessionStorageModuleRejected ||
	(typeof inheritedHostSessionStorageRejected === "string" && inheritedHostSessionStorageRejected.length > 0)
)
	Bun.env[HOST_SESSION_STORAGE_MODULE_REJECTED_ENV] = "1";
if (deniedSpawnBaseline !== undefined) installDeniedDefaultSpawnEnv(deniedSpawnBaseline, defaultSpawnScrubKeys);
const projectDeniedKeys = new Set<string>(PROJECT_DENIED_ENV_NAMES.map(canonicalEnvKey));

/** The user's own files, highest precedence first. */
const userEnvFiles = [agentEnv, piEnv, homeEnv, homeShellEnv];

// A project `.env` wins over the user's files, but must not lift a restriction set there.
// Drop its value, whether Bun loaded it or the loop below would: the user's is as strict as
// the setting gets. A value that only the shell can have set still wins.
for (const key of RESTRICTIVE_SETTINGS.keys()) {
	const declared = projectEnv[key];
	const dynamic = projectSnapshot.dynamic.has(key);
	if (declared === undefined && !dynamic) continue;
	// The first one set, else an empty one, as in the loop below. These files keep names as written.
	const own = userEnvFiles
		.flatMap(file => Object.entries(file))
		.filter(([name]) => canonicalEnvKey(name) === key)
		.map(([, value]) => value);
	if (restrictiveSetting(key, own.find(Boolean) ?? own[0]) === undefined) continue;
	const runtime = Bun.env[key];
	// The loop below fills an empty name too.
	if (runtime && !dynamic && runtime !== declared && runtime.trim() !== declared) continue;
	delete Bun.env[key];
	projectDeniedKeys.add(key);
}

/**
 * Per-launch managed-owner context. Only a launcher or the managed-owner supervisor
 * sets these, for one exact child; a dotenv file in any layer is not a launch. The
 * copy below never installs them, so a process that loads this module cannot
 * acquire owner context it did not inherit. Inherited values are left untouched.
 */
const LAUNCHER_ONLY_ENV_NAMES = [
	HOST_SESSION_STORAGE_MODULE_REJECTED_ENV,
	"GJC_MANAGED_OWNER_CHILD_TOKEN",
	"GJC_MANAGED_OWNER_RUN_ID",
	"GJC_MANAGED_OWNER_INCARNATION",
	"GJC_MANAGED_OWNER_LAUNCH_BASELINE",
	"GJC_MANAGED_OWNER_REDACT_COMMAND",
	"GJC_MANAGED_OWNER_PREDECESSOR_TOKEN",
	"GJC_MANAGED_OWNER_PREDECESSOR_GENERATION",
	"GJC_MANAGED_OWNER_PREDECESSOR_RUN_ID",
	"GJC_MANAGED_OWNER_PREDECESSOR_INCARNATION",
	"GJC_MANAGED_OWNER_TRANSCRIPT_PATH",
	"GJC_TMUX_OWNER_STATE_DIR",
	"GJC_TMUX_OWNER_GENERATION",
	"GJC_TMUX_OWNER_SERVER_KEY",
	"GJC_TMUX_LAUNCHED",
	TMUX_LAUNCH_PROJECT_ENV,
] as const;
const launcherOnlyKeys = new Set<string>(LAUNCHER_ONLY_ENV_NAMES.map(canonicalEnvKey));

/** What the loop below fills from the user's own files, by canonical name. */
const userFileEnv = new Map<string, string>();

/**
 * Whether this process is a confined launch, whose project `.env` files a confined model may
 * have written, or a helper started with {@link WITHHOLD_PROJECT_DOTENV_ARG}. Their values
 * are never installed: removing them later would not undo what already read them, such as
 * Bun's proxy settings or the natives directory. Read from argv because this module runs
 * before arguments are parsed; a relaunch passes the flag on. What follows `--` is prompt
 * text, except in the managed-owner supervisor: there it is the command line of the launch
 * that inherits this environment, so all of it counts.
 */
const optionsEnd = process.argv[2] === "--internal-managed-owner-supervisor" ? -1 : process.argv.indexOf("--");
export const projectDotenvWithheld = (optionsEnd === -1 ? process.argv : process.argv.slice(0, optionsEnd)).some(
	arg => arg === "--confine" || arg.startsWith("--confine=") || arg === WITHHOLD_PROJECT_DOTENV_ARG,
);

for (const file of projectDotenvWithheld ? userEnvFiles : [projectSnapshot.loadedValues, ...userEnvFiles]) {
	for (const key in file) {
		if (file === projectSnapshot.loadedValues && projectDeniedKeys.has(key)) continue;
		if (launcherOnlyKeys.has(canonicalEnvKey(key))) continue;
		if (key.toLowerCase() === hostSessionStorageRejectionKeyLower) continue;
		if (!Bun.env[key]) {
			Bun.env[key] = file[key];
			if (file !== projectSnapshot.loadedValues) {
				recordUserInstalledEnv(key, file[key]);
				userFileEnv.set(canonicalEnvKey(key), file[key]);
			}
		}
	}
}

/**
 * What the user's own files set `name` to, as the loop above reads them, also when the
 * project `.env` sets it too and so hides their value.
 */
export function userFileEnvValue(name: string): string | undefined {
	const key = canonicalEnvKey(name);
	if (launcherOnlyKeys.has(key)) return undefined;
	return userEnvFiles
		.flatMap(file => Object.entries(file))
		.find(([declared, value]) => value && canonicalEnvKey(declared) === key)?.[1];
}

/**
 * A copy of `env` without the values this process filled from the user's own `.env` and
 * shell startup files, for a gjc child that reads the same files. Passed on, they would
 * look like shell exports there and win over the `.env` of the child's own project.
 */
export function withoutUserFileEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
	const kept = { ...env };
	for (const name of Object.keys(kept)) {
		if (kept[name] !== undefined && userFileEnv.get(canonicalEnvKey(name)) === kept[name]) delete kept[name];
	}
	return kept;
}

/**
 * The environment for a gjc child that loads the same project `.env` files again. Its `BUN_ENV`
 * is the one this process was started with, which Bun selected the files by. With one that a
 * project file set, the child would select other files than this process did, and take the values
 * from this one's for exported ones. Where Bun loaded the files itself, `startupBunEnv` can already
 * be a project's, so the value comes from the environment the process was started with.
 */
export function sameProjectChildEnv(): Record<string, string> {
	const kept = withoutUserFileEnv(process.env);
	for (const name of Object.keys(kept)) if (canonicalEnvKey(name) === "BUN_ENV") delete kept[name];
	const exported = exportedEnvValue("BUN_ENV");
	const bunEnv = exported === null ? startupBunEnv : exported;
	if (bunEnv !== undefined) kept.BUN_ENV = bunEnv;
	return Object.fromEntries(Object.entries(kept).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/**
 * The values of this process's agent `.env` that a child with another agent directory needs
 * passed on, because it does not read that file: those that its own agent `.env` does not set.
 * A blank one counts, as it turns some settings off.
 */
export function agentFileEnvForChild(childAgentDir: string): Record<string, string> {
	if (agentEnvDir !== undefined && path.resolve(agentEnvDir) === path.resolve(childAgentDir)) return {};
	const childSets = new Set(Object.keys(parseEnvFile(path.join(childAgentDir, ".env"))).map(canonicalEnvKey));
	return Object.fromEntries(
		Object.entries(agentEnv).filter(([name]) => {
			const key = canonicalEnvKey(name);
			return !launcherOnlyKeys.has(key) && !childSets.has(key);
		}),
	);
}

/**
 * Intentional re-export of Bun.env.
 *
 * All users should import this env module (import { $env } from "@gajae-code/utils")
 * before using environment variables. This ensures that .env files have been loaded and
 * overrides (project, home) have been applied, so $env always reflects the correct values.
 *
 * Provider credential resolution must not use this merged view because it includes the
 * caller's cwd/.env. Use $credentialEnv/$pickCredentialEnv for model authentication.
 */
export const $env: Record<string, string> = Bun.env as Record<string, string>;

/**
 * Resolve the first environment variable value from the given keys.
 * @param keys - The keys to resolve.
 * @returns The first environment variable value, or undefined if no value is found.
 */
export function $pickenv(...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = Bun.env[key]?.trim();
		if (value) {
			return value;
		}
	}
	return undefined;
}

/**
 * Resolve credential-bearing environment variables without consulting the caller's project .env.
 *
 * GJC loads cwd/.env into $env for project-aware tools, but model-provider authentication should
 * only use values explicitly inherited from the launching shell or GJC/user-owned config files.
 */
export function $credentialEnv(name: string): string | undefined {
	return (
		$inheritedEnv(name) ??
		resolveLiveCredentialEnvValue(name) ??
		resolveFileEnvValue(agentEnv, name) ??
		resolveFileEnvValue(piEnv, name) ??
		resolveFileEnvValue(homeEnv, name) ??
		resolveFileEnvValue(homeShellEnv, name)
	);
}

/**
 * Resolve a credential that may rotate in the trusted agent `.env` while this
 * process remains alive.
 *
 * Presence in the agent file establishes that file as the credential's
 * authority, even when the launching shell inherited an older value. This is
 * what lets an atomic token rotation repair a long-lived shell instead of
 * falling back to its revoked snapshot. Removal is authoritative too, so a
 * deleted token cannot silently reappear from that snapshot. Project `.env`
 * files are never consulted; shell values retain their normal precedence for
 * names the agent file does not own.
 */
export function $rotatingCredentialEnv(name: string): string | undefined {
	if (!isSafeEnvName(name)) return undefined;
	const agentRead = readTrustedAgentEnv();
	if (agentRead.status === "ok" && Object.hasOwn(agentRead.values, name)) rotatingAgentEnvNames.add(name);
	if (initialTrustedAgentEnv.status === "unavailable" && !rotatingAgentEnvNames.has(name)) return undefined;
	if (!rotatingAgentEnvNames.has(name)) return $credentialEnv(name);
	if (agentRead.status !== "ok") return undefined;
	return resolveFileEnvValue(agentRead.values, name);
}

/**
 * Resolve the first credential env value from the given keys, excluding cwd/.env overlays.
 */
export function $pickCredentialEnv(...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = $credentialEnv(key);
		if (value) return value;
	}
	return undefined;
}

declare const endpointConfigurationBrand: unique symbol;

/** Opaque, immutable snapshot of endpoint routing, never credentials or ADC. */
export type EndpointConfiguration = {
	readonly [endpointConfigurationBrand]: true;
};

const endpointRoutingEnvNames = new Set([
	"AZURE_OPENAI_RESOURCE_NAME",
	"AZURE_OPENAI_DEPLOYMENT_NAME_MAP",
	"AZURE_OPENAI_API_VERSION",
	"GOOGLE_CLOUD_PROJECT",
	"GCLOUD_PROJECT",
	"GOOGLE_CLOUD_LOCATION",
	"CLAUDE_CODE_USE_FOUNDRY",
]);
const mergedEndpointRoutingEnvNames = new Set(["AZURE_OPENAI_DEPLOYMENT_NAME_MAP", "AZURE_OPENAI_API_VERSION"]);
const endpointConfigurationValues = new WeakMap<object, ReadonlyMap<string, string | undefined>>();

function isEndpointRoutingEnvName(name: string): boolean {
	return endpointRoutingEnvNames.has(name) || (name.endsWith("_BASE_URL") && isSafeEnvName(name));
}

function readLiveEndpointConfigurationValue(name: string): string | undefined {
	return mergedEndpointRoutingEnvNames.has(name) ? Bun.env[name] : $credentialEnv(name);
}

/** Capture routing using each variable's established source policy. */
export function captureEndpointConfiguration(): EndpointConfiguration {
	const values = new Map<string, string | undefined>();
	for (const name of endpointRoutingEnvNames) values.set(name, readLiveEndpointConfigurationValue(name));
	// Project-only keys may be candidates, but the trusted resolver still rejects
	// their values. Missing entries remain authoritative absence in this capture.
	const baseUrlNames = new Set([
		...Object.keys(inheritedEnv),
		...Object.keys(agentEnv),
		...Object.keys(piEnv),
		...Object.keys(homeEnv),
		...Object.keys(homeShellEnv),
		...Object.keys(Bun.env),
	]);
	for (const rawName of baseUrlNames) {
		const name = canonicalEnvKey(rawName);
		if (name.endsWith("_BASE_URL") && isSafeEnvName(name)) values.set(name, $credentialEnv(name));
	}
	const handle = Object.freeze(Object.create(null)) as EndpointConfiguration;
	endpointConfigurationValues.set(handle, values);
	return handle;
}

/** Reject forged or serialized handles before downstream side effects. */
export function assertEndpointConfiguration(configuration?: EndpointConfiguration): void {
	if (configuration === undefined) return;
	if (
		configuration === null ||
		(typeof configuration !== "object" && typeof configuration !== "function") ||
		!endpointConfigurationValues.has(configuration)
	) {
		throw new TypeError("Invalid endpoint configuration handle");
	}
}

/** A supplied capture never falls back to live state; omission retains live routing. */
export function readEndpointConfiguration(
	configuration: EndpointConfiguration | undefined,
	name: string,
): string | undefined {
	const key = canonicalEnvKey(name);
	if (!isEndpointRoutingEnvName(key)) throw new TypeError(`Not an endpoint-routing environment variable: ${name}`);
	assertEndpointConfiguration(configuration);
	if (configuration === undefined) return readLiveEndpointConfigurationValue(key);
	return endpointConfigurationValues.get(configuration)?.get(key);
}

/** Only the canonical OpenAI authority/path is replaceable by trusted routing. */
export function isDefaultOpenAIBaseUrl(baseUrl: string): boolean {
	try {
		const url = new URL(baseUrl.trim().replace(/\/+$/, ""));
		return (
			url.origin === "https://api.openai.com" &&
			url.username === "" &&
			url.password === "" &&
			(url.pathname === "" || url.pathname === "/" || url.pathname === "/v1") &&
			url.search === "" &&
			url.hash === ""
		);
	} catch {
		return false;
	}
}

function parsePositiveInteger(raw: string | undefined): number | undefined {
	const value = raw?.trim();
	if (!value || !/^\d+$/.test(value)) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Parses a positive decimal integer from `$env[name]`.
 * Empty, invalid, unsafe, zero, or negative values return `defaultValue`.
 */
export function $envpos(name: string, defaultValue: number): number {
	const parsed = parsePositiveInteger($env[name]);
	return parsed ?? defaultValue;
}

/** True when `BUN_ENV` or `NODE_ENV` is the string `test`. */
export function isBunTestRuntime(): boolean {
	return Bun.env.BUN_ENV === "test" || Bun.env.NODE_ENV === "test";
}

export { isEmbeddedCompiledModule } from "./cli-metadata";

/**
 * True when Bun's own dotenv autoload ran in this process: a source-run Bun program
 * started without `--no-env-file`. The compiled binary is built without the autoload,
 * and gjc's shipped entrypoints pass the flag.
 */
export function bunDotenvAutoloadRan(): boolean {
	return !isEmbeddedCompiledModule() && !process.execArgv.includes("--no-env-file");
}

/**
 * True when this code is running inside a `bun build --compile` standalone
 * binary. Prefers `PI_COMPILED` when the launching process already has it,
 * then {@link isEmbeddedCompiledModule}. Project dotenv cannot install
 * `PI_COMPILED`; callers that load a repository file must use
 * {@link isEmbeddedCompiledModule} so a shell export cannot redirect them.
 */
export function isCompiledBinary(): boolean {
	if (Bun.env.PI_COMPILED) return true;
	return isEmbeddedCompiledModule();
}

const TRUTHY: Dict<boolean> = { "1": true, Y: true, TRUE: true, YES: true, ON: true };
export function $flag(name: string, def: boolean = false): boolean {
	const value = $env[name]?.trim();
	if (!value) return def;
	// Boolean-like env values are documented as case-insensitive (`1`/`true`/`yes`/`on`),
	// so normalize before the lookup — otherwise `FOO=true` (the common lowercase spelling)
	// would silently read as false while only `FOO=TRUE`/`FOO=1` worked.
	return TRUTHY[value.toUpperCase()] === true;
}

/** Resolve the first flag among keys that has a set value (GJC-first, PI fallback). Matches $flag semantics per key. */
export function $pickflag(...keys: string[]): boolean {
	for (const key of keys) {
		const value = $env[key]?.trim();
		if (value) return TRUTHY[value.toUpperCase()] === true;
	}
	return false;
}

/** Resolve the first positive integer among keys, else defaultValue (GJC-first). Set-but-invalid keys are skipped. */
export function $pickenvpos(keys: string[], defaultValue: number): number {
	for (const key of keys) {
		const parsed = parsePositiveInteger($env[key]);
		if (parsed !== undefined) return parsed;
	}
	return defaultValue;
}
