import { createHash, randomUUID } from "node:crypto";
import type * as nodeFs from "node:fs";
import { constants as fsConstants, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { flushDirectoryEntryPath } from "@gajae-code/natives";
import { sanitizeDisplayLine } from "@gajae-code/utils/sanitize-text";
import { type FileLockOptions, withFileLock } from "../config/file-lock";
import { captureManagedFileNoFollowBounded } from "../sdk/session-readonly/inspection";
import type { ActiveSubskillEntry, SkillActiveEntry, SkillActiveState } from "../skill-state/active-state";
import {
	type AuditEntry,
	buildWorkflowStateReceipt,
	type CanonicalGjcWorkflowSkill,
	type WorkflowStateMutationOwner,
	type WorkflowStateReceipt,
} from "../skill-state/workflow-state-contract";
import {
	activeEntryPath as layoutActiveEntryPath,
	activeSnapshotPath as layoutActiveSnapshotPath,
	activeStateDir as layoutActiveStateDir,
	auditPath as layoutAuditPath,
	transactionJournalPath as layoutTransactionJournalPath,
} from "./session-layout";
import { RequiredOnWriteEnvelopeSchema } from "./state-schema";

/**
 * Sole sanctioned project `.gjc/**` writer module (gate G1).
 *
 * All native `.gjc/**` filesystem mutations must route through these primitives.
 * The primitives validate project `.gjc/**` ownership, create parent directories,
 * and emit workflow receipts or audit entries where applicable by the caller's
 * supplied mutation context. No lockfiles are used; isolation is by atomic rename,
 * append, O_EXCL creates, conditional deletes, per-entry active-state files,
 * and derived active-state snapshots.
 * Transaction journals are per mutation id under the session state transactions directory;
 * they are recovery evidence only, never global locks or waiters, so stale
 * journals do not block unrelated state reads or writes.
 */

export type WriterCategory =
	| "state"
	| "artifact"
	| "ledger"
	| "log"
	| "report"
	| "agents"
	| "prune"
	| "force"
	| "transaction";

export interface StateWriterReceiptContext {
	cwd?: string;
	skill: CanonicalGjcWorkflowSkill;
	owner: WorkflowStateMutationOwner;
	command: string;
	sessionId: string;
	mutationId?: string;
	nowIso?: string;
	verb?: string;
	fromPhase?: string;
	toPhase?: string;
	forced?: boolean;
}

export interface StateWriterAuditContext {
	cwd?: string;
	sessionId?: string;
	category: WriterCategory;
	verb: string;
	owner: WorkflowStateMutationOwner;
	skill?: CanonicalGjcWorkflowSkill | string;
	mutationId?: string;
	fromPhase?: string;
	toPhase?: string;
	forced?: boolean;
}

export interface WorkflowEnvelopeIntegrityMismatch {
	path: string;
	expected: string;
	actual: string;
}

export interface WorkflowTransactionJournal {
	version: 1;
	mutation_id: string;
	status: "pending" | "committed";
	created_at: string;
	updated_at: string;
	caller?: CanonicalGjcWorkflowSkill;
	callee?: CanonicalGjcWorkflowSkill;
	paths: string[];
	steps: string[];
	approval_audit_offset?: number;
}

export type StateWritePolicy = "source" | "cache";

export interface GuardedStateWriterOptions extends StateWriterOptions {
	policy: StateWritePolicy;
	/**
	 * Sync a 0600 source file before rename and barrier its directory chain through
	 * cwd (POSIX directory fsync; Windows `FlushFileBuffers` barrier).
	 */
	durableSource?: true;
	/** Ordinary JSON revision reads with this bound reject corrupt or oversized existing records. */
	revisionReadLimit?: number;
	expectedRevision?: number;
	sourceRevision?: number;
}

export type GuardedWriteResult =
	| { path: string; written: true; revision: number; stamped: unknown }
	| { path: string; written: false; reason: "stale-skip"; revision: number };

export interface GuardedStateWriteReceipt {
	path: string;
	revision: number;
	stamped: unknown;
}

export function guardedStateWriteReceipt(result: GuardedWriteResult): GuardedStateWriteReceipt | undefined {
	return result.written ? { path: result.path, revision: result.revision, stamped: result.stamped } : undefined;
}

export interface StateWriterOptions {
	cwd?: string;
	/**
	 * Linux-only private durable source publication. The supplied directory is
	 * the exact private subtree containing the target; existing paths are never
	 * chmodded or repaired.
	 */
	privateDurable?: { directory: string };
	receipt?: StateWriterReceiptContext;
	audit?: StateWriterAuditContext;
	sourceRevision?: number;
	/** Advance a cache source revision under the target lock when the value carries none. */
	advanceSourceRevision?: boolean;
	/**
	 * Authoritative reset: delete an active entry under the target lock even when
	 * its persisted source revision is newer than a reset (rolled-back) source
	 * revision. Callers must only use this for explicit forced resets or an
	 * authoritative clear that already retired the mode state under its lock; the
	 * entry lock still serializes the read/delete against active-entry writers.
	 */
	resetSourceRevision?: boolean;
	/**
	 * Cross-process lock tuning for read-modify-write paths that route through
	 * `withWorkflowStateLock` / `updateJsonAtomic`. Omit for the hardened
	 * `withFileLock` defaults.
	 */
	lock?: FileLockOptions;
	/**
	 * Caller already holds the workflow state lock for this target path (via
	 * `withWorkflowStateLock`). Skip re-acquisition to avoid self-deadlock.
	 */
	lockHeld?: boolean;
}

export class StateWriteConflictError extends Error {
	constructor(
		public readonly path: string,
		public readonly expectedRevision: number,
		public readonly persistedRevision: number,
	) {
		super(
			`state write conflict at ${path}: expected revision ${expectedRevision}, persisted revision ${persistedRevision}`,
		);
		this.name = "StateWriteConflictError";
	}
}

export interface DeleteIfOwnedOptions extends StateWriterOptions {
	predicate?: (current: unknown) => boolean | Promise<boolean>;
}

export const StateWriterTestHooks: {
	flushWindowsPublicationDirectory?: (directory: string) => void | Promise<void>;
} = {};

export class StatePublicationUncertainError extends Error {
	constructor(
		public readonly path: string,
		public readonly cause: unknown,
	) {
		super(`state publication requires authoritative reload: ${path}`);
		this.name = "StatePublicationUncertainError";
	}
}

export interface DeleteResult {
	path: string;
	deleted: boolean;
	reason?: "absent" | "stale-source";
}

export interface ActiveSessionScope {
	sessionId?: string;
}

export interface ActiveEntryWriteResult {
	entryPath: string;
	snapshotPath: string;
}

export interface HardPruneSelectorContext {
	path: string;
	value: unknown;
}

export interface GenericHardPruneTarget {
	path: string;
	category: WriterCategory | string;
}

export interface GenericHardPruneSelectorContext {
	path: string;
	category: WriterCategory | string;
	stat: Stats;
	readJson: () => Promise<unknown>;
}

export type GenericHardPruneSelector = (context: GenericHardPruneSelectorContext) => boolean | Promise<boolean>;

export interface ForceOverwriteOptions extends StateWriterOptions {
	raw?: boolean;
}

export type HardPruneSelector = (context: HardPruneSelectorContext) => boolean | Promise<boolean>;

export class AlreadyExistsError extends Error {
	constructor(public readonly path: string) {
		super(`file already exists: ${path}`);
		this.name = "AlreadyExistsError";
	}
}

export type StrictMutationReadResult =
	| { kind: "absent" }
	| { kind: "corrupt"; error: string }
	| { kind: "valid"; value: Record<string, unknown> };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function readExistingStateForMutation(filePath: string): Promise<StrictMutationReadResult> {
	try {
		const raw = await fs.readFile(filePath, "utf-8");
		const parsed = JSON.parse(raw);
		if (isPlainObject(parsed)) return { kind: "valid", value: parsed };
		return { kind: "corrupt", error: "state file must contain a JSON object" };
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") return { kind: "absent" };
		return { kind: "corrupt", error: err.message };
	}
}
function isErrno(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

/**
 * The single path-identity rule for gjc workflow state (issue #7562).
 *
 * Workflow state records absolute paths (audit caller/callee/active paths,
 * receipt storage/state paths, checksum covered paths, approval record paths,
 * journal destinations, spec paths) and verifiers rebuild the expected paths
 * from their own cwd. A filesystem alias of one root (macOS `/tmp` →
 * `/private/tmp`, a symlinked checkout) spells the same location differently,
 * and records written before roots were canonicalized spell whatever alias
 * the writer ran under.
 *
 * The identity of a path is the `realpath` of its deepest existing ancestor
 * joined with the remaining, not-yet-existing tail. Two spellings of one
 * location therefore share an identity even when the file does not exist yet
 * (a pending journal records its destinations before writing them), while a
 * different root, or an alias that no longer resolves, keeps a different one.
 * Workflow entrypoints derive their root with this function, and every
 * comparison of a recorded path against a rebuilt one goes through
 * {@link isSamePathIdentity} or {@link isPathIdentityWithin}.
 */
export async function physicalPathIdentity(target: string): Promise<string> {
	const resolved = path.resolve(target);
	const tail: string[] = [];
	let current = resolved;
	while (true) {
		try {
			const physical = await fs.realpath(current);
			return tail.length === 0 ? physical : path.join(physical, ...tail.reverse());
		} catch (error) {
			if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR") && !isErrno(error, "ELOOP")) throw error;
		}
		const parent = path.dirname(current);
		if (parent === current) return resolved;
		tail.push(path.basename(current));
		current = parent;
	}
}

/** Whether a recorded path names the same location as `expected` under {@link physicalPathIdentity}. */
export async function isSamePathIdentity(recorded: unknown, expected: unknown): Promise<boolean> {
	if (typeof recorded !== "string" || !recorded || typeof expected !== "string" || !expected) return false;
	const resolvedRecorded = path.resolve(recorded);
	const resolvedExpected = path.resolve(expected);
	if (resolvedRecorded === resolvedExpected) return true;
	const [recordedIdentity, expectedIdentity] = await Promise.all([
		physicalPathIdentity(resolvedRecorded),
		physicalPathIdentity(resolvedExpected),
	]);
	return recordedIdentity === expectedIdentity;
}

/**
 * Whether a recorded path lies strictly inside `directory` under
 * {@link physicalPathIdentity}. Containment is decided on identities, so a
 * sibling sharing a name prefix (`specs-evil`) or a foreign root is outside.
 * Existence is not implied; callers that read the file still verify it.
 */
export async function isPathIdentityWithin(recorded: unknown, directory: string): Promise<boolean> {
	if (typeof recorded !== "string" || !recorded) return false;
	const [recordedIdentity, directoryIdentity] = await Promise.all([
		physicalPathIdentity(recorded),
		physicalPathIdentity(directory),
	]);
	const relative = path.relative(directoryIdentity, recordedIdentity);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function cwdForOptions(options?: StateWriterOptions): string {
	return path.resolve(options?.cwd ?? process.cwd());
}

function resolveGjcTarget(targetPath: string, cwd = process.cwd()): string {
	if (!targetPath.trim()) throw new Error("targetPath is required");
	const projectRoot = path.resolve(cwd);
	const gjcRoot = path.join(projectRoot, ".gjc");
	const resolved = path.resolve(projectRoot, targetPath);
	const relative = path.relative(gjcRoot, resolved);
	if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new Error(`target path must be within project .gjc/**: ${targetPath}`);
	}
	return resolved;
}

function tempPathFor(filePath: string): string {
	return `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID()}`;
}

function jsonText(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

function canonicalizeJson(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalizeJson);
	if (!value || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value as Record<string, unknown>).sort()) {
		const v = (value as Record<string, unknown>)[key];
		if (v !== undefined) out[key] = canonicalizeJson(v);
	}
	return out;
}

function withoutReceiptChecksum(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const clone: Record<string, unknown> = { ...(value as Record<string, unknown>) };
	if (clone.receipt && typeof clone.receipt === "object" && !Array.isArray(clone.receipt)) {
		const receipt = { ...(clone.receipt as Record<string, unknown>) };
		delete receipt.content_sha256;
		clone.receipt = receipt;
	}
	return clone;
}

export function workflowEnvelopeContentSha256(value: unknown): string {
	return createHash("sha256")
		.update(JSON.stringify(canonicalizeJson(withoutReceiptChecksum(value))))
		.digest("hex");
}

export function stampWorkflowEnvelopeChecksum<T>(value: T, filePath: string, computedAt = new Date().toISOString()): T {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value;
	const envelope = { ...(value as Record<string, unknown>) };
	const receipt =
		envelope.receipt && typeof envelope.receipt === "object" && !Array.isArray(envelope.receipt)
			? { ...(envelope.receipt as Record<string, unknown>) }
			: {};
	envelope.receipt = {
		...receipt,
		content_sha256: {
			algorithm: "sha256",
			value: workflowEnvelopeContentSha256(envelope),
			covered_path: path.resolve(filePath),
			computed_at: computedAt,
		},
	};
	return envelope as T;
}

export type WorkflowEnvelopeChecksumStatus = "absent" | "match" | "mismatch";

/** Compare a parsed envelope to its writer-stamped `content_sha256`, when one is present. */
export function workflowEnvelopeChecksumStatus(value: unknown): WorkflowEnvelopeChecksumStatus {
	const checksum = workflowEnvelopeChecksumPair(value);
	if (!checksum) return "absent";
	return checksum.actual === checksum.expected ? "match" : "mismatch";
}

function workflowEnvelopeChecksumPair(value: unknown): { expected: string; actual: string } | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const receipt = (value as Record<string, unknown>).receipt;
	if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return undefined;
	const checksum = (receipt as Record<string, unknown>).content_sha256;
	if (!checksum || typeof checksum !== "object" || Array.isArray(checksum)) return undefined;
	const expected = (checksum as Record<string, unknown>).value;
	if (typeof expected !== "string" || !expected) return undefined;
	return { expected, actual: workflowEnvelopeContentSha256(value) };
}

