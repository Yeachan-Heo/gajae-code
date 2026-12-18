/**
 * Read confinement for the `/fresh-audit` critic.
 *
 * The audit's file tools (`read`, `search`, `find`) accept
 * absolute paths, `~`, `file://` URLs, web URLs, and internal resources. The
 * premise audit only needs the audited workspace, so every path-bearing
 * argument must resolve inside it, after symlinks. Only `read` can use a
 * session-scoped `artifact://` reference. The guard runs as a `tool_call` hook in the
 * critic's own session, before the tool executes.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionFactory } from "../extensibility/extensions/types";
import { InternalUrlRouter } from "../internal-urls";
import { parseArchivePathCandidates } from "../tools/archive-reader";
import { parseConflictUri } from "../tools/conflict-detect";
import { isReadableUrlPath } from "../tools/fetch";
import {
	expandPath,
	normalizeFindPathInput,
	normalizePathLikeInput,
	parseFindPattern,
	parseSearchPath,
	resolveToCwd,
	splitPathAndSel,
} from "../tools/path-utils";
import { parseSqlitePathCandidates } from "../tools/sqlite-reader";

/** Path-bearing argument of each confined tool, and how the tool splits globs. */
const CONFINED_TOOLS: Record<string, { argument: "path" | "paths"; globs: "none" | "search" | "find" }> = {
	read: { argument: "path", globs: "none" },
	search: { argument: "paths", globs: "search" },
	find: { argument: "paths", globs: "find" },
};

/** `scheme:` of a URL or internal resource; a single letter is a Windows drive, not a scheme. */
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]+:/i;

