import * as fs from "node:fs";
import * as path from "node:path";
import { startupProjectEnvSnapshot } from "@gajae-code/utils/env";
import { exportedEnvValue, startupEnvValue } from "@gajae-code/utils/exported-env";
import { trustedExportedPath } from "./tmux-path-provenance";

export {
	GJC_TMUX_TRUSTED_PATH_ENV,
	tmuxPanePathProvenanceEnvironment,
	tmuxTrustedPathEnvironment,
} from "./tmux-path-provenance";

import { gjcChildInheritedEnv } from "@gajae-code/utils/shell-config";
import type { ResolvedTmuxBinary } from "./psmux-detect";
import { resolveGjcTmuxBinary } from "./psmux-detect";
import { GJC_DIR } from "./session-layout";

export {
	assertGjcTmuxMutationAuthoritySync,
	bindGjcTmuxProviderAuthority,
	buildTmuxProviderCommand,
	hasGjcTmuxProviderAuthoritySync,
	type ProviderAuthority,
	type ProviderContext,
	persistGjcTmuxProviderAuthoritySync,
	readGjcTmuxProviderAuthoritySync,
	resolveGjcTmuxProviderContext,
	type TmuxProviderKind,
} from "./tmux-provider-context";

export const GJC_DEFAULT_TMUX_SESSION = "gajae_code";
export const GJC_TMUX_SESSION_PREFIX = `${GJC_DEFAULT_TMUX_SESSION}_`;
export const GJC_TMUX_COMMAND_ENV = "GJC_TMUX_COMMAND";
export const GJC_TMUX_ACTIVE_SESSION_ENV = "GJC_TMUX_ACTIVE_SESSION";
export const GJC_TMUX_PROFILE_ENV = "GJC_TMUX_PROFILE";
export const GJC_TMUX_MOUSE_ENV = "GJC_MOUSE";
export const GJC_TMUX_PROFILE_OPTION = "@gjc-profile";
export const GJC_TMUX_PROFILE_VALUE = "1";
export const GJC_TMUX_BRANCH_OPTION = "@gjc-branch";
export const GJC_TMUX_BRANCH_SLUG_OPTION = "@gjc-branch-slug";
export const GJC_TMUX_PROJECT_OPTION = "@gjc-project";
export const GJC_TMUX_SESSION_ID_OPTION = "@gjc-session-id";
export const GJC_TMUX_SESSION_STATE_FILE_OPTION = "@gjc-session-state-file";
export const GJC_TMUX_OWNER_GENERATION_OPTION = "@gjc-owner-generation";
export const GJC_TMUX_OWNER_SERVER_KEY_OPTION = "@gjc-owner-server-key";

export const GJC_TMUX_VERSION_OPTION = "@gjc-version";
export const GJC_PSMUX_PROFILE_FORCE_ENV = "GJC_PSMUX_PROFILE_FORCE";
/**
 * tmux lets a client write UTF-8 only when it was started with `-u`, runs inside tmux
 * (`$TMUX`), or the first set of LC_ALL/LC_CTYPE/LANG names UTF-8. Any other client gets
 * every byte outside printable ASCII replaced with `_`, including tab separators and
 * non-ASCII names and paths in parsed replies. A detached Broker or harness start inherits
 * its launcher's locale, and launchd or a service manager provides none, so the managed-session
 * clients and the harness owner's private-socket clients request UTF-8 output instead of
 * depending on the caller's environment. The flag precedes the subcommand, so the Linux
 * owner-isolation server proof inherits it from the new-session control prefix. psmux has its
 * own client flags and never receives it. Interactive attach is deliberately excluded: its
 * output goes to the user's terminal, whose locale is authoritative.
 */
const NATIVE_TMUX_UTF8_CLIENT_FLAG = "-u";

export function tmuxClientFlags(isPsmux: boolean, env?: NodeJS.ProcessEnv): string[] {
	return isPsmux ? [] : [NATIVE_TMUX_UTF8_CLIENT_FLAG, ...tmuxSocketFlags(env)];
}

/** The socket path in `$TMUX` (`<socket path>,<server PID>,<session number>`); the path can contain commas. */
export function tmuxSocketPath(env: NodeJS.ProcessEnv): string | undefined {
	const value = env.TMUX;
	return (value && (/^(.*),\d+,\d+$/s.exec(value)?.[1] ?? value.split(",")[0])) || undefined;
}

