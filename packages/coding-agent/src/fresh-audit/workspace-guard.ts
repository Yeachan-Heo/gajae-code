/**
 * Read confinement for the `/fresh-audit` critic.
 *
 * The audit's file tools (`read`, `search`, `find`, `ast_grep`) accept
 * absolute paths, `~`, `file://` URLs, web URLs, and internal resources. The
 * premise audit only needs the audited workspace, so every path-bearing
 * argument must resolve inside it, after symlinks, or be a session-scoped
 * `artifact://` reference. The guard runs as a `tool_call` hook in the
 * critic's own session, before the tool executes.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionFactory } from "../extensibility/extensions/types";
import { isReadableUrlPath } from "../tools/fetch";
import {
	expandPath,
	normalizeFindPathInput,
	normalizePathLikeInput,
	parseFindPattern,
	parseSearchPath,
	resolveReadPath,
	resolveToCwd,
} from "../tools/path-utils";

/** Path-bearing argument of each confined tool, and how the tool splits globs. */
const CONFINED_TOOLS: Record<string, { argument: "path" | "paths"; globs: "none" | "search" | "find" }> = {
	read: { argument: "path", globs: "none" },
	search: { argument: "paths", globs: "search" },
	ast_grep: { argument: "paths", globs: "search" },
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
	for (let i = 0; i < prefix.length; i++) {
		const component = components[i];
		const matches =
			process.platform === "win32" ? component?.toLowerCase() === prefix[i].toLowerCase() : component === prefix[i];
		if (!matches) return undefined;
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
	return { base: candidate };
}

function checkPath(raw: string, globs: "none" | "search" | "find", root: string, realRoot: string): string | undefined {
	const value = globs === "find" ? normalizeFindPathInput(raw) : normalizePathLikeInput(raw);
	if (value.length === 0) return undefined;
	const expanded = expandPath(value);
	// Artifact ids resolve only against this audit session's own artifact store.
	if (/^artifact:\/\//i.test(expanded)) return undefined;
	const refusal = `${raw} is outside the audited workspace ${root}`;
	if (SCHEME_PATTERN.test(expanded) || isReadableUrlPath(expanded))
		return `${refusal} (URLs and internal resources other than artifact:// are not readable)`;
	// Every `:`-delimited prefix is a candidate: read selectors (`a.ts:10-20`) and archive or
	// SQLite members (`a.zip:inner`) are opened through that prefix.
	const candidates = [value];
	for (let colon = value.indexOf(":"); colon > 0; colon = value.indexOf(":", colon + 1)) {
		candidates.push(value.slice(0, colon));
	}
	let found = false;
	for (const candidate of candidates) {
		const { base, glob } = scopeOf(candidate, globs);
		if (glob !== undefined && climbsOut(glob)) return `${refusal} (glob climbs out of its base directory)`;
		const absolute = resolveToCwd(base, root);
		if (physicalPath(absolute, root, realRoot) === undefined) return refusal;
		if (globs !== "none") continue;
		// `read` retries a missing literal as shell-unescaped, NFD, and curly-quote variants;
		// check the path it will actually open.
		const opened = resolveReadPath(candidate, root);
		if (physicalPath(opened, root, realRoot) === undefined) return refusal;
		if (fs.existsSync(opened)) found = true;
	}
	// A missing path would send `read` to its fuzzy suffix-match fallback; refuse it instead.
	if (globs === "none" && !found) return `${raw} does not exist in the audited workspace ${root}`;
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
	if (value === undefined && confined.argument === "path") {
		return `${toolName} requires a workspace path`;
	}
	// Omitted `paths` default to the workspace root, which still needs verification.
	const paths = value === undefined ? [] : confined.argument === "path" ? [value] : value;
	if (!Array.isArray(paths) || paths.some(item => typeof item !== "string")) {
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