export async function detectWorkflowEnvelopeIntegrityMismatch(
	filePath: string,
): Promise<WorkflowEnvelopeIntegrityMismatch | undefined> {
	const current = await readJsonIfPresent(filePath);
	const checksum = workflowEnvelopeChecksumPair(current);
	if (!checksum || checksum.actual === checksum.expected) return undefined;
	return { path: filePath, expected: checksum.expected, actual: checksum.actual };
}

function safeString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function requireSessionId(sessionScope: string | ActiveSessionScope | undefined, source: string): string {
	const sessionId = typeof sessionScope === "string" ? sessionScope : sessionScope?.sessionId;
	const normalizedSessionId = safeString(sessionId).trim();
	if (!normalizedSessionId) throw new Error(`a non-empty GJC session id is required (${source})`);
	return normalizedSessionId;
}

function activeStateDir(cwd: string, sessionScope?: string | ActiveSessionScope): string {
	return layoutActiveStateDir(cwd, requireSessionId(sessionScope, "activeStateDir"));
}

type ActiveStateCacheInvalidator = (cwd?: string, sessionId?: string) => void;
var activeStateCacheInvalidator: ActiveStateCacheInvalidator | undefined;

export function setActiveStateCacheInvalidator(invalidator: ActiveStateCacheInvalidator): void {
	activeStateCacheInvalidator = invalidator;
}

function invalidateActiveStateCacheForScope(cwd: string, sessionScope?: string | ActiveSessionScope): void {
	const sessionId = typeof sessionScope === "string" ? sessionScope : sessionScope?.sessionId;
	activeStateCacheInvalidator?.(cwd, sessionId);
}

function activeSnapshotPath(cwd: string, sessionScope?: string | ActiveSessionScope): string {
	return layoutActiveSnapshotPath(cwd, requireSessionId(sessionScope, "activeSnapshotPath"));
}

function activeEntryPath(cwd: string, sessionScope: string | ActiveSessionScope | undefined, skill: string): string {
	return layoutActiveEntryPath(cwd, requireSessionId(sessionScope, "activeEntryPath"), skill);
}

function activeSubskillKey(entry: ActiveSubskillEntry): string {
	return `${entry.parent}::${entry.phase}::${entry.activationArg}`;
}

function flattenActiveSubskills(entries: SkillActiveEntry[]): ActiveSubskillEntry[] {
	const deduped = new Map<string, ActiveSubskillEntry>();
	for (const entry of entries) {
		if (entry.active === false || !Array.isArray(entry.active_subskills)) continue;
		for (const subskill of entry.active_subskills) {
			deduped.set(activeSubskillKey(subskill), subskill);
		}
	}
	return [...deduped.values()];
}

const CANONICAL_PIPELINE_RANK = new Map<string, number>([
	["deep-interview", 0],
	["ralplan", 1],
	["ultragoal", 2],
]);

function canonicalPipelineRank(skill: string): number | undefined {
	return CANONICAL_PIPELINE_RANK.get(skill);
}

function compareActiveEntryPrimary(a: SkillActiveEntry, b: SkillActiveEntry): number {
	const aRank = canonicalPipelineRank(a.skill);
	const bRank = canonicalPipelineRank(b.skill);
	if (aRank !== undefined || bRank !== undefined) return (bRank ?? -1) - (aRank ?? -1);
	const aTime = Date.parse(safeString(a.updated_at));
	const bTime = Date.parse(safeString(b.updated_at));
	if (Number.isFinite(aTime) || Number.isFinite(bTime)) return (bTime || 0) - (aTime || 0);
	return 0;
}

function buildActiveSnapshot(entries: SkillActiveEntry[]): SkillActiveState {
	const visible = entries.filter(entry => entry.active !== false).toSorted(compareActiveEntryPrimary);
	const primary = visible[0];
	return {
		version: 1,
		active: visible.length > 0,
		skill: primary?.skill ?? "",
		phase: primary?.phase ?? "",
		updated_at: primary?.updated_at ?? "",
		session_id: primary?.session_id,
		thread_id: primary?.thread_id,
		turn_id: primary?.turn_id,
		active_skills: entries,
		active_subskills: flattenActiveSubskills(visible),
	};
}

async function atomicRemove(filePath: string): Promise<boolean> {
	const tmpPath = tempPathFor(filePath);
	try {
		await fs.rename(filePath, tmpPath);
	} catch (error) {
		if (isErrno(error, "ENOENT")) return false;
		throw error;
	}
	await fs.rm(tmpPath, { force: true });
	return true;
}

async function readJsonIfPresent(filePath: string, limit?: number): Promise<unknown | undefined> {
	try {
		if (limit !== undefined) {
			const { bytes } = captureManagedFileNoFollowBounded(filePath, limit);
			return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		}
		return JSON.parse(await fs.readFile(filePath, "utf-8"));
	} catch (error) {
		if (isErrno(error, "ENOENT")) return undefined;
		throw error;
	}
}

// Corrupt-tolerant variant for the guarded writers' revision computation: a prior
// file that is unparseable has no usable revision, so treat it as absent (revision 0)
// rather than throwing. This lets an authoritative/forced write overwrite corrupt
// state and a derived cache write overwrite (not stale-skip) corrupt cache.
async function readJsonIfPresentTolerant(filePath: string): Promise<unknown | undefined> {
	try {
		return await readJsonIfPresent(filePath);
	} catch {
		return undefined;
	}
}

export function persistedStateRevision(value: unknown): number {
	if (!isPlainObject(value)) return 0;
	const revision = value.state_revision;
	return typeof revision === "number" && Number.isFinite(revision) ? revision : 0;
}

function persistedSourceRevision(value: unknown): number {
	if (!isPlainObject(value)) return 0;
	const revision = value.source_state_revision;
	return typeof revision === "number" && Number.isFinite(revision) ? revision : persistedStateRevision(value);
}

function withoutCandidateRevision(value: unknown): unknown {
	if (!isPlainObject(value)) return value;
	const next = { ...value };
	delete next.state_revision;
	return next;
}

function stampStateRevision(value: unknown, stateRevision: number, sourceRevision?: number): unknown {
	if (!isPlainObject(value)) return value;
	const next = withoutCandidateRevision(value) as Record<string, unknown>;
	return {
		...next,
		...(sourceRevision === undefined ? {} : { source_state_revision: sourceRevision }),
		state_revision: stateRevision,
	};
}
export function matchesGuardedStateWriteReceipt(current: unknown, receipt: GuardedStateWriteReceipt): boolean {
	return (
		persistedStateRevision(current) === receipt.revision &&
		JSON.stringify(current) === JSON.stringify(receipt.stamped)
	);
}