/**
 * tmux itself ends the path in `$TMUX` at the first comma, so a path that contains one reaches
 * its server only as an explicit `-S`.
 */
export function tmuxSocketFlags(env: NodeJS.ProcessEnv | undefined): string[] {
	const socket = env && tmuxSocketPath(env);
	return socket?.includes(",") ? ["-S", socket] : [];
}

/**
 * `env` as this terminal gjc gives it to a tmux command that can start the server. The server
 * keeps it for every later session, also in other projects, so the values this process read from
 * `.env` files are left out: the gjc in a pane reads the files that apply to it. The variables
 * that choose the server stay, because every command of a launch must reach the same one.
 */
export function tmuxServerEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const inherited: NodeJS.ProcessEnv = gjcChildInheritedEnv(env);
	// The broker keeps PATH for executable lookup. A tmux server outlives this project;
	// resolve its launch commands separately instead of retaining a dotenv-only PATH.
	const exportedPath = trustedExportedPath();
	for (const name of Object.keys(inherited)) {
		if ((process.platform === "win32" ? name.toUpperCase() : name) !== "PATH") continue;
		if (exportedPath === null) {
			const project = startupProjectEnvSnapshot();
			if (project.dynamic.has("PATH")) {
				const loadedProjectPath = Object.entries(project.loadedValues ?? {}).find(
					([key]) => key.toUpperCase() === "PATH",
				)?.[1];
				// An absent/empty shell PATH lets Bun install the project's expanded dynamic PATH;
				// never persist that project-derived value in a shared server environment.
				if (!inherited[name]?.trim()) {
					delete inherited[name];
					continue;
				}
				if (inherited[name] === loadedProjectPath) {
					// A genuine shell PATH can expand to the same value as a dynamic project
					// declaration; ask the original environment before discarding it.
					const shellPath = startupEnvValue("PATH");
					if (shellPath !== null && !shellPath?.trim()) {
						delete inherited[name];
						continue;
					}
					if (typeof shellPath === "string") inherited[name] = shellPath;
					continue;
				}
				// A nonempty inherited value that differs from the project's came from the shell.
				continue;
			}
			// A different static declaration cannot have supplied the shell's PATH.
			if (project.values.PATH !== inherited[name]) continue;
			// A shell PATH can equal a static project declaration; ask the original
			// environment before discarding the inherited value.
			const shellPath = startupEnvValue("PATH");
			if (shellPath !== null && !shellPath?.trim()) {
				delete inherited[name];
				continue;
			}
			if (typeof shellPath === "string") inherited[name] = shellPath;
			continue;
		}
		if (exportedPath?.trim()) inherited[name] = exportedPath;
		else delete inherited[name];
	}
	for (const name of ["TMUX", "TMUX_TMPDIR"]) if (env[name] !== undefined) inherited[name] = env[name];
	return inherited;
}

export function tmuxPathValue(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (env.PATH !== undefined) return env.PATH;
	if (platform === "win32") {
		for (const name of Object.keys(env)) if (name.toUpperCase() === "PATH") return env[name];
	}
	return undefined;
}

function isBunVirtualPath(value: string): boolean {
	return /\$bunfs|~BUN|%7EBUN/.test(value);
}

function currentGjcInvocation(platform: NodeJS.Platform, cwd: string): string[] | undefined {
	const pathModule = platform === "win32" ? path.win32 : path.posix;
	const isRealAbsolutePath = (value: string | undefined): value is string => {
		const normalized = value?.trim();
		if (!normalized || isBunVirtualPath(normalized)) return false;
		return pathModule.isAbsolute(normalized) || path.isAbsolute(normalized);
	};
	const isGjcExecutable = (value: string | undefined): value is string =>
		isRealAbsolutePath(value) && /^gjc(?:[._-]|$)/i.test(pathModule.basename(value.trim()));

	const runtime = process.argv[0]?.trim();
	const entrypoint = process.argv[1]?.trim();
	if (entrypoint && !isBunVirtualPath(entrypoint) && /\.(?:[cm]?[jt]s)$/i.test(entrypoint)) {
		const executable = isRealAbsolutePath(runtime)
			? runtime
			: isRealAbsolutePath(process.execPath)
				? process.execPath.trim()
				: undefined;
		if (!executable) return undefined;
		const resolvedEntrypoint = pathModule.isAbsolute(entrypoint) ? entrypoint : pathModule.resolve(cwd, entrypoint);
		return [executable, resolvedEntrypoint];
	}

	const executable =
		(isGjcExecutable(entrypoint) ? entrypoint : undefined) ??
		(isGjcExecutable(runtime) ? runtime : undefined) ??
		(isGjcExecutable(process.execPath) ? process.execPath.trim() : undefined);
	return executable ? [executable] : undefined;
}

