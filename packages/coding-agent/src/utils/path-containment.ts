import * as fs from "node:fs";
import * as path from "node:path";
import * as nativeBindings from "@gajae-code/natives";

/**
 * Path API accepted by the containment helpers. Callers normally leave this
 * unset; tests inject `path.win32` (or equivalent semantics) on other hosts.
 */
export type PathContainmentPathApi = Pick<
	typeof path.posix,
	"resolve" | "isAbsolute" | "parse" | "join" | "dirname" | "basename"
> & { readonly sep: string };

export interface PathContainmentOptions {
	platform?: NodeJS.Platform;
	pathApi?: PathContainmentPathApi;
	/** Canonicalize through the existing ancestor; tests may inject Windows spelling semantics. */
	canonicalize?: (target: string, pathApi: PathContainmentPathApi) => string;
	/** Directory case-sensitivity probe; defaults to the Windows native query. */
	directoryCaseSensitive?: (directoryPath: string) => boolean | undefined;
	/** Physical identity probe; undefined means the answer is not known. */
	samePhysicalObject?: (left: string, right: string) => boolean | undefined;
	/** Windows ordinal case-fold probe; defaults to the native Windows binding. */
	caseFold?: (value: string) => string | undefined;
}

/** Test seam for hosts that cannot exercise Windows filesystem semantics directly. */
export const PathContainmentTestHooks: { options?: PathContainmentOptions } = {};

interface ResolvedPathContainmentOptions {
	platform: NodeJS.Platform;
	pathApi: PathContainmentPathApi;
	canonicalize: (target: string, pathApi: PathContainmentPathApi) => string;
	directoryCaseSensitive: (directoryPath: string) => boolean | undefined;
	samePhysicalObject: (left: string, right: string) => boolean | undefined;
	caseFold: (value: string) => string | undefined;
}

function defaultCanonicalize(target: string, pathApi: PathContainmentPathApi): string {
	// Resolve through the nearest existing ancestor so aliases (symlinks,
	// case-insensitive spellings, 8.3 names) cannot hide a containment change.
	const resolved = pathApi.resolve(target);
	const tail: string[] = [];
	let current = resolved;
	for (;;) {
		try {
			const real = fs.realpathSync(current);
			return tail.length === 0 ? real : pathApi.join(real, ...tail.reverse());
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
			const parent = pathApi.dirname(current);
			if (parent === current) return resolved;
			tail.push(pathApi.basename(current));
			current = parent;
		}
	}
}

function defaultDirectoryCaseSensitive(directoryPath: string): boolean | undefined {
	try {
		return nativeBindings.directoryCaseSensitive(directoryPath) ?? undefined;
	} catch {
		return undefined;
	}
}

function defaultSamePhysicalObject(left: string, right: string): boolean | undefined {
	try {
		const leftStat = fs.statSync(left, { bigint: true });
		const rightStat = fs.statSync(right, { bigint: true });
		if (leftStat.ino === 0n || rightStat.ino === 0n) return undefined;
		return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
	} catch {
		return undefined;
	}
}

function defaultWindowsOrdinalCaseFold(value: string): string | undefined {
	if (process.platform !== "win32") return undefined;
	try {
		return nativeBindings.windowsOrdinalCaseFold(value);
	} catch {
		return undefined;
	}
}

function resolveOptions(options?: PathContainmentOptions): ResolvedPathContainmentOptions {
	const merged = { ...(PathContainmentTestHooks.options ?? {}), ...(options ?? {}) };
	const platform = merged.platform ?? process.platform;
	const pathApi = merged.pathApi ?? (platform === "win32" ? path.win32 : path.posix);
	return {
		platform,
		pathApi,
		canonicalize: merged.canonicalize ?? defaultCanonicalize,
		directoryCaseSensitive: merged.directoryCaseSensitive ?? defaultDirectoryCaseSensitive,
		samePhysicalObject: merged.samePhysicalObject ?? defaultSamePhysicalObject,
		caseFold: merged.caseFold ?? defaultWindowsOrdinalCaseFold,
	};
}

