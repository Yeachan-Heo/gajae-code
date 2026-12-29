import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { setAgentCliCwdGuard, setCredentialHelperCwd } from "@gajae-code/ai/agent-cli-cwd";
import type {
	confinedMkdirAll as confinedMkdirAllFn,
	confinedOpenRead as confinedOpenReadFn,
	confinedUnlink as confinedUnlinkFn,
	confinedWriteFileAtomic as confinedWriteFileAtomicFn,
} from "@gajae-code/natives";
import {
	getAgentDir,
	getConfigRootDir,
	getTrustedHomeDir,
	pathIsWithin,
	relativePathEscapesRoot,
	standardizeMacOSPath,
} from "@gajae-code/utils";
import { selectsSpawnedCode } from "@gajae-code/utils/shell-config";
import { GJC_DIR } from "../gjc-runtime/session-layout";

interface WorkspaceConfineNativeBindings {
	confinedMkdirAll: typeof confinedMkdirAllFn;
	confinedOpenRead: typeof confinedOpenReadFn;
	confinedUnlink: typeof confinedUnlinkFn;
	confinedWriteFileAtomic: typeof confinedWriteFileAtomicFn;
}

let workspaceConfineNativeBindingsCache: WorkspaceConfineNativeBindings | undefined;

function getWorkspaceConfineNativeBindings(): WorkspaceConfineNativeBindings {
	if (!workspaceConfineNativeBindingsCache) {
		workspaceConfineNativeBindingsCache = require("@gajae-code/natives") as WorkspaceConfineNativeBindings;
	}
	return workspaceConfineNativeBindingsCache;
}

/**
 * Host directories a confined shell may read: the OS, developer tools, and system-wide
 * package installs. User data outside the session root (home directories, shared
 * temp, package databases) is not among them.
 */
export const SYSTEM_READ_SUBPATHS = [
	"/bin",
	"/sbin",
	"/usr",
	"/System",
	"/Library",
	"/Applications",
	"/opt/homebrew",
	"/private/etc",
	"/private/var/select",
	"/dev",
] as const;

/** Exact directory entries the shell profile grants `literal` reads to. */
const SHELL_READABLE_LITERALS = ["/", "/etc", "/var", "/tmp", "/opt"] as const;

/** Additional subpath grants in the shell profile beyond {@link SYSTEM_READ_SUBPATHS}. */
const SHELL_READABLE_EXTRA_SUBPATHS = ["/private/var/db/timezone"] as const;

/**
 * Lexical containment: true when `candidate` is neither `root` nor beneath it. The
 * candidate is compared as written and never touched on disk: resolving it would follow
 * a symlink the model made and report on its target. Only the root is resolved, so
 * either spelling of a root under a symlinked directory (macOS `/tmp`) is accepted.
 */
export function pathEscapesWorkspace(root: string, candidate: string): boolean {
	const resolvedCandidate = path.resolve(candidate);
	return rootSpellings(root).every(spelling => relativePathEscapesRoot(path.relative(spelling, resolvedCandidate)));
}

/** `root` as written, canonical, and with the macOS `/private` prefix dropped. */
function rootSpellings(root: string): string[] {
	const resolved = path.resolve(root);
	let real: string;
	try {
		real = fsSync.realpathSync(resolved);
	} catch {
		return [resolved];
	}
	return [...new Set([resolved, real, standardizeMacOSPath(real)])];
}

/** `root` as the native helpers see it: its canonical path and the directory identity pinned for it. */
export interface PinnedRoot {
	realPath: string;
	/** `"<dev>:<ino>"`; the native helpers compare it with `fstat` on the root descriptor they open. */
	id: string;
}

const reservedConfinedHostPaths = new Set<string>();

/**
 * Reserve a host path every confined session root must stay outside of. Confined shell
 * containers live under such a path, and a root that contains it could read or modify
 * another session's private container.
 */
export function reserveConfinedHostPath(target: string): void {
	reservedConfinedHostPaths.add(path.resolve(target));
}

/**
 * Why `root` may not be a confined session root, or `undefined` when it may. A root may
 * not be a `.gjc` control directory or lie beneath one (its own `.gjc` would be the root
 * itself, so root-relative checks would not see the component), and it may not contain a
 * host path reserved for gjc's confined shell containers.
 */
export function confinedRootRefusal(root: string): string | undefined {
	const spellings = rootSpellings(root);
	for (const spelling of spellings) {
		if (foldedComponents(spelling).includes(GJC_DIR)) {
			return `--confine refused: the confined directory (${root}) is ${GJC_DIR} or lies beneath a ${GJC_DIR} control directory. Confine a project directory, not gjc's own control state.`;
		}
	}
	for (const spelling of spellings) {
		for (const reserved of reservedConfinedHostPaths) {
			if (!relativePathEscapesRoot(path.relative(spelling, reserved))) {
				return `--confine refused: the confined directory (${root}) contains gjc's confined shell container directory (${reserved}). Set TMPDIR outside every confined root so containers stay private to gjc.`;
			}
		}
	}
	return undefined;
}

/** A target admitted beneath the root, expressed relative to the pinned canonical root. */
interface ConfinedTarget {
	root: PinnedRoot;
	/** Symlink-free path relative to `root.realPath`. */
	relative: string;
}

const NATIVE_REASON_CODES: Record<string, string> = {
	not_found: "ENOENT",
	is_directory: "EISDIR",
	not_directory: "ENOTDIR",
	permission_denied: "EACCES",
	read_only: "EROFS",
};