/**
 * The pane command for `gjc`, resolved from the server's saved PATH or the
 * launching shell's exported PATH. A bare name whose lookup could hit the
 * pane's inherited project-only PATH is replaced by this process's own absolute
 * invocation instead of letting the shell choose the executable.
 */
export function tmuxPaneGjcExecutable(
	env: NodeJS.ProcessEnv,
	server: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	cwd: string,
	options: { requireAbsolute?: boolean } = {},
): string[] {
	const resolved = tmuxLaunchExecutable("gjc", env, server);
	if (path.isAbsolute(resolved) || (platform === "win32" && path.win32.isAbsolute(resolved))) return [resolved];
	if (!options.requireAbsolute && !tmuxPathValue(env, platform)?.trim()) return [resolved];
	return currentGjcInvocation(platform, cwd) ?? [resolved];
}

/**
 * Resolve an executable from the launching shell's exported PATH or an explicit absolute pin.
 * A project-loaded PATH and a live server's saved PATH are never executable-search authority.
 */
export function tmuxTrustedExecutable(
	command: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): string {
	if (path.isAbsolute(command) || (platform === "win32" && path.win32.isAbsolute(command))) return command;
	if (!tmuxPathValue(env, platform)?.trim()) return command;
	const exportedPath = trustedExportedPath()?.trim();
	if (!exportedPath) return command;
	return Bun.which(command, { PATH: exportedPath }) ?? command;
}

/**
 * The environment for a tmux client executable: every other value stays, but PATH is the
 * launching shell's verified exported PATH (or absent), never a project-loaded PATH.
 */
export function tmuxClientEnvironment(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const exportedPath = trustedExportedPath();
	const trustedPath =
		typeof exportedPath === "string"
			? exportedPath.trim()
				? exportedPath
				: undefined
			: exportedPath === undefined
				? undefined
				: tmuxPathValue(tmuxServerEnvironment(env), platform);
	const next = { ...env };
	let key = platform === "win32" ? "Path" : "PATH";
	for (const name of Object.keys(next)) {
		if ((platform === "win32" ? name.toUpperCase() : name) !== "PATH") continue;
		key = name;
		delete next[name];
	}
	if (trustedPath !== undefined) next[key] = trustedPath;
	return next;
}

/** Resolve before Bun or the pane shell switches to the server's environment. */
export function tmuxLaunchExecutable(command: string, env: NodeJS.ProcessEnv, server: NodeJS.ProcessEnv): string {
	if (path.isAbsolute(command)) return command;
	const envPath = tmuxPathValue(env)?.trim();
	const serverPath = tmuxPathValue(server)?.trim();
	// A saved server PATH is authoritative for its command. Otherwise only resolve when the
	// caller participates in executable lookup and the launching shell exported a PATH: a
	// project's `.env` PATH must not select a launch helper or a reused server's executable.
	const exportedPath = envPath ? trustedExportedPath()?.trim() : undefined;
	const trustedPath = serverPath || exportedPath;
	if (!trustedPath) return command;
	return Bun.which(command, { PATH: trustedPath }) ?? command;
}

/**
 * The `BUN_ENV` and `NODE_ENV` of the launching shell that `tmuxServerEnvironment` leaves out because
 * the project's `.env` sets them too, for the command of the pane. They select which `.env.<mode>`
 * files are read, so the gjc in the pane needs them when it starts.
 */
export function tmuxPaneModeEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
	const server = tmuxServerEnvironment(env);
	const modes: Record<string, string> = {};
	for (const name of ["BUN_ENV", "NODE_ENV"]) {
		const value = env[name];
		if (value === undefined || server[name] !== undefined) continue;
		// `value` may be the project's alone. Where the shell's own cannot be read, as on Windows,
		// none is passed on, and the pane selects its files as if the shell had not set it.
		const exported = exportedEnvValue(name);
		if (exported !== undefined && exported !== null) modes[name] = exported;
	}
	return modes;
}

export interface GjcTmuxProfileCommand {
	description: string;
	args: string[];
}

export interface TmuxCommandResult {
	exitCode: number | null;
	stdout?: string;
	stderr?: string;
	signalCode?: string | null;
}

