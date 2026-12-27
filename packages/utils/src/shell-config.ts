import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalEnvKey, getAgentDir, getTrustedHomeDir } from "./dirs";
import {
	$credentialEnv,
	$inheritedEnv,
	$pickCredentialEnv,
	$pickflag,
	agentFileEnvForChild,
	filterProcessEnv,
	restrictiveSetting,
	startupProjectEnvSnapshot,
	withoutUserFileEnv,
} from "./env";
import {
	currentSkippedAutoloadMode,
	type ProjectDotenvMode,
	type ProjectEnvDeclarations,
	type ProjectEnvSnapshot,
	projectEnvDeclarationsFromSnapshot,
	projectEnvDirs,
	projectEnvSnapshot,
	projectEnvSnapshotFromDeclarations,
	savedEnvValue,
	startupProcessEnvironmentSnapshot,
	startupProjectEnvCapturedFiles,
	startupProjectEnvModes,
} from "./env-file";
import { exportedEnvValue } from "./exported-env";
import { $which } from "./which";

export type { ProjectDotenvMode } from "./env-file";
export type { ProjectEnvDeclarations };

export interface ShellConfig {
	shell: string;
	args: string[];
	env: Record<string, string>;
	prefix: string | undefined;
}
let cachedShellConfig: ShellConfig | null = null;

/**
 * Strip disabled macOS malloc-stack-logging vars from `process.env` in place.
 *
 * macOS leaves `MallocStackLogging=0` (or similar) inherited by debug-attached
 * shells. Bun's libc init then prints `MallocStackLogging: can't turn off
 * malloc stack logging because it was not enabled.` to stderr for every
 * subprocess. Scrubbing once at startup means every child we spawn — bash,
 * bun subagents, plugin installs, ptree commands — inherits a clean env.
 */
export function scrubProcessEnv(): void {
	delete process.env.MallocStackLogging;
	delete process.env.MallocStackLoggingNoCompact;
}

/**
 * Check if a shell binary is executable.
 */