/**
 * The filesystem boundary of a session opened with `gjc --confine`.
 *
 * Rule: while a session is confined, every file read, write, delete, and
 * mkdir a tool performs goes through one of these methods. Callers reach the
 * session's instance through the `...InsideActiveWorkspace` helpers in
 * `path-utils.ts`; they do not re-implement the checks.
 *
 * Each operation has two stages:
 *
 * 1. Path admission (TypeScript). The candidate is resolved through symlinks;
 *    a path that does not exist yet is resolved at its nearest existing
 *    ancestor, so creating `root/link/new` is rejected when `link` points
 *    outside. This only decides which relative path to ask for.
 * 2. Pinned access (native, `crates/pi-natives/src/confine_fs.rs`). The
 *    helper opens the root, checks that the descriptor is the directory
 *    pinned here, and walks every component with `openat(..., O_NOFOLLOW)`.
 *    A root or parent swapped after stage 1 fails the operation instead of
 *    redirecting it.
 *
 * The root's identity is pinned when the instance is created, which a confined
 * session does as it starts, and kept for the lifetime of the instance.
 * {@link WorkspaceConfinement.forRoot} hands out one instance per root for the
 * whole process, so every tool call, shell profile, and walk worker of a session
 * checks against the same pin rather than resolving the root's name again.
 */
export class WorkspaceConfinement {
	static readonly #byRoot = new Map<string, WorkspaceConfinement>();

	/**
	 * The process-wide boundary for `root`; created and pinned on first use. A root that
	 * cannot be pinned (missing, or not a directory) stays unpinned for the life of the
	 * process: every operation then fails rather than pinning whatever is there later.
	 */
	static forRoot(root: string): WorkspaceConfinement {
		const resolved = path.resolve(root);
		let confinement = WorkspaceConfinement.#byRoot.get(resolved);
		if (!confinement) {
			confinement = new WorkspaceConfinement(resolved);
			WorkspaceConfinement.#byRoot.set(resolved, confinement);
		}
		return confinement;
	}

