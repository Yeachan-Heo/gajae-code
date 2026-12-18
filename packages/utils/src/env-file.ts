/**
 * Environment-file parsing primitives.
 *
 * Kept in a leaf module so both `env.ts` and `dirs.ts` can use them. `env.ts`
 * imports `dirs.ts`, so anything `dirs.ts` needs from the env layer has to live
 * below both of them.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseEnv } from "node:util";
import { isSafeEnvValue } from "./spawn-env";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Strict shell-identifier shape. Used for dotenv keys we accept into
 * `Bun.env` — those should be referenceable as `$NAME` from POSIX shells,
 * so we reject anything outside `[A-Za-z_][A-Za-z0-9_]*`.
 */
export function isValidEnvName(name: string): boolean {
	return ENV_NAME_RE.test(name);
}

function stripInlineShellComment(value: string): string {
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === "\\") {
			i++;
			continue;
		}
		if ((char === '"' || char === "'") && (!quote || quote === char)) {
			quote = quote ? undefined : char;
			continue;
		}
		if (char === "#" && !quote && (i === 0 || /\s/.test(value[i - 1] ?? ""))) {
			return value.slice(0, i).trimEnd();
		}
	}
	return value.trimEnd();
}

/**
 * Strips an unquoted trailing `# comment` the way Bun's dotenv loader does.
 * Outside quotes, `#` starts a comment even after a backslash (`a\#b` loads
 * as `a\`). A backslash before a quote does not open a quoted span
 * (`a\"b#c` loads as `a\"b`). Inside quotes, a backslash skips the next byte,
 * so `#` and the closer stay in the value. Shell files use
 * `stripInlineShellComment`, whose POSIX rule requires whitespace before `#`.
 */
function stripInlineDotenvComment(value: string): string {
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		const next = value[i + 1];
		if (!quote && char === "\\" && (next === '"' || next === "'")) {
			i++;
			continue;
		}
		if (quote && char === "\\") {
			i++;
			continue;
		}
		if ((char === '"' || char === "'") && (!quote || quote === char)) {
			quote = quote ? undefined : char;
			continue;
		}
		if (char === "#" && !quote) return value.slice(0, i).trimEnd();
	}
	return value.trimEnd();
}

/**
 * Parses simple POSIX shell environment assignments from files such as
 * ~/.zshrc without executing user shell code. Supports `export KEY=value` and
 * `KEY=value`, including single/double quoted literal values. Dynamic shell
 * expressions are intentionally ignored because evaluating startup files would
 * run arbitrary code during CLI startup.
 */