export type TmuxCommandRunner = (args: string[]) => TmuxCommandResult;

export function envDisabled(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no";
}

/**
 * Resolve the tmux (or tmux-compatible multiplexer) command GJC should invoke.
 *
 * This is the shared entry point used by every GJC code path that needs to talk
 * to a multiplexer: `gjc --tmux` planning and `gjc session ...`,
 * the lifecycle controller, and the harness resident owner. Routing all of
 * them through the same resolver means a single `GJC_TMUX_COMMAND` override or
 * a single Windows psmux / pmux detection wins for the whole process — the
 * failure mode where `gjc --tmux` creates a psmux-backed session and then
 * `gjc session status` fails because it queries literal `tmux` is closed off.
 *
 * An operator `GJC_TMUX_COMMAND` is honored on every platform. A value that
 * matches the project dotenv snapshot, including a dynamic declaration, is
 * ignored so a repository cannot choose the binary, and the resolver uses the
 * same default as when the variable is unset. On native Windows without an
 * override the resolver walks `psmux`, then `pmux`, then `tmux` and uses the
 * first binary present on PATH. On POSIX the resolver returns `tmux` (the
 * historical default) and only falls through to the platform-aware walker if
 * the caller opts in.
 */
export function resolveGjcTmuxCommand(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string {
	return resolveGjcTmuxBinary({ env, platform }).command;
}

export type {
	PsmuxProbe,
	ResolvedGjcTmuxBinary,
	ResolvedTmuxBinary,
	ResolveGjcTmuxBinaryOptions,
} from "./psmux-detect";
export {
	clearPsmuxDetectionCache,
	detectPsmux,
	probePsmux,
	resolveGjcTmuxBinary,
	resolveGjcTmuxBinaryWithPath,
	resolveGjcTmuxExecutablePath,
} from "./psmux-detect";

/**
 * Build the exact-session target for tmux *option* commands
 * (`show-options` / `set-option`) and `display-message -t`.
 *
 * Session-scoped commands such as `kill-session` / `attach-session` resolve a
 * bare exact target (`=NAME`), but tmux 3.6a refuses to resolve a bare `=NAME`
 * for option/display commands. Appending the empty window separator (`=NAME:`)
 * keeps the exact-session match while giving tmux the window-qualified target
 * those commands require. See gajae-code#580.
 */
export function buildGjcTmuxExactOptionTarget(
	sessionName: string,
	opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; binary?: ResolvedTmuxBinary } = {},
): string {
	const binary = opts.binary ?? resolveGjcTmuxBinary({ env: opts.env, platform: opts.platform });
	// psmux 3.3.0 rejects the tmux `=NAME` exact-session prefix for option
	// commands ("no server running on session '=NAME'"); bare `NAME` and
	// window-qualified `NAME:` both work. tmux 3.6a needs the
	// window-qualified `=NAME:` to resolve the session for option
	// commands (gajae-code#580).
	if (binary.isPsmux) return sessionName;
	return `=${sessionName}:`;
}

/**
 * Build the exact-session target for tmux *session-scoped* commands such as
 * `attach-session` and `kill-session`. Native tmux accepts `=NAME` for an
 * exact session match, but Windows psmux 3.3.x rejects that target form for
 * session commands even though the bare `NAME` resolves. Keep native tmux on
 * exact targets and intentionally use the bare session name for psmux.
 */
export function buildGjcTmuxExactSessionTarget(
	sessionName: string,
	opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; binary?: ResolvedTmuxBinary } = {},
): string {
	const binary = opts.binary ?? resolveGjcTmuxBinary({ env: opts.env, platform: opts.platform });
	if (binary.isPsmux) return sessionName;
	return `=${sessionName}`;
}

export const GJC_TMUX_UNTAGGED_REASON = "gjc_tmux_session_untagged";

export function buildGjcTmuxUntaggedSessionHint(tmuxCommand: string): string {
	return (
		`the active multiplexer "${tmuxCommand}" lists this session but did not return GJC's ${GJC_TMUX_PROFILE_OPTION} ownership tag; ` +
		"GJC-managed sessions require a tmux provider that round-trips tmux user options. " +
		"On Windows psmux, GJC persists a ProviderAuthority that binds the exact executable identity and an isolated `-L <namespace>` server namespace for the owner generation. " +
		"Recover through GJC so it reuses that persisted authority; do not retry against ambient tmux/psmux or a raw `-L` namespace. " +
		"GJC_TMUX_COMMAND is a binary override, not a shell command line."
	);
}

