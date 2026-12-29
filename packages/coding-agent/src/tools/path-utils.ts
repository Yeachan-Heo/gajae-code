import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import { isEnoent } from "@gajae-code/utils/fs-error";
import { peekFile } from "@gajae-code/utils/peek-file";
import type { Settings } from "../config/settings";
import { InternalUrlRouter } from "../internal-urls";
import type { MCPManager } from "../runtime-mcp/manager";
import { expandTilde } from "../utils/expand-tilde";
import type { CredentialBoundary } from "./credential-boundary";
import { ToolError } from "./tool-errors";
import type { WorkspaceConfinement } from "./workspace-confine";
import { getActiveWorkspaceConfinement, runWithWorkspaceConfine } from "./workspace-confine-context";

const activeCredentialBoundary = new AsyncLocalStorage<CredentialBoundary>();

export { expandTilde, getActiveWorkspaceConfinement, runWithWorkspaceConfine };

/** Run `fn` with the hosted child's shared-credential-database boundary active. */
export function runWithCredentialBoundary<T>(boundary: CredentialBoundary, fn: () => T): T {
	return activeCredentialBoundary.run(boundary, fn);
}

/** The active credential boundary, or `undefined` for an ordinary session. */
export function getActiveCredentialBoundary(): CredentialBoundary | undefined {
	return activeCredentialBoundary.getStore();
}

function credentialBoundaryError(original?: string): ToolError {
	return new ToolError(
		original
			? `Access to the shared credential database is prohibited in a hosted child session: ${original}.`
			: "Access to the shared credential database is prohibited in a hosted child session.",
	);
}

/** Throw when the active hosted-child boundary protects `absolutePath`. */
export async function assertPathAllowedByCredentialBoundary(
	absolutePath: string,
	boundary: CredentialBoundary | undefined = activeCredentialBoundary.getStore(),
): Promise<void> {
	if (boundary && (await boundary.isProtected(absolutePath))) throw credentialBoundaryError(absolutePath);
}

function assertPathAllowedLexicallyByCredentialBoundary(
	absolutePath: string,
	boundary: CredentialBoundary | undefined = activeCredentialBoundary.getStore(),
): void {
	if (boundary?.isProtectedLexically(absolutePath)) throw credentialBoundaryError(absolutePath);
}

function assertInsideActiveWorkspace(resolved: string, original: string): void {
	assertPathAllowedLexicallyByCredentialBoundary(resolved);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement?.escapes(resolved)) return;
	throw new ToolError(
		`Path escapes the confined session root (${confinement.root}): ${original}. This session can only use its cwd and descendants.`,
	);
}

/** Reject a lexically admitted path whose real target leaves the confined root. */
export async function assertRealpathInsideActiveWorkspace(resolved: string): Promise<void> {
	await assertPathAllowedByCredentialBoundary(resolved);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement || !(await confinement.realpathEscapes(resolved))) return;
	throw new ToolError(
		`Path resolves outside the confined session root (${confinement.root}): ${resolved}. This session can only use its cwd and descendants.`,
	);
}

/** Read a file as text; confined sessions read through the pinned walk. */
export async function readFileTextInsideActiveWorkspace(absolutePath: string): Promise<string> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) return readTextFromDisk(absolutePath);
	const handle = await confinement.openFile(absolutePath);
	try {
		const kind = specialFileKind(await handle.stat());
		if (kind) throw new Error(`Cannot open '${absolutePath}': it is a ${kind}, not a regular file or directory.`);
		return (await handle.readFile()).toString("utf8");
	} finally {
		await handle.close();
	}
}

/** Open an existing file for reading; confined sessions open it through the pinned walk. */
export async function openFileInsideActiveWorkspace(absolutePath: string): Promise<fs.promises.FileHandle> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) return fs.promises.open(absolutePath, "r");
	return confinement.openFile(absolutePath);
}

/** Return `op` of up to `maxBytes` from the start of a file; confined sessions read through the pinned walk. */
export async function peekFileInsideActiveWorkspace<T>(
	absolutePath: string,
	maxBytes: number,
	op: (header: Uint8Array) => T,
): Promise<T> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) return peekFile(absolutePath, maxBytes, op);
	const handle = await confinement.openFile(absolutePath);
	try {
		const buffer = Buffer.allocUnsafe(maxBytes);
		const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
		return op(buffer.subarray(0, bytesRead));
	} finally {
		await handle.close();
	}
}

/** What a path names: a file (anything that is not a directory), a directory, or nothing. */
export type WorkspacePathKind = "file" | "directory" | "missing";

function isMissingPathError(error: unknown): boolean {
	return isEnoent(error) || (error as NodeJS.ErrnoException | undefined)?.code === "ENOTDIR";
}

async function confinedPathKind(confinement: WorkspaceConfinement, absolutePath: string): Promise<WorkspacePathKind> {
	try {
		await (await confinement.openFile(absolutePath)).close();
		return "file";
	} catch (error) {
		if (isMissingPathError(error)) return "missing";
		if ((error as NodeJS.ErrnoException).code === "EISDIR") return "directory";
		throw error;
	}
}

/** Look up what a path names; confined sessions look it up through the pinned walk. */
export async function pathKindInsideActiveWorkspace(absolutePath: string): Promise<WorkspacePathKind> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (confinement) return confinedPathKind(confinement, absolutePath);
	try {
		return (await fs.promises.stat(absolutePath)).isDirectory() ? "directory" : "file";
	} catch (error) {
		if (isMissingPathError(error)) return "missing";
		throw error;
	}
}

/**
 * Kind and size of a read target; throws the lookup error (ENOENT, ENOTDIR, ...) when
 * there is none. A confined session looks through the pinned walk, so a target swapped
 * for an outside symlink after its check is not described.
 */
export async function statInsideActiveWorkspace(
	absolutePath: string,
): Promise<{ isDirectory: boolean; size: number; specialKind: string | undefined }> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) {
		const stat = await fs.promises.stat(absolutePath);
		return { isDirectory: stat.isDirectory(), size: stat.size, specialKind: specialFileKind(stat) };
	}
	let handle: fs.promises.FileHandle;
	try {
		handle = await confinement.openFile(absolutePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EISDIR")
			return { isDirectory: true, size: 0, specialKind: undefined };
		throw error;
	}
	try {
		const stat = await handle.stat();
		return { isDirectory: false, size: stat.size, specialKind: specialFileKind(stat) };
	} finally {
		await handle.close();
	}
}

/** What a search or find base path names. */
export interface SearchBaseKind {
	isFile: boolean;
	isDirectory: boolean;
}

/**
 * Look up a search or find base path, or `undefined` when nothing is there (ENOENT; a
 * confined lookup also counts ENOTDIR). A confined session admits the path before
 * looking and looks through the pinned walk: a by-name stat would follow a component
 * that is, or was swapped for, an outside symlink and report whether its target exists.
 */
