/**
 * Refuse recursive deletions whose target is the filesystem root, the account
 * home directory, the session root, or a directory that contains the working
 * directory (issue #8338).
 *
 * The command text is parsed and replayed in order. Shell variables assigned
 * in the command and `cd` are tracked; `$HOME`, `$PWD` and other variables are
 * expanded from the execution environment; command substitutions, brace
 * groups, `sh -c`/`bash -c`, `eval`, `env -S`, `trap`, `xargs`, here-strings
 * and here-documents are looked into. A per-command assignment such as
 * `HOME=$(mktemp -d) cmd` changes `HOME` only for that command, so a following
 * `rm -rf "$HOME"` is checked against the real home directory.
 *
 * Covered: `rm` with `-r`, `-R` or `--recursive`, and `find <start> ...` with
 * `-delete` or `-exec rm -r`. When an operand of such a command cannot be
 * worked out before the command runs, the command is refused rather than
 * guessed. This is best-effort static analysis, not a sandbox:
 * scripts, shell functions and interpreter one-liners are out of its reach.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getTrustedHomeDir } from "@gajae-code/utils/dirs";

export type WindowsPathKind = "file" | "directory" | "other" | "missing" | "unknown";

export interface RecursiveDeleteGuardOptions {
	/** Configured execution shell. Omitted for the default shell grammar. */
	shell?: string;
	/** Execution uses Brush Bash mode instead of launching the configured shell executable. */
	brushBash?: boolean;
	/** Login startup files may change shell state, such as CDPATH and command functions, before the command runs. */
	loginShell?: boolean;
	/** Execution is routed to an external terminal whose home directory, platform and environment are not verified here. */
	remoteTerminal?: boolean;
	/** Prefix applied by executeBash, absent for isolated shells. */
	prefix?: string;
	/** Directory the command runs in. */
	cwd: string;
	/** Root of the agent session; deleting it is refused. */
	sessionRoot?: string;
	/** Trusted account home, independent of shell HOME overrides. */
	home?: string;
	/** Spawn HOME before shell settings and per-call overrides. Never used for expansion. */
	inheritedHome?: string;
	/** Environment the command runs with. Defaults to `process.env`. */
	env?: Record<string, string | undefined>;
	/** Platform whose path rules apply. Defaults to `process.platform`. */
	platform?: NodeJS.Platform;
	/** Non-following directory identity for a supplied filesystem. */
	directoryId?: (target: string) => string | undefined;
	/** Preloaded mount table for a Windows POSIX shell. Defaults to reading the shell's fstab. */
	posixMounts?: WindowsPosixMounts;
	/** Trusted execution-account name used for Cygwin per-user fstab.d selection. Defaults to the process account. */
	accountIdentity?: string;
	/** Preloaded mount points for Linux find traversal checks. Defaults to reading /proc/self/mountinfo. */
	linuxMountPoints?: string[];
	/** Probe used for Windows executable lookup. Defaults to the filesystem on Windows hosts. */
	windowsPathKind?: (target: string) => WindowsPathKind;
}

export interface RecursiveDeleteGuardResult {
	block: boolean;
	reason?: string;
	requiresFreshShell?: boolean;
}

type Part =
	| { kind: "text"; text: string; quoted: boolean }
	| { kind: "var"; name: string; quoted: boolean; fallback?: string; unsetOnly?: boolean }
	| { kind: "tilde" }
	| { kind: "sub"; body: string }
	| { kind: "opaque"; body?: string };

interface Word {
	parts: Part[];
}

interface Redirect {
	op: string;
	target?: Word;
}

interface Command {
	words: Word[];
	redirects: Redirect[];
	/** Separator that ends this command: `;`, `&&`, `||`, `|`, `&`, `;;`, newline, `(` or `)`. */
	next: string;
	inSubshell: boolean;
}

/** One possible result of expanding a word. */
interface Expansion {
	/** Expanded text, or undefined when it cannot be known before running. */
	text: string | undefined;
	/** Text with literal glob characters escaped by a backslash. */
	glob: string;
	/** An unquoted glob character appears. */
	globbed: boolean;
	/** Text to parse again as shell input, with unknown pieces replaced by a marker. */
	script: string;
}

interface State {
	/** null shadows an inherited value after an explicit unset. */
	vars: Map<string, Expansion[] | null>;
	env: Record<string, string | undefined>;
	/** Directories the shell may be in. */
	cwds: string[];
	/** Directories to merge back into `cwds` once a `cd ... &&` chain ends. */
	pendingCwds: string[];
	/** Previous PWD values to merge back once a `cd ... &&` chain ends. */
	pendingPwds: Expansion[];
	cwdUnknown: boolean;
	/** Pathname-expansion options that change how protected roots match operands. */
	globOptions: {
		nocaseglob: boolean;
		globstar: boolean;
		/** An option that can affect pathname expansion could not be determined. */
		unknown: boolean;
	};
	/** Whether shell tracing may expand PS4 command substitutions. */
	xtrace: boolean | undefined;
	/** Bash physical-directory mode for cd/pushd; undefined when unknown. */
	physicalDirectory: boolean | undefined;
	/** Trap handlers that may be active for each canonical signal. */
	traps: Map<string, string[]>;
}

export interface WindowsPosixMounts {
	/** POSIX prefixes that expose `<prefix>/<drive>` as a Windows drive root. */
	cygdrivePrefixes: string[];
	/** Direct fstab mounts that map a POSIX mount point to a Windows path. */
	directMounts: { mount: string; root: string }[];
	/** Configured mount points whose Windows target could not be determined. */
	unverifiedMounts?: string[];
	/** Whether an explicit fstab cygdrive entry overrides built-in drive-prefix shorthand. */
	cygdriveConfigured?: boolean;
	/** Windows root configured by a POSIX `/` fstab mount. */
	root?: string;
	/** The POSIX `/` mount target could not be mapped. */
	rootUnverified?: boolean;
	/** Some mount configuration could not be decoded safely. */
	configurationUnverified?: boolean;
}

interface Context {
	accountHome: string;
	/** Protected directories by comparison key, with a description. */
	targets: Map<string, string>;
	pathApi: typeof path.posix;
	windows: boolean;
	/** Windows install root that the selected Git Bash, Cygwin or MSYS shell exposes as POSIX `/`. */
	posixRoot?: string;
	/** Whether a Windows shell or Brush Bash runtime was configured for this command. */
	windowsShellConfigured: boolean;
	/** Verified mount configuration for a Windows POSIX shell. */
	posixMounts?: WindowsPosixMounts;
	/** Trusted execution-account name used to select the active Cygwin fstab.d entry. */
	accountIdentity?: string;
	darwin: boolean;
	linux: boolean;
	realpath: boolean;
	directoryId?: (target: string) => string | undefined;
	linuxMountPoints?: string[];
	windowsPathKind?: (target: string) => WindowsPathKind;
	/** Shared even across subshells: they can change the same filesystem. */
	linksMayChange: boolean;
	/** Cumulative analysis budget shared by nested and replayed scripts. */
	analysis: { commandVisits: number; seenCwds: Set<string>; remainingChars: number };
	unmodeledScope?: string;
	requiresFreshShell: boolean;
}

/** Stands for text that cannot be known; recognized in every quoting context. */
const UNKNOWN = "\uE000";
const MAX_DEPTH = 8;
const MAX_EXPANSIONS = 64;
const MAX_COMMAND_VISITS = 4096;
const MAX_UNIQUE_CWDS = 64;
// Count intermediate strings too: a single assignment can double a variable
// without increasing either the expansion count or the nesting depth.
const MAX_EXPANSION_CHARS = 16 * 1024 * 1024;
class ExpansionLimitError extends Error {}

function chargeExpansion(ctx: Context, length: number): void {
	ctx.analysis.remainingChars -= length;
	if (ctx.analysis.remainingChars < 0) throw new ExpansionLimitError();
}

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "mksh"]);
const SHELL_BUILTINS = new Set([
	".",
	":",
	"[",
	"alias",
	"bg",
	"bind",
	"break",
	"builtin",
	"caller",
	"cd",
	"command",
	"compgen",
	"complete",
	"compopt",
	"continue",
	"coproc",
	"declare",
	"dirs",
	"disown",
	"echo",
	"enable",
	"eval",
	"exec",
	"exit",
	"export",
	"false",
	"fc",
	"fg",
	"getopts",
	"hash",
	"help",
	"history",
	"jobs",
	"kill",
	"let",
	"local",
	"logout",
	"mapfile",
	"popd",
	"printf",
	"pushd",
	"pwd",
	"read",
	"readarray",
	"readonly",
	"return",
	"set",
	"shift",
	"shopt",
	"source",
	"suspend",
	"test",
	"times",
	"trap",
	"true",
	"type",
	"typeset",
	"ulimit",
	"umask",
	"unalias",
	"unset",
	"wait",
]);
const KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until", "coproc"]);
const WRAPPERS = new Set([
	"sudo",
	"doas",
	"command",
	"builtin",
	"exec",
	"nohup",
	"nice",
	"ionice",
	"stdbuf",
	"time",
	"env",
	"setsid",
	"timeout",
	"busybox",
]);
const OPTIONS_WITH_ARGUMENT: Record<string, Set<string>> = {
	sudo: new Set([
		"-u",
		"-g",
		"-C",
		"-h",
		"-p",
		"-r",
		"-t",
		"-U",
		"-R",
		"-T",
		"--user",
		"--group",
		"--close-from",
		"--host",
		"--prompt",
		"--role",
		"--type",
		"--other-user",
		"--chroot",
		"--command-timeout",
	]),
	doas: new Set(["-u", "-C"]),
	exec: new Set(["-a"]),
	nice: new Set(["-n"]),
	ionice: new Set(["-c", "-n", "-p", "-P", "-u"]),
	stdbuf: new Set(["-i", "-o", "-e"]),
	timeout: new Set(["-k", "-s"]),
	find: new Set(["-D"]),
};
const SUDO_SHORT_FLAGS = new Set(["A", "B", "b", "E", "e", "H", "i", "K", "k", "l", "N", "n", "P", "S", "s", "V", "v"]);
const SUDO_SHORT_WITH_ARGUMENT = new Set(["C", "D", "g", "h", "p", "r", "R", "T", "t", "U", "u"]);
const SUDO_LONG_FLAGS = new Set([
	"--askpass",
	"--background",
	"--bell",
	"--edit",
	"--help",
	"--list",
	"--login",
	"--no-update",
	"--non-interactive",
	"--preserve-env",
	"--preserve-groups",
	"--remove-timestamp",
	"--reset-timestamp",
	"--set-home",
	"--shell",
	"--stdin",
	"--validate",
	"--version",
]);
const SUDO_LONG_WITH_ARGUMENT = new Set([
	"--chdir",
	"--chroot",
	"--close-from",
	"--command-timeout",
	"--group",
	"--host",
	"--other-user",
	"--prompt",
	"--role",
	"--type",
	"--user",
]);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=/u;

type ExecutableSearch = "path" | "default";

interface UnwrappedWords {
	words: Word[];
	chdirs: (string | undefined)[];
	child: State;
	/** How the remaining command word is resolved after unwrapping wrappers. */
	executableSearch?: ExecutableSearch;
	error?: string;
	splitString?: { script: string; rest: Word[] };
	unmodeledScope?: string;
}
const DECLARATIONS = new Set(["export", "declare", "typeset", "local", "readonly"]);
// POSIX special builtins retain prefix assignments in some shells/modes; model
// the assignment as possibly persisting so neither Bash mode can bypass a check.
const PERSISTENT_PREFIX_ASSIGNMENT_BUILTINS = new Set([
	":",
	".",
	"source",
	"break",
	"continue",
	"eval",
	"exec",
	"exit",
	"export",
	"readonly",
	"return",
	"set",
	"shift",
	"times",
	"trap",
	"unset",
	"declare",
	"typeset",
	"local",
]);
const STDIN_REDIRECTS = new Set(["<<<", "<<", "<<-"]);

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

class Parser {
	#index = 0;
	readonly #commands: Command[] = [];
	#subshellDepth = 0;
	#words: Word[] = [];
	#redirects: Redirect[] = [];
	#parts: Part[] = [];
	#started = false;
	#pendingRedirect: Redirect | undefined;
	readonly #heredocs: { redirect: Redirect; delimiter: string; quoted: boolean; strip: boolean }[] = [];

	constructor(readonly source: string) {}

