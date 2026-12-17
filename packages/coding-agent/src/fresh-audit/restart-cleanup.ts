/**
 * Crash-safe retirement of the workflows a `restart from audit` supersedes.
 *
 * Before it commits the successor's seed, a restart writes a cleanup intent
 * into the previous session's workflow state directory, in a file of its own
 * named by the restart's seed id, and a pointer to it into the successor's.
 * Overlapping restarts from one session (two processes, or a reopened source
 * while an earlier restart is still pending) therefore never replace or
 * withdraw each other's intent. The intent takes effect only once the trusted
 * profile publishes the seed receipt, so a crash before that leaves the previous
 * session's workflows open, as an interrupted restart must. After that point
 * whichever of the two sessions is opened next finishes the clears and records
 * completion in the intent; clearing is idempotent, so a crash between or
 * inside clears is finished the same way.
 *
 * Missing proof may mean a crashed writer, a concurrent publication, or
 * a different profile. Keep such intents inert rather than guessing.
 * The previous session prunes an intent only with trusted proof of its exact settlement.
 */
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import { modeStatePath, sessionStateDir } from "../gjc-runtime/session-layout";
import {
	ABSENT_MODE_STATE_DIGEST,
	modeStateDigest,
	ralplanClearSourceDigest,
	runNativeStateCommand,
	STATE_CLEAR_PRECONDITION_FAILED_STATUS,
	ULTRAGOAL_PLAN_RECONCILE_COMMAND,
	ultragoalProjectionDigest,
} from "../gjc-runtime/state-runtime";
import {
	persistedStateRevision,
	readActiveEntriesStrict,
	readExistingStateForMutation,
	removeFileAudited,
	withWorkflowStateLock,
	workflowEnvelopeChecksumStatus,
	writeGuardedJsonAtomic,
} from "../gjc-runtime/state-writer";
import {
	getUltragoalPaths,
	getUltragoalRunCompletionState,
	readUltragoalPlan,
	retireUltragoalPlan,
	withExistingUltragoalPlanOwnership,
} from "../gjc-runtime/ultragoal-runtime";
import { hasUltragoalSuccessionFenceUnderPlanOwnership } from "../gjc-runtime/ultragoal-succession";
import { canonicalJson } from "../sdk/broker/canonical-json";
import { buildStoredSessionEntries } from "../sdk/session-readonly/format";
import { captureManagedFileNoFollowBounded } from "../sdk/session-readonly/inspection";
import { FileSessionReader } from "../sdk/session-readonly/storage";
import type { FileEntry, SessionEntry, SessionPatchRecord } from "../session/session-manager";
import {
	getSkillActiveStatePaths,
	listActiveSkills,
	readVisibleSkillActiveStateWithStatus,
	type SkillActiveEntry,
} from "../skill-state/active-state";
import {
	committedRestartCleanup,
	hasRestartWarningReceipt,
	recordRestartCleanupSettlement,
	relocateRestartSeedProvenance,
} from "./seed-provenance";
import { type FreshAuditTransitionIdentity, matchesFreshAuditTransitionIdentity } from "./seed-transition";

/** Workflows whose live run or ledger would be stacked by a restart. */
const SUPERSEDED_ON_RESTART = ["ralplan", "ultragoal"] as const;
type SupersededSkill = (typeof SUPERSEDED_ON_RESTART)[number];

export interface SupersededWorkflow {
	skill: SupersededSkill;
	phase?: string;
	sessionId: string;
	reason: string;
}

/** A live run that could not be closed or confirmed closed; it may stay open in the previous session. */
export interface SupersedeFailure {
	skill: SupersededSkill;
	phase?: string;
	sessionId: string;
	error: string;
	/** `close`: a live run's clear failed. `unconfirmed`: state could not rule a run out. */
	kind: "close" | "unconfirmed";
	/** Activation stamp of the superseded run, when its identity was captured. */
	activatedAt?: string;
	/** Mode-state digest of the superseded run, when its identity was captured. */
	stateSha256?: string;
}

/** Identity that binds manual clear advice to a captured run, when both parts were captured. */
function runIdentity(
	target: SupersedeTarget | undefined,
	activatedAt = target?.activatedAt,
): Pick<SupersedeFailure, "activatedAt" | "stateSha256"> {
	if (!activatedAt || !target?.stateSha256) return {};
	return { activatedAt, stateSha256: target.stateSha256 };
}

/**
 * A run a restart supersedes, identified by its active entry's `activated_at`
 * stamp and the digest of its mode state file. A replacement or advancement
 * that changes the mode state no longer matches. For Ralplan the projection
 * and mode state must also name the same generation before a projection can
 * be captured or a changed activation stamp can be followed.
 */
export interface SupersedeTarget {
	skill: SupersededSkill;
	activatedAt?: string;
	/** `modeStateDigest` of the run's mode state when the restart began. */
	stateSha256?: string;
	/** Generation independently carried by the Ralplan projection and its source mode state. */
	ralplanGeneration?: string;
	/** Digest of the authoritative ultragoal goals.json, when present. */
	planSha256?: string;
	/** Exact Ultragoal projection identity, or null when capture proved it was absent. */
	ultragoalProjectionSha256?: string | null;
	/**
	 * A run known only from its mode state or ultragoal plan. An entry published
	 * later over the same mode state digest binds it like a projected target.
	 */
	unprojected?: true;
}

/**
 * Runs a restart supersedes. `unknown` when the workflow state could not be
 * read as the restart began: nothing is closed then, because a run seen later
 * cannot be told apart from one started after the restart.
 */
export type SupersedeTargets = readonly SupersedeTarget[] | "unknown";

export interface SupersedeOutcome {
	superseded: SupersededWorkflow[];
	failed: SupersedeFailure[];
}

/** Warning shown in a reopened session whose recovered cleanup left a superseded run open or unconfirmed. */
export const FRESH_AUDIT_RESTART_RECOVERY_WARNING_MESSAGE_TYPE = "fresh-audit-restart-recovery-warning";

/**
 * Directory, in a source session's workflow state, holding one intent file per
 * restart from it (named by the restart's seed id), so overlapping restarts
 * from the same source never replace or remove each other's intent.
 */
const INTENT_DIR = "fresh-audit-restart-cleanup";
const POINTER_FILE = "fresh-audit-restart-source.json";
const MAX_INTENT_BYTES = 64 * 1024;
const MAX_POINTER_BYTES = 4 * 1024;
const MAX_INTENT_SCAN_BYTES = 1024 * 1024;
const MAX_INTENT_FILES = 64;
const MAX_INTENT_DIR_ENTRIES = 256;
/** Seed ids are UUIDs ({@link newRestartSeedId}); anything else is never a file name here. */
const SEED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Cleanup a restart owes the session it replaced; stored in that session's
 * workflow state directory, one file per restart (keyed by `seedId`).
 */
export interface FreshAuditRestartCleanupIntent {
	version: 1;
	kind: "fresh_audit_restart_cleanup";
	sourceSessionId: string;
	sourceArtifact: string;
	successorSessionId: string;
	/** `seedId` of the restart's seed; only a seed carrying it commits the intent. */
	seedId: string;
	createdAt: string;
	/** Runs live when the restart began; recovery closes only these. */
	runs: SupersedeTarget[] | "unknown";
	status: "pending" | "complete";
	completedAt?: string;
	/** Session that finished the cleanup: the successor during the restart, or whichever reopened first. */
	completedBy?: string;
	outcome?: SupersedeOutcome;
	/** Latest attempt that left a run open; the intent stays pending so a later reopen retries. */
	lastAttempt?: { at: string; by: string; outcome: SupersedeOutcome };
}

/**
 * Stored in the successor's workflow state directory so reopening it also
 * finds the intent. A successor is created by exactly one restart, so it
 * holds one pointer, naming that restart's intent by `seedId`.
 */
interface FreshAuditRestartSourcePointer {
	version: 1;
	kind: "fresh_audit_restart_source";
	sourceSessionId: string;
	successorSessionId: string;
	seedId: string;
	/** Workspace holding the source intent; preserved when the successor moves. */
	sourceCwd: string;
}

export type FreshAuditRestartCleanupRecovery =
	| { status: "completed" | "retry_pending"; intent: FreshAuditRestartCleanupIntent; outcome: SupersedeOutcome }
	/** The seed is not on disk yet; the intent stays pending and closes nothing. */
	| { status: "uncommitted"; intent: FreshAuditRestartCleanupIntent }
	/**
	 * One intent (or its file, named by `location`) could not be read or
	 * recovered; it is left as it was, and the other intents were recovered.
	 */
	| { status: "failed"; location: string; error: string };

/** Directory holding the cleanup intents of every restart from `sessionId`. */
export function restartCleanupIntentDir(cwd: string, sessionId: string): string {
	return path.join(sessionStateDir(path.resolve(cwd), sessionId), INTENT_DIR);
}

/** The cleanup intent of the restart `seedId` from `sessionId`. */
export function restartCleanupIntentPath(cwd: string, sessionId: string, seedId: string): string {
	if (!SEED_ID.test(seedId)) throw new Error(`restart seed id ${JSON.stringify(seedId)} is malformed`);
	return path.join(restartCleanupIntentDir(cwd, sessionId), `${seedId}.json`);
}

