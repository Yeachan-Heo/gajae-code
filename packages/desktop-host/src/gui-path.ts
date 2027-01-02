import * as fs from "node:fs";
import * as path from "node:path";
import { getTrustedHomeDir } from "@gajae-code/utils/dirs";
import { parseShellEnvFile, projectEnvDirs } from "@gajae-code/utils/env-file";

/**
 * Startup files for the active shell, in the order a login shell reads them. Only static
 * assignments are interpreted; shell code is never executed to discover PATH. Files from another
 * shell family are not read, so a legacy Bash file cannot override a zsh PATH or vice versa.
 * A Bash login shell reads only the first readable of its profile files; `.bashrc` is not an
 * implicit login startup file.
 */
const ZSH_STARTUP_FILES = [".zshenv", ".zprofile", ".zshrc", ".zlogin"] as const;
const BASH_STARTUP_FILES = [".bash_profile", ".bash_login", ".profile"] as const;

/**
 * Standard hidden per-user install directories a Finder-launched app does not inherit. Kept to
 * common package-manager and user-bin locations rather than scanning the home directory.
 */
const USER_INSTALL_DIRS = [
	".local/bin",
	".bun/bin",
	".cargo/bin",
	".volta/bin",
	".asdf/shims",
	".local/share/mise/shims",
	".pyenv/shims",
	".rbenv/shims",
	".nodenv/shims",
] as const;

/** Bounded package-manager and system locations for a GUI launch. */
const EXPLICIT_GUI_DIRS = [
	"/opt/homebrew/bin",
	"/opt/homebrew/sbin",
	"/usr/local/bin",
	"/usr/local/sbin",
	"/opt/local/bin",
	"/opt/local/sbin",
	"/usr/bin",
	"/bin",
	"/usr/sbin",
	"/sbin",
] as const;

export interface GuiPathOptions {
	/** The PATH the GUI process inherited, including the app bundle directory the native launcher prepends. */
	inheritedPath?: string | undefined;
	/** User home for shell startup files and standard install dirs; defaults to the trusted account home. */
	home?: string | null | undefined;
	/** Platform to resolve for; defaults to process.platform. Only macOS GUI launches need augmentation. */
	platform?: NodeJS.Platform;
	/** Active shell whose startup files are read; defaults to the inherited SHELL. */
	shell?: string | null | undefined;
}

function usableAbsolutePath(value: string | undefined): value is string {
	return typeof value === "string" && value.length > 0 && !value.includes("\0") && path.posix.isAbsolute(value);
}

function usableHome(home: string | undefined): string | undefined {
	if (!usableAbsolutePath(home) || home.includes(":")) return undefined;
	const normalized = path.posix.normalize(home);
	if (normalized === "/") return undefined;
	// Never derive command locations from the checkout, even through a home alias.
	try {
		const account = fs.statSync(normalized, { bigint: true });
		if (!account.isDirectory() || account.ino === 0n) return undefined;
		for (const dir of projectEnvDirs(process.cwd())) {
			const project = fs.statSync(dir, { bigint: true });
			if (project.ino === 0n || (account.dev === project.dev && account.ino === project.ino)) return undefined;
		}
	} catch {
		return undefined;
	}
	return normalized;
}

function trustedGuiHome(): string | undefined {
	try {
		return usableHome(getTrustedHomeDir());
	} catch {
		return undefined;
	}
}

function expandHome(entry: string, home: string | undefined): string | undefined {
	if (entry === "~" || entry.startsWith("~/")) {
		if (home === undefined) return undefined;
		return entry === "~" ? home : path.posix.join(home, entry.slice(2));
	}
	return entry;
}

function parseShellPathValue(value: string, home: string | undefined): string[] {
	const entries: string[] = [];
	for (const raw of value.split(":")) {
		const expanded = expandHome(raw, home);
		if (expanded !== undefined && usableAbsolutePath(expanded)) entries.push(expanded);
	}
	return entries;
}

function shellStartupFiles(shell: string | undefined): ReadonlyArray<string> {
	if (shell === undefined || shell.length === 0 || shell.includes("\0")) return [];
	const name = path.posix.basename(shell);
	if (name === "zsh") return ZSH_STARTUP_FILES;
	if (name === "bash") return BASH_STARTUP_FILES;
	return [];
}

function readableStartupFile(filePath: string): boolean {
	try {
		if (!fs.statSync(filePath).isFile()) return false;
		fs.accessSync(filePath, fs.constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

function shellStartupPathEntries(home: string | undefined, shell: string | undefined): string[] {
	if (home === undefined) return [];
	const files = shellStartupFiles(shell);
	const firstReadable = files === BASH_STARTUP_FILES;
	let shellPath: string | undefined;
	for (const filename of files) {
		const filePath = path.posix.join(home, filename);
		if (firstReadable && !readableStartupFile(filePath)) continue;
		const parsed = parseShellEnvFile(filePath);
		if (parsed.PATH !== undefined) shellPath = parsed.PATH;
		if (firstReadable) break;
	}
	return shellPath === undefined ? [] : parseShellPathValue(shellPath, home);
}

function mergePathEntries(inheritedPath: string | undefined, additions: ReadonlyArray<string>): string {
	const entries: string[] = [];
	const seen = new Set<string>();
	const append = (entry: string): void => {
		if (!usableAbsolutePath(entry)) return;
		const key = path.posix.normalize(entry);
		if (seen.has(key)) return;
		seen.add(key);
		entries.push(entry);
	};
	if (inheritedPath !== undefined) {
		for (const entry of inheritedPath.split(":")) append(entry);
	}
	for (const entry of additions) append(entry);
	return entries.join(":");
}

/**
 * Resolve a GUI-launched desktop process's PATH. Existing absolute entries, including the app
 * bundle directory the native launcher prepended, keep their order and precedence; resolved login,
 * hidden user-home, Homebrew, and system directories are appended only when absent. Empty and
 * relative entries are never inserted. No shell startup code or external command is executed.
 */
export function resolveGuiPath(options: GuiPathOptions = {}): string | undefined {
	if ((options.platform ?? process.platform) !== "darwin") return undefined;
	const home = options.home === undefined ? trustedGuiHome() : usableHome(options.home ?? undefined);
	const shell = options.shell === undefined ? process.env.SHELL : (options.shell ?? undefined);
	const homeEntries = home === undefined ? [] : USER_INSTALL_DIRS.map(directory => path.posix.join(home, directory));
	return mergePathEntries(options.inheritedPath, [
		...shellStartupPathEntries(home, shell),
		...homeEntries,
		...EXPLICIT_GUI_DIRS,
	]);
}
