/**
 * Read confinement for the `/fresh-audit` critic.
 *
 * The audit's file tools (`read`, `search`, `find`, `ast_grep`) accept
 * absolute paths, `~`, `file://` URLs, web URLs, and internal resources. The
 * premise audit only needs the audited workspace, so every path-bearing
 * argument must resolve inside it, after symlinks, or be a session-scoped
 * `artifact://` reference. Bash is already limited to read-only git
 * subcommands; the guard also refuses the git options that read or write files
 * outside the repository. The guard runs as a `tool_call` hook in the critic's
 * own session, before the tool executes.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionFactory } from "../extensibility/extensions/types";
import { isReadableUrlPath } from "../tools/fetch";
import {
	expandPath,
	normalizePathLikeInput,
	parseFindPattern,
	parseSearchPath,
	resolveReadPath,
} from "../tools/path-utils";

/** Path-bearing argument of each confined tool, and how the tool splits globs. */
const CONFINED_TOOLS: Record<string, { argument: "path" | "paths"; globs: "none" | "search" | "find" }> = {
	read: { argument: "path", globs: "none" },
	search: { argument: "paths", globs: "search" },
	ast_grep: { argument: "paths", globs: "search" },
	find: { argument: "paths", globs: "find" },
};

/**
 * git options that read or write a file named by their value: `--no-index`
 * diffs arbitrary paths, `--contents` blames an arbitrary file, `--output`
 * writes the result to a file, `--ignore-revs-file` / `-S` (blame) and
 * `--exclude-from` / `--exclude-per-directory` / `-X` (ls-files) parse a file,
 * and `-O` reads a diff order file. Long options are matched by prefix because
 * git accepts unambiguous abbreviations; short letters are matched anywhere in a
 * clustered word (`-wS<file>`) because git splits clusters.
 */
const FORBIDDEN_GIT_LONG_OPTIONS = [
	"--no-index",
	"--contents",
	"--output",
	"--ignore-revs-file",
	"--exclude-from",
	"--exclude-per-directory",
	"--orderfile",
];
const FORBIDDEN_GIT_SHORT_LETTERS = ["O", "X"];
const FORBIDDEN_BLAME_SHORT_LETTERS = ["S"];

/** Whether `word` names a filesystem location outside `root` (absolute, home, or climbing out). */
function leavesRoot(word: string, root: string, realRoot: string): boolean {
	if (word.startsWith("~") || path.isAbsolute(word) || /^[a-z]:/i.test(word) || word.startsWith("\\\\")) return true;
	// `<rev>:<path>` still resolves inside the root; git decides `--no-index` lexically, so a
	// `:`-named component that climbs out (`ab:/../../etc/passwd`) must not be exempt.
	const absolute = path.resolve(root, word);
	return !isWithin(root, absolute) || !isWithin(realRoot, physicalPath(absolute));
}

/**
 * Refusal reason for a bash command that reaches outside the repository. The
 * prefix allowlist already limits bash to single read-only git subcommands;
 * this also refuses file-reading git options and any operand that names a
 * path outside the workspace (git falls back to `--no-index` for those).
 */