function restartSourcePointerPath(cwd: string, sessionId: string): string {
	return path.join(sessionStateDir(path.resolve(cwd), sessionId), POINTER_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

function isDateString(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isSupersededSkill(value: unknown): value is SupersededSkill {
	return value === "ralplan" || value === "ultragoal";
}

function isSupersedeTarget(value: unknown): value is SupersedeTarget {
	return (
		isRecord(value) &&
		isSupersededSkill(value.skill) &&
		(value.activatedAt === undefined || isNonEmptyString(value.activatedAt)) &&
		(value.stateSha256 === undefined ||
			value.stateSha256 === ABSENT_MODE_STATE_DIGEST ||
			(typeof value.stateSha256 === "string" && /^[a-f0-9]{64}$/.test(value.stateSha256))) &&
		(value.ralplanGeneration === undefined ||
			(value.skill === "ralplan" && isNonEmptyString(value.ralplanGeneration))) &&
		(value.planSha256 === undefined ||
			(value.skill === "ultragoal" &&
				typeof value.planSha256 === "string" &&
				/^[a-f0-9]{64}$/.test(value.planSha256))) &&
		(value.ultragoalProjectionSha256 === undefined ||
			(value.skill === "ultragoal" &&
				(value.ultragoalProjectionSha256 === null ||
					(typeof value.ultragoalProjectionSha256 === "string" &&
						/^[a-f0-9]{64}$/.test(value.ultragoalProjectionSha256))))) &&
		(value.unprojected === undefined || value.unprojected === true)
	);
}

function isSupersedeOutcome(value: unknown, sourceSessionId: string): value is SupersedeOutcome {
	const isRun = (run: unknown): run is Record<string, unknown> =>
		isRecord(run) &&
		isSupersededSkill(run.skill) &&
		run.sessionId === sourceSessionId &&
		(run.phase === undefined || typeof run.phase === "string");
	return (
		isRecord(value) &&
		Array.isArray(value.superseded) &&
		value.superseded.every(run => isRun(run) && typeof run.reason === "string") &&
		Array.isArray(value.failed) &&
		value.failed.every(
			run => isRun(run) && typeof run.error === "string" && (run.kind === "close" || run.kind === "unconfirmed"),
		)
	);
}

function hasRetryableFailures(outcome: SupersedeOutcome): boolean {
	return outcome.failed.some(failure => failure.kind === "close");
}

function hasCoherentCleanupBookkeeping(raw: Record<string, unknown>, sourceSessionId: string): boolean {
	const { status, completedAt, completedBy, outcome, lastAttempt } = raw;
	const revision = persistedStateRevision(raw);
	if (!Number.isSafeInteger(revision) || revision < 1) return false;
	if (status === "complete") {
		// The first durable revision is always pending. Later revisions still need settlement proof.
		return (
			revision > 1 &&
			isDateString(completedAt) &&
			(completedBy === sourceSessionId || completedBy === raw.successorSessionId) &&
			isSupersedeOutcome(outcome, sourceSessionId) &&
			!hasRetryableFailures(outcome) &&
			lastAttempt === undefined
		);
	}
	return (
		status === "pending" &&
		completedAt === undefined &&
		completedBy === undefined &&
		outcome === undefined &&
		(lastAttempt === undefined ||
			(isRecord(lastAttempt) &&
				isDateString(lastAttempt.at) &&
				isNonEmptyString(lastAttempt.by) &&
				isSupersedeOutcome(lastAttempt.outcome, sourceSessionId)))
	);
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Anchor recovery below the supplied cwd, allowing aliases in the cwd itself. */
function readCleanupDirectoryChain(cwd: string, dir: string): nodeFs.BigIntStats[] {
	const chain: nodeFs.BigIntStats[] = [];
	let current = path.resolve(cwd);
	for (const component of path.relative(current, dir).split(path.sep)) {
		current = path.join(current, component);
		const stat = nodeFs.lstatSync(current, { bigint: true });
		if (!stat.isDirectory()) throw new Error(`restart cleanup path at ${current} is not a regular directory`);
		chain.push(stat);
	}
	return chain;
}

function assertCleanupDirectoryChain(cwd: string, dir: string, before: nodeFs.BigIntStats[]): void {
	const after = readCleanupDirectoryChain(cwd, dir);
	if (after.some((stat, index) => stat.dev !== before[index].dev || stat.ino !== before[index].ino)) {
		throw new Error(`restart cleanup directory at ${dir} changed during read`);
	}
}

function readCleanupBytes(
	cwd: string,
	filePath: string,
	limit: number,
	admitSize?: (size: number) => void,
): Buffer | undefined {
	const dir = path.dirname(filePath);
	let before: nodeFs.BigIntStats[];
	let bytes: Buffer;
	try {
		before = readCleanupDirectoryChain(cwd, dir);
		if (!nodeFs.lstatSync(filePath).isFile())
			throw new Error(`restart cleanup file at ${filePath} is not a regular file`);
		// This checks the opened descriptor and admits its size before reading or allocating any bytes.
		bytes = captureManagedFileNoFollowBounded(filePath, limit, admitSize).bytes;
	} catch (error) {
		if (isMissing(error)) return undefined;
		if (error instanceof Error && error.message === "artifact_capacity_exceeded") {
			throw new Error(`restart cleanup file at ${filePath} exceeds the ${limit}-byte limit`);
		}
		throw error;
	}
	assertCleanupDirectoryChain(cwd, dir, before);
	return bytes;
}

function parseCleanupJson(bytes: Buffer, filePath: string): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new Error(`restart cleanup JSON at ${filePath} is malformed`);
	}
}

/**
 * Read the intent of the restart `seedId` from `sessionId`; a malformed
 * intent, or one recorded for another restart, is an error, never treated as
 * absent.
 */
export async function readRestartCleanupIntent(
	cwd: string,
	sessionId: string,
	seedId: string,
): Promise<FreshAuditRestartCleanupIntent | undefined> {
	const filePath = restartCleanupIntentPath(cwd, sessionId, seedId);
	const bytes = readCleanupBytes(cwd, filePath, MAX_INTENT_BYTES);
	if (bytes) return parseRestartCleanupIntent(bytes, filePath, sessionId, seedId);
}

function parseRestartCleanupIntent(
	bytes: Buffer,
	filePath: string,
	sessionId: string,
	seedId: string,
): FreshAuditRestartCleanupIntent {
	const raw = parseCleanupJson(bytes, filePath);
	if (
		!isRecord(raw) ||
		raw.version !== 1 ||
		raw.kind !== "fresh_audit_restart_cleanup" ||
		raw.sourceSessionId !== sessionId ||
		!isNonEmptyString(raw.sourceArtifact) ||
		!isNonEmptyString(raw.successorSessionId) ||
		raw.successorSessionId === sessionId ||
		raw.seedId !== seedId ||
		!isDateString(raw.createdAt) ||
		(raw.runs !== "unknown" && !(Array.isArray(raw.runs) && raw.runs.every(isSupersedeTarget))) ||
		!hasCoherentCleanupBookkeeping(raw, sessionId)
	) {
		throw new Error(`restart cleanup intent at ${filePath} is malformed`);
	}
	return raw as unknown as FreshAuditRestartCleanupIntent;
}

async function listRestartCleanupIntentNames(cwd: string, dir: string): Promise<string[]> {
	let before: nodeFs.BigIntStats[];
	let directory: nodeFs.Dir;
	try {
		before = readCleanupDirectoryChain(cwd, dir);
		directory = await fs.opendir(dir, { bufferSize: 16 });
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
	const names: string[] = [];
	let entries = 0;
	try {
		for (let entry = await directory.read(); entry; entry = await directory.read()) {
			if (++entries > MAX_INTENT_DIR_ENTRIES) throw new Error("restart cleanup directory entry limit exceeded");
			// The atomic writer's temporary files also occupy directory entries but are not intents.
			if (!entry.name.endsWith(".json")) continue;
			if (names.length === MAX_INTENT_FILES) throw new Error("restart cleanup intent file count limit exceeded");
			names.push(entry.name);
		}
	} finally {
		await directory.close();
	}
	assertCleanupDirectoryChain(cwd, dir, before);
	return names;
}

class RestartCleanupScanLimitError extends Error {}

/**
 * Every restart cleanup intent stored for `sessionId`, oldest first, each read
 * on its own: a file that cannot be read or is malformed is reported in
 * `failed` (never treated as absent) without hiding the others.
 */
async function readRestartCleanupIntentsIsolated(
	cwd: string,
	sessionId: string,
): Promise<{ intents: FreshAuditRestartCleanupIntent[]; failed: Array<{ location: string; error: string }> }> {
	const dir = restartCleanupIntentDir(cwd, sessionId);
	const names = await listRestartCleanupIntentNames(cwd, dir);
	const failed: Array<{ location: string; error: string }> = [];
	const captured: Array<{ location: string; seedId: string; bytes: Buffer }> = [];
	let totalBytes = 0;
	for (const name of names) {
		const location = path.join(dir, name);
		const seedId = name.slice(0, -".json".length);
		try {
			if (!SEED_ID.test(seedId)) throw new Error(`restart cleanup intent at ${location} is malformed`);
			const bytes = readCleanupBytes(cwd, location, MAX_INTENT_BYTES, size => {
				if (totalBytes + size > MAX_INTENT_SCAN_BYTES)
					throw new RestartCleanupScanLimitError("restart cleanup intent scan byte limit exceeded");
				totalBytes += size;
			});
			if (bytes) captured.push({ location, seedId, bytes });
		} catch (error) {
			if (error instanceof RestartCleanupScanLimitError) throw error;
			failed.push({ location, error: error instanceof Error ? error.message : String(error) });
		}
	}
	// Do not parse or recover an arbitrary subset if the directory exceeds a scan-wide limit.
	const intents: FreshAuditRestartCleanupIntent[] = [];
	for (const { location, seedId, bytes } of captured) {
		try {
			intents.push(parseRestartCleanupIntent(bytes, location, sessionId, seedId));
		} catch (error) {
			failed.push({ location, error: error instanceof Error ? error.message : String(error) });
		}
	}
	intents.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.seedId.localeCompare(b.seedId));
	return { intents, failed };
}

/** Every restart cleanup intent stored for `sessionId`, oldest first; a malformed one is an error. */
export async function readRestartCleanupIntents(
	cwd: string,
	sessionId: string,
): Promise<FreshAuditRestartCleanupIntent[]> {
	const { intents, failed } = await readRestartCleanupIntentsIsolated(cwd, sessionId);
	if (failed.length > 0) throw new Error(failed[0].error);
	return intents;
}

async function readSourcePointer(cwd: string, sessionId: string): Promise<FreshAuditRestartSourcePointer | undefined> {
	const filePath = restartSourcePointerPath(cwd, sessionId);
	const bytes = readCleanupBytes(cwd, filePath, MAX_POINTER_BYTES);
	if (bytes === undefined) return undefined;
	const raw = parseCleanupJson(bytes, filePath);
	if (
		!isRecord(raw) ||
		raw.version !== 1 ||
		raw.kind !== "fresh_audit_restart_source" ||
		!isNonEmptyString(raw.sourceSessionId) ||
		raw.sourceSessionId === sessionId ||
		raw.successorSessionId !== sessionId ||
		typeof raw.seedId !== "string" ||
		!SEED_ID.test(raw.seedId) ||
		!isNonEmptyString(raw.sourceCwd) ||
		!path.isAbsolute(raw.sourceCwd)
	) {
		throw new Error(`restart source pointer at ${filePath} is malformed`);
	}
	return raw as unknown as FreshAuditRestartSourcePointer;
}

const writerOptions = (cwd: string, sessionId: string, verb: string, revisionReadLimit: number) => ({
	cwd,
	revisionReadLimit,
	policy: "source" as const,
	durableSource: true as const,
	expectedRevision: 0,
	audit: { category: "state" as const, verb, owner: "gjc-runtime" as const, sessionId },
});

function assertCleanupWriteSize(
	record: FreshAuditRestartCleanupIntent | FreshAuditRestartSourcePointer,
	revision: number,
	limit: number,
): void {
	// The guarded source writer adds only the revision, pretty-prints, and ends with a newline.
	if (Buffer.byteLength(`${JSON.stringify({ ...record, state_revision: revision }, null, 2)}\n`) > limit) {
		throw new Error(`restart cleanup ${record.kind} exceeds the ${limit}-byte limit`);
	}
}

async function removeIfPresent(cwd: string, filePath: string, sessionId: string): Promise<void> {
	await removeFileAudited(filePath, {
		cwd,
		audit: { category: "prune", verb: "remove", owner: "gjc-runtime", sessionId },
	});
}

async function removeSettledRestartPointer(
	cwd: string,
	intent: FreshAuditRestartCleanupIntent,
	assertCurrent?: () => void,
): Promise<void> {
	const { sourceSessionId, successorSessionId, seedId } = intent;
	const pointer = await readSourcePointer(cwd, successorSessionId);
	if (pointer?.sourceSessionId !== sourceSessionId || pointer.seedId !== seedId) return;
	assertCurrent?.();
	await removeIfPresent(cwd, restartSourcePointerPath(cwd, successorSessionId), successorSessionId);
}

/** Include a Ralplan entry hidden by Ultragoal in the ranked pipeline view. */
async function listRetirementEntries(cwd: string, sessionId: string, visible: SkillActiveEntry[]) {
	if (!visible.some(entry => entry.skill === "ultragoal")) return visible;
	const entries = await readActiveEntriesStrict(cwd, { sessionId });
	const ralplan = entries.find(entry => entry.skill === "ralplan" && entry.active !== false);
	// Native clear still checks visibility under the mode lock. Attempt the
	// visible Ultragoal first, so its clear can expose the captured Ralplan.
	return ralplan ? [...visible, ralplan] : visible;
}

/**
 * Close the `targets` runs of `sessionId` that are still live through the
 * workflow state runtime (`gjc state <skill> clear`). Every target is
 * attempted; runs that cannot be closed are reported instead of aborting the
 * rest. State that cannot be read is reported as a failure, never treated as
 * absent. A run whose mode state already records the clear but whose active
 * entry was never retired (an interrupted clear) is finished with `--force`.
 * A live run that is not a target is left open and reported, and with
 * `unknown` targets nothing is closed.
 */
export async function supersedeActiveWorkflows(
	cwd: string,
	sessionId: string,
	sourceArtifact: string,
	targets: SupersedeTargets,
): Promise<SupersedeOutcome> {
	const outcome: SupersedeOutcome = { superseded: [], failed: [] };
	const planTarget = targets === "unknown" ? undefined : targets.find(target => target.planSha256);
	const unresolvedSkills = new Set<string>();
	const capturedTarget = (skill: SupersededSkill): SupersedeTarget | undefined =>
		targets === "unknown"
			? undefined
			: targets.find(target => target.skill === skill && target.activatedAt && target.stateSha256);
	const reportUnconfirmed = (skills: readonly SupersededSkill[], error: string, readFailed = false) => {
		for (const skill of skills) {
			// A failed observation cannot settle a clear that still has exact capture proof.
			const retry =
				readFailed &&
				targets !== "unknown" &&
				targets.some(
					target =>
						target.skill === skill &&
						target.stateSha256 &&
						(skill === "ralplan" ? target.ralplanGeneration : target.planSha256 || target.activatedAt),
				);
			outcome.failed.push({
				skill,
				sessionId,
				error,
				kind: retry ? "close" : "unconfirmed",
				...runIdentity(capturedTarget(skill)),
			});
		}
	};
	let live: SkillActiveEntry[] = [];
	try {
		const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
		live = await listRetirementEntries(cwd, sessionId, listActiveSkills(read.state));
		const observed = new Set(live.map(entry => entry.skill));
		const unconfirmed = SUPERSEDED_ON_RESTART.filter(skill => !observed.has(skill));
		const snapshot = getSkillActiveStatePaths(cwd, sessionId).sessionPath;
		if (read.status === "failed") {
			// Unreadable state cannot name its runs; report it against every workflow it may hold.
			reportUnconfirmed(SUPERSEDED_ON_RESTART, `workflow state at ${snapshot} is unreadable`, true);
		} else if (read.status === "recovered") {
			reportUnconfirmed(
				unconfirmed,
				`workflow snapshot at ${snapshot} is unreadable; a legacy run recorded only there cannot be ruled out`,
				true,
			);
		} else if (read.status === "unresolved") {
			for (const skill of read.unresolvedSkills ?? []) unresolvedSkills.add(skill);
			reportUnconfirmed(
				SUPERSEDED_ON_RESTART.filter(skill => unresolvedSkills.has(skill)),
				`workflow snapshot at ${snapshot} lists active rows without per-skill entries; they may be legacy runs`,
			);
		}
	} catch (error) {
		reportUnconfirmed(SUPERSEDED_ON_RESTART, error instanceof Error ? error.message : String(error), true);
	}
	for (const entry of live) {
		if (!(SUPERSEDED_ON_RESTART as readonly string[]).includes(entry.skill)) continue;
		const skill = entry.skill as SupersededSkill;
		if (targets === "unknown") {
			outcome.failed.push({
				skill,
				...(entry.phase ? { phase: entry.phase } : {}),
				sessionId,
				error: "the workflow state was unreadable when the restart began, so its runs could not be identified and this run was left open; close it if it is the superseded run",
				kind: "unconfirmed",
			});
			continue;
		}
		const phase = entry.phase ? { phase: entry.phase } : {};
		const reportReadFailure = (
			cause: unknown,
			identity: Pick<SupersedeFailure, "activatedAt" | "stateSha256"> = {},
		) => {
			const error = cause instanceof Error ? cause.message : String(cause);
			outcome.failed.push({ skill, ...phase, sessionId, error, kind: "close", ...identity });
		};
		let target = targets.find(target => target.skill === skill && target.activatedAt === entry.activated_at);
		if (!target) {
			try {
				target = await sameGenerationTarget(cwd, sessionId, skill, entry.activated_at, targets);
			} catch (cause) {
				reportReadFailure(cause);
				continue;
			}
		}
		if (!target) {
			if (targets.some(target => target.skill === skill)) {
				outcome.failed.push({
					skill,
					...phase,
					sessionId,
					error: "the run was written after the restart, so it was left open; close it if it is the superseded run",
					kind: "unconfirmed",
					...runIdentity(capturedTarget(skill)),
				});
			}
			continue;
		}
		if (
			!entry.activated_at ||
			!target.stateSha256 ||
			(skill === "ralplan" && (!target.ralplanGeneration || target.ralplanGeneration !== entry.ralplan_generation))
		) {
			// An old intent without a Ralplan generation must not adopt a newer projection.
			outcome.failed.push({
				skill,
				...phase,
				sessionId,
				error: entry.activated_at
					? "the run's mode state could not be confirmed to match its active entry when the restart began, so it was left open; close it if it is the superseded run"
					: "the run has no activation timestamp, so it cannot be told apart from a later run and was left open; close it if it is the superseded run",
				kind: "unconfirmed",
				...runIdentity(target),
			});
			continue;
		}
		let activatedAt = entry.activated_at;
		const identity = () => runIdentity(target, activatedAt);
		let { error, changed, successionFenced } = await clearRun(cwd, sessionId, activatedAt, target);
		try {
			for (let attempt = 0; changed && changed !== "plan"; attempt++) {
				// The native precondition status can also mean an unreadable projection.
				const observed = await activationForTarget(cwd, sessionId, target);
				if (!observed || (observed === activatedAt && changed !== "command")) break;
				if (attempt === MAX_CLEAR_RETRIES) {
					throw new Error(`the captured run still matches after retirement retries (${error})`);
				}
				activatedAt = observed;
				({ error, changed, successionFenced } = await clearRun(cwd, sessionId, activatedAt, target));
			}
		} catch (cause) {
			reportReadFailure(cause, identity());
			continue;
		}
		if (successionFenced) {
			outcome.failed.push({
				skill,
				...phase,
				sessionId,
				error: ULTRAGOAL_SUCCESSION_FENCED,
				kind: "unconfirmed",
				...identity(),
			});
			continue;
		}
		if (changed) {
			// Closed by someone else between the check and the clear. An ultragoal counts as closed only
			// once its exact plan is retired too, as a concurrent recovery of this restart leaves it;
			// that is checked under the plan's ownership lock.
			let closedElsewhere = false;
			if (changed !== "plan" && target.planSha256) {
				try {
					const retirement = await retireAlreadyClearedUltragoal(cwd, sessionId, target);
					if (retirement === "succession-fenced") {
						outcome.failed.push({
							skill,
							...phase,
							sessionId,
							error: ULTRAGOAL_SUCCESSION_FENCED,
							kind: "unconfirmed",
							...identity(),
						});
						continue;
					}
					if (retirement === "projection-open") {
						outcome.failed.push({
							skill,
							...phase,
							sessionId,
							error: ULTRAGOAL_PROJECTION_OPEN,
							kind: "close",
							...identity(),
						});
						continue;
					}
					closedElsewhere = retirement === "retired";
				} catch (caught) {
					reportReadFailure(caught, identity());
					continue;
				}
			} else if (changed !== "plan") {
				try {
					if (!(await readLiveEntryForGeneration(cwd, sessionId, skill))) {
						const mode = await readModeForGeneration(modeStatePath(cwd, sessionId, skill));
						closedElsewhere = mode.kind === "absent" || !potentiallyLiveMode(skill, mode.value);
					}
				} catch (cause) {
					reportReadFailure(cause, identity());
					continue;
				}
			}
			if (closedElsewhere) {
				outcome.superseded.push({
					skill,
					...phase,
					sessionId,
					reason: `already closed before restart from audit ${sourceArtifact} reached it`,
				});
				continue;
			}
			outcome.failed.push({
				skill,
				...phase,
				sessionId,
				error: `the run changed before it could be closed (${error}); close it if it is the superseded run`,
				kind: "unconfirmed",
				...identity(),
			});
			continue;
		}
		if (error === undefined) {
			const projection = await confirmRetiredProjection(cwd, sessionId, skill, activatedAt);
			if (projection === "unresolved") {
				// The unstamped snapshot may still be authoritative and block the next
				// activation, even after the mode and per-skill entry were retired.
				unresolvedSkills.add(skill);
				reportUnconfirmed([skill], "an unstamped workflow snapshot still lists the run as active");
				continue;
			}
			if (projection === "still-live") error = "the clear reported success but the run's active entry is still live";
		}
		if (error !== undefined) {
			outcome.failed.push({ skill, ...phase, sessionId, error, kind: "close", ...identity() });
			continue;
		}
		outcome.superseded.push({
			skill,
			...phase,
			sessionId,
			reason: `superseded by restart from audit ${sourceArtifact}`,
		});
	}
	// A captured run's entry can disappear without its mode state or plan being closed.
	const capturedSkills = targets === "unknown" ? SUPERSEDED_ON_RESTART : targets.map(target => target.skill);
	for (const skill of capturedSkills) {
		if (skill === planTarget?.skill || live.some(entry => entry.skill === skill)) continue;
		// Already reported as a run the snapshot could not rule out.
		if (outcome.failed.some(failure => failure.skill === skill)) continue;
		if (skill === "ultragoal") {
			// A plan can be authoritative before either projection exists. This observation
			// can only report a possible run, never adopt it into a previously unknown intent.
			const activity = await readUltragoalPlanActivity(cwd, sessionId);
			const capturedWithoutProof =
				targets !== "unknown" && targets.some(target => target.skill === skill && !target.stateSha256);
			if (activity === "unreadable") {
				const { goalsPath } = getUltragoalPaths(cwd, sessionId);
				reportUnconfirmed([skill], `the ultragoal plan at ${goalsPath} is unreadable`);
				continue;
			}
			if (activity === "active" || capturedWithoutProof) {
				reportUnconfirmed(
					[skill],
					"the ultragoal run could not be identified when the restart began, so its plan was left untouched",
				);
				continue;
			}
		}
		if (!(await modeStateMayBeActive(cwd, sessionId, skill))) continue;
		outcome.failed.push({
			skill,
			sessionId,
			error: "it has no active-state entry but its mode state could still be active, so the run was left open; close it if it is the superseded run",
			kind: "unconfirmed",
			...runIdentity(capturedTarget(skill)),
		});
	}
	const planFailure = outcome.failed.find(failure => failure.skill === "ultragoal");
	if (
		planTarget?.planSha256 &&
		!unresolvedSkills.has("ultragoal") &&
		(planTarget.unprojected || !live.some(entry => entry.skill === "ultragoal")) &&
		planFailure?.kind !== "close" &&
		!outcome.superseded.some(entry => entry.skill === "ultragoal")
	) {
		const reportPlanFailure = (kind: SupersedeFailure["kind"], error: string) => {
			if (planFailure) Object.assign(planFailure, { kind, error });
			else outcome.failed.push({ skill: "ultragoal", sessionId, error, kind, ...runIdentity(planTarget) });
		};
		try {
			const retirement = await retireAlreadyClearedUltragoal(cwd, sessionId, planTarget);
			if (retirement === "retired") {
				outcome.superseded.push({
					skill: "ultragoal",
					sessionId,
					reason: `superseded by restart from audit ${sourceArtifact}`,
				});
			} else if (retirement === "succession-fenced") {
				reportPlanFailure("unconfirmed", ULTRAGOAL_SUCCESSION_FENCED);
			} else if (retirement === "plan-changed") {
				reportPlanFailure(
					"unconfirmed",
					"the ultragoal plan changed since the restart began and was left untouched",
				);
			} else {
				// The exact plan still exists, so a projection conflict must not settle its retirement.
				reportPlanFailure("close", ULTRAGOAL_PROJECTION_OPEN);
			}
		} catch (error) {
			reportPlanFailure("close", error instanceof Error ? error.message : String(error));
		}
	}
	return outcome;
}

const ULTRAGOAL_PROJECTION_OPEN =
	"the exact ultragoal plan was left untouched because its projection was not confirmed inactive";
const ULTRAGOAL_SUCCESSION_FENCED = "the ultragoal plan was left untouched to preserve its outgoing succession offer";

/** Bound repeated precondition failures while the live entry still matches the captured run. */
const MAX_CLEAR_RETRIES = 3;

interface ClearRunResult {
	error?: string;
	changed: false | "plan" | "projection" | "command";
	successionFenced?: true;
}

/**
 * One compare-and-clear of the run activated at `activatedAt` whose mode state had digest
 * `stateSha256` when the restart began. Distinguish an observed mismatch from refusal by
 * the native clear, whose precondition status can also mean it could not read the entry.
 */
async function clearRun(
	cwd: string,
	sessionId: string,
	activatedAt: string,
	target: SupersedeTarget,
): Promise<ClearRunResult> {
	const { skill, stateSha256, planSha256 } = target;
	if (!stateSha256) return { changed: "projection", error: "the captured mode state digest is missing" };
	const clear = async (): Promise<ClearRunResult> => {
		let ultragoalClear: NonNullable<Parameters<typeof runNativeStateCommand>[2]>["ultragoalClear"];
		let projection: UltragoalProjectionMatch | undefined;
		if (skill === "ultragoal") {
			const capturedProjectionSha256 = target.ultragoalProjectionSha256;
			if (capturedProjectionSha256 === undefined) {
				return { changed: "projection", error: "the captured ultragoal projection identity is missing" };
			}
			const currentPlan = await modeStateDigest(getUltragoalPaths(cwd, sessionId).goalsPath);
			const plan = planSha256 ? await readUltragoalPlan(cwd, sessionId) : null;
			const alreadyRetired = planSha256 !== undefined && plan?.supersededPlanSha256 === planSha256;
			if (currentPlan !== (planSha256 ?? ABSENT_MODE_STATE_DIGEST) && !alreadyRetired) {
				return { changed: "plan", error: "the ultragoal plan changed since the restart began" };
			}
			// A partial plan needs this run's marker to match a previously
			// cleared mode. An unchanged archive, completed plan, or absent
			// plan only fences the clear; it is not being retired by this run.
			const terminalPlan =
				plan !== null &&
				(plan.supersededPlanSha256 !== undefined || getUltragoalRunCompletionState(plan).allComplete);
			projection = await matchUltragoalProjection(cwd, sessionId, activatedAt, target, terminalPlan || !planSha256);
			if (!projection)
				return { changed: "projection", error: "the live ultragoal projection could not be confirmed" };
			ultragoalClear = {
				capturedStateSha256: stateSha256,
				capturedProjectionSha256,
				projectionSha256: projection.projectionSha256,
				...(planSha256
					? { retire: { planSha256, publish: live => retireUltragoalPlan(cwd, sessionId, planSha256, live) } }
					: {}),
			};
		}
		const args = [
			"clear",
			"--mode",
			skill,
			"--session-id",
			sessionId,
			"--expect-activated-at",
			activatedAt,
			"--expect-state-sha256",
			projection?.stateSha256 ?? stateSha256,
		];
		const result = await runNativeStateCommand(args, cwd, { ultragoalClear });
		if (result.status === 0) return { changed: false };
		return {
			changed: result.status === STATE_CLEAR_PRECONDITION_FAILED_STATUS ? "command" : false,
			error: (result.stderr ?? "").trim() || `exit ${result.status}`,
		};
	};
	try {
		// The owner lock excludes create and reconcile, including publication of a stale
		// active projection. Inside both clear guards, retire the plan before clearing it.
		// With no plan directory there is no plan to retire; the lock would create one.
		if (skill !== "ultragoal") return await clear();
		return await withExistingUltragoalPlanOwnership(cwd, sessionId, async (goalsPath): Promise<ClearRunResult> => {
			if (goalsPath === undefined && planSha256) {
				return { changed: "plan", error: "the ultragoal plan changed since the restart began" };
			}
			if (goalsPath !== undefined && (await hasUltragoalSuccessionFenceUnderPlanOwnership(cwd, sessionId))) {
				return { changed: false, successionFenced: true };
			}
			return clear();
		});
	} catch (caught) {
		return { changed: false, error: caught instanceof Error ? caught.message : String(caught) };
	}
}

type UltragoalPlanRetirement = "retired" | "plan-changed" | "projection-open" | "succession-fenced";

/** Retire an exact plan whose projection was already cleared or never published. */
async function retireAlreadyClearedUltragoal(
	cwd: string,
	sessionId: string,
	target: SupersedeTarget,
): Promise<UltragoalPlanRetirement> {
	const { planSha256, stateSha256, ultragoalProjectionSha256 } = target;
	if (!planSha256) return "plan-changed";
	const statePath = modeStatePath(cwd, sessionId, "ultragoal");
	return withExistingUltragoalPlanOwnership(cwd, sessionId, async goalsPath => {
		if (goalsPath === undefined) return "plan-changed";
		if (await hasUltragoalSuccessionFenceUnderPlanOwnership(cwd, sessionId)) return "succession-fenced";
		const retirement = await withWorkflowStateLock(
			statePath,
			async (): Promise<UltragoalPlanRetirement | { modeSha256: string; capturedStateSha256: string }> => {
				const plan = await readUltragoalPlan(cwd, sessionId);
				const alreadyRetired = plan?.supersededPlanSha256 === planSha256;
				if (!alreadyRetired && (await modeStateDigest(goalsPath)) !== planSha256) return "plan-changed";
				if (await stillLive(cwd, sessionId, "ultragoal")) return "projection-open";
				const unprojected =
					ultragoalProjectionSha256 === null &&
					stateSha256 !== undefined &&
					(await modeStateDigest(statePath)) === stateSha256 &&
					!(await modeStateMayBeActive(cwd, sessionId, "ultragoal"));
				if (alreadyRetired) {
					// A missing entry does not establish that the mode write landed.
					// Require a sealed clear of this run, or the same verified absence
					// that authorized writing a plan-only marker in the first place.
					const projectionSha256 = plan.supersededProjectionSha256;
					const cleared =
						projectionSha256 === null
							? unprojected ||
								(await hasUltragoalClearProof(statePath, target)) ||
								(await hasUltragoalRetiredModeProof(statePath, sessionId, target, null))
							: await hasUltragoalRetiredModeProof(statePath, sessionId, target, projectionSha256);
					if (cleared) return "retired";
					if (projectionSha256 !== null) return "projection-open";
				} else if (plan?.supersededPlanSha256) {
					// The digest matched the archive itself, not the plan that
					// created the marker. The second clear must prove its own
					// mode and projection, never borrow the previous marker.
					const cleared = await hasUltragoalRetiredModeProof(
						statePath,
						sessionId,
						target,
						ultragoalProjectionSha256 ?? undefined,
					);
					return cleared ? "retired" : "projection-open";
				} else {
					const completed = plan !== null && getUltragoalRunCompletionState(plan).allComplete;
					if (unprojected || (await hasUltragoalClearProof(statePath, completed ? undefined : target))) {
						await retireUltragoalPlan(cwd, sessionId, planSha256, null);
						return "retired";
					}
					if (!plan || completed) return "projection-open";
				}
				// Status can commit the reconciled mode and stop before writing its entry.
				// Adopt only a sealed continuation of the plan-only capture, not a missing
				// entry from a previously projected run or an unrelated mode write.
				if (target.unprojected !== true || ultragoalProjectionSha256 !== null || !stateSha256)
					return "projection-open";
				const bytes = await readUltragoalModeBytes(statePath);
				if (!bytes) return "projection-open";
				const state: unknown = JSON.parse(bytes.toString());
				if (
					!isRecord(state) ||
					state.active !== true ||
					state.skill !== "ultragoal" ||
					state.session_id !== sessionId ||
					workflowEnvelopeChecksumStatus(state) !== "match" ||
					!isRecord(state.receipt) ||
					!isNonEmptyString(state.receipt.mutation_id) ||
					!matchesUltragoalPlanReconcile(state, state.receipt, target)
				) {
					return "projection-open";
				}
				return { modeSha256: createHash("sha256").update(bytes).digest("hex"), capturedStateSha256: stateSha256 };
			},
			{ cwd },
		);
		if (typeof retirement === "string") return retirement;
		// Keep plan ownership while native clear rechecks the reconciled mode and
		// the absence of a live projection under its own mode lock.
		const result = await runNativeStateCommand(
			["clear", "--mode", "ultragoal", "--session-id", sessionId, "--expect-state-sha256", retirement.modeSha256],
			cwd,
			{
				ultragoalClear: {
					capturedStateSha256: retirement.capturedStateSha256,
					capturedProjectionSha256: null,
					projectionSha256: null,
					retire: { planSha256, publish: entry => retireUltragoalPlan(cwd, sessionId, planSha256, entry) },
				},
			},
		);
		if (result.status === STATE_CLEAR_PRECONDITION_FAILED_STATUS) return "projection-open";
		if (result.status !== 0) throw new Error((result.stderr ?? "").trim() || `exit ${result.status}`);
		return "retired";
	});
}

async function readUltragoalModeBytes(statePath: string): Promise<Buffer | undefined> {
	try {
		return await fs.readFile(statePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

interface UltragoalProjectionMatch {
	stateSha256: string;
	projectionSha256: string;
}

/** Match the captured mode and entry, or a receipt-proven publication that succeeded them. Throws if unreadable. */
async function matchUltragoalProjection(
	cwd: string,
	sessionId: string,
	activatedAt: string,
	target: SupersedeTarget,
	allowCleared: boolean,
): Promise<UltragoalProjectionMatch | undefined> {
	if (!target.stateSha256 || target.ultragoalProjectionSha256 === undefined) return undefined;
	const entry = await readLiveEntryForGeneration(cwd, sessionId, "ultragoal");
	if (entry?.activated_at !== activatedAt) return undefined;
	const projectionSha256 = ultragoalProjectionDigest(entry);
	const statePath = modeStatePath(cwd, sessionId, "ultragoal");
	const bytes = await readUltragoalModeBytes(statePath);
	if (!bytes) return undefined;
	const stateSha256 = createHash("sha256").update(bytes).digest("hex");
	const exactMode = stateSha256 === target.stateSha256;
	if (exactMode && projectionSha256 === target.ultragoalProjectionSha256) return { stateSha256, projectionSha256 };

	const state: unknown = JSON.parse(bytes.toString());
	if (!isRecord(state) || workflowEnvelopeChecksumStatus(state) === "mismatch") {
		throw new Error(`could not read verified workflow state at ${statePath}`);
	}
	if (state.skill !== "ultragoal" || state.session_id !== sessionId) return undefined;
	if (state.active === false && state.current_phase === "complete") {
		return allowCleared && matchesUltragoalRetiredMode(state, sessionId, target, projectionSha256)
			? { stateSha256, projectionSha256 }
			: undefined;
	}
	const receipt = state.receipt;
	if (!isRecord(receipt) || workflowEnvelopeChecksumStatus(state) !== "match") return undefined;
	if (
		state.active !== true ||
		!isNonEmptyString(receipt.mutation_id) ||
		entry.receipt?.mutation_id !== receipt.mutation_id ||
		entry.receipt.owner !== receipt.owner ||
		entry.receipt.command !== receipt.command
	) {
		return undefined;
	}
	// If capture saw a committed mode but no entry, its exact receipt can prove
	// the later publication. A changed mode also needs the reconcile predecessor.
	if (exactMode && target.ultragoalProjectionSha256 === null) return { stateSha256, projectionSha256 };
	// Clear checks both this mode digest and entry identity again under its lock.
	return matchesUltragoalPlanReconcile(state, receipt, target) ? { stateSha256, projectionSha256 } : undefined;
}

function matchesUltragoalPlanReconcile(
	state: Record<string, unknown>,
	receipt: Record<string, unknown>,
	target: SupersedeTarget,
): boolean {
	const proof = state.ultragoal_plan_reconcile_from;
	return (
		target.planSha256 !== undefined &&
		receipt.owner === "gjc-runtime" &&
		receipt.command === ULTRAGOAL_PLAN_RECONCILE_COMMAND &&
		receipt.verb === "reconcile" &&
		isRecord(proof) &&
		proof.plan_sha256 === target.planSha256 &&
		proof.state_sha256 === target.stateSha256 &&
		proof.projection_sha256 === target.ultragoalProjectionSha256
	);
}

/**
 * The target of `skill` for a live entry whose `activated_at` matches none: the workflow
 * persists its mode state before it publishes the projection, so a projection published
 * after the restart began re-stamps the same run. The mode state must still have the
 * captured digest or prove it through a plan reconciliation or interrupted clear.
 */
async function sameGenerationTarget(
	cwd: string,
	sessionId: string,
	skill: SupersededSkill,
	activatedAt: string | undefined,
	targets: readonly SupersedeTarget[],
): Promise<SupersedeTarget | undefined> {
	const target = targets.find(target => target.skill === skill && target.stateSha256 !== undefined);
	if (!target?.stateSha256) return undefined;
	if (skill === "ralplan") {
		if (!activatedAt) return undefined;
		const stamp = await readRalplanActivationForTarget(cwd, sessionId, target);
		return stamp === activatedAt ? target : undefined;
	}
	// This is a candidate only; clearRun checks the authoritative plan under ownership.
	return activatedAt && (await matchUltragoalProjection(cwd, sessionId, activatedAt, target, true))
		? target
		: undefined;
}

/** The matching entry's stamp after a rejected clear; no match is distinct from a read failure. */
async function activationForTarget(
	cwd: string,
	sessionId: string,
	target: SupersedeTarget,
): Promise<string | undefined> {
	const { skill } = target;
	if (skill === "ralplan") return readRalplanActivationForTarget(cwd, sessionId, target);
	const stamp = (await readLiveEntryForGeneration(cwd, sessionId, skill))?.activated_at;
	if (!stamp) return undefined;
	return (await sameGenerationTarget(cwd, sessionId, skill, stamp, [target])) ? stamp : undefined;
}

/** A degraded projection read can still identify a visible entry, but cannot prove its absence. */
async function readLiveEntryForGeneration(cwd: string, sessionId: string, skill: SupersededSkill) {
	const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
	const entry = listActiveSkills(read.state).find(item => item.skill === skill);
	if (!entry && (read.status === "failed" || read.status === "recovered" || read.unresolvedSkills?.includes(skill))) {
		throw new Error(`could not verify the ${skill} projection during retirement (${read.status})`);
	}
	return entry;
}

async function readModeForGeneration(statePath: string) {
	const mode = await readExistingStateForMutation(statePath);
	if (mode.kind === "corrupt") throw new Error(`could not read workflow state at ${statePath}: ${mode.error}`);
	if (mode.kind === "valid" && workflowEnvelopeChecksumStatus(mode.value) === "mismatch") {
		throw new Error(`could not read verified workflow state at ${statePath}`);
	}
	return mode;
}

// projectLatestRalplanRun can recover a legacy run unless active is explicitly false.
function potentiallyLiveMode(skill: SupersededSkill, value: Record<string, unknown>): boolean {
	return (
		(skill === "ralplan" ? value.active !== false : value.active === true) ||
		workflowEnvelopeChecksumStatus(value) === "mismatch"
	);
}

/** True when the mode state of `skill` is active, or cannot be read and so may be. */
async function modeStateMayBeActive(cwd: string, sessionId: string, skill: SupersededSkill): Promise<boolean> {
	try {
		const read = await readExistingStateForMutation(modeStatePath(cwd, sessionId, skill));
		return read.kind === "corrupt" || (read.kind === "valid" && potentiallyLiveMode(skill, read.value));
	} catch {
		return true;
	}
}

async function captureRalplanTarget(
	cwd: string,
	sessionId: string,
	expected?: SupersedeTarget,
): Promise<SupersedeTarget | "unknown" | undefined> {
	const statePath = modeStatePath(path.resolve(cwd), sessionId, "ralplan");
	const capture = async (hasModeState: boolean): Promise<SupersedeTarget | "unknown" | undefined> => {
		let entry: SkillActiveEntry | undefined;
		if (expected) {
			entry = await readLiveEntryForGeneration(cwd, sessionId, "ralplan");
			if (!entry || entry.ralplan_generation !== expected.ralplanGeneration) return undefined;
		} else {
			const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
			if (read.status === "failed") return "unknown";
			const entries = await listRetirementEntries(cwd, sessionId, listActiveSkills(read.state));
			entry = entries.find(item => item.skill === "ralplan");
		}
		const mode = hasModeState
			? await (expected ? readModeForGeneration(statePath) : readExistingStateForMutation(statePath))
			: undefined;
		const generation =
			mode?.kind === "valid" && workflowEnvelopeChecksumStatus(mode.value) === "match"
				? mode.value.ralplan_generation
				: undefined;
		let proof: Pick<SupersedeTarget, "stateSha256" | "ralplanGeneration"> = {};
		if (isNonEmptyString(generation) && (!entry || entry.ralplan_generation === generation)) {
			const readDigest = modeStateDigest(statePath);
			const stateSha256 = await (expected ? readDigest : readDigest.catch(() => undefined));
			if (stateSha256 && stateSha256 !== ABSENT_MODE_STATE_DIGEST) {
				proof = { stateSha256, ralplanGeneration: generation };
			}
		}
		if (
			expected &&
			(!entry ||
				!proof.stateSha256 ||
				proof.ralplanGeneration !== expected.ralplanGeneration ||
				(proof.stateSha256 !== expected.stateSha256 &&
					(mode?.kind !== "valid" || ralplanClearSourceDigest(mode.value) !== expected.stateSha256)))
		)
			return undefined;
		if (entry) {
			return {
				skill: "ralplan",
				...(entry.activated_at ? { activatedAt: entry.activated_at } : {}),
				...proof,
			};
		}
		if (mode?.kind === "corrupt" || (mode?.kind === "valid" && potentiallyLiveMode("ralplan", mode.value))) {
			return { skill: "ralplan", unprojected: true, ...proof };
		}
		return undefined;
	};
	try {
		await fs.access(statePath);
	} catch (error) {
		// A lock would create the state directory in a session that has no mode state.
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return capture(false);
		throw error;
	}
	return withWorkflowStateLock(statePath, () => capture(true), { cwd });
}

async function readRalplanActivationForTarget(
	cwd: string,
	sessionId: string,
	target: SupersedeTarget,
): Promise<string | undefined> {
	if (!target.ralplanGeneration || !target.stateSha256) return undefined;
	const current = await captureRalplanTarget(cwd, sessionId, target);
	return current && current !== "unknown" ? current.activatedAt : undefined;
}

/** True when the workflow state still shows a live run of `skill`; unreadable state counts as live. */
async function stillLive(cwd: string, sessionId: string, skill: SupersededSkill): Promise<boolean> {
	try {
		const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
		if (read.status === "failed" || read.unresolvedSkills?.includes(skill)) return true;
		return listActiveSkills(read.state).some(entry => entry.skill === skill);
	} catch {
		return true;
	}
}

/**
 * Confirm the captured projection disappeared after a successful clear. An unstamped
 * snapshot can still independently expose the skill even without a matching stamp.
 * An unreadable snapshot falls back to per-skill entries: the initial read already
 * reported what such a snapshot may hide before clearing anything.
 */
async function confirmRetiredProjection(
	cwd: string,
	sessionId: string,
	skill: SupersededSkill,
	activatedAt: string,
): Promise<"absent" | "still-live" | "unresolved"> {
	const isRun = (entry: SkillActiveEntry) =>
		entry.skill === skill && entry.active !== false && entry.activated_at === activatedAt;
	try {
		const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
		if (read.unresolvedSkills?.includes(skill)) return "unresolved";
		const entries =
			read.status === "failed" ? await readActiveEntriesStrict(cwd, { sessionId }) : listActiveSkills(read.state);
		return entries.some(isRun) ? "still-live" : "absent";
	} catch {
		return "still-live";
	}
}

/** Require bound manual-clear proof before archiving an unfinished plan without a live entry. */
async function hasUltragoalClearProof(statePath: string, target?: SupersedeTarget): Promise<boolean> {
	const read = await readExistingStateForMutation(statePath);
	if (
		read.kind !== "valid" ||
		read.value.active !== false ||
		read.value.current_phase !== "complete" ||
		workflowEnvelopeChecksumStatus(read.value) !== "match"
	) {
		return false;
	}
	if (!target) return true;
	const { receipt, ultragoal_clear_from: proof } = read.value;
	return (
		typeof target.ultragoalProjectionSha256 === "string" &&
		target.stateSha256 !== undefined &&
		isRecord(receipt) &&
		receipt.owner === "gjc-state-cli" &&
		receipt.command === "gjc state ultragoal clear" &&
		isRecord(proof) &&
		proof.state_sha256 === target.stateSha256 &&
		proof.projection_sha256 === target.ultragoalProjectionSha256
	);
}

async function hasUltragoalRetiredModeProof(
	statePath: string,
	sessionId: string,
	target: SupersedeTarget,
	projectionSha256: string | null | undefined,
): Promise<boolean> {
	if (!target.stateSha256) return false;
	const read = await readExistingStateForMutation(statePath);
	return read.kind === "valid" && matchesUltragoalRetiredMode(read.value, sessionId, target, projectionSha256);
}

function matchesUltragoalRetiredMode(
	state: Record<string, unknown>,
	sessionId: string,
	target: SupersedeTarget,
	projectionSha256: string | null | undefined,
): boolean {
	const { receipt, ultragoal_retirement_from: proof } = state;
	return (
		state.skill === "ultragoal" &&
		state.session_id === sessionId &&
		state.active === false &&
		state.current_phase === "complete" &&
		workflowEnvelopeChecksumStatus(state) === "match" &&
		isRecord(receipt) &&
		receipt.owner === "gjc-state-cli" &&
		receipt.command === "gjc state ultragoal clear (retire)" &&
		isRecord(proof) &&
		proof.plan_sha256 === target.planSha256 &&
		proof.state_sha256 === target.stateSha256 &&
		proof.captured_projection_sha256 === target.ultragoalProjectionSha256 &&
		(projectionSha256 !== null || (target.unprojected === true && target.ultragoalProjectionSha256 === null)) &&
		// Without a live entry or a captured projection, only the sealed clear
		// can attest which late-published entry was verified and removed.
		(projectionSha256 !== undefined
			? proof.projection_sha256 === projectionSha256
			: target.unprojected === true &&
				target.ultragoalProjectionSha256 === null &&
				typeof proof.projection_sha256 === "string" &&
				/^[a-f0-9]{64}$/.test(proof.projection_sha256))
	);
}

/** Plan authority without relying on a mode state or active-entry projection. */
async function readUltragoalPlanActivity(
	cwd: string,
	sessionId: string,
): Promise<"active" | "inactive" | "absent" | "unreadable"> {
	try {
		const plan = await readUltragoalPlan(cwd, sessionId);
		if (!plan) return "absent";
		return !plan.supersededPlanSha256 && getUltragoalRunCompletionState(plan).incompleteGoals.length > 0
			? "active"
			: "inactive";
	} catch {
		return "unreadable";
	}
}

/**
 * The runs a restart supersedes, captured before it switches sessions so a run
 * started after that is never among them. Returns undefined when the session
 * holds no workflow state, so there is nothing a crash could leave open, and
 * `unknown` when the state cannot be read: it may hold runs, but none can be
 * identified, so nothing is closed (never "all").
 */
export async function captureRestartTargets(
	cwd: string,
	sessionId: string,
): Promise<SupersedeTarget[] | "unknown" | undefined> {
	try {
		const ralplan = await captureRalplanTarget(cwd, sessionId);
		if (ralplan === "unknown") return "unknown";
		const targets: SupersedeTarget[] = ralplan ? [ralplan] : [];
		const statePath = modeStatePath(cwd, sessionId, "ultragoal");
		const captureUltragoal = async (goalsPath: string | undefined, modeLockHeld: boolean) => {
			const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId).catch(() => undefined);
			if (!read || read.status === "failed") return { status: "failed" as const };
			const ultragoal = listActiveSkills(read.state).find(entry => entry.skill === "ultragoal");
			// An absent plan directory is a snapshot: a plan created afterwards is a later run.
			const planSha256 =
				goalsPath === undefined
					? ABSENT_MODE_STATE_DIGEST
					: await modeStateDigest(goalsPath).catch(() => undefined);
			const hasPlan = planSha256 !== undefined && planSha256 !== ABSENT_MODE_STATE_DIGEST;
			const activity = hasPlan ? await readUltragoalPlanActivity(cwd, sessionId) : "inactive";
			const target: SupersedeTarget = {
				skill: "ultragoal",
				...(ultragoal?.activated_at ? { activatedAt: ultragoal.activated_at } : {}),
			};
			if (!planSha256 || activity === "unreadable" || activity === "absent") {
				// Record the uncertainty for this skill, without any digest that could authorize a clear.
				return { status: read.status, target };
			}
			// The producer commits the plan before either of its projections.
			const unprojected =
				!ultragoal && (activity === "active" || (await modeStateMayBeActive(cwd, sessionId, "ultragoal")));
			if (!ultragoal && !unprojected) return { status: read.status };
			if (!modeLockHeld || (unprojected && (read.status === "unresolved" || read.status === "recovered"))) {
				return { status: read.status, target };
			}
			const mode = await readExistingStateForMutation(statePath);
			if (
				mode.kind === "corrupt" ||
				(mode.kind === "valid" && workflowEnvelopeChecksumStatus(mode.value) !== "match")
			) {
				return { status: read.status, target };
			}
			if (ultragoal) {
				const receipt = mode.kind === "valid" ? mode.value.receipt : undefined;
				if (
					mode.kind !== "valid" ||
					mode.value.active !== true ||
					mode.value.skill !== "ultragoal" ||
					mode.value.session_id !== sessionId ||
					!isRecord(receipt) ||
					!isNonEmptyString(receipt.mutation_id) ||
					ultragoal.receipt?.mutation_id !== receipt.mutation_id ||
					ultragoal.receipt.owner !== receipt.owner ||
					ultragoal.receipt.command !== receipt.command
				) {
					return { status: read.status, target };
				}
			}
			target.stateSha256 = await modeStateDigest(statePath);
			target.ultragoalProjectionSha256 = ultragoal ? ultragoalProjectionDigest(ultragoal) : null;
			// Even a completed plan's bytes fence a stale projection clear. Only an
			// unfinished plan gets a retirement marker when that clear is published.
			if (hasPlan) target.planSha256 = planSha256;
			if (unprojected) target.unprojected = true;
			return { status: read.status, target };
		};
		// Capture the mode and its projection coherently, in the same plan-then-mode
		// order as native reconciliation and clear. Do not create state on an empty session.
		const captured = await withExistingUltragoalPlanOwnership(cwd, sessionId, async goalsPath => {
			if (!goalsPath) {
				try {
					await fs.access(statePath);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return captureUltragoal(undefined, false);
					throw error;
				}
			}
			return withWorkflowStateLock(statePath, () => captureUltragoal(goalsPath, true), { cwd });
		}).catch(() => undefined);
		// An inaccessible plan directory or lock cannot authorize Ultragoal retirement.
		if (!captured) return [...targets, { skill: "ultragoal" }];
		if (captured.status === "failed") return "unknown";
		if (captured.target) targets.push(captured.target);
		if (captured.status === "absent" && targets.length === 0) return undefined;
		return targets;
	} catch {
		return "unknown";
	}
}

/**
 * Record, before the successor's seed is committed, the cleanup the restart
 * owes `sourceSessionId` for the runs {@link captureRestartTargets} found. The
 * intent has its own file (by `seedId`), so another restart from the same
 * source, pending or in flight, keeps its own.
 */
export async function prepareRestartCleanup(input: {
	cwd: string;
	sourceSessionId: string;
	sourceArtifact: string;
	successorSessionId: string;
	seedId: string;
	runs: SupersedeTarget[] | "unknown";
}): Promise<FreshAuditRestartCleanupIntent> {
	const { cwd, sourceSessionId, successorSessionId, runs } = input;
	const intent: FreshAuditRestartCleanupIntent = {
		version: 1,
		kind: "fresh_audit_restart_cleanup",
		sourceSessionId,
		sourceArtifact: input.sourceArtifact,
		successorSessionId,
		seedId: input.seedId,
		createdAt: new Date().toISOString(),
		runs,
		status: "pending",
	};
	const pointer: FreshAuditRestartSourcePointer = {
		version: 1,
		kind: "fresh_audit_restart_source",
		sourceSessionId,
		successorSessionId,
		seedId: input.seedId,
		sourceCwd: path.resolve(cwd),
	};
	try {
		assertCleanupWriteSize(intent, 1, MAX_INTENT_BYTES);
		assertCleanupWriteSize(pointer, 1, MAX_POINTER_BYTES);
		const published = await writeGuardedJsonAtomic(
			restartCleanupIntentPath(cwd, sourceSessionId, input.seedId),
			intent,
			writerOptions(cwd, sourceSessionId, "write", MAX_INTENT_BYTES),
		);
		if (!published.written) throw new Error("Could not persist restart cleanup intent.");
		Object.assign(intent, { state_revision: published.revision });
		await writeGuardedJsonAtomic(
			restartSourcePointerPath(cwd, successorSessionId),
			pointer,
			writerOptions(cwd, successorSessionId, "write", MAX_POINTER_BYTES),
		);
	} catch {
		if (persistedStateRevision(intent) > 0)
			await removeIfPresent(
				cwd,
				restartCleanupIntentPath(cwd, sourceSessionId, input.seedId),
				sourceSessionId,
			).catch(() => {});
		throw new Error("Could not prepare workflow retirement. No restart seed was submitted.");
	}
	return intent;
}

/**
 * Withdraw an intent whose restart failed before its seed was committed. Only
 * this restart's own files are removed: another restart's intent from the
 * same source is a different file.
 */
export async function abandonRestartCleanup(cwd: string, intent: FreshAuditRestartCleanupIntent): Promise<void> {
	// Remove the lookup first. A missing intent alone never proves settlement.
	await removeIfPresent(cwd, restartSourcePointerPath(cwd, intent.successorSessionId), intent.successorSessionId);
	await removeIfPresent(
		cwd,
		restartCleanupIntentPath(cwd, intent.sourceSessionId, intent.seedId),
		intent.sourceSessionId,
	);
}

/**
 * Keep a pending restart cleanup discoverable after a committed successor move.
 * The intent stays in the source workspace; the successor's pointer carries that
 * workspace and is copied into the new workspace while the source workspace keeps
 * its authoritative pointer until settlement.
 */
export async function relocateRestartCleanupPointer(input: {
	previousCwd: string;
	newCwd: string;
	sessionId: string;
	agentDir?: string;
	previousSessionFile?: string;
	nextSessionFile?: string;
}): Promise<boolean> {
	const previous = path.resolve(input.previousCwd);
	const next = path.resolve(input.newCwd);
	if (previous === next) return false;
	const pointer = await readSourcePointer(input.previousCwd, input.sessionId);
	if (!pointer) return false;
	const sourceCwd = path.resolve(pointer.sourceCwd);
	if (input.agentDir && input.previousSessionFile && input.nextSessionFile) {
		const intent = await readRestartCleanupIntent(sourceCwd, pointer.sourceSessionId, pointer.seedId).catch(
			() => undefined,
		);
		if (intent && intent.successorSessionId === input.sessionId) {
			await relocateRestartSeedProvenance({
				agentDir: input.agentDir,
				seedId: intent.seedId,
				sourceSessionId: intent.sourceSessionId,
				sourceArtifact: intent.sourceArtifact,
				successorSessionId: intent.successorSessionId,
				intentDigest: restartCleanupDigest(sourceCwd, intent),
				previousSessionFile: input.previousSessionFile,
				nextSessionFile: input.nextSessionFile,
			});
		}
	}
	if (next !== sourceCwd) {
		const existing = await readSourcePointer(input.newCwd, input.sessionId).catch(() => undefined);
		if (!existing) {
			const relocated: FreshAuditRestartSourcePointer = {
				version: 1,
				kind: "fresh_audit_restart_source",
				sourceSessionId: pointer.sourceSessionId,
				successorSessionId: pointer.successorSessionId,
				seedId: pointer.seedId,
				sourceCwd: pointer.sourceCwd,
			};
			const published = await writeGuardedJsonAtomic(
				restartSourcePointerPath(input.newCwd, input.sessionId),
				relocated,
				writerOptions(input.newCwd, input.sessionId, "write", MAX_POINTER_BYTES),
			);
			if (!published.written) throw new Error("Could not relocate restart cleanup pointer.");
		} else if (
			existing.sourceSessionId !== pointer.sourceSessionId ||
			existing.seedId !== pointer.seedId ||
			path.resolve(existing.sourceCwd) !== sourceCwd
		) {
			throw new Error("Relocated restart cleanup pointer conflicts with another restart.");
		}
	}
	if (previous !== sourceCwd) {
		await removeIfPresent(
			input.previousCwd,
			restartSourcePointerPath(input.previousCwd, input.sessionId),
			input.sessionId,
		);
	}
	return true;
}

/**
 * Close the superseded workflows of a committed intent. While a recorded run
 * fails to close, the intent stays pending with this attempt's outcome and
 * the next reopen of either session retries that run (only that run); runs
 * the state could not rule out are not retried, and the intent settles over
 * them only once `onUnresolved` has reported them.
 */
export async function completeRestartCleanup(
	cwd: string,
	intent: FreshAuditRestartCleanupIntent,
	completedBy: string,
	options: {
		agentDir: string;
		/**
		 * Tell the user about runs left open or unconfirmed. The intent settles only after
		 * this succeeds; a failure keeps it pending, so the next reopen reports them again.
		 */
		onUnresolved?: (outcome: SupersedeOutcome) => Promise<void> | void;
	},
): Promise<{ outcome: SupersedeOutcome; settled: boolean }> {
	const outcome = await supersedeActiveWorkflows(cwd, intent.sourceSessionId, intent.sourceArtifact, intent.runs);
	const at = new Date().toISOString();
	let settled = !hasRetryableFailures(outcome);
	if (outcome.failed.length > 0 && options.onUnresolved) {
		try {
			await options.onUnresolved(outcome);
		} catch {
			settled = false;
			logger.warn("Could not report restart cleanup left unresolved; a later reopen reports it again");
		}
	}
	const record: FreshAuditRestartCleanupIntent = settled
		? { ...intent, status: "complete", completedAt: at, completedBy, outcome, lastAttempt: undefined }
		: { ...intent, status: "pending", lastAttempt: { at, by: completedBy, outcome } };
	try {
		const { sourceSessionId, seedId } = intent;
		const file = restartCleanupIntentPath(cwd, sourceSessionId, seedId);
		const expectedRevision = persistedStateRevision(intent);
		const intentDigest = restartCleanupDigest(cwd, intent);
		await withWorkflowStateLock(
			file,
			async () => {
				const current = await readRestartCleanupIntent(cwd, sourceSessionId, seedId);
				if (
					current?.status !== "pending" ||
					persistedStateRevision(current) !== expectedRevision ||
					restartCleanupDigest(cwd, current) !== intentDigest ||
					!Number.isSafeInteger(expectedRevision + 1)
				) {
					throw new Error("Restart cleanup intent changed before settlement.");
				}
				assertCleanupWriteSize(record, expectedRevision + 1, MAX_INTENT_BYTES);
				if (settled) {
					// A crash after attestation but before the CAS leaves a retryable pending intent.
					// A crash after the CAS leaves an exactly attested completion to prune.
					await recordRestartCleanupSettlement(
						options.agentDir,
						seedId,
						restartCleanupSettlementDigest(intentDigest, record, expectedRevision + 1),
					);
				}
				await writeGuardedJsonAtomic(file, record, {
					...writerOptions(cwd, sourceSessionId, settled ? "complete" : "write", MAX_INTENT_BYTES),
					expectedRevision,
					lockHeld: true,
				});
				if (settled) await removeSettledRestartPointer(cwd, record);
			},
			{ cwd },
		);
	} catch {
		// A later reopen retries a pending intent or prunes a complete one after checking its proof.
		settled = false;
		logger.warn("Could not record restart cleanup completion");
	}
	return { outcome, settled };
}

/** Bind immutable intent fields, not retry bookkeeping, at receipt publication. */
export function restartCleanupDigest(cwd: string, intent: FreshAuditRestartCleanupIntent): string {
	const { version, kind, seedId, sourceSessionId, sourceArtifact, successorSessionId, createdAt, runs } = intent;
	const identity = {
		cwd: path.resolve(cwd),
		version,
		kind,
		seedId,
		sourceSessionId,
		sourceArtifact,
		successorSessionId,
		createdAt,
		runs,
	};
	return createHash("sha256")
		.update(canonicalJson(JSON.parse(JSON.stringify(identity))))
		.digest("hex");
}

function restartCleanupSettlementDigest(
	intentDigest: string,
	{ status, completedAt, completedBy, outcome }: FreshAuditRestartCleanupIntent,
	revision: number,
): string {
	return createHash("sha256")
		.update(canonicalJson({ intentDigest, status, completedAt, completedBy, outcome, revision }))
		.digest("hex");
}

/** Only transcript-controlled IDs that need no shell quoting may appear in a suggested command. */
const DISPLAYED_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Only shell-safe captured activation stamps and mode-state digests may appear in a suggested command. */
const DISPLAYED_ACTIVATION_AT = /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/;
const DISPLAYED_STATE_SHA256 = /^(?:[0-9a-f]{64}|absent)$/;

function renderClearIdentity(failure: SupersedeFailure): { activatedAt: string; stateSha256: string } | undefined {
	const { activatedAt, stateSha256 } = failure;
	if (!activatedAt || !stateSha256) return undefined;
	if (!DISPLAYED_ACTIVATION_AT.test(activatedAt) || !DISPLAYED_STATE_SHA256.test(stateSha256)) return undefined;
	return { activatedAt, stateSha256 };
}

/** One line for a run a cleanup could not close or confirm closed, with how to close it. */
export function renderSupersedeFailure(failure: SupersedeFailure): string {
	const description = `Could not close live ${failure.skill} run of session ${failure.sessionId}: ${failure.error}.`;
	if (failure.skill === "ultragoal") {
		return failure.kind === "close"
			? `${description} Reopen either session to retry retirement; clearing the workflow projection alone does not retire its plan.`
			: `${description} Check whether the run belongs to the old session before resuming it.`;
	}
	if (!DISPLAYED_SESSION_ID.test(failure.sessionId)) {
		return `${description} ${
			failure.kind === "close"
				? "Inspect the run or reopen either session to retry guarded cleanup if it is stale."
				: "Check the previous session and inspect it before retrying guarded cleanup; a newer run may be active."
		}`;
	}
	const identity = renderClearIdentity(failure);
	if (!identity) {
		return failure.kind === "close"
			? `${description} Reopen either session to retry guarded cleanup of the original run.`
			: `${description} Check the previous session before taking action. A newer run may be active; inspect it or retry guarded cleanup only if it is the superseded run.`;
	}
	// An unconfirmed run may be a newer one, so only a failed close of the superseded run suggests `--force`.
	const clear = [
		"gjc state clear",
		"--mode",
		failure.skill,
		"--session-id",
		failure.sessionId,
		"--expect-activated-at",
		identity.activatedAt,
		"--expect-state-sha256",
		identity.stateSha256,
		...(failure.kind === "close" ? ["--force"] : []),
	].join(" ");
	return `${description} ${failure.kind === "close" ? `Close it with \`${clear}\` if it is stale.` : `Check it first, and close it with \`${clear}\` only if it is the superseded run.`}`;
}

/** Warning for a reopened session whose recovered restart cleanup left runs open or unconfirmed. */
export function renderRecoveredCleanupWarning(): string {
	return "Restart recovery could not confirm that all previous workflows were closed. Check the previous session before resuming any run.";
}

export function matchesRestartCleanupWarning(
	entry: SessionEntry,
	seedId: string,
	agentDir: string,
	sessionId: string,
): boolean {
	return (
		entry.type === "custom_message" &&
		entry.customType === FRESH_AUDIT_RESTART_RECOVERY_WARNING_MESSAGE_TYPE &&
		entry.display === true &&
		entry.attribution === "agent" &&
		entry.content === renderRecoveredCleanupWarning() &&
		isRecord(entry.details) &&
		Object.keys(entry.details).length === 1 &&
		entry.details.seedId === seedId &&
		hasRestartWarningReceipt(agentDir, sessionId, seedId, entry)
	);
}

interface CommittedRestartBranch {
	/** The persisted branch, from leaf to root, with unique IDs and resolvable parents. */
	entries: readonly SessionEntry[];
	assertUnchanged(): void;
}

/** Resolve the current branch from one stable disk snapshot. Duplicate IDs on that branch are not evidence. */
export async function readCommittedRestartBranch(
	identity: FreshAuditTransitionIdentity,
	assertCurrent: () => void,
	errorMessage: string,
): Promise<CommittedRestartBranch> {
	const { manager, sessionFile, sessionId } = identity;
	const fail = () => new Error(errorMessage);
	assertCurrent();
	const leaf = manager.getLeafId();
	if (!sessionFile || leaf === null) throw fail();
	const { bytes, stat } = new FileSessionReader().readSnapshotSync(sessionFile);
	const assertSnapshotCurrent = (current: nodeFs.BigIntStats) => {
		assertCurrent();
		if (
			!matchesFreshAuditTransitionIdentity(manager, identity) ||
			manager.getLeafId() !== leaf ||
			!current.isFile() ||
			current.dev !== stat.dev ||
			current.ino !== stat.ino ||
			current.nlink !== stat.nlink ||
			current.ctimeNs !== stat.ctimeNs ||
			current.mtimeNs !== stat.mtimeNs ||
			Number(current.size) !== stat.size ||
			bytes.byteLength !== stat.size
		)
			throw fail();
	};
	assertSnapshotCurrent(await fs.lstat(sessionFile, { bigint: true }));
	const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	const records = Bun.JSONL.parse(text) as Array<FileEntry | SessionPatchRecord>;
	const entries = buildStoredSessionEntries<FileEntry>(records);
	const header = entries[0];
	if (header?.type !== "session" || header.id !== sessionId || entries.at(-1)?.id !== leaf) throw fail();
	const byId = new Map<string, SessionEntry | null>();
	for (let index = 1; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type === "session" || typeof entry.id !== "string") throw fail();
		byId.set(entry.id, byId.has(entry.id) ? null : entry);
	}
	const seen = new Set<string>();
	const branch: SessionEntry[] = [];
	for (let id: string | null = leaf; id !== null; ) {
		const entry = byId.get(id);
		if (!entry || seen.has(id) || (entry.parentId !== null && typeof entry.parentId !== "string")) throw fail();
		seen.add(id);
		branch.push(entry);
		id = entry.parentId;
	}
	return {
		entries: branch,
		assertUnchanged: () => assertSnapshotCurrent(nodeFs.lstatSync(sessionFile, { bigint: true })),
	};
}

/** Verify the warning and its branch from the same committed transcript read, not the resident copy. */
export async function assertCommittedRestartCleanupWarning(
	identity: FreshAuditTransitionIdentity,
	entryId: string,
	seedId: string,
	agentDir: string,
	assertCurrent: () => void,
): Promise<void> {
	const error = "The restart cleanup warning did not persist on the active session branch.";
	const branch = await readCommittedRestartBranch(identity, assertCurrent, error);
	const warnings = branch.entries.filter(entry =>
		matchesRestartCleanupWarning(entry, seedId, agentDir, identity.sessionId),
	);
	if (warnings.length !== 1 || warnings[0].id !== entryId) throw new Error(error);
	branch.assertUnchanged();
}

/**
 * Finish any restart cleanup left pending for `sessionId`, as the session the
 * restart replaced or as its successor. Run when a session is opened or
 * resumed. Only a matching receipt can authorize recovery. The previous
 * session also drops its settled intents.
 */
export async function recoverRestartCleanup(
	cwd: string,
	sessionId: string,
	options: {
		agentDir: string;
		assertCurrent?: () => void;
		/** Tell the reopened successor when the profile lacks a receipt. */
		onUnverified?: () => Promise<void> | void;
		/** Tell the reopened session about runs the cleanup left open or unconfirmed; see {@link completeRestartCleanup}. */
		onUnresolved?: (
			intent: FreshAuditRestartCleanupIntent,
			outcome: SupersedeOutcome,
			workspaceCwd: string,
		) => Promise<void> | void;
	},
): Promise<FreshAuditRestartCleanupRecovery[]> {
	interface PendingCleanup {
		intent: FreshAuditRestartCleanupIntent;
		workspaceCwd: string;
		pointerCwd?: string;
	}
	const results: FreshAuditRestartCleanupRecovery[] = [];
	const fail = (location: string, error: unknown) =>
		results.push({ status: "failed", location, error: error instanceof Error ? error.message : String(error) });
	const lookupFailed = async (error: unknown): Promise<never> => {
		options.assertCurrent?.();
		await options.onUnverified?.();
		throw error;
	};
	// As the source: every restart from it that is still pending, each its own intent, read on its own.
	const pending: PendingCleanup[] = [];
	try {
		const own = await readRestartCleanupIntentsIsolated(cwd, sessionId);
		for (const failure of own.failed) results.push({ status: "failed", ...failure });
		for (const intent of own.intents) {
			if (intent.status === "pending") {
				pending.push({ intent, workspaceCwd: cwd });
				continue;
			}
			try {
				await pruneSettled(intent, cwd);
			} catch (error) {
				fail(restartCleanupIntentPath(cwd, sessionId, intent.seedId), error);
			}
		}
	} catch (error) {
		fail(restartCleanupIntentDir(cwd, sessionId), error);
	}
	// As a successor: the one restart that created this session.
	try {
		const pointer = await readSourcePointer(cwd, sessionId).catch(lookupFailed);
		if (pointer) {
			const workspaceCwd = path.resolve(pointer.sourceCwd);
			const source = await readRestartCleanupIntent(workspaceCwd, pointer.sourceSessionId, pointer.seedId).catch(
				lookupFailed,
			);
			options.assertCurrent?.();
			if (!source) {
				if (workspaceCwd !== path.resolve(cwd)) {
					const authoritative = await readSourcePointer(workspaceCwd, sessionId).catch(lookupFailed);
					if (!authoritative) {
						// The source workspace settled and pruned its pointer after this successor moved.
						await removeIfPresent(cwd, restartSourcePointerPath(cwd, sessionId), sessionId);
					} else {
						await options.onUnverified?.();
						fail(restartSourcePointerPath(cwd, sessionId), "Restart cleanup source is unavailable");
					}
				} else {
					await options.onUnverified?.();
					fail(restartSourcePointerPath(cwd, sessionId), "Restart cleanup source is unavailable");
				}
			} else if (source.successorSessionId !== sessionId) {
				// A conflicting record is not proof that this successor's work has settled.
				await options.onUnverified?.();
				results.push({ status: "uncommitted", intent: source });
			} else if (source.status === "pending") pending.push({ intent: source, workspaceCwd, pointerCwd: cwd });
			else await pruneSettled(source, workspaceCwd, cwd);
		}
	} catch (error) {
		fail(restartSourcePointerPath(cwd, sessionId), error);
	}
	// Each intent is recovered on its own: one that fails is left for the next open, the others still finish.
	for (const entry of pending) {
		try {
			await recoverOne(entry);
		} catch (error) {
			fail(restartCleanupIntentPath(entry.workspaceCwd, entry.intent.sourceSessionId, entry.intent.seedId), error);
		}
	}
	return results;

	async function pruneSettled(
		intent: FreshAuditRestartCleanupIntent,
		workspaceCwd: string,
		pointerCwd?: string,
	): Promise<void> {
		const { sourceSessionId, successorSessionId, seedId } = intent;
		const asSource = sourceSessionId === sessionId;
		const file = restartCleanupIntentPath(workspaceCwd, sourceSessionId, seedId);
		await withWorkflowStateLock(
			file,
			async () => {
				const current = await readRestartCleanupIntent(workspaceCwd, sourceSessionId, seedId).catch(
					asSource ? undefined : lookupFailed,
				);
				if (!current) return; // A concurrent source open may already have pruned both files.
				const digest = restartCleanupDigest(workspaceCwd, current);
				if (
					current.status !== "complete" ||
					current.successorSessionId !== successorSessionId ||
					!committedRestartCleanup(
						options.agentDir,
						current,
						digest,
						restartCleanupSettlementDigest(digest, current, persistedStateRevision(current)),
					)
				) {
					const error = new Error("Restart cleanup settlement could not be verified.");
					if (!asSource) await lookupFailed(error);
					throw error;
				}
				// Keep the intent until pointer removal can finish, including after an interrupted settle.
				await removeSettledRestartPointer(workspaceCwd, current, options.assertCurrent);
				if (pointerCwd && path.resolve(pointerCwd) !== path.resolve(workspaceCwd)) {
					await removeSettledRestartPointer(pointerCwd, current, options.assertCurrent);
				}
				if (asSource) {
					options.assertCurrent?.();
					await removeIfPresent(workspaceCwd, file, sourceSessionId);
				}
			},
			{ cwd: workspaceCwd },
		);
	}

	async function recoverOne({ intent, workspaceCwd, pointerCwd }: PendingCleanup): Promise<void> {
		options.assertCurrent?.();
		if (!committedRestartCleanup(options.agentDir, intent, restartCleanupDigest(workspaceCwd, intent))) {
			// A different profile can reopen this transcript. It cannot withdraw
			// another profile's pending work merely because it lacks the receipt.
			if (intent.successorSessionId === sessionId) {
				await options.onUnverified?.();
				results.push({ status: "uncommitted", intent });
			} else {
				results.push({ status: "uncommitted", intent });
			}
			return;
		}
		const report = options.onUnresolved;
		const { outcome, settled } = await completeRestartCleanup(workspaceCwd, intent, sessionId, {
			agentDir: options.agentDir,
			...(report
				? {
						onUnresolved: (unresolved: SupersedeOutcome) => report(intent, unresolved, workspaceCwd),
					}
				: {}),
		});
		if (settled && pointerCwd && path.resolve(pointerCwd) !== path.resolve(workspaceCwd)) {
			await removeSettledRestartPointer(pointerCwd, intent, options.assertCurrent);
		}
		if (outcome.failed.length > 0) {
			logger.warn("Restart cleanup could not close every superseded workflow", {
				failureCount: outcome.failed.length,
			});
		}
		results.push({ status: settled ? "completed" : "retry_pending", intent, outcome });
	}
}
