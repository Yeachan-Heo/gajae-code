import { AsyncLocalStorage } from "node:async_hooks";
import * as nodeCrypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
	exactReplacePath as exactReplacePathFn,
	exactUnlink as exactUnlinkFn,
	NativeExactFileIdentity,
	NativeExactUnlinkResult,
	NativeNoReplaceResult,
} from "@gajae-code/natives";
import { isCompiledBinary } from "@gajae-code/utils/env";
import { YAML } from "bun";
import type { AtomicYamlNativeWorkerRequest, AtomicYamlNativeWorkerResponse } from "./atomic-yaml-patch-worker";
import { withFileLock } from "./file-lock";

interface AtomicYamlNativeBindings {
	exactReplacePath: typeof exactReplacePathFn;
	exactUnlink: typeof exactUnlinkFn;
}

let atomicYamlNativeBindingsCache: AtomicYamlNativeBindings | undefined;

function getAtomicYamlNativeBindings(): AtomicYamlNativeBindings {
	if (!atomicYamlNativeBindingsCache) {
		atomicYamlNativeBindingsCache = require("@gajae-code/natives") as AtomicYamlNativeBindings;
	}
	return atomicYamlNativeBindingsCache;
}

export interface AtomicYamlExpectedPrecondition {
	path: string;
	hash: string;
}

export interface AtomicYamlSetPatch {
	path: string;
	op: "set";
	value: unknown;
	expected?: AtomicYamlExpectedPrecondition;
}

export interface AtomicYamlUnsetPatch {
	path: string;
	op: "unset";
	expected?: AtomicYamlExpectedPrecondition;
}

export type AtomicYamlPatch = AtomicYamlSetPatch | AtomicYamlUnsetPatch;

/** Raised when a compare-and-swap precondition no longer matches durable YAML. */
export class AtomicYamlConflictError extends Error {
	readonly code = "ATOMIC_YAML_CONFLICT";

	constructor(
		readonly path: string,
		readonly expectedHash: string,
		readonly actualHash: string,
	) {
		super(`Atomic YAML precondition failed for ${path}.`);
		this.name = "AtomicYamlConflictError";
	}
}

export interface AtomicYamlPatchRevision {
	path: string;
	beforeHash: string;
	afterHash: string;
	beforeRevision: number;
	afterRevision: number;
}

export type CasRestoreResult =
	| { status: "restored"; receipt: CasReceipt }
	| { status: "conflict"; paths: readonly string[] }
	| { status: "discarded" }
	| { status: "not-restorable" };

/**
 * A receipt intentionally exposes only path-level hashes and opaque revisions.
 * The before values needed by restore stay in this module's closure.
 */
export interface CasReceipt {
	readonly revisions: readonly AtomicYamlPatchRevision[];
	restore(): Promise<CasRestoreResult>;
	discard(): void;
}

export interface AtomicYamlUpdate<T> {
	apply(current: Record<string, unknown>): T | Promise<T>;
	shouldWrite?(result: T): boolean;
	/** Explicit mutation intent, including same-value writes; omitted means whole-document ownership. */
	mutationPaths?(): readonly string[];
	committed?(current: Record<string, unknown>, result: T): void | Promise<void>;
}

export interface AtomicYamlPatchOptions {
	/** Test seam for deterministic pre-rename and Windows sharing-violation failures. */
	rename?: (from: string, to: string) => Promise<void>;
	/** Test seam for an identity-checked atomic replacement. */
	exactReplace?: (
		sourcePath: string,
		destinationPath: string,
		expectedSource: NativeExactFileIdentity,
		expectedDestination: NativeExactFileIdentity,
	) => NativeExactUnlinkResult | Promise<NativeExactUnlinkResult>;
	/** Test seam for an atomic no-replace publication. */
	noReplace?: (sourcePath: string, destinationPath: string) => NativeNoReplaceResult | Promise<NativeNoReplaceResult>;
	/** Test seam for bounded retry timing. */
	sleep?: (ms: number) => Promise<void>;
	/** Test seam for Windows rename retry behavior. */
	platform?: NodeJS.Platform;
	/** Called under the config lock before patches are applied. */
	validateRoot?: (root: unknown, patches: readonly AtomicYamlPatch[]) => void | Promise<void>;
	/** Additional owner revisions checked under the config lock before CAS restoration. */
	restoreConflicts?: () => readonly string[];
	/** Called under the config lock after a successful CAS restore. */
	onRestored?: (patches: readonly AtomicYamlPatch[]) => void | Promise<void>;
	/** Paths written atomically whose changes stay out of the returned receipt and its restore. */
	internalPatchPaths?: readonly string[];
}

/** A replacement failure never unlinks the destination as a fallback. */
export class AtomicYamlReplaceError extends Error {
	readonly code = "ATOMIC_YAML_REPLACE_FAILED";

	constructor(
		readonly configPath: string,
		readonly attempts: number,
		readonly cause: unknown,
		readonly preserveTempPath = false,
	) {
		super(`Failed to atomically replace ${configPath} after ${attempts} rename attempts.`);
		this.name = "AtomicYamlReplaceError";
	}
}

/**
 * Raised when the LEXICAL config path no longer resolves to the canonical
 * target an operation is about to write: e.g. a `config.yml` symlink was
 * repointed while the operation waited in the per-file queue or ran. The
 * native identity check protects only the previously resolved destination, so
 * without this guard the write would modify an unrelated prior target and
 * report success while the now-active configuration is left unchanged.
 */
export class AtomicYamlRetargetError extends Error {
	readonly code = "ATOMIC_YAML_RETARGETED";

	constructor(
		readonly lexicalPath: string,
		readonly expectedCanonicalPath: string,
		readonly actualCanonicalPath: string,
	) {
		super(
			`Atomic YAML target retargeted: ${lexicalPath} resolves to ${actualCanonicalPath}, expected ${expectedCanonicalPath}.`,
		);
		this.name = "AtomicYamlRetargetError";
	}
}

type PathState = { exists: boolean; value: unknown };
type ReceiptChange = {
	path: string;
	before: PathState;
	after: PathState;
	publicRevision: AtomicYamlPatchRevision;
};

// Descendant tasks retain this context after completion, so the lease must be
// deactivated rather than treating every inherited path as permanently held.
// While active, ancestry is a conservative lease, not proof of an actual await:
// even a detached timer inherits it and must not acquire the same or a busy file.
// Only the narrowly scoped Settings admission below deliberately drops the lease.
type QueueContext = { path: string; active: boolean; parent: QueueContext | undefined };

const queues = new Map<string, Promise<void>>();
const activeQueueHolders = new Set<string>();
const queueContext = new AsyncLocalStorage<QueueContext>();
let nextReceiptRevision = 0;
// Process-local authority shared by every queued writer, keyed by the canonical
// file, not its lexical aliases. Unknown/cross-process writers remain hash-only:
// the lock serializes writes but cannot prove their same-value or ABA intent.
const durableRevisions = new Map<string, Map<string, number>>();

function recordDurableMutation(configPath: string, paths: readonly string[]): void {
	let revisions = durableRevisions.get(configPath);
	if (!revisions) {
		revisions = new Map();
		durableRevisions.set(configPath, revisions);
	}
	const revision = ++nextReceiptRevision;
	for (const settingPath of paths) revisions.set(settingPath, revision);
}

function hasNewerDurableMutation(configPath: string, settingPath: string, revision: number): boolean {
	return [...(durableRevisions.get(configPath) ?? [])].some(
		([other, newer]) =>
			newer > revision &&
			(other === "" ||
				other === settingPath ||
				other.startsWith(`${settingPath}.`) ||
				settingPath.startsWith(`${other}.`)),
	);
}
/** Bounded Windows sharing-violation retries: 10, 25, 50, 100, then 200 ms. */
const WINDOWS_RENAME_BACKOFF_MS = [10, 25, 50, 100, 200] as const;
const WINDOWS_SHARING_VIOLATION_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** Asks that outlast the moment a save keeps a second name on the file it publishes. */
const REALPATH_CONFIRMATION_BUDGET = 128;

