/**
 * Crash-safe retirement of the workflows a `restart from audit` supersedes.
 *
 * Before it commits the successor's seed, a restart writes a cleanup intent
 * into the previous session's workflow state directory, in a file of its own
 * named by the restart's seed id, and a pointer to it into the successor's.
 * Overlapping restarts from one session (two processes, or a reopened source
 * while an earlier restart is still pending) therefore never replace or
 * withdraw each other's intent. The intent takes effect only once the seed is durable
 * in the successor transcript, so a crash before that leaves the previous
 * session's workflows open, as an interrupted restart must. After that point
 * whichever of the two sessions is opened next finishes the clears and records
 * completion in the intent; clearing is idempotent, so a crash between or
 * inside clears is finished the same way.
 *
 * A successor transcript is written to disk only together with its seed, so a
 * crash before the seed normally leaves no successor to reopen. If one was
 * persisted anyway and is reopened without the seed, the restart can no longer
 * commit: recovery withdraws the intent and tells that session where the
 * previous one is. When there is no successor transcript at all, reopening the
 * previous session withdraws the intent once the process that ran the restart
 * has provably exited, since only that process could still write the seed.
 * A settled intent is removed the next time the previous session is opened.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import { modeStatePath, sessionStateDir } from "../gjc-runtime/session-layout";
import {
	ABSENT_MODE_STATE_DIGEST,
	modeStateDigest,
	runNativeStateCommand,
	STATE_CLEAR_PRECONDITION_FAILED_STATUS,
} from "../gjc-runtime/state-runtime";
import {
	readActiveEntriesStrict,
	readExistingStateForMutation,
	removeFileAudited,
	withWorkflowStateLock,
	workflowEnvelopeChecksumStatus,
	writeJsonAtomic,
} from "../gjc-runtime/state-writer";
import {
	getUltragoalPaths,
	getUltragoalRunCompletionState,
	readUltragoalPlan,
	retireUltragoalPlan,
	withExistingUltragoalPlanOwnership,
} from "../gjc-runtime/ultragoal-runtime";
import { observeProcess, processIncarnation } from "../sdk/broker/process-incarnation";
import { loadEntriesFromFile } from "../session/session-manager";
import {
	getSkillActiveStatePaths,
	listActiveSkills,
	readVisibleSkillActiveStateWithStatus,
	type SkillActiveEntry,
} from "../skill-state/active-state";
import { FRESH_AUDIT_RESTART_MESSAGE_TYPE } from "./evidence";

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
}

/**
 * A run a restart supersedes, identified by its active entry's `activated_at`
 * stamp and the digest of its mode state file. Every write of a mode state
 * sets a new `updated_at`, so a run whose mode state was written after the
 * restart began (a new run, or the old one advanced) no longer matches and is
 * never closed. A workflow publishes the stamped projection after its mode
 * state, so a stamp that changed over an unchanged digest is the same run
 * re-projected (a same-phase `gjc ralplan` call only re-projects); it is
 * cleared under its current stamp.
 */