function withWorkflowReceipt(value: unknown, receipt: WorkflowStateReceipt | undefined): unknown {
	if (!receipt || !value || typeof value !== "object" || Array.isArray(value)) return value;
	return { ...(value as Record<string, unknown>), receipt };
}

function stampWorkflowEnvelopeRevisionAndChecksum(
	value: unknown,
	filePath: string,
	stateRevision: number,
	sourceRevision: number | undefined,
	options: StateWriterOptions | undefined,
): unknown {
	return stampWorkflowEnvelopeChecksum(
		stampStateRevision(withWorkflowReceipt(value, buildReceipt(options)), stateRevision, sourceRevision),
		filePath,
	);
}

function buildReceipt(options: StateWriterOptions | undefined): WorkflowStateReceipt | undefined {
	if (!options?.receipt) return undefined;
	const receipt = buildWorkflowStateReceipt({
		cwd: path.resolve(options.receipt.cwd ?? options.cwd ?? process.cwd()),
		skill: options.receipt.skill,
		owner: options.receipt.owner,
		command: options.receipt.command,
		sessionId: options.receipt.sessionId,
		nowIso: options.receipt.nowIso,
		mutationId: options.receipt.mutationId,
	});
	receipt.verb = options.receipt.verb;
	receipt.from_phase = options.receipt.fromPhase;
	receipt.to_phase = options.receipt.toPhase;
	receipt.forced = options.receipt.forced;
	return receipt;
}

async function maybeAudit(mutatedPath: string, options?: StateWriterOptions): Promise<void> {
	if (!options?.audit) return;
	const audit = options.audit;
	const cwd = path.resolve(audit.cwd ?? options.cwd ?? process.cwd());
	await appendAuditEntry(cwd, options?.audit?.sessionId ?? "", {
		ts: new Date().toISOString(),
		skill: audit.skill,
		category: audit.category,
		verb: audit.verb,
		owner: audit.owner,
		mutation_id: audit.mutationId ?? randomUUID(),
		from_phase: audit.fromPhase,
		to_phase: audit.toPhase,
		forced: audit.forced ?? false,
		paths: [mutatedPath],
	});
}

/** Claim the leaf atomically. Only a real directory may be reused by its current owner. */
export async function reserveWorkflowRunDirectory(runDir: string, allowExisting: boolean): Promise<boolean> {
	await fs.mkdir(path.dirname(runDir), { recursive: true, mode: 0o700 });
	try {
		await fs.mkdir(runDir, { mode: 0o700 });
		return true;
	} catch (error) {
		if (!isErrno(error, "EEXIST")) throw error;
		return allowExisting && (await fs.lstat(runDir)).isDirectory();
	}
}

interface AnchoredPublicationDirectory {
	handle: FileHandle;
	parent?: AnchoredPublicationDirectory;
	name?: string;
	canonicalPath: string;
	dev: number;
	ino: number;
}

interface AnchoredPublicationContext {
	root: string;
	directories: AnchoredPublicationDirectory[];
	targetParent: AnchoredPublicationDirectory;
	anchoredTarget: string;
}

function anchoredPublicationEntryPath(
	directory: AnchoredPublicationDirectory,
	name: string,
	anchored: boolean,
): string {
	return anchored ? path.join(procPath(directory.handle), name) : path.join(directory.canonicalPath, name);
}

function assertWorkspaceRelativePublicationPath(filePath: string, cwd: string): { root: string; relative: string } {
	const root = path.resolve(cwd);
	const lexicalFile = path.resolve(filePath);
	const relative = path.relative(root, lexicalFile);
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error("Source publication escaped the workspace");
	}
	return { root, relative };
}

async function assertAnchoredPublicationDirectories(
	context: AnchoredPublicationContext,
	anchored: boolean,
): Promise<void> {
	for (const expected of context.directories) {
		const current = await expected.handle.stat();
		if (!current.isDirectory() || current.dev !== expected.dev || current.ino !== expected.ino) {
			throw new Error("durable publication directory changed during publication");
		}
		const namedPath = expected.parent
			? anchoredPublicationEntryPath(expected.parent, expected.name ?? "", anchored)
			: context.root;
		const named = await fs.lstat(namedPath);
		if (!named.isDirectory() || named.isSymbolicLink() || named.dev !== expected.dev || named.ino !== expected.ino) {
			throw new Error("durable publication directory changed during publication");
		}
	}
}

async function closeAnchoredPublicationContext(context: AnchoredPublicationContext): Promise<void> {
	await Promise.all(
		context.directories
			.splice(0)
			.reverse()
			.map(directory => directory.handle.close()),
	);
}

async function prepareAnchoredPublication(filePath: string, cwd: string): Promise<AnchoredPublicationContext> {
	const { root, relative } = assertWorkspaceRelativePublicationPath(filePath, cwd);
	const canonicalRoot = await fs.realpath(root);
	const canonicalRootStat = await fs.lstat(canonicalRoot);
	if (!canonicalRootStat.isDirectory() || canonicalRootStat.isSymbolicLink()) {
		throw new Error("durable publication workspace root is not a real directory");
	}
	const anchored = process.platform === "linux";
	const directories: AnchoredPublicationDirectory[] = [];
	const openFlags =
		fsConstants.O_RDONLY |
		(fsConstants.O_DIRECTORY ?? 0) |
		(process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0));
	try {
		const rootHandle = await fs.open(canonicalRoot, openFlags);
		let rootStat: Stats;
		try {
			rootStat = await rootHandle.stat();
		} catch (error) {
			await rootHandle.close();
			throw error;
		}
		if (!rootStat.isDirectory()) {
			await rootHandle.close();
			throw new Error("durable publication workspace root is not a directory");
		}
		const namedRoot = await fs.lstat(canonicalRoot);
		if (namedRoot.isSymbolicLink() || namedRoot.dev !== rootStat.dev || namedRoot.ino !== rootStat.ino) {
			await rootHandle.close();
			throw new Error("durable publication workspace root changed during publication");
		}
		const rootDirectory: AnchoredPublicationDirectory = {
			handle: rootHandle,
			canonicalPath: canonicalRoot,
			dev: rootStat.dev,
			ino: rootStat.ino,
		};
		directories.push(rootDirectory);
		const parentRelative = path.dirname(relative);
		const segments = parentRelative === "." ? [] : parentRelative.split(path.sep);
		let firstMissing = segments.length;
		let canonical = canonicalRoot;
		// Open every existing directory first so a symlinked ancestor rejects the
		// publication before this call creates any directory or file.
		for (let index = 0; index < segments.length; index++) {
			const segment = segments[index];
			if (!segment || segment === "." || segment === "..") {
				throw new Error("Source publication escaped the workspace");
			}
			const parent = directories[directories.length - 1];
			if (!parent) throw new Error("durable publication parent was not opened");
			const childPath = anchoredPublicationEntryPath(parent, segment, anchored);
			let childHandle: FileHandle;
			let childStat: Stats;
			try {
				childHandle = await fs.open(childPath, openFlags);
				try {
					childStat = await childHandle.stat();
				} catch (error) {
					await childHandle.close();
					throw error;
				}
			} catch (error) {
				if (isErrno(error, "ELOOP") || isErrno(error, "ENOTDIR")) {
					throw new Error("durable publication directory is not a real directory", { cause: error });
				}
				if (!isErrno(error, "ENOENT")) throw error;
				firstMissing = index;
				break;
			}
			const namedChild = await fs.lstat(childPath);
			if (
				!childStat.isDirectory() ||
				namedChild.isSymbolicLink() ||
				!namedChild.isDirectory() ||
				namedChild.dev !== childStat.dev ||
				namedChild.ino !== childStat.ino
			) {
				await childHandle.close();
				throw new Error("durable publication directory is not a real directory");
			}
			canonical = path.join(canonical, segment);
			directories.push({
				handle: childHandle,
				parent,
				name: segment,
				canonicalPath: canonical,
				dev: childStat.dev,
				ino: childStat.ino,
			});
		}
		if (firstMissing < segments.length) {
			for (let index = firstMissing; index < segments.length; index++) {
				const segment = segments[index];
				if (!segment || segment === "." || segment === "..") {
					throw new Error("Source publication escaped the workspace");
				}
				const parent = directories[directories.length - 1];
				if (!parent) throw new Error("durable publication parent was not opened");
				const childPath = anchoredPublicationEntryPath(parent, segment, anchored);
				try {
					await fs.mkdir(childPath, { mode: 0o700 });
				} catch (error) {
					if (!isErrno(error, "EEXIST")) throw error;
				}
				const childHandle = await fs.open(childPath, openFlags);
				let childStat: Stats;
				try {
					childStat = await childHandle.stat();
				} catch (error) {
					await childHandle.close();
					throw error;
				}
				const namedChild = await fs.lstat(childPath);
				if (
					!childStat.isDirectory() ||
					namedChild.isSymbolicLink() ||
					!namedChild.isDirectory() ||
					namedChild.dev !== childStat.dev ||
					namedChild.ino !== childStat.ino
				) {
					await childHandle.close();
					throw new Error("durable publication directory is not a real directory");
				}
				canonical = path.join(canonical, segment);
				directories.push({
					handle: childHandle,
					parent,
					name: segment,
					canonicalPath: canonical,
					dev: childStat.dev,
					ino: childStat.ino,
				});
			}
		}
		const targetParent = directories[directories.length - 1];
		if (!targetParent) throw new Error("durable publication target parent was not opened");
		const context: AnchoredPublicationContext = {
			root: canonicalRoot,
			directories,
			targetParent,
			anchoredTarget: anchoredPublicationEntryPath(targetParent, path.basename(filePath), anchored),
		};
		await assertAnchoredPublicationDirectories(context, anchored);
		return context;
	} catch (error) {
		await Promise.all(directories.reverse().map(directory => directory.handle.close().catch(() => undefined)));
		throw error;
	}
}