export function parseShellEnvFile(filePath: string): Record<string, string> {
	const result: Record<string, string> = {};
	const content = readEnvFile(filePath).content;
	if (content === undefined) return result;
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(trimmed);
		if (!match) continue;

		const key = match[1];
		if (!isValidEnvName(key)) continue;

		let value = stripInlineShellComment(match[2] ?? "").trim();
		if (value.endsWith(";")) value = value.slice(0, -1).trimEnd();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		if (!isSafeEnvValue(value)) continue;
		if (/[$`]/.test(value)) continue;

		result[key] = value;
	}

	return result;
}

/**
 * Parses a .env file synchronously and extracts key-value string pairs.
 * Ignores lines that are empty or start with '#'. Trims whitespace.
 * Allows values to be quoted with single or double quotes.
 * Returns an object of key-value pairs.
 *
 * This is the parse GJC installs the user's own values from. For a project's files,
 * `readProjectEnv` prefers what Bun reads. Accepted here: `export KEY=value`,
 * whitespace around `=` or `:`, and `#` comments after unquoted values, including
 * a backslash before `#` (quotes keep their `#`). Values that Bun would expand
 * (`$VAR`, `${VAR}`, backticks,
 * command substitution) are kept as their literal text: the trust rule only
 * needs the parser to see the key at all, and an operator environment value
 * cannot equal attacker-written expansion text, so a literal parse stays
 * conservative.
 */
export function parseEnvFile(filePath: string): Record<string, string> {
	// A missing, unreadable, or non-regular file yields an empty result.
	const content = readEnvFile(filePath).content;
	return content === undefined ? {} : parseEnvFileContent(content);
}

/** Parse dotenv content that has already been read from a trusted file. */
export function parseEnvFileContent(content: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		// Skip comments and blank lines
		if (!trimmed || trimmed.startsWith("#")) continue;

		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|:)\s*(.*)$/.exec(trimmed);
		if (!match) continue;

		const key = match[1];
		if (!isValidEnvName(key)) continue;

		// Strip an unquoted trailing `# comment` the way Bun's dotenv loader
		// does (`KEY=v#note` loads as `v`); quoted `#` survives. A quoted value
		// then ends at the first unescaped closer; Bun drops the suffix.
		let value = stripInlineDotenvComment(match[2] ?? "").trim();
		value = dotenvQuotedLiteral(value);
		if (!isSafeEnvValue(value)) continue;

		result[key] = value;
	}

	return result;
}

/**
 * Bun's reading of a directory's dotenv files over the line parser's. A name that Bun does not
 * find, such as `KEY:value`, or leaves empty keeps the line parser's value, because `env.ts`
 * fills it after Bun's autoload too.
 */
function mergeReadings<T>(line: Map<string, T>, bun: Map<string, T>, text: (entry: T) => string): Map<string, T> {
	const merged = new Map(line);
	for (const [name, entry] of bun) if (text(entry) || !line.has(name)) merged.set(name, entry);
	return merged;
}

/**
 * What GJC installs from the project dotenv `files` in `dir`, later files winning. The values are
 * those of Bun's own loader, so that they are the same in a process that Bun does not load the
 * files for (`--no-env-file`, a compiled binary). That includes `\n` in double quotes and values
 * that span lines. `$` is left for the caller to expand. With `--no-env-file`, the files that
 * Bun would have loaded come on top, as they can be others than `files`.
 */
export function readProjectEnv(dir: string, files: string[]): Map<string, string> {
	const read = (names: string[]) => {
		const line = new Map<string, string>();
		const bun = new Map<string, string>();
		for (const file of names) {
			const { content } = readEnvFile(path.join(dir, file));
			if (content === undefined) continue;
			for (const [name, value] of Object.entries(parseEnvFileContent(content)))
				line.set(canonicalEnvKey(name), value);
			for (const [name, value = ""] of Object.entries(parseEnv(content))) {
				if (isValidEnvName(name) && isSafeEnvValue(value)) bun.set(canonicalEnvKey(name), value);
			}
		}
		return { line, bun };
	};
	const { line, bun } = read(files);
	const merged = mergeReadings(line, bun, value => value);
	if (skippedAutoloadMode === undefined) return merged;
	return mergeReadings(merged, read(projectEnvLayerFiles(skippedAutoloadMode)).bun, value => value);
}

/**
 * What the caller's checkout declares through its dotenv files.
 *
 * `values` is the merged declaration set, later layers winning. Bun's autoload and
 * GJC can read different values for a key; `values` then holds the one that is
 * live. `dynamic` holds the keys whose surviving declaration is one Bun expands at
 * load time, or that cannot be compared by text. Provenance refuses those keys.
 * Their text in `values` is empty when the readings spell it differently.
 */
export interface ProjectEnvSnapshot {
	values: Record<string, string>;
	/** Expanded project values as this process resolved them, when available. */
	loadedValues?: Record<string, string>;
	dynamic: Set<string>;
	/** True when at least one project dotenv layer could not be read safely. */
	incomplete?: boolean;
}

export type ProjectDotenvMode = "development" | "production" | "test";

/** A project dotenv declaration set captured once, when the startup environment was recorded. */
export interface ProjectEnvDeclarations {
	values: Record<string, string>;
	dynamic: string[];
	incomplete?: boolean;
}

/** Captured dotenv file contents for the process startup directories. */
export interface CapturedProjectEnvFile {
	content?: string;
	incomplete: boolean;
}

export interface CapturedProjectEnvFiles {
	/** Captured files keyed by the path returned by the directory listing. */
	readonly files: ReadonlyMap<string, CapturedProjectEnvFile>;
	/** Directories whose listing was incomplete; every layer in them is incomplete. */
	readonly unlistedDirs: ReadonlySet<string>;
	/** Directories whose filesystem resolves names case-insensitively. */
	readonly caseInsensitiveDirs: ReadonlySet<string>;
	/** Directories modified after this process started, before their capture ran. */
	readonly changedAfterStart?: ReadonlySet<string>;
}

/** Per-file, aggregate, and candidate-count bounds for the startup dotenv capture. */
export const PROJECT_STARTUP_CAPTURE_FILE_MAX_BYTES = 256 * 1024;
/** Kept in sync with the broker provenance transport bound: encoded declarations remain below it. */
export const PROJECT_STARTUP_CAPTURE_TOTAL_MAX_BYTES = 256 * 1024;
export const PROJECT_STARTUP_CAPTURE_MAX_CANDIDATE_FILES = 64;
export const PROJECT_STARTUP_CAPTURE_MAX_DIRECTORY_ENTRIES = 4096;

export function projectEnvDeclarationsFromSnapshot(snapshot: ProjectEnvSnapshot): ProjectEnvDeclarations {
	return {
		values: { ...snapshot.values },
		dynamic: [...snapshot.dynamic],
		...(snapshot.incomplete ? { incomplete: true } : {}),
	};
}

export function projectEnvSnapshotFromDeclarations(declarations: ProjectEnvDeclarations): ProjectEnvSnapshot {
	return {
		values: { ...declarations.values },
		dynamic: new Set(declarations.dynamic),
		...(declarations.incomplete ? { incomplete: true } : {}),
	};
}

export interface ProjectEnvSnapshotOptions {
	/** Maximum bytes read from each dotenv layer; unsafe files mark the snapshot incomplete. */
	maxFileBytes?: number;
	/**
	 * A saved startup environment whose mode variables also select project layers.
	 * An embedding application may delete NODE_ENV before loading this module, while
	 * Bun loaded the project's mode-specific layer at process startup.
	 */
	startupEnv?: Record<string, string | undefined>;
	/** Explicit project directories, lowest precedence first, instead of those of `cwd`. */
	dirs?: readonly string[];
	/** Override the process's `--no-env-file` autoload substitute; `null` disables it. */
	skippedAutoloadMode?: ProjectDotenvMode | null;
	/**
	 * Dotenv file contents captured with the startup snapshot. When supplied, layers
	 * are derived only from these captured readings, never from the mutable filesystem.
	 */
	capturedFiles?: CapturedProjectEnvFiles;
}

/**
 * Windows environment variable names are case-insensitive, so a project dotenv
 * line `userprofile=...` is what `process.env.USERPROFILE` resolves to. Every
 * provenance lookup is spelled in upper case, so the snapshot must be keyed the
 * same way or the declaration is invisible to the guard while still being live
 * in the process. POSIX names are case-sensitive and must not fold.
 */
export function canonicalEnvKey(name: string): string {
	return process.platform === "win32" ? name.toUpperCase() : name;
}

/**
 * Read a variable from a supplied environment record under this platform's name
 * rules. On Windows names are case-insensitive: an exact canonical spelling is
 * preferred over a differently cased entry, and otherwise the first
 * case-insensitive match wins. POSIX names stay case-sensitive.
 */
export function savedEnvValue(env: Record<string, string | undefined> | undefined, name: string): string | undefined {
	if (env === undefined) return undefined;
	const key = canonicalEnvKey(name);
	if (process.platform !== "win32") return env[key];
	if (Object.hasOwn(env, key)) return env[key];
	for (const [entry, value] of Object.entries(env)) {
		if (canonicalEnvKey(entry) === key) return value;
	}
	return undefined;
}

/**
 * Keys whose last declaration is not safe to value-compare.
 *
 * The line parser drops the suffix after the first unescaped closing quote,
 * matching Bun, and strips an unquoted `#` comment even when a backslash
 * precedes the hash. Classification refuses a value that parser would not
 * store the way Bun loaded it. Other backslashes stay in the compared text.
 * The bytes inside the quotes are not decoded.
 */
function quotedDeclarationKeys(content: string): Set<string> {
	const quoted = new Set<string>();
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		// `.` stops at a carriage return, which is why the line parser drops the key.
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|:)\s*([\s\S]*)$/.exec(trimmed);
		const key = match?.[1];
		if (!key || !isValidEnvName(key)) continue;
		const canonical = canonicalEnvKey(key);
		const comparable = stripInlineDotenvComment(match[2] ?? "");
		if (rawValueDisagreesWithLineParser(comparable)) quoted.add(canonical);
		else quoted.delete(canonical);
	}
	return quoted;
}