export function canonicalConfigPath(configPath: string): string {
	const resolved = path.normalize(path.resolve(configPath));
	// Follow a symlinked config (e.g. `.gjc/config.yml` -> `../shared/config.yml`)
	// so read, identity capture, and the native exact exchange all operate on the
	// real target consistently: the native replacement opens the destination with
	// no-follow semantics and would reject the symlink entry itself. An absent or
	// dangling path falls back to the normalized path (first-time creation still
	// publishes through the no-replace path).
	//
	// realpath answers through the opened file. While another save replaces the file
	// it can answer one of that save's temporary names, or fail as if the file were
	// absent, and this operation would then read, lock and compare a path that is
	// about to be deleted and fail as retargeted. An answer is therefore taken only
	// once it names the file the path leads to; until then the question is repeated.
	// Never admit an unconfirmed temporary name as the queue or lock key.
	for (let attempt = 0; attempt < REALPATH_CONFIRMATION_BUDGET; attempt++) {
		let answer: string;
		try {
			answer = fsSync.realpathSync(resolved);
		} catch (error) {
			const absentNow = (error as NodeJS.ErrnoException).code === "ENOENT";
			if (absentNow && fsSync.existsSync(resolved)) continue;
			return resolveDanglingSymlink(resolved);
		}
		if (realpathAnswerIsConfirmed(resolved, answer)) return answer;
	}
	throw Object.assign(new Error(`Cannot confirm atomic YAML target for ${resolved}; retry the operation.`), {
		code: "EAGAIN",
	});
}

function canonicalPathForFinalComponent(filePath: string): string {
	try {
		return path.join(fsSync.realpathSync(path.dirname(filePath)), path.basename(filePath));
	} catch {
		return filePath;
	}
}

/**
 * The canonical name spelled by the symlink chain at `resolved`, without
 * resolving the final non-symlink component through an alias. A stable hard
 * link keeps the target's link count above one while still naming a valid
 * referent; a temporary staging name returned during replacement does not
 * match this name.
 */
function symlinkReferentPath(resolved: string): string | undefined {
	let current = resolved;
	for (let depth = 0; depth < 40; depth++) {
		let stat: fsSync.Stats;
		try {
			stat = fsSync.lstatSync(current);
		} catch {
			return undefined;
		}
		if (!stat.isSymbolicLink()) return canonicalPathForFinalComponent(current);
		let target: string;
		try {
			target = fsSync.readlinkSync(current);
		} catch {
			return undefined;
		}
		let parent = path.dirname(current);
		try {
			parent = fsSync.realpathSync(parent);
		} catch {
			// Resolve relative links from the lexical parent when it cannot be opened.
		}
		current = path.isAbsolute(target) ? path.normalize(target) : path.resolve(parent, target);
	}
	return undefined;
}

function sameCanonicalPath(left: string, right: string): boolean {
	if (left === right) return true;
	return (process.platform === "darwin" || process.platform === "win32") && left.toLowerCase() === right.toLowerCase();
}

/**
 * Whether a realpath answer names the file `resolved` leads to and no other name
 * does. The name asked, in its real directory, is that by definition. Any other
 * answer must be the one link of the file the path reaches: a replaced file sits
 * under a temporary name with another inode, and the replacing file keeps its
 * staging name as a second link until the save has cleaned up. A symlink's
 * declared referent remains stable even when that target has multiple links.
 */
function realpathAnswerIsConfirmed(resolved: string, answer: string): boolean {
	if (answer === resolved) return true;
	try {
		if (sameCanonicalPath(answer, canonicalPathForFinalComponent(resolved))) return true;
	} catch {
		// A directory that cannot be opened still lets the file be compared below.
	}
	try {
		// Read in turn, the answer first and last: a link that is being removed can
		// still open for an instant after the file's link count has dropped to one.
		const named = fsSync.lstatSync(answer, { bigint: true });
		const reached = fsSync.statSync(resolved, { bigint: true });
		const still = fsSync.lstatSync(answer, { bigint: true });
		if (
			named.dev !== reached.dev ||
			named.ino !== reached.ino ||
			still.dev !== reached.dev ||
			still.ino !== reached.ino
		) {
			return false;
		}
		if (named.nlink === 1n && still.nlink === 1n) return true;
		const referent = symlinkReferentPath(resolved);
		return referent !== undefined && sameCanonicalPath(answer, referent);
	} catch {
		return false;
	}
}

/**
 * Reject a symlink retarget right before publication: the lexical config path
 * (e.g. `.gjc/config.yml`) must still resolve to the canonical target this
 * operation read, or the write would modify an unrelated prior target and
 * report success while the now-active configuration is unchanged. The native
 * identity check protects only the previously resolved destination, so this
 * lexical re-resolution is the retarget guard.
 */
function assertLexicalTargetUnchanged(lexicalPath: string, canonicalPath: string): void {
	const current = canonicalConfigPath(lexicalPath);
	if (current !== canonicalPath) {
		throw new AtomicYamlRetargetError(lexicalPath, canonicalPath, current);
	}
}

/**
 * realpathSync fails when the final path component is absent or a DANGLING
 * symlink (its target has not been created yet). Treating the symlink pathname
 * itself as the config path would read it as absent while the native no-replace
 * publication rejects the EXISTING symlink directory entry as
 * `destination_exists`, so the first publication must target the link's lexical
 * target instead. An ABSENT final component still resolves its deepest existing
 * ancestor (symlinked parents included), so a parent symlink repointed while
 * the operation waits is caught by the lexical retarget check instead of
 * comparing two unresolved lexical strings. Resolves a chain of dangling links
 * without requiring the target to exist; genuinely absent paths are resolved
 * through their existing ancestors.
 */
function resolveDanglingSymlink(configPath: string): string {
	const ancestorResolved = resolveAbsentThroughAncestors(configPath);
	if (ancestorResolved !== null) return ancestorResolved;
	// The path itself exists: it may be a dangling final-component symlink
	// (link target absent) or an unreadable entry; walk the link chain.
	let current = configPath;
	for (let depth = 0; depth < 40; depth++) {
		let stat: fsSync.Stats;
		try {
			stat = fsSync.lstatSync(current);
		} catch {
			// The link chain walked into an ABSENT path: resolve the deepest
			// existing ancestor (symlinked parents realpath'd) and re-append
			// the missing suffix, exactly like the absent-top-level case. The
			// unresolved lexical string would not capture a symlinked parent's
			// identity, so repointing that parent while the operation waits
			// must be detectable by the retarget check instead of comparing
			// two identical unresolved strings.
			return resolveAbsentThroughAncestors(current) ?? current;
		}
		if (!stat.isSymbolicLink()) return current;
		let target: string;
		try {
			target = fsSync.readlinkSync(current);
		} catch {
			return current;
		}
		current = path.isAbsolute(target) ? path.normalize(target) : path.resolve(path.dirname(current), target);
	}
	return current;
}

/**
 * Find the deepest EXISTING ancestor of `target`, realpath-resolve it (its
 * symlinks included), and re-append the missing suffix. Returns null when no
 * existing ancestor exists (the filesystem root is reached without an lstat
 * success), leaving the caller free to fall back to the lexical path.
 */