export async function statSearchBase(absolutePath: string): Promise<SearchBaseKind | undefined> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) {
		try {
			const stat = await fs.promises.stat(absolutePath);
			return { isFile: stat.isFile(), isDirectory: stat.isDirectory() };
		} catch (error) {
			if (isEnoent(error)) return undefined;
			throw error;
		}
	}
	await assertRealpathInsideActiveWorkspace(absolutePath);
	const kind = await confinedPathKind(confinement, absolutePath);
	return kind === "missing" ? undefined : { isFile: kind === "file", isDirectory: kind === "directory" };
}

/**
 * Whether a path exists. A confined session looks it up through the pinned walk (a
 * directory counts as existing); an ordinary session keeps the caller's own check.
 */
export async function existsInsideActiveWorkspace(
	absolutePath: string,
	unconfinedExists: (absolutePath: string) => Promise<boolean>,
): Promise<boolean> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) return unconfinedExists(absolutePath);
	return (await confinedPathKind(confinement, absolutePath)) !== "missing";
}

/** Read a file's bytes; confined sessions read through the pinned walk. */
export async function readFileBytesInsideActiveWorkspace(absolutePath: string): Promise<Uint8Array> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) {
		const kind = specialFileKind(await fs.promises.stat(absolutePath));
		if (kind) throw new Error(`Cannot open '${absolutePath}': it is a ${kind}, not a regular file or directory.`);
		return fs.promises.readFile(absolutePath);
	}
	const handle = await confinement.openFile(absolutePath);
	try {
		const kind = specialFileKind(await handle.stat());
		if (kind) throw new Error(`Cannot open '${absolutePath}': it is a ${kind}, not a regular file or directory.`);
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}

/** Replace a file; confined sessions publish atomically through the pinned walk. */
export async function writeFileTextInsideActiveWorkspace(absolutePath: string, content: string): Promise<void> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) {
		await Bun.write(absolutePath, content);
		return;
	}
	await confinement.writeFile(absolutePath, content);
}

/**
 * Refuse, before anything is written, a path a confined session may not change: one
 * that escapes the root, or lies in `.gjc` or names `bunfig.toml`. `followFinal` false
 * checks the name itself (a delete or a move's source), true the file it resolves to (a
 * write). An ordinary session admits everything here.
 */
export async function assertWritableInsideActiveWorkspace(absolutePath: string, followFinal: boolean): Promise<void> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	await getActiveWorkspaceConfinement()?.assertWritable(absolutePath, followFinal);
}

/** Remove a file; confined sessions unlink through the pinned walk. */
export async function unlinkInsideActiveWorkspace(absolutePath: string): Promise<void> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) {
		await fs.promises.unlink(absolutePath);
		return;
	}
	await confinement.unlink(absolutePath);
}