function isExecutable(path: string): boolean {
	try {
		fs.accessSync(path, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Variables that make the shell, Bun, or git run code on their own. Bun's
 * `BUN_OPTIONS` and `BUN_INSPECT_PRELOAD` can preload code before a source-mode
 * worker entrypoint; bash sources `BASH_ENV` (sh: `ENV`) before every
 * non-interactive command and runs `PROMPT_COMMAND` before every interactive
 * prompt, and zsh sources `$ZDOTDIR/.zshenv`. git applies `GIT_CONFIG_*`, reads config from
 * `GIT_DIR`/`GIT_COMMON_DIR`, `$XDG_CONFIG_HOME/git/config` and `$HOME/.gitconfig`;
 * on Windows it can also derive its home from `USERPROFILE`, `HOMEDRIVE` and
 * `HOMEPATH`. It runs e.g. `core.fsmonitor` during `git status` and helpers from
 * `GIT_EXEC_PATH`, `GIT_PROXY_COMMAND` for `git://` remotes,
 * `GIT_EXTERNAL_DIFF`, `GIT_SSH(_COMMAND)`, `GIT_ASKPASS` (auth prompts, even
 * with `GIT_TERMINAL_PROMPT=0`), and, when neither `GIT_ASKPASS` nor
 * `core.askPass` is set, `SSH_ASKPASS` (also ssh's own passphrase and host-key
 * prompt program) and `GIT_SEQUENCE_EDITOR` (`git rebase -i`).
 * `GIT_TEMPLATE_DIR` can also seed executable hooks when `git init` creates a
 * repository. Interpreters the shell starts also load code named by the
 * environment: Node `NODE_OPTIONS` (`--require`), Python `PYTHONPATH`
 * (`sitecustomize`), `PYTHONHOME` (the whole standard library), `PYTHONUSERBASE`
 * (`usercustomize`), and `PYTHONSTARTUP` (interactive startup), Ruby
 * `RUBYOPT`/`RUBYLIB` (`-r`), Perl `PERL5OPT`/`PERL5LIB` (`-M`), the JVM
 * `JAVA_TOOL_OPTIONS`/`JDK_JAVA_OPTIONS` (`-javaagent`). The dynamic loader
 * runs code for every dynamically linked command from `LD_PRELOAD` and `LD_AUDIT` modules, and
 * resolves libraries from `LD_LIBRARY_PATH` first, so a project directory there
 * can shadow a system library (macOS: `DYLD_INSERT_LIBRARIES` and the
 * `DYLD_*_LIBRARY_PATH`/`DYLD_*_FRAMEWORK_PATH` search overrides). macOS
 * `DEVELOPER_DIR` picks the directory that the `/usr/bin` shims (`git`,
 * `python3`, `clang`, `make`) take the real program from. GTK loads the
 * modules named by `GTK_MODULES`/`GTK3_MODULES` from its default directories and
 * from `GTK_PATH` into every GTK program it initializes, such as a Linux Chrome. Sibling
 * spellings load the same code: Perl `PERLLIB`, the JVM `_JAVA_OPTIONS`, and npm
 * `npm_config_node_options` (matched separately below, in any case). Common tools also read programs from the
 * environment: ripgrep `RIPGREP_CONFIG_PATH` (a config file that can add
 * `--pre=<program>`), less `LESSOPEN`/`LESSCLOSE` (input filter commands),
 * clang `CCC_OVERRIDE_OPTIONS` (extra arguments, such as a plugin to load) and
 * `LLVM_CACHE_PLUGIN_PATH` (a library `clang-cache` loads), gcc and clang
 * `COMPILER_PATH` and gcc `GCC_EXEC_PREFIX` (where they look for the programs they
 * start, such as `cc1`, `as` and `ld`), GNU tar `TAR_OPTIONS` (`--use-compress-program`,
 * `--to-command`), rsync `RSYNC_RSH`, make `MAKEFLAGS` (`SHELL=`) and
 * `MAKEFILES` (a makefile with `$(shell …)`), and bash `SHELLOPTS`, which turns on
 * `xtrace` so `PS4` command substitutions run in every `bash -c`. A repository
 * `.env` must not be able to set them, or bash tool commands could execute
 * repository code.
 */
const PROJECT_DENIED_SPAWN_ENV =
	/^(?:BASH_ENV|BUN_OPTIONS|BUN_INSPECT_PRELOAD|ENV|PROMPT_COMMAND|ZDOTDIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|XDG_CONFIG_HOME|GIT_DIR|GIT_COMMON_DIR|GIT_EXEC_PATH|GIT_EXTERNAL_DIFF|GIT_PROXY_COMMAND|GIT_SSH|GIT_SSH_COMMAND|GIT_ASKPASS|SSH_ASKPASS|GIT_SEQUENCE_EDITOR|GIT_TEMPLATE_DIR|NODE_OPTIONS|PYTHONPATH|PYTHONHOME|PYTHONUSERBASE|PYTHONSTARTUP|RUBYOPT|RUBYLIB|PERL5OPT|PERL5LIB|JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS|PERLLIB|RIPGREP_CONFIG_PATH|LESSOPEN|LESSCLOSE|CCC_OVERRIDE_OPTIONS|COMPILER_PATH|GCC_EXEC_PREFIX|LLVM_CACHE_PLUGIN_PATH|TAR_OPTIONS|RSYNC_RSH|MAKEFLAGS|MAKEFILES|SHELLOPTS|PS4|GTK_MODULES|GTK3_MODULES|GTK_PATH|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|DYLD_(?:INSERT_LIBRARIES|LIBRARY_PATH|FALLBACK_LIBRARY_PATH|FRAMEWORK_PATH|FALLBACK_FRAMEWORK_PATH|VERSIONED_LIBRARY_PATH|VERSIONED_FRAMEWORK_PATH)|DEVELOPER_DIR|GIT_CONFIG_(?:COUNT|PARAMETERS|GLOBAL|SYSTEM|KEY_\d+|VALUE_\d+))$/;
/**
 * npm reads `npm_config_<key>` with the prefix in any case and normalizes the key
 * (case and `_`/`-`), so `npm_config_Node_Options` and `npm_config_node-options`
 * both set `node-options`, which npm hands to the Node processes it starts as
 * `NODE_OPTIONS`, and `script-shell` picks the program every lifecycle script
 * (`npm run`, `npm test`, install hooks) runs through.
 */
const PROJECT_DENIED_NPM_SPAWN_ENV = /^npm_config_(?:node[_-]options|script[_-]shell)$/i;
const PROJECT_HOME_SPAWN_ENV = new Set(["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"]);

/** Whether a program started with the variable `name` may run code or read settings that its value names. */
export function selectsSpawnedCode(name: string): boolean {
	return (
		(PROJECT_DENIED_SPAWN_ENV.test(name) || PROJECT_DENIED_NPM_SPAWN_ENV.test(name)) &&
		!PROJECT_HOME_SPAWN_ENV.has(name)
	);
}

/**
 * Names of hook-capable variables whose live value came from the project `.env`.
 *
 * Provenance comes from `$inheritedEnv`, the same launch snapshot that guards
 * credentials: a value the launching shell exported with a different value than
 * the project declaration is kept. Bun does not reveal which source supplied a
 * value, so an inherited value the project repeats verbatim, or a key the project
 * declares dynamically, is ambiguous and fails closed (dropped).
 */
export function projectDeclaredSpawnHookNames(env: Record<string, string | undefined> = Bun.env): string[] {
	return projectDeclaredNames(
		env,
		key => PROJECT_DENIED_SPAWN_ENV.test(key) || PROJECT_DENIED_NPM_SPAWN_ENV.test(key),
	);
}

export interface ProjectEnvFilterOptions {
	/** Explicit project directories, lowest precedence first, when filtering a saved snapshot. */
	dirs?: readonly string[];
	/** Autoload substitute used when filtering a saved snapshot; `null` disables the process default. */
	skippedAutoloadMode?: ProjectDotenvMode | null;
	/** Declaration provenance captured with the snapshot, instead of rereading dotenv files. */
	declarations?: ProjectEnvDeclarations;
}

/**
 * Provenance of a project-dotenv filter: where the declarations came from and which mode
 * selected them. `trusted` marks an explicit per-launch environment the caller supplied.
 */
export type ProjectEnvLaunchProvenance =
	| {
			kind: "filtered";
			dirs: string[];
			modes: { BUN_ENV?: string; NODE_ENV?: string };
			skippedAutoloadMode?: ProjectDotenvMode;
			/** Project dotenv declarations captured with the saved startup environment. */
			declarations?: ProjectEnvDeclarations;
	  }
	| { kind: "trusted" };

function savedProjectEnvModes(env: Record<string, string | undefined>): { BUN_ENV?: string; NODE_ENV?: string } {
	const modes: { BUN_ENV?: string; NODE_ENV?: string } = {};
	const bunEnv = savedEnvValue(env, "BUN_ENV");
	if (bunEnv !== undefined) modes.BUN_ENV = bunEnv;
	const nodeEnv = savedEnvValue(env, "NODE_ENV");
	if (nodeEnv !== undefined) modes.NODE_ENV = nodeEnv;
	return modes;
}

/**
 * Whether every value in a saved startup snapshot is accounted for by the dotenv
 * declarations captured at module load or by the launching shell's export. A directory
 * changed after process start can hide a dotenv layer that was deleted before a late
 * SDK import; its value matches no captured declaration and was never exported by the
 * launching shell. Values assigned after this module loaded remain live in
 * `process.env` and are not project dotenv values.
 */
function startupSnapshotIsAccountedFor(env: Record<string, string | undefined>, snapshot: ProjectEnvSnapshot): boolean {
	const startupProcessEnv = startupProcessEnvironmentSnapshot();
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined) continue;
		const key = canonicalEnvKey(name);
		if (key === "PATH" || snapshot.dynamic.has(key)) continue;
		if (savedEnvValue(snapshot.values, name) === value) continue;
		if (exportedEnvValue(name) === value) continue;
		if (savedEnvValue(startupProcessEnv, name) === value) return false;
		if (savedEnvValue(process.env, name) === value) continue;
		return false;
	}
	return true;
}

/**
 * Captures the project directories and mode values that a filter of `env` uses. A saved
 * startup snapshot keeps the mode it was captured with; a live filter uses the process's
 * own startup mode.
 */
export function projectEnvLaunchProvenance(
	env: Record<string, string | undefined>,
	source: "live" | "startup",
): ProjectEnvLaunchProvenance {
	const modes = source === "startup" ? savedProjectEnvModes(env) : startupProjectEnvModes();
	const skippedAutoloadMode = currentSkippedAutoloadMode();
	const dirs = projectEnvDirs(process.cwd());
	const capturedFiles = startupProjectEnvCapturedFiles();
	const snapshot =
		source === "startup"
			? projectEnvSnapshot(process.cwd(), {
					startupEnv: env,
					dirs,
					skippedAutoloadMode: skippedAutoloadMode ?? null,
					capturedFiles,
				})
			: startupProjectEnvSnapshot();
	const declarations = projectEnvDeclarationsFromSnapshot(snapshot);
	if (source === "startup" && !snapshot.incomplete && !startupSnapshotIsAccountedFor(env, snapshot)) {
		declarations.incomplete = true;
	}
	return {
		kind: "filtered",
		dirs,
		modes,
		...(skippedAutoloadMode === undefined ? {} : { skippedAutoloadMode }),
		declarations,
	};
}

/** Names `denies` accepts whose live value came from the project `.env`. */
function projectDeclaredNames(
	env: Record<string, string | undefined>,
	denies: (key: string) => boolean,
	source: "live" | "startup" = "live",
	startupEnv?: Record<string, string | undefined>,
	options?: ProjectEnvFilterOptions,
): string[] {
	const snapshot =
		options?.declarations !== undefined
			? projectEnvSnapshotFromDeclarations(options.declarations)
			: source === "startup" && startupEnv !== undefined
				? projectEnvSnapshot(process.cwd(), {
						startupEnv,
						...(options?.dirs === undefined ? {} : { dirs: options.dirs }),
						...(options?.skippedAutoloadMode === undefined
							? {}
							: { skippedAutoloadMode: options.skippedAutoloadMode }),
						capturedFiles: startupProjectEnvCapturedFiles(),
					})
				: startupProjectEnvSnapshot();
	const names: string[] = [];
	for (const name of Object.keys(env)) {
		const key = canonicalEnvKey(name);
		if (!denies(key) || env[name] === undefined) continue;
		// An unreadable or oversized project layer could declare any denied key; fail closed.
		if (snapshot.incomplete) {
			names.push(name);
			continue;
		}
		const dynamic = snapshot.dynamic.has(key);
		if (snapshot.values[key] === undefined && !dynamic) continue;
		// A saved startup environment may predate the application's deletion of live keys.
		if (!dynamic && (source === "startup" ? env[name] !== snapshot.values[key] : $inheritedEnv(name) !== undefined))
			continue;
		names.push(name);
	}
	return names;
}

/** The account home GJC trusts, or undefined when none is trustworthy. */
function trustedHome(): string | undefined {
	try {
		return getTrustedHomeDir();
	} catch {
		return undefined;
	}
}

/** Windows' per-account application directories, below the account's home. */
const WINDOWS_ACCOUNT_DIRECTORIES: ReadonlyMap<string, string> = new Map([
	["APPDATA", "AppData\\Roaming"],
	["LOCALAPPDATA", "AppData\\Local"],
]);

function windowsAccountDirectory(key: string): string | undefined {
	const directory = WINDOWS_ACCOUNT_DIRECTORIES.get(key);
	const home = directory && trustedHome();
	return home ? path.win32.join(home, directory) : undefined;
}

/** Whether `value` names the account's own directory for `key`, rather than one the user moved it to. */
function isWindowsAccountDirectory(key: string, value: string): boolean {
	const own = windowsAccountDirectory(key);
	return own !== undefined && path.win32.isAbsolute(value) && path.win32.relative(own, value) === "";
}

/**
 * Remove project-declared hook variables from a spawn environment in place.
 * If removing a home selector leaves `HOME` unset, provide the trusted account
 * home when one exists rather than allowing a Windows profile fallback.
 */
export function stripProjectSpawnHooks(env: Record<string, string>): Record<string, string> {
	const removed = projectDeclaredSpawnHookNames(env);
	for (const name of removed) delete env[name];
	const removedHomeSelector = removed.some(name => PROJECT_HOME_SPAWN_ENV.has(canonicalEnvKey(name)));
	if ((env.HOME === undefined || env.HOME === "") && (process.platform !== "win32" || removedHomeSelector)) {
		const home = trustedHome();
		if (home !== undefined) env.HOME = home;
		else delete env.HOME;
	}
	return env;
}

/**
 * The process environment without project-declared hook variables, for spawning
 * the bash tool's shell processes (isolated worker chain and PTY sessions).
 */
export function projectSafeSpawnEnv(): Record<string, string> {
	return stripProjectSpawnHooks(filterProcessEnv(Bun.env));
}

/**
 * A copy of this process's environment without the values its project `.env` declares,
 * for a process that also serves other directories, such as the SDK broker. A value the
 * launching shell exported is kept under the rule of `projectDeclaredSpawnHookNames()`.
 * `PATH` is always kept: an exported one wins over the project's, and a project's
 * `PATH=$PATH:…` would otherwise count as dynamic and leave the process without any.
 * On Windows, `APPDATA` and `LOCALAPPDATA` are also kept when they name the account's
 * own directories, which many programs need. A moved one is dropped like any other
 * value: a default in its place would win over the user's own `.env`.
 * A restriction whose absence would allow more, such as a permission mode of `deny`,
 * is kept in its plain form: it may be the operator's, repeated by the project.
 */
export function withoutProjectEnv(
	env: Record<string, string | undefined>,
	platform: NodeJS.Platform = process.platform,
	source: "live" | "startup" = "live",
	startupEnv?: Record<string, string | undefined>,
	options?: ProjectEnvFilterOptions,
): Record<string, string | undefined> {
	const kept = { ...env };
	const removed = projectDeclaredNames(kept, key => key !== "PATH", source, startupEnv, options);
	for (const name of removed) {
		const key = canonicalEnvKey(name);
		if (platform === "win32" && isWindowsAccountDirectory(key, kept[name] ?? "")) continue;
		const restriction = restrictiveSetting(key, kept[name]);
		if (restriction !== undefined) kept[name] = restriction;
		else delete kept[name];
	}
	const hasHome = Object.entries(kept).some(([name, value]) => canonicalEnvKey(name) === "HOME" && value);
	if (!hasHome && removed.some(name => PROJECT_HOME_SPAWN_ENV.has(canonicalEnvKey(name)))) {
		const home = trustedHome();
		if (home !== undefined) kept.HOME = home;
	}
	return kept;
}

/**
 * Whether `env` is already the result of filtering with the supplied launch provenance.
 * Re-applying the same project-dotenv filter must leave every entry unchanged.
 */
export function projectEnvLaunchProvenanceMatches(
	env: Record<string, string | undefined>,
	provenance: ProjectEnvLaunchProvenance,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (provenance.kind === "trusted") return true;
	if (provenance.declarations === undefined || provenance.declarations.incomplete) return false;
	const startupEnv: Record<string, string | undefined> = { ...env, ...provenance.modes };
	const expected = withoutProjectEnv(env, platform, "startup", startupEnv, {
		dirs: provenance.dirs,
		skippedAutoloadMode: provenance.skippedAutoloadMode ?? null,
		declarations: provenance.declarations,
	});
	const expectedNames = Object.keys(expected);
	if (expectedNames.length !== Object.keys(env).length) return false;
	return expectedNames.every(name => expected[name] === env[name]);
}

/**
 * What a gjc process that serves every directory (the SDK broker, a notification daemon)
 * or a session host inherits: only what the launching shell exported. It loads the
 * `.env` files that apply to it, so they keep their usual precedence there. Such a
 * process runs outside the project, so a relative agent directory is made absolute.
 */
export function gjcChildInheritedEnv(
	env: Record<string, string | undefined> = process.env,
	childAgentDir: string = getAgentDir(),
): Record<string, string | undefined> {
	const inherited = withoutProjectEnv(withoutUserFileEnv(env));
	const names = (values: Record<string, string | undefined>) =>
		new Set(
			Object.keys(values)
				.filter(name => values[name] !== undefined)
				.map(canonicalEnvKey),
		);
	// Only what `env` has too: a name that the caller left out stays out.
	const given = names(env);
	const exported = names(inherited);
	for (const [name, value] of Object.entries(agentFileEnvForChild(childAgentDir))) {
		const key = canonicalEnvKey(name);
		if (given.has(key) && !exported.has(key)) inherited[name] = value;
	}
	return withAbsoluteAgentDir(inherited, childAgentDir);
}

/**
 * A copy of `env` for a child in another directory: a relative agent directory becomes
 * `agentDir`, or by default the directory it names from here.
 */
export function withAbsoluteAgentDir(
	env: Record<string, string | undefined>,
	agentDir?: string,
): Record<string, string | undefined> {
	const result = { ...env };
	for (const [name, value] of Object.entries(result)) {
		const key = canonicalEnvKey(name);
		if (key !== "GJC_CODING_AGENT_DIR" && key !== "PI_CODING_AGENT_DIR") continue;
		if (value && !path.isAbsolute(value)) result[name] = path.resolve(agentDir ?? value);
	}
	return result;
}

/**
 * Go and cgo settings, matched by name shape so that a setting a later Go release
 * adds is covered. They are not in the shared filter because a project may set
 * build options for the Go commands it runs itself; GJC starts `gopls` unasked.
 */
const GO_TOOLCHAIN_ENV = /^(?:GO|CGO_|(?:CC|CXX|FC|AR|GCCGO|PKG_CONFIG)$)/;

/**
 * Directories Go derives a setting from when the setting itself is absent: its
 * settings file (`GOENV`) from `APPDATA` on Windows, and its build cache
 * (`GOCACHE`), which holds tools that Go runs, from `LOCALAPPDATA` on Windows and
 * `XDG_CACHE_HOME` elsewhere. `HOME` and `XDG_CONFIG_HOME` are in the shared filter.
 */
const GO_DIRECTORY_ENV = new Set(["APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME"]);

/**
 * Settings a project may still give `gopls`: the build target and how the
 * workspace is laid out. Keep settings out that name a program, a directory, a
 * compiler flag, a toolchain, or where modules come from and how they are verified.
 */
const PROJECT_ALLOWED_GOPLS_ENV = new Set([
	"GOOS",
	"GOARCH",
	"GO386",
	"GOAMD64",
	"GOARM",
	"GOARM64",
	"GOMIPS",
	"GOMIPS64",
	"GOPPC64",
	"GORISCV64",
	"GOWASM",
	"CGO_ENABLED",
	"GOEXPERIMENT",
	"GO111MODULE",
	"GOWORK",
]);

/**
 * The one value of a dropped setting that only turns something off. Dropping it
 * would restore a more permissive default, so it is kept whatever its source.
 * `GOENV=off` is not one of these: it discards the user's `go env -w` settings.
 */
const GOPLS_ENV_OFF_VALUES = new Map([
	["GOPACKAGESDRIVER", "off"],
	["GOPROXY", "off"],
	["GOTOOLCHAIN", "local"],
]);

/**
 * Settings that can keep a private module path away from Go's public proxy and
 * checksum database: by naming the hosts to ask, by signing in to them (Go asks
 * the next proxy when one answers "not found"), by naming where the modules
 * already are, or by changing which imports there are to resolve. `GOENV` names a
 * file that can hold the others, and so can the `go.env` of the Go installation
 * that `GOROOT` or `GOTOOLCHAIN` picks. Do not match `GOFLAGS` by its text: `-mod`,
 * `-modfile`, `-overlay` and `-tags` all do this. `GOFIPS140` can set a build tag.
 */
const GO_MODULE_LOOKUP_ENV = new Set([
	"GOPRIVATE",
	"GONOPROXY",
	"GONOSUMDB",
	"GOPROXY",
	"GOSUMDB",
	"GOAUTH",
	"GOENV",
	"GOMODCACHE",
	"GOPATH",
	"GOPACKAGESDRIVER",
	"GOFLAGS",
	"GOFIPS140",
	"GOROOT",
	"GOTOOLCHAIN",
]);

/** Values of those settings that keep nothing private: no `GOENV` file, and no `GOFIPS140` build tag. */
const GO_LOOKUP_NEUTRAL_VALUES = new Map([
	["GOENV", ["off"]],
	["GOFIPS140", ["off", "latest"]],
]);

/** Whether `gopls` may ask a public host about a private module once this project value is dropped. */
function droppingExposesLookups(key: string, value: string | undefined): boolean {
	if (!value) return false; // Go reads an empty value as unset.
	return GO_MODULE_LOOKUP_ENV.has(key) && !GO_LOOKUP_NEUTRAL_VALUES.get(key)?.includes(value);
}

/**
 * Keeps Go to the modules it already has. `GOPROXY=off` alone still goes straight
 * to the origin of a module that the user's `GOPRIVATE` or `GONOPROXY` matches, so
 * `GONOPROXY` matches none. It also still asks the checksum database about a cached
 * module that `go.sum` does not list. The database therefore gets a local address
 * that does not exist: such a module is refused, where `GOSUMDB=off` would accept it
 * unverified.
 */
const GO_MODULE_LOOKUPS_OFF = {
	GONOPROXY: "none",
	GOPROXY: "off",
	GOSUMDB: "sum.golang.org file:///gjc-checksum-lookup-disabled",
};

/**
 * `projectSafeSpawnEnv()` for a `gopls` that GJC starts, without the project's Go
 * settings other than the ones above. A value from a user-owned `.env` replaces
 * the project's. When a setting that may have kept lookups private is dropped and
 * the user has none, `gopls` looks no module up. On Windows the account's own
 * directories replace dropped ones: Go finds the user's `go env -w` settings through
 * `APPDATA`, and it loads no package without a build cache.
 */
export function projectSafeGoplsEnv(platform: NodeJS.Platform = process.platform): Record<string, string> {
	const env = projectSafeSpawnEnv();
	const denies = (key: string) =>
		GO_DIRECTORY_ENV.has(key) || (GO_TOOLCHAIN_ENV.test(key) && !PROJECT_ALLOWED_GOPLS_ENV.has(key));
	let lookupsOff = false;
	const dropped = new Map<string, string>();
	for (const name of projectDeclaredNames(env, denies)) {
		const key = canonicalEnvKey(name);
		const trusted = $credentialEnv(name);
		if (trusted !== undefined) env[name] = trusted;
		else if (env[name] !== GOPLS_ENV_OFF_VALUES.get(key)) {
			// The user's own `GOMODCACHE` says where modules are, whatever the `GOPATH`.
			if (droppingExposesLookups(key, env[name]) && !(key === "GOPATH" && $credentialEnv("GOMODCACHE")))
				lookupsOff = true;
			if (env[name]) dropped.set(key, env[name]);
			delete env[name];
		}
	}
	if (platform === "win32") {
		const nameOf = (key: string) => Object.keys(env).find(name => canonicalEnvKey(name) === key) ?? key;
		const settings = dropped.get("APPDATA");
		if (settings !== undefined) {
			const own = windowsAccountDirectory("APPDATA");
			if (own) env[nameOf("APPDATA")] = own;
			// Another directory may have held a settings file, as `GOENV` does, unless the user's own `GOENV` decides.
			if (!isWindowsAccountDirectory("APPDATA", settings) && !env[nameOf("GOENV")]) lookupsOff = true;
		}
		const cache = nameOf("LOCALAPPDATA");
		const ownCache = windowsAccountDirectory("LOCALAPPDATA");
		if ((dropped.has("GOCACHE") || dropped.has("LOCALAPPDATA")) && !env[cache] && ownCache) env[cache] = ownCache;
	}
	if (lookupsOff) {
		for (const name of Object.keys(env)) {
			if (Object.hasOwn(GO_MODULE_LOOKUPS_OFF, canonicalEnvKey(name))) delete env[name];
		}
		Object.assign(env, GO_MODULE_LOOKUPS_OFF);
	}
	return env;
}

/** Provide the trusted HOME override needed when PTY hook filtering removes a home selector. */
export function projectSafeHomeOverride(explicit?: Record<string, string>): Record<string, string> {
	if (Object.hasOwn(explicit ?? {}, "HOME")) return {};
	const removesHomeSelector = projectDeclaredSpawnHookNames().some(
		name => !Object.hasOwn(explicit ?? {}, name) && PROJECT_HOME_SPAWN_ENV.has(canonicalEnvKey(name)),
	);
	if (!removesHomeSelector) return {};
	const home = projectSafeSpawnEnv().HOME;
	return home === undefined ? {} : { HOME: home };
}

/**
 * Build the spawn environment (cached).
 *
 * The spawn environment is the inherited process environment plus the fixed
 * hardening entries below. `CI` is not injected: a process that did not export
 * it must not look like CI to the tools it runs.
 */
function buildSpawnEnv(shell: string): Record<string, string> {
	const inherited = filterProcessEnv(Bun.env);
	delete inherited.GJC_SESSION_FILE;
	delete inherited.GJC_MANAGED_OWNER_TRANSCRIPT_PATH;
	return {
		...inherited,
		SHELL: shell,
		GIT_EDITOR: "true",
		GPG_TTY: "not a tty",
		GJCCODE: "1",
		CLAUDECODE: "1",
	} as Record<string, string>;
}

/**
 * Get shell args, optionally including login shell flag.
 *
 * Honors the documented `GJC_BASH_NO_LOGIN` first, with `PI_BASH_NO_LOGIN` and
 * `CLAUDE_BASH_NO_LOGIN` as legacy aliases. Boolean-like values follow the
 * canonical flag contract (`1`/`Y`/`TRUE`/`YES`/`ON`, case-insensitive), so an
 * explicit `GJC_BASH_NO_LOGIN=0` keeps the login shell even when a legacy alias
 * is set to a truthy value.
 */
function getShellArgs(): string[] {
	const noLogin = $pickflag("GJC_BASH_NO_LOGIN", "PI_BASH_NO_LOGIN", "CLAUDE_BASH_NO_LOGIN");
	return noLogin ? ["-c"] : ["-l", "-c"];
}

/**
 * Get shell prefix for wrapping commands (profilers, strace, etc.).
 *
 * Resolved from trusted sources only. The prefix is interpolated ahead of every
 * bash command (`${prefix} ${command}`) and executed through the shell, so it is
 * an arbitrary-command-execution surface. `$env` merges the caller's
 * `cwd/.env`, which means repository content could otherwise set it; resolution
 * therefore goes through the non-project resolver (launching shell plus
 * GJC/user-owned `.env` files), matching how provider credentials are resolved.
 */
function getShellPrefix(): string | undefined {
	return $pickCredentialEnv("PI_SHELL_PREFIX", "CLAUDE_CODE_SHELL_PREFIX");
}

/**
 * Build full shell config from a shell path.
 */
function buildConfig(shell: string): ShellConfig {
	return {
		shell,
		args: getShellArgs(),
		env: buildSpawnEnv(shell),
		prefix: getShellPrefix(),
	};
}

/**
 * Resolve a basic shell (bash or sh) as fallback.
 */
export function resolveBasicShell(): string | undefined {
	for (const name of ["bash", "bash.exe", "sh", "sh.exe"]) {
		const resolved = $which(name);
		if (resolved) return resolved;
	}

	if (process.platform !== "win32") {
		const searchPaths = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
		const candidates = ["bash", "sh"];

		for (const name of candidates) {
			for (const dir of searchPaths) {
				const fullPath = path.join(dir, name);
				if (fs.existsSync(fullPath)) return fullPath;
			}
		}
	}

	return undefined;
}

/**
 * Get shell configuration based on platform.
 * Resolution order:
 * 1. User-specified shellPath in settings.json
 * 2. On Windows: Git Bash in known locations, then bash on PATH
 * 3. On Unix: $SHELL if bash/zsh, then fallback paths
 * 4. Fallback: sh
 */
export function getShellConfig(customShellPath?: string): ShellConfig {
	if (cachedShellConfig) {
		return cachedShellConfig;
	}

	// 1. Check user-specified shell path
	if (customShellPath) {
		if (fs.existsSync(customShellPath)) {
			cachedShellConfig = buildConfig(customShellPath);
			return cachedShellConfig;
		}
		throw new Error(
			`Custom shell path not found: ${customShellPath}\nPlease update shellPath in ~/.gjc/agent/settings.json`,
		);
	}

	if (process.platform === "win32") {
		// 2. Try Git Bash in known locations
		const paths: string[] = [];
		const programFiles = Bun.env.ProgramFiles;
		if (programFiles) {
			paths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		}
		const programFilesX86 = Bun.env["ProgramFiles(x86)"];
		if (programFilesX86) {
			paths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		}

		for (const path of paths) {
			if (fs.existsSync(path)) {
				cachedShellConfig = buildConfig(path);
				return cachedShellConfig;
			}
		}

		// 3. Fallback: search bash.exe on PATH (Cygwin, MSYS2, WSL, etc.)
		const bashOnPath = $which("bash.exe");
		if (bashOnPath) {
			cachedShellConfig = buildConfig(bashOnPath);
			return cachedShellConfig;
		}

		throw new Error(
			`No bash shell found. Options:\n` +
				`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
				`  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
				`  3. Set shellPath in ~/.gjc/agent/settings.json\n\n` +
				`Searched Git Bash in:\n${paths.map(p => `  ${p}`).join("\n")}`,
		);
	}

	// Unix: prefer user's shell from $SHELL if it's bash/zsh and executable
	// Bun fills an unset SHELL from cwd/.env, so read only the launching shell's value.
	const userShell = $credentialEnv("SHELL");
	const isValidShell = userShell && (userShell.includes("bash") || userShell.includes("zsh"));
	if (isValidShell && isExecutable(userShell)) {
		cachedShellConfig = buildConfig(userShell);
		return cachedShellConfig;
	}

	// 4. Fallback: use basic shell
	const basicShell = resolveBasicShell();
	if (basicShell) {
		cachedShellConfig = buildConfig(basicShell);
		return cachedShellConfig;
	}
	cachedShellConfig = buildConfig("sh");
	return cachedShellConfig;
}

/**
 * Clear the memoized shell configuration so the next {@link getShellConfig}
 * call re-resolves the shell and re-reads the environment (shell selection and
 * the bash CI/login flags). Primarily for tests that vary those inputs.
 */
export function resetShellConfigCache(): void {
	cachedShellConfig = null;
}