async function atomicWriteDurable(filePath: string, content: string, cwd: string): Promise<string> {
	if (process.platform === "win32") {
		await writeDurableSourceOnWindows(filePath, content, cwd);
		return filePath;
	}
	const context = await prepareAnchoredPublication(filePath, cwd);
	const anchored = process.platform === "linux";
	try {
		await assertAnchoredPublicationDirectories(context, anchored);
		const anchoredTemporary = anchoredPublicationEntryPath(
			context.targetParent,
			path.basename(tempPathFor(filePath)),
			anchored,
		);
		let renameAttempted = false;
		try {
			const handle = await fs.open(anchoredTemporary, "wx", 0o600);
			try {
				await handle.writeFile(content, "utf-8");
				await handle.sync();
			} finally {
				await handle.close();
			}
			await assertAnchoredPublicationDirectories(context, anchored);
			renameAttempted = true;
			await fs.rename(anchoredTemporary, context.anchoredTarget);
			// The renamed directory entry is durable only after every ancestor link is synced.
			for (let index = context.directories.length - 1; index >= 0; index--) {
				await context.directories[index].handle.sync();
			}
			await assertAnchoredPublicationDirectories(context, anchored);
		} catch (error) {
			if (renameAttempted) throw error;
			await fs.rm(anchoredTemporary, { force: true }).catch(() => undefined);
			throw error;
		}
		return filePath;
	} finally {
		await closeAnchoredPublicationContext(context);
	}
}

async function flushWindowsPublicationDirectory(directoryPath: string): Promise<void> {
	const hook = StateWriterTestHooks.flushWindowsPublicationDirectory;
	if (hook) {
		await hook(directoryPath);
		return;
	}
	const result = flushDirectoryEntryPath(directoryPath);
	if (!result.ok) {
		throw new Error(`durable publication directory barrier failed: ${result.code ?? "io_error"}`);
	}
}