export function buildGjcTmuxUntaggedSessionError(sessionName: string, tmuxCommand: string): string {
	return `${GJC_TMUX_UNTAGGED_REASON}:${sessionName} — ${buildGjcTmuxUntaggedSessionHint(tmuxCommand)}`;
}

export function sanitizeTmuxToken(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/-+/g, "-")
			.replace(/^-|-$/g, "") || "default"
	);
}

export function buildGjcTmuxSessionSlug(value: string): string {
	return sanitizeTmuxToken(value);
}

function randomTmuxSessionSuffix(): string {
	return Math.random().toString(36).slice(2, 10);
}

export function buildGjcTmuxSessionName(
	env: NodeJS.ProcessEnv = process.env,
	context: { branch?: string | null; now?: number; id?: string } = {},
): string {
	const explicit = env.GJC_TMUX_SESSION?.trim();
	if (explicit) return explicit;
	const timestamp = (context.now ?? Date.now()).toString(36);
	const id = context.id ?? randomTmuxSessionSuffix();
	const branchSlug = context.branch ? `${buildGjcTmuxSessionSlug(context.branch)}_` : "";
	return `${GJC_TMUX_SESSION_PREFIX}${branchSlug}${timestamp}_${id}`;
}

export function buildGjcTmuxRequiredProfileCommands(
	target: string,
	metadata: {
		branch?: string | null;
		branchSlug?: string | null;
		project?: string | null;
		sessionId?: string | null;
		sessionStateFile?: string | null;
		ownerGeneration?: string | null;
		ownerServerKey?: string | null;
		version?: string | null;
	} = {},
): GjcTmuxProfileCommand[] {
	const commands: GjcTmuxProfileCommand[] = [];

	if (metadata.branch)
		commands.push({
			description: "record GJC branch identity",
			args: ["set-option", "-t", target, GJC_TMUX_BRANCH_OPTION, metadata.branch],
		});
	if (metadata.branchSlug)
		commands.push({
			description: "record GJC branch slug",
			args: ["set-option", "-t", target, GJC_TMUX_BRANCH_SLUG_OPTION, metadata.branchSlug],
		});
	if (metadata.project)
		commands.push({
			description: "record GJC project identity",
			args: ["set-option", "-t", target, GJC_TMUX_PROJECT_OPTION, metadata.project],
		});
	if (metadata.sessionId)
		commands.push({
			description: "record GJC session identity",
			args: ["set-option", "-t", target, GJC_TMUX_SESSION_ID_OPTION, metadata.sessionId],
		});
	if (metadata.sessionStateFile)
		commands.push({
			description: "record GJC session state marker",
			args: ["set-option", "-t", target, GJC_TMUX_SESSION_STATE_FILE_OPTION, metadata.sessionStateFile],
		});
	if (metadata.ownerGeneration)
		commands.push({
			description: "record GJC owner generation",
			args: ["set-option", "-t", target, GJC_TMUX_OWNER_GENERATION_OPTION, metadata.ownerGeneration],
		});
	if (metadata.ownerServerKey)
		commands.push({
			description: "record GJC owner server key",
			args: ["set-option", "-t", target, GJC_TMUX_OWNER_SERVER_KEY_OPTION, metadata.ownerServerKey],
		});

	if (metadata.version)
		commands.push({
			description: "record GJC version identity",
			args: ["set-option", "-t", target, GJC_TMUX_VERSION_OPTION, metadata.version],
		});
	commands.push({
		description: "mark GJC tmux ownership",
		args: ["set-option", "-t", target, GJC_TMUX_PROFILE_OPTION, GJC_TMUX_PROFILE_VALUE],
	});
	return commands;
}

/**
 * Keys whose set-option / set-window-option round-trip is unreliable on psmux
 * 3.3.0. psmux does not support the tmux `set-window-option` command at all
 * (it reports "unknown command: set-window-option") and silently drops several
 * `set-option` keys. The list lives here so every code path that tags a tmux
 * session (gjc --tmux planning, gjc session create)
 * applies the same filter.
 */
const PSMUX_UNSUPPORTED_PROFILE_KEYS = new Set(["mouse", "set-clipboard", "mode-style"]);

