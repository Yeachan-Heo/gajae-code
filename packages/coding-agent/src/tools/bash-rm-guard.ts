/**
 * Refuse recursive deletions whose target is the filesystem root, the user's
 * home directory, the session root, or a directory that contains the working
 * directory (issue #8338).
 *
 * A per-command assignment such as `HOME=$(mktemp -d) cmd` changes HOME only
 * for that command, so a following `rm -rf "$HOME"` still removes the real
 * home directory. This guard therefore expands `$HOME`, `${HOME}` and `~`
 * with the agent process's own home directory and ignores assignments in the
 * command text.
 *
 * Covered: `rm` with `-r`, `-R` or `--recursive`, and `find <start> ... -delete`,
 * including behind common wrappers (`sudo`, `env`, `command`, `nohup`, ...) and
 * inside `sh -c`/`bash -c` strings. An operand that mentions the home directory
 * but cannot be resolved statically (another variable, a command substitution)
 * is refused rather than guessed. This is best-effort static analysis, not a
 * sandbox: interpreter one-liners and scripts are out of its reach.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface RecursiveDeleteGuardOptions {
	/** Directory the command runs in. */
	cwd: string;
	/** Root of the agent session; deleting it is refused. */
	sessionRoot?: string;
	/** The agent process's home directory. Defaults to `os.homedir()`. */
	home?: string;
}

export interface RecursiveDeleteGuardResult {
	block: boolean;
	reason?: string;
}