async function writeDurableSourceOnWindows(filePath: string, content: string, cwd: string): Promise<void> {
	const { relative } = assertWorkspaceRelativePublicationPath(filePath, cwd);
	const canonicalRoot = await fs.realpath(path.resolve(cwd));
	const directories = [canonicalRoot];
	let directory = canonicalRoot;
	const parentRelative = path.dirname(relative);
	for (const segment of parentRelative === "." ? [] : parentRelative.split(path.sep)) {
		if (!segment || segment === "." || segment === "..") {
			throw new Error("Source publication escaped the workspace");
		}
		const child = path.join(directory, segment);
		let stat: Stats;
		try {
			stat = await fs.lstat(child);
		} catch (error) {
			if (!isErrno(error, "ENOENT")) throw error;
			await fs.mkdir(child, { mode: 0o700 });
			stat = await fs.lstat(child);
		}
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error("durable publication directory is not a real directory");
		}
		directory = child;
		directories.push(directory);
	}
	const target = path.join(directory, path.basename(filePath));
	const temporary = tempPathFor(target);
	try {
		const handle = await fs.open(temporary, "wx", 0o600);
		try {
			await handle.writeFile(content, "utf-8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fs.rename(temporary, target);
		// Flush every directory link from the target parent through the workspace
		// root: Node cannot fsync directory handles on Windows, and a synced
		// temporary file does not commit the renamed entry's namespace change.
		for (let index = directories.length - 1; index >= 0; index--) {
			await flushWindowsPublicationDirectory(directories[index]);
		}
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function atomicWrite(filePath: string, content: string, durableCwd?: string): Promise<string> {
	if (durableCwd) return atomicWriteDurable(filePath, content, durableCwd);
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const tmpPath = tempPathFor(filePath);
	try {
		await fs.writeFile(tmpPath, content, "utf-8");
		await fs.rename(tmpPath, filePath);
	} catch (error) {
		await fs.rm(tmpPath, { force: true }).catch(() => undefined);
		throw error;
	}
	return filePath;
}

function currentUid(): number {
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("private durable publication requires a POSIX uid");
	return uid;
}

interface PrivatePublicationDirectory {
	handle: FileHandle;
	parent?: PrivatePublicationDirectory;
	name?: string;
	dev: number;
	ino: number;
	privateSubtree: boolean;
}

interface PrivatePublicationContext {
	root: string;
	directories: PrivatePublicationDirectory[];
	targetParent: PrivatePublicationDirectory;
	anchoredTarget: string;
}

function assertSafePublicationDirectory(stat: Stats, directory: string, privateSubtree: boolean): void {
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe publication directory");
	if ((stat.mode & 0o022) !== 0 || stat.uid !== currentUid()) {
		const mode = (stat.mode & 0o777).toString(8);
		throw new Error(
			`publication parent is not exclusively owned (uid=${stat.uid}, mode=${mode}, directory=${path.basename(directory)})`,
		);
	}
	if (privateSubtree && (stat.mode & 0o777) !== 0o700)
		throw new Error("private publication directory is not owned mode 0700");
}

function procPath(handle: FileHandle): string {
	return `/proc/self/fd/${handle.fd}`;
}

function directoryPath(directory: PrivatePublicationDirectory): string {
	return procPath(directory.handle);
}

const LINUX_O_PATH = 0o10000000;

async function readPrivateExistingStateForMutation(filePath: string): Promise<StrictMutationReadResult> {
	let handle: FileHandle | undefined;
	try {
		handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
		const stat = await handle.stat();
		if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.uid !== currentUid())
			throw new Error("unsafe private publication file");
		const parsed = JSON.parse(await handle.readFile("utf-8"));
		if (isPlainObject(parsed)) return { kind: "valid", value: parsed };
		return { kind: "corrupt", error: "state file must contain a JSON object" };
	} catch (error) {
		if (isErrno(error, "ENOENT")) return { kind: "absent" };
		return { kind: "corrupt", error: error instanceof Error ? error.message : String(error) };
	} finally {
		await handle?.close();
	}
}

async function assertPrivatePublicationDirectories(context: PrivatePublicationContext): Promise<void> {
	for (const expected of context.directories) {
		const current = await expected.handle.stat();
		const directory =
			expected.parent && expected.name ? path.join(directoryPath(expected.parent), expected.name) : context.root;
		assertSafePublicationDirectory(current, directory, expected.privateSubtree);
		if (current.dev !== expected.dev || current.ino !== expected.ino)
			throw new Error("private publication directory changed during publication");
		if (expected.parent && expected.name) {
			const linked = await fs.lstat(path.join(directoryPath(expected.parent), expected.name));
			if (
				!linked.isDirectory() ||
				linked.isSymbolicLink() ||
				linked.dev !== expected.dev ||
				linked.ino !== expected.ino
			)
				throw new Error("private publication directory changed during publication");
		}
	}
	const namedRoot = await fs.lstat(context.root);
	const root = context.directories[0];
	if (
		!root ||
		!namedRoot.isDirectory() ||
		namedRoot.isSymbolicLink() ||
		namedRoot.dev !== root.dev ||
		namedRoot.ino !== root.ino
	)
		throw new Error("private publication root changed during publication");
}

async function closePrivatePublicationContext(context: PrivatePublicationContext): Promise<void> {
	await Promise.all(
		context.directories
			.splice(0)
			.reverse()
			.map(directory => directory.handle.close()),
	);
}

async function preparePrivateDirectory(
	filePath: string,
	options: StateWriterOptions,
): Promise<PrivatePublicationContext> {
	if (process.platform !== "linux") throw new Error("private durable publication requires Linux");
	const boundary = resolveGjcTarget(options.privateDurable!.directory, cwdForOptions(options));
	if (boundary !== path.dirname(filePath)) throw new Error("private publication directory must be the target parent");
	const root = cwdForOptions(options);
	if ((await fs.realpath(root)) !== root) throw new Error("private publication requires canonical cwd");
	const directories: PrivatePublicationDirectory[] = [];
	const openFlags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
	try {
		const rootHandle = await fs.open(root, openFlags);
		let rootStat: Stats;
		try {
			rootStat = await rootHandle.stat();
		} catch (error) {
			await rootHandle.close();
			throw error;
		}
		directories.push({
			handle: rootHandle,
			dev: rootStat.dev,
			ino: rootStat.ino,
			privateSubtree: false,
		});
		assertSafePublicationDirectory(rootStat, root, false);
		const namedRoot = await fs.lstat(root);
		if (namedRoot.isSymbolicLink() || namedRoot.dev !== rootStat.dev || namedRoot.ino !== rootStat.ino)
			throw new Error("private publication root changed during publication");

		let parent = directories[0];
		if (!parent) throw new Error("private publication root was not opened");
		let directory = root;
		for (const segment of path.relative(root, path.dirname(filePath)).split(path.sep)) {
			const childPath = path.join(directoryPath(parent), segment);
			directory = path.join(directory, segment);
			let created = false;
			try {
				await fs.mkdir(childPath, { mode: 0o700 });
				created = true;
			} catch (error) {
				if (!isErrno(error, "EEXIST")) throw error;
			}
			let createdIdentity: { dev: number; ino: number } | undefined;
			if (created) {
				const pathHandle = await fs.open(
					childPath,
					LINUX_O_PATH | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
				);
				try {
					const beforeChmod = await pathHandle.stat();
					if (!beforeChmod.isDirectory() || beforeChmod.uid !== currentUid() || (beforeChmod.mode & 0o022) !== 0)
						throw new Error("unsafe newly created private publication directory");
					await fs.chmod(procPath(pathHandle), 0o700);
					const afterChmod = await pathHandle.stat();
					if ((afterChmod.mode & 0o777) !== 0o700)
						throw new Error("private publication directory is not owned mode 0700");
					createdIdentity = { dev: afterChmod.dev, ino: afterChmod.ino };
				} finally {
					await pathHandle.close();
				}
			}
			const childHandle = await fs.open(childPath, openFlags);
			let childStat: Stats;
			try {
				childStat = await childHandle.stat();
			} catch (error) {
				await childHandle.close();
				throw error;
			}
			if (createdIdentity && (childStat.dev !== createdIdentity.dev || childStat.ino !== createdIdentity.ino)) {
				await childHandle.close();
				throw new Error("private publication directory changed during creation");
			}
			const privateSubtree = directory === boundary || directory.startsWith(`${boundary}${path.sep}`);
			const child: PrivatePublicationDirectory = {
				handle: childHandle,
				parent,
				name: segment,
				dev: childStat.dev,
				ino: childStat.ino,
				privateSubtree,
			};
			directories.push(child);
			assertSafePublicationDirectory(childStat, directory, privateSubtree);
			if (created || directory === boundary) {
				// The newly linked entry is durable only after both the child and its
				// parent have been synced. Newly created directories are chmodded first
				// so umask cannot weaken their required mode.
				await childHandle.sync();
				await parent.handle.sync();
			}
			parent = child;
		}
		const targetParent = directories[directories.length - 1];
		if (!targetParent) throw new Error("private publication target parent was not opened");
		const context: PrivatePublicationContext = {
			root,
			directories,
			targetParent,
			anchoredTarget: path.join(directoryPath(targetParent), path.basename(filePath)),
		};
		await assertPrivatePublicationDirectories(context);
		try {
			const stat = await fs.lstat(context.anchoredTarget);
			if (
				!stat.isFile() ||
				stat.isSymbolicLink() ||
				stat.nlink !== 1 ||
				(stat.mode & 0o777) !== 0o600 ||
				stat.uid !== currentUid()
			)
				throw new Error("unsafe private publication file");
		} catch (error) {
			if (!isErrno(error, "ENOENT")) throw error;
		}
		return context;
	} catch (error) {
		await Promise.all(directories.reverse().map(directory => directory.handle.close().catch(() => undefined)));
		throw error;
	}
}

async function privateAtomicWrite(
	filePath: string,
	content: string,
	options: StateWriterOptions,
	context: PrivatePublicationContext,
): Promise<void> {
	await assertPrivatePublicationDirectories(context);
	const temporary = tempPathFor(filePath);
	const anchoredTemporary = path.join(directoryPath(context.targetParent), path.basename(temporary));
	let renameAttempted = false;
	try {
		const handle = await fs.open(anchoredTemporary, "wx", 0o600);
		try {
			await handle.chmod(0o600);
			const created = await handle.stat();
			if (!created.isFile() || created.uid !== currentUid() || (created.mode & 0o777) !== 0o600)
				throw new Error("unsafe private publication temporary file");
			await handle.writeFile(content, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await assertPrivatePublicationDirectories(context);
		renameAttempted = true;
		await fs.rename(anchoredTemporary, context.anchoredTarget);
		await context.targetParent.handle.sync();
		await assertPrivatePublicationDirectories(context);
		await maybeAudit(filePath, options);
	} catch (error) {
		// A rename call or anything after it can have committed the replacement
		// before returning an error. The caller must reload instead of retrying
		// with a new authority record.
		if (renameAttempted) throw new StatePublicationUncertainError(filePath, error);
		await fs.rm(anchoredTemporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function writeGuardedResolvedJsonAtomic(
	filePath: string,
	value: unknown,
	options: GuardedStateWriterOptions,
): Promise<GuardedWriteResult> {
	let privateContext: PrivatePublicationContext | undefined;
	if (options.privateDurable) {
		if (options.policy !== "source" || options.expectedRevision === undefined)
			throw new Error("private durable publication requires source CAS");
		privateContext = await preparePrivateDirectory(filePath, options);
	}
	const write = async (): Promise<GuardedWriteResult> => {
		if (privateContext) await assertPrivatePublicationDirectories(privateContext);
		const strict = privateContext
			? await readPrivateExistingStateForMutation(privateContext.anchoredTarget)
			: undefined;
		if (strict?.kind === "corrupt") throw new Error(strict.error);
		if (strict?.kind === "absent" && options.expectedRevision !== 0) throw new Error("established state missing");
		const current = strict
			? strict.kind === "valid"
				? strict.value
				: undefined
			: options.revisionReadLimit !== undefined
				? await readJsonIfPresent(filePath, options.revisionReadLimit)
				: await readJsonIfPresentTolerant(filePath);
		const currentRevision = persistedStateRevision(current);

		if (options.policy === "source") {
			if (options.expectedRevision !== undefined && options.expectedRevision !== currentRevision) {
				throw new StateWriteConflictError(filePath, options.expectedRevision, currentRevision);
			}
			const next = stampStateRevision(withWorkflowReceipt(value, buildReceipt(options)), currentRevision + 1);
			if (options.privateDurable) {
				if (!privateContext) throw new Error("private publication directories were not prepared");
				await privateAtomicWrite(filePath, jsonText(next), options, privateContext);
			} else {
				await atomicWrite(filePath, jsonText(next), options.durableSource ? cwdForOptions(options) : undefined);
				await maybeAudit(filePath, options);
			}
			return { path: filePath, written: true, revision: currentRevision + 1, stamped: next };
		}

		const valueSourceRevision = isPlainObject(value) ? persistedSourceRevision(value) : 0;
		const incomingSourceRevision =
			options.sourceRevision ??
			(valueSourceRevision || (options.advanceSourceRevision ? persistedSourceRevision(current) + 1 : 0));
		if (current !== undefined && incomingSourceRevision <= persistedSourceRevision(current)) {
			return { path: filePath, written: false, reason: "stale-skip", revision: currentRevision };
		}
		const next = stampStateRevision(
			withWorkflowReceipt(value, buildReceipt(options)),
			currentRevision + 1,
			incomingSourceRevision,
		);
		await atomicWrite(filePath, jsonText(next));
		await maybeAudit(filePath, options);
		return { path: filePath, written: true, revision: currentRevision + 1, stamped: next };
	};
	// `withFileLock` deliberately serializes same-process callers too, so a caller
	// that already holds this target's lock (via `withWorkflowStateLock`) must say
	// so rather than deadlocking against itself — the same `lockHeld` contract the
	// envelope writers already use.
	try {
		return options.lockHeld ? await write() : await lockResolvedWorkflowTarget(filePath, write, options.lock);
	} finally {
		if (privateContext) await closePrivatePublicationContext(privateContext);
	}
}

export async function writeGuardedJsonAtomic(
	targetPath: string,
	value: unknown,
	options: GuardedStateWriterOptions,
): Promise<GuardedWriteResult> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	return writeGuardedResolvedJsonAtomic(filePath, value, options);
}

export async function writeGuardedWorkflowEnvelopeAtomic(
	targetPath: string,
	value: unknown,
	options: GuardedStateWriterOptions,
): Promise<GuardedWriteResult> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	const write = async (): Promise<GuardedWriteResult> => {
		const current = await readJsonIfPresentTolerant(filePath);
		const currentRevision = persistedStateRevision(current);
		if (options.policy === "source") {
			if (options.expectedRevision !== undefined && options.expectedRevision !== currentRevision) {
				throw new StateWriteConflictError(filePath, options.expectedRevision, currentRevision);
			}
			const next = stampWorkflowEnvelopeRevisionAndChecksum(
				value,
				filePath,
				currentRevision + 1,
				undefined,
				options,
			);
			const parsed = RequiredOnWriteEnvelopeSchema.safeParse(next);
			if (!parsed.success) {
				throw new Error(
					`Refusing to write invalid workflow state envelope to ${filePath}: ${parsed.error.issues
						.map(issue => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
						.join("; ")}`,
				);
			}
			await atomicWrite(filePath, jsonText(next));
			await maybeAudit(filePath, options);
			return { path: filePath, written: true, revision: currentRevision + 1, stamped: next };
		}
		const incomingSourceRevision =
			options.sourceRevision ?? (isPlainObject(value) ? persistedStateRevision(value) : 0);
		if (current !== undefined && incomingSourceRevision <= persistedSourceRevision(current)) {
			return { path: filePath, written: false, reason: "stale-skip", revision: currentRevision };
		}
		const next = stampWorkflowEnvelopeRevisionAndChecksum(
			value,
			filePath,
			currentRevision + 1,
			incomingSourceRevision,
			options,
		);
		const parsed = RequiredOnWriteEnvelopeSchema.safeParse(next);
		if (!parsed.success) {
			throw new Error(
				`Refusing to write invalid workflow state envelope to ${filePath}: ${parsed.error.issues
					.map(issue => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
					.join("; ")}`,
			);
		}
		await atomicWrite(filePath, jsonText(next));
		await maybeAudit(filePath, options);
		return { path: filePath, written: true, revision: currentRevision + 1, stamped: next };
	};
	return options.lockHeld ? write() : lockResolvedWorkflowTarget(filePath, write, options.lock);
}

export async function writeJsonAtomic(
	targetPath: string,
	value: unknown,
	options?: StateWriterOptions,
): Promise<string> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	await atomicWrite(filePath, jsonText(withWorkflowReceipt(value, buildReceipt(options))));
	await maybeAudit(filePath, options);
	return filePath;
}

async function readPersistedPhase(filePath: string): Promise<string | undefined> {
	try {
		const existing = await readJsonIfPresent(filePath);
		if (!isPlainObject(existing)) return undefined;
		// Only an *active* prior envelope is a transition source. A cleared / handed-off
		// envelope (`active: false`, terminal phase such as `complete` / `handoff`) is outside
		// active workflow progression, so reactivation from it (e.g. a fresh kickoff) must not
		// be reported as an invalid transition.
		if (existing.active !== true) return undefined;
		const phase = existing.current_phase;
		return typeof phase === "string" ? phase : undefined;
	} catch {
		// Best-effort diagnostic read: a corrupt/unreadable prior envelope simply yields no
		// `from` phase, so the transition invariant degrades to a no-op rather than failing
		// the sanctioned write it is observing.
		return undefined;
	}
}

async function recordInvalidWorkflowTransition(args: {
	filePath: string;
	skill: CanonicalGjcWorkflowSkill;
	fromPhase: string;
	toPhase: string;
	options?: StateWriterOptions;
}): Promise<void> {
	const { filePath, skill, fromPhase, toPhase, options } = args;
	// Audit-only diagnostic: a successful sanctioned write must NOT emit to stderr — callers
	// may treat any stderr output as failure or parse stdout/stderr as machine output. The
	// `invalid_transition_detected` audit entry is the durable, non-intrusive evidence that an
	// internal write skipped a manifest edge.
	const cwd = path.resolve(options?.audit?.cwd ?? options?.cwd ?? process.cwd());
	try {
		await appendAuditEntry(cwd, options?.audit?.sessionId ?? "", {
			ts: new Date().toISOString(),
			skill,
			category: "state",
			verb: "invalid_transition_detected",
			owner: options?.audit?.owner ?? "gjc-runtime",
			mutation_id: options?.audit?.mutationId ?? `${skill}:invalid-transition:${new Date().toISOString()}`,
			from_phase: fromPhase,
			to_phase: toPhase,
			forced: false,
			paths: [filePath],
		});
	} catch {
		// Audit logging is best-effort diagnostics; never fail a sanctioned write because the
		// audit append failed (e.g. cwd is not a writable project root).
	}
}

export async function writeWorkflowEnvelopeAtomic(
	targetPath: string,
	value: unknown,
	options?: StateWriterOptions,
): Promise<string> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	const write = async (): Promise<string> => {
		const withReceipt = withWorkflowReceipt(value, buildReceipt(options));
		const stamped = stampWorkflowEnvelopeChecksum(withReceipt, filePath);
		const parsed = RequiredOnWriteEnvelopeSchema.safeParse(stamped);
		if (!parsed.success) {
			throw new Error(
				`Refusing to write invalid workflow state envelope to ${filePath}: ${parsed.error.issues
					.map(issue => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
					.join("; ")}`,
			);
		}
		// #658: internal runtime writers (ralplan/ultragoal/deep-interview/team) persist
		// envelopes directly, bypassing the `gjc state` CLI transition gate (`isValidTransition`,
		// historically the sole call site in state-runtime.ts). Re-assert that gate on every
		// sanctioned envelope write so internal writes cannot persist invalid state-machine phase
		// transitions silently. Forced writes (`gjc state ... --force`, reconcile repairs) carry
		// `audit.forced` and bypass, mirroring the CLI's `use --force to bypass`.
		//
		// The gate governs ACTIVE workflow progression only. Deactivation/teardown writes
		// (`active: false`, e.g. `gjc state clear`, which persists the universal `complete`
		// sentinel that is not a per-skill manifest state) leave the transition graph and are
		// intentionally exempt.
		if (options?.audit?.forced !== true && parsed.data.active === true) {
			const toPhase = parsed.data.current_phase.trim();
			if (toPhase) {
				// Lazy import: workflow-manifest dereferences CANONICAL_GJC_WORKFLOW_SKILLS at
				// module load, and active-state -> state-writer -> workflow-manifest -> active-state
				// is a load-time cycle. Importing at call time (after init) avoids the TDZ.
				const { isKnownWorkflowState, isValidTransition } = await import("./workflow-manifest");
				const skill = parsed.data.skill;
				// Structural invariant (hard): a `current_phase` absent from the skill's manifest is
				// never a legitimate internal write, matching the CLI/reconcile unknown-phase gate.
				if (!isKnownWorkflowState(skill, toPhase)) {
					throw new Error(
						`Refusing to write unknown ${skill} phase "${toPhase}" to ${filePath}: not a known ${skill} manifest state (forced writes bypass via audit.forced)`,
					);
				}
				// Transition invariant (#658, diagnostic-only safety net): resolve the prior phase
				// (caller-supplied `audit.fromPhase`, else the active persisted envelope on disk) and
				// flag edges the manifest does not define. Intentionally NON-blocking and audit-only
				// — the CLI path already hard-fails invalid edges before reaching here, and legitimate
				// internal repairs / ralplan short-mode stage skips move between valid states without a
				// direct manifest edge. It records an `invalid_transition_detected` audit entry (no
				// stderr) so such transitions are non-silent without breaking those flows.
				const fromPhase = (options?.audit?.fromPhase ?? (await readPersistedPhase(filePath)))?.trim();
				if (
					fromPhase &&
					fromPhase !== toPhase &&
					isKnownWorkflowState(skill, fromPhase) &&
					!isValidTransition(skill, fromPhase, toPhase)
				) {
					await recordInvalidWorkflowTransition({ filePath, skill, fromPhase, toPhase, options });
				}
			}
		}
		await atomicWrite(filePath, jsonText(stamped));
		await maybeAudit(filePath, options);
		return filePath;
	};
	// Serialize with every other writer of the same state path. Without this, a
	// revision-preserving envelope write (seed/spec persistence) can interleave
	// inside a staged apply's check-then-write window and be silently overwritten
	// (#3387 architect finding 1). Callers already inside `withWorkflowStateLock`
	// for this path pass `lockHeld: true`.
	return options?.lockHeld ? write() : lockResolvedWorkflowTarget(filePath, write, options?.lock);
}

export async function writeTextAtomic(targetPath: string, text: string, options?: StateWriterOptions): Promise<string> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	await atomicWrite(filePath, text);
	await maybeAudit(filePath, options);
	return filePath;
}

/**
 * Serialize a read-modify-write (or any multi-step mutation) against concurrent
 * writers of the same `.gjc/**` target. Uses the cross-process directory lock
 * from `withFileLock`, keyed on the resolved file path, so separate CLI/agent
 * processes (e.g. team-mode workers) cannot interleave one writer's read with
 * another writer's write and silently drop the first mutation (issue #646).
 *
 * The lock is advisory: it only protects callers that route through it, so every
 * read-modify-write of a given file MUST acquire this lock for the same resolved
 * path. `atomicWrite`'s temp-file + rename crash-atomicity is preserved; this
 * layers concurrency-atomicity on top without weakening it.
 */
export async function withWorkflowStateLock<T>(
	targetPath: string,
	fn: () => Promise<T>,
	options?: StateWriterOptions,
): Promise<T> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	const privateContext = options?.privateDurable ? await preparePrivateDirectory(filePath, options) : undefined;
	try {
		return await lockResolvedWorkflowTarget(filePath, fn, options?.lock);
	} finally {
		if (privateContext) await closePrivatePublicationContext(privateContext);
	}
}

async function lockResolvedWorkflowTarget<T>(
	filePath: string,
	fn: () => Promise<T>,
	lockOptions?: FileLockOptions,
): Promise<T> {
	// `withFileLock` creates the lock dir next to the target with a non-recursive
	// mkdir, so the parent directory must exist before the lock is acquired.
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	return withFileLock(filePath, fn, lockOptions);
}

export async function updateJsonAtomic<T = unknown>(
	targetPath: string,
	mutator: (current: T | undefined) => T | Promise<T>,
	options?: StateWriterOptions,
): Promise<string> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	return lockResolvedWorkflowTarget(
		filePath,
		async () => {
			const current = (await readJsonIfPresent(filePath)) as T | undefined;
			const next = await mutator(current);
			await atomicWrite(filePath, jsonText(withWorkflowReceipt(next, buildReceipt(options))));
			await maybeAudit(filePath, options);
			return filePath;
		},
		options?.lock,
	);
}