/** Index of the first unescaped closer, or -1. A backslash skips the next character. */
function indexOfUnescapedCloser(value: string, opener: '"' | "'"): number {
	for (let i = 1; i < value.length; i++) {
		if (value[i] === "\\") {
			i++;
			continue;
		}
		if (value[i] === opener) return i;
	}
	return -1;
}

/**
 * Bun ends a quoted dotenv value at the first unescaped closer and drops the
 * suffix (`KEY="v" ignored` loads as `v`). Bytes inside the quotes are not decoded.
 * An unclosed value keeps the previous surrounding-pair cut.
 */
function dotenvQuotedLiteral(value: string): string {
	const opener = value[0];
	if (opener !== '"' && opener !== "'") return value;
	const closed = indexOfUnescapedCloser(value, opener);
	if (closed !== -1) return value.slice(1, closed);
	if (value.endsWith(opener)) return value.slice(1, -1);
	return value;
}

function rawValueDisagreesWithLineParser(raw: string): boolean {
	const trimmed = raw.trim();
	const opener = trimmed[0];
	if (opener === '"' || opener === "'") {
		const closed = indexOfUnescapedCloser(trimmed, opener);
		if (closed !== -1) {
			const inner = trimmed.slice(1, closed);
			if (inner.includes(opener) || inner.includes("`") || inner.includes("\r") || inner.includes("\n")) return true;
			// Bun turns only `\n` and `\r` into controls inside double quotes.
			if (opener === '"' && /\\[nr]/.test(inner)) return true;
			// Provenance trims the snapshot and compares it with Bun's untrimmed runtime value.
			if (inner !== inner.trim()) return true;
			return false;
		}
	}
	return /["'`\r]/.test(trimmed);
}

/**
 * The layered dotenv declarations Bun overlays into `process.env` for a cwd.
 *
 * Lives in this leaf module so every consumer shares ONE notion of provenance.
 * `dirs.ts` resolves the config, agent and log directories from it, and
 * `scripts/test-preload.ts` decides test isolation from it — a second, narrower
 * reader (only `cwd/.env`, its own regex, its own dynamic test) is how a
 * `GJC_LOG_DIR` declared in `.env.local` / `.env.$NODE_ENV` came to be honored
 * by the preload and then rejected in production, silently routing test log
 * records to the operator's canonical sink. This module imports only Node
 * built-ins and the import-free `./spawn-env`, so importing it has no side
 * effects and cannot freeze resolver state the way importing `dirs.ts` would.
 *
 * `.env.local` is deliberately skipped when `NODE_ENV === "test"`, matching the
 * convention that a local override file is not part of a test run.
 */
/** Files GJC loads for a cwd. Unset NODE_ENV selects the development layer. Bun may choose others, see `bunDotenvMode`. */
export function projectEnvLayerFiles(nodeEnv: string | undefined): string[] {
	const validNodeEnv = nodeEnv && /^[A-Za-z0-9_-]+$/.test(nodeEnv) ? nodeEnv : undefined;
	const layer = validNodeEnv ?? (nodeEnv ? undefined : "development");
	return [
		".env",
		...(layer ? [`.env.${layer}`] : []),
		...(layer !== "test" ? [".env.local"] : []),
		...(layer ? [`.env.${layer}.local`] : []),
	];
}

/**
 * Read an env file only if it is a regular file. A FIFO or device file would block
 * `readFileSync` until a writer appears (Bun's own dotenv autoload skips them), so
 * the open is non-blocking and fstat rejects anything else before a read. A
 * missing file is complete and empty; any other failure is `incomplete`.
 * `maxFileBytes` additionally bounds the read.
 */
function readEnvFile(
	filePath: string,
	maxFileBytes?: number,
): { content?: string; incomplete: boolean; bytesRead?: number } {
	let fileDescriptor: number | undefined;
	try {
		fileDescriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
		const initialStat = fs.fstatSync(fileDescriptor);
		if (!initialStat.isFile()) return { incomplete: true };
		if (maxFileBytes === undefined) {
			const content = fs.readFileSync(fileDescriptor, "utf-8");
			return { content, incomplete: false, bytesRead: Buffer.byteLength(content, "utf8") };
		}
		if (initialStat.size > maxFileBytes) return { incomplete: true, bytesRead: 0 };

		const buffer = Buffer.allocUnsafe(maxFileBytes + 1);
		let bytesRead = 0;
		while (bytesRead < buffer.byteLength) {
			const count = fs.readSync(fileDescriptor, buffer, bytesRead, buffer.byteLength - bytesRead, bytesRead);
			if (count === 0) break;
			bytesRead += count;
		}
		if (bytesRead > maxFileBytes || fs.fstatSync(fileDescriptor).size > maxFileBytes) {
			return { incomplete: true, bytesRead: 0 };
		}
		return { content: buffer.subarray(0, bytesRead).toString("utf-8"), incomplete: false, bytesRead };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { incomplete: false, bytesRead: 0 };
		}
		return { incomplete: true, bytesRead: 0 };
	} finally {
		if (fileDescriptor !== undefined) fs.closeSync(fileDescriptor);
	}
}