function splitPathSegments(
	resolvedPath: string,
	pathApi: PathContainmentPathApi,
): { root: string; segments: string[] } {
	const parsed = pathApi.parse(resolvedPath);
	return {
		root: parsed.root,
		segments: resolvedPath.slice(parsed.root.length).split(pathApi.sep).filter(Boolean),
	};
}

function joinSegments(root: string, segments: readonly string[], pathApi: PathContainmentPathApi): string {
	return segments.length === 0 ? root : pathApi.join(root, ...segments);
}

function rootsMatch(
	leftRoot: string,
	rightRoot: string,
	platform: NodeJS.Platform,
	caseFold: (value: string) => string | undefined,
): boolean {
	if (leftRoot === rightRoot) return true;
	if (platform !== "win32") return false;
	const leftFolded = caseFold(leftRoot);
	const rightFolded = caseFold(rightRoot);
	return leftFolded !== undefined && rightFolded !== undefined && leftFolded === rightFolded;
}

function caseOnlyWindowsDifference(
	left: string,
	right: string,
	platform: NodeJS.Platform,
	caseFold: (value: string) => string | undefined,
): boolean | undefined {
	if (left === right) return true;
	if (platform !== "win32") return false;
	const leftFolded = caseFold(left);
	const rightFolded = caseFold(right);
	if (leftFolded === undefined || rightFolded === undefined) return undefined;
	return leftFolded === rightFolded;
}

function relativeAfterContainedPrefix(
	rootSegments: readonly string[],
	candidateSegments: readonly string[],
	pathApi: PathContainmentPathApi,
): string {
	return candidateSegments.slice(rootSegments.length).join(pathApi.sep);
}

function caseExactContainmentRelative(
	root: string,
	candidate: string,
	pathApi: PathContainmentPathApi,
	platform: NodeJS.Platform,
	allowCaseFold: boolean,
	resolved: ResolvedPathContainmentOptions,
): string | null {
	const rootInfo = splitPathSegments(root, pathApi);
	const candidateInfo = splitPathSegments(candidate, pathApi);
	if (!rootsMatch(rootInfo.root, candidateInfo.root, platform, resolved.caseFold)) return null;
	if (candidateInfo.segments.length < rootInfo.segments.length) return null;
	for (let index = 0; index < rootInfo.segments.length; index += 1) {
		const rootSegment = rootInfo.segments[index]!;
		const candidateSegment = candidateInfo.segments[index]!;
		if (rootSegment === candidateSegment) continue;
		const caseDifference = allowCaseFold
			? caseOnlyWindowsDifference(rootSegment, candidateSegment, platform, resolved.caseFold)
			: false;
		if (caseDifference === false) return null;
		// Only case differs (or the ordinal fold answer is unknown). Proof of
		// physical identity wins; otherwise ask the containing directory whether
		// its names are case-sensitive. An unknown answer keeps containment (safe:
		// a real inside store must not be called unrelated) rather than risking a
		// missed relocation or fence.
		const rootEntry = joinSegments(rootInfo.root, rootInfo.segments.slice(0, index + 1), pathApi);
		const candidateEntry = joinSegments(candidateInfo.root, candidateInfo.segments.slice(0, index + 1), pathApi);
		const sameObject = resolved.samePhysicalObject(rootEntry, candidateEntry);
		if (sameObject === true) continue;
		if (sameObject === false) return null;
		const parentDirectory = joinSegments(candidateInfo.root, candidateInfo.segments.slice(0, index), pathApi);
		const caseSensitive = resolved.directoryCaseSensitive(parentDirectory);
		if (caseSensitive === true) return null;
	}
	return relativeAfterContainedPrefix(rootInfo.segments, candidateInfo.segments, pathApi);
}

/**
 * Case-exact lexical containment for resolved paths without touching the filesystem.
 * Windows drive roots stay case-insensitive, directory names do not.
 */
export function lexicalPathContainmentRelative(
	root: string,
	candidate: string,
	options?: PathContainmentOptions,
): string | null {
	const resolved = resolveOptions(options);
	return caseExactContainmentRelative(
		resolved.pathApi.resolve(root),
		resolved.pathApi.resolve(candidate),
		resolved.pathApi,
		resolved.platform,
		false,
		resolved,
	);
}