function checkBashCommand(input: Record<string, unknown>, root: string, realRoot: string): string | undefined {
	const command = input.command;
	if (typeof command !== "string") return "bash requires a command string";
	// The bash tool expands `scheme://` internal URLs (memory://, rule://, local://, ...) and `local:/` to host paths.
	if (command.includes("://") || /local:\//i.test(command)) {
		return "bash commands may not contain URLs or internal resources (`://`, `local:/`)";
	}
	// Operands are checked against the root; git would resolve them against another cwd.
	if (input.cwd !== undefined && (typeof input.cwd !== "string" || path.resolve(root, input.cwd) !== root)) {
		return `bash must run in the audited workspace root ${root}`;
	}
	const words = command
		.trim()
		.split(/\s+/)
		.map(word => word.replace(/['"\\]/g, ""))
		.filter(word => word.length > 0);
	const subcommand = words[1];
	let operandsOnly = false;
	for (const word of words.slice(2)) {
		if (word === "--") {
			operandsOnly = true;
			continue;
		}
		if (operandsOnly) {
			if (leavesRoot(word, root, realRoot)) return `${word} names a path outside the audited workspace ${root}`;
			continue;
		}
		if (word.startsWith("--") && word.length > 2) {
			const [name, value] = word.split(/=(.*)/s, 2);
			if (FORBIDDEN_GIT_LONG_OPTIONS.some(option => option.startsWith(name))) {
				return `git ${name} reads or writes files outside the audited repository`;
			}
			if (value !== undefined && leavesRoot(value, root, realRoot)) {
				return `${word} names a path outside the audited workspace ${root}`;
			}
			continue;
		}
		if (word.startsWith("-") && word.length > 1) {
			// The cluster's tail may be an attached value; refusing a letter inside a value only costs a retry.
			const forbidden = [
				...FORBIDDEN_GIT_SHORT_LETTERS,
				...(subcommand === "blame" ? FORBIDDEN_BLAME_SHORT_LETTERS : []),
			];
			const letter = forbidden.find(option => word.slice(1).includes(option));
			if (letter) {
				return `git -${letter} (in ${word}) reads files outside the audited repository; pass search values as separate words`;
			}
			continue;
		}
		if (leavesRoot(word, root, realRoot)) return `${word} names a path outside the audited workspace ${root}`;
	}
	return undefined;
}

/** `scheme:` of a URL or internal resource; a single letter is a Windows drive, not a scheme. */
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]+:/i;

function isWithin(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Real path of `target`, resolving symlinks through its nearest existing ancestor. */
function physicalPath(target: string): string {
	const tail: string[] = [];
	let current = target;
	for (;;) {
		try {
			return path.join(fs.realpathSync(current), ...tail);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			const parent = path.dirname(current);
			if (parent === current) return target;
			tail.unshift(path.basename(current));
			current = parent;
		}
	}
}

function realRootOf(root: string): string {
	try {
		return fs.realpathSync(root);
	} catch {
		return root;
	}
}

/** Directory a tool actually walks for `candidate`, plus the glob applied under it. */
function scopeOf(candidate: string, globs: "none" | "search" | "find"): { base: string; glob?: string } {
	if (globs === "search") {
		const parsed = parseSearchPath(candidate);
		return { base: parsed.basePath, ...(parsed.glob ? { glob: parsed.glob } : {}) };
	}
	if (globs === "find") {
		const parsed = parseFindPattern(candidate);
		return { base: parsed.basePath, ...(parsed.hasGlob ? { glob: parsed.globPattern } : {}) };
	}
	return { base: candidate };
}

function checkPath(raw: string, globs: "none" | "search" | "find", root: string, realRoot: string): string | undefined {
	const value = normalizePathLikeInput(raw);
	if (value.length === 0) return undefined;
	const expanded = expandPath(value);
	// Artifact ids resolve only against this audit session's own artifact store.
	if (/^artifact:\/\//i.test(expanded)) return undefined;
	const refusal = `${raw} is outside the audited workspace ${root}`;
	if (SCHEME_PATTERN.test(expanded) || isReadableUrlPath(expanded))
		return `${refusal} (URLs and internal resources other than artifact:// are not readable)`;
	// Every `:`-delimited prefix is a candidate: read selectors (`a.ts:10-20`) and archive or
	// SQLite members (`a.zip:inner`) are opened through that prefix.
	const candidates = [expanded];
	for (let colon = expanded.indexOf(":"); colon > 0; colon = expanded.indexOf(":", colon + 1)) {
		candidates.push(expanded.slice(0, colon));
	}
	let found = false;
	for (const candidate of candidates) {
		const { base, glob } = scopeOf(candidate, globs);
		if (glob?.includes("..")) return `${refusal} (glob climbs out of its base directory)`;
		const absolute = path.resolve(root, base);
		if (!isWithin(root, absolute) || !isWithin(realRoot, physicalPath(absolute))) return refusal;
		if (globs !== "none") continue;
		// `read` retries a missing literal as shell-unescaped, NFD, and curly-quote variants;
		// check the path it will actually open.
		const opened = resolveReadPath(candidate, root);
		if (!isWithin(root, opened) || !isWithin(realRoot, physicalPath(opened))) return refusal;
		if (fs.existsSync(opened)) found = true;
	}
	// A missing path would send `read` to its fuzzy suffix-match fallback; refuse it instead.
	if (globs === "none" && !found) return `${raw} does not exist in the audited workspace ${root}`;
	return undefined;
}

/**
 * Refusal reason for a critic tool call whose path arguments leave `root`,
 * or undefined when the call stays inside it. Malformed path arguments are
 * refused rather than passed through.
 */
export function checkFreshAuditToolCall(toolName: string, input: unknown, root: string): string | undefined {
	const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
	const lexicalRoot = path.resolve(root);
	if (toolName === "bash") {
		try {
			return checkBashCommand(args, lexicalRoot, realRootOf(lexicalRoot));
		} catch (error) {
			return `bash command could not be verified inside the audited workspace: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	const confined = CONFINED_TOOLS[toolName];
	if (!confined) return undefined;
	const realRoot = realRootOf(lexicalRoot);
	const value = args[confined.argument];
	if (value === undefined) {
		// `read` requires a path; the others default to the workspace root.
		return confined.argument === "path" ? `${toolName} requires a workspace path` : undefined;
	}
	const paths = confined.argument === "path" ? [value] : value;
	if (!Array.isArray(paths) || paths.some(item => typeof item !== "string")) {
		return `${toolName} path arguments must be strings inside the audited workspace`;
	}
	try {
		for (const item of paths as string[]) {
			const refusal = checkPath(item, confined.globs, lexicalRoot, realRoot);
			if (refusal) return refusal;
		}
	} catch (error) {
		return `${toolName} path could not be verified inside the audited workspace: ${error instanceof Error ? error.message : String(error)}`;
	}
	return undefined;
}

/** `tool_call` hook confining the critic's file tools to `root`. */
export function freshAuditWorkspaceGuard(root: string): ExtensionFactory {
	return api => {
		api.on("tool_call", event => {
			let reason: string | undefined;
			try {
				reason = checkFreshAuditToolCall(event.toolName, event.input, root);
			} catch (error) {
				reason = `fresh-audit workspace guard failed: ${error instanceof Error ? error.message : String(error)}`;
			}
			return reason ? { block: true, reason } : undefined;
		});
	};
}