	/**
	 * The root of a confined session in this process that contains `directory`.
	 * Roots stay listed for the life of the process: once a model could write under a
	 * root, its git config and attributes stay untrusted after the session ends.
	 */
	static rootContaining(directory: string): string | undefined {
		if (WorkspaceConfinement.#byRoot.size === 0) return undefined;
		const candidates = equivalentPaths(directory);
		for (const root of WorkspaceConfinement.#byRoot.keys()) {
			for (const rootPath of equivalentPaths(root)) {
				if (candidates.some(candidate => candidate === rootPath || pathIsWithin(rootPath, candidate))) return root;
			}
		}
		return undefined;
	}

	/**
	 * The boundary through which gjc must open `file`, a path the user rather than the model
	 * named (a launch argument, an export, a dropped image), or `undefined` when the path has
	 * nothing to do with a confined root. In a root the model may have replaced any name on the
	 * path with a link. Throws for an outside path that leads through a root.
	 */
	static forUserPath(file: string): WorkspaceConfinement | undefined {
		const resolved = path.resolve(file);
		// Not normalized: the kernel follows a link before a later `..`.
		const asWritten = path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`;
		for (const confinement of WorkspaceConfinement.#byRoot.values()) {
			if (equivalentPaths(confinement.root).some(root => pathIsWithin(root, resolved))) return confinement;
			if (reachesRoot(confinement.root, asWritten)) {
				throw new Error(
					`The path leads through the confined session root (${confinement.root}), where the model could redirect it: ${file}`,
				);
			}
		}
		return undefined;
	}

	readonly root: string;
	readonly #pin: PinnedRoot | Error;

	private constructor(root: string) {
		this.root = root;
		this.#pin = pinRoot(root);
	}

	/** The pinned root; throws when `root` could not be pinned. */
	get #pinned(): PinnedRoot {
		if (this.#pin instanceof Error) throw this.#pin;
		return this.#pin;
	}

	/**
	 * The pinned root, after checking that its canonical path still names the pinned
	 * directory itself (not a link to it, and not another directory moved into its
	 * place). Sandbox profiles are built from this path, never from the root's name.
	 */
	verifiedRoot(): PinnedRoot {
		const pinned = this.#pinned;
		let stat: fsSync.BigIntStats | undefined;
		try {
			stat = fsSync.lstatSync(pinned.realPath, { bigint: true });
		} catch {
			stat = undefined;
		}
		if (!stat?.isDirectory() || `${stat.dev}:${stat.ino}` !== pinned.id) {
			throw new Error(
				`The confined session root (${pinned.realPath}) was moved or replaced after the session started; restart the session in the directory you mean to confine.`,
			);
		}
		return pinned;
	}

	/** Lexical check only; use {@link realpathEscapes} before touching the path. */
	escapes(candidate: string): boolean {
		return pathEscapesWorkspace(this.root, candidate);
	}

	/** True when `candidate` resolves, through symlinks, outside the root. */
	async realpathEscapes(candidate: string): Promise<boolean> {
		return (await this.#resolve(candidate, true)) === undefined;
	}

	/**
	 * Synchronous probe for choosing between spellings of a path the model named: true
	 * when `candidate` exists and resolves beneath the root. A path that resolves
	 * outside reads as absent, so the choice says nothing about outside targets. It
	 * admits nothing; the chosen path still goes through the pinned walk.
	 */
	existsBeneathRootSync(candidate: string): boolean {
		let real: string;
		try {
			real = fsSync.realpathSync(candidate);
		} catch {
			return false;
		}
		return !pathEscapesWorkspace(this.root, real);
	}

	/**
	 * Open an existing regular file for reading through the pinned walk. A file with
	 * more than one hard link is refused: another of its names may lie outside the root.
	 * So is anything under `.gjc` (see {@link isGjcControlPath}): gjc keeps there the
	 * transcripts, tool artifacts, and workflow state of sessions run in the directory,
	 * which an unconfined session may have filled with files from outside the root, and
	 * the endpoints and tokens that drive sessions outside the sandbox.
	 */
	async openFile(candidate: string): Promise<fs.FileHandle> {
		const target = await this.#require(candidate, true);
		if (isGjcControlPath(target.relative)) {
			throw new Error(
				`A confined session cannot read ${GJC_DIR}, where gjc keeps session transcripts, tool artifacts, workflow state, and control endpoints, which may hold content from outside the root: ${candidate}`,
			);
		}
		const fd = this.#native(candidate, () =>
			getWorkspaceConfineNativeBindings().confinedOpenRead(target.root.realPath, target.root.id, target.relative),
		);
		try {
			// Opening /dev/fd/N duplicates the already-open file; it does not walk
			// the original pathname again.
			return await fs.open(`/dev/fd/${fd}`, "r");
		} finally {
			fsSync.closeSync(fd);
		}
	}

	async readFile(candidate: string): Promise<Buffer> {
		const handle = await this.openFile(candidate);
		try {
			return Buffer.from(await handle.readFile());
		} finally {
			await handle.close();
		}
	}

	/**
	 * Check, without touching the file, that {@link writeFile} (`followFinal` true) or
	 * {@link unlink} (`followFinal` false) would admit `candidate`, so a multi-step
	 * change can be refused before its first step writes anything.
	 */
	async assertWritable(candidate: string, followFinal: boolean): Promise<void> {
		await this.#requireWritable(candidate, followFinal);
	}

	/** Atomically replace or create a file; missing parents are created through the same walk. */
	async writeFile(candidate: string, content: string | Uint8Array): Promise<void> {
		const target = await this.#requireWritable(candidate, true);
		const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
		this.#native(candidate, () =>
			getWorkspaceConfineNativeBindings().confinedWriteFileAtomic(
				target.root.realPath,
				target.root.id,
				target.relative,
				bytes,
				true,
			),
		);
	}

	/** Remove a file. A final symlink is removed itself; its target is untouched. */
	async unlink(candidate: string): Promise<void> {
		const target = await this.#requireWritable(candidate, false);
		this.#native(candidate, () =>
			getWorkspaceConfineNativeBindings().confinedUnlink(target.root.realPath, target.root.id, target.relative),
		);
	}

	/** Create a directory and any missing ancestors. */
	async mkdir(candidate: string): Promise<void> {
		const target = await this.#requireWritable(candidate, true);
		this.#native(candidate, () =>
			getWorkspaceConfineNativeBindings().confinedMkdirAll(target.root.realPath, target.root.id, target.relative),
		);
	}

	/**
	 * Stage 1: admit `candidate` and express it relative to the pinned root,
	 * or return `undefined` when it escapes. With `followFinal` false the last
	 * component is kept as written (only its parent is resolved), so unlinking
	 * a symlink names the link rather than its target.
	 */
	async #resolve(candidate: string, followFinal: boolean): Promise<ConfinedTarget | undefined> {
		const absolute = path.resolve(candidate);
		if (!followFinal) {
			const parent = await this.#resolve(path.dirname(absolute), true);
			if (!parent) return undefined;
			const relative = path.join(parent.relative, path.basename(absolute));
			return relative === "" || relativePathEscapesRoot(relative) ? undefined : { root: parent.root, relative };
		}
		const root = this.#pinned;
		const existing = nearestExistingPathSync(absolute);
		if (existing === undefined) return undefined;
		let realExisting: string;
		try {
			realExisting = await fs.realpath(existing);
		} catch {
			// A dangling or looping symlink, or an ancestor gjc cannot search: nothing to
			// admit, and the error would describe a target that may lie outside the root.
			return undefined;
		}
		const missingSuffix = path.relative(existing, absolute);
		const resolved = missingSuffix ? path.resolve(realExisting, missingSuffix) : realExisting;
		// Both sides are canonical already; compare them without touching the disk again.
		if (relativePathEscapesRoot(path.relative(root.realPath, resolved))) return undefined;
		return { root, relative: path.relative(root.realPath, resolved) };
	}

	async #require(candidate: string, followFinal: boolean): Promise<ConfinedTarget> {
		const target = await this.#resolve(candidate, followFinal);
		if (!target) throw this.#escapeError(candidate);
		return target;
	}

	/**
	 * gjc keeps per-session state and project configuration in `.gjc` and writes there
	 * from the host by pathname, so the model may read `.gjc` but not change it. Bun
	 * loads `bunfig.toml` (and any code it preloads) from the directory a source-run gjc
	 * starts in, so the model may not create or change that either.
	 */
	async #requireWritable(candidate: string, followFinal: boolean): Promise<ConfinedTarget> {
		const target = await this.#require(candidate, followFinal);
		if (isGjcControlPath(target.relative)) {
			throw new Error(
				`A confined session cannot modify ${GJC_DIR}, where gjc keeps its session state and configuration: ${candidate}`,
			);
		}
		if (isBunConfigPath(target.relative)) {
			throw new Error(
				`A confined session cannot modify ${BUN_CONFIG_FILE}, which Bun loads before a source-run gjc starts: ${candidate}`,
			);
		}
		return target;
	}

	/** Stage 2: run a native helper and map its `confine:<reason>` error onto an fs-style error. */
	#native<T>(candidate: string, operation: () => T): T {
		try {
			return operation();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const match = /^confine:([a-z_]+): (.*)$/s.exec(message);
			if (!match) throw error;
			const [, reason, detail] = match;
			if (reason === "escape") throw this.#escapeError(candidate, error);
			const mapped = new Error(`${detail}: ${candidate}`, { cause: error }) as NodeJS.ErrnoException;
			const code = NATIVE_REASON_CODES[reason];
			if (code) mapped.code = code;
			throw mapped;
		}
	}

	#escapeError(candidate: string, cause?: unknown): Error {
		return new Error(
			`Path resolves outside the confined session root (${this.root}): ${candidate}`,
			cause === undefined ? undefined : { cause },
		);
	}
}

/**
 * A path component as the default macOS volume compares names: canonically decomposed
 * and case-folded, so `.GJC` names `.gjc`, and `bun\uFB01g.toml` (with the `fi`
 * ligature) names `bunfig.toml`. Folding uppercase first expands ligatures and `ß`,
 * which lowercasing alone leaves unchanged.
 */
function foldedComponents(relative: string): string[] {
	return relative.split(path.sep).map(component => component.normalize("NFD").toUpperCase().toLowerCase());
}

/** True when a root-relative path has a component the volume resolves to `.gjc`. */
export function isGjcControlPath(relative: string): boolean {
	return foldedComponents(relative).includes(GJC_DIR);
}

/** The Bun configuration file Bun reads from its working directory at startup. */
export const BUN_CONFIG_FILE = "bunfig.toml";

/** True when a root-relative path has a component the volume resolves to `bunfig.toml`, folded as {@link isGjcControlPath}. */
export function isBunConfigPath(relative: string): boolean {
	return foldedComponents(relative).includes(BUN_CONFIG_FILE);
}

/**
 * The directory for a host command an operator or gjc itself runs: `directory`, or the
 * agent directory when that lies in a confined root. Programs read configuration and code
 * from their working directory (git's fsmonitor, Python's modules), which the model writes.
 */
export function hostCommandCwd(directory: string = process.cwd()): string {
	return WorkspaceConfinement.rootContaining(directory) === undefined ? directory : getAgentDir();
}

setCredentialHelperCwd(hostCommandCwd);

// An agent CLI (Devin, or Antigravity in agent mode) works in its directory with its own tools,
// outside the sandbox. Model discovery and usage checks start the same programs.
setAgentCliCwdGuard(directory =>
	WorkspaceConfinement.rootContaining(directory) === undefined
		? undefined
		: "This model runs its own agent outside the sandbox, so it is unavailable in a confined session. Choose another model.",
);

/**
 * Why the host must not run git in `directory`, or `undefined` when it may. A model in a
 * confined session can rewrite `.git/config` under its root (clean filters, fsmonitor,
 * hooks), and host git would run those commands outside the sandbox.
 */
export function hostGitRefusal(directory: string): string | undefined {
	const root = WorkspaceConfinement.rootContaining(directory);
	return root === undefined
		? undefined
		: `gjc does not run git outside the sandbox in a confined session root (${root}): ${directory}`;
}

/** Lexical and, when resolvable, canonical spellings of a storage path. */
function storagePathCandidates(directory: string): string[] {
	const resolved = path.resolve(directory);
	const candidates = [resolved];
	const existing = nearestExistingPathSync(directory);
	if (existing !== undefined) {
		try {
			const real = path.resolve(fsSync.realpathSync(existing), path.relative(existing, resolved));
			if (!candidates.includes(real)) candidates.push(real);
		} catch {
			// Unresolvable: the spelling as written alone decides.
		}
	}
	return candidates;
}

/** The shell-readable prefix or literal `candidate` resolves into, or `undefined`. */
function confinedShellReadableLocation(candidate: string): string | undefined {
	const resolved = path.resolve(standardizeMacOSPath(candidate));
	for (const literal of SHELL_READABLE_LITERALS) {
		if (resolved === literal) return literal;
	}
	for (const dir of [...SYSTEM_READ_SUBPATHS, ...SHELL_READABLE_EXTRA_SUBPATHS]) {
		if (resolved === dir || resolved.startsWith(`${dir}/`)) return dir;
	}
	return undefined;
}

/**
 * Variables besides those of {@link selectsSpawnedCode} whose value names credentials,
 * settings, a program, or a directory that a program on the host loads its own files from.
 */
const HOST_VARIABLES = new Set([
	"AWS_CONFIG_FILE",
	"AWS_SHARED_CREDENTIALS_FILE",
	"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
	"CLOUDSDK_CONFIG",
	"EDITOR",
	"GH_CONFIG_DIR",
	"GIT_EDITOR",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"NODE_PATH",
	"SHELL",
	"TEMP",
	"TMP",
	"TMPDIR",
	"TMUX_TMPDIR",
	"VISUAL",
]);

/** Of the variables checked, the ones that always hold one path, so a relative value is refused too. */
const SINGLE_PATH_VARIABLES = new Set([
	"AWS_CONFIG_FILE",
	"AWS_SHARED_CREDENTIALS_FILE",
	"BASH_ENV",
	"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
	"CLOUDSDK_CONFIG",
	"GH_CONFIG_DIR",
	"GIT_CONFIG_GLOBAL",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"PYTHONUSERBASE",
	"TEMP",
	"TMP",
	"TMPDIR",
	"TMUX_TMPDIR",
	"ZDOTDIR",
]);

/**
 * Names that, directly beneath `/` on macOS, address a file by inode or change how links
 * resolve. `..` and relative links after one do not follow the text, so a path through one
 * is refused.
 */
const MAGIC_PATH_NAMES = new Set([".vol", ".nofollow", ".resolve"]);

/** Whether this process cannot search `directory`, so the kernel opens nothing beneath it either. */
function searchDenied(directory: string): boolean {
	try {
		fsSync.accessSync(directory, fsSync.constants.X_OK);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EACCES";
	}
}

/**
 * What `name` in `directory` is to a path walk: the target of a link, `"other"` for a name
 * that exists and is no link, `"missing"` when nothing can be opened through it, or
 * `"unreadable"` when it may be a link the kernel follows but this process cannot read. The
 * kernel needs no read permission on a link, and it follows short relative links into
 * directories whose full path is too long to look up.
 */
function lookUpName(directory: string, name: string): { target: string } | "other" | "missing" | "unreadable" {
	// macOS volumes allow 255 UTF-16 units in a name, counted composed (measured); Linux fewer.
	if (name.normalize("NFC").length > 255) return "missing";
	const file = path.join(directory, name);
	try {
		return { target: fsSync.readlinkSync(file) };
	} catch {
		// Decided below.
	}
	try {
		return fsSync.lstatSync(file).isSymbolicLink() ? "unreadable" : "other";
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT" || code === "ENOTDIR") return "missing";
		return code === "EACCES" && searchDenied(directory) ? "missing" : "unreadable";
	}
}

/** The real path of `target`, or `target` when it is missing; `realRoot` is recognized even where realpath is denied. */
function canonicalDirectory(target: string, realRoot: string): string {
	try {
		return fsSync.realpathSync.native(target);
	} catch {
		// realpath needs read permission on macOS; stat does not.
	}
	try {
		const [stat, rootStat] = [target, realRoot].map(file => fsSync.statSync(file, { bigint: true }));
		if (stat.dev === rootStat.dev && stat.ino === rootStat.ino) return realRoot;
	} catch {
		// Missing.
	}
	return target;
}

/**
 * Whether resolving the absolute path `target` looks up a name beneath `root`, or ends at
 * the root itself. The model can create or replace every such name, so a link there that leads
 * out again counts too. With `allowControlDirectory`, names beneath the root's top-level
 * `.gjc`, which the model cannot change, do not count, but the walk goes on through them.
 *
 * This walks as the kernel does: a link is followed before a later `..` applies. Each
 * directory is compared by its real path, because one directory has many spellings (case,
 * Unicode form, `/System/Volumes/Data`).
 */
function looksUpNameInRoot(root: string, target: string, allowControlDirectory = false): boolean {
	const lexicalRoot = path.resolve(root);
	const realRoot = canonicalDirectory(lexicalRoot, lexicalRoot);
	const modelControls = (file: string) => {
		const relative = path.relative(realRoot, file);
		if (relativePathEscapesRoot(relative)) return false;
		return !(allowControlDirectory && foldedComponents(relative)[0] === GJC_DIR);
	};
	const pending = target.split(path.sep).reverse();
	let current: string = path.sep;
	let links = 0;
	while (pending.length > 0) {
		const part = pending.pop()!;
		if (part === "" || part === ".") continue;
		if (part === "..") {
			current = path.dirname(current);
			continue;
		}
		if (current === path.sep && MAGIC_PATH_NAMES.has(part.toLowerCase())) return true;
		const next = path.join(current, part);
		// Passing through the root itself is fine; ending there is judged below.
		if (next !== realRoot && modelControls(next)) return true;
		const link = lookUpName(current, part);
		if (link === "unreadable") return true;
		// Nothing opens beyond a missing name. One in the root may still be created, also by gjc
		// beneath `.gjc`, so only one outside ends the walk.
		if (link === "missing" && relativePathEscapesRoot(path.relative(realRoot, next))) return false;
		if (link === "missing" || link === "other") {
			current = canonicalDirectory(next, realRoot);
			continue;
		}
		// The kernel gives up on longer chains, so nothing is opened through one.
		if (++links > 40) return false;
		pending.push(...link.target.split(path.sep).reverse());
		if (path.isAbsolute(link.target)) current = path.sep;
	}
	return modelControls(current);
}

/** Whether the absolute path `target` resolves into or through the root; some readers apply `..` as text first. */
function reachesRoot(root: string, target: string): boolean {
	return [...new Set([target, path.resolve(target)])].some(spelling => looksUpNameInRoot(root, spelling));
}

/**
 * Create a file the user asked for, such as an export, with `write`. In a confined root the
 * content is drafted outside and published through the pinned walk
 * (see {@link WorkspaceConfinement.forUserPath}).
 */
export async function writeUserRequestedFile(file: string, write: (file: string) => Promise<unknown>): Promise<void> {
	const confinement = WorkspaceConfinement.forUserPath(file);
	if (!confinement) {
		await write(file);
		return;
	}
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-confined-write-"));
	try {
		const draft = path.join(directory, "draft");
		await write(draft);
		await confinement.writeFile(path.resolve(file), await fs.readFile(draft));
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
}

/** Whether `file` as written names nothing, so no open of it could succeed. */
export function namesNothing(file: string): boolean {
	try {
		fsSync.lstatSync(file);
		return false;
	} catch (error) {
		return ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes((error as NodeJS.ErrnoException).code ?? "");
	}
}

/** Read a file the user named, without following a link the model placed in a confined root. */
export async function readUserRequestedFile(file: string): Promise<Buffer> {
	const confinement = WorkspaceConfinement.forUserPath(file);
	return confinement ? await confinement.readFile(path.resolve(file)) : await fs.readFile(file);
}

/** Programs gjc itself starts by name on the host. */
const HOST_PROGRAMS = [
	"arecord",
	"bun",
	"cmux",
	"defaults",
	"ffmpeg",
	"gh",
	"git",
	"herdr",
	"node",
	"open",
	"osascript",
	"pbcopy",
	"pbpaste",
	"pip",
	"pip3",
	"py",
	"python",
	"python3",
	"sox",
	"ssh",
	"tmux",
	"uv",
] as const;

/**
 * Files in subdirectories of the home directory that gjc or a program in
 * {@link HOST_PROGRAMS} takes settings, commands or credentials from. Links directly in the
 * home directory, such as `~/.zshrc`, are found by listing it.
 */
const HOME_CONFIG_FILES = [
	".aws/config",
	".aws/credentials",
	".cursor/settings.json",
	".gemini/settings.json",
	".ssh/config",
] as const;

/** The same for files beneath `~/.config`, which `XDG_CONFIG_HOME` may move for some programs. */
const XDG_CONFIG_FILES = [
	"gcloud/application_default_credentials.json",
	"gh/config.yml",
	"git/config",
	"opencode/opencode.json",
	"tmux/tmux.conf",
] as const;

/** Directories of the gjc and agent directories that hold only data gjc writes, often tens of thousands of files. */
const GJC_DATA_DIRECTORIES = ["blobs", "runtime", "sessions"];

/**
 * The links in `directory` down to `depth` levels, also through linked directories, but not
 * beneath a path in `skipped`. Throws when a directory cannot be listed although files in it
 * can be opened.
 */
function linksIn(directory: string, depth: number, skipped: ReadonlySet<string> = new Set()): string[] {
	let entries: fsSync.Dirent[];
	try {
		entries = fsSync.readdirSync(directory, { withFileTypes: true });
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		// macOS answers EPERM for folders it keeps private from this process, files included.
		if (["ENOENT", "ENOTDIR", "ELOOP", "EPERM"].includes(code ?? "") || searchDenied(directory)) return [];
		throw error;
	}
	return entries.flatMap(entry => {
		const file = path.join(directory, entry.name);
		const isLink = entry.isSymbolicLink();
		const beneath =
			depth > 1 && (isLink || entry.isDirectory()) && !skipped.has(file) ? linksIn(file, depth - 1, skipped) : [];
		return isLink ? [file, ...beneath] : beneath;
	});
}

/**
 * Why the user's own configuration cannot serve a session confined to `root`, or
 * `undefined`. A configuration file kept in a repository and linked from the home or agent
 * directory is the model's to edit when that repository is the root, and gjc or a program it
 * starts acts on it on the host. Besides the known files, every hidden link in the home
 * directory counts, because each program reads its own.
 */
export function confinedUserConfigRefusal(
	root: string,
	agentDir: string = getAgentDir(),
	home: string = getTrustedHomeDir(),
	configRoot: string = getConfigRootDir(),
	env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
	const configHomes = [path.join(home, ".config"), env.XDG_CONFIG_HOME].filter(
		(directory): directory is string => directory !== undefined && path.isAbsolute(directory),
	);
	const gjcDirectories = [...new Set([configRoot, path.resolve(agentDir)])];
	const data = new Set(
		gjcDirectories.flatMap(directory => GJC_DATA_DIRECTORIES.map(name => path.join(directory, name))),
	);
	let file: string | undefined;
	try {
		const files = [
			...HOME_CONFIG_FILES.map(name => path.join(home, name)),
			...configHomes.flatMap(directory => XDG_CONFIG_FILES.map(name => path.join(directory, name))),
			// Deep enough for `skills/<name>/SKILL.md` and `extensions/<name>/index.ts`.
			...gjcDirectories.flatMap(directory => linksIn(directory, 3, data)),
		];
		const links = [
			...[home, ...(env.ZDOTDIR ? [env.ZDOTDIR] : [])]
				.flatMap(directory => linksIn(directory, 1))
				.filter(link => path.basename(link).startsWith(".")),
			...configHomes.flatMap(directory => linksIn(directory, 2)),
			...(env.GH_CONFIG_DIR ? linksIn(env.GH_CONFIG_DIR, 1) : []),
		];
		// A root beneath `~/.config` may hold links of its own, so a link counts only when its
		// directory is outside the root.
		file =
			files.find(candidate => reachesRoot(root, candidate)) ??
			links.find(link => reachesRoot(root, link) && !reachesRoot(root, path.dirname(link)));
	} catch (error) {
		return `--confine refused: the user configuration cannot be checked for links into the confined directory ${root}: ${(error as Error).message}`;
	}
	return (
		file &&
		`--confine refused: ${file} is in, or may resolve into, the confined directory ${root}, where the model could change configuration that is used outside the sandbox. If it is a link, replace it with a copy, or start gjc in another directory.`
	);
}

/**
 * Whether a path in `value` leads into the root. The value may be a path, a list of them, or
 * a command line, and programs quote and encode differently. So the text from every `/` on is
 * tried as a path: what follows the path only lengthens its last name, which does not hide a
 * directory above it. The single parts are tried as well, for a path that ends at a link or
 * at the root. All of it is repeated without quoting characters and with `%20` and the like
 * decoded. It may also refuse an outside path that ends in the root's own path.
 */
function valueNamesRoot(root: string, value: string): boolean {
	const spellings = new Set([value, value.replace(/["'\\]/g, "")]);
	for (const spelling of [...spellings]) {
		spellings.add(
			spelling.replace(/(?:%[0-9a-f]{2})+/gi, encoded => Buffer.from(encoded.replaceAll("%", ""), "hex").toString()),
		);
	}
	return [...spellings].some(spelling => {
		const tails = [...spelling.matchAll(/\//g)].map(match => spelling.slice(match.index));
		const parts = [/:/, /["']/, /[\s=,"']+/].flatMap(separator =>
			spelling.split(separator).flatMap(part => (part.includes("/") ? [part.slice(part.indexOf("/"))] : [])),
		);
		return [...new Set([...tails, ...parts])].some(candidate => reachesRoot(root, candidate));
	});
}

/**
 * Why the environment lets a session confined to `root` choose what the host runs, or
 * `undefined`. gjc starts host programs such as `gh` and `tmux` by name, so a `PATH` entry in
 * the root would let the model supply them. An empty or relative entry is refused
 * wherever it leads, because it depends on the directory each program starts in.
 */
export function confinedHostEnvironmentRefusal(
	root: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
	for (const entry of env.PATH?.split(path.delimiter) ?? []) {
		if (!path.isAbsolute(entry) || reachesRoot(root, entry)) {
			const problem = path.isAbsolute(entry)
				? `resolves, or may resolve, into the confined directory ${root}`
				: entry.startsWith("~")
					? "starts with an unexpanded ~, which makes it relative"
					: "is empty or relative";
			return `--confine refused: the PATH entry ${JSON.stringify(entry)} ${problem}, so the model could replace programs gjc runs outside the sandbox. Remove it from PATH or write a full path outside the root (check an active virtual environment, your shell profile, and /etc/paths.d), and start again.`;
		}
		for (const name of HOST_PROGRAMS) {
			const program = path.join(entry, name);
			const found = lookUpName(entry, name);
			if (found === "missing" || found === "other" || !reachesRoot(root, program)) continue;
			return `--confine refused: ${program} is a link that resolves, or may resolve, into the confined directory ${root}, so the model could replace a program gjc runs outside the sandbox. Remove the link or its directory from PATH, and start again.`;
		}
	}
	for (const [name, variable] of Object.entries(env)) {
		const value = variable?.trim();
		const loaderVariable = name.startsWith("DYLD_") && !name.startsWith("DYLD_PRINT_");
		if (!value || !(loaderVariable || HOST_VARIABLES.has(name) || selectsSpawnedCode(name))) continue;
		// gjc's own helpers start in the root before their sandbox applies. They are Bun
		// programs, which resolve a relative module or library directory from there.
		if (name === "BUN_OPTIONS" || name === "BUN_INSPECT_PRELOAD") {
			return `--confine refused: ${name} (${value}) can make Bun load code, and gjc starts Bun programs in the confined directory ${root} before their sandbox applies. Unset ${name}.`;
		}
		// "0" turns Bun's cache off.
		if (name === "BUN_RUNTIME_TRANSPILER_CACHE_PATH" && value === "0") continue;
		let paths: string[] | undefined;
		if (SINGLE_PATH_VARIABLES.has(name)) paths = [value];
		else if (loaderVariable || name === "NODE_PATH") paths = value.split(path.delimiter).filter(part => part !== "");
		const relative = paths?.find(file => !path.isAbsolute(file));
		if (relative !== undefined) {
			return `--confine refused: ${name} contains ${relative}, which is not a full path, so what it names may depend on the current directory. Write a full path, or unset ${name}.`;
		}
		if (paths ? paths.some(file => reachesRoot(root, file)) : valueNamesRoot(root, value)) {
			return `--confine refused: ${name} (${value}) resolves, or may resolve, into the confined directory ${root}, where the model could change what programs outside the sandbox load or which credentials they use. Keep it outside ${root}, or unset ${name}.`;
		}
	}
	return undefined;
}

/**
 * Why a confined session rooted at `root` may not keep gjc's own files (its transcript
 * and artifacts, the agent directory, or an `--mcp-config` file) at `directory`, or
 * `undefined` when it may.
 * gjc appends transcripts and writes and reads artifacts from the unsandboxed host by
 * pathname, so a directory the model can write would let it plant a symlink that
 * redirects those host reads and writes to any host file. A directory outside the root
 * (as written and as resolved) is fine, and so is one beneath the root's top-level
 * `.gjc`, which the model can neither write, rename, nor read beneath, unless
 * `allowControlDirectory` is false: storage holding secrets or code gjc loads stays
 * outside the root altogether rather than relying on those name-based rules alone.
 */
export function confinedStorageRefusal(
	root: string,
	directory: string,
	label: string,
	{ allowControlDirectory = true }: { allowControlDirectory?: boolean } = {},
): string | undefined {
	const rootRefusal = confinedRootRefusal(root);
	if (rootRefusal) return rootRefusal;
	// Kept beside the walk below: this also covers a root that does not exist yet, and its
	// message is more specific.
	const spellings = rootSpellings(root);
	const candidates = storagePathCandidates(directory);
	for (const candidate of candidates) {
		for (const spelling of spellings) {
			const relative = path.relative(spelling, candidate);
			if (relativePathEscapesRoot(relative)) continue;
			const [first] = foldedComponents(relative);
			if (allowControlDirectory && first === GJC_DIR) continue;
			return allowControlDirectory
				? `--confine refused: the ${label} (${directory}) is inside the confined directory ${root}, where the model could change or redirect what gjc reads and writes there. Keep it outside ${root}, or under ${path.join(root, GJC_DIR)}.`
				: `--confine refused: the ${label} (${directory}) is inside the confined directory ${root}. Keep it outside ${root}, \`.gjc\` included.`;
		}
	}
	if (looksUpNameInRoot(root, path.resolve(directory), allowControlDirectory)) {
		return `--confine refused: the ${label} (${directory}) resolves, or may resolve, through the confined directory ${root}, where the model could redirect it. Keep it outside ${root}.`;
	}
	for (const candidate of candidates) {
		const readable = confinedShellReadableLocation(candidate);
		if (readable !== undefined) {
			return `--confine refused: the ${label} (${directory}) resolves to a location the confined shell can read (${readable}). Keep it outside shell-readable system paths.`;
		}
	}
	return undefined;
}