function resolveAbsentThroughAncestors(target: string): string | null {
	const missing: string[] = [];
	let existing = target;
	for (;;) {
		try {
			fsSync.lstatSync(existing);
			break;
		} catch {
			const parent = path.dirname(existing);
			if (parent === existing) return null; // filesystem root reached
			missing.unshift(path.basename(existing));
			existing = parent;
		}
	}
	// The path itself exists (e.g. a dangling symlink whose chain the caller
	// walks): only a MISSING component is resolved through ancestors, so the
	// caller's link-chain walk owns the existing-path case.
	if (missing.length === 0) return null;
	try {
		return path.join(fsSync.realpathSync(existing), ...missing);
	} catch {
		return path.join(existing, ...missing);
	}
}

const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/** Whether every segment is a non-empty, safe property name. */
export function isSafeAtomicYamlPath(segments: readonly string[]): boolean {
	return (
		segments.length > 0 &&
		segments.every(segment => typeof segment === "string" && segment.length > 0 && !UNSAFE_PATH_SEGMENTS.has(segment))
	);
}

function assertSafePath(segments: readonly string[]): void {
	if (!isSafeAtomicYamlPath(segments))
		throw new Error("Atomic YAML paths require non-empty, safe dotted path segments.");
}

function assertNotObjectPrototype(value: Record<string, unknown>): void {
	if (value === Object.prototype) throw new Error("Atomic YAML paths cannot mutate Object.prototype.");
}

function assertPatch(patch: AtomicYamlPatch): void {
	if (
		!patch ||
		typeof patch.path !== "string" ||
		patch.path.length === 0 ||
		!isSafeAtomicYamlPath(patch.path.split("."))
	) {
		throw new Error("Atomic YAML patches require a non-empty, safe dotted path.");
	}
	if (
		patch.expected !== undefined &&
		(patch.expected === null ||
			typeof patch.expected !== "object" ||
			typeof patch.expected.path !== "string" ||
			patch.expected.path.length === 0 ||
			!isSafeAtomicYamlPath(patch.expected.path.split(".")) ||
			typeof patch.expected.hash !== "string" ||
			patch.expected.hash.length === 0)
	) {
		throw new Error("Atomic YAML patch preconditions require a non-empty, safe dotted path and hash.");
	}
	if (patch.op === "set") {
		if (patch.value === undefined) {
			throw new TypeError("Atomic YAML set patch cannot carry undefined; use unset instead.");
		}
		return;
	}
	if (patch.op !== "unset") {
		throw new Error("Unknown atomic YAML patch operation.");
	}
}

// Read caller-owned properties only once, before validation or any writer mutation.
function snapshotPatches(patches: readonly AtomicYamlPatch[]): readonly AtomicYamlPatch[] {
	const snapshots: AtomicYamlPatch[] = [];
	try {
		if (!Array.isArray(patches)) throw new TypeError();
		const length = patches.length;
		if (!Number.isInteger(length) || length < 0 || length > 0xffffffff) throw new TypeError();
		for (let index = 0; index < length; index++) {
			if (patches.length !== length || !Object.hasOwn(patches, index)) throw new TypeError();
			const patch = patches[index];
			if (patch === null || typeof patch !== "object" || Array.isArray(patch)) throw new TypeError();
			const path = patch.path;
			const op = patch.op;
			const expectedInput = patch.expected;
			const expected =
				expectedInput !== undefined && expectedInput !== null && typeof expectedInput === "object"
					? Object.freeze({ path: expectedInput.path, hash: expectedInput.hash })
					: expectedInput;
			const value = op === "set" ? structuredClone(patch.value) : undefined;
			snapshots.push(Object.freeze({ path, op, value, expected }) as AtomicYamlPatch);
		}
		if (patches.length !== length) throw new TypeError();
	} catch {
		throw new Error("Atomic YAML patch input could not be read or cloned.");
	}
	for (const patch of snapshots) assertPatch(patch);
	return Object.freeze(snapshots);
}