/** One shell word. `value` is undefined when the word cannot be resolved statically. */
interface Word {
	value: string | undefined;
	mentionsHome: boolean;
	/** An unquoted glob character appears in the word. */
	globbed: boolean;
}

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);
const WRAPPERS = new Set([
	"sudo",
	"doas",
	"command",
	"builtin",
	"exec",
	"nohup",
	"nice",
	"time",
	"env",
	"setsid",
	"timeout",
]);
const OPTIONS_WITH_ARGUMENT: Record<string, Set<string>> = {
	sudo: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U"]),
	doas: new Set(["-u", "-C"]),
	nice: new Set(["-n"]),
	env: new Set(["-u", "-C", "-S"]),
	timeout: new Set(["-k", "-s"]),
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u;
const MAX_DEPTH = 4;

/** Splits a command into simple commands, each a list of words. */
function splitCommands(command: string, home: string): Word[][] {
	const commands: Word[][] = [];
	let words: Word[] = [];
	let value: string | undefined = "";
	let mentionsHome = false;
	let globbed = false;
	let started = false;
	// The word after `<` or `>` names a redirection target, not an argument.
	let redirectTarget = false;

	const endWord = () => {
		if (started && !redirectTarget) words.push({ value, mentionsHome, globbed });
		if (started) redirectTarget = false;
		value = "";
		mentionsHome = false;
		globbed = false;
		started = false;
	};
	const endCommand = () => {
		endWord();
		if (words.length > 0) commands.push(words);
		words = [];
	};
	const append = (text: string | undefined) => {
		value = value === undefined || text === undefined ? undefined : value + text;
		started = true;
	};
	// Reads `$NAME`, `${NAME}`, `$(...)` or `` `...` `` at `index` and returns the index of its last character.
	const readExpansion = (index: number): number => {
		const next = command[index + 1];
		if (command[index] === "`" || next === "(") {
			const close = command[index] === "`" ? "`" : ")";
			let depth = 0;
			let end = index + 1;
			for (; end < command.length; end += 1) {
				if (close === ")" && command[end] === "(") depth += 1;
				if (command[end] === close && (close === "`" ? end > index : --depth === 0)) break;
			}
			append(undefined);
			return end;
		}
		let name = "";
		let end = index + 1;
		if (next === "{") {
			const close = command.indexOf("}", index + 2);
			if (close === -1) {
				append(undefined);
				return command.length;
			}
			name = command.slice(index + 2, close);
			end = close;
		} else {
			while (end < command.length && /[A-Za-z0-9_]/u.test(command[end]!)) {
				name += command[end];
				end += 1;
			}
			end -= 1;
			if (name === "") {
				append("$");
				return index;
			}
		}
		if (name === "HOME") {
			mentionsHome = true;
			append(home);
		} else {
			if (name.startsWith("HOME")) mentionsHome = true;
			append(undefined);
		}
		return end;
	};

	let quote: "'" | '"' | null = null;
	for (let index = 0; index < command.length; index += 1) {
		const char = command[index]!;
		if (quote === "'") {
			if (char === "'") quote = null;
			else append(char);
			continue;
		}
		if (quote === '"') {
			if (char === '"') quote = null;
			else if (char === "\\" && index + 1 < command.length) append(command[++index]);
			else if (char === "$" || char === "`") index = readExpansion(index);
			else append(char);
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			started = true;
		} else if (char === "\\") {
			if (command[index + 1] === "\n") index += 1;
			else if (index + 1 < command.length) append(command[++index]);
		} else if (char === "$" || char === "`") {
			index = readExpansion(index);
		} else if (char === "~" && !started) {
			let user = "";
			while (index + 1 < command.length && /[A-Za-z0-9_.-]/u.test(command[index + 1]!)) user += command[++index];
			mentionsHome = true;
			append(user === "" ? home : undefined);
		} else if (";&|\n()".includes(char)) {
			endCommand();
			redirectTarget = false;
		} else if (char === "<" || char === ">") {
			// `2>file` keeps the descriptor number in the current word; drop it.
			if (started && value !== undefined && /^\d+$/u.test(value)) started = false;
			endWord();
			redirectTarget = true;
		} else if (/\s/u.test(char)) {
			endWord();
		} else {
			if ("*?[".includes(char)) globbed = true;
			append(char);
		}
	}
	endCommand();
	return commands;
}

/** Drops leading assignments and wrapper commands, returning the words of the command that actually runs. */
function unwrap(words: Word[]): Word[] {
	let index = 0;
	while (index < words.length) {
		const word = words[index]!.value;
		if (word !== undefined && ASSIGNMENT.test(word)) {
			index += 1;
			continue;
		}
		const name = word === undefined ? undefined : path.basename(word);
		if (name === undefined || !WRAPPERS.has(name)) break;
		index += 1;
		const withArgument = OPTIONS_WITH_ARGUMENT[name];
		while (index < words.length) {
			const option = words[index]!.value;
			if (option === undefined || !option.startsWith("-")) break;
			index += option === "--" ? 1 : withArgument?.has(option) ? 2 : 1;
			if (option === "--") break;
		}
		// `timeout DURATION command ...`
		if (name === "timeout") index += 1;
	}
	return words.slice(index);
}

function recursiveRmOperands(args: Word[]): Word[] | undefined {
	let recursive = false;
	const operands: Word[] = [];
	let optionsEnded = false;
	for (const arg of args) {
		const text = arg.value;
		if (!optionsEnded && text === "--") {
			optionsEnded = true;
		} else if (!optionsEnded && text?.startsWith("--") && text.length > 2) {
			if (text === "--recursive") recursive = true;
		} else if (!optionsEnded && text?.startsWith("-") && text.length > 1) {
			if (/[rR]/u.test(text.slice(1))) recursive = true;
		} else {
			operands.push(arg);
		}
	}
	return recursive ? operands : undefined;
}

function findDeleteStarts(args: Word[]): Word[] | undefined {
	if (!args.some(arg => arg.value === "-delete")) return undefined;
	const starts: Word[] = [];
	for (const arg of args) {
		const text = arg.value;
		if (text !== undefined && (text.startsWith("-") || text === "(" || text === "!")) {
			if (["-H", "-L", "-P"].includes(text)) continue;
			break;
		}
		starts.push(arg);
	}
	return starts.length > 0 ? starts : [{ value: ".", mentionsHome: false, globbed: false }];
}

function canonical(target: string): string[] {
	const resolved = path.resolve(target);
	try {
		const real = fs.realpathSync(resolved);
		return real === resolved ? [resolved] : [resolved, real];
	} catch {
		return [resolved];
	}
}

function describeProtected(target: string, home: string, sessionRoot: string | undefined): string {
	if (target === path.parse(target).root) return "the filesystem root";
	if (target === home) return "the home directory";
	if (sessionRoot !== undefined && target === sessionRoot) return "the session root";
	return "a directory that contains the working directory";
}

function protectedTargets(
	options: Required<Pick<RecursiveDeleteGuardOptions, "cwd" | "home">> & { sessionRoot?: string },
) {
	const targets = new Set<string>();
	for (const candidate of [options.home, options.sessionRoot].filter((entry): entry is string => !!entry)) {
		for (const form of canonical(candidate)) targets.add(form);
	}
	for (const cwd of canonical(options.cwd)) {
		let current = path.dirname(cwd);
		while (true) {
			targets.add(current);
			const parent = path.dirname(current);
			if (parent === current) break;
			current = parent;
		}
	}
	return targets;
}

function checkOperand(
	operand: Word,
	cwd: string,
	home: string,
	sessionRoot: string | undefined,
	targets: Set<string>,
): string | undefined {
	if (operand.value === undefined) {
		return operand.mentionsHome
			? "its target mentions the home directory but cannot be resolved before running"
			: undefined;
	}
	let target = operand.value;
	// `dir/*` and `dir/.*` empty `dir`, which is as destructive as removing it.
	if (operand.globbed) {
		const parts = target.split("/");
		const last = parts.pop() ?? "";
		if (!/^\.?\*+$/u.test(last)) return undefined;
		target = parts.join("/") || "/";
	}
	// `rm -r link` removes a symlink, not what it points to, so only the parent directory is resolved.
	const resolved = path.resolve(cwd, target);
	const parent = path.dirname(resolved);
	const forms =
		parent === resolved ? [resolved] : canonical(parent).map(dir => path.join(dir, path.basename(resolved)));
	for (const form of new Set([resolved, ...forms])) {
		if (targets.has(form)) return `it would delete ${describeProtected(form, home, sessionRoot)} (${form})`;
	}
	return undefined;
}

function checkCommands(
	command: string,
	options: Required<Pick<RecursiveDeleteGuardOptions, "cwd" | "home">> & { sessionRoot?: string },
	targets: Set<string>,
	depth: number,
): string | undefined {
	for (const words of splitCommands(command, options.home)) {
		const [name, ...args] = unwrap(words);
		const program = name?.value === undefined ? undefined : path.basename(name.value);
		if (program === undefined) continue;
		if (SHELLS.has(program) && depth < MAX_DEPTH) {
			const flag = args.findIndex(arg => arg.value !== undefined && /^-[a-z]*c[a-z]*$/u.test(arg.value));
			const script = flag === -1 ? undefined : args[flag + 1]?.value;
			if (script !== undefined) {
				const nested = checkCommands(script, options, targets, depth + 1);
				if (nested) return nested;
			}
			continue;
		}
		const operands =
			program === "rm" ? recursiveRmOperands(args) : program === "find" ? findDeleteStarts(args) : undefined;
		for (const operand of operands ?? []) {
			const problem = checkOperand(operand, options.cwd, options.home, options.sessionRoot, targets);
			if (problem)
				return `Blocked: recursive deletion refused because ${problem}. Delete a specific subdirectory instead.`;
		}
	}
	return undefined;
}

export function checkRecursiveDeletion(
	command: string,
	options: RecursiveDeleteGuardOptions,
): RecursiveDeleteGuardResult {
	const resolved = {
		cwd: path.resolve(options.cwd),
		home: path.resolve(options.home ?? os.homedir()),
		sessionRoot: options.sessionRoot === undefined ? undefined : path.resolve(options.sessionRoot),
	};
	const reason = checkCommands(command, resolved, protectedTargets(resolved), 0);
	return reason ? { block: true, reason } : { block: false };
}