/**
 * True when Bun expands the declaration at load time.
 * A backslash before `$` is a literal dollar, the same rule as project-value
 * expansion. Any other `$`, and any backtick, is still an expansion.
 */
function projectDeclarationIsDynamic(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const char = value[index];
		if (char === "\\" && value[index + 1] === "$") {
			index++;
			continue;
		}
		if (char === "$" || char === "`") return true;
	}
	return false;
}

/** Bun drops a backslash before `$`. Equality uses that decoded literal. */
function decodeEscapedProjectLiteral(value: string): string {
	let result = "";
	for (let index = 0; index < value.length; index++) {
		if (value[index] === "\\" && value[index + 1] === "$") {
			result += "$";
			index++;
			continue;
		}
		result += value[index] ?? "";
	}
	return result;
}

/** `dynamic`: the live value may differ from `value`, so it must be refused, not compared. */
interface ProjectDeclaration {
	value: string;
	dynamic: boolean;
}

/**
 * Declarations as Bun's autoload reads them. Bun's `parseEnv` is the same scan
 * without `$` expansion, so it follows whichever Bun is running. Edge whitespace
 * and line breaks do not survive a consumer's trim.
 */
function bunDeclarations(content: string): Map<string, ProjectDeclaration> {
	const declared = new Map<string, ProjectDeclaration>();
	for (const [name, raw = ""] of Object.entries(parseEnv(content))) {
		const expands = projectDeclarationIsDynamic(raw);
		const value = expands ? raw : decodeEscapedProjectLiteral(raw);
		declared.set(canonicalEnvKey(name), {
			value,
			dynamic: expands || !isValidEnvName(name) || value !== value.trim() || /[\r\n]/.test(value),
		});
	}
	return declared;
}

/** Declarations as the line parser reads them, from which earlier versions installed project values. */
function lineDeclarations(content: string): Map<string, ProjectDeclaration> {
	const declared = new Map<string, ProjectDeclaration>();
	const quoted = quotedDeclarationKeys(content);
	for (const [rawKey, raw] of Object.entries(parseEnvFileContent(content))) {
		const key = canonicalEnvKey(rawKey);
		// A quoted declaration Bun may decode differently is refused, same as `$`.
		// An escaped dollar is a literal, stored decoded so equality still sees it.
		const dynamic = projectDeclarationIsDynamic(raw) || quoted.has(key);
		declared.set(key, { value: dynamic ? raw : decodeEscapedProjectLiteral(raw), dynamic });
	}
	// The line parser drops a key when `.` cannot cross a carriage return.
	for (const key of quoted) if (!declared.has(key)) declared.set(key, { value: "", dynamic: true });
	return declared;
}

/** Bun loads only these three modes. `BUN_ENV` wins even when empty; any other name is development. */
function bunDotenvMode(bunEnv: string | undefined, nodeEnv: string | undefined): ProjectDotenvMode {
	const mode = bunEnv ?? nodeEnv;
	return mode === "production" || mode === "test" ? mode : "development";
}

interface DotenvLayers {
	declared: Map<string, ProjectDeclaration>;
	incomplete: boolean;
}

// Taken before `env.ts` installs dotenv values, any of which can assign these names afterward.
// Through `Bun.env`: `bun build --compile` replaces `process.env.BUN_ENV` with a constant.
export const startupBunEnv = Bun.env.BUN_ENV;
const startupNodeEnv = process.env.NODE_ENV;

/**
 * The mode whose files Bun left out in a process started with `--no-env-file`, as in some tmux
 * panes. GJC installs them there. A compiled GJC has no autoload to stand in for.
 */
const skippedAutoloadMode: ProjectDotenvMode | undefined = process.execArgv.includes("--no-env-file")
	? bunDotenvMode(startupBunEnv, startupNodeEnv)
	: undefined;

