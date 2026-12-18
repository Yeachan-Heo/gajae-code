import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { confinedMkdirAll, confinedOpenRead, confinedUnlink, confinedWriteFileAtomic } from "@gajae-code/natives";
import { pathIsWithin, relativePathEscapesRoot, standardizeMacOSPath } from "@gajae-code/utils";
import { GJC_DIR } from "../gjc-runtime/session-layout";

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
	 */
	async openFile(candidate: string): Promise<fs.FileHandle> {
		const target = await this.#require(candidate, true);
		if (isSdkEndpointPath(target.relative)) {
			throw new Error(
				`A confined session cannot read ${SDK_ENDPOINT_DIR}, where gjc sessions publish their control endpoints and tokens: ${candidate}`,
			);
		}
		if (isGjcSessionTranscriptPath(target.relative)) {
			throw new Error(
				`A confined session cannot read a persisted session transcript under ${GJC_DIR}: ${candidate}`,
			);
		}
		const fd = this.#native(candidate, () => confinedOpenRead(target.root.realPath, target.root.id, target.relative));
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
			confinedWriteFileAtomic(target.root.realPath, target.root.id, target.relative, bytes, true),
		);
	}

	/** Remove a file. A final symlink is removed itself; its target is untouched. */
	async unlink(candidate: string): Promise<void> {
		const target = await this.#requireWritable(candidate, false);
		this.#native(candidate, () => confinedUnlink(target.root.realPath, target.root.id, target.relative));
	}

	/** Create a directory and any missing ancestors. */
	async mkdir(candidate: string): Promise<void> {
		const target = await this.#requireWritable(candidate, true);
		this.#native(candidate, () => confinedMkdirAll(target.root.realPath, target.root.id, target.relative));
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
	 * from the host by pathname, so the model may read `.gjc` (except persisted session
	 * transcripts) but not change it. Bun loads `bunfig.toml` (and any code it preloads)
	 * from the directory a source-run gjc starts in, so the model may not create or
	 * change that either.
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

/** Where a gjc session in a directory publishes its SDK control endpoint and token. */
const SDK_ENDPOINT_DIR = path.join(GJC_DIR, "state", "sdk");

/**
 * True when a root-relative path lies in a `.gjc/state/sdk` directory at any depth. Any
 * gjc session started in a directory beneath the root, unconfined ones included,
 * publishes there the token that lets a client drive it, and a confined model that read
 * one could run commands through that session outside the sandbox.
 */
export function isSdkEndpointPath(relative: string): boolean {
	const components = foldedComponents(relative);
	return components.some(
		(component, index) =>
			component === GJC_DIR && components[index + 1] === "state" && components[index + 2] === "sdk",
	);
}

/**
 * True when a root-relative path names a persisted session transcript (or its backup)
 * beneath a `.gjc` directory at any depth. An ordinary session's transcript can hold
 * output read outside the root; a confined session must not read one from inside its
 * model-readable root.
 */
export function isGjcSessionTranscriptPath(relative: string): boolean {
	const components = foldedComponents(relative);
	if (!components.includes(GJC_DIR)) return false;
	const name = components[components.length - 1] ?? "";
	return name.endsWith(".jsonl") || (name.includes(".jsonl.") && name.endsWith(".bak"));
}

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

/**
 * Why a confined session rooted at `root` may not keep gjc's own files (its transcript
 * and artifacts, the agent directory, or an `--mcp-config` file) at `directory`, or
 * `undefined` when it may.
 * gjc appends transcripts and writes and reads artifacts from the unsandboxed host by
 * pathname, so a directory the model can write would let it plant a symlink that
 * redirects those host reads and writes to any host file. A directory inside the root,
 * `.gjc` included, is also readable by the model: transcripts can hold output read
 * outside the root, and the agent directory holds credentials, so storage may not lie
 * beneath the root. `allowControlDirectory` is only for a file (such as an MCP config)
 * that the model cannot change and whose exposure is not itself a leak.
 */
export function confinedStorageRefusal(
	root: string,
	directory: string,
	label: string,
	{ allowControlDirectory = false }: { allowControlDirectory?: boolean } = {},
): string | undefined {
	const spellings = rootSpellings(root);
	const candidates = [path.resolve(directory)];
	const existing = nearestExistingPathSync(directory);
	if (existing !== undefined) {
		try {
			candidates.push(path.resolve(fsSync.realpathSync(existing), path.relative(existing, path.resolve(directory))));
		} catch {
			// Unresolvable: the spelling as written alone decides.
		}
	}
	for (const candidate of candidates) {
		for (const spelling of spellings) {
			const relative = path.relative(spelling, candidate);
			if (relativePathEscapesRoot(relative)) continue;
			const [first] = foldedComponents(relative);
			if (allowControlDirectory && first === GJC_DIR) continue;
			return allowControlDirectory
				? `--confine refused: the ${label} (${directory}) is inside the confined directory ${root}, where the model could change or redirect what gjc reads and writes there. Keep it outside ${root}, or under ${path.join(root, GJC_DIR)}.`
				: `--confine refused: the ${label} (${directory}) is inside the confined directory ${root}, where the model could read it or change what gjc reads and writes there. Keep it outside ${root}.`;
		}
	}
	return undefined;
}

/**
 * Shared storage-placement admission for confined managers and SDK sessions: the
 * transcript directory, the transcript file's directory, and the agent directory must
 * all stay outside the model-readable root.
 */
export function confinedStoragePlacementRefusal(
	root: string,
	placement: {
		readonly sessionDir?: string | undefined;
		readonly sessionFile?: string | undefined;
		readonly agentDir?: string | undefined;
	},
): string | undefined {
	const transcriptStorage = { allowControlDirectory: false };
	return (
		(placement.sessionDir
			? confinedStorageRefusal(root, placement.sessionDir, "session directory", transcriptStorage)
			: undefined) ??
		(placement.sessionFile
			? confinedStorageRefusal(root, path.dirname(placement.sessionFile), "session directory", transcriptStorage)
			: undefined) ??
		(placement.agentDir
			? confinedStorageRefusal(root, placement.agentDir, "agent directory", transcriptStorage)
			: undefined)
	);
}

/** The canonical path and identity of the directory `root` names now. */
function pinRoot(root: string): PinnedRoot | Error {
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