function containmentRelativeWithOptions(
	root: string,
	candidate: string,
	resolved: ResolvedPathContainmentOptions,
): string | null {
	const resolvedRoot = resolved.pathApi.resolve(root);
	const resolvedCandidate = resolved.pathApi.resolve(candidate);
	const canonicalRoot = resolved.canonicalize(resolvedRoot, resolved.pathApi);
	const canonicalCandidate = resolved.canonicalize(resolvedCandidate, resolved.pathApi);
	if (canonicalRoot === canonicalCandidate) return "";
	const samePhysical = resolved.samePhysicalObject(canonicalRoot, canonicalCandidate);
	if (samePhysical === true) return "";
	const relative = caseExactContainmentRelative(
		canonicalRoot,
		canonicalCandidate,
		resolved.pathApi,
		resolved.platform,
		resolved.platform === "win32",
		resolved,
	);
	return relative;
}

/**
 * Containment after resolving existing aliases (symlinks and case-insensitive
 * volume spellings) to their canonical path. On Windows a case-sensitive
 * directory keeps `Store` and `store` distinct, while a differently cased
 * spelling of one existing directory still counts as the same location.
 * Returns the relative path (empty for the same directory) or null.
 */
export function pathContainmentRelative(
	root: string,
	candidate: string,
	options?: PathContainmentOptions,
): string | null {
	return containmentRelativeWithOptions(root, candidate, resolveOptions(options));
}

export function pathContainsPath(root: string, candidate: string, options?: PathContainmentOptions): boolean {
	return pathContainmentRelative(root, candidate, options) !== null;
}

export function pathLocationsEqual(left: string, right: string, options?: PathContainmentOptions): boolean {
	if (left === right) return true;
	const resolved = resolveOptions(options);
	const leftRelative = containmentRelativeWithOptions(left, right, resolved);
	if (leftRelative !== "") return false;
	return containmentRelativeWithOptions(right, left, resolved) === "";
}

function isSymbolicLink(target: string): boolean {
	try {
		return fs.lstatSync(target).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * Compare resolved paths without following symlinks, allowing only the case
 * aliases that a case-insensitive Windows directory itself resolves. Used where
 * lexical nesting must be verified without accepting a symlinked store path.
 */
export function lexicalPathLocationsEqual(left: string, right: string, options?: PathContainmentOptions): boolean {
	if (left === right) return true;
	const resolved = resolveOptions(options);
	const resolvedLeft = resolved.pathApi.resolve(left);
	const resolvedRight = resolved.pathApi.resolve(right);
	if (resolvedLeft === resolvedRight) return true;
	const leftInfo = splitPathSegments(resolvedLeft, resolved.pathApi);
	const rightInfo = splitPathSegments(resolvedRight, resolved.pathApi);
	if (!rootsMatch(leftInfo.root, rightInfo.root, resolved.platform, resolved.caseFold)) return false;
	if (leftInfo.segments.length !== rightInfo.segments.length) return false;
	for (let index = 0; index < leftInfo.segments.length; index += 1) {
		const leftSegment = leftInfo.segments[index]!;
		const rightSegment = rightInfo.segments[index]!;
		if (leftSegment === rightSegment) continue;
		if (resolved.platform !== "win32") return false;
		if (caseOnlyWindowsDifference(leftSegment, rightSegment, resolved.platform, resolved.caseFold) !== true)
			return false;
		const leftEntry = joinSegments(leftInfo.root, leftInfo.segments.slice(0, index + 1), resolved.pathApi);
		const rightEntry = joinSegments(rightInfo.root, rightInfo.segments.slice(0, index + 1), resolved.pathApi);
		if (isSymbolicLink(leftEntry) || isSymbolicLink(rightEntry)) return false;
		const sameObject = resolved.samePhysicalObject(leftEntry, rightEntry);
		if (sameObject === true) continue;
		if (sameObject === false) return false;
		const parentDirectory = joinSegments(leftInfo.root, leftInfo.segments.slice(0, index), resolved.pathApi);
		if (resolved.directoryCaseSensitive(parentDirectory) !== false) return false;
	}
	return true;
}