/** Ancestor/descendant paths cannot share one independently restorable receipt. */
export function assertNonOverlappingAtomicYamlPatches(patches: readonly { path: string }[]): void {
	const paths = new Set(patches.map(patch => patch.path));
	for (const patchPath of paths) {
		const segments = patchPath.split(".");
		segments.pop();
		while (segments.length > 0) {
			const ancestor = segments.join(".");
			if (paths.has(ancestor)) {
				throw new TypeError(`Atomic YAML batches cannot contain overlapping paths: ${ancestor} and ${patchPath}.`);
			}
			segments.pop();
		}
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function stateAtPath(value: Record<string, unknown>, segments: readonly string[]): PathState {
	assertSafePath(segments);
	let current: Record<string, unknown> = value;
	for (let index = 0; index < segments.length - 1; index++) {
		const segment = segments[index]!;
		const next = Object.hasOwn(current, segment) ? record(current[segment]) : undefined;
		if (!next) return { exists: false, value: undefined };
		current = next;
	}
	const key = segments[segments.length - 1]!;
	return Object.hasOwn(current, key) ? { exists: true, value: current[key] } : { exists: false, value: undefined };
}

/** Reject set paths that would replace a non-record ancestor outside the receipt's scope.
 * Missing ancestors may be created; unset paths do not replace ancestors.
 */
export function assertAtomicYamlSetAncestors(value: Record<string, unknown>, segments: readonly string[]): void {
	assertSafePath(segments);
	let current = value;
	for (let index = 0; index < segments.length - 1; index++) {
		const segment = segments[index]!;
		if (!Object.hasOwn(current, segment)) return;
		const next = record(current[segment]);
		if (!next) throw new Error("Atomic YAML set path cannot replace a non-record ancestor.");
		current = next;
	}
}

/** Set a dotted YAML path, creating object intermediates as needed. */
export function setByPath(value: Record<string, unknown>, segments: readonly string[], nextValue: unknown): void {
	assertSafePath(segments);
	let current = value;
	for (let index = 0; index < segments.length - 1; index++) {
		assertNotObjectPrototype(current);
		const segment = segments[index]!;
		const next = Object.hasOwn(current, segment) ? record(current[segment]) : undefined;
		if (!next) {
			Object.defineProperty(current, segment, { value: {}, writable: true, enumerable: true, configurable: true });
		}
		current = current[segment] as Record<string, unknown>;
	}
	assertNotObjectPrototype(current);
	Object.defineProperty(current, segments[segments.length - 1]!, {
		value: nextValue,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

/** Delete a dotted YAML path without disturbing sibling keys or parent objects. */
export function deleteByPath(value: Record<string, unknown>, segments: readonly string[]): void {
	assertSafePath(segments);
	let current = value;
	for (let index = 0; index < segments.length - 1; index++) {
		const segment = segments[index]!;
		const next = Object.hasOwn(current, segment) ? record(current[segment]) : undefined;
		if (!next) return;
		current = next;
	}
	assertNotObjectPrototype(current);
	delete current[segments[segments.length - 1]!];
}

function stableValue(value: unknown): string {
	if (typeof value === "number") {
		if (Number.isNaN(value)) return "NaN";
		if (value === Infinity) return "Infinity";
		if (value === -Infinity) return "-Infinity";
		if (Object.is(value, -0)) return "-0";
	}
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
	if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`;
	const object = value as Record<string, unknown>;
	return `{${Object.keys(object)
		.sort()
		.map(key => `${JSON.stringify(key)}:${stableValue(object[key])}`)
		.join(",")}}`;
}

function stateHash(state: PathState): string {
	return nodeCrypto
		.createHash("sha256")
		.update(state.exists ? `present:${stableValue(state.value)}` : "absent")
		.digest("hex");
}

function cloneState(state: PathState): PathState {
	return state.exists ? { exists: true, value: structuredClone(state.value) } : state;
}

/** Hash a dotted YAML path state for an expected-hash patch precondition. */
export function atomicYamlPathHash(value: Record<string, unknown>, path: string): string {
	return stateHash(stateAtPath(value, path.split(".")));
}

type YamlFileState = {
	exists: boolean;
	raw: string;
};

type YamlReadResult = YamlFileState & {
	current: Record<string, unknown>;
	root: unknown;
};

async function readYamlFileState(configPath: string): Promise<YamlFileState> {
	try {
		// A pathname probe alone cannot exclude a FIFO swapped in before open.
		const flags = fsSync.constants.O_RDONLY | (process.platform === "win32" ? 0 : fsSync.constants.O_NONBLOCK);
		const handle = await fs.open(configPath, flags);
		try {
			if (!(await handle.stat()).isFile()) throw new Error(`Expected a regular YAML file: ${configPath}`);
			return { exists: true, raw: await handle.readFile("utf8") };
		} finally {
			await handle.close();
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, raw: "" };
		throw error;
	}
}

async function readYaml(configPath: string): Promise<YamlReadResult> {
	const file = await readYamlFileState(configPath);
	const root = file.exists ? YAML.parse(file.raw) : undefined;
	return { ...file, current: record(root) ?? {}, root };
}

async function syncParentDirectory(directory: string): Promise<void> {
	try {
		const directoryHandle = await fs.open(directory, "r");
		try {
			await directoryHandle.sync();
		} finally {
			await directoryHandle.close();
		}
	} catch {
		// Directory fsync is not supported by every platform/filesystem. The renamed
		// destination remains valid even where the durability barrier is unavailable.
	}
}

async function captureExactFileIdentity(file: string): Promise<NativeExactFileIdentity | null> {
	try {
		const [bytes, stat, parent] = await Promise.all([
			Bun.file(file).arrayBuffer(),
			fs.stat(file, { bigint: true }),
			fs.stat(path.dirname(file), { bigint: true }),
		]);
		return {
			dev: stat.dev,
			ino: stat.ino,
			nlink: stat.nlink,
			parentDev: parent.dev,
			parentIno: parent.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			sha256: nodeCrypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex"),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function currentYamlFileState(configPath: string): Promise<YamlFileState> {
	return await readYamlFileState(configPath);
}

async function runNativeAtomicYamlWorker(
	request: AtomicYamlNativeWorkerRequest,
): Promise<NativeExactUnlinkResult | NativeNoReplaceResult> {
	const worker = isCompiledBinary()
		? new Worker("./packages/coding-agent/src/config/atomic-yaml-patch-worker.ts", { type: "module" })
		: new Worker(new URL("./atomic-yaml-patch-worker.ts", import.meta.url).href, { type: "module" });
	const { promise, resolve, reject } = Promise.withResolvers<NativeExactUnlinkResult | NativeNoReplaceResult>();
	let settled = false;
	let cleanedUp = false;
	const cleanup = (): void => {
		if (cleanedUp) return;
		cleanedUp = true;
		worker.removeEventListener("message", onMessage);
		worker.removeEventListener("error", onError);
		worker.removeEventListener("messageerror", onMessageError);
		worker.removeEventListener("close", onClose);
		worker.removeEventListener("exit", onExit);
	};
	const succeed = (result: NativeExactUnlinkResult | NativeNoReplaceResult): void => {
		if (settled) return;
		settled = true;
		cleanup();
		resolve(result);
	};
	const fail = (error: Error): void => {
		if (settled) return;
		settled = true;
		cleanup();
		reject(error);
	};
	const onMessage: EventListener = event => {
		const response = (event as MessageEvent<AtomicYamlNativeWorkerResponse>).data;
		if (response?.type === "result") {
			succeed(response.result);
			return;
		}
		if (response?.type === "error") {
			const failure = new Error(response.message);
			if (response.name) failure.name = response.name;
			if (response.stack) failure.stack = response.stack;
			fail(failure);
			return;
		}
		fail(new Error("Atomic YAML native worker returned an invalid response."));
	};
	const onError: EventListener = () => fail(new Error("Atomic YAML native worker failed."));
	const onMessageError: EventListener = () => fail(new Error("Atomic YAML native worker message failed."));
	// Bun emits `close`; Node-compatible worker hosts may emit `exit` instead.
	const onClose: EventListener = () => fail(new Error("Atomic YAML native worker closed before responding."));
	const onExit: EventListener = () => fail(new Error("Atomic YAML native worker exited before responding."));
	try {
		worker.addEventListener("message", onMessage);
		worker.addEventListener("error", onError);
		worker.addEventListener("messageerror", onMessageError);
		worker.addEventListener("close", onClose);
		worker.addEventListener("exit", onExit);
		worker.postMessage(request);
		return await promise;
	} catch (error) {
		// The native op was already dispatched; a termination without a response
		// leaves the exchange outcome unknown (it may have committed), so the
		// staged path must be retained for recovery instead of unlinked.
		throw new AtomicYamlReplaceError(request.destinationPath, 1, error, true);
	} finally {
		cleanup();
		worker.terminate();
	}
}

async function replaceWithExpectedIdentity(
	tempPath: string,
	configPath: string,
	expectedState: YamlFileState,
	options: AtomicYamlPatchOptions,
): Promise<void> {
	const { exists: expectedExists, raw: expectedRaw } = expectedState;
	const expectedHash = nodeCrypto.createHash("sha256").update(expectedRaw).digest("hex");
	const [source, destination] = await Promise.all([
		captureExactFileIdentity(tempPath),
		captureExactFileIdentity(configPath),
	]);
	if (!source)
		throw new AtomicYamlReplaceError(configPath, 1, new Error("staged YAML disappeared before replacement"));
	if (!destination) {
		if (expectedExists)
			throw new AtomicYamlConflictError(
				configPath,
				expectedHash,
				nodeCrypto.createHash("sha256").update("").digest("hex"),
			);
		const publishOnce = async (): Promise<NativeNoReplaceResult> =>
			options.noReplace
				? await options.noReplace(tempPath, configPath)
				: ((await runNativeAtomicYamlWorker({
						operation: "no-replace",
						sourcePath: tempPath,
						destinationPath: configPath,
					})) as NativeNoReplaceResult);
		const publishOnceWithLink = async (): Promise<NativeNoReplaceResult> =>
			options.noReplace
				? await options.noReplace(tempPath, configPath)
				: ((await runNativeAtomicYamlWorker({
						operation: "no-replace-link",
						sourcePath: tempPath,
						destinationPath: configPath,
					})) as NativeNoReplaceResult);
		let published = await publishOnce();
		if (
			!published.ok &&
			(published.reason === "invalid_request" || published.reason === "atomic_unavailable") &&
			published.mutationState === "not_committed" &&
			published.durabilityState === "not_attempted"
		) {
			// RENAME_NOREPLACE is unsupported (NFS, kernels before 3.15): the native
			// linkat fallback keeps the no-overwrite guarantee (EEXIST on an
			// occupied destination) and is safe because the rename reported a
			// pre-mutation refusal. The staged name survives a link, so the caller
			// still unlinks it after publication.
			published = await publishOnceWithLink();
		}
		if (published.ok) return;
		if (published.reason === "destination_exists") {
			const actual = await currentYamlFileState(configPath);
			throw new AtomicYamlConflictError(
				configPath,
				expectedHash,
				nodeCrypto.createHash("sha256").update(actual.raw).digest("hex"),
			);
		}
		throw new AtomicYamlReplaceError(
			configPath,
			1,
			new Error(`native no-replace publish failed: ${published.code ?? "unknown"}`),
			published.mutationState === "unknown",
		);
	}
	if (!expectedExists || destination.sha256 !== expectedHash) {
		throw new AtomicYamlConflictError(configPath, expectedHash, destination.sha256 ?? expectedHash);
	}
	// `exactReplacePath` validates both identities inside one native atomic
	// namespace exchange. A save after the snapshots therefore rejects the
	// exchange without replacing the editor's newer destination.
	const replaced: NativeExactUnlinkResult = options.exactReplace
		? await options.exactReplace(tempPath, configPath, source, destination)
		: ((await runNativeAtomicYamlWorker({
				operation: "exact-replace",
				sourcePath: tempPath,
				destinationPath: configPath,
				expectedSource: source,
				expectedDestination: destination,
			})) as NativeExactUnlinkResult);
	if (replaced.ok) return;
	// RENAME_EXCHANGE is unsupported (NFS, kernels before 3.15): the native
	// exact-replace reports atomic_unavailable. A replacement fallback that
	// briefly detaches the destination would expose an ABSENT config.yml to
	// concurrent readers (workflow resolvers do not take the config lock) that
	// could then fall back to legacy/default settings - so the write FAILS
	// CLOSED instead of trading a transient absence window for availability.
	if (replaced.code === "atomic_unavailable") {
		throw new AtomicYamlReplaceError(
			configPath,
			1,
			new Error(
				`native exact replacement is unavailable on this filesystem (atomic_unavailable); refusing a fallback that would expose an absent config.yml to concurrent readers`,
			),
		);
	}
	// A retained successor proves the namespace exchange published the staged
	// document. It may still report a post-exchange verification or durability
	// failure, so this is not a CAS rejection and the detached temp-path object
	// must be retained for native recovery rather than unlinked by the caller.
	if (
		replaced.detachedPath ||
		replaced.retainedSuccessorPath ||
		replaced.retainedPlaceholderPath ||
		replaced.retainedUnknownPath
	) {
		throw new AtomicYamlReplaceError(
			configPath,
			1,
			new Error(`native exact replacement completed with retained recovery paths: ${replaced.code ?? "unknown"}`),
			true,
		);
	}
	if (replaced.code === "identity_mismatch") {
		const actual = await currentYamlFileState(configPath);
		throw new AtomicYamlConflictError(
			configPath,
			expectedHash,
			nodeCrypto.createHash("sha256").update(actual.raw).digest("hex"),
		);
	}
	throw new AtomicYamlReplaceError(
		configPath,
		1,
		new Error(`native exact replacement failed: ${replaced.code ?? "unknown"}`),
	);
}

async function replaceWithRetry(
	tempPath: string,
	configPath: string,
	options: AtomicYamlPatchOptions,
	/** Expected current file state; native exact replacement validates it with the destination identity. */
	expectedState?: YamlFileState,
): Promise<void> {
	if (expectedState !== undefined) {
		await replaceWithExpectedIdentity(tempPath, configPath, expectedState, options);
		return;
	}
	const rename = options.rename ?? fs.rename;
	const sleep = options.sleep ?? (async (delay: number): Promise<void> => await Bun.sleep(delay));
	const isWindows = (options.platform ?? process.platform) === "win32";
	let attempts = 0;
	for (;;) {
		attempts++;
		try {
			await rename(tempPath, configPath);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const retryDelay = WINDOWS_RENAME_BACKOFF_MS[attempts - 1];
			if (!isWindows || !code || !WINDOWS_SHARING_VIOLATION_CODES.has(code) || retryDelay === undefined) {
				if (isWindows && code && WINDOWS_SHARING_VIOLATION_CODES.has(code)) {
					throw new AtomicYamlReplaceError(configPath, attempts, error);
				}
				throw error;
			}
			await sleep(retryDelay);
		}
	}
}

// A recovery that observed an absent .gjc cannot take config.yml.lock
// without creating the project directory. Once our file lock exists, any
// later recovery sees the directory or fails its locked absence check.
function withYamlWriterLock<T>(target: string, operation: () => Promise<T>): Promise<T> {
	return withFileLock(target, async () => {
		const directory = path.dirname(target);
		if (
			path.basename(target) === "config.yml" &&
			path.basename(directory) === ".gjc" &&
			fsSync.lstatSync(`${directory}.lock`, { throwIfNoEntry: false })
		) {
			const expectedParent = fsSync.lstatSync(path.dirname(directory), { bigint: true });
			return withFileLock(directory, operation, { expectedParent });
		}
		return operation();
	});
}

async function writeAtomicYaml(
	configPath: string,
	value: Record<string, unknown>,
	options: AtomicYamlPatchOptions,
	/** Expected current file state; re-verified immediately before the rename. */
	expectedState?: YamlFileState,
	/** Lexical (unresolved) config path; re-verified against the canonical target before the rename. */
	lexicalConfigPath?: string,
	mutationPaths: readonly string[] = [""],
): Promise<YamlFileState> {
	const directory = path.dirname(configPath);
	const tempPath = path.join(directory, `.${path.basename(configPath)}.${process.pid}.${nodeCrypto.randomUUID()}.tmp`);
	const nextRaw = YAML.stringify(value, null, 2);
	let preserveTempPath = false;
	try {
		const tempHandle = await fs.open(tempPath, "wx", 0o600);
		try {
			await tempHandle.writeFile(nextRaw, "utf8");
			await tempHandle.sync();
		} finally {
			await tempHandle.close();
		}
		// Reject a lexical retarget (e.g. a repointed config.yml symlink) before
		// the rename, whether it happened while the operation waited in the queue
		// or while it ran; then re-verify the CAS state right before the rename so
		// an external save during the temp write cannot be silently overwritten.
		if (lexicalConfigPath !== undefined) assertLexicalTargetUnchanged(lexicalConfigPath, configPath);
		if (expectedState !== undefined) {
			// The transaction's CAS guard ran before this write; re-verify right
			// before the rename so an external save during the temp write cannot be
			// silently overwritten by the replacement.
			const currentState = await currentYamlFileState(configPath);
			if (currentState.exists !== expectedState.exists || currentState.raw !== expectedState.raw) {
				throw new AtomicYamlConflictError(
					configPath,
					nodeCrypto.createHash("sha256").update(expectedState.raw).digest("hex"),
					nodeCrypto.createHash("sha256").update(currentState.raw).digest("hex"),
				);
			}
		}
		// Capture whether the canonical target existed BEFORE the publication:
		// the retarget rollback must distinguish a first-write (restore absence)
		// from an exchange (restore the pre-publication content). For
		// nontransactional writers expectedState is undefined, so probe the
		// filesystem here - after this point the publication changes the answer.
		const targetExistedBefore =
			expectedState?.exists ??
			(await fs
				.lstat(configPath)
				.then(() => true)
				.catch(() => false));
		let publishedIdentity: NativeExactFileIdentity | null = null;
		publishedIdentity = await captureExactFileIdentity(tempPath);
		try {
			await replaceWithRetry(tempPath, configPath, options, expectedState);
		} catch (error) {
			preserveTempPath = error instanceof AtomicYamlReplaceError && error.preserveTempPath;
			throw error;
		}
		// Revalidate the lexical target AFTER the publication: the native
		// exchange validated only the previously resolved canonical
		// destination, so a config.yml symlink repointed between the
		// pre-publication retarget check and the exchange would update the
		// now-inactive target and report success while the lexical config.yml
		// points at an unchanged file. The old canonical state is restored
		// before failing: retrying must update the new target without leaving
		// the now-inactive profile modified as a side effect.
		if (lexicalConfigPath !== undefined) {
			try {
				assertLexicalTargetUnchanged(lexicalConfigPath, configPath);
			} catch (error) {
				let rollbackFailed: Error | null = null;
				try {
					if (!targetExistedBefore) {
						// Restore absence with an IDENTITY-ATOMIC unlink: the native
						// validates the destination identity in the same syscall
						// sequence as the unlink, so a successor appearing after
						// our earlier verification is retained as a conflict.
						if (publishedIdentity === null) {
							throw new Error("no published identity available to remove");
						}
						// The native exact unlink requires a caller-persisted,
						// single-component quarantine destination (authority survives
						// a post-detach crash); the placeholder is exchanged into it
						// and cleaned up within the same protocol.
						const removed = getAtomicYamlNativeBindings().exactUnlink(configPath, {
							...publishedIdentity,
							quarantineName: `.${path.basename(configPath)}.${process.pid}.${nodeCrypto.randomUUID()}.quarantine`,
						});
						// cleanup_pending with a detached path + the canonical pathname
						// proven absent counts as removed (the native retirement
						// protocol retains the placeholder for crash recovery); the
						// retained artifacts are purged best-effort below.
						const detached =
							removed.ok || (removed.code === "cleanup_pending" && typeof removed.detachedPath === "string");
						if (!detached) {
							throw new Error(
								"the canonical target was replaced by another writer; the first-write publication was not removed",
							);
						}
						if (removed.retainedPlaceholderPath) {
							await fs.rm(removed.retainedPlaceholderPath, { force: true }).catch(() => undefined);
						}
						if (removed.detachedPath) {
							await fs.rm(removed.detachedPath, { force: true }).catch(() => undefined);
						}
					} else {
						// EXISTING target: restore the pre-publication content
						// captured by the CAS state through an identity-checked
						// EXCHANGE. The native validates the destination identity
						// atomically with the replacement, so a concurrent update
						// is a rollback conflict, never clobbered with the stale
						// bytes. The exchange unlinks both paths, so the original
						// temp path is NOT a recovery source.
						if (expectedState?.raw === undefined) {
							throw new Error("no pre-publication content available to restore");
						}
						if (publishedIdentity === null) {
							throw new Error("no published identity available to restore over");
						}
						const restoreTemp = path.join(
							directory,
							`.${path.basename(configPath)}.${process.pid}.${nodeCrypto.randomUUID()}.restore.tmp`,
						);
						try {
							// Create the restore staging file with PRIVATE permissions from
							// the outset (same wx + 0o600 pattern as the main temp path):
							// a directory watcher must never observe the previous
							// configuration at mode 0644 before a post-write chmod.
							const restoreHandle = await fs.open(restoreTemp, "wx", 0o600);
							try {
								await restoreHandle.writeFile(expectedState.raw, "utf8");
							} finally {
								await restoreHandle.close();
							}
							const restoreIdentity = await captureExactFileIdentity(restoreTemp);
							if (restoreIdentity === null) {
								throw new Error("staged restore disappeared");
							}
							const replaced = getAtomicYamlNativeBindings().exactReplacePath(
								restoreTemp,
								configPath,
								restoreIdentity,
								publishedIdentity,
							);
							if (!replaced.ok) {
								throw new Error(
									"the canonical target was replaced by another writer; the old content was not restored",
								);
							}
						} finally {
							await fs.rm(restoreTemp, { force: true }).catch(() => undefined);
						}
					}
				} catch (rollbackError) {
					rollbackFailed = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
				}
				if (rollbackFailed !== null) {
					throw new AtomicYamlReplaceError(
						configPath,
						1,
						new Error(`Atomic YAML target retargeted and rollback failed: ${rollbackFailed.message}`),
					);
				}
				throw error;
			}
		}
		await syncParentDirectory(directory);
	} finally {
		if (!preserveTempPath) await fs.rm(tempPath, { force: true }).catch(() => undefined);
	}
	recordDurableMutation(configPath, mutationPaths);
	return { exists: true, raw: nextRaw };
}

function createReceipt(
	configPath: string,
	changes: readonly ReceiptChange[],
	options: AtomicYamlPatchOptions,
): CasReceipt {
	let discarded = false;
	const revisions = changes.map(change => change.publicRevision);
	const ownershipRevision = nextReceiptRevision;

	return {
		revisions,
		discard(): void {
			discarded = true;
		},
		async restore(): Promise<CasRestoreResult> {
			if (discarded) return { status: "discarded" };
			return await enqueueAtomicYamlOperation(configPath, async (canonicalPath, lexicalPath) => {
				if (discarded) return { status: "discarded" };
				return await withYamlWriterLock(canonicalPath, async () => {
					const state = await readYaml(canonicalPath);
					const { current, root } = state;
					const conflicts = [
						...new Set([
							...changes
								.filter(
									change =>
										hasNewerDurableMutation(canonicalPath, change.path, ownershipRevision) ||
										stateHash(stateAtPath(current, change.path.split("."))) !==
											change.publicRevision.afterHash,
								)
								.map(change => change.path),
							...(options.restoreConflicts?.() ?? []),
						]),
					];
					if (conflicts.length > 0) return { status: "conflict", paths: conflicts };

					const restorePatches: AtomicYamlPatch[] = changes.map(change =>
						change.before.exists
							? { path: change.path, op: "set", value: structuredClone(change.before.value) }
							: { path: change.path, op: "unset" },
					);
					await options.validateRoot?.(structuredClone(root), structuredClone(restorePatches));
					const receipt = await applyPatchesUnderLock(
						canonicalPath,
						current,
						restorePatches,
						options,
						false,
						state,
						lexicalPath,
					);
					await options.onRestored?.(restorePatches);
					return { status: "restored", receipt };
				});
			});
		},
	};
}

async function applyPatchesUnderLock(
	configPath: string,
	current: Record<string, unknown>,
	patches: readonly AtomicYamlPatch[],
	options: AtomicYamlPatchOptions,
	skipWrite = false,
	expectedState?: YamlFileState,
	lexicalConfigPath?: string,
): Promise<CasReceipt> {
	if (patches.length === 0) return createReceipt(configPath, [], options);
	assertNonOverlappingAtomicYamlPatches(patches);

	for (const patch of patches) {
		if (!patch.expected) continue;
		const actualHash = stateHash(stateAtPath(current, patch.expected.path.split(".")));
		if (actualHash !== patch.expected.hash) {
			throw new AtomicYamlConflictError(patch.expected.path, patch.expected.hash, actualHash);
		}
	}

	// Preflight the whole batch before changing the transaction's in-memory state.
	for (const patch of patches) {
		if (patch.op === "set") assertAtomicYamlSetAncestors(current, patch.path.split("."));
	}

	const internalPaths = new Set(options.internalPatchPaths ?? []);
	const changesByPath = new Map<string, ReceiptChange>();
	for (const patch of patches) {
		const segments = patch.path.split(".");
		if (internalPaths.has(patch.path)) {
			if (patch.op === "set") setByPath(current, segments, structuredClone(patch.value));
			else deleteByPath(current, segments);
			continue;
		}
		const existingChange = changesByPath.get(patch.path);
		const before = existingChange?.before ?? cloneState(stateAtPath(current, segments));
		if (patch.op === "set") {
			setByPath(current, segments, structuredClone(patch.value));
		} else {
			deleteByPath(current, segments);
		}
		const after = cloneState(stateAtPath(current, segments));
		const beforeRevision = existingChange?.publicRevision.beforeRevision ?? ++nextReceiptRevision;
		const afterRevision = ++nextReceiptRevision;
		changesByPath.set(patch.path, {
			path: patch.path,
			before,
			after,
			publicRevision: {
				path: patch.path,
				beforeHash: stateHash(before),
				afterHash: stateHash(after),
				beforeRevision,
				afterRevision,
			},
		});
	}
	const changes = [...changesByPath.values()];

	if (!skipWrite)
		await writeAtomicYaml(
			configPath,
			current,
			options,
			expectedState,
			lexicalConfigPath,
			patches.map(patch => patch.path),
		);
	return createReceipt(configPath, changes, options);
}

/** Build patches from current durable YAML while holding the shared queue and file lock. */
export function applyAtomicYamlPatchesWithCurrent(
	configPath: string,
	buildPatches: (
		current: Readonly<Record<string, unknown>>,
	) => Promise<readonly AtomicYamlPatch[]> | readonly AtomicYamlPatch[],
	options: AtomicYamlPatchOptions = {},
): Promise<CasReceipt> {
	return enqueueAtomicYamlOperation(configPath, async (canonicalPath, lexicalPath) => {
		await fs.mkdir(path.dirname(canonicalPath), { recursive: true, mode: 0o700 });
		return await withYamlWriterLock(canonicalPath, async () => {
			const state = await readYaml(canonicalPath);
			const { current, root } = state;
			const patches = snapshotPatches(await buildPatches(structuredClone(current)));
			await options.validateRoot?.(structuredClone(root), structuredClone(patches));
			return await applyPatchesUnderLock(canonicalPath, current, patches, options, false, state, lexicalPath);
		});
	});
}
export interface AtomicYamlConfigTransaction {
	configPath: string;
	root: unknown;
	current: Readonly<Record<string, unknown>>;
	/** True once any write op has durably committed (a later CAS rejection then
	 * leaves the target with partial writes, so recovery artifacts must stay). */
	written: boolean;
	applyPatches(patches: readonly AtomicYamlPatch[], options?: AtomicYamlPatchOptions): Promise<CasReceipt>;
	/**
	 * Delete top-level keys verbatim, including dotted key names (e.g. a flat
	 * `"gjc.ralplan.maxIterations"` key that the patch grammar would otherwise
	 * interpret as a nested path). Writes atomically under the same lock.
	 */
	removeTopLevelKeys(keys: readonly string[], options?: AtomicYamlPatchOptions): Promise<CasReceipt>;
	/**
	 * Apply patches AND delete top-level keys verbatim in a SINGLE atomic
	 * write, so an external editor's change cannot land between the two
	 * operations (external editors do not participate in the file lock). The
	 * returned receipt is not restorable (the deletions are not journaled).
	 */
	applyPatchesAndRemoveTopLevelKeys(
		patches: readonly AtomicYamlPatch[],
		topLevelKeys: readonly string[],
		options?: AtomicYamlPatchOptions,
	): Promise<CasReceipt>;
	/**
	 * Replace the whole document (used to revert the target when a later
	 * verification fails). Writes atomically under the same lock; the returned
	 * receipt is not restorable.
	 */
	replaceCurrent(next: Readonly<Record<string, unknown>>, options?: AtomicYamlPatchOptions): Promise<CasReceipt>;
}

/**
 * Run a caller-owned multi-step mutation under the config file's per-file queue
 * and cross-process lock. The current YAML is read once and exposed as
 * `root`/`current`; the callback may inspect it, decide patches, and apply them
 * (or perform adjacent durable actions such as marker/source transitions)
 * without re-acquiring the lock. A YAML parse failure surfaces before the
 * callback runs, so no migration action can execute against a malformed target.
 */
export function withAtomicYamlConfigTransaction<T>(
	configPath: string,
	operation: (transaction: AtomicYamlConfigTransaction) => Promise<T>,
): Promise<T> {
	return enqueueAtomicYamlOperation(configPath, async (canonicalPath, lexicalPath) => {
		await fs.mkdir(path.dirname(canonicalPath), { recursive: true, mode: 0o700 });
		return await withYamlWriterLock(canonicalPath, async () => {
			const state = await readYaml(canonicalPath);
			let { current } = state;
			const { root, raw, exists } = state;
			// External editors do not participate in the file lock, so a save
			// between the initial read and a write would be silently overwritten.
			// Guard every write with a compare-and-swap against the last file state
			// this transaction read/wrote; on mismatch, fail closed.
			const initialState: YamlFileState = { exists, raw };
			let lastKnownState: YamlFileState | null = null;
			const casGuard = async (): Promise<void> => {
				const expected = lastKnownState ?? initialState;
				const currentState = await currentYamlFileState(canonicalPath);
				if (currentState.exists !== expected.exists || currentState.raw !== expected.raw) {
					throw new AtomicYamlConflictError(
						canonicalPath,
						nodeCrypto.createHash("sha256").update(expected.raw).digest("hex"),
						nodeCrypto.createHash("sha256").update(currentState.raw).digest("hex"),
					);
				}
			};
			let written = false;
			let active = true;
			let busy = false;
			let closed = false;
			let pending: Promise<CasReceipt> | undefined;
			const mutate = (action: () => Promise<CasReceipt>): Promise<CasReceipt> => {
				if (closed) return Promise.reject(new Error("Atomic YAML transaction is closed."));
				if (busy)
					return Promise.reject(
						new Error(
							"Atomic YAML transaction is busy: cannot mutate while patch input is being read or another mutation is in progress.",
						),
					);
				busy = true;
				const result = (async () => {
					try {
						return await action();
					} finally {
						busy = false;
					}
				})();
				pending = result;
				return result;
			};
			const markWritten = (): void => {
				written = true;
			};
			const transaction: AtomicYamlConfigTransaction = {
				configPath: canonicalPath,
				get root() {
					return structuredClone(root);
				},
				get current() {
					return structuredClone(current);
				},
				get written(): boolean {
					return written;
				},
				applyPatches: (input, options = {}) =>
					mutate(async () => {
						const patches = snapshotPatches(input);
						await options.validateRoot?.(structuredClone(root), structuredClone(patches));
						await casGuard();
						const candidate = structuredClone(current);
						const receipt = await applyPatchesUnderLock(
							canonicalPath,
							candidate,
							patches,
							options,
							false,
							lastKnownState ?? initialState,
							lexicalPath,
						);
						if (patches.length > 0) {
							current = candidate;
							lastKnownState = { exists: true, raw: YAML.stringify(candidate, null, 2) };
							markWritten();
						}
						return {
							revisions: receipt.revisions,
							discard: () => receipt.discard(),
							restore: () => {
								if (active)
									return Promise.reject(
										new Error("Cannot restore a receipt while its atomic YAML transaction is active."),
									);
								return receipt.restore();
							},
						};
					}),
				removeTopLevelKeys: (input, options = {}) =>
					mutate(async () => {
						const keys = Array.from(input);
						const candidate = structuredClone(current);
						for (const key of keys) delete candidate[key];
						await casGuard();
						lastKnownState = await writeAtomicYaml(
							canonicalPath,
							candidate,
							options,
							lastKnownState ?? initialState,
							lexicalPath,
							keys,
						);
						current = candidate;
						markWritten();
						// The deleted top-level key values are not journaled, so a
						// restore() would vacuously claim success; report honestly that
						// the receipt is not restorable.
						let discarded = false;
						return {
							revisions: [],
							discard(): void {
								discarded = true;
							},
							async restore(): Promise<CasRestoreResult> {
								return discarded ? { status: "discarded" } : { status: "not-restorable" };
							},
						};
					}),
				applyPatchesAndRemoveTopLevelKeys: (input, keys, options = {}) =>
					mutate(async () => {
						const patches = snapshotPatches(input);
						const topLevelKeys = Array.from(keys);
						await options.validateRoot?.(structuredClone(root), structuredClone(patches));
						await casGuard();
						const candidate = structuredClone(current);
						await applyPatchesUnderLock(canonicalPath, candidate, patches, options, true, undefined, lexicalPath);
						for (const key of topLevelKeys) delete candidate[key];
						lastKnownState = await writeAtomicYaml(
							canonicalPath,
							candidate,
							options,
							lastKnownState ?? initialState,
							lexicalPath,
							[...patches.map(patch => patch.path), ...topLevelKeys],
						);
						current = candidate;
						markWritten();
						let discarded = false;
						return {
							revisions: [],
							discard(): void {
								discarded = true;
							},
							async restore(): Promise<CasRestoreResult> {
								return discarded ? { status: "discarded" } : { status: "not-restorable" };
							},
						};
					}),
				replaceCurrent: (next, options = {}) =>
					mutate(async () => {
						const candidate = structuredClone(next);
						await casGuard();
						lastKnownState = await writeAtomicYaml(
							canonicalPath,
							candidate,
							options,
							lastKnownState ?? initialState,
							lexicalPath,
						);
						current = candidate;
						markWritten();
						let discarded = false;
						return {
							revisions: [],
							discard(): void {
								discarded = true;
							},
							async restore(): Promise<CasRestoreResult> {
								return discarded ? { status: "discarded" } : { status: "not-restorable" };
							},
						};
					}),
			};
			try {
				const result = await operation(transaction);
				closed = true;
				if (busy) await pending;
				return result;
			} catch (error) {
				closed = true;
				if (busy) {
					try {
						await pending;
					} catch (pendingError) {
						if (pendingError !== error)
							throw new AggregateError(
								[error, pendingError],
								"Atomic YAML transaction callback and pending mutation failed.",
							);
					}
				}
				throw error;
			} finally {
				active = false;
			}
		});
	});
}

function assertNoActiveCanonicalYamlOperation(canonicalPath: string): void {
	for (let context = queueContext.getStore(); context; context = context.parent) {
		if (context.active && context.path === canonicalPath) {
			throw new Error(`Cannot enqueue a reentrant atomic YAML operation for ${canonicalPath}.`);
		}
	}
}

/**
 * Settings may reserve a deferred save without inheriting the caller's lease.
 * Reject a nested flush against an actively held file, even across independent
 * roots: waiting for that save can otherwise form a cycle. A reservation alone
 * is not a holder, so a nested flush of an idle different file remains valid.
 * This process-local policy cannot rule out cross-process waits.
 */
export function assertSafeAtomicYamlSettingsFlush(configPath: string): void {
	const canonicalPath = canonicalConfigPath(configPath);
	assertNoActiveCanonicalYamlOperation(canonicalPath);
	if (activeQueueHolders.has(canonicalPath)) {
		for (let context = queueContext.getStore(); context; context = context.parent) {
			if (context.active) throw new Error(`Cannot flush Settings for busy atomic YAML file ${canonicalPath}.`);
		}
	}
}

/**
 * Reserve a FIFO operation for a config file immediately. The patch supplier runs
 * only when this operation reaches the front of the in-process queue, which lets
 * Settings debounce/coalesce inside its already-reserved causal slot. Nested
 * callers holding an active lease may acquire an idle different file, but cannot
 * queue behind a busy file. This conservative rule also applies to detached
 * callbacks that inherited the lease, even when nobody awaits their work.
 */
export function enqueueAtomicYamlOperation<T>(
	configPath: string,
	operation: (canonicalConfigPath: string, lexicalConfigPath: string) => Promise<T>,
): Promise<T> {
	let canonicalPath: string;
	try {
		canonicalPath = canonicalConfigPath(configPath);
		assertNoActiveCanonicalYamlOperation(canonicalPath);
	} catch (error) {
		return Promise.reject(error);
	}
	const parent = queueContext.getStore();
	const queued = queues.get(canonicalPath);
	// A nested operation may acquire an idle file, but must not wait behind
	// another queue while holding a lease. Independent roots may be waiting on
	// each other through different async contexts, which ancestry cannot detect.
	if (queued) {
		for (let context = parent; context; context = context.parent) {
			if (context.active)
				return Promise.reject(
					new Error(`Cannot enqueue a nested atomic YAML operation for busy ${canonicalPath}.`),
				);
		}
	}
	const prior = queued ?? Promise.resolve();
	const result = prior
		.catch(() => undefined)
		.then(async () => {
			const context: QueueContext = { path: canonicalPath, active: true, parent };
			activeQueueHolders.add(canonicalPath);
			try {
				return await queueContext.run(context, () => operation(canonicalPath, configPath));
			} finally {
				context.active = false;
				activeQueueHolders.delete(canonicalPath);
			}
		});
	const completion = result.then(
		() => undefined,
		() => undefined,
	);
	queues.set(canonicalPath, completion);
	void completion.finally(() => {
		if (queues.get(canonicalPath) === completion) queues.delete(canonicalPath);
	});
	return result;
}

/**
 * Reserve an atomic patch slot now, producing patches only after earlier slots
 * complete. Writers with state-aware merges use {@link reserveAtomicYamlUpdateSlot}.
 */
export function reserveAtomicYamlPatchSlot(
	configPath: string,
	patches: () => Promise<readonly AtomicYamlPatch[]> | readonly AtomicYamlPatch[],
	options: AtomicYamlPatchOptions = {},
): Promise<CasReceipt> {
	return enqueueAtomicYamlOperation(configPath, async (canonicalPath, lexicalPath) => {
		const nextPatches = snapshotPatches(await patches());
		await fs.mkdir(path.dirname(canonicalPath), { recursive: true, mode: 0o700 });
		return await withYamlWriterLock(canonicalPath, async () => {
			const state = await readYaml(canonicalPath);
			const { current, root } = state;
			await options.validateRoot?.(structuredClone(root), structuredClone(nextPatches));
			return await applyPatchesUnderLock(
				canonicalPath,
				current,
				nextPatches,
				options,
				false,
				// Pass the read state as the CAS baseline (like the transaction
				// path): a symlink retarget after the publication can then restore
				// the old canonical content, and an external edit during the queue
				// wait is a CAS conflict instead of a clobber.
				state,
				lexicalPath,
			);
		});
	});
}

/**
 * Reserve a FIFO update slot and atomically persist a caller-owned YAML mutation.
 * The supplier runs only when its operation reaches the front of the queue.
 */
export function reserveAtomicYamlUpdateSlot<T>(
	configPath: string,
	update: () => Promise<AtomicYamlUpdate<T>> | AtomicYamlUpdate<T>,
	options: AtomicYamlPatchOptions = {},
): Promise<T> {
	return enqueueAtomicYamlOperation(configPath, async (canonicalPath, lexicalPath) => {
		const atomicUpdate = await update();
		await fs.mkdir(path.dirname(canonicalPath), { recursive: true, mode: 0o700 });
		return await withYamlWriterLock(canonicalPath, async () => {
			const state = await readYaml(canonicalPath);
			const { current } = state;
			const result = await atomicUpdate.apply(current);
			if (atomicUpdate.shouldWrite?.(result) !== false) {
				await writeAtomicYaml(
					canonicalPath,
					current,
					options,
					// The read state as the CAS baseline: a symlink retarget after
					// the publication can restore the old canonical content, and
					// an external edit during the queue wait is a conflict.
					state,
					lexicalPath,
					atomicUpdate.mutationPaths?.(),
				);
			}
			await atomicUpdate.committed?.(current, result);
			return result;
		});
	});
}

/**
 * Reserve the Settings debounce slot without inheriting the caller's queue lease.
 * This is fire-and-forget admission: completion is delivered to Settings rather
 * than returned to the caller that may currently hold the same file's queue.
 * The update itself still runs under a fresh queue lease and lock.
 * @internal
 */
export function reserveDeferredSettingsSave<T>(
	configPath: string,
	update: () => Promise<AtomicYamlUpdate<T>> | AtomicYamlUpdate<T>,
	completion: Pick<PromiseWithResolvers<T>, "resolve" | "reject">,
): void {
	queueContext.exit(() => {
		void reserveAtomicYamlUpdateSlot(configPath, update).then(completion.resolve, completion.reject);
	});
}

/**
 * Apply tagged patches through the one per-file in-process queue and the shared
 * cross-process file lock. Success means the temp file was fsynced and renamed.
 */
export function applyAtomicYamlPatches(
	configPath: string,
	patches: readonly AtomicYamlPatch[],
	options: AtomicYamlPatchOptions = {},
): Promise<CasReceipt> {
	const immutablePatches = snapshotPatches(patches);
	return reserveAtomicYamlPatchSlot(configPath, () => immutablePatches, options);
}