async function assertAppendRegularFile(filePath: string): Promise<void> {
	try {
		const stat = await fs.lstat(filePath);
		if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("state append path is not a regular file");
	} catch (error) {
		if (!isErrno(error, "ENOENT")) throw error;
	}
}

/**
 * Append bytes the same way `appendAuditEntry` opens its log: mode 0600, `O_NOFOLLOW`
 * when the path already exists, and `O_EXCL` when it does not. An existing mode 0666
 * file, and any other group or other permission bits, is tightened to 0600 before the write.
 */
async function tightenReadOnlyAppendMode(filePath: string): Promise<void> {
	if (process.platform === "win32") return;
	const noFollow = fsConstants.O_NOFOLLOW ?? 0;
	const initialStat = await fs.lstat(filePath, { bigint: true });
	if (initialStat.isSymbolicLink() || !initialStat.isFile())
		throw new Error("state append path is not a regular file");
	// A duplicate idempotent append must not require a writable file. Owner-only
	// modes such as 0400 stay as they are; only group or other bits are tightened.
	const handle = await fs.open(filePath, fsConstants.O_RDONLY | noFollow);
	try {
		const openedStat = await handle.stat({ bigint: true });
		const pathStat = await fs.lstat(filePath, { bigint: true });
		const sameObject = (left: nodeFs.BigIntStats, right: nodeFs.BigIntStats) =>
			left.dev === right.dev && left.ino === right.ino && left.nlink === right.nlink;
		if (
			openedStat.isSymbolicLink() ||
			!openedStat.isFile() ||
			pathStat.isSymbolicLink() ||
			!pathStat.isFile() ||
			!sameObject(initialStat, openedStat) ||
			!sameObject(openedStat, pathStat)
		)
			throw new Error("state append path identity changed before append");
		if ((Number(openedStat.mode) & 0o077) === 0) return;
		await handle.chmod(0o600);
		const tightened = await handle.stat({ bigint: true });
		if ((Number(tightened.mode) & 0o777) !== 0o600)
			throw new Error("state append path could not be tightened to mode 0600");
	} finally {
		await handle.close();
	}
}

async function appendOwnerOnlyText(filePath: string, text: string): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await assertAppendRegularFile(filePath);
	const noFollow = process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
	let handle: fs.FileHandle | undefined;
	let initialStat: nodeFs.BigIntStats | undefined;
	// O_EXCL matches appendAuditEntry for a missing path. Concurrent appends can
	// create the same file together, so an EEXIST loser retries the existing-file
	// open, which carries O_NOFOLLOW and will not follow a symlink.
	for (let attempt = 0; attempt < 2; attempt++) {
		initialStat = undefined;
		try {
			initialStat = await fs.lstat(filePath, { bigint: true });
			if (initialStat.isSymbolicLink() || !initialStat.isFile())
				throw new Error("state append path is not a regular file");
		} catch (error) {
			if (!isErrno(error, "ENOENT")) throw error;
		}
		const flags = initialStat
			? fsConstants.O_WRONLY | fsConstants.O_APPEND | noFollow
			: fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_EXCL;
		try {
			handle = await fs.open(filePath, flags, 0o600);
			break;
		} catch (error) {
			if (isErrno(error, "ELOOP")) throw new Error("state append path is not a regular file");
			if (initialStat === undefined && isErrno(error, "EEXIST") && attempt === 0) continue;
			throw error;
		}
	}
	if (!handle) throw new Error("state append path identity changed before append");
	try {
		const openedStat = await handle.stat({ bigint: true });
		const pathStat = await fs.lstat(filePath, { bigint: true });
		const sameObject = (left: nodeFs.BigIntStats, right: nodeFs.BigIntStats) =>
			left.dev === right.dev && left.ino === right.ino && left.nlink === right.nlink;
		if (
			openedStat.isSymbolicLink() ||
			!openedStat.isFile() ||
			pathStat.isSymbolicLink() ||
			!pathStat.isFile() ||
			(initialStat !== undefined && !sameObject(initialStat, openedStat)) ||
			!sameObject(openedStat, pathStat)
		)
			throw new Error("state append path identity changed before append");
		if (process.platform !== "win32" && (Number(openedStat.mode) & 0o077) !== 0) {
			await handle.chmod(0o600);
			const tightened = await handle.stat({ bigint: true });
			if ((Number(tightened.mode) & 0o777) !== 0o600)
				throw new Error("state append path could not be tightened to mode 0600");
		}
		await handle.writeFile(text, "utf-8");
	} finally {
		await handle?.close();
	}
}