export interface SupersedeTarget {
	skill: SupersededSkill;
	activatedAt?: string;
	/** `modeStateDigest` of the run's mode state when the restart began. */
	stateSha256?: string;
	/** Digest of the authoritative ultragoal goals.json, when present. */
	planSha256?: string;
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

/** Notice shown in a successor reopened without its seed. */
export const FRESH_AUDIT_RESTART_INTERRUPTED_MESSAGE_TYPE = "fresh-audit-restart-interrupted";

/** Warning shown in a reopened session whose recovered cleanup left a superseded run open or unconfirmed. */
export const FRESH_AUDIT_RESTART_RECOVERY_WARNING_MESSAGE_TYPE = "fresh-audit-restart-recovery-warning";

/**
 * Directory, in a source session's workflow state, holding one intent file per
 * restart from it (named by the restart's seed id), so overlapping restarts
 * from the same source never replace or remove each other's intent.
 */
const INTENT_DIR = "fresh-audit-restart-cleanup";
const POINTER_FILE = "fresh-audit-restart-source.json";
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
	/** Transcript whose durable seed commits the intent; without one the intent never commits. */
	successorSessionFile?: string;
	/** `seedId` of the restart's seed; only a seed carrying it commits the intent. */
	seedId: string;
	/**
	 * Process that ran the restart, the only one that can write its seed. Once it
	 * has provably exited and no successor transcript exists, the restart can
	 * never commit.
	 */
	owner: FreshAuditRestartOwner;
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

export interface FreshAuditRestartOwner {
	host: string;
	pid: number;
	/** OS process start identity, so a reused pid is not taken for the restart's process. */
	incarnation?: string;
}

function isRestartOwner(value: unknown): value is FreshAuditRestartOwner {
	return (
		isRecord(value) &&
		isNonEmptyString(value.host) &&
		Number.isSafeInteger(value.pid) &&
		(value.pid as number) > 0 &&
		(value.incarnation === undefined || isNonEmptyString(value.incarnation))
	);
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
}

export type FreshAuditRestartCleanupRecovery =
	| { status: "completed" | "retry_pending"; intent: FreshAuditRestartCleanupIntent; outcome: SupersedeOutcome }
	/** The seed is not on disk yet; the intent stays pending and closes nothing. */
	| { status: "uncommitted"; intent: FreshAuditRestartCleanupIntent }
	/** The successor was reopened without its seed, so the restart can never commit; the intent was withdrawn. */
	| { status: "abandoned"; intent: FreshAuditRestartCleanupIntent }
	/**
	 * The restart's process exited before any successor transcript was written,
	 * so it can never commit; the previous session withdrew the intent.
	 */
	| { status: "withdrawn"; intent: FreshAuditRestartCleanupIntent }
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
		(value.planSha256 === undefined ||
			(value.skill === "ultragoal" &&
				typeof value.planSha256 === "string" &&
				/^[a-f0-9]{64}$/.test(value.planSha256))) &&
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

async function readJson(filePath: string): Promise<unknown> {
	try {
		return await Bun.file(filePath).json();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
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
	const raw = await readJson(filePath);
	if (raw === undefined) return undefined;
	if (
		!isRecord(raw) ||
		raw.version !== 1 ||
		raw.kind !== "fresh_audit_restart_cleanup" ||
		raw.sourceSessionId !== sessionId ||
		!isNonEmptyString(raw.sourceArtifact) ||
		!isNonEmptyString(raw.successorSessionId) ||
		raw.successorSessionId === sessionId ||
		(raw.successorSessionFile !== undefined && !isNonEmptyString(raw.successorSessionFile)) ||
		raw.seedId !== seedId ||
		!isRestartOwner(raw.owner) ||
		!isDateString(raw.createdAt) ||
		(raw.runs !== "unknown" && !(Array.isArray(raw.runs) && raw.runs.every(isSupersedeTarget))) ||
		(raw.status !== "pending" && raw.status !== "complete") ||
		(raw.completedAt !== undefined && !isDateString(raw.completedAt)) ||
		(raw.completedBy !== undefined && !isNonEmptyString(raw.completedBy)) ||
		(raw.outcome !== undefined && !isSupersedeOutcome(raw.outcome, sessionId)) ||
		(raw.lastAttempt !== undefined &&
			(!isRecord(raw.lastAttempt) ||
				!isDateString(raw.lastAttempt.at) ||
				!isNonEmptyString(raw.lastAttempt.by) ||
				!isSupersedeOutcome(raw.lastAttempt.outcome, sessionId)))
	) {
		throw new Error(`restart cleanup intent at ${filePath} is malformed`);
	}
	return raw as unknown as FreshAuditRestartCleanupIntent;
}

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
	let names: string[];
	try {
		names = await fs.readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { intents: [], failed: [] };
		throw error;
	}
	const intents: FreshAuditRestartCleanupIntent[] = [];
	const failed: Array<{ location: string; error: string }> = [];
	for (const name of names) {
		// The atomic writer's temporary files live here too until they are renamed.
		if (!name.endsWith(".json")) continue;
		const location = path.join(dir, name);
		const seedId = name.slice(0, -".json".length);
		try {
			if (!SEED_ID.test(seedId)) throw new Error(`restart cleanup intent at ${location} is malformed`);
			const intent = await readRestartCleanupIntent(cwd, sessionId, seedId);
			if (intent) intents.push(intent);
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
	const raw = await readJson(filePath);
	if (raw === undefined) return undefined;
	if (
		!isRecord(raw) ||
		raw.version !== 1 ||
		raw.kind !== "fresh_audit_restart_source" ||
		!isNonEmptyString(raw.sourceSessionId) ||
		raw.sourceSessionId === sessionId ||
		raw.successorSessionId !== sessionId ||
		typeof raw.seedId !== "string" ||
		!SEED_ID.test(raw.seedId)
	) {
		throw new Error(`restart source pointer at ${filePath} is malformed`);
	}
	return raw as unknown as FreshAuditRestartSourcePointer;
}

const writerOptions = (cwd: string, sessionId: string, verb: string) => ({
	cwd,
	audit: { category: "state" as const, verb, owner: "gjc-runtime" as const, sessionId },
});

async function removeIfPresent(cwd: string, filePath: string, sessionId: string): Promise<void> {
	await removeFileAudited(filePath, {
		cwd,
		audit: { category: "prune", verb: "remove", owner: "gjc-runtime", sessionId },
	});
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
	const reportUnconfirmed = (skills: readonly SupersededSkill[], error: string, retryPlan = false) => {
		for (const skill of skills) {
			const kind = retryPlan && planTarget?.unprojected && skill === planTarget.skill ? "close" : "unconfirmed";
			outcome.failed.push({ skill, sessionId, error, kind });
		}
	};
	let live: SkillActiveEntry[];
	try {
		const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
		live = listActiveSkills(read.state);
		const visible = new Set(live.map(entry => entry.skill));
		const unconfirmed = SUPERSEDED_ON_RESTART.filter(skill => !visible.has(skill));
		const snapshot = getSkillActiveStatePaths(cwd, sessionId).sessionPath;
		if (read.status === "failed") {
			// Unreadable state cannot name its runs; report it against every workflow it may hold.
			reportUnconfirmed(SUPERSEDED_ON_RESTART, `workflow state at ${snapshot} is unreadable`, true);
			return outcome;
		}
		if (read.status === "recovered") {
			reportUnconfirmed(
				unconfirmed,
				`workflow snapshot at ${snapshot} is unreadable; a legacy run recorded only there cannot be ruled out`,
			);
		} else if (read.status === "unresolved") {
			reportUnconfirmed(
				unconfirmed,
				`workflow snapshot at ${snapshot} lists active rows without per-skill entries; they may be legacy runs`,
			);
		}
	} catch (error) {
		reportUnconfirmed(SUPERSEDED_ON_RESTART, error instanceof Error ? error.message : String(error), true);
		return outcome;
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
		const target =
			targets.find(target => target.skill === skill && target.activatedAt === entry.activated_at) ??
			(await sameGenerationTarget(cwd, sessionId, skill, targets));
		if (!target) {
			if (targets.some(target => target.skill === skill)) {
				outcome.failed.push({
					skill,
					...(entry.phase ? { phase: entry.phase } : {}),
					sessionId,
					error: "the run was written after the restart, so it was left open; close it if it is the superseded run",
					kind: "unconfirmed",
				});
			}
			continue;
		}
		const phase = entry.phase ? { phase: entry.phase } : {};
		if (!entry.activated_at || !target.stateSha256) {
			// Without both the clear cannot be bound to this run.
			outcome.failed.push({
				skill,
				...phase,
				sessionId,
				error: entry.activated_at
					? "the run's mode state could not be read when the restart began, so it cannot be told apart from a later run and was left open; close it if it is the superseded run"
					: "the run has no activation timestamp, so it cannot be told apart from a later run and was left open; close it if it is the superseded run",
				kind: "unconfirmed",
			});
			continue;
		}
		let activatedAt = entry.activated_at;
		let { error, changed } = await clearRun(
			cwd,
			sessionId,
			skill,
			activatedAt,
			target.stateSha256,
			target.planSha256,
		);
		for (let attempt = 0; changed && attempt < MAX_RESTAMPED_CLEARS; attempt++) {
			// A delayed projection re-stamps the entry of the same run; its unchanged mode state proves it.
			const restamped = await restampedActivation(cwd, sessionId, skill, activatedAt, target.stateSha256);
			if (!restamped) break;
			activatedAt = restamped;
			({ error, changed } = await clearRun(
				cwd,
				sessionId,
				skill,
				activatedAt,
				target.stateSha256,
				target.planSha256,
			));
		}
		if (changed) {
			// Closed by someone else between the check and the clear. An ultragoal counts as closed only
			// once its exact plan is retired too, as a concurrent recovery of this restart leaves it;
			// that is checked under the plan's ownership lock.
			let closedElsewhere = false;
			if (target.planSha256) {
				try {
					closedElsewhere = (await retireAlreadyClearedUltragoal(cwd, sessionId, target.planSha256)) === "retired";
				} catch (caught) {
					const message = caught instanceof Error ? caught.message : String(caught);
					outcome.failed.push({ skill, ...phase, sessionId, error: message, kind: "close" });
					continue;
				}
			} else {
				closedElsewhere = !(await stillLive(cwd, sessionId, skill));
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
			});
			continue;
		}
		if (error === undefined && (await runStillLive(cwd, sessionId, skill, activatedAt))) {
			// The clear reported success, but the run is still projected as live: it was not closed.
			error = "the clear reported success but the run's active entry is still live";
		}
		if (error !== undefined) {
			outcome.failed.push({ skill, ...phase, sessionId, error, kind: "close" });
			continue;
		}
		outcome.superseded.push({
			skill,
			...phase,
			sessionId,
			reason: `superseded by restart from audit ${sourceArtifact}`,
		});
	}
	// Runs with no active entry: those captured so, or, when nothing could be captured, every workflow,
	// since an empty projection read now does not show that no run remains.
	const unprojected =
		targets === "unknown"
			? SUPERSEDED_ON_RESTART
			: targets.filter(target => target.unprojected).map(target => target.skill);
	for (const skill of unprojected) {
		if (skill === planTarget?.skill || live.some(entry => entry.skill === skill)) continue;
		// Already reported as a run the snapshot could not rule out.
		if (outcome.failed.some(failure => failure.skill === skill)) continue;
		if (!(await modeStateMayBeActive(cwd, sessionId, skill))) continue;
		outcome.failed.push({
			skill,
			sessionId,
			error: "its mode state is active but has no active-state entry, so the run cannot be identified and was left open; close it if it is the superseded run",
			kind: "unconfirmed",
		});
	}
	const planFailure = outcome.failed.find(failure => failure.skill === "ultragoal");
	if (
		planTarget?.planSha256 &&
		(planTarget.unprojected || (planTarget.activatedAt && !live.some(entry => entry.skill === "ultragoal"))) &&
		planFailure?.kind !== "close" &&
		!outcome.superseded.some(entry => entry.skill === "ultragoal")
	) {
		const reportPlanFailure = (kind: SupersedeFailure["kind"], error: string) => {
			if (planFailure) Object.assign(planFailure, { kind, error });
			else outcome.failed.push({ skill: "ultragoal", sessionId, error, kind });
		};
		try {
			const retirement = await retireAlreadyClearedUltragoal(
				cwd,
				sessionId,
				planTarget.planSha256,
				planTarget.unprojected ? planTarget.stateSha256 : undefined,
			);
			if (retirement === "retired") {
				outcome.superseded.push({
					skill: "ultragoal",
					sessionId,
					reason: `superseded by restart from audit ${sourceArtifact}`,
				});
			} else if (planTarget.unprojected) {
				if (retirement === "plan-changed") {
					reportPlanFailure(
						"unconfirmed",
						"the ultragoal plan changed since the restart began and was left untouched",
					);
				} else {
					// The exact plan still exists, so a projection conflict must not settle its retirement.
					reportPlanFailure(
						"close",
						(await modeStateMayBeActive(cwd, sessionId, "ultragoal"))
							? "its mode state is active, so the run was left open with its plan; close it if it is the superseded run"
							: "the ultragoal projection was not confirmed inactive, so its plan was left untouched",
					);
				}
			}
		} catch (error) {
			reportPlanFailure("close", error instanceof Error ? error.message : String(error));
		}
	}
	return outcome;
}

/**
 * Clears of one run retried after its entry was re-stamped. Each retry needs a new stamp
 * over the same mode state, so this only bounds a projection that keeps being republished.
 */
const MAX_RESTAMPED_CLEARS = 3;

/**
 * One compare-and-clear of the run activated at `activatedAt` whose mode state had digest
 * `stateSha256` when the restart began. `changed` when the clear's precondition failed: the
 * entry or the mode state is no longer that.
 */
async function clearRun(
	cwd: string,
	sessionId: string,
	skill: SupersededSkill,
	activatedAt: string,
	stateSha256: string,
	planSha256?: string,
): Promise<{ error?: string; changed: boolean }> {
	const clear = async () => {
		let beforeClear: (() => Promise<void>) | undefined;
		if (skill === "ultragoal") {
			const currentPlan = await modeStateDigest(getUltragoalPaths(cwd, sessionId).goalsPath);
			if (currentPlan !== (planSha256 ?? ABSENT_MODE_STATE_DIGEST)) {
				const plan = await readUltragoalPlan(cwd, sessionId);
				if (!planSha256 || plan?.supersededPlanSha256 !== planSha256) {
					return { changed: true, error: "the ultragoal plan changed since the restart began" };
				}
			}
			if (planSha256) beforeClear = () => retireUltragoalPlan(cwd, sessionId, planSha256);
		}
		// Read before the recorded-clear check, so a write landing in between changes the digest.
		const current = await modeStateDigest(modeStatePath(cwd, sessionId, skill));
		const recorded = await clearAlreadyRecorded(cwd, sessionId, skill);
		// The clear re-checks both under the state lock, so a run started after this check stays
		// open. An interrupted clear already rewrote the mode state; it is bound to that state.
		const args = [
			"clear",
			"--mode",
			skill,
			"--session-id",
			sessionId,
			"--expect-activated-at",
			activatedAt,
			"--expect-state-sha256",
			recorded ? current : stateSha256,
		];
		if (recorded) args.push("--force");
		const result = await runNativeStateCommand(args, cwd, { beforeClear });
		const changed = result.status === STATE_CLEAR_PRECONDITION_FAILED_STATUS;
		if (result.status === 0) return { changed };
		return { changed, error: (result.stderr ?? "").trim() || `exit ${result.status}` };
	};
	try {
		// The owner lock excludes create and reconcile, including publication of a stale
		// active projection. Inside both clear guards, retire the plan before clearing it.
		// With no plan directory there is no plan to retire; the lock would create one.
		if (skill !== "ultragoal") return await clear();
		return await withExistingUltragoalPlanOwnership(cwd, sessionId, async goalsPath =>
			goalsPath === undefined && planSha256
				? { changed: true, error: "the ultragoal plan changed since the restart began" }
				: clear(),
		);
	} catch (caught) {
		return { changed: false, error: caught instanceof Error ? caught.message : String(caught) };
	}
}

/**
 * Retire an exact plan whose projection was already cleared or never published.
 */
async function retireAlreadyClearedUltragoal(
	cwd: string,
	sessionId: string,
	planSha256: string,
	unprojectedStateSha256?: string,
): Promise<"retired" | "plan-changed" | "projection-open"> {
	const statePath = modeStatePath(cwd, sessionId, "ultragoal");
	return withExistingUltragoalPlanOwnership(cwd, sessionId, async goalsPath =>
		goalsPath === undefined
			? "plan-changed"
			: withWorkflowStateLock(
					statePath,
					async () => {
						const live = await stillLive(cwd, sessionId, "ultragoal");
						if (live && unprojectedStateSha256 === undefined) return "projection-open";
						const plan = await readUltragoalPlan(cwd, sessionId);
						if (plan?.supersededPlanSha256 === planSha256) return live ? "projection-open" : "retired";
						if ((await modeStateDigest(goalsPath)) !== planSha256) return "plan-changed";
						if (live) return "projection-open";
						const unprojected =
							unprojectedStateSha256 !== undefined &&
							(await modeStateDigest(statePath)) === unprojectedStateSha256 &&
							!(await modeStateMayBeActive(cwd, sessionId, "ultragoal"));
						if (!unprojected && !(await clearAlreadyRecorded(cwd, sessionId, "ultragoal"))) {
							return "projection-open";
						}
						await retireUltragoalPlan(cwd, sessionId, planSha256);
						return "retired";
					},
					{ cwd },
				),
	);
}

/**
 * The target of `skill` for a live entry whose `activated_at` matches none: the workflow
 * persists its mode state before it publishes the projection, so a projection published
 * after the restart began re-stamps the same run. The run is that target only while its
 * mode state still has the captured digest; every write of a mode state sets a new
 * `updated_at`, so a later write or a new run changes it.
 */
async function sameGenerationTarget(
	cwd: string,
	sessionId: string,
	skill: SupersededSkill,
	targets: readonly SupersedeTarget[],
): Promise<SupersedeTarget | undefined> {
	const target = targets.find(target => target.skill === skill && target.stateSha256 !== undefined);
	if (!target) return undefined;
	const current = await modeStateDigest(modeStatePath(cwd, sessionId, skill)).catch(() => undefined);
	return current === target.stateSha256 ? target : undefined;
}

/**
 * The live entry's new `activated_at` after a clear of the run stamped `previous` failed its
 * precondition, when only the projection changed: the mode state still has digest
 * `stateSha256`. Undefined when the mode state changed or the state cannot be read.
 */
async function restampedActivation(
	cwd: string,
	sessionId: string,
	skill: SupersededSkill,
	previous: string,
	stateSha256: string,
): Promise<string | undefined> {
	try {
		if ((await modeStateDigest(modeStatePath(cwd, sessionId, skill))) !== stateSha256) return undefined;
		const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
		if (read.status === "failed") return undefined;
		const stamp = listActiveSkills(read.state).find(entry => entry.skill === skill)?.activated_at;
		return stamp && stamp !== previous ? stamp : undefined;
	} catch {
		return undefined;
	}
}

/** True when the mode state of `skill` is active, or cannot be read and so may be. */
async function modeStateMayBeActive(cwd: string, sessionId: string, skill: SupersededSkill): Promise<boolean> {
	try {
		const read = await readExistingStateForMutation(modeStatePath(cwd, sessionId, skill));
		return read.kind === "corrupt" || (read.kind === "valid" && read.value.active === true);
	} catch {
		return true;
	}
}

function supersedeTargets(
	live: readonly SkillActiveEntry[],
	digests: Record<SupersededSkill, string | undefined>,
): SupersedeTarget[] {
	const targets: SupersedeTarget[] = [];
	for (const entry of live) {
		if (!(SUPERSEDED_ON_RESTART as readonly string[]).includes(entry.skill)) continue;
		const skill = entry.skill as SupersededSkill;
		const stateSha256 = digests[skill];
		targets.push({
			skill,
			...(entry.activated_at ? { activatedAt: entry.activated_at } : {}),
			...(stateSha256 ? { stateSha256 } : {}),
		});
	}
	return targets;
}

/** True when the workflow state still shows a live run of `skill`; unreadable state counts as live. */
async function stillLive(cwd: string, sessionId: string, skill: SupersededSkill): Promise<boolean> {
	try {
		const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
		return read.status === "failed" || listActiveSkills(read.state).some(entry => entry.skill === skill);
	} catch {
		return true;
	}
}

/**
 * True when the run activated at `activatedAt` is still live after its clear;
 * state that cannot be read counts as live. When the snapshot is unreadable and
 * no entry is left (`failed`), the run's own per-skill entry decides: this
 * cleanup reported what such a snapshot may hide before it cleared anything.
 */
async function runStillLive(
	cwd: string,
	sessionId: string,
	skill: SupersededSkill,
	activatedAt: string,
): Promise<boolean> {
	const isRun = (entry: SkillActiveEntry) =>
		entry.skill === skill && entry.active !== false && entry.activated_at === activatedAt;
	try {
		const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
		if (read.status === "failed") return (await readActiveEntriesStrict(cwd, { sessionId })).some(isRun);
		return listActiveSkills(read.state).some(isRun);
	} catch {
		return true;
	}
}

/** True when the mode state is exactly what `gjc state clear` writes before it retires the active entry. */
async function clearAlreadyRecorded(cwd: string, sessionId: string, skill: SupersededSkill): Promise<boolean> {
	const read = await readExistingStateForMutation(modeStatePath(cwd, sessionId, skill));
	return (
		read.kind === "valid" &&
		read.value.active === false &&
		read.value.current_phase === "complete" &&
		workflowEnvelopeChecksumStatus(read.value) === "match"
	);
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
		// Read digests before the activation stamps so a concurrent write fails the clear's compare guards.
		// Unreadable digests are left out: they can be reported, never cleared.
		const ralplanSha256 = await modeStateDigest(modeStatePath(cwd, sessionId, "ralplan")).catch(() => undefined);
		const captureUltragoal = async (goalsPath: string | undefined) => {
			// An absent plan directory is a snapshot: a plan created afterwards is a later run.
			const planSha256 =
				goalsPath === undefined ? undefined : await modeStateDigest(goalsPath).catch(() => undefined);
			const ultragoalSha256 = await modeStateDigest(modeStatePath(cwd, sessionId, "ultragoal")).catch(
				() => undefined,
			);
			const read = await readVisibleSkillActiveStateWithStatus(cwd, sessionId);
			const live = listActiveSkills(read.state);
			let unprojected = false;
			if (read.status !== "failed" && !live.some(entry => entry.skill === "ultragoal")) {
				unprojected = await modeStateMayBeActive(cwd, sessionId, "ultragoal");
				if (!unprojected && planSha256 && planSha256 !== ABSENT_MODE_STATE_DIGEST) {
					// The producer commits the plan before either of its projections. An unreadable plan
					// names no run to close and must not cost the capture of the other workflows.
					const plan = await readUltragoalPlan(cwd, sessionId).catch(() => null);
					unprojected =
						!!plan &&
						!plan.supersededPlanSha256 &&
						getUltragoalRunCompletionState(plan).incompleteGoals.length > 0;
				}
			}
			return { status: read.status, live, planSha256, ultragoalSha256, unprojected };
		};
		// A reconciliation already holding the plan must finish publishing before we capture its digest.
		const { status, live, planSha256, ultragoalSha256, unprojected } = await withExistingUltragoalPlanOwnership(
			cwd,
			sessionId,
			captureUltragoal,
		);
		if (status === "failed") return "unknown";
		const digests = { ralplan: ralplanSha256, ultragoal: ultragoalSha256 };
		const targets = supersedeTargets(live, digests);
		// An interrupted workflow may persist the run but never publish its active entry.
		for (const skill of SUPERSEDED_ON_RESTART) {
			if (targets.some(target => target.skill === skill)) continue;
			if (!(skill === "ultragoal" ? unprojected : await modeStateMayBeActive(cwd, sessionId, skill))) continue;
			const stateSha256 = digests[skill];
			targets.push({ skill, ...(stateSha256 ? { stateSha256 } : {}), unprojected: true });
		}
		const ultragoal = targets.find(target => target.skill === "ultragoal");
		if (ultragoal && planSha256 && planSha256 !== ABSENT_MODE_STATE_DIGEST) ultragoal.planSha256 = planSha256;
		if (status === "absent" && targets.length === 0) return undefined;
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
	successorSessionFile: string | undefined;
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
		...(input.successorSessionFile ? { successorSessionFile: input.successorSessionFile } : {}),
		seedId: input.seedId,
		owner: currentRestartOwner(),
		createdAt: new Date().toISOString(),
		runs,
		status: "pending",
	};
	try {
		await writeJsonAtomic(
			restartCleanupIntentPath(cwd, sourceSessionId, input.seedId),
			intent,
			writerOptions(cwd, sourceSessionId, "write"),
		);
		const pointer: FreshAuditRestartSourcePointer = {
			version: 1,
			kind: "fresh_audit_restart_source",
			sourceSessionId,
			successorSessionId,
			seedId: input.seedId,
		};
		await writeJsonAtomic(
			restartSourcePointerPath(cwd, successorSessionId),
			pointer,
			writerOptions(cwd, successorSessionId, "write"),
		);
	} catch (error) {
		await abandonRestartCleanup(cwd, intent).catch(() => {});
		throw error;
	}
	return intent;
}

function currentRestartOwner(): FreshAuditRestartOwner {
	const incarnation = processIncarnation(process.pid);
	return { host: os.hostname(), pid: process.pid, ...(incarnation ? { incarnation } : {}) };
}

/**
 * Whether the restart of `intent` can no longer write its seed: the process
 * that ran it, on this host, has provably exited (the same proof session
 * ownership uses), and no successor transcript exists. Exit is proven first:
 * only then can the transcript no longer appear, so a seed written just
 * before the exit is always seen. Anything less certain (another host, an
 * unreadable process, a transcript on disk) keeps the intent.
 */
async function restartCanNeverCommit(intent: FreshAuditRestartCleanupIntent): Promise<boolean> {
	if (intent.owner.host !== os.hostname()) return false;
	if (observeProcess(intent.owner.pid, intent.owner.incarnation) !== "exited") return false;
	if (intent.successorSessionFile) {
		try {
			await fs.lstat(intent.successorSessionFile);
			return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return true;
}

/**
 * Withdraw an intent whose restart failed before its seed was committed. Only
 * this restart's own files are removed: another restart's intent from the
 * same source is a different file.
 */
export async function abandonRestartCleanup(cwd: string, intent: FreshAuditRestartCleanupIntent): Promise<void> {
	// The intent first: a pointer left behind removes itself once it finds no pending intent.
	await removeIfPresent(
		cwd,
		restartCleanupIntentPath(cwd, intent.sourceSessionId, intent.seedId),
		intent.sourceSessionId,
	);
	await removeIfPresent(cwd, restartSourcePointerPath(cwd, intent.successorSessionId), intent.successorSessionId);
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
		/**
		 * Tell the user about runs left open or unconfirmed. The intent settles only after
		 * this succeeds; a failure keeps it pending, so the next reopen reports them again.
		 */
		onUnresolved?: (outcome: SupersedeOutcome) => Promise<void> | void;
	} = {},
): Promise<{ outcome: SupersedeOutcome; settled: boolean }> {
	const outcome = await supersedeActiveWorkflows(cwd, intent.sourceSessionId, intent.sourceArtifact, intent.runs);
	const at = new Date().toISOString();
	let settled = outcome.failed.every(failure => failure.kind !== "close");
	if (outcome.failed.length > 0 && options.onUnresolved) {
		try {
			await options.onUnresolved(outcome);
		} catch (error) {
			settled = false;
			logger.warn("Could not report restart cleanup left unresolved; a later reopen reports it again", {
				sourceSessionId: intent.sourceSessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const record: FreshAuditRestartCleanupIntent = settled
		? { ...intent, status: "complete", completedAt: at, completedBy, outcome, lastAttempt: undefined }
		: { ...intent, status: "pending", lastAttempt: { at, by: completedBy, outcome } };
	try {
		await writeJsonAtomic(
			restartCleanupIntentPath(cwd, intent.sourceSessionId, intent.seedId),
			record,
			writerOptions(cwd, intent.sourceSessionId, settled ? "complete" : "write"),
		);
		if (settled) {
			await removeIfPresent(
				cwd,
				restartSourcePointerPath(cwd, intent.successorSessionId),
				intent.successorSessionId,
			);
		}
	} catch (error) {
		// The clears ran; a still-pending intent makes the next reopen retry the recorded runs that are still live.
		logger.warn("Could not record restart cleanup completion", {
			sourceSessionId: intent.sourceSessionId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return { outcome, settled };
}

/** Whether the successor transcript on disk holds this restart's seed, the intent's commit point. */
export async function seedIsDurable(
	intent: Pick<
		FreshAuditRestartCleanupIntent,
		"seedId" | "sourceSessionId" | "sourceArtifact" | "successorSessionId" | "successorSessionFile"
	>,
): Promise<boolean> {
	if (!intent.successorSessionFile) return false;
	const entries = await loadEntriesFromFile(intent.successorSessionFile);
	const [header] = entries;
	if (header?.type !== "session" || header.id !== intent.successorSessionId) return false;
	return entries.some(entry => {
		if (entry.type !== "custom_message" || entry.customType !== FRESH_AUDIT_RESTART_MESSAGE_TYPE) return false;
		const details = entry.details as
			| { seedId?: unknown; sourceSessionId?: unknown; sourceArtifact?: unknown }
			| undefined;
		return (
			details?.seedId === intent.seedId &&
			details.sourceSessionId === intent.sourceSessionId &&
			details.sourceArtifact === intent.sourceArtifact
		);
	});
}

/** One line for a run a cleanup could not close or confirm closed, with how to close it. */
export function renderSupersedeFailure(failure: SupersedeFailure): string {
	const description = `Could not close live ${failure.skill} run of session ${failure.sessionId}: ${failure.error}.`;
	if (failure.skill === "ultragoal") {
		return failure.kind === "close"
			? `${description} Reopen either session to retry retirement; clearing the workflow projection alone does not retire its plan.`
			: `${description} Check whether the run belongs to the old session before resuming it.`;
	}
	// An unconfirmed run may be a newer one, so only a failed close of the superseded run suggests `--force`.
	const clear = `gjc state clear --mode ${failure.skill} --session-id ${failure.sessionId}${failure.kind === "close" ? " --force" : ""}`;
	return `${description} ${failure.kind === "close" ? `Close it with \`${clear}\` if it is stale.` : `Check it first, and close it with \`${clear}\` only if it is the superseded run.`}`;
}

/** Warning for a reopened session whose recovered restart cleanup left runs open or unconfirmed. */
export function renderRecoveredCleanupWarning(
	intent: FreshAuditRestartCleanupIntent,
	outcome: SupersedeOutcome,
): string {
	const skills = [...new Set(outcome.failed.map(failure => failure.skill))].join(", ");
	return [
		`Warning: finishing the restart from fresh audit ${intent.sourceArtifact} could not close or confirm closed the live ${skills} run(s) of session ${intent.sourceSessionId}; do not resume them.`,
		...outcome.failed.map(renderSupersedeFailure),
	].join("\n");
}

/** Notice for a successor reopened without its seed. */
export function renderInterruptedRestartNotice(intent: FreshAuditRestartCleanupIntent): string {
	return [
		`This session was started by a restart from fresh audit ${intent.sourceArtifact}, which was interrupted before the restart seed was written, so it carries no context from that restart.`,
		`The previous session ${intent.sourceSessionId} was left unchanged, including its workflow runs. Resume it, or run the restart from its audit again.`,
	].join("\n");
}

/**
 * Finish any restart cleanup left pending for `sessionId`, as the session the
 * restart replaced or as its successor. Run when a session is opened or
 * resumed. An intent whose seed is not durable closes nothing: it stays
 * pending while the successor may still be written, and is withdrawn once the
 * successor itself is reopened without it, or once the previous session finds
 * that the seed can never be written ({@link restartCanNeverCommit}). The
 * previous session also drops its settled intents.
 */
export async function recoverRestartCleanup(
	cwd: string,
	sessionId: string,
	options: {
		/** Tell the reopened successor; the intent is withdrawn only after this succeeds. */
		onAbandon?: (intent: FreshAuditRestartCleanupIntent) => Promise<void> | void;
		/** Tell the reopened session about runs the cleanup left open or unconfirmed; see {@link completeRestartCleanup}. */
		onUnresolved?: (intent: FreshAuditRestartCleanupIntent, outcome: SupersedeOutcome) => Promise<void> | void;
	} = {},
): Promise<FreshAuditRestartCleanupRecovery[]> {
	const results: FreshAuditRestartCleanupRecovery[] = [];
	const fail = (location: string, error: unknown) =>
		results.push({ status: "failed", location, error: error instanceof Error ? error.message : String(error) });
	// As the source: every restart from it that is still pending, each its own intent, read on its own.
	const pending: FreshAuditRestartCleanupIntent[] = [];
	try {
		const own = await readRestartCleanupIntentsIsolated(cwd, sessionId);
		for (const failure of own.failed) results.push({ status: "failed", ...failure });
		for (const intent of own.intents) {
			if (intent.status === "pending") {
				pending.push(intent);
				continue;
			}
			// Settled: nothing reads it again, so the previous session drops it when it is next opened.
			try {
				await removeIfPresent(cwd, restartCleanupIntentPath(cwd, sessionId, intent.seedId), sessionId);
			} catch (error) {
				fail(restartCleanupIntentPath(cwd, sessionId, intent.seedId), error);
			}
		}
	} catch (error) {
		fail(restartCleanupIntentDir(cwd, sessionId), error);
	}
	// As a successor: the one restart that created this session.
	try {
		const pointer = await readSourcePointer(cwd, sessionId);
		if (pointer) {
			const source = await readRestartCleanupIntent(cwd, pointer.sourceSessionId, pointer.seedId);
			if (source?.status === "pending" && source.successorSessionId === sessionId) pending.push(source);
			else await removeIfPresent(cwd, restartSourcePointerPath(cwd, sessionId), sessionId);
		}
	} catch (error) {
		fail(restartSourcePointerPath(cwd, sessionId), error);
	}
	// Each intent is recovered on its own: one that fails is left for the next open, the others still finish.
	for (const intent of pending) {
		try {
			await recoverOne(intent);
		} catch (error) {
			fail(restartCleanupIntentPath(cwd, intent.sourceSessionId, intent.seedId), error);
		}
	}
	return results;

	async function recoverOne(intent: FreshAuditRestartCleanupIntent): Promise<void> {
		if (!(await seedIsDurable(intent))) {
			// Reopening the successor means no process is still writing it; its seed will never land.
			if (intent.successorSessionId === sessionId) {
				await options.onAbandon?.(intent);
				await abandonRestartCleanup(cwd, intent);
				results.push({ status: "abandoned", intent });
			} else if (await restartCanNeverCommit(intent)) {
				await abandonRestartCleanup(cwd, intent);
				results.push({ status: "withdrawn", intent });
			} else {
				results.push({ status: "uncommitted", intent });
			}
			return;
		}
		const report = options.onUnresolved;
		const { outcome, settled } = await completeRestartCleanup(cwd, intent, sessionId, {
			...(report ? { onUnresolved: (unresolved: SupersedeOutcome) => report(intent, unresolved) } : {}),
		});
		if (outcome.failed.length > 0) {
			logger.warn("Restart cleanup could not close every superseded workflow", {
				sourceSessionId: intent.sourceSessionId,
				failed: outcome.failed,
			});
		}
		results.push({ status: settled ? "completed" : "retry_pending", intent, outcome });
	}
}