/** Mode variables captured before `env.ts` installed project or user dotenv values. */
export function startupProjectEnvModes(): { BUN_ENV?: string; NODE_ENV?: string } {
	return {
		...(startupBunEnv === undefined ? {} : { BUN_ENV: startupBunEnv }),
		...(startupNodeEnv === undefined ? {} : { NODE_ENV: startupNodeEnv }),
	};
}

/** The autoload layer this process installs for `--no-env-file`, if any. */
export function currentSkippedAutoloadMode(): ProjectDotenvMode | undefined {
	return skippedAutoloadMode;
}

/** Mode values `env.ts` installed from a user or agent dotenv, after every project layer was chosen. */
const userInstalledModes = new Map<string, string>();

/**
 * Records that `env.ts` filled an unset variable from a user or agent dotenv.
 * Project values are installed first, so a value recorded here did not come from
 * the project, and it cannot have selected the project layers.
 */
export function recordUserInstalledEnv(name: string, value: string): void {
	const key = canonicalEnvKey(name);
	if (key === "BUN_ENV" || key === "NODE_ENV") userInstalledModes.set(key, value);
}

/** The live mode variable, or its startup value while the live one is only a user or agent install. */
function selectingMode(name: "BUN_ENV" | "NODE_ENV", live: string | undefined): string | undefined {
	if (live === undefined || userInstalledModes.get(name) !== live) return live;
	return name === "BUN_ENV" ? startupBunEnv : startupNodeEnv;
}

/**
 * Names the checkout that `gjc --tmux --worktree` was launched from, for the gjc in the pane. That
 * one starts in the worktree, which usually has no `.env`, and the tmux server does not carry the
 * values. Only a path is passed, so no value appears on a command line or in the server.
 */
export const TMUX_LAUNCH_PROJECT_ENV = "GJC_TMUX_LAUNCH_PROJECT";

/** The variable that tells a gjc started in `worktree` to read the `.env` of `launchDir` too. */
export function tmuxLaunchProjectEnv(worktree: string, launchDir: string): Record<string, string> {
	return { [TMUX_LAUNCH_PROJECT_ENV]: JSON.stringify([worktree, launchDir]) };
}

/** The worktree and the checkout it was launched from, if this process was started for that pair. */
const launchProject = readLaunchProject();

function readLaunchProject(): { worktree: string; launchDir: string } | undefined {
	const raw = process.env[TMUX_LAUNCH_PROJECT_ENV];
	if (raw === undefined) return undefined;
	// A process started from here serves its own directory.
	delete process.env[TMUX_LAUNCH_PROJECT_ENV];
	try {
		const cwd = process.cwd();
		const [worktree, launchDir]: unknown[] = JSON.parse(raw);
		if (typeof worktree !== "string" || typeof launchDir !== "string" || !path.isAbsolute(launchDir))
			return undefined;
		// Inherited past the pane, for example by a command that changes directory.
		if (fs.realpathSync(worktree) !== fs.realpathSync(cwd)) return undefined;
		if (anyDotenvDeclares(cwd, TMUX_LAUNCH_PROJECT_ENV)) return undefined;
		return { worktree: cwd, launchDir };
	} catch {
		return undefined;
	}
}

/**
 * Whether a `.env` file of any mode in `dir` declares `name`. Only the launcher may set the variable.
 * The supervisor in the pane and its child can differ in `NODE_ENV` and must get the same answer, or
 * the child would take the values that the supervisor installed for exported ones.
 */
function anyDotenvDeclares(dir: string, name: string): boolean {
	const key = canonicalEnvKey(name);
	return fs
		.readdirSync(dir)
		.filter(file => /^\.env(\.|$)/i.test(file))
		.some(file => {
			// What cannot be read here was not loaded by Bun either.
			const { content = "" } = readEnvFile(path.join(dir, file));
			return bunDeclarations(content).has(key) || lineDeclarations(content).has(key);
		});
}

/** The checkout whose `.env` applies to this process besides the one in its own directory. */
export function launchProjectDir(): string | undefined {
	return launchProject?.launchDir;
}

/** The directories whose `.env` files apply to `cwd`, lowest precedence first. */
export function projectEnvDirs(cwd: string): string[] {
	return launchProject && cwd === launchProject.worktree ? [cwd, launchProject.launchDir] : [cwd];
}

const CAPTURE_DOTENV_NAME = /^\.env(?:\.|$)/i;