export async function appendJsonl(targetPath: string, entry: unknown, options?: StateWriterOptions): Promise<string> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	await appendOwnerOnlyText(filePath, `${JSON.stringify(entry)}\n`);
	await maybeAudit(filePath, options);
	return filePath;
}

export interface AppendJsonlIdempotentOptions extends StateWriterOptions {
	/**
	 * Identity key for an entry. Two entries that produce the same non-`undefined`
	 * key are duplicates, so only the first is appended. Return `undefined` to opt a
	 * candidate out of dedup (it is always appended). Use `key` for the common case
	 * where identity reduces to a single string.
	 */
	key?: (entry: unknown) => string | undefined;
	/**
	 * Equivalence predicate: return `true` when `existing` already represents
	 * `candidate`, suppressing the append. Use when identity cannot be reduced to a
	 * single string key. When both `key` and `equals` are supplied, `equals` wins.
	 */
	equals?: (candidate: unknown, existing: unknown) => boolean;
}

export interface AppendJsonlIdempotentResult {
	path: string;
	/** `true` when the entry was written; `false` when an equivalent entry already existed. */
	appended: boolean;
	/** The pre-existing entry that suppressed the append, when `appended` is `false`. */
	duplicate?: unknown;
}

async function readJsonlEntries(filePath: string): Promise<unknown[]> {
	let raw: string;
	try {
		raw = await fs.readFile(filePath, "utf-8");
	} catch (error) {
		if (isErrno(error, "ENOENT")) return [];
		throw error;
	}
	const entries: unknown[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			entries.push(JSON.parse(trimmed));
		} catch {
			// Best-effort: dedup compares parseable rows only. A corrupt line cannot
			// be matched, so it never suppresses a new append.
		}
	}
	return entries;
}

function findJsonlDuplicate(
	existing: readonly unknown[],
	candidate: unknown,
	options: AppendJsonlIdempotentOptions,
): unknown | undefined {
	if (options.equals) {
		const equals = options.equals;
		return existing.find(item => equals(candidate, item));
	}
	const key = options.key;
	if (!key) return undefined;
	const candidateKey = key(candidate);
	if (candidateKey === undefined) return undefined;
	return existing.find(item => key(item) === candidateKey);
}

/**
 * Append `entry` to a JSONL file only when no equivalent entry already exists —
 * the shared idempotent append primitive (issue #660).
 *
 * `appendJsonl` is a pure append with no dedup, so every recurring "duplicate
 * ledger row" bug (#638, #643, #645) had to be patched with bespoke per-call-site
 * guards. This primitive centralizes the read-check-append cycle: a caller
 * declares identity once via `key` or `equals` instead of re-deriving the lookup
 * at each site.
 *
 * The read-then-append is serialized through the same cross-process workflow lock
 * as `updateJsonAtomic`, so two concurrent idempotent appends cannot both observe
 * "no duplicate" and both write (the #646 TOCTOU that a plain `appendJsonl`
 * preceded by a manual existence check is still exposed to).
 *
 * Scope note: this dedups the *append* only. Call sites whose idempotency must
 * also skip a coupled mutation — e.g. the plan/state rewrite in #643/#645 — still
 * need a whole-operation guard; this primitive is the ledger-level half of that.
 */
export async function appendJsonlIdempotent(
	targetPath: string,
	entry: unknown,
	options: AppendJsonlIdempotentOptions,
): Promise<AppendJsonlIdempotentResult> {
	if (!options.key && !options.equals) {
		throw new Error("appendJsonlIdempotent requires a `key` or `equals` option to detect duplicates");
	}
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	return lockResolvedWorkflowTarget(
		filePath,
		async () => {
			await assertAppendRegularFile(filePath);
			const existing = await readJsonlEntries(filePath);
			const duplicate = findJsonlDuplicate(existing, entry, options);
			if (duplicate !== undefined) {
				await tightenReadOnlyAppendMode(filePath);
				return { path: filePath, appended: false, duplicate };
			}
			await appendOwnerOnlyText(filePath, `${JSON.stringify(entry)}\n`);
			await maybeAudit(filePath, options);
			return { path: filePath, appended: true };
		},
		options.lock,
	);
}

export async function appendText(targetPath: string, text: string, options?: StateWriterOptions): Promise<string> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	await appendOwnerOnlyText(filePath, text);
	await maybeAudit(filePath, options);
	return filePath;
}

export async function createJsonNoClobber(
	targetPath: string,
	value: unknown,
	options?: StateWriterOptions,
): Promise<string> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(filePath, "wx");
		await handle.writeFile(jsonText(withWorkflowReceipt(value, buildReceipt(options))), "utf-8");
	} catch (error) {
		if (isErrno(error, "EEXIST")) throw new AlreadyExistsError(filePath);
		throw error;
	} finally {
		await handle?.close();
	}
	await maybeAudit(filePath, options);
	return filePath;
}

export async function deleteIfOwned(
	targetPath: string,
	predicateOrOptions?: ((current: unknown) => boolean | Promise<boolean>) | DeleteIfOwnedOptions,
): Promise<DeleteResult> {
	const options = typeof predicateOrOptions === "function" ? undefined : predicateOrOptions;
	const predicate = typeof predicateOrOptions === "function" ? predicateOrOptions : predicateOrOptions?.predicate;
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	return lockResolvedWorkflowTarget(
		filePath,
		async () => {
			const current = await readJsonIfPresent(filePath);
			if (current === undefined) return { path: filePath, deleted: false };
			if (predicate && !(await predicate(current))) return { path: filePath, deleted: false };
			const deleted = await atomicRemove(filePath);
			if (deleted) await maybeAudit(filePath, options);
			return { path: filePath, deleted };
		},
		options?.lock,
	);
}

export async function removeFileAudited(targetPath: string, options?: StateWriterOptions): Promise<DeleteResult> {
	const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
	const deleted = await atomicRemove(filePath);
	if (deleted) await maybeAudit(filePath, options);
	return { path: filePath, deleted };
}

/**
 * Active entry files under `.gjc/_session-{id}/state/active/<skill>.json` are authoritative. The
 * adjacent `skill-active-state.json` file is only a derived cache rebuilt from
 * those entries, so concurrent snapshot rebuilds can race without losing any
 * writer's per-skill state.
 */
export async function writeActiveEntry(
	cwd: string,
	sessionScope: string | ActiveSessionScope | undefined,
	skill: string,
	entry: SkillActiveEntry,
	options?: StateWriterOptions,
): Promise<GuardedWriteResult> {
	const filePath = activeEntryPath(path.resolve(cwd), sessionScope, skill);
	const result = await writeGuardedResolvedJsonAtomic(
		filePath,
		{ ...entry, skill },
		{
			...options,
			policy: "cache",
			advanceSourceRevision: true,
		},
	);
	invalidateActiveStateCacheForScope(cwd, sessionScope);
	return result;
}

export async function removeActiveEntry(
	cwd: string,
	sessionScope: string | ActiveSessionScope | undefined,
	skill: string,
	options?: StateWriterOptions,
): Promise<DeleteResult> {
	const filePath = activeEntryPath(path.resolve(cwd), sessionScope, skill);
	return lockResolvedWorkflowTarget(
		filePath,
		async () => {
			const current = await readJsonIfPresent(filePath);
			if (current === undefined) return { path: filePath, deleted: false, reason: "absent" };
			const incomingSourceRevision = options?.sourceRevision;
			if (
				!options?.resetSourceRevision &&
				incomingSourceRevision !== undefined &&
				incomingSourceRevision < persistedSourceRevision(current)
			) {
				return { path: filePath, deleted: false, reason: "stale-source" };
			}
			const deleted = await atomicRemove(filePath);
			if (deleted) await maybeAudit(filePath, options);
			if (deleted) invalidateActiveStateCacheForScope(cwd, sessionScope);
			return deleted ? { path: filePath, deleted: true } : { path: filePath, deleted: false, reason: "absent" };
		},
		options?.lock,
	);
}

/**
 * Read every per-skill active entry. Unreadable JSON propagates; a parsed record
 * that is not a skill entry (not an object, or without a `skill`) is skipped, or
 * rejected when `strict` is set so status-bearing readers can tell an existing
 * but unusable authoritative entry apart from a deleted one.
 */
async function readActiveEntriesFromDir(
	cwd: string,
	sessionScope: string | ActiveSessionScope | undefined,
	strict: boolean,
): Promise<SkillActiveEntry[]> {
	const dir = activeStateDir(path.resolve(cwd), sessionScope);
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if (isErrno(error, "ENOENT")) return [];
		throw error;
	}
	const entries: SkillActiveEntry[] = [];
	for (const name of names.sort()) {
		if (!name.endsWith(".json")) continue;
		const filePath = path.join(dir, name);
		const raw = await readJsonIfPresent(filePath);
		if (raw === undefined) continue;
		const skill = isPlainObject(raw) ? safeString(raw.skill).trim() : "";
		if (!skill) {
			if (strict) throw new Error(`active entry at ${sanitizeDisplayLine(filePath)} is not a skill entry record`);
			continue;
		}
		entries.push(raw as SkillActiveEntry);
	}
	return entries;
}

export async function readActiveEntries(
	cwd: string,
	sessionScope?: string | ActiveSessionScope,
): Promise<SkillActiveEntry[]> {
	return readActiveEntriesFromDir(cwd, sessionScope, false);
}

/**
 * Failure-observable counterpart of `readActiveEntries`: an entry file that exists
 * but holds no usable skill entry throws instead of being skipped, so its absence
 * from the result always means the entry does not exist.
 */
export async function readActiveEntriesStrict(
	cwd: string,
	sessionScope?: string | ActiveSessionScope,
): Promise<SkillActiveEntry[]> {
	return readActiveEntriesFromDir(cwd, sessionScope, true);
}