/** Create a directory tree; confined sessions create it through the pinned walk. */
export async function mkdirInsideActiveWorkspace(absolutePath: string): Promise<void> {
	await assertPathAllowedByCredentialBoundary(absolutePath);
	const confinement = getActiveWorkspaceConfinement();
	if (!confinement) {
		await fs.promises.mkdir(absolutePath, { recursive: true });
		return;
	}
	await confinement.mkdir(absolutePath);
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const FILE_LINE_RANGE_RE = /^(?:L?\d+(?:[-+]L?\d+|-)?(?:,L?\d+(?:[-+]L?\d+|-)?)*|raw|conflicts)$/i;
const FILE_LINE_RANGE_ONLY_RE = /^L?\d+(?:[-+]L?\d+|-)?(?:,L?\d+(?:[-+]L?\d+|-)?)*$/i;
const FILE_RAW_ONLY_RE = /^raw$/i;
// Schemes whose authority grammar is identifier-shaped and cannot contain a
// literal colon. Colons in a path, query, or fragment remain part of the URL
// and are never considered selectors.
const INTERNAL_SCHEMES_WITH_UNAMBIGUOUS_AUTHORITIES: Record<string, true> = {
	agent: true,
	artifact: true,
	memory: true,
	issue: true,
	pr: true,
};
const INTERNAL_SCHEMES_WITH_SELECTORS: Record<string, true> = {
	...INTERNAL_SCHEMES_WITH_UNAMBIGUOUS_AUTHORITIES,
	gjc: true,
	local: true,
	rule: true,
	skill: true,
};
const INTERNAL_URL_SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i;
const NARROW_NO_BREAK_SPACE = "\u202F";
const TOP_LEVEL_INTERNAL_URL_PREFIXES = ["agent://", "artifact://", "rule://", "local://"] as const;

function normalizeUnicodeSpaces(str: string): string {
	return str.replace(UNICODE_SPACES, " ");
}

function rawSkillPrefixForName(authority: string, skillName: string): string | undefined {
	for (let index = 1; index < authority.length; index++) {
		if (authority[index] !== ":") continue;
		try {
			if (decodeURIComponent(authority.slice(0, index)) === skillName) return authority.slice(0, index);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function splitSkillPathSel(rawPath: string, authorityEnd: number): { path: string; sel?: string } {
	const suffix = rawPath.slice(authorityEnd);
	const suffixQueryOrFragment = suffix.search(/[?#]/);
	const pathnameEnd = suffixQueryOrFragment === -1 ? rawPath.length : authorityEnd + suffixQueryOrFragment;
	const pathnameTarget = splitPathAndSel(rawPath.slice(authorityEnd, pathnameEnd));
	if (pathnameTarget.sel === undefined) return { path: rawPath };
	return {
		path: `${rawPath.slice(0, authorityEnd)}${pathnameTarget.path}${rawPath.slice(pathnameEnd)}`,
		sel: pathnameTarget.sel,
	};
}

function tryMacOSScreenshotPath(filePath: string): string {
	// macOS writes a narrow no-break space before AM/PM, but the model normalizes it
	// to a plain space. The original name is not always `…PM.png`: attachment paths
	// append a timestamp (`…PM-1785075812409.png`), so match any non-alphanumeric
	// separator or end of segment rather than a literal dot.
	return filePath.replace(/ (AM|PM)(?=[^A-Za-z0-9/]|$)/g, `${NARROW_NO_BREAK_SPACE}$1`);
}

function tryNFDVariant(filePath: string): string {
	// macOS stores filenames in NFD (decomposed) form, try converting user input to NFD
	return filePath.normalize("NFD");
}

function tryCurlyQuoteVariant(filePath: string): string {
	// macOS uses U+2019 (right single quotation mark) in screenshot names like "Capture d'écran"
	// Users typically type U+0027 (straight apostrophe)
	return filePath.replace(/'/g, "\u2019");
}

function tryShellEscapedPath(filePath: string): string {
	if (!filePath.includes("\\") || !filePath.includes("/")) return filePath;
	return filePath.replace(/\\([ \t"'(){}[\]])/g, "$1");
}

function pathExists(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Kind of a non-regular, non-directory file, or undefined. Reading one in-process can block
 * forever (a FIFO, `/dev/stdin` on the TUI's terminal) or never end (`/dev/zero`).
 */
export function specialFileKind(stat: fs.Stats): string | undefined {
	if (stat.isFile() || stat.isDirectory()) return undefined;
	if (stat.isCharacterDevice()) return "character device";
	if (stat.isBlockDevice()) return "block device";
	if (stat.isFIFO()) return "FIFO";
	if (stat.isSocket()) return "socket";
	return "special file";
}

function normalizeAtPrefix(filePath: string): string {
	if (!filePath.startsWith("@")) return filePath;

	const withoutAt = filePath.slice(1);

	// We only treat a leading "@" as a shorthand for a small set of well-known
	// syntaxes. This avoids mangling literal paths like "@my-file.txt".
	if (
		withoutAt.startsWith("/") ||
		withoutAt === "~" ||
		withoutAt.startsWith("~/") ||
		// Windows absolute paths (drive letters / UNC / root-relative)
		path.win32.isAbsolute(withoutAt) ||
		// Internal URL shorthands
		withoutAt.startsWith("agent://") ||
		withoutAt.startsWith("artifact://") ||
		withoutAt.startsWith("rule://") ||
		withoutAt.startsWith("local:")
	) {
		return withoutAt;
	}

	return filePath;
}

function stripFileUrl(filePath: string): string {
	if (filePath.length < 7 || filePath.charCodeAt(4) !== 0x3a) return filePath;
	const c0 = filePath.charCodeAt(0);
	if ((c0 !== 0x66 && c0 !== 0x46) || !filePath.slice(0, 7).toLowerCase().startsWith("file://")) return filePath;

	try {
		return url.fileURLToPath(filePath);
	} catch {
		return filePath;
	}
}

/** Whether a `file:` URL names a non-local authority (anything except empty or localhost). */
export function hasNonLocalFileUrlAuthority(filePath: string): boolean {
	if (!/^file:/i.test(filePath)) return false;
	try {
		const parsed = new URL(filePath);
		if (parsed.protocol !== "file:") return false;
		const host = parsed.hostname.toLowerCase();
		return host.length > 0 && host !== "localhost";
	} catch {
		// An unparseable file URL cannot be proven local; reject it under a local-only policy.
		return true;
	}
}

/** Whether a path names a UNC/network-share target (including extended and `@`-shorthand forms). */
export function isNetworkSharePath(filePath: string): boolean {
	const stripped = filePath.startsWith("@") ? filePath.slice(1) : filePath;
	// Extended namespaces are recognized with either separator style on every
	// platform: `\\?\\UNC\...` and `//?/UNC/...` are network shares, while
	// `\\?\\X:\...` / `//?/X:/...` address a local drive.
	const extended = stripped.replace(/\//g, "\\");
	if (/^(?:\\\\\?|\\\?\?)\\UNC\\/i.test(extended)) return true;
	if (/^(?:\\\\\?|\\\?\?)\\[A-Za-z]:/.test(extended)) return false;
	// `\\?\Volume{GUID}\...` addresses a local volume, not a UNC share.
	if (/^(?:\\\\\?|\\\?\?)\\Volume\{[^}\\]+\}(?:\\|$)/i.test(extended)) return false;
	if (/^\\Device\\Mup\\/i.test(extended)) return true;
	// Backslash-prefixed UNC syntax is never a local POSIX path, so keep rejecting
	// it across platforms (Windows terminals can still receive it verbatim).
	if (stripped.startsWith("\\\\")) return true;
	// POSIX treats a leading `//` as an ordinary local path; only Windows maps it
	// to a UNC network share.
	return process.platform === "win32" && stripped.startsWith("//");
}

/** Whether a raw tool-input path must be refused under a local-only (fetch-disabled) policy. */
export function isLocalOnlyReadBlockedPath(rawPath: string): boolean {
	const normalized = normalizePathLikeInput(rawPath);
	if (normalized.length === 0) return false;
	if (hasNonLocalFileUrlAuthority(normalized) || isNetworkSharePath(normalized)) return true;
	// Tools such as find normalize Windows separators to `/`; check that admitted
	// form too so `\\server\share` cannot slip through as `//server/share` on Windows.
	return isNetworkSharePath(normalized.replace(/\\/g, "/"));
}

/** Reject network-share/remote file inputs when URL reads are disabled (local-only policy). */
export function assertLocalOnlyReadPaths(rawPaths: readonly string[], fetchEnabled: boolean): void {
	if (fetchEnabled) return;
	for (const rawPath of rawPaths) {
		if (isLocalOnlyReadBlockedPath(rawPath)) {
			throw localOnlyReadError();
		}
	}
}

const MAX_LOCAL_ONLY_TARGET_LINK_HOPS = 40;

type LocalOnlyTargetResolution = "local" | "remote" | "missing";

function localOnlyReadError(): ToolError {
	return new ToolError("URL reads are disabled by settings. Only local file reads are allowed.");
}

function isMissingLookupError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

const PATH_COMPONENT_SEPARATORS = process.platform === "win32" ? /[\\/]+/ : /\/+/;

function localOnlyReadInspectionPath(rawPath: string, cwd: string): string {
	const expanded = expandPath(normalizeLocalScheme(rawPath));
	if (/^\/+$/.test(expanded)) return path.resolve(cwd);
	if (path.isAbsolute(expanded)) return expanded;
	const base = path.resolve(cwd);
	return base.endsWith(path.sep) ? `${base}${expanded}` : `${base}${path.sep}${expanded}`;
}

/**
 * Resolve a target component by component without lexical `..` folding, reading
 * symlink/junction targets with readlink so an unreachable UNC target is still
 * seen and refused without opening it.
 */
async function resolveLocalOnlyTarget(absolutePath: string): Promise<LocalOnlyTargetResolution> {
	if (!path.isAbsolute(absolutePath)) return "remote";
	const parsed = path.parse(absolutePath);
	if (parsed.root.length === 0 || isLocalOnlyReadBlockedPath(parsed.root)) return "remote";
	let current = path.resolve(parsed.root);
	let components = absolutePath.slice(parsed.root.length).split(PATH_COMPONENT_SEPARATORS).filter(Boolean);
	let hops = 0;
	while (components.length > 0) {
		const component = components.shift() as string;
		if (component === ".") continue;
		if (component === "..") {
			current = path.dirname(current);
			continue;
		}
		const next = path.join(current, component);
		if (isLocalOnlyReadBlockedPath(next)) return "remote";
		let stats: fs.Stats;
		try {
			stats = await fs.promises.lstat(next);
		} catch (error) {
			if (!isMissingLookupError(error)) return "remote";
			return components.includes("..") ? "remote" : "missing";
		}
		if (!stats.isSymbolicLink()) {
			current = next;
			continue;
		}
		if (++hops > MAX_LOCAL_ONLY_TARGET_LINK_HOPS) return "remote";
		let linkTarget: string;
		try {
			linkTarget = await fs.promises.readlink(next);
		} catch {
			return "remote";
		}
		if (isLocalOnlyReadBlockedPath(linkTarget)) return "remote";
		const linkRoot = path.parse(linkTarget).root;
		if (linkRoot.length > 0) {
			if (!path.isAbsolute(linkTarget)) return "remote";
			if (isLocalOnlyReadBlockedPath(linkRoot)) return "remote";
			current = path.resolve(linkRoot);
		}
		const linkComponents = linkTarget.slice(linkRoot.length).split(PATH_COMPONENT_SEPARATORS).filter(Boolean);
		components = [...linkComponents, ...components];
	}
	if (isLocalOnlyReadBlockedPath(current)) return "remote";
	try {
		const canonical = await fs.promises.realpath(current);
		return isLocalOnlyReadBlockedPath(canonical) ? "remote" : "local";
	} catch (error) {
		return isMissingLookupError(error) ? "missing" : "remote";
	}
}

/**
 * Reject network-share/remote resolved targets when URL reads are disabled.
 * Checks each component before probing the target so a local-looking symlink or
 * Windows junction cannot route a read to a UNC share.
 */
export async function assertLocalOnlyReadPathsResolved(
	rawPaths: readonly string[],
	cwd: string,
	fetchEnabled: boolean,
): Promise<void> {
	if (fetchEnabled) return;
	for (const rawPath of rawPaths) {
		if (isInternalUrlPath(rawPath)) continue;
		if (isLocalOnlyReadBlockedPath(rawPath)) throw localOnlyReadError();
		const absolutePath = resolveToCwd(rawPath, cwd);
		if (isLocalOnlyReadBlockedPath(absolutePath)) throw localOnlyReadError();
		const inspectionPath = localOnlyReadInspectionPath(rawPath, cwd);
		if (isLocalOnlyReadBlockedPath(inspectionPath)) throw localOnlyReadError();
		if ((await resolveLocalOnlyTarget(inspectionPath)) === "remote") throw localOnlyReadError();
	}
}

export function expandPath(filePath: string): string {
	const normalized = stripFileUrl(normalizeUnicodeSpaces(normalizeAtPrefix(filePath)));
	return expandTilde(normalized);
}

/** Read a file's text, refusing FIFOs, devices and sockets, whose reads can block forever or never end. */
export async function readTextFromDisk(filePath: string): Promise<string> {
	const kind = specialFileKind(await fs.promises.stat(filePath));
	if (kind) throw new Error(`Cannot open '${filePath}': it is a ${kind}, not a regular file or directory.`);
	return Bun.file(filePath).text();
}

export function splitPathAndSel(rawPath: string): { path: string; sel?: string } {
	const colon = rawPath.lastIndexOf(":");
	if (colon <= 0) return { path: rawPath };

	const candidate = rawPath.slice(colon + 1);
	if (!FILE_LINE_RANGE_RE.test(candidate)) return { path: rawPath };

	let basePath = rawPath.slice(0, colon);
	let sel = candidate;

	// Allow a compound trailing selector: `path:1-50:raw` or `path:raw:1-50`.
	// The two chunks must be one line-range plus one `raw`, in either order.
	const innerColon = basePath.lastIndexOf(":");
	if (innerColon > 0) {
		const innerCandidate = basePath.slice(innerColon + 1);
		const innerIsRaw = FILE_RAW_ONLY_RE.test(innerCandidate);
		const outerIsRaw = FILE_RAW_ONLY_RE.test(candidate);
		const innerIsRange = FILE_LINE_RANGE_ONLY_RE.test(innerCandidate);
		const outerIsRange = FILE_LINE_RANGE_ONLY_RE.test(candidate);
		if ((innerIsRaw && outerIsRange) || (innerIsRange && outerIsRaw)) {
			sel = `${innerCandidate}:${candidate}`;
			basePath = basePath.slice(0, innerColon);
		}
	}

	return { path: basePath, sel };
}

/**
 * Variant of {@link splitPathAndSel} for internal URLs (`scheme://...`).
 *
 * Selector-capable internal authorities use identifier-shaped resource names,
 * so an authority-only `:<tail>` is an explicit read selector even when the
 * selector is malformed. Skill authorities are the exception: namespaced
 * skill names already contain a colon, so the active registry gets first
 * refusal and the fallback recognizes a later colon as the selector boundary.
 */
export function splitInternalUrlSel(
	rawPath: string,
	options: { activeSkillNames?: readonly string[] } = {},
): { path: string; sel?: string } {
	const schemeMatch = rawPath.match(INTERNAL_URL_SCHEME_RE);
	if (!schemeMatch) return { path: rawPath };
	const scheme = schemeMatch[1].toLowerCase();
	// `embedded://gjc/<path>` identifies a bundled file, so the selector always
	// trails the path rather than the identifier-shaped authority.
	if (scheme === "embedded") return splitPathAndSel(rawPath);
	if (!INTERNAL_SCHEMES_WITH_SELECTORS[scheme]) return { path: rawPath };

	const schemeEnd = schemeMatch[0].length;
	const authorityTerminator = rawPath.slice(schemeEnd).search(/[/?#]/);
	const authorityEnd = authorityTerminator === -1 ? rawPath.length : schemeEnd + authorityTerminator;
	const authority = rawPath.slice(schemeEnd, authorityEnd);
	const authoritySuffix = rawPath.slice(authorityEnd);
	const firstColon = authority.indexOf(":");
	if (firstColon === -1) {
		if (scheme === "skill") {
			// Skill relative paths carry selectors after the authority (for example,
			// `skill://foo/docs/reference.md:10-20`).
			return splitSkillPathSel(rawPath, authorityEnd);
		}
		return { path: rawPath };
	}
	if (firstColon === 0) return { path: rawPath };

	if (scheme === "skill") {
		const activeSkillNames = options.activeSkillNames ?? [];
		let decodedAuthority: string | undefined;
		try {
			decodedAuthority = decodeURIComponent(authority);
		} catch {
			// Let the resolver report malformed URL encoding when no selector boundary
			// can be established from the raw authority.
		}
		if (decodedAuthority !== undefined && activeSkillNames.includes(decodedAuthority)) {
			return splitSkillPathSel(rawPath, authorityEnd);
		}
		const rawSkillPrefix = activeSkillNames
			.map(name => ({ name, prefix: rawSkillPrefixForName(authority, name) }))
			.filter(item => item.prefix !== undefined)
			.sort((a, b) => b.name.length - a.name.length)[0]?.prefix;
		if (rawSkillPrefix) {
			return {
				path: `${rawPath.slice(0, schemeEnd)}${rawSkillPrefix}${authoritySuffix}`,
				sel: authority.slice(rawSkillPrefix.length + 1),
			};
		}
		const strict = splitPathAndSel(authority);
		if (strict.sel !== undefined) {
			return { path: `${rawPath.slice(0, schemeEnd)}${strict.path}${authoritySuffix}`, sel: strict.sel };
		}
		const firstTail = authority.slice(firstColon + 1);
		if (FILE_LINE_RANGE_RE.test(firstTail)) {
			return { path: `${rawPath.slice(0, schemeEnd + firstColon)}${authoritySuffix}`, sel: firstTail };
		}
		const selectorColon = authority.indexOf(":", firstColon + 1);
		if (selectorColon === -1) return splitSkillPathSel(rawPath, authorityEnd);
		return {
			path: `${rawPath.slice(0, schemeEnd + selectorColon)}${authoritySuffix}`,
			sel: authority.slice(selectorColon + 1),
		};
	}

	if (!INTERNAL_SCHEMES_WITH_UNAMBIGUOUS_AUTHORITIES[scheme]) {
		// A path/query/fragment after a path-like authority makes a colon-bearing
		// resource identity indistinguishable from an authority selector. Preserve
		// the complete URL; path-like selectors are accepted only on authority-only
		// URLs, where the existing strict grammar is the sole interpretation.
		if (authoritySuffix !== "") return { path: rawPath };
		const strict = splitPathAndSel(authority);
		if (strict.sel !== undefined) {
			return { path: `${rawPath.slice(0, schemeEnd)}${strict.path}`, sel: strict.sel };
		}
		return { path: rawPath };
	}

	return {
		path: `${rawPath.slice(0, schemeEnd + firstColon)}${authoritySuffix}`,
		sel: authority.slice(firstColon + 1),
	};
}

function assertNotInternalUrl(expanded: string, original: string): void {
	for (const prefix of TOP_LEVEL_INTERNAL_URL_PREFIXES) {
		if (expanded.startsWith(prefix)) {
			throw new Error(
				`Path "${original}" uses internal scheme "${prefix}" and must be resolved through the proper protocol handler, not as a filesystem path.`,
			);
		}
	}
}

export function normalizeLocalScheme(filePath: string): string {
	return filePath.startsWith("local:/") && !filePath.startsWith("local://")
		? `local://${filePath.slice(7)}`
		: filePath;
}

export function isInternalUrlPath(filePath: string): boolean {
	if (!filePath.includes(":")) return false;
	const normalized = normalizeLocalScheme(filePath);
	const expandedAndNormalized = normalizeLocalScheme(expandPath(normalized));
	for (const prefix of TOP_LEVEL_INTERNAL_URL_PREFIXES) {
		if (expandedAndNormalized.startsWith(prefix)) return true;
	}
	return false;
}

/**
 * Resolve a path relative to the given cwd.
 * Handles ~ expansion and absolute paths.
 *
 * A bare root slash is treated as a workspace-root alias for tool inputs. Users
 * often pass `/` to mean “search from here”, and letting tools escape to the
 * filesystem root is almost never what they intended.
 */
export function resolveToCwd(filePath: string, cwd: string): string {
	const normalized = normalizeLocalScheme(filePath);
	const expanded = expandPath(normalized);
	const expandedAndNormalized = normalizeLocalScheme(expanded);

	assertNotInternalUrl(expandedAndNormalized, normalized);

	if (/^\/+$/.test(expanded)) {
		return cwd;
	}
	const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
	if (!isInternalUrlPath(filePath)) assertInsideActiveWorkspace(resolved, filePath);
	return resolved;
}

export function formatPathRelativeToCwd(
	filePath: string,
	cwd: string,
	options: { trailingSlash?: boolean } = {},
): string {
	const hasColon = filePath.includes(":");
	const normalized = hasColon ? normalizeLocalScheme(filePath) : filePath;
	if (hasColon && isInternalUrlPath(normalized)) {
		return normalized;
	}
	const resolvedCwd = path.resolve(cwd);
	const expanded = expandPath(normalized);
	const resolvedPath = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
	let displayPath: string;
	if (process.platform !== "win32" && resolvedPath.startsWith(resolvedCwd)) {
		if (resolvedPath.length === resolvedCwd.length) {
			displayPath = ".";
		} else if (resolvedCwd === "/") {
			displayPath = resolvedPath.slice(1);
		} else if (resolvedPath.charCodeAt(resolvedCwd.length) === 0x2f) {
			displayPath = resolvedPath.slice(resolvedCwd.length + 1);
		} else {
			displayPath = normalizePosixPath(resolvedPath);
		}
		if (displayPath.includes("\\")) displayPath = displayPath.replace(/\\/g, "/");
	} else {
		const relative = path.relative(resolvedCwd, resolvedPath);
		const isWithinCwd = relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
		displayPath = normalizePosixPath(isWithinCwd ? relative || "." : resolvedPath);
	}
	if (options.trailingSlash && displayPath !== "." && !displayPath.endsWith("/")) {
		displayPath += "/";
	}
	return displayPath;
}

/**
 * Strip matching surrounding double quotes from a path string.
 * Common when users paste quoted paths from Windows Explorer or shell copy-paste.
 * Only double quotes — single quotes are valid POSIX filename characters.
 * Tradeoff: a POSIX path literally starting AND ending with " would also be unquoted.
 * Accepted because such names are virtually nonexistent in practice.
 */
export function stripOuterDoubleQuotes(input: string): string {
	return input.startsWith('"') && input.endsWith('"') && input.length > 1 ? input.slice(1, -1) : input;
}

export function normalizePathLikeInput(input: string): string {
	return stripOuterDoubleQuotes(input.trim());
}

const GLOB_PATH_CHARS = ["*", "?", "[", "{"] as const;

export function hasGlobPathChars(filePath: string): boolean {
	return GLOB_PATH_CHARS.some(char => filePath.includes(char));
}

export interface ParsedSearchPath {
	basePath: string;
	glob?: string;
}

export interface ParsedFindPattern {
	basePath: string;
	globPattern: string;
	hasGlob: boolean;
}

export interface ResolvedSearchTarget {
	basePath: string;
	glob?: string;
}

export interface ResolvedMultiSearchPath {
	basePath: string;
	glob?: string;
	scopePath: string;
	exactFilePaths?: string[];
	targets?: ResolvedSearchTarget[];
}

export interface ResolvedMultiFindPattern {
	basePath: string;
	globPattern: string;
	scopePath: string;
}

/**
 * Split a user path into a base path + glob pattern for tools that delegate to
 * APIs accepting separate `path` and `glob` arguments.
 */
export function parseSearchPath(filePath: string): ParsedSearchPath {
	const normalizedPath = filePath.replace(/\\/g, "/");
	if (!hasGlobPathChars(normalizedPath)) {
		return { basePath: filePath };
	}

	const segments = normalizedPath.split("/");
	const firstGlobIndex = segments.findIndex(segment => hasGlobPathChars(segment));

	if (firstGlobIndex <= 0) {
		return { basePath: ".", glob: normalizedPath };
	}

	return {
		basePath: segments.slice(0, firstGlobIndex).join("/"),
		glob: segments.slice(firstGlobIndex).join("/"),
	};
}

export function normalizeFindPathInput(input: string): string {
	return normalizePathLikeInput(input).replace(/\\/g, "/");
}

// Parse a find pattern into a base directory path and a glob pattern.
// Examples:
//   src/app/**/\*.tsx -> { basePath: "src/app", globPattern: "**/*.tsx", hasGlob: true }
//   src/app/\*.tsx -> { basePath: "src/app", globPattern: "*.tsx", hasGlob: true }
//   \*.ts -> { basePath: ".", globPattern: "**/*.ts", hasGlob: true }
//   **/\*.json -> { basePath: ".", globPattern: "**/*.json", hasGlob: true }
//   /abs/path/**/\*.ts -> { basePath: "/abs/path", globPattern: "**/*.ts", hasGlob: true }
//   src/app -> { basePath: "src/app", globPattern: "**/*", hasGlob: false }
export function parseFindPattern(pattern: string): ParsedFindPattern {
	const segments = pattern.split("/");
	let firstGlobIndex = -1;
	for (let i = 0; i < segments.length; i++) {
		if (hasGlobPathChars(segments[i])) {
			firstGlobIndex = i;
			break;
		}
	}

	if (firstGlobIndex === -1) {
		return { basePath: pattern, globPattern: "**/*", hasGlob: false };
	}

	if (firstGlobIndex === 0) {
		const needsRecursive = !pattern.startsWith("**/");
		return {
			basePath: ".",
			globPattern: needsRecursive ? `**/${pattern}` : pattern,
			hasGlob: true,
		};
	}

	return {
		basePath: segments.slice(0, firstGlobIndex).join("/"),
		globPattern: segments.slice(firstGlobIndex).join("/"),
		hasGlob: true,
	};
}

export function combineSearchGlobs(prefixGlob?: string, suffixGlob?: string): string | undefined {
	if (!prefixGlob) return suffixGlob;
	if (!suffixGlob) return prefixGlob;

	const normalizedPrefix = prefixGlob.replace(/\/+$/, "");
	const normalizedSuffix = suffixGlob.replace(/^\/+/, "");

	return `${normalizedPrefix}/${normalizedSuffix}`;
}

function normalizePosixPath(filePath: string): string {
	return filePath.includes("\\") ? filePath.replace(/\\/g, "/") : filePath;
}

function joinRelativeGlob(basePath: string | undefined, globPattern: string): string {
	if (!basePath || basePath === ".") return normalizePosixPath(globPattern).replace(/^\/+/, "");
	const normalizedBase = normalizePosixPath(basePath).replace(/\/+$/, "");
	const normalizedGlob = normalizePosixPath(globPattern).replace(/^\/+/, "");
	return `${normalizedBase}/${normalizedGlob}`;
}

function buildBraceUnion(patterns: string[]): string | undefined {
	const uniquePatterns = [...new Set(patterns.map(pattern => normalizePosixPath(pattern).trim()).filter(Boolean))];
	if (uniquePatterns.length === 0) return undefined;
	if (uniquePatterns.length === 1) return uniquePatterns[0];
	return `{${uniquePatterns.join(",")}}`;
}

function findCommonBasePath(paths: string[]): string {
	if (paths.length === 0) return ".";
	let commonParts = path.resolve(paths[0]).split(path.sep);
	for (const candidatePath of paths.slice(1)) {
		const candidateParts = path.resolve(candidatePath).split(path.sep);
		let sharedCount = 0;
		const maxShared = Math.min(commonParts.length, candidateParts.length);
		while (sharedCount < maxShared && commonParts[sharedCount] === candidateParts[sharedCount]) {
			sharedCount += 1;
		}
		commonParts = commonParts.slice(0, sharedCount);
	}
	if (commonParts.length === 0) {
		return path.parse(path.resolve(paths[0])).root;
	}
	const joined = commonParts.join(path.sep);
	return joined || path.parse(path.resolve(paths[0])).root;
}

function toScopeDisplay(items: string[], cwd: string): string {
	return items
		.map(item =>
			formatPathRelativeToCwd(item, cwd, {
				trailingSlash: item.endsWith("/") || item.endsWith("\\"),
			}),
		)
		.join(", ");
}

async function resolveSearchPathItems(
	pathItems: string[],
	cwd: string,
	suffixGlob?: string,
	captured?: ReadonlySet<string>,
): Promise<ResolvedMultiSearchPath | undefined> {
	if (pathItems.length < 1) {
		return undefined;
	}

	const parsedItems = await Promise.all(
		pathItems.map(async item => {
			const parsedPath: ParsedSearchPath = captured?.has(item) ? { basePath: item } : parseSearchPath(item);
			const absoluteBasePath = resolveToCwd(parsedPath.basePath, cwd);
			const stat = await statSearchBase(absoluteBasePath);
			if (!stat) throw new ToolError(`Path not found: ${item}`);
			return { raw: item, parsedPath, absoluteBasePath, stat };
		}),
	);

	const allExactFiles = !suffixGlob && parsedItems.every(item => !item.parsedPath.glob && item.stat.isFile);
	const commonBasePath = findCommonBasePath(parsedItems.map(item => item.absoluteBasePath));
	const combinedPatterns = parsedItems.map(item => {
		const relativeBasePath = normalizePosixPath(path.relative(commonBasePath, item.absoluteBasePath)) || ".";
		if (item.parsedPath.glob) {
			const pathGlob = joinRelativeGlob(relativeBasePath, item.parsedPath.glob);
			return combineSearchGlobs(pathGlob, suffixGlob) ?? pathGlob;
		}
		if (suffixGlob) {
			const pathPrefix = relativeBasePath === "." ? undefined : relativeBasePath;
			return combineSearchGlobs(pathPrefix, suffixGlob) ?? suffixGlob;
		}
		if (item.stat.isDirectory) {
			return joinRelativeGlob(relativeBasePath, "**/*");
		}
		return relativeBasePath === "." ? path.basename(item.absoluteBasePath) : relativeBasePath;
	});
	const rootPath = path.parse(commonBasePath).root;
	const isDegenerateRoot = commonBasePath === rootPath && parsedItems.length > 1;
	// A captured artifact must stay an exact input, never become a disk glob.
	const targets =
		isDegenerateRoot || (!allExactFiles && captured?.size)
			? parsedItems.map(item => ({
					basePath: item.absoluteBasePath,
					glob: item.parsedPath.glob ? combineSearchGlobs(item.parsedPath.glob, suffixGlob) : suffixGlob,
				}))
			: undefined;

	return {
		basePath: commonBasePath,
		glob: buildBraceUnion(combinedPatterns),
		scopePath: toScopeDisplay(pathItems, cwd),
		exactFilePaths: allExactFiles ? parsedItems.map(item => item.absoluteBasePath) : undefined,
		targets,
	};
}

export async function resolveExplicitSearchPaths(
	pathItems: string[],
	cwd: string,
	suffixGlob?: string,
): Promise<ResolvedMultiSearchPath | undefined> {
	return resolveSearchPathItems([...new Set(pathItems)], cwd, suffixGlob);
}

async function resolveFindPatternItems(
	patternItems: string[],
	cwd: string,
): Promise<ResolvedMultiFindPattern | undefined> {
	if (patternItems.length <= 1) {
		return undefined;
	}

	const parsedItems = await Promise.all(
		patternItems.map(async item => {
			const parsedPattern = parseFindPattern(item);
			const absoluteBasePath = resolveToCwd(parsedPattern.basePath, cwd);
			const stat = await statSearchBase(absoluteBasePath);
			if (!stat) throw new ToolError(`Path not found: ${item}`);
			return { raw: item, parsedPattern, absoluteBasePath, stat };
		}),
	);

	const commonBasePath = findCommonBasePath(parsedItems.map(item => item.absoluteBasePath));
	const combinedPatterns = parsedItems.map(item => {
		const relativeBasePath = normalizePosixPath(path.relative(commonBasePath, item.absoluteBasePath)) || ".";
		if (item.parsedPattern.hasGlob) {
			return joinRelativeGlob(relativeBasePath, item.parsedPattern.globPattern);
		}
		if (item.stat.isDirectory) {
			return joinRelativeGlob(relativeBasePath, "**/*");
		}
		return relativeBasePath === "." ? path.basename(item.absoluteBasePath) : relativeBasePath;
	});

	return {
		basePath: commonBasePath,
		globPattern: buildBraceUnion(combinedPatterns) ?? "**/*",
		scopePath: toScopeDisplay(patternItems, cwd),
	};
}

export async function resolveExplicitFindPatterns(
	patternItems: string[],
	cwd: string,
): Promise<ResolvedMultiFindPattern | undefined> {
	return resolveFindPatternItems([...new Set(patternItems)], cwd);
}

/**
 * Result of partitioning a list of user-supplied paths/globs into entries whose
 * base directory currently exists on disk versus those that do not.
 *
 * Used by multi-path tools (search, find, ast_grep, ast_edit) to tolerate one
 * or more missing entries in a multi-path call: the surviving entries should
 * still be searched, with the missing entries surfaced as a non-fatal warning.
 */
export interface PartitionedPaths {
	/** Raw input strings whose resolved base path exists. */
	valid: string[];
	/** Raw input strings whose resolved base path is missing (ENOENT). */
	missing: string[];
}

/**
 * Stat each input's base path concurrently; return entries split by existence.
 *
 * `splitter` is expected to be {@link parseFindPattern} or
 * {@link parseSearchPath}: both return a `basePath` field that this helper
 * resolves against `cwd` and looks up with {@link statSearchBase}. ENOENT is the
 * only swallowed error — every other stat failure (permission, IO, etc.) propagates
 * so callers do not silently skip paths that exist but are unreadable. A confined
 * session rejects an outside entry before looking, so a missing outside target is
 * never reported as skipped.
 *
 * Order of `valid` and `missing` follows the input order, so callers can rely
 * on `valid[0]` matching the first surviving user-supplied entry.
 */
export async function partitionExistingPaths(
	items: string[],
	cwd: string,
	splitter: (item: string) => { basePath: string },
): Promise<PartitionedPaths> {
	const settled = await Promise.all(
		items.map(async item => {
			const { basePath } = splitter(item);
			const exists = (await statSearchBase(resolveToCwd(basePath, cwd))) !== undefined;
			return { item, exists } as const;
		}),
	);
	const valid: string[] = [];
	const missing: string[] = [];
	for (const entry of settled) {
		if (entry.exists) valid.push(entry.item);
		else missing.push(entry.item);
	}
	return { valid, missing };
}

export function resolveReadPath(filePath: string, cwd: string): string {
	const resolved = resolveToCwd(filePath, cwd);
	// A confined session probes spellings only beneath its root: through an outside
	// symlink, which spelling exists would describe outside files.
	const confinement = getActiveWorkspaceConfinement();
	const fileExists = confinement ? (candidate: string) => confinement.existsBeneathRootSync(candidate) : pathExists;
	const shellEscapedVariant = tryShellEscapedPath(resolved);
	const baseCandidates = shellEscapedVariant !== resolved ? [resolved, shellEscapedVariant] : [resolved];

	for (const baseCandidate of baseCandidates) {
		if (fileExists(baseCandidate)) {
			return baseCandidate;
		}
	}

	for (const baseCandidate of baseCandidates) {
		// Try macOS AM/PM variant (narrow no-break space before AM/PM)
		const amPmVariant = tryMacOSScreenshotPath(baseCandidate);
		if (amPmVariant !== baseCandidate && fileExists(amPmVariant)) {
			return amPmVariant;
		}

		// Try NFD variant (macOS stores filenames in NFD form)
		const nfdVariant = tryNFDVariant(baseCandidate);
		if (nfdVariant !== baseCandidate && fileExists(nfdVariant)) {
			return nfdVariant;
		}

		// Try curly quote variant (macOS uses U+2019 in screenshot names)
		const curlyVariant = tryCurlyQuoteVariant(baseCandidate);
		if (curlyVariant !== baseCandidate && fileExists(curlyVariant)) {
			return curlyVariant;
		}

		// Try combined NFD + curly quote (for French macOS screenshots like "Capture d'écran")
		const nfdCurlyVariant = tryCurlyQuoteVariant(nfdVariant);
		if (nfdCurlyVariant !== baseCandidate && fileExists(nfdCurlyVariant)) {
			return nfdCurlyVariant;
		}
	}

	return resolved;
}

// =============================================================================
// Tool-scope resolution (search/ast tools)
// =============================================================================

export interface ToolScopeOptions {
	rawPaths: string[];
	cwd: string;
	settings?: Settings;
	mcpManager?: MCPManager;
	getArtifactsDir?: () => string | null;
	getAuthorizedArtifactsDirs?: () => readonly string[];
	/** Verb used in the "Cannot {action} internal URL without a backing file: …" message. */
	internalUrlAction: string;
	/** Bind an artifact to its generation before resolving the rest of a mixed search. */
	captureArtifactPath?: (url: string) => Promise<string>;
	/** Collect absolute paths flagged immutable by their internal-URL handler. */
	trackImmutableSources?: boolean;
	/** Honor `exactFilePaths` from {@link resolveExplicitSearchPaths} (search-only). */
	surfaceExactFilePaths?: boolean;
	/** Extra hint appended to "Path not found" when stat fails and the user supplied multiple paths. */
	multipathStatHint?: string;
	/** Cancels internal-URL resolution and prevents further scope work. */
	signal?: AbortSignal;
}

export interface ToolScopeResolution {
	searchPath: string;
	scopePath: string;
	globFilter: string | undefined;
	isDirectory: boolean;
	multiTargets?: ResolvedSearchTarget[];
	exactFilePaths?: string[];
	missingPaths: string[];
	immutableSourcePaths: Set<string>;
}

/**
 * Shared path-input pipeline for `search`, `ast_grep`, and `ast_edit`:
 *  1. normalize + reject empty paths,
 *  2. resolve internal URLs through {@link InternalUrlRouter} to backing files,
 *  3. partition existing vs missing when multiple paths are supplied,
 *  4. derive a single search base path / glob, or a multi-target list,
 *  5. stat the resolved base path so callers can branch on directory vs file scope.
 */
export async function resolveToolSearchScope(opts: ToolScopeOptions): Promise<ToolScopeResolution> {
	const { rawPaths: inputs, cwd, internalUrlAction, getArtifactsDir, getAuthorizedArtifactsDirs } = opts;
	opts.signal?.throwIfAborted();
	const fetchEnabled = opts.settings?.get("fetch.enabled") ?? true;
	assertLocalOnlyReadPaths(inputs, fetchEnabled);
	const rawPaths = inputs.map(normalizePathLikeInput);
	if (rawPaths.some(rawPath => rawPath.length === 0)) {
		throw new ToolError("`paths` must contain non-empty paths or globs");
	}
	const internalRouter = InternalUrlRouter.instance();
	const resolvedPathInputs: string[] = [];
	const immutableSourcePaths = new Set<string>();
	const captured = new Set<string>();
	const parseInput = (input: string): ParsedSearchPath =>
		captured.has(input) ? { basePath: input } : parseSearchPath(input);
	for (const rawPath of rawPaths) {
		opts.signal?.throwIfAborted();
		if (!internalRouter.canHandle(rawPath)) {
			resolvedPathInputs.push(rawPath);
			continue;
		}
		if (hasGlobPathChars(rawPath)) {
			throw new ToolError(`Glob patterns are not supported for internal URLs: ${rawPath}`);
		}
		if (opts.captureArtifactPath && /^artifact:\/\//i.test(rawPath)) {
			const file = await opts.captureArtifactPath(rawPath);
			opts.signal?.throwIfAborted();
			// A spelling rewrite would lose the capture and route this target to disk grep.
			if (resolveToCwd(file, cwd) !== file) throw new ToolError("Artifact search path changed");
			captured.add(file);
			resolvedPathInputs.push(file);
			continue;
		}
		const resource = await internalRouter.resolve(rawPath, {
			cwd,
			settings: opts.settings,
			getArtifactsDir,
			getAuthorizedArtifactsDirs,
			mcpManager: opts.mcpManager,
			signal: opts.signal,
		});
		opts.signal?.throwIfAborted();
		if (!resource.sourcePath) {
			throw new ToolError(`Cannot ${internalUrlAction} internal URL without a backing file: ${rawPath}`);
		}
		if (opts.trackImmutableSources && resource.immutable) {
			immutableSourcePaths.add(path.resolve(resource.sourcePath));
		}
		resolvedPathInputs.push(resource.sourcePath);
	}
	assertLocalOnlyReadPaths(resolvedPathInputs, fetchEnabled);
	await assertLocalOnlyReadPathsResolved(resolvedPathInputs, cwd, fetchEnabled);

	let missingPaths: string[] = [];
	let effectivePaths = resolvedPathInputs;
	if (resolvedPathInputs.length > 1) {
		const partition = await partitionExistingPaths(resolvedPathInputs, cwd, parseInput);
		opts.signal?.throwIfAborted();
		if (partition.valid.length === 0) {
			throw new ToolError(`Path not found: ${partition.missing.join(", ")}`);
		}
		effectivePaths = partition.valid;
		missingPaths = partition.missing;
	}

	let searchPath: string;
	let scopePath: string;
	let globFilter: string | undefined;
	let multiTargets: ResolvedSearchTarget[] | undefined;
	let exactFilePaths: string[] | undefined;
	if (effectivePaths.length === 1) {
		const parsedPath = parseInput(effectivePaths[0] ?? ".");
		searchPath = resolveToCwd(parsedPath.basePath, cwd);
		globFilter = parsedPath.glob;
		scopePath = formatPathRelativeToCwd(searchPath, cwd);
	} else {
		const multiSearchPath = await resolveSearchPathItems([...new Set(effectivePaths)], cwd, undefined, captured);
		if (!multiSearchPath) {
			throw new ToolError("`paths` must contain at least one path or glob");
		}
		searchPath = multiSearchPath.basePath;
		multiTargets = multiSearchPath.targets;
		if (opts.surfaceExactFilePaths) {
			exactFilePaths = multiSearchPath.exactFilePaths;
			globFilter = exactFilePaths || multiTargets ? undefined : multiSearchPath.glob;
		} else {
			globFilter = multiTargets ? undefined : multiSearchPath.glob;
		}
		scopePath = multiSearchPath.scopePath;
	}

	// Admitted before the lookup below, so an outside target is refused the same way
	// whether or not it exists.
	const confinedTargets = [
		searchPath,
		...(exactFilePaths ?? []),
		...(multiTargets?.map(target => target.basePath) ?? []),
	];
	for (const target of confinedTargets) {
		await assertRealpathInsideActiveWorkspace(target);
		await assertLocalOnlyReadPathsResolved([target], cwd, fetchEnabled);
	}

	let isDirectory: boolean;
	try {
		const stat = await statSearchBase(searchPath);
		if (!stat) throw new Error("missing");
		isDirectory = stat.isDirectory;
	} catch {
		const hint = opts.multipathStatHint && rawPaths.length > 1 ? opts.multipathStatHint : "";
		throw new ToolError(`Path not found: ${scopePath}${hint}`);
	}
	return {
		searchPath,
		scopePath,
		globFilter,
		isDirectory,
		multiTargets,
		exactFilePaths,
		missingPaths,
		immutableSourcePaths,
	};
}