/**
 * Shared storage-placement admission for confined managers and SDK sessions: the
 * transcript directory and the transcript file's directory must stay outside the
 * model-writable root (or beneath its top-level `.gjc`), and the agent directory, which
 * holds credentials, outside the root altogether. An explicit MCP config file and
 * explicit extension modules run on the unsandboxed host, so the model must not be able
 * to rewrite the files a session loads them from: they follow the CLI's placement rule
 * for `--mcp-config`. (A confined session loads no hook module at all.) Also applies
 * {@link confinedHostEnvironmentRefusal} and {@link confinedUserConfigRefusal}.
 */
export function confinedStoragePlacementRefusal(
	root: string,
	placement: {
		readonly sessionDir?: string | undefined;
		readonly sessionFile?: string | undefined;
		readonly agentDir?: string | undefined;
		readonly mcpConfigPath?: string | undefined;
		/** Resolved paths of extension modules the session will load. */
		readonly extensionPaths?: readonly string[];
	},
): string | undefined {
	// An open that skips this check must start no program by name.
	const environmentRefusal =
		confinedHostEnvironmentRefusal(root) ?? confinedUserConfigRefusal(root, placement.agentDir);
	if (environmentRefusal) return environmentRefusal;
	const rootRefusal = confinedRootRefusal(root);
	if (rootRefusal) return rootRefusal;
	return (
		(placement.sessionDir ? confinedStorageRefusal(root, placement.sessionDir, "session directory") : undefined) ??
		(placement.sessionFile
			? confinedStorageRefusal(root, path.dirname(placement.sessionFile), "session directory")
			: undefined) ??
		(placement.agentDir
			? confinedStorageRefusal(root, placement.agentDir, "agent directory", { allowControlDirectory: false })
			: undefined) ??
		(placement.mcpConfigPath
			? confinedStorageRefusal(root, placement.mcpConfigPath, "MCP config file")
			: undefined) ??
		placement.extensionPaths
			?.map(extension => confinedStorageRefusal(root, extension, "extension"))
			.find(refusal => refusal !== undefined)
	);
}