export async function rebuildActiveSnapshot(
	cwd: string,
	sessionScope?: string | ActiveSessionScope,
	options?: StateWriterOptions,
): Promise<string> {
	const resolvedCwd = path.resolve(cwd);
	const snapshotPath = activeSnapshotPath(resolvedCwd, sessionScope);
	const entries = await readActiveEntries(resolvedCwd, sessionScope);
	await writeGuardedResolvedJsonAtomic(snapshotPath, buildActiveSnapshot(entries), {
		...options,
		policy: "cache",
		sourceRevision: Math.max(
			persistedSourceRevision(await readJsonIfPresent(snapshotPath)) + 1,
			...entries.map(entry => persistedSourceRevision(entry)),
		),
	});
	invalidateActiveStateCacheForScope(cwd, sessionScope);
	return snapshotPath;
}

export async function mergeActiveState(
	cwd: string,
	sessionScope: string | ActiveSessionScope | undefined,
	skill: string,
	entry: SkillActiveEntry,
	options?: StateWriterOptions,
): Promise<ActiveEntryWriteResult> {
	const entryWrite = await writeActiveEntry(cwd, sessionScope, skill, entry, options);
	const snapshotPath = await rebuildActiveSnapshot(cwd, sessionScope, options);
	return { entryPath: entryWrite.path, snapshotPath };
}

export async function writeArtifact(
	targetPath: string,
	content: string,
	options?: StateWriterOptions,
): Promise<string> {
	return writeTextAtomic(targetPath, content, {
		...options,
		audit: options?.audit ?? { category: "artifact", verb: "write", owner: "gjc-runtime" },
	});
}

export async function writeReport(targetPath: string, content: string, options?: StateWriterOptions): Promise<string> {
	return writeTextAtomic(targetPath, content, {
		...options,
		audit: options?.audit ?? { category: "report", verb: "write", owner: "gjc-runtime" },
	});
}

export async function writeLogJsonl(targetPath: string, entry: unknown, options?: StateWriterOptions): Promise<string> {
	return appendJsonl(targetPath, entry, {
		...options,
		audit: options?.audit ?? { category: "log", verb: "append", owner: "gjc-runtime" },
	});
}

export async function softDelete(
	targetPath: string,
	meta: Record<string, unknown>,
	options?: StateWriterOptions,
): Promise<string> {
	return updateJsonAtomic<Record<string, unknown>>(
		targetPath,
		current => ({
			...(current && typeof current === "object" && !Array.isArray(current) ? current : {}),
			archived: true,
			active: false,
			tombstone: { ...meta, archived_at: new Date().toISOString() },
		}),
		{
			...options,
			audit: options?.audit ?? { category: "prune", verb: "soft-delete", owner: "gjc-runtime" },
		},
	);
}

export async function hardPruneJson(
	targetPaths: readonly string[],
	selector: HardPruneSelector,
	options?: StateWriterOptions,
): Promise<string[]> {
	const targets: GenericHardPruneTarget[] = targetPaths.map(targetPath => ({ path: targetPath, category: "prune" }));
	return hardPrune(
		targets,
		async context => {
			const value = await context.readJson();
			return selector({ path: context.path, value });
		},
		options,
	);
}

export async function hardPrune(
	targets: readonly GenericHardPruneTarget[],
	selector: GenericHardPruneSelector,
	options?: StateWriterOptions,
): Promise<string[]> {
	const cwd = cwdForOptions(options);
	const removed: string[] = [];
	for (const target of targets) {
		const filePath = resolveGjcTarget(target.path, cwd);
		let stat: Stats;
		try {
			stat = await fs.stat(filePath);
		} catch (error) {
			if (isErrno(error, "ENOENT")) continue;
			throw error;
		}
		const shouldRemove = await selector({
			path: filePath,
			category: target.category,
			stat,
			readJson: async () => JSON.parse(await fs.readFile(filePath, "utf-8")),
		});
		if (!shouldRemove) continue;
		const deleted = await atomicRemove(filePath);
		if (deleted) removed.push(filePath);
	}
	if (options?.audit && removed.length > 0) {
		const audit = options.audit;
		await appendAuditEntry(path.resolve(audit.cwd ?? options.cwd ?? process.cwd()), audit.sessionId ?? "", {
			ts: new Date().toISOString(),
			skill: audit.skill,
			category: audit.category,
			verb: audit.verb,
			owner: audit.owner,
			mutation_id: audit.mutationId ?? randomUUID(),
			from_phase: audit.fromPhase,
			to_phase: audit.toPhase,
			forced: audit.forced ?? false,
			paths: removed,
		});
	}
	return removed;
}

export async function forceOverwrite(
	targetPath: string,
	rawValue: unknown,
	options?: ForceOverwriteOptions,
): Promise<string> {
	const auditOptions = {
		...options,
		audit: options?.audit ?? { category: "force", verb: "force-overwrite", owner: "gjc-state-cli", forced: true },
	};
	if (options?.raw === true) {
		const filePath = resolveGjcTarget(targetPath, cwdForOptions(options));
		await atomicWrite(filePath, jsonText(rawValue));
		await maybeAudit(filePath, auditOptions);
		return filePath;
	}
	return writeJsonAtomic(
		targetPath,
		{
			forced: true,
			forced_at: new Date().toISOString(),
			value: rawValue,
		},
		auditOptions,
	);
}

export async function appendAuditEntry(
	cwd: string,
	sessionIdOrEntry: string | AuditEntry,
	maybeEntry?: AuditEntry,
	options: { lockHeld?: boolean; beforeAppend?: (offset: number) => Promise<unknown> } = {},
): Promise<string> {
	const sessionId =
		typeof sessionIdOrEntry === "string"
			? sessionIdOrEntry.trim()
			: safeString((sessionIdOrEntry as AuditEntry & { session_id?: unknown }).session_id).trim();
	if (!sessionId) throw new Error("a non-empty GJC session id is required (appendAuditEntry)");
	const entry = typeof sessionIdOrEntry === "string" ? maybeEntry : sessionIdOrEntry;
	if (!entry) throw new Error("audit entry is required");
	const filePath = resolveGjcTarget(layoutAuditPath(cwd, sessionId), cwd);
	const append = async () => {
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		let initialStat: nodeFs.BigIntStats | undefined;
		try {
			initialStat = await fs.lstat(filePath, { bigint: true });
			if (initialStat.isSymbolicLink() || !initialStat.isFile()) throw new Error("audit path is not a regular file");
		} catch (error) {
			if (!isErrno(error, "ENOENT")) throw error;
		}
		const flags = initialStat
			? fsConstants.O_WRONLY |
				fsConstants.O_APPEND |
				(process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0))
			: fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_EXCL;
		let handle: fs.FileHandle | undefined;
		try {
			handle = await fs.open(filePath, flags, 0o600);
			const openedStat = await handle.stat({ bigint: true });
			const pathStat = await fs.lstat(filePath, { bigint: true });
			const sameObject = (left: nodeFs.BigIntStats, right: nodeFs.BigIntStats) =>
				left.dev === right.dev && left.ino === right.ino && left.nlink === right.nlink;
			if (
				openedStat.isSymbolicLink() ||
				!openedStat.isFile() ||
				pathStat.isSymbolicLink() ||
				!pathStat.isFile() ||
				(initialStat !== undefined && !sameObject(initialStat, openedStat)) ||
				!sameObject(openedStat, pathStat)
			)
				throw new Error("audit path identity changed before append");
			if (openedStat.size > BigInt(Number.MAX_SAFE_INTEGER))
				throw new Error("audit path is too large to append safely");
			await options.beforeAppend?.(Number(openedStat.size));
			await handle.writeFile(`${JSON.stringify(entry)}\n`, "utf-8");
			await handle.sync();
			const afterPathStat = await fs.lstat(filePath, { bigint: true });
			if (afterPathStat.isSymbolicLink() || !sameObject(openedStat, afterPathStat))
				throw new Error("audit path identity changed during append");
		} finally {
			await handle?.close();
		}
	};
	if (options.lockHeld) await append();
	else await withWorkflowStateLock(filePath, append, { cwd });
	return filePath;
}

function transactionJournalPath(cwd: string, sessionId: string, mutationId: string): string {
	return layoutTransactionJournalPath(path.resolve(cwd), sessionId, mutationId);
}

export async function readWorkflowTransactionJournal(
	cwd: string,
	sessionId: string,
	mutationId: string,
): Promise<WorkflowTransactionJournal | undefined> {
	return (await readJsonIfPresent(transactionJournalPath(cwd, sessionId, mutationId))) as
		| WorkflowTransactionJournal
		| undefined;
}

export async function beginWorkflowTransactionJournal(input: {
	cwd: string;
	sessionId: string;
	mutationId: string;
	caller?: CanonicalGjcWorkflowSkill;
	callee?: CanonicalGjcWorkflowSkill;
	paths: string[];
}): Promise<string> {
	const now = new Date().toISOString();
	const journal: WorkflowTransactionJournal = {
		version: 1,
		mutation_id: input.mutationId,
		status: "pending",
		created_at: now,
		updated_at: now,
		caller: input.caller,
		callee: input.callee,
		paths: input.paths,
		steps: [],
	};
	try {
		return await createJsonNoClobber(transactionJournalPath(input.cwd, input.sessionId, input.mutationId), journal, {
			cwd: input.cwd,
		});
	} catch (error) {
		if (error instanceof AlreadyExistsError) return error.path;
		throw error;
	}
}

export async function updateWorkflowTransactionJournal(
	cwd: string,
	sessionId: string,
	mutationId: string,
	patch: Partial<WorkflowTransactionJournal>,
): Promise<string> {
	const filePath = transactionJournalPath(cwd, sessionId, mutationId);
	const current = ((await readJsonIfPresent(filePath)) ?? {}) as WorkflowTransactionJournal;
	const next = { ...current, ...patch, updated_at: new Date().toISOString() } as WorkflowTransactionJournal;
	await atomicWrite(filePath, jsonText(next));
	return filePath;
}

export async function completeWorkflowTransactionJournal(
	cwd: string,
	sessionId: string,
	mutationId: string,
): Promise<void> {
	await updateWorkflowTransactionJournal(cwd, sessionId, mutationId, { status: "committed" });
	await atomicRemove(transactionJournalPath(cwd, sessionId, mutationId)).catch(() => false);
}