function isWithin(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Detect UNC and device paths before path normalization can collapse their prefix. */
function isNetworkPath(target: string): boolean {
	return /^[\\/]{2}/.test(target);
}

const MAX_SYMLINK_HOPS = 40;

function splitComponents(target: string): string[] {
	return target.split(process.platform === "win32" ? /[\\/]+/ : /\/+/).filter(Boolean);
}

/** Preserve `..` after each component: a symlink must be checked before its parent is applied. */
function componentsBelow(root: string, target: string): string[] | undefined {
	if (isNetworkPath(target) || !path.isAbsolute(target) || !isWithin(root, target)) return undefined;
	const prefix = splitComponents(root);
	const components = splitComponents(target);
	// Search and find compute the common base of a paths array with case-sensitive comparison.
	// Require exact prefix spelling even on Windows so that base cannot land above the workspace.
	for (let i = 0; i < prefix.length; i++) {
		if (components[i] !== prefix[i]) return undefined;
	}
	return components.slice(prefix.length);
}

/**
 * Resolve an absolute path without following unchecked links. Keep any
 * nonexistent tail. A `..` written in the path itself is refused: Windows
 * drops `dir\\..` lexically before following `dir`, POSIX follows `dir` first,
 * so no single walk matches both. `..` inside a link target is followed the way
 * the link resolves.
 */
function physicalPath(target: string, root = path.parse(target).root, realRoot = root): string | undefined {
	let components = componentsBelow(root, target);
	if (!components || components.includes("..")) return undefined;
	let current = realRoot;
	let hops = 0;
	while (components.length > 0) {
		const component = components.shift() as string;
		if (component === ".") continue;
		if (component === "..") {
			if (current === realRoot) return undefined;
			current = path.dirname(current);
			continue;
		}
		const next = path.join(current, component);
		let stats: fs.Stats;
		try {
			stats = fs.lstatSync(next);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			// Below a missing component nothing can be walked, so a `..` there would only resolve lexically.
			if (components.includes("..")) return undefined;
			const unresolved = path.join(next, ...components);
			return isWithin(realRoot, unresolved) ? unresolved : undefined;
		}
		if (!stats.isSymbolicLink()) {
			current = next;
			continue;
		}
		if (++hops > MAX_SYMLINK_HOPS) return undefined;
		const link = fs.readlinkSync(next);
		if (isNetworkPath(link)) return undefined;
		if (path.isAbsolute(link)) {
			const destination = componentsBelow(realRoot, link) ?? componentsBelow(root, link);
			if (!destination) return undefined;
			current = realRoot;
			components = [...destination, ...components];
		} else {
			if (!isWithin(realRoot, path.resolve(current, link))) return undefined;
			components = [...splitComponents(link), ...components];
		}
	}
	return current;
}

function realRootOf(root: string): string {
	const resolved = isNetworkPath(root) ? undefined : physicalPath(path.resolve(root));
	if (resolved === undefined) throw new Error(`Could not safely resolve the audited workspace ${root}`);
	return resolved;
}

/**
 * Where `target` (an absolute path) is on disk when it resolves inside the
 * workspace `root` without following a link out of it; undefined otherwise. A
 * nonexistent tail is kept. Throws when the workspace itself cannot be resolved
 * safely or a component cannot be inspected.
 */
export function workspacePhysicalPath(target: string, root: string): string | undefined {
	return physicalPath(target, path.resolve(root), realRootOf(root));
}

/**
 * Whether a glob has a `..` path component, which would climb out of its base
 * directory, with `/` or `\` as the separator or as a brace alternative
 * (`{..,x}`). Dots inside a name (`foo..*.ts`) are not one.
 */
function climbsOut(glob: string): boolean {
	return glob.split(/[\\/{},]/).includes("..");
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
	return { base: splitPathAndSel(candidate).path };
}

function checkPath(
	input: string,
	globs: "none" | "search" | "find",
	root: string,
	realRoot: string,
): string | undefined {
	const refusal = `${input} is outside the audited workspace ${root}`;
	if (!input || normalizePathLikeInput(input) !== input) return `${refusal} (use a literal workspace path)`;
	// Find walks its input with every `\` turned into `/`; check exactly the spelling it walks.
	const raw = globs === "find" ? normalizeFindPathInput(input) : input;
	if (expandPath(raw) !== raw) return `${refusal} (use a literal workspace path)`;
	if (isNetworkPath(input) || isNetworkPath(raw)) return refusal;
	// Read recognizes conflict URIs even with an unrelated path prefix, before routing artifacts.
	if (globs === "none" && parseConflictUri(raw)) return `${refusal} (use the file path with :conflicts)`;
	// Read resolves an artifact in its own store. Search and find would pass that backing path
	// into their filesystem scope, which can move the common base of a paths array outside the workspace.
	if (globs === "none" && /^artifact:\/\//i.test(raw)) return undefined;
	if (globs !== "find" && parseArchivePathCandidates(raw).some(candidate => candidate.archivePath !== raw)) {
		return `${refusal} (archive member selectors are not available to the premise audit)`;
	}
	// Opening a database can also open its journal or WAL sidecars, which are not checked paths.
	if (globs === "none" && parseSqlitePathCandidates(raw).length > 0) {
		return `${refusal} (SQLite reads are not available to the premise audit)`;
	}
	const { base, glob } = scopeOf(raw, globs);
	if (SCHEME_PATTERN.test(base) || isReadableUrlPath(raw) || InternalUrlRouter.instance().canHandle(raw)) {
		return `${refusal} (URLs and internal resources are not workspace paths)`;
	}
	if (expandPath(base) !== base) return `${refusal} (use a literal workspace path)`;
	if (glob !== undefined && climbsOut(glob)) return `${refusal} (glob climbs out of its base directory)`;
	if (globs === "search" && glob !== undefined && raw.includes("\\")) return `${refusal} (use '/' in globs)`;
	const absolute = resolveToCwd(base, root);
	if (physicalPath(absolute, root, realRoot) === undefined) return refusal;
	if (globs === "none") {
		// Match resolveReadPath's first probe exactly, including a trailing slash on a file.
		// Never call that resolver here: a missing literal would make it probe alternate spellings.
		try {
			fs.accessSync(absolute, fs.constants.F_OK);
		} catch {
			return `${raw} does not exist in the audited workspace ${root}`;
		}
	}
	return undefined;
}

/**
 * Refuse bash and file tool calls with malformed or out-of-workspace paths.
 * Return undefined for calls this guard does not block.
 */
export function checkFreshAuditToolCall(toolName: string, input: unknown, root: string): string | undefined {
	if (toolName === "bash") return "bash is not available to the premise audit";
	const args = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
	const lexicalRoot = path.resolve(root);
	const confined = CONFINED_TOOLS[toolName];
	if (!confined) return undefined;
	const value = args[confined.argument];
	if (value === undefined && toolName !== "search") {
		return `${toolName} requires a workspace path`;
	}
	// Search defaults to the workspace root, which still needs verification.
	const paths = value === undefined ? ["."] : confined.argument === "path" ? [value] : value;
	if (!Array.isArray(paths) || paths.length === 0 || paths.some(item => typeof item !== "string")) {
		return `${toolName} path arguments must be strings inside the audited workspace`;
	}
	try {
		const realRoot = realRootOf(root);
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