/** The canonical path and identity of the directory `root` names now. */
function pinRoot(root: string): PinnedRoot | Error {
	const refusal = confinedRootRefusal(root);
	if (refusal) return new Error(refusal);
	try {
		const realPath = fsSync.realpathSync(root);
		const stat = fsSync.statSync(realPath, { bigint: true });
		if (!stat.isDirectory()) return new Error(`Confined session root is not a directory: ${realPath}`);
		return { realPath, id: `${stat.dev}:${stat.ino}` };
	} catch (error) {
		return new Error(`Confined session root cannot be opened: ${root}`, { cause: error });
	}
}

/** The lexical path and, when it exists, its canonical path. */
function equivalentPaths(candidate: string): string[] {
	const resolved = path.resolve(candidate);
	try {
		const real = fsSync.realpathSync(resolved);
		return real === resolved ? [resolved] : [resolved, real];
	} catch {
		return [resolved];
	}
}

/** For callers that hold only a root path, e.g. a task child validating its cwd against the parent's root. */
export function directoryEscapesWorkspace(root: string, candidate: string): Promise<boolean> {
	return WorkspaceConfinement.forRoot(root).realpathEscapes(candidate);
}

/**
 * `candidate` or its nearest ancestor that exists, or `undefined` when a component
 * cannot be inspected. ENOTDIR counts as missing, like ENOENT: either way nothing of
 * that name exists beneath the ancestor. Any other error (EACCES, ELOOP, ...) is
 * dropped rather than surfaced, because through an outside symlink its code would
 * report on outside paths the sandbox hides from the model.
 */
function nearestExistingPathSync(candidate: string): string | undefined {
	let current = path.resolve(candidate);
	for (;;) {
		try {
			fsSync.lstatSync(current);
			return current;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const parent = path.dirname(current);
			if ((code !== "ENOENT" && code !== "ENOTDIR") || parent === current) return undefined;
			current = parent;
		}
	}
}