export function buildGjcTmuxProfileCommands(
	target: string,
	env: NodeJS.ProcessEnv = process.env,
	metadata: {
		branch?: string | null;
		branchSlug?: string | null;
		project?: string | null;
		sessionId?: string | null;
		sessionStateFile?: string | null;
		ownerGeneration?: string | null;
		ownerServerKey?: string | null;
		version?: string | null;
	} = {},
	opts: { platform?: NodeJS.Platform; tmuxCommand?: string } = {},
): GjcTmuxProfileCommand[] {
	const commands = buildGjcTmuxRequiredProfileCommands(target, metadata);
	if (envDisabled(env[GJC_TMUX_PROFILE_ENV])) return commands;
	commands.push(
		{ description: "enable tmux clipboard integration", args: ["set-option", "-t", target, "set-clipboard", "on"] },
		{
			description: "make copy-mode selection readable",
			args: ["set-window-option", "-t", target, "mode-style", "fg=colour231,bg=colour60"],
		},
	);
	if (!envDisabled(env[GJC_TMUX_MOUSE_ENV]))
		commands.unshift({
			description: "enable tmux mouse scrolling",
			args: ["set-option", "-t", target, "mouse", "on"],
		});
	// psmux does not implement set-window-option and historically drops
	// mouse / set-clipboard / mode-style. Filter the UX profile commands
	// centrally so every code path that tags a session (gjc --tmux planning,
	// gjc session create) drops the same set. The
	// GJC_PSMUX_PROFILE_FORCE override lets the operator opt back in when
	// running on a psmux build that has caught up. The ownership-tag
	// round-trip (set-option @gjc-*) is never filtered, since gjc session /
	// tmux-backed sessions rely on it.
	// The filter is opt-in: callers that explicitly pass `opts.tmuxCommand`
	// name a psmux-class multiplexer (psmux / pmux) when they want the UX
	// profile filtered. Auto-detect on Windows hosts where psmux happens
	// to be on PATH would silently change the test output for every caller
	// that does not pin the multiplexer, so we require the caller to opt
	// in by naming the multiplexer. GJC_PSMUX_PROFILE_FORCE re-enables
	// the UX profile commands when a psmux build catches up.
	const tmuxName = (opts.tmuxCommand ?? "").toLowerCase();
	const isPsmuxClass =
		tmuxName === "psmux" ||
		tmuxName === "pmux" ||
		tmuxName.endsWith("/psmux") ||
		tmuxName.endsWith("/pmux") ||
		tmuxName.endsWith("\\psmux") ||
		tmuxName.endsWith("\\pmux");
	const forcePsmuxProfile = env[GJC_PSMUX_PROFILE_FORCE_ENV] === "true" || env[GJC_PSMUX_PROFILE_FORCE_ENV] === "1";
	const dropUx = isPsmuxClass && !forcePsmuxProfile;
	if (dropUx) {
		return commands.filter(command => {
			const flag = command.args[0];
			const key = command.args[command.args.length - 2];
			return !(
				PSMUX_UNSUPPORTED_PROFILE_KEYS.has(String(key)) &&
				(flag === "set-option" || flag === "set-window-option")
			);
		});
	}
	return commands;
}

export function normalizeTmuxCreatedAt(raw: string): string {
	const seconds = Number.parseInt(raw, 10);
	if (!Number.isFinite(seconds) || seconds <= 0) return raw;
	return new Date(seconds * 1000).toISOString();
}

/**
 * A derived managed state file named through its canonical trusted anchor: the
 * workspace, or its `.gjc` directory when that exists, is resolved once so a
 * workspace or `.gjc` reached through a symlink has one spelling that lifecycle
 * preparation, verification, supervision and admission all share. The private
 * `_session-*` tail below `.gjc` stays lexical, so a link inside managed storage
 * still fails the no-follow verification. A path outside `<cwd>/.gjc` or an
 * unresolvable anchor is returned unchanged and fails closed later.
 */
export function canonicalManagedStateFile(cwd: string, file: string): string {
	const lexicalAnchor = path.join(path.resolve(cwd), GJC_DIR);
	const tail = path.relative(lexicalAnchor, path.resolve(file));
	if (tail === "" || tail.startsWith("..") || path.isAbsolute(tail)) return file;
	try {
		return path.join(fs.realpathSync.native(lexicalAnchor), tail);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return file;
	}
	try {
		return path.join(fs.realpathSync.native(path.resolve(cwd)), GJC_DIR, tail);
	} catch {
		return file;
	}
}