	parse(limit: number): Command[] {
		const src = this.source;
		while (this.#index < src.length) {
			if (this.#commands.length > limit) return this.#commands;
			const char = src[this.#index]!;
			if (char === UNKNOWN) {
				this.#push({ kind: "opaque" });
				this.#index += 1;
			} else if (char === "'") {
				const end = src.indexOf("'", this.#index + 1);
				const close = end === -1 ? src.length : end;
				this.#pushText(src.slice(this.#index + 1, close), true);
				this.#index = close + 1;
			} else if (char === '"') {
				this.#index = this.#readDoubleQuoted(this.#index + 1);
			} else if (char === "\\") {
				if (src[this.#index + 1] !== "\n" && this.#index + 1 < src.length) {
					this.#pushText(src[this.#index + 1]!, true);
				}
				this.#index += 2;
			} else if (char === "$" || char === "`") {
				this.#index = this.#readExpansion(this.#index, false);
			} else if (char === "#" && !this.#started) {
				while (this.#index < src.length && src[this.#index] !== "\n") this.#index += 1;
			} else if (char === "~" && this.#atTildePosition()) {
				let end = this.#index + 1;
				while (end < src.length && /[A-Za-z0-9_.+-]/u.test(src[end]!)) end += 1;
				this.#push(end === this.#index + 1 ? { kind: "tilde" } : { kind: "opaque" });
				this.#index = end;
			} else if (char === "<" || char === ">" || (char === "&" && src[this.#index + 1] === ">")) {
				this.#readRedirect();
			} else if (";&|\n()".includes(char)) {
				const pair = src.slice(this.#index, this.#index + 2);
				const separator = ["&&", "||", ";;", "|&"].includes(pair) ? pair : char;
				this.#endCommand(separator === "|&" ? "|" : separator);
				this.#index += separator.length;
				if (char === "\n") this.#readHeredocBodies();
			} else if (/\s/u.test(char)) {
				this.#endWord();
				this.#index += 1;
			} else {
				let end = this.#index + 1;
				while (end < src.length && !/[\s'"\\$`;&|()<>#~\uE000]/u.test(src[end]!)) end += 1;
				this.#pushText(src.slice(this.#index, end), false);
				// Mark the operand before '(' splits the command. Startup options
				// can enable extglob even without a visible shopt invocation.
				if (src[end] === "(" && "!@+*?".includes(src[end - 1]!)) this.#push({ kind: "opaque" });
				this.#index = end;
			}
		}
		this.#endCommand("\n");
		return this.#commands;
	}

	/** `~` expands at the start of a word and right after `=` in an assignment. */
	#atTildePosition(): boolean {
		if (!this.#started) return true;
		const [first] = this.#parts;
		return (
			this.#parts.length === 1 &&
			first?.kind === "text" &&
			!first.quoted &&
			ASSIGNMENT.test(first.text) &&
			first.text.endsWith("=")
		);
	}

	#push(part: Part) {
		this.#parts.push(part);
		this.#started = true;
	}

	#pushText(text: string, quoted: boolean) {
		const last = this.#parts.at(-1);
		if (last?.kind === "text" && last.quoted === quoted) last.text += text;
		else this.#parts.push({ kind: "text", text, quoted });
		this.#started = true;
	}

	#endWord() {
		if (!this.#started) return;
		const word = { parts: this.#parts };
		if (this.#pendingRedirect) {
			this.#pendingRedirect.target = word;
			this.#pendingRedirect = undefined;
		} else {
			this.#words.push(word);
		}
		this.#parts = [];
		this.#started = false;
	}

	#endCommand(next: string) {
		this.#endWord();
		this.#pendingRedirect = undefined;
		if (this.#words.length > 0 || this.#redirects.length > 0) {
			this.#commands.push({
				words: this.#words,
				redirects: this.#redirects,
				next,
				inSubshell: this.#subshellDepth > 0,
			});
		}
		if (next === "(") this.#subshellDepth++;
		if (next === ")" && this.#subshellDepth) this.#subshellDepth--;
		this.#words = [];
		this.#redirects = [];
	}

	#readRedirect() {
		const src = this.source;
		// `2>file`: the descriptor number is not an argument.
		const [first] = this.#parts;
		if (this.#parts.length === 1 && first?.kind === "text" && !first.quoted && /^\d+$/u.test(first.text)) {
			this.#parts = [];
			this.#started = false;
		}
		this.#endWord();
		let op = "";
		if (src[this.#index] === "&") {
			// `&>` or `&>>`
			op = "&";
			this.#index += 1;
			while (src[this.#index] === ">" && op.length < 3) {
				op += ">";
				this.#index += 1;
			}
		} else {
			while (this.#index < src.length && op.length < 3) {
				const char = src[this.#index]!;
				const fits =
					char === "<" ||
					char === ">" ||
					(char === "&" && op !== "") ||
					(char === "|" && op === ">") ||
					(char === "-" && op === "<<");
				if (!fits) break;
				op += char;
				this.#index += 1;
			}
		}
		// `<(...)` and `>(...)` are process substitutions; their body is parsed as commands.
		if ((op === "<" || op === ">") && src[this.#index] === "(") return;
		// `>&2`, `<&-`: a descriptor, not a file.
		if (op.endsWith("&") && op !== "&") {
			const match = /^\s*(\d+|-)(?![^\s;&|()<>])/u.exec(src.slice(this.#index));
			if (match) {
				this.#index += match[0].length;
				return;
			}
		}
		const redirect: Redirect = { op };
		this.#redirects.push(redirect);
		if (op === "<<" || op === "<<-") {
			while (this.#index < src.length && /[ \t]/u.test(src[this.#index]!)) this.#index += 1;
			let delimiter = "";
			let quoted = false;
			while (this.#index < src.length && !/[\s;&|()<>]/u.test(src[this.#index]!)) {
				const char = src[this.#index]!;
				if (char === "'" || char === '"') {
					quoted = true;
					const end = src.indexOf(char, this.#index + 1);
					const close = end === -1 ? src.length : end;
					delimiter += src.slice(this.#index + 1, close);
					this.#index = close + 1;
				} else if (char === "\\") {
					quoted = true;
					delimiter += src[this.#index + 1] ?? "";
					this.#index += 2;
				} else {
					delimiter += char;
					this.#index += 1;
				}
			}
			if (delimiter !== "") this.#heredocs.push({ redirect, delimiter, quoted, strip: op === "<<-" });
			return;
		}
		this.#pendingRedirect = redirect;
	}

	#readHeredocBodies() {
		const src = this.source;
		for (const heredoc of this.#heredocs.splice(0)) {
			const lines: string[] = [];
			while (this.#index < src.length) {
				let end = src.indexOf("\n", this.#index);
				if (end === -1) end = src.length;
				let line = src.slice(this.#index, end);
				this.#index = end + 1;
				if (heredoc.strip) line = line.replace(/^\t+/u, "");
				if (line === heredoc.delimiter) break;
				lines.push(line);
			}
			const body = `${lines.join("\n")}\n`;
			heredoc.redirect.target = heredoc.quoted
				? { parts: [{ kind: "text", text: body, quoted: true }] }
				: { parts: new Parser(body).#readHeredocText() };
		}
	}

	/** Reads the whole source as the body of an unquoted here-document. */
	#readHeredocText(): Part[] {
		const src = this.source;
		let index = 0;
		while (index < src.length) {
			const char = src[index]!;
			if (char === "\\" && "$`\\\n".includes(src[index + 1] ?? "")) {
				if (src[index + 1] !== "\n") this.#pushText(src[index + 1]!, true);
				index += 2;
			} else if (char === "$" || char === "`") {
				index = this.#readExpansion(index, true);
			} else {
				this.#pushText(char, true);
				index += 1;
			}
		}
		return this.#parts;
	}

	/** Reads a double-quoted string starting after its opening quote; returns the index after the closing quote. */
	#readDoubleQuoted(start: number): number {
		const src = this.source;
		let index = start;
		this.#started = true;
		while (index < src.length && src[index] !== '"') {
			const char = src[index]!;
			if (char === UNKNOWN) {
				this.#push({ kind: "opaque" });
				index += 1;
			} else if (char === "\\" && index + 1 < src.length) {
				const next = src[index + 1]!;
				if (next !== "\n") this.#pushText('$`"\\'.includes(next) ? next : `\\${next}`, true);
				index += 2;
			} else if (char === "$" || char === "`") {
				index = this.#readExpansion(index, true);
			} else {
				this.#pushText(char, true);
				index += 1;
			}
		}
		return index + 1;
	}

	/** Reads an expansion at `index`; returns the index after it. */
	#readExpansion(index: number, quoted: boolean): number {
		const src = this.source;
		const next = src[index + 1];
		if (src[index] === "`") {
			let end = index + 1;
			let body = "";
			while (end < src.length && src[end] !== "`") {
				if (src[end] === "\\" && end + 1 < src.length) {
					body += "$`\\".includes(src[end + 1]!) ? src[end + 1] : src.slice(end, end + 2);
					end += 2;
				} else body += src[end++];
			}
			this.#push({ kind: "sub", body });
			return end + 1;
		}
		if (next === "'" && !quoted) {
			const [text, end] = readAnsiC(src, index + 2);
			this.#pushText(text, true);
			return end;
		}
		if (next === '"' && !quoted) return this.#readDoubleQuoted(index + 2);
		if (next === "(") {
			const matched = matchParen(src, index + 1);
			if (!matched.complete) {
				this.#push({ kind: "opaque", body: src.slice(index) });
				return src.length;
			}
			if (src[index + 2] === "(") this.#push({ kind: "opaque", body: src.slice(index + 3, matched.end) });
			else this.#push({ kind: "sub", body: src.slice(index + 2, matched.end) });
			return matched.end + 1;
		}
		if (next === "{") {
			let depth = 0;
			let end = index + 1;
			for (; end < src.length; end += 1) {
				if (src[end] === "{") depth += 1;
				else if (src[end] === "}" && --depth === 0) break;
			}
			const inner = src.slice(index + 2, end);
			const simple = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^$`'"\\{}]*))?$/u.exec(inner);
			if (simple) {
				this.#push({
					kind: "var",
					quoted,
					name: simple[1]!,
					fallback: simple[2] ? simple[3] : undefined,
					unsetOnly: simple[2] === "-",
				});
			} else {
				this.#push({ kind: "opaque", body: inner });
			}
			return end + 1;
		}
		const name = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(src.slice(index + 1))?.[0];
		if (name) {
			this.#push({ kind: "var", name, quoted });
			return index + 1 + name.length;
		}
		if (next !== undefined && /[0-9@*#?$!-]/u.test(next)) {
			this.#push({ kind: "opaque" });
			return index + 2;
		}
		this.#pushText("$", quoted);
		return index + 1;
	}
}

interface ParenMatch {
	end: number;
	complete: boolean;
}

function matchParen(src: string, open: number): ParenMatch {
	let depth = 0;
	let quote: string | null = null;
	const arithmeticDepths: number[] = [];
	const heredocs: { delimiter: string; strip: boolean }[] = [];
	const readHeredocDelimiter = (start: number): { delimiter: string; end: number } => {
		let cursor = start;
		while (cursor < src.length && /[ \t]/u.test(src[cursor]!)) cursor += 1;
		let delimiter = "";
		while (cursor < src.length && !/[\s;&|()<>]/u.test(src[cursor]!)) {
			const char = src[cursor]!;
			if (char === "'" || char === '"') {
				const close = src.indexOf(char, cursor + 1);
				const end = close === -1 ? src.length : close;
				delimiter += src.slice(cursor + 1, end);
				cursor = end + 1;
			} else if (char === "\\") {
				delimiter += src[cursor + 1] ?? "";
				cursor += 2;
			} else {
				delimiter += char;
				cursor += 1;
			}
		}
		return { delimiter, end: cursor };
	};
	for (let index = open; index < src.length; index += 1) {
		const char = src[index]!;
		if (quote) {
			if (char === "\\" && quote === '"') index += 1;
			else if (char === quote) quote = null;
			continue;
		}
		if (char === "\\") index += 1;
		else if (char === "'" || char === '"') quote = char;
		else if (char === "#") {
			const previous = index > open ? src[index - 1] : undefined;
			if (previous === undefined || /[\s;&|()<>]/u.test(previous)) {
				// Comments hide `)` and quotes from the command-substitution delimiter.
				while (index + 1 < src.length && src[index + 1] !== "\n") index += 1;
			}
		} else if (char === "<" && src[index + 1] === "<" && arithmeticDepths.length === 0) {
			if (src[index + 2] === "<") {
				// `<<<` is a here-string, not a here-document.
				index += 2;
				continue;
			}
			const strip = src[index + 2] === "-";
			const parsed = readHeredocDelimiter(index + (strip ? 3 : 2));
			if (parsed.delimiter !== "") heredocs.push({ delimiter: parsed.delimiter, strip });
			index = parsed.end - 1;
		} else if (char === "\n" && heredocs.length > 0) {
			// Heredoc bodies are data; parentheses and quotes inside them do not
			// affect the surrounding command-substitution delimiter.
			let cursor = index + 1;
			let terminated = true;
			for (const heredoc of heredocs.splice(0)) {
				let found = false;
				while (cursor <= src.length) {
					let newline = src.indexOf("\n", cursor);
					if (newline === -1) newline = src.length;
					let line = src.slice(cursor, newline);
					cursor = newline + 1;
					if (heredoc.strip) line = line.replace(/^\t+/u, "");
					if (line === heredoc.delimiter) {
						found = true;
						break;
					}
					if (newline === src.length) break;
				}
				if (!found) {
					terminated = false;
					break;
				}
			}
			if (!terminated) return { end: src.length, complete: false };
			index = cursor - 1;
		} else if (char === "(") {
			depth += 1;
			if (src[index + 1] === "(") {
				// `$((` / `((` are arithmetic expressions; `<<` there is a shift.
				depth += 1;
				arithmeticDepths.push(depth);
				index += 1;
			}
		} else if (char === ")") {
			depth -= 1;
			while (arithmeticDepths.length > 0 && depth < arithmeticDepths.at(-1)!) arithmeticDepths.pop();
			if (depth === 0) return { end: index, complete: true };
		}
	}
	return { end: src.length, complete: false };
}

const ANSI_C_ESCAPES: Record<string, string> = {
	a: "\x07",
	b: "\b",
	e: "\x1b",
	E: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
	"\\": "\\",
	"'": "'",
	'"': '"',
	"?": "?",
};

/** Decodes Bash `$'...'` quoting from after the opening quote; returns the text and the index after the closing quote. */
function readAnsiC(src: string, start: number): [string, number] {
	let text = "";
	let index = start;
	while (index < src.length && src[index] !== "'") {
		if (src[index] !== "\\") {
			text += src[index++];
			continue;
		}
		const next = src[index + 1] ?? "";
		const rest = src.slice(index + 1);
		const octal = /^[0-7]{1,3}/u.exec(rest);
		const hex = /^x([0-9A-Fa-f]{1,2})/u.exec(rest);
		const unicode = /^u([0-9A-Fa-f]{1,4})|^U([0-9A-Fa-f]{1,8})/u.exec(rest);
		if (next in ANSI_C_ESCAPES) {
			text += ANSI_C_ESCAPES[next];
			index += 2;
		} else if (octal) {
			text += String.fromCharCode(Number.parseInt(octal[0], 8));
			index += 1 + octal[0].length;
		} else if (hex) {
			text += String.fromCharCode(Number.parseInt(hex[1]!, 16));
			index += 1 + hex[0].length;
		} else if (unicode) {
			text += String.fromCodePoint(Number.parseInt(unicode[1] ?? unicode[2]!, 16));
			index += 1 + unicode[0].length;
		} else if (next === "c" && index + 2 < src.length) {
			text += String.fromCharCode(src.charCodeAt(index + 2) & 0x1f);
			index += 3;
		} else {
			text += `\\${next}`;
			index += 2;
		}
	}
	return [text, index + 1];
}

// ---------------------------------------------------------------------------
// Expansion
// ---------------------------------------------------------------------------

const GLOB_CHARS = /[*?[\]\\]/gu;

/**
 * True when `text` contains shell pathname-expansion syntax: `*`, `?`, or a
 * bracket expression that has a closing `]`. A lone `[` is literal in Bash, so
 * the `[` test builtin and unmatched bracket characters do not count as globs.
 */
function hasGlobPattern(text: string, escapeBackslash = false): boolean {
	let lastClose = -1;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index]!;
		if (escapeBackslash && char === "\\") {
			index += 1;
			continue;
		}
		if (char === "]") lastClose = index;
	}
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index]!;
		if (escapeBackslash && char === "\\") {
			index += 1;
			continue;
		}
		if (char === "*" || char === "?") return true;
		if (char !== "[") continue;
		let scan = index + 1;
		if (text[scan] === "!" || text[scan] === "^") scan += 1;
		// A `]` immediately after the opening bracket is a literal member.
		if (text[scan] === "]") scan += 1;
		if (scan <= lastClose) return true;
	}
	return false;
}

function literal(text: string): Expansion {
	return { text, glob: text.replace(GLOB_CHARS, "\\$&"), globbed: false, script: text };
}

function unknown(): Expansion {
	return { text: undefined, glob: "", globbed: false, script: UNKNOWN };
}

/** Expands `{a,b}` in unquoted text; returns undefined for forms it does not model (`{1..9}`). */
function expandBraces(text: string, ctx: Context, budget = MAX_EXPANSIONS): string[] | undefined {
	let depth = 0;
	let open = -1;
	for (let index = 0; index < text.length; index += 1) {
		if (text[index] === "{") {
			if (depth++ === 0) open = index;
		} else if (text[index] === "}" && depth > 0 && --depth === 0) {
			const inner = text.slice(open + 1, index);
			const options: string[] = [];
			let level = 0;
			let from = 0;
			for (let at = 0; at < inner.length; at += 1) {
				if (inner[at] === "{") level += 1;
				else if (inner[at] === "}") level -= 1;
				else if (inner[at] === "," && level === 0) {
					if (options.length + 1 >= budget) return undefined;
					options.push(inner.slice(from, at));
					from = at + 1;
				}
			}
			options.push(inner.slice(from));
			if (options.length === 1) {
				if (inner.includes("..")) return undefined;
				continue;
			}
			const results: string[] = [];
			for (const [at, option] of options.entries()) {
				// Reserve one result per remaining sibling, bounding recursion depth too.
				const available = budget - results.length - (options.length - at - 1);
				chargeExpansion(ctx, open + option.length + text.length - index - 1);
				const expanded = expandBraces(text.slice(0, open) + option + text.slice(index + 1), ctx, available);
				if (expanded === undefined) return undefined;
				results.push(...expanded);
			}
			return results;
		}
	}
	return [text];
}

function isSet(name: string, state: State): boolean {
	if (state.vars.has(name)) return state.vars.get(name) !== null;
	return state.env[name] !== undefined || name === "PWD";
}

function lookupVariable(name: string, state: State): Expansion[] {
	const assigned = state.vars.get(name);
	if (assigned === null) return [literal("")];
	if (assigned) return assigned;
	if (name === "PWD") return state.cwdUnknown ? [unknown()] : state.cwds.map(literal);
	const value = state.env[name];
	return value === undefined ? [unknown()] : [literal(value)];
}

function homeText(state: State, ctx: Context): string {
	const home = state.vars.get("HOME");
	if (home === null) return ctx.accountHome;
	if (home?.length === 1 && home[0]!.text) return home[0]!.text;
	return state.env.HOME || ctx.accountHome;
}

function expandPart(part: Part, whole: boolean, state: State, ctx: Context): Expansion[] {
	switch (part.kind) {
		case "text": {
			if (part.quoted) return [literal(part.text)];
			// Zsh EXTENDED_GLOB negation is not a literal filename.
			if (part.text.includes("^")) return [unknown()];
			const variants = expandBraces(part.text, ctx);
			if (variants === undefined) return [unknown()];
			return variants.map(text => ({ text, glob: text, globbed: hasGlobPattern(text), script: text }));
		}
		case "tilde":
			if (state.vars.get("HOME")) return lookupVariable("HOME", state);
			return [literal(homeText(state, ctx))];
		case "var": {
			let options: Expansion[];
			if (part.fallback === undefined) options = lookupVariable(part.name, state);
			else {
				const values = isSet(part.name, state) ? lookupVariable(part.name, state) : [];
				const empty = values.length === 0 || (!part.unsetOnly && values.every(value => value.text === ""));
				options = empty ? [literal(part.fallback)] : values;
			}
			return options.map(option => {
				if (!whole && option.globbed) return unknown();
				const { text } = option;
				if (text === undefined) return option;
				// A quoted expansion does not glob, but a value already expanded by a
				// for/select list may be a pathname-expansion result; keep its glob provenance.
				if (part.quoted) return option.globbed ? option : literal(text);
				// Field splitting precedes pathname expansion. Do not guess word boundaries.
				const separators = lookupVariable("IFS", state);
				if (
					/\s/u.test(text) ||
					(isSet("IFS", state) &&
						separators.some(({ text: ifs }) => ifs === undefined || [...ifs].some(char => text.includes(char))))
				)
					return unknown();
				// An unquoted parameter expansion is active pattern text. A backslash in the
				// value does not keep its literal-vs-pattern meaning in this model.
				if (text.includes("\\")) return unknown();
				return { ...option, glob: text, globbed: hasGlobPattern(text) };
			});
		}
		default:
			return [unknown()];
	}
}

function expandWord(word: Word, state: State, ctx: Context): Expansion[] {
	let results: Expansion[] = [literal("")];
	const whole = word.parts.length === 1;
	for (const part of word.parts) {
		const options = expandPart(part, whole, state, ctx);
		if (results.length * options.length > MAX_EXPANSIONS) return [unknown()];
		const combined: Expansion[] = [];
		for (const base of results) {
			for (const option of options) {
				chargeExpansion(ctx, base.glob.length + option.glob.length);
				const glob = base.glob + option.glob;
				combined.push({
					text: base.text === undefined || option.text === undefined ? undefined : base.text + option.text,
					glob,
					globbed: base.globbed || option.globbed || hasGlobPattern(glob, true),
					script: base.script + option.script,
				});
			}
		}
		results = combined;
	}
	return results;
}

/** The single expanded text of a word, if it has exactly one. */
function textOf(word: Word | undefined, state: State, ctx: Context): string | undefined {
	if (!word) return undefined;
	const expansions = expandWord(word, state, ctx);
	return expansions.length === 1 ? expansions[0]!.text : undefined;
}

function assignmentOf(word: Word): { name: string; append: boolean; value: Word } | undefined {
	const first = word.parts[0];
	if (first?.kind !== "text" || first.quoted) return undefined;
	const match = ASSIGNMENT.exec(first.text);
	if (!match) return undefined;
	const rest = first.text.slice(match[0].length);
	const parts: Part[] = rest === "" ? [] : [{ kind: "text", text: rest, quoted: false }];
	return { name: match[1]!, append: match[2] === "+", value: { parts: [...parts, ...word.parts.slice(1)] } };
}

function assignedValue(value: Word, state: State, ctx: Context): Expansion[] {
	if (value.parts.length === 0) return [literal("")];
	// An assignment value is neither split nor globbed.
	return expandWord(value, state, ctx).map(option => (option.text === undefined ? unknown() : literal(option.text)));
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Derive the POSIX root for a Windows shell from its trusted executable path.
 * Git Bash, MSYS2 and Cygwin keep POSIX `/` at their install root. WSL's
 * `bash.exe` launcher, arbitrary paths, and bare names have no verifiable
 * Windows mapping and stay fail-closed.
 */
function windowsInstallRoot(file: string | undefined, executablePattern?: RegExp): string | undefined {
	if (!file) return undefined;
	const normalized = file.trim().replace(/^"|"$/gu, "").replace(/\//gu, "\\");
	const match = /^([A-Za-z]):\\(.+)$/u.exec(normalized);
	if (!match) return undefined;
	const parts = match[2]!.split("\\").filter(Boolean);
	const executable = parts.pop();
	if (!executable) return undefined;
	if (executablePattern && !executablePattern.test(executable)) return undefined;
	if (parts.at(-1)?.toLowerCase() !== "bin") return undefined;
	parts.pop();
	if (/^(?:usr|mingw32|mingw64|ucrt64|clang64|clangarm64)$/iu.test(parts.at(-1) ?? "")) parts.pop();
	if (parts.length === 0) return undefined;
	return `${match[1]!.toUpperCase()}:\\${parts.join("\\")}`;
}

function windowsPosixRoot(shell: string | undefined): string | undefined {
	return windowsInstallRoot(shell, /^(?:bash|sh|dash|zsh|ksh|ash|mksh)(?:\.exe)?$/iu);
}

function windowsRuntimeRootForDirectory(directory: string): string | undefined {
	const trimmed = directory
		.trim()
		.replace(/^"|"$/gu, "")
		.replace(/[\\/]+$/gu, "");
	if (!trimmed) return undefined;
	return windowsInstallRoot(`${trimmed}\\runtime.exe`);
}

export interface BrushWindowsPathOptions {
	/** Git executable directories appended by Brush's Windows shell setup. */
	gitPaths?: readonly string[];
	/** Git/MSYS install roots used to translate MSYS-style PATH entries. */
	installRoots?: readonly string[];
	/** Directory existence probe; defaults to the filesystem. */
	isDirectory?: (directory: string) => boolean;
}

function filesystemIsDirectory(directory: string): boolean {
	try {
		return fs.statSync(directory).isDirectory();
	} catch {
		return false;
	}
}

function filesystemIsFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function isWindowsStylePath(value: string): boolean {
	return /^[A-Za-z]:/u.test(value) || value.startsWith("\\\\");
}

function isDriveLetter(value: string): boolean {
	return /^[A-Za-z]$/u.test(value);
}

function normalizeBrushWindowsPath(value: string): string {
	const trimmed = value.trim();
	const unquoted = trimmed.replace(/^"+|"+$/gu, "");
	if (!unquoted) return "";
	try {
		return fs.realpathSync(unquoted);
	} catch {
		const normalized = path.win32.normalize(unquoted);
		return normalized.length > 3 && normalized.endsWith("\\") ? normalized.slice(0, -1) : normalized;
	}
}

/** Mirror Brush's MSYS/Cygwin segment translation for a Windows shell PATH. */
function translateBrushMsysSegment(
	segment: string,
	installRoots: readonly string[],
	isDirectory: (directory: string) => boolean,
): string | undefined {
	const trimmed = segment.trim().replace(/^"+|"+$/gu, "");
	if (!trimmed || isWindowsStylePath(trimmed)) return undefined;
	const forward = trimmed.replace(/\\/gu, "/");
	if (!forward.startsWith("/")) return undefined;
	const rest = forward.slice(1);
	const slash = rest.indexOf("/");
	if (slash !== -1) {
		const head = rest.slice(0, slash);
		if (isDriveLetter(head)) {
			return `${head.toUpperCase()}:\\${rest.slice(slash + 1).replace(/\//gu, "\\")}`;
		}
	} else if (isDriveLetter(rest)) {
		return `${rest.toUpperCase()}:\\`;
	}
	const relative = rest.replace(/\//gu, "\\");
	if (relative.startsWith("\\")) return undefined;
	for (const root of installRoots) {
		const candidate = path.win32.join(root, relative);
		if (isDirectory(candidate)) return candidate;
	}
	return undefined;
}

function gitInstallRootFromExecutable(gitPath: string): string | undefined {
	const parent = path.win32.dirname(gitPath);
	if (!parent || parent === gitPath) return undefined;
	const parentName = path.win32.basename(parent).toLowerCase();
	if (parentName === "cmd") {
		const grandparent = path.win32.dirname(parent);
		return grandparent === parent ? undefined : grandparent;
	}
	if (parentName === "bin") {
		const grandparent = path.win32.dirname(parent);
		if (grandparent === parent) return undefined;
		const grandparentName = path.win32.basename(grandparent).toLowerCase();
		if (grandparentName === "usr" || grandparentName === "mingw64" || grandparentName === "mingw32") {
			const root = path.win32.dirname(grandparent);
			return root === grandparent ? undefined : root;
		}
		return grandparent;
	}
	const grandparent = path.win32.dirname(parent);
	return grandparent === parent ? undefined : grandparent;
}

function hasWindowsGitCommand(directory: string): boolean {
	if (!filesystemIsDirectory(directory)) return false;
	return ["git.exe", "git.cmd", "git.bat"].some(name => filesystemIsFile(path.win32.join(directory, name)));
}

function gitPathsForWindowsInstallRoot(root: string): string[] {
	const paths: string[] = [];
	const cmd = path.win32.join(root, "cmd");
	if (hasWindowsGitCommand(cmd)) paths.push(cmd);
	const bin = path.win32.join(root, "bin");
	if (hasWindowsGitCommand(bin)) paths.push(bin);
	const usrBin = path.win32.join(root, "usr", "bin");
	if (hasWindowsGitCommand(usrBin) || filesystemIsFile(path.win32.join(usrBin, "ls.exe"))) paths.push(usrBin);
	return paths;
}

function queryWindowsGitInstallPathFromRegistry(): string | undefined {
	try {
		for (const key of ["HKLM\\SOFTWARE\\GitForWindows", "HKLM\\SOFTWARE\\WOW6432Node\\GitForWindows"]) {
			const result = Bun.spawnSync(["reg.exe", "query", key, "/v", "InstallPath"], {
				stdout: "pipe",
				stderr: "ignore",
				windowsHide: true,
			});
			if (result.exitCode !== 0) continue;
			const output = new TextDecoder().decode(result.stdout);
			const match = /^[ \t]*InstallPath[ \t]+REG_[A-Z0-9_]+[ \t]+(.+?)[ \t]*$/imu.exec(output);
			const value = match?.[1]?.trim();
			if (value) return value;
		}
	} catch {
		// Discovery falls back to `where git` and then to the inherited PATH.
	}
	return undefined;
}

function queryWindowsGitInstallPathFromWhere(): string | undefined {
	try {
		const result = Bun.spawnSync(["where", "git"], {
			stdout: "pipe",
			stderr: "ignore",
			windowsHide: true,
		});
		if (result.exitCode !== 0) return undefined;
		const line = new TextDecoder().decode(result.stdout).split(/\r?\n/u)[0]?.trim();
		return line ? gitInstallRootFromExecutable(line) : undefined;
	} catch {
		return undefined;
	}
}

export interface BrushWindowsSetup {
	installRoots: string[];
	gitPaths: string[];
}

let cachedBrushWindowsSetup: BrushWindowsSetup | undefined;

export function discoverBrushWindowsSetup(): BrushWindowsSetup {
	if (process.platform !== "win32") return { installRoots: [], gitPaths: [] };
	if (cachedBrushWindowsSetup) return cachedBrushWindowsSetup;
	const installPaths = [queryWindowsGitInstallPathFromRegistry(), queryWindowsGitInstallPathFromWhere()].filter(
		(value): value is string => Boolean(value),
	);
	const installRoots: string[] = [];
	const seenRoots = new Set<string>();
	const gitPaths: string[] = [];
	const seenPaths = new Set<string>();
	for (const installPath of installPaths) {
		const normalizedRoot = normalizeBrushWindowsPath(installPath);
		if (normalizedRoot && !seenRoots.has(normalizedRoot)) {
			seenRoots.add(normalizedRoot);
			installRoots.push(installPath);
		}
		for (const gitPath of gitPathsForWindowsInstallRoot(installPath)) {
			const normalizedPath = normalizeBrushWindowsPath(gitPath);
			if (!normalizedPath || seenPaths.has(normalizedPath)) continue;
			seenPaths.add(normalizedPath);
			gitPaths.push(gitPath);
		}
	}
	cachedBrushWindowsSetup = { installRoots, gitPaths };
	return cachedBrushWindowsSetup;
}

/**
 * Model the Windows PATH that Brush's shell setup produces before a command
 * runs: translate MSYS-style entries and append Git executable directories
 * (`cmd`, `bin`, `usr/bin`) discovered from the registry or `where git`.
 */
export function applyBrushWindowsPath(existingPath: string, options: BrushWindowsPathOptions = {}): string {
	const discovered =
		options.installRoots === undefined && options.gitPaths === undefined
			? discoverBrushWindowsSetup()
			: { installRoots: options.installRoots ?? [], gitPaths: options.gitPaths ?? [] };
	const { installRoots, gitPaths } = discovered;
	if (installRoots.length === 0 && gitPaths.length === 0) return existingPath;
	const isDirectory = options.isDirectory ?? filesystemIsDirectory;
	const segments: string[] = [];
	const seen = new Set<string>();
	for (const raw of existingPath.split(";")) {
		const rawString = raw;
		if (!rawString.trim()) continue;
		const translated = translateBrushMsysSegment(rawString, installRoots, isDirectory) ?? rawString;
		const normalized = normalizeBrushWindowsPath(translated);
		if (!normalized) {
			segments.push(translated);
			continue;
		}
		if (seen.has(normalized)) continue;
		seen.add(normalized);
		segments.push(translated);
	}
	for (const gitPath of gitPaths) {
		if (!isDirectory(gitPath)) continue;
		const normalized = normalizeBrushWindowsPath(gitPath);
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);
		segments.push(gitPath);
	}
	return segments.join(";");
}

function normalizePosixMount(point: string): string | undefined {
	const trimmed = point.trim();
	if (!trimmed.startsWith("/")) return undefined;
	const normalized = path.posix.normalize(trimmed).replace(/\/+$/u, "");
	return normalized === "" ? "/" : normalized;
}

function windowsDriveMountRoot(device: string): string {
	let root = device.replace(/\//gu, "\\");
	if (!root.endsWith("\\")) root += "\\";
	return root;
}

/** Decode the octal escapes Cygwin/MSYS fstab uses for whitespace and separators. */
function decodeCygwinFstabField(field: string): string | undefined {
	let decoded = "";
	for (let index = 0; index < field.length; index += 1) {
		const char = field[index]!;
		if (char !== "\\") {
			decoded += char;
			continue;
		}
		const octal = field.slice(index + 1, index + 4);
		if (!/^[0-7]{3}$/u.test(octal)) return undefined;
		const code = Number.parseInt(octal, 8);
		if (code === 0) return undefined;
		decoded += String.fromCharCode(code);
		index += 3;
	}
	return decoded;
}

function parseMountLines(lines: Iterable<string>): WindowsPosixMounts {
	const prefixes: string[] = [];
	let cygdriveConfigured = false;
	let root: string | undefined;
	let rootUnverified = false;
	let configurationUnverified = false;
	const directByMount = new Map<string, string>();
	const unverified = new Set<string>();
	const addRoot = (candidate: string | undefined) => {
		if (!candidate) {
			rootUnverified = true;
			return;
		}
		if (root && root.toLowerCase() !== candidate.toLowerCase()) {
			rootUnverified = true;
			return;
		}
		root = candidate;
	};
	const addDirect = (mount: string, mountRoot: string | undefined) => {
		if (mount === "/" || unverified.has(mount)) return;
		const existing = directByMount.get(mount);
		if (!mountRoot || (existing && existing.toLowerCase() !== mountRoot.toLowerCase())) {
			directByMount.delete(mount);
			unverified.add(mount);
			return;
		}
		directByMount.set(mount, mountRoot);
	};
	for (const raw of lines) {
		const line = raw.replace(/#.*/u, "").trim();
		if (!line) continue;
		const [rawDevice, rawMountField, fstype] = line.split(/\s+/u);
		if (!rawDevice || !rawMountField) continue;
		const mountField = rawMountField.includes("\\") ? decodeCygwinFstabField(rawMountField) : rawMountField;
		if (mountField === undefined) {
			configurationUnverified = true;
			continue;
		}
		const mount = normalizePosixMount(mountField);
		if (!mount) continue;
		const device = rawDevice.includes("\\") ? decodeCygwinFstabField(rawDevice) : rawDevice;
		if (fstype?.toLowerCase().startsWith("cygdrive")) {
			if (device === undefined) {
				configurationUnverified = true;
				continue;
			}
			cygdriveConfigured = true;
			prefixes.push(mount);
			continue;
		}
		if (mount === "/") {
			if (device !== undefined && /^[A-Za-z]:(?:[\\/]|$)/u.test(device)) {
				addRoot(windowsDriveMountRoot(device));
			} else {
				addRoot(undefined);
			}
			continue;
		}
		if (device !== undefined && /^[A-Za-z]:(?:[\\/]|$)/u.test(device)) {
			addDirect(mount, windowsDriveMountRoot(device));
		} else {
			addDirect(mount, undefined);
		}
	}
	const byMountLength = (left: string, right: string) =>
		posixSegments(right).length - posixSegments(left).length || right.length - left.length;
	const parsed: WindowsPosixMounts = {
		cygdrivePrefixes: (cygdriveConfigured ? [...new Set(prefixes)] : ["/cygdrive"]).sort(byMountLength),
		directMounts: [...directByMount]
			.map(([mount, mountRoot]) => ({ mount, root: mountRoot }))
			.sort((left, right) => byMountLength(left.mount, right.mount)),
		unverifiedMounts: [...unverified].sort(byMountLength),
	};
	if (cygdriveConfigured) parsed.cygdriveConfigured = true;
	if (root) parsed.root = root;
	if (rootUnverified) parsed.rootUnverified = true;
	if (configurationUnverified) parsed.configurationUnverified = true;
	return parsed;
}

/** Parse Cygwin/MSYS fstab lines without touching the filesystem. */
export function parseWindowsPosixMounts(lines: Iterable<string>): WindowsPosixMounts {
	return parseMountLines(lines);
}

export interface WindowsPosixMountLoadOptions {
	/** Trusted execution-account name used to select the active Cygwin user's fstab.d entry. */
	accountIdentity?: string;
}

function normalizeCygwinIdentity(identity: string | undefined): string | undefined {
	if (!identity) return undefined;
	const trimmed = identity.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || /[\\/]/u.test(trimmed)) return undefined;
	return trimmed;
}

function trustedExecutionAccountIdentity(): string | undefined {
	try {
		return normalizeCygwinIdentity(os.userInfo().username);
	} catch {
		return undefined;
	}
}

export function loadWindowsPosixMounts(
	posixRoot: string,
	pathApi: Pick<typeof path.win32, "join">,
	options: WindowsPosixMountLoadOptions = {},
): WindowsPosixMounts {
	const lines: string[] = [];
	let configurationUnverified = false;
	const readMountFile = (file: string, required = false) => {
		try {
			lines.push(...fs.readFileSync(file, "utf8").split(/\r?\n/u));
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (required || (code !== "ENOENT" && code !== "ENOTDIR")) configurationUnverified = true;
			return false;
		}
	};
	const etc = pathApi.join(posixRoot, "etc");
	readMountFile(pathApi.join(etc, "fstab"));
	try {
		const fstabDir = pathApi.join(etc, "fstab.d");
		const entries = fs.readdirSync(fstabDir);
		if (entries.length > 0) {
			const identity = normalizeCygwinIdentity(options.accountIdentity ?? trustedExecutionAccountIdentity());
			if (!identity) {
				configurationUnverified = true;
			} else {
				const exact = entries.filter(entry => entry === identity);
				const matches =
					exact.length > 0 ? exact : entries.filter(entry => entry.toLowerCase() === identity.toLowerCase());
				if (matches.length > 1) configurationUnverified = true;
				else if (matches.length === 1) readMountFile(pathApi.join(fstabDir, matches[0]!), true);
				else configurationUnverified = true;
			}
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") configurationUnverified = true;
	}
	const parsed = parseMountLines(lines);
	if (configurationUnverified) parsed.configurationUnverified = true;
	return parsed;
}

function posixSegments(target: string): string[] {
	return target.split("/").filter(Boolean);
}

interface WindowsPosixMountMatch {
	root?: string;
	consumed: number;
	unverified?: boolean;
}

function matchesSegments(parts: string[], index: number, segments: string[]): boolean {
	return segments.length > 0 && segments.every((segment, offset) => parts[index + offset] === segment);
}

function resolveWindowsProcCygdriveMount(parts: string[], index: number, ctx: Context): WindowsPosixMountMatch {
	const failure: WindowsPosixMountMatch = { root: undefined, consumed: 2, unverified: true };
	const prefixes = ctx.posixMounts?.cygdrivePrefixes ?? ["/cygdrive"];
	if (prefixes.length === 0) return failure;
	const remainder = parts.slice(index + 2);
	let resolved: { root: string; consumed: number } | undefined;
	for (const prefix of prefixes) {
		const prefixSegments = posixSegments(prefix);
		const match = resolveWindowsPosixMountInner([...prefixSegments, ...remainder], 0, ctx);
		if (!match || match.unverified || match.root === undefined || match.consumed <= prefixSegments.length) {
			return failure;
		}
		const consumed = 2 + (match.consumed - prefixSegments.length);
		if (resolved && (resolved.root.toLowerCase() !== match.root.toLowerCase() || resolved.consumed !== consumed)) {
			return failure;
		}
		resolved = { root: match.root, consumed };
	}
	return resolved ?? failure;
}

/**
 * Resolve a POSIX-rooted Windows path through the longest matching configured
 * mount before falling back to Cygwin/MSYS drive-prefix shorthand.
 */
function resolveWindowsPosixMount(parts: string[], index: number, ctx: Context): WindowsPosixMountMatch | undefined {
	// Cygwin and MSYS expose `/proc/cygdrive` as an alias of the configured
	// cygdrive drive prefix. Resolve it through that prefix before the normal
	// mount and shorthand rules so it cannot be mistaken for an install-root path.
	if (parts[index] === "proc" && parts[index + 1] === "cygdrive") {
		return resolveWindowsProcCygdriveMount(parts, index, ctx);
	}
	return resolveWindowsPosixMountInner(parts, index, ctx);
}

function resolveWindowsPosixMountInner(
	parts: string[],
	index: number,
	ctx: Context,
): WindowsPosixMountMatch | undefined {
	let direct: (WindowsPosixMountMatch & { length: number }) | undefined;
	const consider = (mount: string, root: string | undefined) => {
		const segments = posixSegments(mount);
		if (!segments.length || !matchesSegments(parts, index, segments)) return;
		if (direct) {
			if (direct.length > segments.length) return;
			if (direct.length === segments.length) {
				if (direct.root === root) return;
				direct = { root: undefined, consumed: segments.length, unverified: true, length: segments.length };
				return;
			}
		}
		direct = { root, consumed: segments.length, unverified: root === undefined, length: segments.length };
	};
	for (const mount of ctx.posixMounts?.directMounts ?? []) consider(mount.mount, mount.root);
	for (const mount of ctx.posixMounts?.unverifiedMounts ?? []) consider(mount, undefined);

	let shorthand: { root: string; consumed: number; prefixLength: number } | undefined;
	const mounts = ctx.posixMounts;
	const prefixes = mounts?.cygdrivePrefixes ?? ["/cygdrive"];
	const part = parts[index];
	const bareDriveAllowed = !mounts?.cygdriveConfigured || prefixes.includes("/");
	if (bareDriveAllowed && part && /^[A-Za-z]$/u.test(part)) {
		shorthand = { root: `${part.toUpperCase()}:\\`, consumed: 1, prefixLength: 0 };
	}
	for (const prefix of prefixes) {
		const segments = posixSegments(prefix);
		if (!segments.length || !matchesSegments(parts, index, segments)) continue;
		if (shorthand && shorthand.prefixLength >= segments.length) continue;
		const drive = parts[index + segments.length];
		if (drive && /^[A-Za-z]$/u.test(drive)) {
			shorthand = {
				root: `${drive.toUpperCase()}:\\`,
				consumed: segments.length + 1,
				prefixLength: segments.length,
			};
		}
	}
	if (direct && (!shorthand || direct.length >= shorthand.prefixLength)) {
		return { root: direct.root, consumed: direct.consumed, unverified: direct.unverified };
	}
	if (shorthand) return { root: shorthand.root, consumed: shorthand.consumed };
	return undefined;
}

const STANDARD_WINDOWS_POSIX_ROOT_DIRS = new Set([
	"bin",
	"clang64",
	"clangarm64",
	"cmd",
	"dev",
	"etc",
	"home",
	"lib",
	"lib32",
	"lib64",
	"mingw32",
	"mingw64",
	"opt",
	"sbin",
	"share",
	"sys",
	"tmp",
	"ucrt64",
	"usr",
	"var",
]);

const POSIX_MAPPING_PROBLEM = "the shell's POSIX mount mapping for this Windows path cannot be verified";

function mapWindowsPosixPath(target: string, ctx: Context): { host: string } | { problem: string } {
	const posixRoot = ctx.posixRoot!;
	if (ctx.posixMounts?.rootUnverified || ctx.posixMounts?.configurationUnverified) {
		return { problem: POSIX_MAPPING_PROBLEM };
	}
	const mappingRoot = ctx.posixMounts?.root ?? posixRoot;
	const hasGlob = hasGlobPattern(target);
	const parts = target
		.slice(1)
		.split("/")
		.filter(part => part !== "" && part !== ".");
	const posixParts: string[] = [];
	const mountFrames: { posixLength: number; root: string }[] = [];
	let current = mappingRoot;
	for (let index = 0; index < parts.length; index += 1) {
		const part = parts[index]!;
		if (part === "..") {
			if (posixParts.length === 0) continue;
			posixParts.pop();
			const newLength = posixParts.length;
			const active = mountFrames.at(-1);
			if (active && newLength < active.posixLength) {
				while (mountFrames.length > 0 && mountFrames.at(-1)!.posixLength > newLength) {
					mountFrames.pop();
				}
				const outer = mountFrames.at(-1);
				if (outer) {
					current =
						outer.posixLength === newLength
							? outer.root
							: ctx.pathApi.join(outer.root, ...posixParts.slice(outer.posixLength));
				} else {
					current = ctx.pathApi.join(mappingRoot, ...posixParts);
				}
				continue;
			}
			current = ctx.pathApi.dirname(current);
			continue;
		}
		const combined = [...posixParts, ...parts.slice(index)];
		const mount = resolveWindowsPosixMount(combined, 0, ctx);
		if (mount && mount.consumed > posixParts.length) {
			if (mount.unverified || mount.root === undefined) return { problem: POSIX_MAPPING_PROBLEM };
			const consume = mount.consumed - posixParts.length;
			posixParts.push(...parts.slice(index, index + consume));
			mountFrames.push({ posixLength: posixParts.length, root: mount.root });
			current = mount.root;
			index += consume - 1;
			continue;
		}
		if (posixParts.length === 0 && !STANDARD_WINDOWS_POSIX_ROOT_DIRS.has(part.toLowerCase())) {
			return { problem: POSIX_MAPPING_PROBLEM };
		}
		if (hasGlob && hasGlobPattern(part)) {
			// Keep the remainder verbatim so checkGlob still rejects wildcards or
			// `..` in a directory before any normalization can hide them.
			const base = current.replace(/\\/gu, "/").replace(/\/+$/u, "");
			const rest = parts.slice(index).join("/");
			return { host: `${base}/${rest}` };
		}
		const next = ctx.pathApi.join(current, part);
		current = hasGlob ? next : (canonical(next, ctx).at(-1) ?? next);
		posixParts.push(part);
	}
	return { host: current };
}

function comparableWindowsRoot(root: string): string {
	return root.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
}

function canonicalEnvironmentKey(name: string, ctx: Context): string {
	return ctx.windows && name.toUpperCase() === "PATH" ? "PATH" : name;
}

/** Match Windows native env handling: canonical PATH key with later overrides winning. */
function normalizeGuardEnvironment(
	env: Record<string, string | undefined>,
	windows: boolean,
): Record<string, string | undefined> {
	const normalized: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(env)) {
		const canonical = windows && key.toUpperCase() === "PATH" ? "PATH" : key;
		normalized[canonical] = value;
	}
	return normalized;
}

function pathVariableValue(state: State): { known: boolean; text?: string } {
	if (state.vars.has("PATH")) {
		const values = state.vars.get("PATH");
		if (values === null) return { known: true, text: "" };
		if (values?.length === 1 && values[0]!.text !== undefined) return { known: true, text: values[0]!.text };
		return { known: false };
	}
	for (const [key, value] of Object.entries(state.env)) {
		if (key.toUpperCase() === "PATH" && value !== undefined) return { known: true, text: value };
	}
	return { known: false };
}

const DEFAULT_WINDOWS_PATHEXT = [".com", ".exe", ".bat", ".cmd"];

/** Mirror Brush's cached PATHEXT list, which reads the host process environment. */
function windowsPathExtensions(): string[] {
	const value = process.env.PATHEXT;
	if (value === undefined) return DEFAULT_WINDOWS_PATHEXT;
	const extensions = value
		.split(";")
		.map(entry => entry.trim())
		.filter(entry => entry !== "")
		.map(entry => (entry.startsWith(".") ? entry : `.${entry}`).toLowerCase());
	return extensions.length > 0 ? extensions : DEFAULT_WINDOWS_PATHEXT;
}

function windowsExecutableExtensionIndex(file: string, extensions: readonly string[]): number | undefined {
	const base = path.win32.basename(file);
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return undefined;
	const ext = base.slice(dot + 1).toLowerCase();
	return extensions.findIndex(entry => entry.slice(1).toLowerCase() === ext);
}

/** Brush searches each PATH directory in PATHEXT order and takes the first file. */
function windowsExecutableCandidatesInDirectory(
	program: string,
	directory: string,
	extensions: readonly string[],
): string[] {
	const joined = path.win32.join(directory, program);
	const candidates: string[] = [];
	if (windowsExecutableExtensionIndex(joined, extensions) !== undefined) candidates.push(joined);
	for (const ext of extensions) candidates.push(`${joined}${ext}`);
	return candidates;
}

function windowsFilesystemPathKind(target: string): WindowsPathKind {
	try {
		const stat = fs.statSync(target);
		if (stat.isFile()) return "file";
		if (stat.isDirectory()) return "directory";
		return "other";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unknown";
	}
}

function selectWindowsExecutable(
	program: string,
	directory: string,
	ctx: Context,
	probe: (target: string) => WindowsPathKind,
): { path?: string; problem?: string } {
	const joined = ctx.pathApi.join(directory, program);
	const joinedKind = probe(joined);
	if (joinedKind === "unknown") return { problem: "the executable's Windows lookup cannot be checked" };
	// Brush skips a PATH directory outright when <dir>/<program> is a directory.
	if (joinedKind === "directory") return {};
	const extensions = windowsPathExtensions();
	if (joinedKind === "file" && windowsExecutableExtensionIndex(joined, extensions) !== undefined) {
		return { path: joined };
	}
	for (const ext of extensions) {
		const candidate = `${joined}${ext}`;
		const kind = probe(candidate);
		if (kind === "unknown") return { problem: "the executable's Windows lookup cannot be checked" };
		if (kind === "file") return { path: candidate };
	}
	return {};
}

/**
 * Establish the Windows POSIX runtime of the executable that the native shell
 * will actually resolve through PATH. A POSIX-rooted operand is only safe to
 * check when that runtime has the same mount mapping as the configured shell.
 */
function resolveWindowsExecutableRuntime(
	program: string,
	state: State,
	ctx: Context,
): { root: string } | { problem: string } {
	const expected = ctx.posixRoot ? comparableWindowsRoot(ctx.posixRoot) : undefined;
	const checkRoot = (root: string | undefined): { root: string } | { problem: string } => {
		if (!root) return { problem: "the executable's Windows mount mapping cannot be established" };
		if (expected !== undefined && comparableWindowsRoot(root) !== expected) {
			return { problem: "the executable that will run does not share the shell's POSIX mount mapping" };
		}
		return { root };
	};
	const containsSeparator = /[\\/]/u.test(program) || /^[A-Za-z]:/u.test(program);
	if (containsSeparator) {
		let host = program;
		if (/^\/(?!\/)/u.test(program)) {
			if (!ctx.posixRoot) return { problem: POSIX_MAPPING_PROBLEM };
			const mapped = mapWindowsPosixPath(program, ctx);
			if ("problem" in mapped) return { problem: mapped.problem };
			host = mapped.host;
		}
		if (/^\/(?!\/)/u.test(host)) return { problem: POSIX_MAPPING_PROBLEM };
		if (ctx.pathApi.isAbsolute(host)) return checkRoot(windowsInstallRoot(host));
		if (state.cwdUnknown || state.cwds.length === 0) {
			return { problem: "the executable's working directory is unknown" };
		}
		let root: string | undefined;
		for (const cwd of state.cwds) {
			const candidateRoot = windowsInstallRoot(ctx.pathApi.resolve(cwd, host));
			if (!candidateRoot) return { problem: "the executable's Windows mount mapping cannot be established" };
			if (root && comparableWindowsRoot(root) !== comparableWindowsRoot(candidateRoot)) {
				return { problem: "the executable that will run does not share the shell's POSIX mount mapping" };
			}
			root = candidateRoot;
		}
		return checkRoot(root);
	}
	const pathValue = pathVariableValue(state);
	if (!pathValue.known || pathValue.text === undefined) {
		return { problem: "the executable's Windows runtime PATH cannot be established" };
	}
	const probe = ctx.windowsPathKind ?? (process.platform === "win32" ? windowsFilesystemPathKind : undefined);
	for (const rawEntry of pathValue.text.split(";")) {
		const unquoted = rawEntry.trim().replace(/^"|"$/gu, "");
		if (!unquoted) continue;
		let directory = unquoted;
		if (/^\/(?!\/)/u.test(directory)) {
			if (!ctx.posixRoot) return { problem: POSIX_MAPPING_PROBLEM };
			const mapped = mapWindowsPosixPath(directory, ctx);
			if ("problem" in mapped) return { problem: mapped.problem };
			directory = mapped.host;
		}
		const directories: string[] = [];
		if (ctx.pathApi.isAbsolute(directory)) {
			directories.push(directory);
		} else {
			// Brush resolves relative PATH entries against the command's working
			// directory in PATH order, before any later absolute entry.
			if (state.cwdUnknown || state.cwds.length === 0) {
				return { problem: "the executable's working directory is unknown" };
			}
			for (const cwd of state.cwds) directories.push(ctx.pathApi.resolve(cwd, directory));
		}
		if (probe) {
			for (const directory of directories) {
				const selection = selectWindowsExecutable(program, directory, ctx, probe);
				if (selection.problem) return { problem: selection.problem };
				if (!selection.path) continue;
				return checkRoot(windowsRuntimeRootForDirectory(directory));
			}
			continue;
		}
		const roots = directories
			.map(candidate => windowsRuntimeRootForDirectory(candidate))
			.filter((root): root is string => root !== undefined);
		if (roots.length === 0) continue;
		if (new Set(roots.map(comparableWindowsRoot)).size > 1) {
			return { problem: "the executable that will run does not share the shell's POSIX mount mapping" };
		}
		const checked = checkRoot(roots[0]);
		if ("problem" in checked) return checked;
		return checked;
	}
	return { problem: "the executable's Windows runtime cannot be established" };
}

interface WindowsRuntimeCheck {
	problem?: string;
	context: Context;
}

function contextForWindowsPosixRoot(ctx: Context, root: string): Context {
	const posixRoot = canonical(ctx.pathApi.resolve(root), ctx).at(-1) ?? ctx.pathApi.resolve(root);
	if (ctx.posixRoot && comparableWindowsRoot(ctx.posixRoot) === comparableWindowsRoot(posixRoot)) return ctx;
	const targets = new Map(ctx.targets);
	for (const form of canonical(posixRoot, ctx)) {
		const key = keyOf(form, ctx);
		if (!targets.has(key)) targets.set(key, "the executable's POSIX root");
	}
	return {
		...ctx,
		posixRoot,
		posixMounts:
			ctx.posixMounts ?? loadWindowsPosixMounts(posixRoot, path.win32, { accountIdentity: ctx.accountIdentity }),
		targets,
	};
}

function mergeWindowsRuntimeContexts(left: Context, right: Context): string | undefined {
	if (!left.posixRoot || !right.posixRoot) return undefined;
	return comparableWindowsRoot(left.posixRoot) === comparableWindowsRoot(right.posixRoot)
		? undefined
		: "the executables that will run do not share the shell's POSIX mount mapping";
}

function checkWindowsRuntimeForOperands(
	program: string | undefined,
	operands: Expansion[] | undefined,
	state: State,
	ctx: Context,
): WindowsRuntimeCheck {
	if (!ctx.windows) return { context: ctx };
	if (!operands?.some(operand => operand.text !== undefined && /^\/(?!\/)/u.test(operand.text))) {
		return { context: ctx };
	}
	if (!ctx.posixRoot && !ctx.windowsShellConfigured) return { context: ctx };
	if (!program) return { problem: "the executable's Windows mount mapping cannot be established", context: ctx };
	const runtime = resolveWindowsExecutableRuntime(program, state, ctx);
	if ("problem" in runtime) return { problem: runtime.problem, context: ctx };
	return { context: contextForWindowsPosixRoot(ctx, runtime.root) };
}

/** Translate MSYS, Cygwin and WSL drive mounts on a Windows host. */
function resolveWindowsPosixTarget(target: string, ctx: Context): { host: string } | { problem: string } {
	if (!ctx.windows) return { host: target };
	if (ctx.posixRoot && /^\/(?!\/)/u.test(target)) return mapWindowsPosixPath(target, ctx);
	const match = /^(?:\/proc\/cygdrive|\/cygdrive)?\/([A-Za-z])(?=\/|$)(.*)$/u.exec(target);
	if (match) return { host: `${match[1]!.toUpperCase()}:${match[2] || "/"}` };
	return { host: target };
}

function keyOf(target: string, ctx: Context): string {
	if (ctx.windows) {
		const normalized = target.replace(/\\/gu, "/").replace(/^[A-Z]:/u, drive => drive.toLowerCase());
		return ctx.directoryId ? normalized : normalized.toLowerCase();
	}
	return ctx.darwin && !ctx.realpath ? target.toLowerCase() : target;
}

function directoryId(target: string): string | undefined {
	try {
		const stat = fs.lstatSync(target, { bigint: true });
		return stat.isDirectory() && stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : undefined;
	} catch {
		return undefined;
	}
}

function canonicalResult(target: string, ctx: Context): { forms: string[]; failure?: boolean } {
	const resolved = ctx.pathApi.resolve(target);
	if (!ctx.realpath) return { forms: [resolved] };
	try {
		const real = fs.realpathSync(resolved);
		return { forms: real === resolved ? [resolved] : [resolved, real] };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { forms: [resolved] };
		return { forms: [resolved], failure: true };
	}
}

function canonical(target: string, ctx: Context): string[] {
	return canonicalResult(target, ctx).forms;
}

function protectedTargets(cwd: string, homes: Set<string>, sessionRoot: string | undefined, ctx: Context) {
	const targets = new Map<string, string>();
	const add = (target: string, label: string) => {
		const key = keyOf(target, ctx);
		if (!targets.has(key)) targets.set(key, label);
	};
	const { pathApi } = ctx;
	for (const form of canonical(cwd, ctx)) add(pathApi.parse(form).root, "the filesystem root");
	if (ctx.posixRoot) add(ctx.posixRoot, "the shell's POSIX root");
	if (ctx.posixMounts?.root) add(ctx.posixMounts.root, "the shell's POSIX root");
	for (const home of homes) {
		for (const form of canonical(home, ctx)) add(form, "the home directory");
	}
	if (sessionRoot) for (const form of canonical(sessionRoot, ctx)) add(form, "the session root");
	for (const [form, label] of [
		...targets,
		...canonical(cwd, ctx).map(form => [form, "the working directory"] as const),
	]) {
		for (let current = pathApi.dirname(form); ; current = pathApi.dirname(current)) {
			add(current, `a directory that contains ${label}`);
			if (pathApi.dirname(current) === current) break;
		}
	}
	return targets;
}

function protectedHit(target: string, ctx: Context): string | undefined {
	const { pathApi } = ctx;
	const resolved = pathApi.resolve(target);
	if (pathApi.parse(resolved).root === resolved) return `it would delete the filesystem root (${resolved})`;
	// A physical traversal follows links before stepping up. Never collapse
	// `link/..` lexically before checking where the link actually leads.
	const root = pathApi.parse(target).root;
	const parts = target.slice(root.length).split(ctx.windows ? /[\\/]/u : /\//u);
	if (ctx.realpath && parts.includes("..")) {
		let physical = root;
		for (const part of parts) {
			if (part === "..") {
				const targetPhysical = canonicalResult(physical, ctx);
				if (targetPhysical.failure) {
					return `the deletion path's symlink traversal cannot be verified (${physical})`;
				}
				physical = targetPhysical.forms.at(-1)!;
			}
			physical = pathApi.join(physical, part);
		}
		if (physical !== resolved) {
			const hit = protectedHit(physical, ctx);
			if (hit) return hit;
		}
	}
	// A final `.` resolves the preceding component as a directory just like a
	// trailing separator. For `link/.`, the OS follows `link` and deletes the
	// linked directory's contents instead of unlinking `link`.
	const parent = pathApi.dirname(resolved);
	// `rm -r link` removes a symlink, not what it points to, so only the parent directory is resolved.
	let forms = [resolved];
	if (parent !== resolved) {
		const parentResult = canonicalResult(parent, ctx);
		if (parentResult.failure) return `the deletion path's parent directory cannot be verified (${parent})`;
		forms = parentResult.forms.map(dir => pathApi.join(dir, pathApi.basename(resolved)));
	}
	for (const form of new Set([resolved, ...forms])) {
		const label = ctx.targets.get(keyOf(form, ctx));
		if (label) return `it would delete ${label} (${form})`;
	}
	// Bind mounts and case-insensitive aliases can survive realpath. Never follow a final link.
	if (ctx.directoryId) {
		const id = ctx.directoryId(resolved);
		const folded = ctx.windows ? keyOf(resolved, ctx).toLowerCase() : undefined;
		for (const [dir, label] of ctx.targets) {
			const sameSpelling = folded !== undefined && folded === dir.toLowerCase();
			if (!id && !sameSpelling) continue;
			const protectedId = ctx.directoryId(dir);
			if (id && protectedId ? id === protectedId : sameSpelling) {
				return `it would delete ${label} (${resolved})`;
			}
		}
	}
	// A trailing separator makes POSIX resolve the final component as a
	// directory, so `rm -r link/` traverses a final symlink that `rm -r link`
	// only unlinks. Follow that effective target before allowing the delete.
	const trailingSeparator =
		target.length > root.length && (ctx.windows ? /[\\/]$/u.test(target) : target.endsWith("/"));
	const finalDot = parts.at(-1) === ".";
	if (trailingSeparator || finalDot) {
		if (!ctx.realpath) return `its trailing-slash target cannot be verified (${resolved})`;
		try {
			const effective = fs.realpathSync(resolved);
			if (effective !== resolved) {
				const hit = protectedHit(effective, ctx);
				if (hit) return hit;
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") {
				return `its trailing-slash target cannot be verified (${resolved})`;
			}
		}
	}
	return undefined;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");

function globToRegExp(pattern: string, ctx: Context, ignoreCase: boolean): RegExp {
	let source = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index]!;
		if (char === "\\") source += escapeRegExp(pattern[++index] ?? "");
		else if (char === "*") source += "[^/]*";
		else if (char === "?") source += "[^/]";
		else if (char === "[" && pattern.indexOf("]", index + 2) !== -1) {
			const close = pattern.indexOf("]", index + 2);
			let body = pattern.slice(index + 1, close);
			if (body.startsWith("!")) body = `^${body.slice(1)}`;
			source += `[${body.replace(/\\/gu, "\\\\")}]`;
			index = close;
		} else source += escapeRegExp(char);
	}
	return new RegExp(`^${source}$`, ctx.windows || ignoreCase ? "iu" : "u");
}

function caseInsensitiveProtectedHit(target: string, ctx: Context): string | undefined {
	const key = keyOf(target, ctx).toLowerCase();
	for (const [dir, label] of ctx.targets) {
		if (dir.toLowerCase() === key) return `it would delete ${label} (${target})`;
	}
	return undefined;
}

function checkGlob(operand: Expansion, cwd: string, state: State, ctx: Context): string | undefined {
	if (state.globOptions.unknown) return "a shell glob option that may change pathname expansion cannot be checked";
	const slashed = (text: string) => (ctx.windows ? text.replace(/\\(?![*?[\]\\])/gu, "/") : text);
	const resolved = resolveWindowsPosixTarget(operand.glob, ctx);
	if ("problem" in resolved) return resolved.problem;
	const host = resolved.host;
	const absolute = ctx.pathApi.isAbsolute(host.replace(/\\(.)/gu, "$1"));
	const base = slashed(cwd).replace(GLOB_CHARS, "\\$&");
	const raw = absolute ? slashed(host) : `${base}/${host}`;
	// A wildcard in a parent can traverse an arbitrary symlink. Do not
	// enumerate potentially unbounded matches or normalize away such a segment.
	const directory = path.posix.dirname(raw);
	if (hasGlobPattern(directory, true) || directory.split("/").includes("..")) {
		return "its glob traverses a directory that cannot be checked safely";
	}
	let pattern = path.posix.normalize(raw);
	if (pattern.length > 1) pattern = pattern.replace(/\/+$/u, "");
	if (state.globOptions.globstar && /(^|[^\\])\*\*/u.test(pattern)) {
		return "its globstar pattern cannot be checked safely";
	}
	const basename = path.posix.basename(pattern);
	// Resolve the fixed parent even for partial matches through a directory link.
	const parent = `${directory.replace(/\\(.)/gu, "$1")}/`;
	for (const form of canonical(parent, ctx)) {
		const prefix = keyOf(form, ctx).replace(GLOB_CHARS, "\\$&").replace(/\/$/u, "");
		const matcher = globToRegExp(`${prefix}/${basename}`, ctx, state.globOptions.nocaseglob);
		for (const [key, label] of ctx.targets) {
			if (matcher.test(key)) return `it may delete ${label} (${key})`;
		}
		if (/^\.?\*+$/u.test(basename)) {
			const hit =
				protectedHit(form, ctx) ??
				(state.globOptions.nocaseglob ? caseInsensitiveProtectedHit(form, ctx) : undefined);
			if (hit) return hit.replace("it would delete", "it would empty");
		}
	}
	return undefined;
}

function directMountOverridesCygdrivePrefix(parts: string[], ctx: Context, consumed: number): boolean {
	for (const mount of ctx.posixMounts?.directMounts ?? []) {
		const segments = posixSegments(mount.mount);
		if (segments.length >= consumed && matchesSegments(parts, 0, segments)) return true;
	}
	return false;
}

/**
 * Cygwin's active `mount -c` cygdrive prefix is shared runtime state that need
 * not appear in fstab. Without a verified runtime prefix, a path under any
 * standard POSIX root can be redirected to a drive root, so reject paths that
 * could map to a protected target under any prefix boundary.
 */
function activeCygdrivePrefixProblem(target: string, ctx: Context): string | undefined {
	if (!ctx.windows || !/^\/(?!\/)/u.test(target)) return undefined;
	const parts = target
		.slice(1)
		.split("/")
		.filter(part => part !== "" && part !== ".");
	for (let prefixLength = 0; prefixLength < parts.length; prefixLength += 1) {
		const drive = parts[prefixLength];
		if (!drive || !/^[A-Za-z]$/u.test(drive)) continue;
		const consumed = prefixLength + 1;
		if (directMountOverridesCygdrivePrefix(parts, ctx, consumed)) continue;
		const rest = parts.slice(prefixLength + 1);
		const globIndex = rest.findIndex(part => hasGlobPattern(part));
		if (globIndex !== -1) {
			const baseParts = rest.slice(0, globIndex);
			const base = ctx.pathApi.resolve(`${drive.toUpperCase()}:\\${baseParts.join("\\")}`);
			const hit = protectedHit(base, ctx);
			if (hit) return `the active POSIX drive prefix may redirect it to ${hit}`;
			continue;
		}
		const host = ctx.pathApi.resolve(`${drive.toUpperCase()}:\\${rest.join("\\")}`);
		const hit = protectedHit(host, ctx);
		if (hit) return `the active POSIX drive prefix may redirect it to ${hit}`;
	}
	return undefined;
}

function checkOperand(operand: Expansion, state: State, ctx: Context): string | undefined {
	if (ctx.linksMayChange) return "a preceding link operation may redirect the deletion";
	if (operand.text === undefined) return "its target cannot be worked out before the command runs";
	const prefixProblem = activeCygdrivePrefixProblem(operand.text, ctx);
	if (prefixProblem) return prefixProblem;
	const resolved = resolveWindowsPosixTarget(operand.text, ctx);
	if ("problem" in resolved) return resolved.problem;
	const text = resolved.host;
	if (ctx.windows && /^\/(?!\/)/u.test(text)) return "the shell's POSIX root cannot be mapped to a Windows drive";
	const absolute = ctx.pathApi.isAbsolute(text);
	if (!absolute && state.cwdUnknown) return `the directory "${operand.text}" is relative to is not known`;
	for (const cwd of absolute ? [ctx.pathApi.parse(ctx.pathApi.resolve(text)).root] : state.cwds) {
		const problem = operand.globbed
			? checkGlob(operand, cwd, state, ctx)
			: protectedHit(absolute ? text : `${cwd}${ctx.pathApi.sep}${text}`, ctx);
		if (problem) return problem;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

interface Simple {
	command: Command;
	previous: Simple | undefined;
}

function executable(program: string, ctx: Context): string {
	const base = ctx.pathApi.basename(program);
	return ctx.windows ? base.toLowerCase().replace(/\.exe$/u, "") : base;
}

interface ExecutableIdentity {
	base: string;
	pathQualified: boolean;
	unresolved: boolean;
	uncertain: boolean;
}

function executablePathQualified(program: string, ctx: Context): boolean {
	return /[\\/]/u.test(program) || (ctx.windows && /^[A-Za-z]:/u.test(program));
}

interface ExecutableCandidateList {
	candidates: string[];
	/** A cwd-dependent PATH entry was skipped because the working directory is unknown. */
	ambiguous: boolean;
}

function executableCandidates(
	program: string,
	state: State,
	ctx: Context,
	search: ExecutableSearch = "path",
): ExecutableCandidateList | undefined {
	const { pathApi } = ctx;
	if (executablePathQualified(program, ctx)) {
		if (pathApi.isAbsolute(program)) return { candidates: [program], ambiguous: false };
		if (state.cwdUnknown || state.cwds.length === 0) return undefined;
		return { candidates: state.cwds.map(cwd => pathApi.resolve(cwd, program)), ambiguous: false };
	}
	if (search === "default") {
		const directories = defaultStandardUtilityDirectories(ctx);
		if (!directories) return undefined;
		return { candidates: directories.map(directory => pathApi.join(directory, program)), ambiguous: false };
	}
	const pathValue = pathVariableValue(state);
	if (!pathValue.known || pathValue.text === undefined) return undefined;
	const directories: string[] = [];
	let ambiguous = false;
	for (const rawEntry of pathValue.text.split(ctx.windows ? ";" : ":")) {
		const entry = ctx.windows ? rawEntry.trim().replace(/^"|"$/gu, "") : rawEntry;
		if (!entry) {
			if (state.cwdUnknown || state.cwds.length === 0) {
				ambiguous = true;
				break;
			}
			directories.push(...state.cwds);
			continue;
		}
		if (pathApi.isAbsolute(entry)) {
			directories.push(entry);
			continue;
		}
		if (state.cwdUnknown || state.cwds.length === 0) {
			ambiguous = true;
			break;
		}
		for (const cwd of state.cwds) directories.push(pathApi.resolve(cwd, entry));
	}
	const candidates: string[] = [];
	if (ctx.windows) {
		const extensions = windowsPathExtensions();
		for (const directory of directories) {
			candidates.push(...windowsExecutableCandidatesInDirectory(program, directory, extensions));
		}
	} else {
		for (const directory of directories) candidates.push(pathApi.join(directory, program));
	}
	return { candidates, ambiguous };
}

/** Match Brush's `command -p` standard-utility search (confstr(_CS_PATH) or platform defaults). */
function defaultStandardUtilityDirectories(ctx: Context): string[] | undefined {
	if (ctx.windows) return undefined;
	if (ctx.linux) return ["/bin", "/usr/bin"];
	if (ctx.darwin) return ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
	return undefined;
}

/** Resolve an executable's symlink identity before destructive dispatch. */
function resolveExecutableIdentity(
	program: string,
	state: State,
	ctx: Context,
	search: ExecutableSearch = "path",
): ExecutableIdentity {
	const lexical = executable(program, ctx);
	const pathQualified = executablePathQualified(program, ctx);
	if (!pathQualified && SHELL_BUILTINS.has(lexical)) {
		return { base: lexical, pathQualified, unresolved: false, uncertain: false };
	}
	if (search === "default" && !pathQualified && defaultStandardUtilityDirectories(ctx) === undefined) {
		return { base: lexical, pathQualified, unresolved: true, uncertain: true };
	}
	if (!ctx.realpath) return { base: lexical, pathQualified, unresolved: false, uncertain: false };
	const candidateList = executableCandidates(program, state, ctx, search);
	if (!candidateList) return { base: lexical, pathQualified, unresolved: true, uncertain: true };
	for (const candidate of candidateList.candidates) {
		try {
			const stat = fs.statSync(candidate);
			if (!stat.isFile()) continue;
			if (!ctx.windows) {
				try {
					fs.accessSync(candidate, fs.constants.X_OK);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
						// Match the shell's PATH lookup: skip non-executable candidates.
						continue;
					}
					return { base: lexical, pathQualified, unresolved: true, uncertain: true };
				}
			}
			const real = fs.realpathSync(candidate);
			const resolvedBase = executable(real, ctx);
			// BusyBox exposes applets as symlinks to the busybox binary. Bash runs
			// the invoked applet name, not the symlink target, so preserve it for
			// dispatch instead of treating the command as an explicit busybox wrapper.
			const base = resolvedBase === "busybox" && lexical !== "busybox" ? lexical : resolvedBase;
			return { base, pathQualified, unresolved: false, uncertain: false };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") continue;
			return { base: lexical, pathQualified, unresolved: true, uncertain: true };
		}
	}
	if (candidateList.ambiguous) return { base: lexical, pathQualified, unresolved: true, uncertain: true };
	return { base: lexical, pathQualified, unresolved: true, uncertain: false };
}

const RECURSIVE_LONG_OPTION_CANDIDATES = Array.from({ length: "--recursive".length - 2 }, (_, index) =>
	"--recursive".slice(0, index + 3),
);
const FIND_DELETION_ACTION_WORDS = ["-delete", "-exec", "-execdir", "-ok", "-okdir"] as const;

function globPatternTokens(pattern: string): string[] {
	const tokens: string[] = [];
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index]!;
		if (char === "\\") {
			const next = pattern[index + 1];
			tokens.push(next === undefined ? "\\" : `\\${next}`);
			if (next !== undefined) index += 1;
			continue;
		}
		if (char === "[") {
			const close = pattern.indexOf("]", index + 2);
			if (close !== -1) {
				tokens.push(pattern.slice(index, close + 1));
				index = close;
				continue;
			}
		}
		tokens.push(char);
	}
	return tokens;
}

function shortOptionTransition(state: number, char: string): number | undefined {
	if (state === 0) return char === "-" ? 1 : undefined;
	if (state === 1) {
		if (char === "-") return undefined;
		return char === "r" || char === "R" ? 2 : 1;
	}
	if (state === 2) return char === "-" ? undefined : 2;
	return undefined;
}

/** Whether any filename matching `pattern` can be a short recursive rm option. */
function globCanMatchShortRecursiveOption(pattern: string, ctx: Context, ignoreCase: boolean): boolean {
	const representativeClasses = ["-", "r", "R", "a"];
	const otherCandidate = (() => {
		for (let code = 32; code < 127; code += 1) {
			const char = String.fromCharCode(code);
			if (!"-rR".includes(char)) return char;
		}
		return "a";
	})();
	const starClosure = (initial: Set<number>): Set<number> => {
		const reachable = new Set(initial);
		let changed = true;
		while (changed) {
			changed = false;
			for (const state of [...reachable]) {
				for (const representative of representativeClasses) {
					const next = shortOptionTransition(state, representative);
					if (next !== undefined && !reachable.has(next)) {
						reachable.add(next);
						changed = true;
					}
				}
			}
		}
		return reachable;
	};
	let states = new Set([0]);
	for (const token of globPatternTokens(pattern)) {
		if (token === "*") {
			states = starClosure(states);
		} else {
			const nextStates = new Set<number>();
			const matcher = globToRegExp(token, ctx, ignoreCase);
			const matchedCharacters: string[] = [];
			if (matcher.test("-")) matchedCharacters.push("-");
			if (matcher.test("r")) matchedCharacters.push("r");
			if (matcher.test("R")) matchedCharacters.push("R");
			let matchesOther = false;
			for (let code = 32; code < 127; code += 1) {
				const char = String.fromCharCode(code);
				if (char === "-" || char === "r" || char === "R") continue;
				if (matcher.test(char)) {
					matchesOther = true;
					break;
				}
			}
			if (matchesOther) matchedCharacters.push(otherCandidate);
			for (const state of states) {
				for (const character of matchedCharacters) {
					const next = shortOptionTransition(state, character);
					if (next !== undefined) nextStates.add(next);
				}
			}
			states = nextStates;
		}
		if (states.size === 0) return false;
	}
	return states.has(2);
}

function expansionCouldBeRecursiveRmOption(expansion: Expansion, state: State, ctx: Context): boolean {
	if (!expansion.globbed || expansion.text === undefined) return false;
	const ignoreCase = state.globOptions.nocaseglob;
	const longMatcher = globToRegExp(expansion.glob, ctx, ignoreCase);
	if (RECURSIVE_LONG_OPTION_CANDIDATES.some(candidate => longMatcher.test(candidate))) return true;
	return globCanMatchShortRecursiveOption(expansion.glob, ctx, ignoreCase);
}

function expansionCouldBeFindDeletionAction(expansion: Expansion, state: State, ctx: Context): boolean {
	if (!expansion.globbed || expansion.text === undefined) return false;
	const matcher = globToRegExp(expansion.glob, ctx, state.globOptions.nocaseglob);
	return FIND_DELETION_ACTION_WORDS.some(action => matcher.test(action));
}

function argumentsMayRequestRecursiveDeletion(args: Word[], state: State, ctx: Context): boolean {
	for (const arg of args) {
		const expansions = expandWord(arg, state, ctx);
		if (expansions.length !== 1) return true;
		const expansion = expansions[0]!;
		const text = expansion.text;
		if (text === undefined) return true;
		if (expansionCouldBeRecursiveRmOption(expansion, state, ctx)) return true;
		if (expansionCouldBeFindDeletionAction(expansion, state, ctx)) return true;
		if (text === "-delete") return true;
		if (text.startsWith("--") && text.length > 2 && "--recursive".startsWith(text)) return true;
		if (text.startsWith("-") && !text.startsWith("--") && /[rR]/u.test(text.slice(1))) return true;
	}
	return false;
}

function unverifiedExecutableAlias(identity: ExecutableIdentity, args: Word[], state: State, ctx: Context): boolean {
	if (!identity.unresolved) return false;
	if (!argumentsMayRequestRecursiveDeletion(args, state, ctx)) return false;
	return identity.uncertain || identity.pathQualified || ctx.linksMayChange;
}

/** A command word with an unquoted glob is expanded by the shell before dispatch. */
function commandWordGlobbed(word: Word | undefined, state: State, ctx: Context): boolean {
	return word ? expandWord(word, state, ctx).some(expansion => expansion.globbed) : false;
}

function refusal(problem: string): string {
	return `Blocked: recursive deletion refused because ${problem}. Write the path out, or delete a specific subdirectory instead.`;
}

function commandAnalysisLimit(): string {
	return refusal(`the analysis limit of ${MAX_COMMAND_VISITS} command visits was exceeded`);
}

function cwdAnalysisLimit(): string {
	return refusal(`the analysis limit of ${MAX_UNIQUE_CWDS} unique working directories was exceeded`);
}

function chargeCommandVisit(ctx: Context): string | undefined {
	if (ctx.analysis.commandVisits >= MAX_COMMAND_VISITS) return commandAnalysisLimit();
	ctx.analysis.commandVisits += 1;
	return undefined;
}

function recordCwd(ctx: Context, cwd: string): string | undefined {
	const seen = ctx.analysis.seenCwds;
	if (seen.has(cwd)) return undefined;
	if (seen.size >= MAX_UNIQUE_CWDS) return cwdAnalysisLimit();
	seen.add(cwd);
	return undefined;
}

function parseXargsOptions(
	args: Word[],
	state: State,
	ctx: Context,
): {
	index: number;
	replacement?: { kind: "I" | "J"; text: string | undefined };
	inputModeUnchecked: boolean;
	error?: string;
} {
	let index = 0;
	let replacement: { kind: "I" | "J"; text: string | undefined } | undefined;
	let inputModeUnchecked = false;
	const consumeOperand = (attached: string): string | undefined => {
		if (attached !== "") return attached;
		if (index >= args.length) return undefined;
		return textOf(args[index++]!, state, ctx);
	};
	while (index < args.length) {
		const text = textOf(args[index]!, state, ctx);
		if (text === undefined) return { index, inputModeUnchecked, error: "xargs arguments cannot be checked" };
		if (!text.startsWith("-") || text === "-") break;
		if (text === "--") {
			index += 1;
			break;
		}
		if (text.startsWith("--")) {
			index += 1;
			const equals = text.indexOf("=");
			const name = equals === -1 ? text : text.slice(0, equals);
			const attached = equals === -1 ? "" : text.slice(equals + 1);
			if (
				[
					"--null",
					"--no-run-if-empty",
					"--verbose",
					"--exit",
					"--interactive",
					"--show-limits",
					"--help",
					"--version",
				].includes(name)
			) {
				if (name === "--null") inputModeUnchecked = true;
				continue;
			}
			if (
				[
					"--arg-file",
					"--delimiter",
					"--max-args",
					"--max-chars",
					"--max-lines",
					"--max-procs",
					"--process-slot-var",
				].includes(name)
			) {
				if (name === "--arg-file" || name === "--delimiter") inputModeUnchecked = true;
				consumeOperand(attached);
				continue;
			}
			if (name === "--replace") {
				inputModeUnchecked = true;
				replacement = { kind: "I", text: attached !== "" ? attached : undefined };
				continue;
			}
			if (name === "--eof") continue;
			return { index, inputModeUnchecked, error: "xargs options cannot be checked" };
		}
		index += 1;
		for (let pos = 1; pos < text.length; pos += 1) {
			const flag = text[pos]!;
			if ("adEIJLnPs".includes(flag)) {
				const attached = text.slice(pos + 1);
				const operand = consumeOperand(attached);
				if (flag === "a" || flag === "d" || flag === "I") inputModeUnchecked = true;
				if (flag === "I" || flag === "J") replacement = { kind: flag, text: operand };
				break;
			}
			if (flag === "0") {
				inputModeUnchecked = true;
				continue;
			}
			if (flag === "i") {
				inputModeUnchecked = true;
				const attached = text.slice(pos + 1);
				replacement = { kind: "I", text: attached !== "" ? attached : undefined };
				break;
			}
			if ("lprtx".includes(flag)) {
				if (flag === "l" && text.slice(pos + 1) !== "") break;
				continue;
			}
			return { index, inputModeUnchecked, error: "xargs options cannot be checked" };
		}
	}
	return { index, replacement, inputModeUnchecked };
}

function substituteXargsArg(expansion: Expansion, replacement: string, value: string, ctx: Context): Expansion {
	if (expansion.text === undefined) return expansion;
	function substitute(source: string, insert: string): string {
		const parts = source.split(replacement);
		chargeExpansion(ctx, source.length + (parts.length - 1) * (insert.length - replacement.length));
		return parts.join(insert);
	}
	const text = substitute(expansion.text, value);
	if (!expansion.globbed) return { ...expansion, text, script: text };
	const escaped = value.replace(GLOB_CHARS, "\\$&");
	return {
		...expansion,
		text,
		glob: substitute(expansion.glob, escaped),
		script: text,
	};
}

function stdinXargsItems(simple: Simple, state: State, ctx: Context): Expansion[] | undefined {
	const output = stdinScripts(simple, state, ctx);
	if (!output) return undefined;
	const items: Expansion[] = [];
	for (const script of output) {
		if (script.includes(UNKNOWN) || /['"\\]/u.test(script)) return undefined;
		for (const line of script.split(/\r?\n/u)) {
			if (line === "") continue;
			if (/^\s|\s$/u.test(line)) return undefined;
			items.push(literal(line));
		}
	}
	return items;
}

function xargsLiteralWord(expansion: Expansion): Word | undefined {
	if (expansion.globbed || expansion.text === undefined || expansion.text.includes(UNKNOWN)) return undefined;
	return { parts: [{ kind: "text", text: expansion.text, quoted: true }] };
}

function rmOptionsEnded(expansions: Expansion[]): boolean {
	for (const expansion of expansions) {
		if (expansion.text === "--") return true;
		if (expansion.text === undefined) return false;
	}
	return false;
}

function recursiveRmOperands(args: Word[], state: State, ctx: Context): Expansion[] | undefined {
	return recursiveRmOperandsFromExpansions(
		args.flatMap(arg => expandWord(arg, state, ctx)),
		state,
		ctx,
	);
}

function recursiveRmOperandsFromExpansions(
	expansions: Expansion[],
	state: State,
	ctx: Context,
): Expansion[] | undefined {
	let recursive = false;
	const operands: Expansion[] = [];
	const potentialOptions: Expansion[] = [];
	let optionsEnded = false;
	for (const expansion of expansions) {
		const text = expansion.text;
		if (!optionsEnded && expansionCouldBeRecursiveRmOption(expansion, state, ctx)) {
			potentialOptions.push(expansion);
			continue;
		}
		if (!optionsEnded && text === undefined) return [unknown()];
		if (!optionsEnded && text === "--") optionsEnded = true;
		else if (!optionsEnded && text?.startsWith("--") && text.length > 2) {
			if ("--recursive".startsWith(text)) recursive = true;
		} else if (!optionsEnded && text?.startsWith("-") && text.length > 1) {
			if (/[rR]/u.test(text.slice(1))) recursive = true;
		} else operands.push(expansion);
	}
	if (potentialOptions.length > 0) {
		// A glob that could name an option is only an unknown when it could be
		// what makes the command recursive. With an explicit -r/-R the glob is
		// just deleting entries under the same directory, so check it as an operand.
		if (!recursive) return [unknown()];
		operands.push(...potentialOptions);
	}
	return recursive ? operands : undefined;
}

/** Check fixed action operands as well as the traversal supplying `{}`. */
function findDeleteOperands(
	args: Word[],
	state: State,
	ctx: Context,
	depth = 0,
	runtimeState: State = state,
): Expansion[] | undefined {
	if (depth > MAX_DEPTH) return [unknown()];
	const expansions = args.map(arg => expandWord(arg, state, ctx));
	const texts = expansions.map(options => (options.length === 1 ? options[0]!.text : undefined));
	// Unknown argv can introduce an action or change the traversal roots.
	if (texts.includes(undefined)) return [unknown()];
	for (const options of expansions) {
		if (expansionCouldBeFindDeletionAction(options[0]!, state, ctx)) return [unknown()];
	}
	let deletes = texts.includes("-delete");
	const fixed: Expansion[] = [];
	const addOperands = (operands: Expansion[], changesDirectory: boolean): boolean => {
		for (const operand of operands) {
			const { text } = operand;
			if (text === "{}") continue;
			if (!text || text.includes("{}") || (changesDirectory && !ctx.pathApi.isAbsolute(text))) return false;
			fixed.push(operand);
		}
		return true;
	};
	for (let index = 0; index < texts.length; index += 1) {
		if (!["-exec", "-execdir", "-ok", "-okdir"].includes(texts[index] ?? "")) continue;
		const changesDirectory = texts[index]!.endsWith("dir");
		let end = index + 1;
		while (end < texts.length && texts[end] !== ";" && !(texts[end] === "+" && texts[end - 1] === "{}")) end += 1;
		const action = unwrapWords(args.slice(index + 1, end), state, ctx);
		index = end;
		if (action.splitString || action.chdirs.length) return [unknown()];
		const [program, ...rest] = action.words;
		const name = textOf(program, state, ctx);
		if (name === undefined || commandWordGlobbed(program, state, ctx) || name === "{}") return [unknown()];
		const actionState = overlayStateDelta(runtimeState, action.child, state);
		const identity = resolveExecutableIdentity(name, actionState, ctx);
		const actionBase = identity.base;
		if (SHELLS.has(actionBase)) return [unknown()];
		if (actionBase !== "rm" && actionBase !== "find" && unverifiedExecutableAlias(identity, rest, state, ctx)) {
			return [unknown()];
		}
		if (actionBase === "rm") {
			const operands = recursiveRmOperands(rest, action.child, ctx);
			if (!operands) continue;
			deletes = true;
			if (!addOperands(operands, changesDirectory)) return [unknown()];
			continue;
		}
		if (actionBase === "find") {
			const operands = findDeleteOperands(rest, action.child, ctx, depth + 1, actionState);
			if (!operands) continue;
			deletes = true;
			if (!addOperands(operands, changesDirectory)) return [unknown()];
			continue;
		}
		if (actionBase === "xargs") {
			const parsed = parseXargsOptions(rest, action.child, ctx);
			if (parsed.error) return [unknown()];
			const inner = unwrapWords(rest.slice(parsed.index), action.child, ctx);
			if (inner.error || inner.splitString || inner.chdirs.length) return [unknown()];
			const [innerName] = inner.words;
			if (!innerName) continue;
			if (commandWordGlobbed(innerName, action.child, ctx)) return [unknown()];
			const innerText = textOf(innerName, action.child, ctx);
			if (innerText === undefined) return [unknown()];
			const innerState = overlayStateDelta(actionState, inner.child, action.child);
			const innerBase = resolveExecutableIdentity(innerText, innerState, ctx).base;
			if (innerBase === "rm" || innerBase === "find" || innerBase === "xargs" || SHELLS.has(innerBase)) {
				return [unknown()];
			}
		}
	}
	return deletes ? [...fixed, ...startPaths(args, state, ctx)] : undefined;
}

function findDeletionActionPrograms(
	args: Word[],
	state: State,
	baseState: State,
	ctx: Context,
): { program: string; state: State }[] {
	const texts = args.map(arg => textOf(arg, state, ctx));
	const programs: { program: string; state: State }[] = [];
	for (let index = 0; index < texts.length; index += 1) {
		if (!["-exec", "-execdir", "-ok", "-okdir"].includes(texts[index] ?? "")) continue;
		let end = index + 1;
		while (end < texts.length && texts[end] !== ";" && !(texts[end] === "+" && texts[end - 1] === "{}")) end += 1;
		const action = unwrapWords(args.slice(index + 1, end), state, ctx);
		index = end;
		if (action.splitString || action.chdirs.length) continue;
		const [program] = action.words;
		const name = program ? textOf(program, state, ctx) : undefined;
		const actionState = overlayStateDelta(baseState, action.child, state);
		if (name && resolveExecutableIdentity(name, actionState, ctx).base === "rm") {
			programs.push({ program: name, state: actionState });
		}
	}
	return programs;
}

function findActionsMayChangeLinks(args: Word[], state: State, baseState: State, ctx: Context): boolean {
	const texts = args.map(arg => textOf(arg, state, ctx));
	if (texts.includes(undefined)) return true;
	for (let index = 0; index < texts.length; index += 1) {
		if (!["-exec", "-execdir", "-ok", "-okdir"].includes(texts[index] ?? "")) continue;
		let end = index + 1;
		while (end < texts.length && texts[end] !== ";" && !(texts[end] === "+" && texts[end - 1] === "{}")) end += 1;
		const action = unwrapWords(args.slice(index + 1, end), state, ctx);
		index = end;
		if (action.error || action.splitString || action.chdirs.length) return true;
		const [program, ...rest] = action.words;
		const name = program ? textOf(program, state, ctx) : undefined;
		if (!name || commandWordGlobbed(program, state, ctx)) return true;
		const actionState = overlayStateDelta(baseState, action.child, state);
		const base = resolveExecutableIdentity(name, actionState, ctx).base;
		if (SHELLS.has(base)) return true;
		if (base === "find" && findActionsMayChangeLinks(rest, action.child, actionState, ctx)) return true;
		if (commandMayChangeLinks(base, rest, actionState, ctx)) return true;
	}
	return false;
}

function startPaths(args: Word[], state: State, ctx: Context): Expansion[] {
	// Unlike rm, find may dereference the final link or read entirely external roots.
	if (args.some(arg => ["-L", "-H", "-follow", "-files0-from"].includes(textOf(arg, state, ctx) ?? ""))) {
		return [unknown()];
	}
	const starts: Expansion[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const text = textOf(args[index], state, ctx);
		if (text === "-P" || text === "--" || /^-O[0-3]$/u.test(text ?? "")) continue;
		if (text === "-O" && /^[0-3]$/u.test(textOf(args[index + 1], state, ctx) ?? "")) {
			index += 1;
			continue;
		}
		if (text?.startsWith("-O")) return [unknown()];
		if (text !== undefined && OPTIONS_WITH_ARGUMENT.find!.has(text)) {
			index += 1;
			continue;
		}
		if (text !== undefined && (text.startsWith("-") || text === "(" || text === "!")) {
			if (!starts.length && !["-delete", "-exec", "-execdir", "-ok", "-okdir"].includes(text)) return [unknown()];
			break;
		}
		starts.push(...expandWord(args[index]!, state, ctx));
	}
	return starts.length > 0 ? starts : [literal(".")];
}

function unescapeMountInfoPath(value: string): string {
	return value.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

function loadLinuxMountPoints(): string[] | undefined {
	try {
		const content = fs.readFileSync("/proc/self/mountinfo", "utf8");
		const points: string[] = [];
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			const fields = line.trim().split(/\s+/u);
			if (fields.length < 6) return undefined;
			points.push(unescapeMountInfoPath(fields[4]!));
		}
		return points;
	} catch {
		return undefined;
	}
}

function pathContainsMount(root: string, mountPoint: string): boolean {
	const normalizedRoot = root === "/" ? "/" : root.replace(/\/+$/u, "");
	const normalizedMount = mountPoint === "/" ? "/" : mountPoint.replace(/\/+$/u, "");
	if (normalizedRoot === "/") return normalizedMount.startsWith("/");
	return normalizedMount === normalizedRoot || normalizedMount.startsWith(`${normalizedRoot}/`);
}

function checkLinuxRmMountTraversal(operands: Expansion[], state: State, ctx: Context): string | undefined {
	if (!ctx.linux) return undefined;
	if (!ctx.realpath && ctx.linuxMountPoints === undefined) return undefined;
	const mountPoints = ctx.linuxMountPoints ?? loadLinuxMountPoints();
	if (!mountPoints) return "the recursive deletion's mount topology cannot be checked";
	for (const operand of operands) {
		const text = operand.text;
		if (text === undefined) return "the recursive deletion's mount topology cannot be checked";
		let targetText = text;
		if (operand.globbed) {
			const parent = ctx.pathApi.dirname(targetText);
			if (hasGlobPattern(parent, true)) return "the recursive deletion's mount topology cannot be checked";
			targetText = parent;
		}
		const absolute = ctx.pathApi.isAbsolute(targetText);
		if (!absolute && state.cwdUnknown) return "the recursive deletion's mount topology cannot be checked";
		const targets = absolute ? [targetText] : state.cwds.map(cwd => ctx.pathApi.resolve(cwd, targetText));
		for (const target of targets) {
			for (const form of canonical(ctx.pathApi.resolve(target), ctx)) {
				for (const mountPoint of mountPoints) {
					if (!pathContainsMount(form, mountPoint)) continue;
					const hit = protectedHit(mountPoint, ctx);
					if (hit) return `the recursive deletion crosses a mounted alias: ${hit}`;
				}
			}
		}
	}
	return undefined;
}

function checkLinuxFindMountTraversal(starts: Expansion[], state: State, ctx: Context): string | undefined {
	if (!ctx.linux) return undefined;
	if (!ctx.realpath && ctx.linuxMountPoints === undefined) return undefined;
	const mountPoints = ctx.linuxMountPoints ?? loadLinuxMountPoints();
	if (!mountPoints) return "the find traversal's mount topology cannot be checked";
	for (const start of starts) {
		const startText = start.text;
		if (startText === undefined) continue;
		if (start.globbed) return "the find traversal's mount topology cannot be checked";
		const absolute = ctx.pathApi.isAbsolute(startText);
		if (!absolute && state.cwdUnknown) continue;
		const targets = absolute ? [startText] : state.cwds.map(cwd => ctx.pathApi.resolve(cwd, startText));
		for (const target of targets) {
			for (const form of canonical(ctx.pathApi.resolve(target), ctx)) {
				for (const mountPoint of mountPoints) {
					if (!pathContainsMount(form, mountPoint)) continue;
					const hit = protectedHit(mountPoint, ctx);
					if (hit) return `the find traversal crosses a mounted alias: ${hit}`;
				}
			}
		}
	}
	return undefined;
}

function checkFindDeletion(
	args: Word[],
	state: State,
	runtimeProgram: string | undefined,
	runtimeState: State,
	ctx: Context,
): string | undefined {
	const operands = findDeleteOperands(args, state, ctx, 0, runtimeState);
	if (findActionsMayChangeLinks(args, state, runtimeState, ctx)) ctx.linksMayChange = true;
	if (!operands) return undefined;
	const runtimeCheck = checkWindowsRuntimeForOperands(runtimeProgram, operands, runtimeState, ctx);
	if (runtimeCheck.problem) return refusal(runtimeCheck.problem);
	let effectiveCtx = runtimeCheck.context;
	for (const action of findDeletionActionPrograms(args, state, runtimeState, ctx)) {
		const actionCheck = checkWindowsRuntimeForOperands(action.program, operands, action.state, ctx);
		if (actionCheck.problem) return refusal(actionCheck.problem);
		const mismatch = mergeWindowsRuntimeContexts(effectiveCtx, actionCheck.context);
		if (mismatch) return refusal(mismatch);
		effectiveCtx = actionCheck.context;
	}
	const mountProblem = checkLinuxFindMountTraversal(startPaths(args, state, ctx), state, effectiveCtx);
	if (mountProblem) return refusal(mountProblem);
	return checkOperands(operands, state, effectiveCtx);
}

function stdinRedirect(command: Command): Redirect | undefined {
	return command.redirects.findLast(redirect => STDIN_REDIRECTS.has(redirect.op));
}

/** The program and arguments of the command piped into this one, if any. */
function producer(simple: Simple, state: State, ctx: Context): { base: string; args: Word[] } | undefined {
	const previous = simple.previous?.command;
	if (previous?.next !== "|") return undefined;
	const [name, ...args] = unwrapWords(previous.words, state, ctx).words;
	const program = textOf(name, state, ctx);
	return program === undefined ? undefined : { base: executable(program, ctx), args };
}

/** Words a command reads on standard input, when the guard can see them. */
function stdinWords(simple: Simple, state: State, ctx: Context): Expansion[] | undefined {
	// Traversal roots do not describe find/fd stdout, even for a simple walk:
	// filenames can contain xargs separators and actions can emit arbitrary text.
	// xargs parses emitted text, not the producer's shell words. Refuse quoting
	// and escaping rather than guessing where those item boundaries fall.
	const output = stdinScripts(simple, state, ctx);
	if (!output || output.some(text => text.includes(UNKNOWN) || /['"\\]/u.test(text))) return undefined;
	return output.flatMap(text =>
		text
			.split(/[ \t\n]+/u)
			.filter(Boolean)
			.map(literal),
	);
}

/** Script text a shell reading standard input would run, when the guard can see it. */
function stdinScripts(simple: Simple, state: State, ctx: Context): string[] | undefined {
	for (let stage: Simple | undefined = simple; stage; stage = stage.previous) {
		const input = stdinRedirect(stage.command);
		if (input?.target) return expandWord(input.target, state, ctx).map(expansion => expansion.script);
		const source = producer(stage, state, ctx);
		if (source?.base === "cat" && !source.args.length && !stage.previous?.command.redirects.length) continue;
		if (source?.base !== "echo" && source?.base !== "printf") return undefined;
		const words = source.args.map(arg => expandWord(arg, state, ctx));
		if (words.some(values => values.length !== 1 || values[0]?.globbed || values[0]?.text === undefined)) {
			return undefined;
		}
		const args = words.map(values => values[0]!.text!);
		if (source.base === "printf") {
			const [format, ...values] = args;
			if (format === "%s" || format === "%s\\n") return [values.join(format === "%s" ? "" : "\n")];
			if (!format || /[%\\]/u.test(format)) return undefined;
			return [format];
		}
		if (args[0]?.startsWith("-") || args.some(arg => arg.includes("\\"))) return undefined;
		return [args.join(" ")];
	}
	return undefined;
}

function accountHomeForUser(user: string | undefined, ctx: Context): string | undefined {
	const target = user ?? "root";
	if (ctx.windows) return undefined;
	try {
		const info = os.userInfo();
		if (target === info.username || target === String(info.uid)) return ctx.accountHome;
	} catch {
		// Fall through to the local account database.
	}
	for (const passwdPath of ["/etc/passwd", "/private/etc/passwd"]) {
		try {
			const content = fs.readFileSync(passwdPath, "utf8");
			for (const line of content.split(/\r?\n/u)) {
				const fields = line.split(":");
				if (fields.length < 6) continue;
				const [name, , uid, , , home] = fields;
				const byUid = /^#?\d+$/u.test(target) && uid === target.replace(/^#/u, "");
				if (name !== target && !byUid) continue;
				return home && ctx.pathApi.isAbsolute(home) ? ctx.pathApi.resolve(home) : undefined;
			}
		} catch {
			// Try the next account database path.
		}
	}
	return undefined;
}

/** Keep command-local assignments separate from the shell expanding argv. */
function unwrapWords(words: Word[], state: State, ctx: Context): UnwrappedWords {
	const chdirs: (string | undefined)[] = [];
	let child = state;
	let wrapped = false;
	let unmodeledScope: string | undefined;
	let executableSearch: ExecutableSearch = "path";
	let index = 0;
	while (index < words.length) {
		const word = words[index]!;
		const assignment = assignmentOf(word);
		const text = textOf(word, state, ctx);
		if (!wrapped && assignment) {
			if (child === state) child = cloneState(state);
			assign(assignment, child, ctx);
			index += 1;
			continue;
		}
		// env and sudo receive already-expanded arguments, including quoted
		// assignments. Earlier operands do not affect expansion of later ones.
		if (wrapped && (assignment || text?.includes("="))) {
			if (child === state) child = cloneState(state);
			const rawKey = text?.split("=", 1)[0] ?? assignment!.name;
			const key = canonicalEnvironmentKey(rawKey, ctx);
			child.vars.set(key, [text === undefined ? unknown() : literal(text.slice(rawKey.length + 1))]);
			index += 1;
			continue;
		}
		if (text !== undefined && KEYWORDS.has(text)) {
			index += 1;
			continue;
		}
		const identity: ExecutableIdentity | undefined =
			text === undefined ? undefined : resolveExecutableIdentity(text, state, ctx, executableSearch);
		if (!identity) break;
		const name: string = identity.base;
		if (!WRAPPERS.has(name)) break;
		// Wrapper option parsing must not consume an executable resolved against
		// the wrong directory. Earlier -C operands are applied after unwrapping.
		if ((state.cwdUnknown || chdirs.length > 0) && identity.pathQualified && text && !ctx.pathApi.isAbsolute(text)) {
			return { words: [], chdirs, child, error: "a relative executable cannot be verified before unwrapping" };
		}
		// Without a verified wrapper identity, do not trust its option parsing.
		if (executableSearch === "default" && identity.unresolved && identity.uncertain) break;
		// sudo -H, login mode or site policy can replace HOME for the child.
		// The invoking shell still expands sudo's own argv against its original HOME.
		if (name === "sudo") {
			if (child === state) child = cloneState(state);
			child.vars.set("HOME", [unknown()]);
		}
		let sudoLogin = false;
		let sudoUser: string | undefined;
		let sudoChdir = false;
		wrapped = true;
		index += 1;
		const withArgument = OPTIONS_WITH_ARGUMENT[name];
		let commandUseDefaultPath = false;
		let commandQueryOnly = false;
		while (index < words.length) {
			const option = textOf(words[index], state, ctx);
			if (option === undefined || !option.startsWith("-") || option === "-") break;
			index += 1;
			if (option === "--") break;
			if (name === "command") {
				if (option.startsWith("--")) {
					if (option === "--help") commandQueryOnly = true;
					else return { words: [], chdirs, child, error: "command options cannot be checked" };
					continue;
				}
				for (let pos = 1; pos < option.length; pos += 1) {
					const flag = option[pos]!;
					if (flag === "p") commandUseDefaultPath = true;
					else if (flag === "v" || flag === "V") commandQueryOnly = true;
					else return { words: [], chdirs, child, error: "command options cannot be checked" };
				}
				continue;
			}
			if (name === "sudo") {
				const invalid = () => ({ words: [], chdirs, child, error: "sudo options cannot be checked" });
				const operand = (): string | undefined => {
					if (index >= words.length) return undefined;
					const value = textOf(words[index], state, ctx);
					if (value === undefined) return undefined;
					index += 1;
					return value;
				};
				if (option.startsWith("--")) {
					const equals = option.indexOf("=");
					const optionName = equals === -1 ? option : option.slice(0, equals);
					const attached = equals === -1 ? undefined : option.slice(equals + 1);
					if (SUDO_LONG_FLAGS.has(optionName)) {
						if (attached !== undefined && optionName !== "--preserve-env") return invalid();
						if (optionName === "--login") sudoLogin = true;
						continue;
					}
					if (SUDO_LONG_WITH_ARGUMENT.has(optionName)) {
						const value = attached !== undefined ? attached : operand();
						if (value === undefined || value === "") return invalid();
						if (optionName === "--user") sudoUser = value;
						if (optionName === "--chdir") {
							sudoChdir = true;
							chdirs.push(value.startsWith("~") ? undefined : value);
						}
						continue;
					}
					return invalid();
				}
				const flags = option.slice(1);
				if (flags.length === 0) return invalid();
				for (let pos = 0; pos < flags.length; pos += 1) {
					const flag = flags[pos]!;
					if (flag === "i") {
						sudoLogin = true;
						continue;
					}
					if (SUDO_SHORT_FLAGS.has(flag)) continue;
					if (!SUDO_SHORT_WITH_ARGUMENT.has(flag)) return invalid();
					const attached = flags.slice(pos + 1);
					const value = attached !== "" ? attached : operand();
					if (value === undefined || value === "") return invalid();
					if (flag === "u") sudoUser = value;
					if (flag === "D") {
						sudoChdir = true;
						chdirs.push(value.startsWith("~") ? undefined : value);
					}
					break;
				}
				continue;
			}
			if (name === "time") {
				if (/^(?:-[apqvV]*[fo]|--format|--output)$/u.test(option)) index += 1;
				else if (
					!/^(?:-[apqvV]+|-[apqvV]*[fo].+|--(?:format|output)=.*|--(?:append|portability|quiet|verbose|version|help))$/u.test(
						option,
					)
				) {
					return { words: [], chdirs, child, error: "time options cannot be checked" };
				}
				continue;
			}
			if (name === "timeout") {
				const invalid = () => ({ words: [], chdirs, child, error: "timeout options cannot be checked" });
				if (option.startsWith("--")) {
					const equals = option.indexOf("=");
					const optionName = equals === -1 ? option : option.slice(0, equals);
					const attached = equals === -1 ? "" : option.slice(equals + 1);
					if (["--foreground", "--preserve-status", "--verbose", "--help", "--version"].includes(optionName)) {
						if (equals !== -1) return invalid();
						continue;
					}
					if (optionName === "--kill-after" || optionName === "--signal") {
						if (equals !== -1) {
							if (attached === "") return invalid();
							continue;
						}
						if (index >= words.length || textOf(words[index]!, state, ctx) === undefined) return invalid();
						index += 1;
						continue;
					}
					return invalid();
				}
				for (let pos = 1; pos < option.length; pos += 1) {
					const flag = option[pos]!;
					if (flag === "f" || flag === "p" || flag === "v") continue;
					if (flag === "k" || flag === "s") {
						const rest = option.slice(pos + 1);
						if (rest === "") {
							if (index >= words.length || textOf(words[index]!, state, ctx) === undefined) return invalid();
							index += 1;
						}
						break;
					}
					return invalid();
				}
				continue;
			}
			if (name === "env") {
				const invalid = () => ({ words: [], chdirs, child, error: "env options cannot be checked" });
				const operand = (): string | undefined => {
					if (index >= words.length) return undefined;
					const value = textOf(words[index], state, ctx);
					if (value === undefined) return undefined;
					index += 1;
					return value;
				};
				const unset = (variable: string | undefined): boolean => {
					if (!variable || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(variable)) return false;
					if (child === state) child = cloneState(state);
					child.vars.set(canonicalEnvironmentKey(variable, ctx), null);
					return true;
				};
				const clearEnvironment = () => {
					if (child === state) child = cloneState(state);
					for (const key of new Set([...child.vars.keys(), ...Object.keys(child.env)])) {
						child.vars.set(canonicalEnvironmentKey(key, ctx), null);
					}
				};
				if (option.startsWith("--")) {
					const equals = option.indexOf("=");
					const optionName = equals === -1 ? option : option.slice(0, equals);
					const attached = equals === -1 ? undefined : option.slice(equals + 1);
					const optionValue = () => (attached !== undefined ? attached : operand());
					if (
						optionName === "--ignore-environment" ||
						optionName === "--null" ||
						optionName === "--debug" ||
						optionName === "--list-signal-handling" ||
						optionName === "--help" ||
						optionName === "--version"
					) {
						if (attached !== undefined) return invalid();
						if (optionName === "--ignore-environment") clearEnvironment();
						continue;
					}
					if (optionName === "--unset") {
						if (!unset(optionValue())) return invalid();
						continue;
					}
					if (optionName === "--chdir") {
						const dir = optionValue();
						if (dir === undefined || dir === "") return invalid();
						chdirs.push(dir);
						continue;
					}
					if (optionName === "--argv0") {
						if (optionValue() === undefined) return invalid();
						continue;
					}
					if (optionName === "--split-string") {
						const script = optionValue();
						if (script === undefined) return invalid();
						return {
							words: [],
							chdirs,
							child,
							splitString: { script, rest: words.slice(index) },
							unmodeledScope,
						};
					}
					if (
						optionName === "--block-signal" ||
						optionName === "--default-signal" ||
						optionName === "--ignore-signal"
					) {
						continue;
					}
					return invalid();
				}
				const flags = option.slice(1);
				for (let pos = 0; pos < flags.length; pos += 1) {
					const flag = flags[pos]!;
					if (flag === "i") {
						clearEnvironment();
						continue;
					}
					if (flag === "0" || flag === "v") continue;
					if (flag !== "u" && flag !== "C" && flag !== "S" && flag !== "a") return invalid();
					const attached = flags.slice(pos + 1);
					const flagValue = attached !== "" ? attached : operand();
					if (flagValue === undefined) return invalid();
					if (flag === "u") {
						if (!unset(flagValue)) return invalid();
					} else if (flag === "C") {
						if (flagValue === "") return invalid();
						chdirs.push(flagValue);
					} else if (flag === "S") {
						return {
							words: [],
							chdirs,
							child,
							splitString: { script: flagValue, rest: words.slice(index) },
							unmodeledScope,
						};
					}
					// env -a/--argv0 changes only the child's argv[0], not the executed command.
					break;
				}
				continue;
			}
			if (withArgument?.has(option)) index += 1;
		}
		// sudo -i/--login starts the command in the target user's home directory
		// through the target user's login shell, whose startup files are unmodeled.
		if (name === "sudo" && sudoLogin) {
			const home = sudoChdir ? undefined : accountHomeForUser(sudoUser, ctx);
			chdirs.push(home);
			unmodeledScope ??= "sudo login shell startup files can redefine deletion commands";
		}
		// `command -v`/`-V` only report the resolved path and run no command.
		if (name === "command" && commandQueryOnly) {
			return { words: [], chdirs, child, unmodeledScope, executableSearch: "path" };
		}
		// `command -p` resolves its target through the default standard-utility search.
		executableSearch = name === "command" && commandUseDefaultPath ? "default" : "path";
		// `timeout DURATION command ...`
		if (name === "timeout") index += 1;
	}
	return { words: words.slice(index), chdirs, child, unmodeledScope, executableSearch };
}

const ENV_SPLIT_ESCAPES: Record<string, string> = {
	n: "\n",
	t: "\t",
	r: "\r",
	f: "\f",
	v: "\v",
	"\\": "\\",
	'"': '"',
	"'": "'",
	"#": "#",
};

function splitStringVariable(name: string, state: State): { text: string } | { unknown: true } {
	const assigned = state.vars.get(name);
	if (assigned === null) return { text: "" };
	if (assigned !== undefined) {
		if (assigned.length !== 1 || assigned[0]!.text === undefined) return { unknown: true };
		return { text: assigned[0]!.text };
	}
	const value = state.env[name];
	return value === undefined ? { text: "" } : { text: value };
}

/**
 * Tokenize GNU `env -S` input. Unlike shell source, `env` splits its argument
 * itself: only its documented escapes and ${NAME} expansion apply, and the
 * resulting tokens are an argv rather than shell words.
 */
function splitEnvString(source: string, state: State, ctx: Context): string[] | string {
	const tokens: string[] = [];
	let token = "";
	let started = false;
	let quote: "single" | "double" | undefined;
	const finish = () => {
		if (started) {
			tokens.push(token);
			token = "";
			started = false;
		}
	};
	const append = (text: string) => {
		token += text;
		started = true;
	};
	let index = 0;
	while (index < source.length) {
		const char = source[index]!;
		if (char === UNKNOWN) return "the env -S split string cannot be checked";
		if (quote === "single") {
			if (char === "'") {
				quote = undefined;
				index += 1;
				continue;
			}
			append(char);
			index += 1;
			continue;
		}
		if (quote === "double") {
			if (char === '"') {
				quote = undefined;
				index += 1;
				continue;
			}
		} else {
			if (/\s/u.test(char)) {
				finish();
				index += 1;
				continue;
			}
			if (char === "'") {
				quote = "single";
				started = true;
				index += 1;
				continue;
			}
			if (char === '"') {
				quote = "double";
				started = true;
				index += 1;
				continue;
			}
			if (char === "#" && !started) {
				while (index < source.length && source[index] !== "\n") index += 1;
				continue;
			}
		}
		if (char === "\\") {
			const next = source[index + 1];
			if (next === undefined) return "an env -S escape is incomplete";
			if (next === "_") {
				finish();
				index += 2;
				continue;
			}
			if (next === "c") {
				index = source.length;
				break;
			}
			const escaped = ENV_SPLIT_ESCAPES[next];
			if (escaped === undefined) return `an env -S escape (\\${next}) cannot be interpreted`;
			append(escaped);
			index += 2;
			continue;
		}
		if (char === "$") {
			// biome-ignore lint/suspicious/noTemplateCurlyInString: literal shell variable expansion syntax under test
			if (source[index + 1] !== "{") return "env -S only supports ${NAME} expansion";
			const close = source.indexOf("}", index + 2);
			if (close === -1) return "an env -S variable expansion is not terminated";
			const name = source.slice(index + 2, close);
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return "an env -S variable expansion cannot be interpreted";
			const value = splitStringVariable(name, state);
			if ("unknown" in value) return "an env -S variable expansion cannot be checked";
			chargeExpansion(ctx, value.text.length);
			append(value.text);
			index = close + 1;
			continue;
		}
		append(char);
		index += 1;
	}
	if (quote) return "an env -S quote is not terminated";
	finish();
	return tokens;
}

function envSplitWord(text: string): Word {
	if (text === "~" || text.startsWith("~/")) {
		const rest = text.slice(1);
		return {
			parts: rest === "" ? [{ kind: "tilde" }] : [{ kind: "tilde" }, { kind: "text", text: rest, quoted: true }],
		};
	}
	return { parts: [{ kind: "text", text, quoted: false }] };
}

function envSplitRestWords(rest: Word[], state: State, ctx: Context): Word[] | undefined {
	const words: Word[] = [];
	for (const word of rest) {
		for (const expansion of expandWord(word, state, ctx)) {
			if (expansion.text === undefined || expansion.globbed) return undefined;
			words.push({ parts: [{ kind: "text", text: expansion.text, quoted: true }] });
		}
	}
	return words;
}

function hasActiveBashEnv(state: State): boolean {
	const assigned = state.vars.get("BASH_ENV");
	if (assigned === null) return false;
	if (assigned !== undefined) return assigned.some(value => value.text === undefined || value.text !== "");
	const value = state.env.BASH_ENV;
	return value !== undefined && value !== "";
}

type VariableValueInfo = { kind: "unset" } | { kind: "known"; text: string } | { kind: "unknown" };

function variableValueInfo(name: string, state: State): VariableValueInfo {
	if (state.vars.has(name)) {
		const value = state.vars.get(name);
		if (value === undefined || value === null) return { kind: "unset" };
		if (value.length === 1 && value[0]!.text !== undefined) return { kind: "known", text: value[0]!.text };
		return { kind: "unknown" };
	}
	const value = state.env[name];
	return value === undefined ? { kind: "unset" } : { kind: "known", text: value };
}

function shellOptionsXtrace(state: State): boolean | undefined {
	const options = variableValueInfo("SHELLOPTS", state);
	if (options.kind !== "known") return options.kind === "unknown" ? undefined : false;
	return options.text.split(":").includes("xtrace");
}

/** Extract executable command substitutions from an xtrace prompt value. */
function scanPromptHooks(text: string): { scripts: string[]; unknown: boolean } {
	const scripts: string[] = [];
	let unknown = false;
	let index = 0;
	while (index < text.length) {
		const char = text[index]!;
		if (char === "\\") {
			index += 2;
			continue;
		}
		if (char === "`") {
			let end = index + 1;
			let body = "";
			while (end < text.length && text[end] !== "`") {
				if (text[end] === "\\" && end + 1 < text.length) {
					body += "$`\\".includes(text[end + 1]!) ? text[end + 1] : `${text[end]}${text[end + 1]}`;
					end += 2;
				} else body += text[end++];
			}
			if (end >= text.length) {
				unknown = true;
				break;
			}
			scripts.push(body);
			index = end + 1;
			continue;
		}
		if (char === "$" && text[index + 1] === "(") {
			if (text[index + 2] === "(") {
				unknown = true;
				index += 2;
				continue;
			}
			const matched = matchParen(text, index + 1);
			if (!matched.complete) {
				unknown = true;
				break;
			}
			scripts.push(text.slice(index + 2, matched.end));
			index = matched.end + 1;
			continue;
		}
		if (char === "$" && text[index + 1] === "[") {
			unknown = true;
			index += 2;
			continue;
		}
		if (char === "$" && text[index + 1] === "{") {
			const close = text.indexOf("}", index + 2);
			if (close === -1) {
				unknown = true;
				break;
			}
			if (/@[pP]/u.test(text.slice(index + 2, close))) unknown = true;
		}
		index += 1;
	}
	return { scripts, unknown };
}

function checkXtracePrompt(state: State, ctx: Context, depth: number): string | undefined {
	if (state.xtrace === false) return undefined;
	const ps4 = variableValueInfo("PS4", state);
	if (ps4.kind === "unset") return undefined;
	if (ps4.kind === "unknown") return refusal("shell xtrace prompt hooks cannot be checked");
	const scanned = scanPromptHooks(ps4.text);
	if (scanned.unknown) return refusal("shell xtrace prompt hooks cannot be checked");
	if (scanned.scripts.length === 0) return undefined;
	const hookState = cloneState(state);
	hookState.xtrace = false;
	return checkNested(scanned.scripts, hookState, ctx, depth);
}

function applySetEffects(args: Word[], state: State, ctx: Context) {
	for (let index = 0; index < args.length; index += 1) {
		const text = textOf(args[index], state, ctx);
		if (text === undefined) {
			state.xtrace = undefined;
			state.physicalDirectory = undefined;
			return;
		}
		if (text === "--" || text === "-" || text === "+" || !/^[-+]/u.test(text)) return;
		const enable = text.startsWith("-");
		let flags = text.slice(1);
		if (!/^[A-Za-z]*$/u.test(flags)) {
			state.xtrace = undefined;
			state.physicalDirectory = undefined;
			return;
		}
		while (flags.length > 0) {
			const flag = flags[0]!;
			flags = flags.slice(1);
			if (flag === "x") {
				state.xtrace = enable;
				continue;
			}
			if (flag === "P") {
				state.physicalDirectory = enable;
				continue;
			}
			if (flag === "o") {
				let option: string | undefined;
				if (flags.length > 0) {
					option = flags;
					flags = "";
				} else if (index + 1 < args.length) {
					index += 1;
					option = textOf(args[index]!, state, ctx);
				}
				if (option === undefined) {
					state.xtrace = undefined;
					state.physicalDirectory = undefined;
					return;
				}
				if (option === "xtrace") state.xtrace = enable;
				else if (option === "physical") state.physicalDirectory = enable;
			}
		}
	}
}

/** Joins words into the script `eval` or `env -S` would run, once per expansion. */
function scriptsOf(words: Word[], state: State, ctx: Context): string[] {
	let scripts = [""];
	for (const word of words) {
		const expansions = expandWord(word, state, ctx);
		if (scripts.length * expansions.length > MAX_EXPANSIONS) return [UNKNOWN];
		scripts = scripts.flatMap(prefix =>
			expansions.map(expansion => {
				chargeExpansion(ctx, prefix.length + 1 + expansion.script.length);
				return `${prefix} ${expansion.script}`;
			}),
		);
	}
	return scripts;
}

function cloneTraps(traps: Map<string, string[]>): Map<string, string[]> {
	return new Map([...traps].map(([signal, handlers]) => [signal, [...handlers]]));
}

function mergeTraps(target: Map<string, string[]>, source: Map<string, string[]>): void {
	for (const [signal, handlers] of source) {
		const current = target.get(signal) ?? [];
		const merged = [...current];
		for (const handler of handlers) {
			if (!merged.includes(handler)) merged.push(handler);
		}
		target.set(signal, merged);
	}
}

function cloneState(state: State): State {
	return {
		vars: new Map(state.vars),
		env: state.env,
		cwds: [...state.cwds],
		pendingCwds: [...state.pendingCwds],
		pendingPwds: [...state.pendingPwds],
		cwdUnknown: state.cwdUnknown,
		globOptions: { ...state.globOptions },
		xtrace: state.xtrace,
		physicalDirectory: state.physicalDirectory,
		traps: cloneTraps(state.traps),
	};
}

/** Apply a wrapper's local variable changes onto an already-updated base state. */
function overlayStateDelta(base: State, overlay: State, original: State): State {
	if (overlay === original) return base;
	const result = cloneState(base);
	for (const [name, value] of overlay.vars) {
		if (value !== original.vars.get(name)) result.vars.set(name, value);
	}
	return result;
}

function checkNested(scripts: Iterable<string>, state: State, ctx: Context, depth: number): string | undefined {
	for (const script of scripts) {
		if (script.includes(UNKNOWN)) return refusal("generated shell code cannot be checked");
		const problem = checkScript(script, cloneState(state), ctx, depth + 1);
		if (problem) return problem;
	}
	return undefined;
}

/** `eval` runs in the current shell, so its state changes affect later commands. */
function checkInlineScripts(scripts: Iterable<string>, state: State, ctx: Context, depth: number): string | undefined {
	for (const script of scripts) {
		if (script.includes(UNKNOWN)) return refusal("generated shell code cannot be checked");
		const problem = checkScript(script, state, ctx, depth + 1);
		if (problem) return problem;
	}
	return undefined;
}

/** Propagate eval's effects back to the invoking shell without leaking prefix-only assignments. */
function propagateEvalState(target: State, before: State, after: State, scoped: ReadonlySet<string>) {
	for (const [name, value] of after.vars) {
		if (value === before.vars.get(name)) continue;
		target.vars.set(name, scoped.has(name) ? [unknown()] : value);
	}
	if (after.cwdUnknown && !before.cwdUnknown) target.cwdUnknown = true;
	if (
		after.cwds.length !== before.cwds.length ||
		after.cwds.some(cwd => !before.cwds.includes(cwd)) ||
		after.pendingCwds.length > 0
	) {
		target.cwds = [...new Set([...target.cwds, ...after.cwds])];
		if (after.cwdUnknown && target.cwds.length > 1) target.cwdUnknown = true;
	}
	mergeTraps(target.traps, after.traps);
	mergeGlobOptions(target, after);
	if (after.xtrace !== before.xtrace) target.xtrace = undefined;
	if (after.physicalDirectory !== before.physicalDirectory) target.physicalDirectory = undefined;
}

function checkOperands(operands: Expansion[] | undefined, state: State, ctx: Context): string | undefined {
	if (operands && ctx.unmodeledScope) return refusal(ctx.unmodeledScope);
	for (const operand of operands ?? []) {
		const problem = checkOperand(operand, state, ctx);
		if (problem) return refusal(problem);
	}
	const mountProblem = checkLinuxRmMountTraversal(operands ?? [], state, ctx);
	if (mountProblem) return refusal(mountProblem);
	return undefined;
}

const GIT_READ_ONLY = new Set([
	"status",
	"diff",
	"log",
	"show",
	"ls-files",
	"ls-tree",
	"ls-remote",
	"rev-parse",
	"rev-list",
	"describe",
	"blame",
	"grep",
	"cat-file",
	"show-ref",
	"for-each-ref",
	"merge-base",
	"name-rev",
	"shortlog",
	"version",
	"help",
	"check-ignore",
	"diff-files",
	"diff-index",
	"diff-tree",
	"check-ref-format",
	"count-objects",
	"fsck",
	"reflog",
]);
const PATH_MUTATING_COMMANDS = new Set([
	"tar",
	"unzip",
	"7z",
	"7za",
	"7zr",
	"bsdtar",
	"bsdcpio",
	"cpio",
	"pax",
	"cp",
	"rsync",
	"install",
	"ditto",
	"scp",
	"mount",
	"umount",
	"fusermount",
	"fusermount3",
	"pivot_root",
	"switch_root",
	"losetup",
	"unshare",
	"nsenter",
	"gunzip",
	"bunzip2",
	"xz",
]);
const GIT_OPTIONS_WITH_ARGUMENT = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
]);
const PACKAGE_INSTALL_SUBCOMMANDS = new Set([
	"install",
	"i",
	"add",
	"ci",
	"link",
	"unlink",
	"update",
	"upgrade",
	"rebuild",
	"create",
]);

function gitSubcommand(args: Word[], state: State, ctx: Context): string | undefined {
	for (let index = 0; index < args.length; index += 1) {
		const text = textOf(args[index], state, ctx);
		if (text === undefined) return undefined;
		if (text === "--") return textOf(args[index + 1], state, ctx);
		if (text.startsWith("-")) {
			if (GIT_OPTIONS_WITH_ARGUMENT.has(text)) index += 1;
			continue;
		}
		return text;
	}
	return undefined;
}

function firstCommandWord(args: Word[], state: State, ctx: Context): string | undefined {
	for (const arg of args) {
		const text = textOf(arg, state, ctx);
		if (text && !text.startsWith("-")) return text;
	}
	return undefined;
}

/**
 * Opaque materialization commands can create symlinks or replace paths after
 * preflight has inspected the filesystem. A later recursive deletion cannot
 * trust path assumptions made before them.
 */
function commandMayChangeLinks(base: string, args: Word[], state: State, ctx: Context): boolean {
	if (base === "ln" || base === "mv") return true;
	if (PATH_MUTATING_COMMANDS.has(base)) return true;
	if (base === "git") {
		const subcommand = gitSubcommand(args, state, ctx);
		return subcommand === undefined || !GIT_READ_ONLY.has(subcommand.toLowerCase());
	}
	if (["npm", "pnpm", "yarn", "bun"].includes(base)) {
		const subcommand = firstCommandWord(args, state, ctx);
		return subcommand !== undefined && PACKAGE_INSTALL_SUBCOMMANDS.has(subcommand.toLowerCase());
	}
	return false;
}

function normalizeTrapSignal(text: string): string {
	const upper = text.toUpperCase();
	if (upper === "0" || upper === "EXIT") return "EXIT";
	if (upper === "DEBUG" || upper === "ERR" || upper === "RETURN") return upper;
	if (/^\d+$/u.test(upper)) return upper;
	return upper.startsWith("SIG") ? upper : `SIG${upper}`;
}

type ParsedTrapCommand =
	| { kind: "none" }
	| { kind: "remove"; signals: string[] }
	| { kind: "register"; handler: string; signals: string[] }
	| { kind: "error"; reason: string };

function parseTrapCommand(args: Word[], state: State, ctx: Context): ParsedTrapCommand {
	const expanded: { text: string | undefined; script: string }[] = [];
	for (const word of args) {
		const expansions = expandWord(word, state, ctx);
		if (expansions.length !== 1) return { kind: "error", reason: "trap arguments cannot be checked" };
		const expansion = expansions[0]!;
		if (expansion.globbed) return { kind: "error", reason: "trap arguments cannot be checked" };
		expanded.push({ text: expansion.text, script: expansion.script });
	}
	let index = 0;
	let listOrPrint = false;
	while (index < expanded.length) {
		const text = expanded[index]!.text;
		if (text === undefined) return { kind: "error", reason: "trap options cannot be checked" };
		if (text === "--") {
			index += 1;
			break;
		}
		if (text.length <= 1 || !text.startsWith("-")) break;
		if (/^-[lp]+$/u.test(text) || text === "--list-signals" || text === "--print-trap-commands") {
			listOrPrint = true;
			index += 1;
			continue;
		}
		return { kind: "error", reason: "trap options cannot be checked" };
	}
	if (listOrPrint) return { kind: "none" };
	const positional = expanded.slice(index);
	if (positional.length === 0) return { kind: "none" };
	if (positional.length === 1) {
		const signal = positional[0]!.text;
		if (signal === undefined) return { kind: "error", reason: "trap arguments cannot be checked" };
		return { kind: "remove", signals: [normalizeTrapSignal(signal)] };
	}
	const handlerArg = positional[0]!;
	if (handlerArg.text === undefined) return { kind: "error", reason: "trap arguments cannot be checked" };
	if (handlerArg.text === "-") {
		const signals: string[] = [];
		for (const arg of positional.slice(1)) {
			if (arg.text === undefined) return { kind: "error", reason: "trap arguments cannot be checked" };
			signals.push(normalizeTrapSignal(arg.text));
		}
		return { kind: "remove", signals };
	}
	const signals: string[] = [];
	for (const arg of positional.slice(1)) {
		if (arg.text === undefined) return { kind: "error", reason: "trap arguments cannot be checked" };
		signals.push(normalizeTrapSignal(arg.text));
	}
	return { kind: "register", handler: handlerArg.script, signals };
}

function checkTrapHandler(handler: string, state: State, ctx: Context, depth: number): string | undefined {
	if (handler.includes(UNKNOWN)) return refusal("generated shell code cannot be checked");
	const handlerState = cloneState(state);
	// A trap handler cannot re-enter its own signal and validation should not
	// recursively check other active traps; direct handler content is checked here.
	handlerState.traps = new Map();
	return checkScript(handler, handlerState, ctx, depth + 1);
}

function applyTrapEffects(args: Word[], state: State, ctx: Context): void {
	const parsed = parseTrapCommand(args, state, ctx);
	if (parsed.kind === "register") {
		for (const signal of parsed.signals) state.traps.set(signal, [parsed.handler]);
	} else if (parsed.kind === "remove") {
		for (const signal of parsed.signals) state.traps.delete(signal);
	}
}

function checkActiveTraps(state: State, ctx: Context, depth: number): string | undefined {
	const checked = new Set<string>();
	for (const [signal, registered] of state.traps) {
		for (const handler of registered) {
			if (handler === "") continue;
			const checkKey = `${signal}\u0000${handler}`;
			if (checked.has(checkKey)) continue;
			checked.add(checkKey);
			if (handler.includes(UNKNOWN)) return refusal("generated shell code cannot be checked");
			const deliveryState = cloneState(state);
			deliveryState.traps = new Map();
			const problem = checkScript(handler, deliveryState, ctx, depth + 1);
			if (problem) return problem;
			// An EXIT trap runs after all commands, so its mutations cannot affect
			// an earlier recursive deletion.
			if (signal === "EXIT") continue;
			for (const [name, values] of deliveryState.vars) {
				if (values !== state.vars.get(name)) state.vars.set(name, [unknown()]);
			}
			if (
				deliveryState.cwdUnknown ||
				deliveryState.cwds.length !== state.cwds.length ||
				deliveryState.cwds.some((cwd, index) => cwd !== state.cwds[index])
			) {
				state.cwdUnknown = true;
			}
			mergeGlobOptions(state, deliveryState);
			if (deliveryState.xtrace !== state.xtrace) state.xtrace = undefined;
			if (deliveryState.physicalDirectory !== state.physicalDirectory) state.physicalDirectory = undefined;
		}
	}
	return undefined;
}

function checkSuInvocation(args: Word[], state: State, ctx: Context, depth: number): string | undefined {
	let commandWord: Word | undefined;
	let commandText: string | undefined;
	let index = 0;
	let endOptions = false;
	const setCommand = (word: Word | undefined, text: string | undefined) => {
		commandWord = word;
		commandText = text;
	};
	const operand = (): Word | undefined => {
		if (index >= args.length) return undefined;
		return args[index++]!;
	};
	while (index < args.length) {
		const word = args[index]!;
		const text = textOf(word, state, ctx);
		if (text === undefined) return refusal("su arguments cannot be checked");
		if (!endOptions && text === "--") {
			endOptions = true;
			index += 1;
			continue;
		}
		if (!endOptions && text === "-") {
			index += 1;
			continue;
		}
		if (!endOptions && text.startsWith("--")) {
			const equals = text.indexOf("=");
			const name = equals === -1 ? text : text.slice(0, equals);
			const attached = equals === -1 ? undefined : text.slice(equals + 1);
			index += 1;
			if (name === "--command" || name === "--session-command") {
				if (attached !== undefined) {
					if (attached === "") return refusal("su command arguments cannot be checked");
					setCommand(undefined, attached);
				} else {
					const value = operand();
					if (!value) return refusal("su command arguments cannot be checked");
					setCommand(value, undefined);
				}
				continue;
			}
			if (
				name === "--shell" ||
				name === "--group" ||
				name === "--supp-group" ||
				name === "--whitelist-environment"
			) {
				if (attached === undefined && !operand()) return refusal("su options cannot be checked");
				continue;
			}
			if (["--login", "--preserve-environment", "--fast", "--pty", "--help", "--version"].includes(name)) {
				if (attached !== undefined) return refusal("su options cannot be checked");
				continue;
			}
			return refusal("su options cannot be checked");
		}
		if (!endOptions && text.startsWith("-") && text.length > 1) {
			index += 1;
			const flags = text.slice(1);
			for (let pos = 0; pos < flags.length; pos += 1) {
				const flag = flags[pos]!;
				if (flag === "l" || flag === "m" || flag === "p" || flag === "f" || flag === "P") continue;
				if (flag !== "c" && flag !== "s" && flag !== "g" && flag !== "G" && flag !== "w") {
					return refusal("su options cannot be checked");
				}
				const attached = flags.slice(pos + 1);
				if (flag === "c") {
					if (attached !== "") {
						setCommand(undefined, attached);
					} else {
						const value = operand();
						if (!value) return refusal("su command arguments cannot be checked");
						setCommand(value, undefined);
					}
				} else if (attached === "" && !operand()) {
					return refusal("su options cannot be checked");
				}
				break;
			}
			continue;
		}
		index += 1;
	}
	if (commandText !== undefined || commandWord !== undefined) {
		let scripts: string[];
		if (commandText !== undefined) {
			scripts = [commandText];
		} else {
			const expansions = expandWord(commandWord!, state, ctx);
			if (
				expansions.length === 0 ||
				expansions.some(expansion => expansion.globbed || expansion.text === undefined)
			) {
				return refusal("su command arguments cannot be checked");
			}
			scripts = expansions.map(expansion => expansion.script);
		}
		if (scripts.some(script => script.includes(UNKNOWN))) {
			return refusal("su command arguments cannot be checked");
		}
		const scopedCtx: Context = {
			...ctx,
			unmodeledScope:
				ctx.unmodeledScope ?? "su runs the command through the target user's shell, which cannot be checked",
		};
		const problem = checkNested(scripts, state, scopedCtx, depth);
		ctx.linksMayChange ||= scopedCtx.linksMayChange;
		ctx.requiresFreshShell ||= scopedCtx.requiresFreshShell;
		return problem;
	}
	return undefined;
}

const UNSHARE_SHORT_FLAGS = new Set(["C", "T", "c", "f", "i", "m", "n", "p", "r", "u", "U"]);
const UNSHARE_SHORT_WITH_ARGUMENT = new Set(["G", "R", "S", "w"]);
const UNSHARE_LONG_FLAGS = new Set([
	"--fork",
	"--map-root-user",
	"--map-current-user",
	"--map-auto",
	"--keep-caps",
	"--no-fork",
	"--forward-signals",
	"--help",
	"--version",
]);
const UNSHARE_LONG_OPTIONAL_ARGUMENT = new Set([
	"--mount",
	"--uts",
	"--ipc",
	"--net",
	"--pid",
	"--user",
	"--cgroup",
	"--time",
	"--mount-proc",
	"--kill-child",
]);
const UNSHARE_LONG_WITH_ARGUMENT = new Set([
	"--root",
	"--wd",
	"--setuid",
	"--setgid",
	"--setgroups",
	"--propagation",
	"--map-user",
	"--map-group",
	"--map-users",
	"--map-groups",
]);
const NSENTER_SHORT_FLAGS = new Set(["C", "F", "T", "U", "a", "i", "m", "n", "p", "u", "V", "h"]);
const NSENTER_SHORT_WITH_ARGUMENT = new Set(["G", "S", "t", "r", "w"]);
const NSENTER_LONG_FLAGS = new Set([
	"--mount",
	"--uts",
	"--ipc",
	"--net",
	"--pid",
	"--user",
	"--cgroup",
	"--time",
	"--all",
	"--no-fork",
	"--preserve-credentials",
	"--help",
	"--version",
]);
const NSENTER_LONG_WITH_ARGUMENT = new Set(["--target", "--setuid", "--setgid", "--root", "--wd", "--selinux-context"]);

function checkNamespaceCommand(
	base: string,
	args: Word[],
	simple: Simple,
	state: State,
	ctx: Context,
	depth: number,
): string | undefined {
	const shortFlags = base === "unshare" ? UNSHARE_SHORT_FLAGS : NSENTER_SHORT_FLAGS;
	const shortWithArgument = base === "unshare" ? UNSHARE_SHORT_WITH_ARGUMENT : NSENTER_SHORT_WITH_ARGUMENT;
	const longFlags = base === "unshare" ? UNSHARE_LONG_FLAGS : NSENTER_LONG_FLAGS;
	const longWithArgument = base === "unshare" ? UNSHARE_LONG_WITH_ARGUMENT : NSENTER_LONG_WITH_ARGUMENT;
	const longOptionalArgument = base === "unshare" ? UNSHARE_LONG_OPTIONAL_ARGUMENT : new Set<string>();
	let index = 0;
	while (index < args.length) {
		const option = textOf(args[index]!, state, ctx);
		if (option === undefined) return refusal(`${base} options cannot be checked`);
		if (option === "--") {
			index += 1;
			break;
		}
		if (!option.startsWith("-") || option === "-") break;
		index += 1;
		if (option.startsWith("--")) {
			const equals = option.indexOf("=");
			const name = equals === -1 ? option : option.slice(0, equals);
			if (longFlags.has(name)) {
				if (equals !== -1) return refusal(`${base} options cannot be checked`);
				continue;
			}
			if (longOptionalArgument.has(name)) continue;
			if (longWithArgument.has(name)) {
				if (equals !== -1) {
					if (option.slice(equals + 1) === "") return refusal(`${base} options cannot be checked`);
					continue;
				}
				if (index >= args.length || textOf(args[index]!, state, ctx) === undefined) {
					return refusal(`${base} options cannot be checked`);
				}
				index += 1;
				continue;
			}
			return refusal(`${base} options cannot be checked`);
		}
		let parsed = false;
		for (let pos = 1; pos < option.length; pos += 1) {
			const flag = option[pos]!;
			if (shortFlags.has(flag)) {
				if (base === "unshare" && ["m", "u", "i", "n", "p", "U", "C", "T"].includes(flag)) {
					// These options take an optional file argument when attached.
					break;
				}
				continue;
			}
			if (!shortWithArgument.has(flag)) return refusal(`${base} options cannot be checked`);
			const attached = option.slice(pos + 1);
			if (attached === "") {
				if (index >= args.length || textOf(args[index]!, state, ctx) === undefined) {
					return refusal(`${base} options cannot be checked`);
				}
				index += 1;
			}
			parsed = true;
			break;
		}
		if (parsed) continue;
	}
	if (index >= args.length) {
		return refusal(`${base} without an explicit command runs a shell whose input cannot be checked`);
	}
	if (depth >= MAX_DEPTH) return refusal("the command is nested too deeply to check");
	return checkSimple(
		{ command: { ...simple.command, words: args.slice(index) }, previous: simple.previous },
		state,
		ctx,
		depth + 1,
	);
}

function checkSimple(simple: Simple, state: State, ctx: Context, depth: number): string | undefined {
	const unwrapped = unwrapWords(simple.command.words, state, ctx);
	if (unwrapped.error) return refusal(unwrapped.error);
	if (unwrapped.chdirs.length) {
		state = cloneState(state);
		for (const dir of unwrapped.chdirs) {
			if (!dir || hasGlobPattern(dir)) {
				state.cwdUnknown = true;
				continue;
			}
			const resolvedDir = resolveWindowsPosixTarget(dir, ctx);
			if ("problem" in resolvedDir || (ctx.windows && /^\/(?!\/)/u.test(resolvedDir.host))) {
				state.cwdUnknown = true;
				continue;
			}
			const nextCwds = new Set<string>();
			let limitReached = false;
			for (const cwd of state.cwds) {
				for (const resolved of canonical(ctx.pathApi.resolve(cwd, resolvedDir.host), ctx)) {
					if (recordCwd(ctx, resolved)) {
						state.cwdUnknown = true;
						limitReached = true;
						break;
					}
					nextCwds.add(resolved);
				}
				if (limitReached) break;
			}
			if (limitReached) break;
			state.cwds = [...nextCwds];
		}
		unwrapped.child = { ...unwrapped.child, cwds: state.cwds, cwdUnknown: state.cwdUnknown };
		if (state.cwdUnknown) {
			// A nested shell can recompute PWD after the wrapper changes directories.
			// Leave the parent's variables intact for already-expanded arguments.
			unwrapped.child.vars = new Map(unwrapped.child.vars);
			unwrapped.child.vars.set("PWD", [unknown()]);
			unwrapped.child.vars.set("OLDPWD", [unknown()]);
		}
	}
	if (unwrapped.unmodeledScope && !ctx.unmodeledScope) {
		const previousScope = ctx.unmodeledScope;
		ctx.unmodeledScope = unwrapped.unmodeledScope;
		try {
			return checkUnwrappedSimple(simple, state, ctx, depth, unwrapped);
		} finally {
			ctx.unmodeledScope = previousScope;
		}
	}
	return checkUnwrappedSimple(simple, state, ctx, depth, unwrapped);
}

function checkUnwrappedSimple(
	simple: Simple,
	state: State,
	ctx: Context,
	depth: number,
	unwrapped: UnwrappedWords,
): string | undefined {
	if (unwrapped.splitString) {
		const { script, rest } = unwrapped.splitString;
		if (depth >= MAX_DEPTH) return refusal("the command is nested too deeply to check");
		const tokens = splitEnvString(script, unwrapped.child, ctx);
		if (typeof tokens === "string") return refusal(tokens);
		const restWords = envSplitRestWords(rest, state, ctx);
		if (!restWords) return refusal("the env -S arguments cannot be checked");
		const argv = [...tokens.map(envSplitWord), ...restWords];
		return checkSimple(
			{ command: { ...simple.command, words: argv }, previous: simple.previous },
			unwrapped.child,
			ctx,
			depth + 1,
		);
	}
	const [name, ...args] = unwrapped.words;
	if (!name) return undefined;
	const program = textOf(name, state, ctx);
	// Field splitting can supply the entire argv, not just the executable.
	if (program === undefined || program === "") return refusal("the expanded command cannot be checked");
	if (commandWordGlobbed(name, state, ctx)) {
		return refusal("the command name uses a pathname expansion that cannot be checked before the command runs");
	}
	const identity = resolveExecutableIdentity(program, unwrapped.child, ctx, unwrapped.executableSearch ?? "path");
	const base = identity.base;
	if (unwrapped.child.cwdUnknown && identity.pathQualified && !ctx.pathApi.isAbsolute(program)) {
		return refusal("a relative executable cannot be resolved from an unknown working directory");
	}
	// An ambiguous PATH lookup can hide whether this command is a shell, a
	// wrapper or a deletion tool; isolate it from persistent shell state.
	if (identity.unresolved && identity.uncertain) ctx.requiresFreshShell = true;
	if (
		unwrapped.executableSearch === "default" &&
		identity.unresolved &&
		identity.uncertain &&
		argumentsMayRequestRecursiveDeletion(args, state, ctx)
	) {
		return refusal("the command -p executable cannot be determined before the command runs");
	}
	const knownDispatch =
		["rm", "find", "xargs", "eval", "trap", "su", "unshare", "nsenter"].includes(base) ||
		SHELLS.has(base) ||
		SHELL_BUILTINS.has(base) ||
		WRAPPERS.has(base);
	if (!knownDispatch && unverifiedExecutableAlias(identity, args, state, ctx)) {
		return refusal("the executable's identity cannot be established before checking recursive deletion");
	}
	if (base === "source" || base === ".") {
		ctx.unmodeledScope ??= "sourced shell files can redefine deletion commands";
		ctx.requiresFreshShell = true;
		return undefined;
	}
	if (base === "alias" && args.length) return refusal("alias definitions cannot be checked");

	// Prior shell variables, options and cwd are not part of preflight's input.
	if (
		["rm", "find", "xargs", "eval", "trap", "su", "unshare", "nsenter"].includes(base) ||
		SHELLS.has(base) ||
		name.parts.some(part => part.kind !== "text")
	) {
		ctx.requiresFreshShell = true;
	}
	if (commandMayChangeLinks(base, args, state, ctx)) ctx.linksMayChange = true;
	if (base === "eval") {
		// The standalone agent setup emits environment assignments, not arbitrary script input.
		const parts = args[0]?.parts;
		if (
			args.length === 1 &&
			parts?.length === 1 &&
			parts[0]?.kind === "sub" &&
			parts[0].body.trim() === "ssh-agent -s"
		) {
			return undefined;
		}
		const scripts = scriptsOf(args, state, ctx);
		if (unwrapped.child === state) return checkInlineScripts(scripts, state, ctx, depth);
		const before = cloneState(unwrapped.child);
		const evalState = cloneState(unwrapped.child);
		const problem = checkInlineScripts(scripts, evalState, ctx, depth);
		if (problem) return problem;
		const scoped = new Set<string>();
		for (const [name, value] of before.vars) {
			if (value !== state.vars.get(name)) scoped.add(name);
		}
		for (const [name, value] of state.vars) {
			if (value !== before.vars.get(name)) scoped.add(name);
		}
		propagateEvalState(state, before, evalState, scoped);
		return undefined;
	}
	if (base === "trap") {
		const parsed = parseTrapCommand(args, state, ctx);
		if (parsed.kind === "error") return refusal(parsed.reason);
		if (parsed.kind !== "register") return undefined;
		return checkTrapHandler(parsed.handler, state, ctx, depth);
	}
	if (SHELLS.has(base)) {
		let index = 0;
		let inline = false;
		let stdin = false;
		let nestedState = unwrapped.child;
		let login = false;
		let interactive = false;
		let noprofile = false;
		let norc = false;
		let zshNoRcs = false;
		let rcFileSpecified = false;
		let rcFile: string | undefined;
		let xtrace = base === "zsh" ? false : shellOptionsXtrace(nestedState);
		for (; index < args.length; index += 1) {
			const text = textOf(args[index], state, ctx);
			if (text === "--") {
				index += 1;
				break;
			}
			if (text === undefined && !inline && base === "bash") return refusal("bash arguments cannot be checked");
			if (text === undefined || !/^[-+]./u.test(text)) break;
			if (base === "zsh" && text.startsWith("--")) {
				if (text === "--no-rcs") zshNoRcs = true;
				else if (text === "--login") login = true;
				else if (text === "--interactive") interactive = true;
				continue;
			}
			if (base === "bash" && text.startsWith("--")) {
				if (text === "--rcfile" || text === "--init-file") {
					rcFileSpecified = true;
					rcFile = index + 1 < args.length ? textOf(args[index + 1], state, ctx) : undefined;
					index += 1;
				} else if (text === "--login") login = true;
				else if (text === "--noprofile") noprofile = true;
				else if (text === "--norc") norc = true;
				else if (
					!/^--(?:debugger|dump-po-strings|dump-strings|help|noediting|posix|pretty-print|restricted|verbose|version)$/u.test(
						text,
					)
				)
					return refusal("bash options cannot be checked");
				continue;
			}
			if (base === "bash" && (!/^[-+][a-zA-Z]+$/u.test(text) || /[oO]./u.test(text)))
				return refusal("bash options cannot be checked");
			if (text.startsWith("-")) {
				const flags = text.slice(1);
				if (flags.includes("i")) interactive = true;
				if (flags.includes("l")) login = true;
				if (flags.includes("x")) xtrace = true;
				if (base === "zsh" && flags.includes("f")) zshNoRcs = true;
			} else if (text.startsWith("+")) {
				const flags = text.slice(1);
				if (flags.includes("x")) xtrace = false;
				if (base === "zsh" && flags.includes("f")) zshNoRcs = false;
			}
			if (/^-[A-Za-z]*c/u.test(text)) inline = true;
			if (/^-[A-Za-z]*s/u.test(text)) stdin = true;
			if (/^[-+][A-Za-z]*[oO]$/u.test(text)) {
				const option = index + 1 < args.length ? textOf(args[index + 1], state, ctx) : undefined;
				index += 1;
				const enable = text.startsWith("-");
				if (text.includes("o")) {
					if (base === "bash" && option === "xtrace") xtrace = enable;
					if (base === "bash" && option === "physical") {
						if (nestedState === unwrapped.child) nestedState = cloneState(unwrapped.child);
						nestedState.physicalDirectory = enable;
					}
					if (base === "zsh" && option !== undefined) {
						const normalized = option.toLowerCase().replace(/_/gu, "");
						if (normalized === "norcs") zshNoRcs = enable;
						else if (normalized === "rcs") zshNoRcs = !enable;
					}
				}
				if (text.includes("O")) {
					if (nestedState === unwrapped.child) nestedState = cloneState(unwrapped.child);
					if (option === undefined) nestedState.globOptions.unknown = true;
					else if (option === "nocaseglob") nestedState.globOptions.nocaseglob = enable;
					else if (option === "globstar") nestedState.globOptions.globstar = enable;
					else if (option === "globasciiranges") nestedState.globOptions.unknown = true;
				}
			}
		}
		if (xtrace !== nestedState.xtrace) {
			if (nestedState === unwrapped.child) nestedState = cloneState(unwrapped.child);
			nestedState.xtrace = xtrace;
		}
		let scripts: string[] | undefined;
		if (inline) scripts = args[index] ? expandWord(args[index]!, state, ctx).map(e => e.script) : undefined;
		else if (stdin || index >= args.length || textOf(args[index], state, ctx) === "-") {
			scripts = stdinScripts(simple, state, ctx);
			if (simple.previous && (!scripts || scripts.some(script => script.includes(UNKNOWN)))) {
				return refusal("the shell pipeline input cannot be checked");
			}
		}
		const traceProblem = checkXtracePrompt(nestedState, ctx, depth);
		if (traceProblem) return traceProblem;
		let startupProblem: string | undefined;
		if (base === "bash" && hasActiveBashEnv(nestedState)) {
			startupProblem = "BASH_ENV startup files can redefine deletion commands";
		}
		if (base === "zsh" && !zshNoRcs) {
			startupProblem ??= "zsh startup files can redefine deletion commands";
		}
		const loadsStartupFiles =
			!(base === "zsh" && zshNoRcs) &&
			((login && !noprofile) || (interactive && (rcFileSpecified ? rcFile !== "/dev/null" : !norc)));
		if (loadsStartupFiles) {
			startupProblem ??= "interactive or login shell startup files can redefine deletion commands";
		}
		if (startupProblem) {
			const scopedCtx: Context = {
				...ctx,
				unmodeledScope: ctx.unmodeledScope ?? startupProblem,
			};
			const problem = checkNested(scripts ?? [], nestedState, scopedCtx, depth);
			ctx.linksMayChange ||= scopedCtx.linksMayChange;
			ctx.requiresFreshShell ||= scopedCtx.requiresFreshShell;
			return problem;
		}
		return checkNested(scripts ?? [], nestedState, ctx, depth);
	}
	if (base === "su") {
		return checkSuInvocation(args, state, ctx, depth);
	}
	if (base === "unshare" || base === "nsenter") {
		return checkNamespaceCommand(base, args, simple, state, ctx, depth);
	}
	if (base === "xargs") {
		const parsed = parseXargsOptions(args, state, ctx);
		if (parsed.error) return refusal(parsed.error);
		const innerCommand = unwrapWords(args.slice(parsed.index), state, ctx);
		if (innerCommand.error) return refusal(innerCommand.error);
		const [innerName, ...innerArgs] = innerCommand.words;
		const inner = textOf(innerName, state, ctx);
		const runtimeState = overlayStateDelta(unwrapped.child, innerCommand.child, state);
		const innerIdentity =
			inner === undefined
				? undefined
				: resolveExecutableIdentity(inner, runtimeState, ctx, innerCommand.executableSearch ?? "path");
		const innerBase = innerIdentity?.base;
		if (
			innerCommand.executableSearch === "default" &&
			innerIdentity?.unresolved &&
			innerIdentity.uncertain &&
			argumentsMayRequestRecursiveDeletion(innerArgs, state, ctx)
		) {
			return refusal("the command -p executable cannot be determined before the command runs");
		}
		if (
			innerCommand.splitString ||
			commandWordGlobbed(innerName, state, ctx) ||
			(innerBase && SHELLS.has(innerBase)) ||
			innerBase === "xargs" ||
			(innerName && !innerBase)
		) {
			return refusal("a nested xargs command cannot be checked");
		}
		if (
			innerIdentity &&
			innerBase !== "rm" &&
			innerBase !== "find" &&
			unverifiedExecutableAlias(innerIdentity, innerArgs, state, ctx)
		) {
			return refusal("the xargs executable's identity cannot be established before checking recursive deletion");
		}
		if (innerBase !== "rm" && innerBase !== "find") {
			// Only rm and find have their effects modeled below. A recognized link/path
			// mutator or any other unmodeled xargs utility can reroute later deletion,
			// so fail closed before a subsequent recursive deletion trusts stale paths.
			// `xargs` with no command defaults to echo and has no filesystem effect.
			if (innerBase !== undefined) ctx.linksMayChange = true;
			return undefined;
		}
		if (parsed.replacement?.kind === "J") {
			if (innerCommand.chdirs.length || parsed.inputModeUnchecked) {
				return refusal("the xargs input mode or working directory cannot be checked");
			}
			const replacement = parsed.replacement.text;
			if (!replacement || replacement.includes(UNKNOWN)) {
				return refusal("the xargs -J replacement string cannot be checked");
			}
			const items = stdinXargsItems(simple, state, ctx);
			if (!items) return refusal("its targets come from input that cannot be checked before the command runs");
			if (innerBase === "rm") {
				const fixed = innerArgs.flatMap(arg => expandWord(arg, state, ctx));
				const checkRm = (expansions: Expansion[]) => {
					const operands = recursiveRmOperandsFromExpansions(expansions, state, ctx);
					if (!operands) return undefined;
					const runtimeCheck = checkWindowsRuntimeForOperands(inner, operands, runtimeState, ctx);
					return runtimeCheck.problem
						? refusal(runtimeCheck.problem)
						: checkOperands(operands, state, runtimeCheck.context);
				};
				if (items.length === 0) return checkRm(fixed);
				const usesReplacement = fixed.some(expansion => expansion.text?.includes(replacement));
				for (const item of items) {
					if (item.text === undefined) {
						return refusal("its targets come from input that cannot be checked before the command runs");
					}
					const substituted = fixed.map(expansion => substituteXargsArg(expansion, replacement, item.text!, ctx));
					if (!usesReplacement) substituted.push(item);
					const problem = checkRm(substituted);
					if (problem) return problem;
				}
				return undefined;
			}
			const fixedWords: Word[] = [];
			const fixedExpansions: Expansion[] = [];
			for (const arg of innerArgs) {
				const expansions = expandWord(arg, state, ctx);
				if (expansions.length !== 1) {
					return refusal("the xargs -J find arguments cannot be checked");
				}
				const expansion = expansions[0]!;
				const word = xargsLiteralWord(expansion);
				if (!word) return refusal("the xargs -J find arguments cannot be checked");
				fixedWords.push(word);
				fixedExpansions.push(expansion);
			}
			const checkFind = (words: Word[]) => checkFindDeletion(words, state, inner, runtimeState, ctx);
			if (items.length === 0) return checkFind(fixedWords);
			const usesReplacement = fixedExpansions.some(expansion => expansion.text?.includes(replacement));
			for (const item of items) {
				if (item.text === undefined) {
					return refusal("its targets come from input that cannot be checked before the command runs");
				}
				const substituted = fixedExpansions.map(expansion =>
					substituteXargsArg(expansion, replacement, item.text!, ctx),
				);
				if (!usesReplacement) substituted.push(item);
				const words: Word[] = [];
				for (const expansion of substituted) {
					const word = xargsLiteralWord(expansion);
					if (!word) return refusal("the xargs -J find arguments cannot be checked");
					words.push(word);
				}
				const problem = checkFind(words);
				if (problem) return problem;
			}
			return undefined;
		}
		if (innerBase === "rm") {
			if (innerCommand.chdirs.length || parsed.inputModeUnchecked) {
				return refusal("the xargs input mode or working directory cannot be checked");
			}
			// xargs appends stdin tokens to rm's fixed arguments, and those tokens can
			// include recursive options even when the fixed arguments have none.
			const fixed = innerArgs.flatMap(arg => expandWord(arg, state, ctx));
			const input = stdinWords(simple, state, ctx);
			if (!input) {
				if (recursiveRmOperandsFromExpansions(fixed, state, ctx) || !rmOptionsEnded(fixed)) {
					return refusal("its targets come from input that cannot be checked before the command runs");
				}
				return undefined;
			}
			const operands = recursiveRmOperandsFromExpansions([...fixed, ...input], state, ctx);
			if (!operands) return undefined;
			const runtimeCheck = checkWindowsRuntimeForOperands(inner, operands, runtimeState, ctx);
			return runtimeCheck.problem
				? refusal(runtimeCheck.problem)
				: checkOperands(operands, state, runtimeCheck.context);
		}
		if (innerBase !== "find") return undefined;
		if (innerCommand.chdirs.length || parsed.inputModeUnchecked) {
			return refusal("the xargs input mode or working directory cannot be checked");
		}
		// xargs appends stdin tokens to find's fixed arguments, and those tokens can
		// supply the deletion action as well as traversal roots.
		const input = stdinWords(simple, state, ctx);
		if (!input) return refusal("its targets come from input that cannot be checked before the command runs");
		const inputWords: Word[] = [];
		for (const item of input) {
			const word = xargsLiteralWord(item);
			if (!word) return refusal("its targets come from input that cannot be checked before the command runs");
			inputWords.push(word);
		}
		const operands = checkFindDeletion([...innerArgs, ...inputWords], state, inner, runtimeState, ctx);
		return operands;
	}
	if (base === "rm") {
		const operands = recursiveRmOperands(args, state, ctx);
		if (!operands) return undefined;
		const runtimeCheck = checkWindowsRuntimeForOperands(program, operands, unwrapped.child, ctx);
		return runtimeCheck.problem
			? refusal(runtimeCheck.problem)
			: checkOperands(operands, state, runtimeCheck.context);
	}
	if (base === "find") {
		return checkFindDeletion(args, state, program, unwrapped.child, ctx);
	}
	return undefined;
}

type Assignment = NonNullable<ReturnType<typeof assignmentOf>>;

function assign(assignment: Assignment, state: State, ctx: Context) {
	const name = canonicalEnvironmentKey(assignment.name, ctx);
	let value = assignedValue(assignment.value, state, ctx);
	if (assignment.append) {
		const previous = isSet(name, state) ? lookupVariable(name, state) : [literal("")];
		const [before] = previous;
		const [after] = value;
		if (previous.length === 1 && value.length === 1 && before?.text !== undefined && after?.text !== undefined) {
			chargeExpansion(ctx, before.text.length + after.text.length);
			value = [literal(before.text + after.text)];
		} else value = [unknown()];
	}
	state.vars.set(name, value);
}

/** Record both command-local and persistent outcomes for a special-builtin prefix assignment. */
function assignPrefixPossibilities(assignment: Assignment, state: State, ctx: Context) {
	const name = canonicalEnvironmentKey(assignment.name, ctx);
	const before =
		state.vars.has(name) || name === "PWD" || state.env[name] !== undefined
			? lookupVariable(name, state)
			: [literal("")];
	const next = cloneState(state);
	assign(assignment, next, ctx);
	const after = next.vars.get(name) ?? [unknown()];
	const combined: Expansion[] = [];
	for (const option of [...before, ...after]) {
		if (!combined.some(existing => existing.text === option.text && existing.glob === option.glob)) {
			combined.push(option);
		}
	}
	state.vars.set(name, combined.length > MAX_EXPANSIONS ? [unknown()] : combined);
}

function resolvePhysicalDirectory(base: string, target: string, ctx: Context): string | undefined {
	const { pathApi } = ctx;
	if (!ctx.realpath) return undefined;
	const absolute = pathApi.isAbsolute(target);
	const start = absolute ? pathApi.parse(target).root : (canonical(base, ctx).at(-1) ?? base);
	if (!pathApi.isAbsolute(start)) return undefined;
	let current = start;
	const parts = (absolute ? target.slice(start.length) : target).split(ctx.windows ? /[\\/]/u : /\//u);
	for (const part of parts) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			current = pathApi.dirname(current);
			continue;
		}
		const next = pathApi.join(current, part);
		try {
			current = fs.realpathSync(next);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			// A missing component has no link to follow yet. Any other failure
			// leaves the physical parent uncertain.
			if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
			current = next;
		}
	}
	return current;
}

/**
 * Update OLDPWD after a modeled `cd`/`pushd`/`popd`. On a successful directory
 * change the shell sets OLDPWD to the previous PWD; when the change may have
 * failed the previous OLDPWD remains possible, so keep both possibilities.
 */
function capExpansions(values: readonly Expansion[]): Expansion[] {
	return values.length === 0 ? [unknown()] : values.length > MAX_EXPANSIONS ? [unknown()] : [...values];
}

function mergeExpansions(values: readonly Expansion[]): Expansion[] {
	const merged: Expansion[] = [];
	const seen = new Set<string>();
	for (const option of values) {
		const key = option.text === undefined ? UNKNOWN : option.text;
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(option);
	}
	return capExpansions(merged);
}

/**
 * Update OLDPWD after a modeled `cd`/`pushd`/`popd`. On a successful directory
 * change the shell sets OLDPWD to the previous PWD; when the change may have
 * failed the previous OLDPWD remains possible, so keep both possibilities.
 */
function updateOldPwdAfterDirectoryChange(state: State, priorPwd: readonly Expansion[], uncertain: boolean) {
	if (uncertain || state.cwdUnknown) {
		state.vars.set("OLDPWD", [unknown()]);
		return;
	}
	const values: Expansion[] = [];
	if (isSet("OLDPWD", state)) values.push(...lookupVariable("OLDPWD", state));
	else values.push(literal(""));
	values.push(...priorPwd);
	state.vars.set("OLDPWD", mergeExpansions(values));
}

function updatePwdAfterDirectoryChange(
	state: State,
	priorPwd: readonly Expansion[],
	next: Iterable<string>,
	chained: boolean,
) {
	const success = [...next].map(literal);
	if (chained) {
		state.pendingPwds.push(...priorPwd);
		state.vars.set("PWD", mergeExpansions(success));
		return;
	}
	state.vars.set("PWD", mergeExpansions([...priorPwd, ...success]));
}

function updatePwdAfterChainedCommand(state: State) {
	if (state.pendingPwds.length === 0) return;
	const current = state.vars.has("PWD") ? lookupVariable("PWD", state) : state.cwds.map(literal);
	state.vars.set("PWD", mergeExpansions([...current, ...state.pendingPwds]));
	state.pendingPwds = [];
}

function changeDirectory(
	simple: Simple,
	program: string,
	args: Word[],
	state: State,
	child: State,
	ctx: Context,
): string | undefined {
	let index = 0;
	let physical: boolean | undefined;
	const priorCwdUnknown = state.cwdUnknown;
	const priorPwd = lookupVariable("PWD", state);
	const invalidateDirectoryVariables = () => {
		state.vars.set("OLDPWD", [unknown()]);
		state.vars.set("PWD", [unknown()]);
	};
	if (program === "cd") {
		while (index < args.length) {
			const option = textOf(args[index], state, ctx);
			if (option === "--") {
				index++;
				break;
			}
			if (!/^-[LPe@]+$/u.test(option ?? "")) break;
			// Bash applies the last of -L/-P on the command line.
			for (const flag of option!.slice(1)) {
				if (flag === "P") physical = true;
				else if (flag === "L") physical = false;
			}
			index++;
		}
	}
	// The shell expands argv before applying assignments local to the builtin.
	const operand = args[index];
	const targets = operand
		? expandWord(operand, state, ctx)
		: (child.vars.get("HOME") ?? [literal(homeText(child, ctx))]);
	if (program === "popd" || args.length > index + 1 || (!operand && program === "pushd")) {
		state.cwdUnknown = true;
		invalidateDirectoryVariables();
		return;
	}
	const effectivePhysical = physical ?? state.physicalDirectory;
	if (effectivePhysical === undefined) {
		state.cwdUnknown = true;
		invalidateDirectoryVariables();
		return;
	}
	// CDPATH search depends on which directories exist at execution time.
	const search = isSet("CDPATH", child) && lookupVariable("CDPATH", child).some(value => value.text !== "");
	const next = new Set<string>();
	for (const target of targets) {
		if (!target.text || target.text === "-" || target.globbed) {
			state.cwdUnknown = true;
			invalidateDirectoryVariables();
			return;
		}
		const resolvedTarget = resolveWindowsPosixTarget(target.text, ctx);
		if ("problem" in resolvedTarget) {
			state.cwdUnknown = true;
			invalidateDirectoryVariables();
			return;
		}
		const dir = resolvedTarget.host;
		if (ctx.windows && /^\/(?!\/)/u.test(dir)) {
			state.cwdUnknown = true;
			invalidateDirectoryVariables();
			return;
		}
		if (search && !ctx.pathApi.isAbsolute(dir) && !/^\.\.?(?:\/|$)/u.test(target.text)) {
			state.cwdUnknown = true;
			invalidateDirectoryVariables();
			return;
		}
		for (const cwd of state.cwds) {
			const resolved = effectivePhysical ? resolvePhysicalDirectory(cwd, dir, ctx) : ctx.pathApi.resolve(cwd, dir);
			if (resolved === undefined) {
				state.cwdUnknown = true;
				invalidateDirectoryVariables();
				return;
			}
			if (recordCwd(ctx, resolved)) {
				// Too many possible directories means the shell's cwd is unknown, not
				// that a deletion-free script should be refused.
				state.cwdUnknown = true;
				invalidateDirectoryVariables();
				return undefined;
			}
			next.add(resolved);
		}
	}
	const chained = simple.command.next === "&&";
	updateOldPwdAfterDirectoryChange(state, priorPwd, priorCwdUnknown);
	if (priorCwdUnknown) {
		state.vars.set("PWD", [unknown()]);
	} else {
		updatePwdAfterDirectoryChange(state, priorPwd, next, chained);
	}
	// Inside `cd dir && ...` the shell is in `dir`; after that chain `cd` may have failed.
	if (chained) {
		state.pendingCwds = [...new Set([...state.pendingCwds, ...state.cwds])];
		state.cwds = [...next];
	} else {
		state.cwds = [...new Set([...state.cwds, ...next])];
	}
	return undefined;
}

/** Applies what a command does to the shell state: assignments, `cd`, `shopt`, `read`, loops. */
function applyEffects(simple: Simple, state: State, ctx: Context): string | undefined {
	const words = simple.command.words;
	let index = 0;
	while (index < words.length && KEYWORDS.has(textOf(words[index], state, ctx) ?? "")) index++;
	const start = index;
	const prefixAssignments: Assignment[] = [];
	while (index < words.length) {
		const assignment = assignmentOf(words[index]!);
		if (!assignment) break;
		prefixAssignments.push(assignment);
		index += 1;
	}
	// Assignments with no command persist; before a command they apply to that command alone.
	if (index === words.length) {
		for (const assignment of prefixAssignments) assign(assignment, state, ctx);
		return undefined;
	}
	const unwrapped = unwrapWords(words.slice(start), state, ctx);
	const [name, ...args] = unwrapped.words;
	const program = textOf(name, state, ctx);
	const rawProgram = textOf(words[index], state, ctx);
	if (
		prefixAssignments.length > 0 &&
		((program !== undefined && PERSISTENT_PREFIX_ASSIGNMENT_BUILTINS.has(program)) ||
			(rawProgram !== undefined && PERSISTENT_PREFIX_ASSIGNMENT_BUILTINS.has(rawProgram)))
	) {
		for (const assignment of prefixAssignments) assignPrefixPossibilities(assignment, state, ctx);
	}
	if (program === undefined) return undefined;
	const forget = (variable: string | undefined) => {
		if (variable && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(variable)) state.vars.set(variable, [unknown()]);
	};
	if (DECLARATIONS.has(program)) {
		for (const arg of args) {
			const assignment = assignmentOf(arg);
			if (assignment) assign(assignment, state, ctx);
		}
	} else if (program === "unset") {
		for (const arg of args) {
			const variable = textOf(arg, state, ctx);
			if (variable && !variable.startsWith("-")) state.vars.set(canonicalEnvironmentKey(variable, ctx), null);
		}
	} else if (program === "set") {
		applySetEffects(args, state, ctx);
	} else if (program === "read") {
		applyReadEffects(args, state, ctx);
	} else if (program === "mapfile" || program === "readarray") {
		applyMapfileEffects(args, state, ctx);
	} else if (program === "getopts") {
		applyGetoptsEffects(args, state, ctx);
	} else if (program === "shopt") {
		applyShoptEffects(args, state, ctx);
	} else if (program === "printf") {
		const at = args.findIndex(arg => textOf(arg, state, ctx) === "-v");
		if (at !== -1) forget(textOf(args[at + 1], state, ctx));
	} else if (program === "for" || program === "select") {
		const variable = textOf(args[0], state, ctx);
		if (!variable) return undefined;
		const inAt = args.findIndex(arg => textOf(arg, state, ctx) === "in");
		state.vars.set(
			variable,
			inAt === -1 ? [unknown()] : args.slice(inAt + 1).flatMap(arg => expandWord(arg, state, ctx)),
		);
	} else if (program === "cd" || program === "pushd" || program === "popd") {
		return changeDirectory(simple, program, args, state, unwrapped.child, ctx);
	} else if (program === "trap") {
		applyTrapEffects(args, state, ctx);
	}
	return undefined;
}

function forgetAllKnownVariables(state: State) {
	for (const name of [...state.vars.keys(), ...Object.keys(state.env)]) state.vars.set(name, [unknown()]);
}

function forgetDestination(variable: string | undefined, state: State) {
	if (variable === undefined || variable.includes(UNKNOWN)) {
		forgetAllKnownVariables(state);
		return;
	}
	if (/^[A-Za-z_][A-Za-z0-9_]*$/u.test(variable)) state.vars.set(variable, [unknown()]);
}

function applyReadEffects(args: Word[], state: State, ctx: Context) {
	const destinations: (string | undefined)[] = [];
	let arraySpecified = false;
	let arrayDestination: string | undefined;
	let index = 0;
	while (index < args.length) {
		const text = textOf(args[index]!, state, ctx);
		if (text === "--") {
			index += 1;
			break;
		}
		if (text?.startsWith("-") && text.length > 1) {
			index += 1;
			for (let pos = 1; pos < text.length; pos += 1) {
				const flag = text[pos]!;
				if (!"adinNptu".includes(flag)) continue;
				const attached = text.slice(pos + 1);
				const operand =
					attached !== "" ? attached : index < args.length ? textOf(args[index++]!, state, ctx) : undefined;
				if (flag === "a") {
					arraySpecified = true;
					arrayDestination = operand;
				}
				break;
			}
			continue;
		}
		destinations.push(text);
		index += 1;
	}
	while (index < args.length) {
		destinations.push(textOf(args[index]!, state, ctx));
		index += 1;
	}
	if (arraySpecified) forgetDestination(arrayDestination, state);
	for (const destination of destinations) forgetDestination(destination, state);
	// Without an explicit destination, `read` assigns the line to REPLY.
	if (destinations.length === 0 && !arraySpecified) forgetDestination("REPLY", state);
}

const MAPFILE_OPTIONS_WITH_ARGUMENT = /[dnOsuCc]/u;

function applyMapfileEffects(args: Word[], state: State, ctx: Context) {
	const destinations: (string | undefined)[] = [];
	let index = 0;
	while (index < args.length) {
		const text = textOf(args[index]!, state, ctx);
		if (text === "--") {
			index += 1;
			break;
		}
		if (text?.startsWith("-") && text.length > 1) {
			index += 1;
			for (let pos = 1; pos < text.length; pos += 1) {
				const flag = text[pos]!;
				if (!MAPFILE_OPTIONS_WITH_ARGUMENT.test(flag)) continue;
				if (text.slice(pos + 1) === "" && index < args.length) index += 1;
				break;
			}
			continue;
		}
		destinations.push(text);
		index += 1;
	}
	while (index < args.length) {
		destinations.push(textOf(args[index]!, state, ctx));
		index += 1;
	}
	// mapfile/readarray default to the MAPFILE array when no name is supplied.
	if (destinations.length === 0) forgetDestination("MAPFILE", state);
	else for (const destination of destinations) forgetDestination(destination, state);
}

function applyGetoptsEffects(args: Word[], state: State, ctx: Context) {
	// getopts optstring name [arg ...]
	let index = 0;
	if (textOf(args[0], state, ctx) === "--") index = 1;
	const destination = args[index + 1];
	if (!destination) return;
	forgetDestination(textOf(destination, state, ctx), state);
}

const GLOB_AFFECTING_SHOPTS = new Set([
	"nocaseglob",
	"globstar",
	"dotglob",
	"extglob",
	"failglob",
	"nullglob",
	"globskipdots",
	"globasciiranges",
]);

function applyShoptEffects(args: Word[], state: State, ctx: Context) {
	let set = false;
	let unset = false;
	let index = 0;
	for (; index < args.length; index += 1) {
		const text = textOf(args[index]!, state, ctx);
		if (text === undefined) {
			state.globOptions.unknown = true;
			return;
		}
		if (text === "--") {
			index += 1;
			break;
		}
		if (text.startsWith("-") && text.length > 1) {
			for (const flag of text.slice(1)) {
				if (flag === "s") set = true;
				else if (flag === "u") unset = true;
			}
			continue;
		}
		break;
	}
	if (set && unset) {
		state.globOptions.unknown = true;
		return;
	}
	for (; index < args.length; index += 1) {
		const name = textOf(args[index]!, state, ctx);
		if (name === undefined) {
			state.globOptions.unknown = true;
			return;
		}
		if (!GLOB_AFFECTING_SHOPTS.has(name)) continue;
		if (name === "nocaseglob") {
			if (set) state.globOptions.nocaseglob = true;
			else if (unset) state.globOptions.nocaseglob = false;
		} else if (name === "globstar") {
			if (set) state.globOptions.globstar = true;
			else if (unset) state.globOptions.globstar = false;
		} else if (name === "globasciiranges") {
			// Locale-dependent range matching is not modeled; fail closed for recursive globs.
			state.globOptions.unknown = true;
		}
	}
}

/** Conservative merge for a branch or loop body that may have run: true wins for glob matching safety. */
function mergeGlobOptions(state: State, other: State) {
	state.globOptions.nocaseglob = state.globOptions.nocaseglob || other.globOptions.nocaseglob;
	state.globOptions.globstar = state.globOptions.globstar || other.globOptions.globstar;
	state.globOptions.unknown = state.globOptions.unknown || other.globOptions.unknown;
}

function checkScript(script: string, state: State, ctx: Context, depth: number): string | undefined {
	if (depth > MAX_DEPTH) {
		return refusal("the command is nested too deeply to check");
	}
	let previous: Simple | undefined;
	let conditionalDepth = 0;
	const loops: State[] = [];
	const remaining = MAX_COMMAND_VISITS - ctx.analysis.commandVisits;
	if (remaining <= 0) return commandAnalysisLimit();
	const commands = new Parser(script).parse(remaining);
	if (commands.length > remaining) return commandAnalysisLimit();
	if (commands.length === 0) {
		// Empty scripts still consume budget so repeated empty snippets stay bounded.
		return chargeCommandVisit(ctx);
	}
	let loopStart = -1;
	let replaying = false;
	let listStartState: State | undefined;
	for (let index = 0; index < commands.length; index++) {
		const visitProblem = chargeCommandVisit(ctx);
		if (visitProblem) return visitProblem;
		const command = commands[index]!;
		const previousSeparator = previous?.command.next;
		// `&` runs the whole AND-OR list in a background subshell. Snapshot the
		// parent state at the start of each list so its effects cannot leak out.
		if (previousSeparator !== "&&" && previousSeparator !== "||" && previousSeparator !== "|") {
			listStartState = cloneState(state);
		}
		const traceProblem = checkXtracePrompt(state, ctx, depth);
		if (traceProblem) return traceProblem;
		const keyword = textOf(command.words[0], state, ctx);
		// Definitions are not invocations. Do not trust effects replayed across a function boundary.
		if (keyword === "function" || (command.next === "(" && command.words.length === 1)) {
			ctx.unmodeledScope = "shell function scope cannot be checked";
		}
		const loopHeader = keyword === "for" || keyword === "select";
		if (loopHeader || keyword === "while" || keyword === "until") {
			if (!loops.length) loopStart = index;
			loops.push(cloneState(state));
		}
		if (keyword === "done") {
			const entry = loops.pop();
			// A for variable is defined inside the body but may never have been assigned on exit.
			if (entry) {
				for (const [name, values] of state.vars) {
					if (values !== entry.vars.get(name)) state.vars.set(name, [unknown()]);
				}
				mergeTraps(state.traps, entry.traps);
				mergeGlobOptions(state, entry);
				if (state.xtrace !== entry.xtrace) state.xtrace = undefined;
				if (state.physicalDirectory !== entry.physicalDirectory) state.physicalDirectory = undefined;
				// Recheck earlier uses with loop-carried mutations. Only replay the
				// outer loop to keep work bounded even for deeply nested loops.
				if (!loops.length) {
					if (state.cwds.some(dir => !entry.cwds.includes(dir))) state.cwdUnknown = true;
					if (!replaying) {
						replaying = true;
						index = loopStart - 1;
						continue;
					}
					replaying = false;
				}
			}
		}
		if (keyword === "if" || keyword === "case") conditionalDepth++;
		if ((keyword === "fi" || keyword === "esac") && conditionalDepth) conditionalDepth--;
		const words = [
			...command.words,
			...command.redirects.flatMap(redirect => (redirect.target ? [redirect.target] : [])),
		];
		const parts = words.flatMap(word => word.parts);
		if (parts.some(part => part.kind === "opaque" && /[$<>]\(|`/u.test(part.body ?? ""))) {
			return refusal("a nested substitution inside an expansion cannot be checked");
		}
		const bodies = parts.flatMap(part => (part.kind === "sub" ? [part.body] : []));
		const nested = checkNested(bodies, state, ctx, depth);
		if (nested) return nested;
		const separator = previousSeparator;
		const simple: Simple = { command, previous: separator === "|" ? previous : undefined };
		// A skipped branch must not replace a known protected value with a safe one.
		const uncertain =
			conditionalDepth > 0 ||
			(loops.length > 0 && !loopHeader) ||
			command.inSubshell ||
			command.next === "|" ||
			separator === "|" ||
			separator === "&&" ||
			separator === "||";
		const before = uncertain ? cloneState(state) : undefined;
		const problem = checkSimple(simple, state, ctx, depth);
		if (problem) return problem;
		if (!ctx.unmodeledScope) {
			const effectProblem = applyEffects(simple, state, ctx);
			if (effectProblem) return effectProblem;
		}
		if (before) {
			for (const [name, values] of state.vars) {
				if (values !== before.vars.get(name)) state.vars.set(name, [unknown()]);
			}
			state.cwds = [...new Set([...state.cwds, ...before.cwds])];
			mergeTraps(state.traps, before.traps);
			mergeGlobOptions(state, before);
			if (state.xtrace !== before.xtrace) state.xtrace = undefined;
			if (state.physicalDirectory !== before.physicalDirectory) state.physicalDirectory = undefined;
		}
		const trapProblem = checkActiveTraps(state, ctx, depth);
		if (trapProblem) return trapProblem;
		if (
			command.next !== "&&" &&
			command.next !== "|" &&
			(state.pendingCwds.length > 0 || state.pendingPwds.length > 0)
		) {
			if (state.pendingCwds.length > 0) {
				state.cwds = [...new Set([...state.cwds, ...state.pendingCwds])];
				state.pendingCwds = [];
			}
			updatePwdAfterChainedCommand(state);
		}
		if (command.next === "&" && listStartState) {
			// Background list effects stay in the child; subsequent commands see
			// the parent shell state from before the list.
			state.vars = new Map(listStartState.vars);
			state.cwds = [...listStartState.cwds];
			state.pendingCwds = [...listStartState.pendingCwds];
			state.pendingPwds = [...listStartState.pendingPwds];
			state.cwdUnknown = listStartState.cwdUnknown;
			state.globOptions = { ...listStartState.globOptions };
			state.xtrace = listStartState.xtrace;
			state.physicalDirectory = listStartState.physicalDirectory;
			state.traps = cloneTraps(listStartState.traps);
		}
		previous = simple;
	}
	return undefined;
}

export function checkRecursiveDeletion(
	command: string,
	options: RecursiveDeleteGuardOptions,
): RecursiveDeleteGuardResult {
	const platform = options.platform ?? process.platform;
	const windows = platform === "win32";
	const pathApi = windows ? path.win32 : path.posix;
	const cwd = pathApi.resolve(options.cwd);
	const accountIdentity =
		options.accountIdentity !== undefined
			? normalizeCygwinIdentity(options.accountIdentity)
			: trustedExecutionAccountIdentity();
	const ctx: Context = {
		accountHome: pathApi.resolve(options.home ?? getTrustedHomeDir()),
		targets: new Map(),
		pathApi,
		windows,
		windowsShellConfigured: options.shell !== undefined || options.brushBash === true,
		darwin: platform === "darwin",
		linux: platform === "linux",
		realpath: platform === process.platform,
		directoryId: options.directoryId ?? (platform === process.platform ? directoryId : undefined),
		linuxMountPoints: options.linuxMountPoints,
		windowsPathKind: options.windowsPathKind,
		accountIdentity,
		linksMayChange: false,
		analysis: { commandVisits: 0, seenCwds: new Set(), remainingChars: MAX_EXPANSION_CHARS },
		requiresFreshShell: false,
	};
	if (windows) {
		// Brush mode does not launch the configured shell; validate POSIX operands
		// against the runtime of the executable that PATH will actually select.
		const posixRoot = options.brushBash ? undefined : windowsPosixRoot(options.shell);
		if (posixRoot) {
			ctx.posixRoot = canonical(pathApi.resolve(posixRoot), ctx).at(-1) ?? pathApi.resolve(posixRoot);
			ctx.posixMounts =
				options.posixMounts ?? loadWindowsPosixMounts(ctx.posixRoot, path.win32, { accountIdentity });
		} else if (options.posixMounts) {
			ctx.posixMounts = options.posixMounts;
		}
	}
	if (!options.brushBash && options.shell && !SHELLS.has(executable(options.shell, ctx))) {
		ctx.unmodeledScope = "recursive deletion cannot be checked for the configured shell";
	}
	if (options.remoteTerminal) {
		ctx.unmodeledScope = "the external terminal's home directory and platform cannot be verified";
	}
	if (options.loginShell) {
		// Login profiles and rc files can define shell functions that replace rm,
		// find, cd and other commands after preflight has inspected the command text.
		ctx.unmodeledScope = "login shell startup files can redefine deletion commands";
	}
	const sessionRoot = options.sessionRoot === undefined ? undefined : pathApi.resolve(options.sessionRoot);
	const homes = new Set([ctx.accountHome]);
	if (options.inheritedHome && pathApi.isAbsolute(options.inheritedHome)) {
		const resolvedHome = resolveWindowsPosixTarget(options.inheritedHome, ctx);
		if ("problem" in resolvedHome || (ctx.windows && /^\/(?!\/)/u.test(resolvedHome.host))) {
			ctx.unmodeledScope ??= "the inherited home path cannot be mapped for this shell";
		} else {
			homes.add(pathApi.resolve(resolvedHome.host));
		}
	}
	ctx.targets = protectedTargets(cwd, homes, sessionRoot, ctx);
	const env = normalizeGuardEnvironment(options.env ?? process.env, windows);
	env.PWD = undefined;
	const bashopts = new Set((env.BASHOPTS ?? "").split(":").filter(Boolean));
	const shellopts = new Set((env.SHELLOPTS ?? "").split(":").filter(Boolean));
	const initialCwds = canonical(cwd, ctx);
	for (const initialCwd of initialCwds) {
		const limit = recordCwd(ctx, initialCwd);
		if (limit) return { block: true, reason: limit };
	}
	const state: State = {
		vars: new Map(),
		env,
		cwds: initialCwds,
		pendingCwds: [],
		pendingPwds: [],
		cwdUnknown: false,
		globOptions: {
			nocaseglob: bashopts.has("nocaseglob"),
			globstar: bashopts.has("globstar"),
			unknown: bashopts.has("globasciiranges"),
		},
		xtrace: shellopts.has("xtrace"),
		physicalDirectory: shellopts.has("physical"),
		traps: new Map(),
	};
	// Login shells read startup files after this environment is captured, so a
	// profile can still assign shell-local state such as CDPATH before the
	// command runs. The unmodeled scope above keeps recursive deletions refused.
	if (options.loginShell) state.vars.set("CDPATH", [unknown()]);
	if (hasActiveBashEnv(state)) {
		ctx.unmodeledScope ??= "BASH_ENV startup files can redefine deletion commands";
	}
	// The marker stands only for unknown text the guard itself inserts.
	// PTY paths may execute the raw command; also check the executor's prefixed form.
	const scripts = options.prefix ? [command, `${options.prefix} ${command}`] : [command];
	try {
		for (const script of scripts) {
			const reason = checkScript(script, options.prefix ? cloneState(state) : state, ctx, 0);
			if (reason) return { block: true, reason };
		}
	} catch (error) {
		if (!(error instanceof ExpansionLimitError)) throw error;
		return { block: true, reason: refusal("the analysis limit for expanded text was exceeded") };
	}
	return { block: false, requiresFreshShell: ctx.requiresFreshShell };
}