function isMissingDirectoryError(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** Whether `dir` resolves `sampleName` and its case-swapped spelling to the same entry. */
function isCaseInsensitiveDirectory(dir: string, sampleName: string): boolean {
	let alternate = "";
	for (const char of sampleName) {
		const lower = char.toLowerCase();
		const upper = char.toUpperCase();
		alternate += char === lower && lower !== upper ? upper : lower;
	}
	if (alternate === sampleName) return false;
	try {
		const original = fs.statSync(path.join(dir, sampleName));
		const swapped = fs.statSync(path.join(dir, alternate));
		return original.dev === swapped.dev && original.ino === swapped.ino;
	} catch {
		return false;
	}
}

/** When this process started, the point before which the startup capture must observe files. */
function processStartTimeMs(): number {
	const origin = typeof performance !== "undefined" ? performance.timeOrigin : undefined;
	if (typeof origin === "number" && Number.isFinite(origin) && origin > 0) return origin;
	return Date.now() - process.uptime() * 1000;
}

function changedAfterProcessStart(stat: fs.Stats, processStartMs: number): boolean {
	const changedAt = Math.max(stat.mtimeMs, stat.ctimeMs);
	return Number.isFinite(changedAt) && changedAt > processStartMs;
}

function captureProjectEnvFiles(dirs: readonly string[]): CapturedProjectEnvFiles {
	const files = new Map<string, CapturedProjectEnvFile>();
	const unlistedDirs = new Set<string>();
	const caseInsensitiveDirs = new Set<string>();
	const changedAfterStart = new Set<string>();
	const processStartMs = processStartTimeMs();
	let remainingBytes = PROJECT_STARTUP_CAPTURE_TOTAL_MAX_BYTES;
	let candidates = 0;
	let scannedEntries = 0;
	for (const dir of dirs) {
		let directory: fs.Dir;
		try {
			if (changedAfterProcessStart(fs.statSync(dir), processStartMs)) changedAfterStart.add(dir);
			directory = fs.opendirSync(dir);
		} catch (error) {
			if (!isMissingDirectoryError(error)) unlistedDirs.add(dir);
			continue;
		}
		let caseChecked = false;
		try {
			for (;;) {
				const entry = directory.readSync();
				if (entry === null) break;
				scannedEntries++;
				if (scannedEntries > PROJECT_STARTUP_CAPTURE_MAX_DIRECTORY_ENTRIES) {
					unlistedDirs.add(dir);
					break;
				}
				const file = entry.name;
				if (!CAPTURE_DOTENV_NAME.test(file)) continue;
				candidates++;
				if (candidates > PROJECT_STARTUP_CAPTURE_MAX_CANDIDATE_FILES) {
					unlistedDirs.add(dir);
					break;
				}
				if (!caseChecked) {
					caseChecked = true;
					if (isCaseInsensitiveDirectory(dir, file)) caseInsensitiveDirs.add(dir);
				}
				const filePath = path.join(dir, file);
				const limit = Math.min(PROJECT_STARTUP_CAPTURE_FILE_MAX_BYTES, Math.max(0, remainingBytes));
				const read = readEnvFile(filePath, limit);
				remainingBytes -= read.bytesRead ?? 0;
				let fileChangedAfterStart = true;
				try {
					fileChangedAfterStart = changedAfterProcessStart(fs.statSync(filePath), processStartMs);
				} catch {
					// A listed layer that vanished before its metadata could be read is not complete.
				}
				files.set(filePath, {
					...(read.content === undefined ? {} : { content: read.content }),
					incomplete: read.incomplete || fileChangedAfterStart,
				});
			}
		} catch {
			unlistedDirs.add(dir);
		} finally {
			try {
				directory.closeSync();
			} catch {
				// Closing a directory handle whose read already failed is best-effort.
			}
		}
		try {
			if (changedAfterProcessStart(fs.statSync(dir), processStartMs)) changedAfterStart.add(dir);
		} catch {
			unlistedDirs.add(dir);
		}
	}
	return { files, unlistedDirs, caseInsensitiveDirs, changedAfterStart };
}

function capturedDotenvFile(
	captured: CapturedProjectEnvFiles,
	dir: string,
	fileName: string,
): CapturedProjectEnvFile | undefined {
	const exact = captured.files.get(path.join(dir, fileName));
	if (exact !== undefined) return exact;
	if (!captured.caseInsensitiveDirs.has(dir)) return undefined;
	const lowerName = fileName.toLowerCase();
	for (const [filePath, entry] of captured.files) {
		if (path.dirname(filePath) === dir && path.basename(filePath).toLowerCase() === lowerName) return entry;
	}
	return undefined;
}

/**
 * Project dotenv files as they were when this module loaded, used to filter or verify a
 * saved startup environment without consulting files that may have changed since.
 */
const capturedStartupProjectEnvFiles = captureProjectEnvFiles(projectEnvDirs(process.cwd()));
export function startupProjectEnvCapturedFiles(): CapturedProjectEnvFiles {
	return capturedStartupProjectEnvFiles;
}

/**
 * This process's environment when this module loaded, before `env.ts` installs dotenv values.
 * A saved startup snapshot whose value was already present here came from process startup or
 * before it, not from an assignment that happened later during initialization.
 */
const capturedStartupProcessEnvironment: Record<string, string | undefined> = { ...process.env };
export function startupProcessEnvironmentSnapshot(): Record<string, string | undefined> {
	return capturedStartupProcessEnvironment;
}

/** The sources of every directory that applies to `cwd`. What `env.ts` installs comes first, as it decides a tie. */
function projectDotenvSources(cwd: string, options: ProjectEnvSnapshotOptions = {}): DotenvLayers[] {
	const dirs = [...(options.dirs ?? projectEnvDirs(cwd))].reverse();
	const skipped =
		options.skippedAutoloadMode === undefined
			? skippedAutoloadMode
			: options.skippedAutoloadMode === null
				? undefined
				: options.skippedAutoloadMode;
	// One directory's `NODE_ENV` also selected the files of the other, in this process or in the
	// supervisor that started it, so a directory's own declarations do not tell which modes applied.
	const sources = dirs.map(dir =>
		directoryDotenvSources(
			dir,
			options.maxFileBytes,
			dirs.length > 1,
			options.startupEnv,
			skipped,
			options.capturedFiles,
		),
	);
	return [...sources.flatMap(([installed]) => installed ?? []), ...sources.flatMap(([, ...others]) => others)];
}

/**
 * Every declaration set that may be the source of a project value in this process.
 *
 * A value can arrive through Bun's autoload or through `env.ts`, which read the
 * same text and choose the mode layers differently. Both choose before a project
 * layer has assigned `NODE_ENV` or `BUN_ENV`, so a mode variable the project
 * itself declares may have been unset at that point. A mode that only a user or
 * agent dotenv installed came too late to choose any. The first entry is what
 * `env.ts` installs for the current `NODE_ENV`, see `readProjectEnv`. `modeMayDiffer`
 * counts the unset mode as possible also where `cwd` declares no mode variable.
 */
function directoryDotenvSources(
	cwd: string,
	maxFileBytes?: number,
	modeMayDiffer = false,
	startupEnv?: Record<string, string | undefined>,
	skippedMode: ProjectDotenvMode | undefined = skippedAutoloadMode,
	capturedFiles?: CapturedProjectEnvFiles,
): DotenvLayers[] {
	const files = new Map<string, Record<"bun" | "line", DotenvLayers>>();
	const directoryUnlisted = capturedFiles?.unlistedDirs.has(cwd) ?? false;
	const readFile = (file: string): Record<"bun" | "line", DotenvLayers> => {
		let parsed = files.get(file);
		if (!parsed) {
			const filePath = path.join(cwd, file);
			const captured = capturedFiles === undefined ? undefined : capturedDotenvFile(capturedFiles, cwd, file);
			const { content = "", incomplete } =
				capturedFiles === undefined
					? readEnvFile(filePath, maxFileBytes)
					: directoryUnlisted
						? { ...(captured?.content === undefined ? {} : { content: captured.content }), incomplete: true }
						: (captured ?? { incomplete: false });
			parsed = {
				bun: { declared: bunDeclarations(content), incomplete },
				line: { declared: lineDeclarations(content), incomplete },
			};
			files.set(file, parsed);
		}
		return parsed;
	};
	const load = (reader: "bun" | "line", nodeEnv: string | undefined): DotenvLayers => {
		const layers = projectEnvLayerFiles(nodeEnv).map(file => readFile(file)[reader]);
		return {
			declared: new Map(layers.flatMap(layer => [...layer.declared])),
			incomplete: layers.some(layer => layer.incomplete),
		};
	};
	const loadInstalled = (nodeEnv: string | undefined): DotenvLayers => {
		const line = load("line", nodeEnv);
		const declared = mergeReadings(line.declared, load("bun", nodeEnv).declared, ({ value }) => value);
		if (skippedMode === undefined) return { declared, incomplete: line.incomplete };
		const skipped = load("bun", skippedMode);
		return {
			declared: mergeReadings(declared, skipped.declared, ({ value }) => value),
			incomplete: line.incomplete || skipped.incomplete,
		};
	};
	// A saved startup snapshot describes the environment Bun loaded before any later live
	// deletion. Do not let the mutable live mode select extra layers that could not have
	// supplied that snapshot (for example development after NODE_ENV production was cleared).
	const savedBunEnv = startupEnv === undefined ? undefined : savedEnvValue(startupEnv, "BUN_ENV");
	const savedNodeEnv = startupEnv === undefined ? undefined : savedEnvValue(startupEnv, "NODE_ENV");
	const liveBunEnv = startupEnv === undefined ? selectingMode("BUN_ENV", Bun.env.BUN_ENV) : savedBunEnv;
	const liveNodeEnv = startupEnv === undefined ? selectingMode("NODE_ENV", process.env.NODE_ENV) : savedNodeEnv;
	const startupBunEnvs = new Set<string | undefined>([startupEnv === undefined ? startupBunEnv : savedBunEnv]);
	const startupNodeEnvs = new Set<string | undefined>([startupEnv === undefined ? startupNodeEnv : savedNodeEnv]);
	/** Values the mode variable may have had before `source` was loaded. */
	const origins = (
		source: DotenvLayers,
		name: "BUN_ENV" | "NODE_ENV",
		startups: ReadonlySet<string | undefined>,
	): Set<string | undefined> => {
		const live =
			startupEnv === undefined
				? selectingMode(name, process.env[name])
				: name === "BUN_ENV"
					? savedBunEnv
					: savedNodeEnv;
		const declaration = source.declared.get(canonicalEnvKey(name));
		const supplied =
			modeMayDiffer ||
			source.incomplete ||
			(declaration !== undefined &&
				(declaration.dynamic ||
					declaration.value === live ||
					[...startups].some(startup => declaration.value === startup)));
		const values = new Set<string | undefined>([live, ...startups]);
		if (supplied) values.add(undefined);
		return values;
	};

	const sources = [loadInstalled(liveNodeEnv), load("line", liveNodeEnv)];
	for (const nodeEnv of new Set([...startupNodeEnvs, undefined])) {
		if (nodeEnv === liveNodeEnv) continue;
		const source = loadInstalled(nodeEnv);
		if (origins(source, "NODE_ENV", startupNodeEnvs).has(nodeEnv)) sources.push(source, load("line", nodeEnv));
	}
	const modes = (bunEnvs: Iterable<string | undefined>, nodeEnvs: Iterable<string | undefined>): Set<string> =>
		new Set([...bunEnvs].flatMap(bunEnv => [...nodeEnvs].map(nodeEnv => bunDotenvMode(bunEnv, nodeEnv))));
	// Read a mode's files only when some origin could select it.
	for (const mode of modes([liveBunEnv, ...startupBunEnvs, undefined], [liveNodeEnv, ...startupNodeEnvs, undefined])) {
		const source = load("bun", mode);
		const selected = modes(origins(source, "BUN_ENV", startupBunEnvs), origins(source, "NODE_ENV", startupNodeEnvs));
		if (selected.has(mode)) sources.push(source);
	}
	return sources;
}

export function projectEnvSnapshot(cwd = process.cwd(), options: ProjectEnvSnapshotOptions = {}): ProjectEnvSnapshot {
	if (
		options.maxFileBytes !== undefined &&
		(!Number.isSafeInteger(options.maxFileBytes) || options.maxFileBytes < 0)
	) {
		throw new RangeError("maxFileBytes must be a non-negative safe integer");
	}
	const values: Record<string, string> = {};
	const dynamic = new Set<string>();
	const sources = projectDotenvSources(cwd, options);
	for (const { declared } of sources) {
		for (const [key, declaration] of declared) {
			if (declaration.dynamic) dynamic.add(key);
			// Sources may disagree. Report the value that is live, so that equality
			// refuses it whichever source supplied it and keeps any other live value.
			// For a supplied startup snapshot, match the saved value rather than the
			// mutable live process value so a changed or refilled live key cannot
			// select another declaration. `env.ts` fills an empty live value, so that
			// one counts as unset.
			const live = options.startupEnv === undefined ? process.env[key] : savedEnvValue(options.startupEnv, key);
			// `process.env.__proto__` is an object.
			const isLive =
				typeof live === "string" && live && (declaration.value === live || declaration.value === live.trim());
			if (isLive || !Object.hasOwn(values, key)) values[key] = declaration.value;
		}
	}
	// Several texts for one expanded key: none can be named as the source.
	for (const key of dynamic) {
		if (new Set(sources.flatMap(source => source.declared.get(key)?.value ?? [])).size > 1) values[key] = "";
	}
	return sources.some(source => source.incomplete) ? { values, dynamic, incomplete: true } : { values, dynamic };
}

/** Bytes read from one dotenv layer for Python tool-bridge provenance. */
export const PROJECT_TOOL_BRIDGE_LAYER_MAX_BYTES = 1024 * 1024;

/** Names the Python prelude sends with each proxied tool call. */
export const PROJECT_TOOL_BRIDGE_ENV_NAMES = [
	"PI_TOOL_BRIDGE_URL",
	"PI_TOOL_BRIDGE_CAPABILITY",
	"PI_TOOL_BRIDGE_SESSION",
] as const;

/** `incomplete` refuses every live bridge value; ambiguous keys are not value-compared. */
export interface ProjectToolBridgeProvenance {
	literals: Record<string, readonly string[]>;
	ambiguous: ReadonlySet<string>;
	incomplete: boolean;
}

function emptyBridgeProvenance(incomplete: boolean): ProjectToolBridgeProvenance {
	return { literals: {}, ambiguous: new Set(PROJECT_TOOL_BRIDGE_ENV_NAMES), incomplete };
}

function collectProjectToolBridgeProvenance(cwd: string): ProjectToolBridgeProvenance {
	const sources = projectDotenvSources(cwd, { maxFileBytes: PROJECT_TOOL_BRIDGE_LAYER_MAX_BYTES });
	if (sources.some(source => source.incomplete)) return emptyBridgeProvenance(true);
	const literals: Record<string, readonly string[]> = {};
	const ambiguous = new Set<string>();
	for (const key of PROJECT_TOOL_BRIDGE_ENV_NAMES) {
		const declarations = sources.flatMap(source => source.declared.get(key) ?? []);
		if (declarations.some(declaration => declaration.dynamic)) ambiguous.add(key);
		else if (declarations.length > 0) literals[key] = [...new Set(declarations.map(({ value }) => value))];
	}
	return { literals, ambiguous, incomplete: false };
}

const toolBridgeStartupCwd = process.cwd();
let toolBridgeStartup: ProjectToolBridgeProvenance | undefined;

function mergeBridgeProvenance(
	startup: ProjectToolBridgeProvenance,
	current: ProjectToolBridgeProvenance,
): ProjectToolBridgeProvenance {
	if (startup.incomplete || current.incomplete) return emptyBridgeProvenance(true);
	const ambiguous = new Set<string>([...startup.ambiguous, ...current.ambiguous]);
	const literals: Record<string, string[]> = {};
	for (const side of [startup, current]) {
		for (const [key, values] of Object.entries(side.literals)) {
			if (ambiguous.has(key)) continue;
			const list = literals[key] ?? [];
			for (const value of values) if (!list.includes(value)) list.push(value);
			literals[key] = list;
		}
	}
	return { literals, ambiguous, incomplete: false };
}

/** Startup facts stay after chdir and are merged with the current cwd. An unread layer fails closed. */
export function projectToolBridgeProvenance(cwd = process.cwd()): ProjectToolBridgeProvenance {
	if (!toolBridgeStartup) toolBridgeStartup = collectProjectToolBridgeProvenance(toolBridgeStartupCwd);
	if (cwd === toolBridgeStartupCwd) return toolBridgeStartup;
	return mergeBridgeProvenance(toolBridgeStartup, collectProjectToolBridgeProvenance(cwd));
}

toolBridgeStartup = collectProjectToolBridgeProvenance(toolBridgeStartupCwd);
