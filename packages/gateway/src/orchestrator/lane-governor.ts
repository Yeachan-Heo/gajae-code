import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { LogLevel } from "@gajae-gateway/log";
import { type LaneCapacityDetail, ProtocolError } from "@gajae-gateway/protocol";
import { type LaneJobRecord, parseLaneJobRecord } from "@gajae-gateway/subsession";
import { DEFAULT_WORK_IDLE_RETIRE_MS, DEFAULT_WORK_MAX_LANES } from "../config";
import type { Store } from "../store";
import { runGit } from "./git-command";
import { sanitizeDiagnostic } from "./rebind";
import type { SessionPort } from "./session-port";

export const WORK_LANE_PREFIX = "work/task/";

/** Lane-job states after which a bound session is dead weight and may be retired by the sweep. */
const TERMINAL_JOB_STATES = new Set(["done", "aborted"]);
/**
 * Attempt end states the gateway recorded WITHOUT broker proof that the
 * operation stopped: a reaped wait (`attempt_ended`), a crash-left attempt
 * (`terminal_uncertain`), and a local `failed` (any exception on the request
 * path, including a status/transport error after an accepted send). Retiring
 * such a lane needs runtime evidence; only `completed` is broker-proven.
 */
/**
 * How long a dead-session sweep probe may wait for a slot in the shared gjc
 * command pool: one reconcile period. Its 10s timeout starts once it has the slot.
 */
export const DEAD_SWEEP_PROBE_QUEUE_MS = 60_000;
const UNPROVEN_END_STATES = new Set(["attempt_ended", "terminal_uncertain", "terminal_missing_receipt", "failed"]);

/**
 * Durable identity of one work lane job. The jobId is INJECTIVE: each
 * UTF-8 byte of the exact name becomes two hex digits, so distinct names
 * (Foo/foo, a.b/a_b) always map to distinct ids while staying within the
 * [a-z0-9-] jobId alphabet. 64-byte names cap at 128 hex chars + the prefix,
 * inside the schema's id length bound.
 */
export function laneJobIdentity(workName: string): { jobId: string; laneKey: string } {
	return { jobId: `lanejob-${Buffer.from(workName, "utf8").toString("hex")}`, laneKey: `work-${workName}` };
}

export function managedLaneBranchName(workName: string): string {
	return `work/${Buffer.from(workName, "utf8").toString("hex")}`;
}

export function managedLaneRepositoryPath(laneRoot: string, workName: string): string {
	return join(resolve(laneRoot), "repositories", Buffer.from(workName, "utf8").toString("hex"));
}

export function managedLaneWorktreePath(laneRoot: string, workName: string): string {
	return join(resolve(laneRoot), "lanes", Buffer.from(workName, "utf8").toString("hex"));
}

export function workSessionKey(name: string): string {
	return `${WORK_LANE_PREFIX}${name}`;
}

export interface ActiveLane {
	readonly name: string;
	readonly sessionKey: string;
	readonly sessionId: string;
	readonly lastActivityAt: string | null;
	readonly idleMs: number;
	/** Lane-job state; `unknown` when no job row exists, `corrupt` when the row cannot be parsed. */
	readonly state: string;
	/**
	 * True while the lane must not be retired: the durable job has an attempt
	 * without a recorded end, or the job record is corrupt and cannot prove
	 * there is none. Missing evidence is never "settled".
	 */
	readonly attemptOpen: boolean;
}

export type LaneRetireOutcome =
	| {
			readonly retired: true;
			readonly sessionKey: string;
			readonly sessionId: string;
			readonly closed: boolean;
			readonly forced?: boolean;
	  }
	| { readonly retired: false; readonly sessionKey: string; readonly reason: string };

export type SweepReason = "idle" | "job_done" | "job_aborted";

/** What a sweep observed when it nominated a lane; re-proven under the lane lock. */
export interface SweepNomination {
	readonly sessionId: string;
	readonly reason: SweepReason;
	/** The sweep's clock; the locked recheck evaluates fresh state at this time or later. */
	readonly now: number;
}

export type LaneForceRetireReason = "session_dead" | "session_disowned" | "operator_retired" | "operator_abandoned";
type ForceRetireSettlement = (name: string, opRef: string, reason: LaneForceRetireReason, endedAt: string) => boolean;

export interface LaneGovernorOptions {
	readonly database: Store;
	readonly sessionPort: SessionPort;
	/** Configured lane root used to prove managed repository ownership before deletion. */
	readonly laneRoot?: string;
	readonly maxLanes?: number;
	readonly idleRetireMs?: number;
	readonly now?: () => number;
	readonly log?: (line: string, level?: LogLevel) => void;
}

/**
 * Gateway-owned admission and retirement for asynchronous work lanes.
 *
 * Every lane is a bound `work/task/<name>` origin hosted by the private broker,
 * so the gateway can count, cap, and close them. Retirement is `session.close`
 * plus an epoch bump: the saved session stays in the broker index (deleting it
 * would trip gjc's global cleanup fence) while the next start/run for that
 * name creates a fresh session instead of resuming a stale one.
 */
export class LaneGovernor {
	readonly #database: Store;
	readonly #port: SessionPort;
	readonly #laneRoot: string | undefined;
	readonly maxLanes: number;
	readonly idleRetireMs: number;
	readonly #now: () => number;
	readonly #log: (line: string, level?: LogLevel) => void;
	#recoveryGate?: () => Promise<void>;
	#forceRetireSettlement?: ForceRetireSettlement;
	#stopped = false;
	readonly #mutations = new Set<Promise<LaneRetireOutcome>>();

	constructor(options: LaneGovernorOptions) {
		this.#database = options.database;
		this.#port = options.sessionPort;
		this.#laneRoot = options.laneRoot === undefined ? undefined : resolve(options.laneRoot);
		this.maxLanes = positiveInteger(options.maxLanes, DEFAULT_WORK_MAX_LANES, "maxLanes");
		this.idleRetireMs = positiveInteger(options.idleRetireMs, DEFAULT_WORK_IDLE_RETIRE_MS, "idleRetireMs");
		this.#now = options.now ?? (() => Date.now());
		this.#log = options.log ?? ((line, level) => console[level ?? "info"](line));
	}

	/** Installed by the sole attempt owner; recovery registration precedes retirement. */
	setRecoveryGate(gate: () => Promise<void>): void {
		this.#recoveryGate = gate;
		this.#stopped = false;
	}

	/** Installed by the attempt owner so forced retirement settles history and runtime atomically. */
	setForceRetireSettlement(settle: ForceRetireSettlement): void {
		this.#forceRetireSettlement = settle;
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		await Promise.allSettled([...this.#mutations]);
	}

	activeLanes(now = this.#now()): ActiveLane[] {
		return this.#database.bindings.workLaneRows().map((row) => {
			const name = row.origin_key.slice(WORK_LANE_PREFIX.length);
			const job = this.#job(name);
			const activityMs = row.last_activity_at ? Date.parse(row.last_activity_at) : Number.NaN;
			return {
				name,
				sessionKey: row.origin_key,
				sessionId: row.gjc_session_id,
				lastActivityAt: row.last_activity_at,
				idleMs: Number.isFinite(activityMs) ? Math.max(0, now - activityMs) : Number.POSITIVE_INFINITY,
				state: job === "corrupt" ? "corrupt" : (job?.state ?? "unknown"),
				attemptOpen: job === "corrupt" || (job?.attempts.some((attempt) => attempt.endedAt === undefined) ?? false),
			};
		});
	}

	/**
	 * A name that already owns a bound lane is always admitted (it resumes its
	 * own session). A new name past the cap is refused with the idlest lanes as
	 * retirement candidates, so the caller frees a slot deliberately.
	 * Quarantined lanes do not count against maxLanes.
	 */
	assertAdmission(name: string): void {
		const { jobId } = laneJobIdentity(name);
		if (this.#database.bindings.isQuarantined("work", jobId))
			throw new ProtocolError("verb_failed", "work lane belongs to a quarantined broker authority", {
				reasonCode: "broker_authority_quarantined",
				jobId,
				name,
			});
		const allLanes = this.activeLanes();
		// Filter out quarantined lanes from capacity count
		const lanes = allLanes.filter(
			(lane) => !this.#database.bindings.isQuarantined("work", laneJobIdentity(lane.name).jobId),
		);
		if (lanes.some((lane) => lane.name === name)) return;
		if (lanes.length < this.maxLanes) return;
		const detail: LaneCapacityDetail = {
			maxLanes: this.maxLanes,
			active: lanes.length,
			candidates: [...lanes]
				.sort((left, right) => right.idleMs - left.idleMs)
				.map((lane) => ({
					name: lane.name,
					idleMs: Number.isFinite(lane.idleMs) ? lane.idleMs : -1,
					state: lane.state,
				})),
		};
		throw new ProtocolError(
			"lane_capacity",
			`work lanes are at capacity (${lanes.length}/${this.maxLanes}); retire one with work.retire before starting ${name}`,
			detail,
		);
	}

	/**
	 * Serialized with the lane's short mutation lock, never its response wait.
	 * The binding identity observed
	 * by the caller (sweep snapshot, operator view) is re-proven under the lock:
	 * a lane that was reused or rebound meanwhile is left alone.
	 *
	 * `expected` carries the nominating snapshot: the session id it selected and
	 * the predicate it selected on. Both are re-proven under the lock; a lane
	 * reused on the same session (no longer idle, job no longer terminal) or
	 * rebound to a new one is left alone.
	 */
	retire(name: string, reason: string, expected?: SweepNomination): Promise<LaneRetireOutcome> {
		if (this.#database.bindings.isQuarantined("work", laneJobIdentity(name).jobId))
			return Promise.resolve({
				retired: false,
				sessionKey: workSessionKey(name),
				reason: "broker_authority_quarantined",
			});
		if (this.#stopped)
			return Promise.resolve({ retired: false, sessionKey: workSessionKey(name), reason: "gateway is stopping" });
		const task = (async () => {
			await this.#recoveryGate?.();
			if (this.#stopped)
				return { retired: false as const, sessionKey: workSessionKey(name), reason: "gateway is stopping" };
			return this.#retire(name, reason, expected);
		})();
		this.#mutations.add(task);
		void task.then(
			() => this.#mutations.delete(task),
			() => this.#mutations.delete(task),
		);
		return task;
	}

	#retire(name: string, reason: string, expected?: SweepNomination): Promise<LaneRetireOutcome> {
		const sessionKey = workSessionKey(name);
		if (this.#database.bindings.isQuarantined("work", laneJobIdentity(name).jobId))
			return Promise.resolve({ retired: false, sessionKey, reason: "broker_authority_quarantined" });
		// Refuse an unsettled lane now rather than queuing retirement behind its
		// turn; the same check repeats under the lock because a run may start
		// before we acquire it.
		const preflight = this.activeLanes().find((candidate) => candidate.name === name);
		if (preflight?.attemptOpen) return Promise.resolve(unsettled(sessionKey, preflight));
		return this.#port.runExclusive(sessionKey, async () => {
			if (this.#database.bindings.isQuarantined("work", laneJobIdentity(name).jobId))
				return { retired: false, sessionKey, reason: "broker_authority_quarantined" };
			if (this.#stopped) return { retired: false, sessionKey, reason: "gateway is stopping" };
			const lane = this.activeLanes(expected ? Math.max(expected.now, this.#now()) : undefined).find(
				(candidate) => candidate.name === name,
			);
			if (!lane) return { retired: false, sessionKey, reason: "no bound lane for that name" };
			if (expected && lane.sessionId !== expected.sessionId)
				return { retired: false, sessionKey, reason: `lane was rebound to ${lane.sessionId} since it was selected` };
			if (lane.attemptOpen) return unsettled(sessionKey, lane);
			if (expected && this.#sweepReason(lane) !== expected.reason)
				return { retired: false, sessionKey, reason: `lane no longer qualifies for ${expected.reason} retirement` };
			const job = this.#job(name);
			const record = job === "corrupt" ? undefined : job;
			// Try job record repo first, then owned binding repo, then process.cwd() fallback.
			// In broker mode: if there's no job record and no owned binding, the lane is an orphan.
			// In singleton mode: process.cwd() is safe (no broker enforcing repo matching).
			let repo = record?.lane.worktreePath;
			if (!repo) {
				repo = this.#database.bindings.workLaneRepoBySessionId(lane.sessionId);
			}
			if (!repo) {
				// No job record and no owned binding repo.
				// Check if we're in broker mode: if so, this is an orphan.
				// If not, fall back to process.cwd() (safe in singleton mode).
				if (this.#database.bindings.isBrokerMode()) {
					// Broker mode: cannot close safely without knowing the repo.
					this.#log(`lane_retire_failed name=${name} session=${lane.sessionId} reason=orphan_no_repo_found`);
					return { retired: false, sessionKey, reason: "orphan lane: no job record and no owned binding repo" };
				}
				// Singleton mode: safe to use process.cwd().
				repo = process.cwd();
			}
			// The ledger's last attempt ended, but only the broker knows whether
			// its operation actually reached a terminal state: a timed-out wait
			// or a crash-left attempt may still be running.
			const runtime = await this.#runtimeSettled(record, lane.sessionId, repo);
			if (!runtime.settled) return { retired: false, sessionKey, reason: runtime.reason };
			let closed = false;
			try {
				await this.#port.close({ sessionId: lane.sessionId, repo });
				closed = true;
			} catch (error) {
				// An unconfirmed close must not release the slot: a worker that is
				// still alive would then be uncounted, which is the exact failure
				// this governor exists to prevent. Only broker liveness proving the
				// session gone lets the binding clear.
				const detail = sanitizeDiagnostic(diagnostic(error));
				const liveness = await this.#safeLiveness(lane.sessionId, repo);
				if (liveness.live !== false && !liveness.disowned) {
					this.#log(
						`lane_close_failed name=${name} session=${lane.sessionId} detail=${detail} action=retained`,
						"error",
					);
					return {
						retired: false,
						sessionKey,
						reason: `session.close failed and the session is not proven gone: ${detail}`,
					};
				}
				this.#log(
					`lane_close_failed name=${name} session=${lane.sessionId} detail=${detail} action=session_gone`,
					"error",
				);
			}
			// A settled attempt can still own an open checks cycle. Left open, the checks
			// poller keeps re-steering red checks into a fresh session after retirement.
			// Settle it only once the session is closed or proven gone: a retained lane
			// must keep its checks monitoring.
			const lastAttempt = record?.attempts.at(-1);
			if (record?.state === "awaiting_checks" && lastAttempt) {
				const endedAt = new Date(this.#now()).toISOString();
				if (!this.#forceRetireSettlement?.(name, lastAttempt.opRef, "operator_retired", endedAt)) {
					const detail = "awaiting_checks cycle could not be settled";
					this.#log(`lane_retire_failed name=${name} opRef=${lastAttempt.opRef} reason=${detail}`);
					return { retired: false, sessionKey, reason: detail };
				}
			}
			// Only a non-forced operator retirement (no sweep nomination) deletes the
			// runtime-created worktree and branch. Unattended sweep/force retirement keeps
			// the durable lane path and its unpushed commits resumable.
			const repositoryPath = record?.lane.repositoryPath ?? record?.lane.repository;
			if (!expected && record?.lane.worktreePath && repositoryPath) {
				try {
					await this.#cleanupWorktree(
						name,
						lane.sessionId,
						record.lane.worktreePath,
						repositoryPath,
						record.lane.repositoryPath !== undefined,
					);
				} catch (error) {
					const detail = sanitizeDiagnostic(error instanceof Error ? error.message : String(error));
					this.#log(`lane_worktree_cleanup_failed name=${name} session=${lane.sessionId} reason=${detail}`, "error");
					return { retired: false, sessionKey, reason: `worktree cleanup failed: ${detail}` };
				}
			}

			this.#database.transaction((tx) => this.#database.bindings.rotateEpoch(tx, sessionKey));
			this.#log(`lane_retired name=${name} session=${lane.sessionId} reason=${reason} closed=${closed}`, "info");
			return { retired: true, sessionKey, sessionId: lane.sessionId, closed };
		});
	}

	/**
	 * Retires lanes whose job is terminal or that have been quiet past the idle
	 * ceiling. The snapshot only nominates; `retire` re-proves the binding
	 * identity and eligibility under the lane lock before closing anything.
	 * Per-lane errors are caught and logged; one lane's failure does not abort the sweep.
	 * Dead/disowned lane reconciliation is handled separately via retireAllDead().
	 */
	async sweep(now = this.#now()): Promise<number> {
		if (this.#stopped) return 0;
		let retired = 0;
		for (const lane of this.activeLanes(now)) {
			const reason = this.#sweepReason(lane);
			if (!reason) continue;
			try {
				const outcome = await this.retire(lane.name, reason, { sessionId: lane.sessionId, reason, now });
				if (outcome.retired) retired++;
			} catch (error) {
				const detail = sanitizeDiagnostic(diagnostic(error));
				this.#log(`lane_retire_failed name=${lane.name} session=${lane.sessionId} reason=${detail}`);
			}
		}
		return retired;
	}

	/**
	 * Force-retire a lane whose session is provably dead or disowned by the broker.
	 * Unlike normal retire, this skips attempt-state checks and requires liveness
	 * proof that the session is gone. If successful, closes as host_lost and rebinds
	 * the epoch with reason operator_force. For the dead-session sweep (`deadSweep`)
	 * each proof gets the sweep's queue budget and the proof taken under the lock
	 * must say dead or disowned, so the sweep never takes the operator-abandonment path.
	 */
	forceRetire(name: string, deadSweep = false): Promise<LaneRetireOutcome> {
		if (this.#database.bindings.isQuarantined("work", laneJobIdentity(name).jobId))
			return Promise.resolve({
				retired: false,
				sessionKey: workSessionKey(name),
				reason: "broker_authority_quarantined",
			});
		if (this.#stopped)
			return Promise.resolve({ retired: false, sessionKey: workSessionKey(name), reason: "gateway is stopping" });
		const task = (async () => {
			try {
				await this.#recoveryGate?.();
				if (this.#stopped)
					return { retired: false as const, sessionKey: workSessionKey(name), reason: "gateway is stopping" };
				return await this.#forceRetire(name, deadSweep);
			} catch (error) {
				const detail = sanitizeDiagnostic(diagnostic(error));
				this.#log(`lane_force_retire_failed name=${name} reason=${detail}`);
				return { retired: false as const, sessionKey: workSessionKey(name), reason: detail };
			}
		})();
		this.#mutations.add(task);
		void task.then(
			() => this.#mutations.delete(task),
			() => this.#mutations.delete(task),
		);
		return task;
	}

	#forceRetire(name: string, deadSweep: boolean): Promise<LaneRetireOutcome> {
		const sessionKey = workSessionKey(name);
		const probeQueueMs = deadSweep ? DEAD_SWEEP_PROBE_QUEUE_MS : undefined;
		if (this.#database.bindings.isQuarantined("work", laneJobIdentity(name).jobId))
			return Promise.resolve({ retired: false, sessionKey, reason: "broker_authority_quarantined" });
		// Unlike normal retire, we check the lane exists but do NOT check if an attempt is open.
		// We will only close if liveness proves the session is dead/disowned.
		const preflight = this.activeLanes().find((candidate) => candidate.name === name);
		if (!preflight) return Promise.resolve({ retired: false, sessionKey, reason: "no bound lane for that name" });
		return this.#port.runExclusive(sessionKey, async () => {
			if (this.#database.bindings.isQuarantined("work", laneJobIdentity(name).jobId))
				return { retired: false, sessionKey, reason: "broker_authority_quarantined" };
			if (this.#stopped) return { retired: false, sessionKey, reason: "gateway is stopping" };
			const lane = this.activeLanes().find((candidate) => candidate.name === name);
			if (!lane) return { retired: false, sessionKey, reason: "no bound lane for that name" };
			const job = this.#job(name);
			const record = job === "corrupt" ? undefined : job;
			let repo = record?.lane.worktreePath;
			if (!repo) {
				repo = this.#database.bindings.workLaneRepoBySessionId(lane.sessionId);
			}
			if (!repo) {
				if (this.#database.bindings.isBrokerMode()) {
					this.#log(`lane_retire_failed name=${name} session=${lane.sessionId} reason=orphan_no_repo_found`);
					return { retired: false, sessionKey, reason: "orphan lane: no job record and no owned binding repo" };
				}
				repo = process.cwd();
			}
			// For force retire, we must have broker liveness proof that the session is dead or disowned,
			// OR the session must be live but idle with an open attempt (operator abandonment).
			const liveness = await this.#safeLiveness(lane.sessionId, repo, probeQueueMs);
			if (deadSweep && liveness.live !== false && !liveness.disowned)
				return { retired: false, sessionKey, reason: "session is not proven dead or disowned" };
			const isIdleEnough = lane.idleMs >= this.idleRetireMs;
			const isOpenAttempt = lane.attemptOpen;

			// For abandonment, we need broker evidence:
			// 1. Session activity state is idle
			// 2. Op status from broker is unknown with receiptState unknown (not in_flight, not accepted)
			// 3. No background jobs (async tasks, bash) still running in the session host
			const lastAttempt = record?.attempts.at(-1);
			let canRetireAsAbandonment = false;
			let brokerActivityIdle = false;
			let opStatusUnknown = false;
			let runningJobsEmpty = true;
			if (liveness.live === true && !liveness.disowned && isIdleEnough && isOpenAttempt && lastAttempt) {
				// Check broker activity state
				try {
					const brokerSession = await this.#port.inspect({ sessionId: lane.sessionId, repo });
					if (brokerSession) {
						brokerActivityIdle = brokerSession.activityState === "idle";
					}
				} catch (error) {
					const detail = sanitizeDiagnostic(diagnostic(error));
					this.#log(`lane_broker_inspect_failed name=${name} session=${lane.sessionId} reason=${detail}`);
					// Conservative: cannot confirm idle, refuse abandonment
					brokerActivityIdle = false;
				}

				// Check op status from broker
				try {
					const status = await this.#port.status({
						sessionId: lane.sessionId,
						repo,
						opRef: lastAttempt.opRef,
					});
					const promptStatus = status.status.status;
					const receiptState = status.status.receiptState;
					// Unknown status with unknown receipt = safe to abandon
					opStatusUnknown = promptStatus === "unknown" && (receiptState === undefined || receiptState === "unknown");
				} catch (error) {
					const detail = sanitizeDiagnostic(diagnostic(error));
					this.#log(`lane_status_check_failed name=${name} opRef=${lastAttempt.opRef} reason=${detail}`);
					// Conservative: cannot confirm status unknown, refuse abandonment
					opStatusUnknown = false;
				}

				// Check for running background jobs (async tasks, bash) that would be terminated by close
				if (brokerActivityIdle && opStatusUnknown && this.#port.runningJobs) {
					try {
						const jobs = await this.#port.runningJobs({ sessionId: lane.sessionId, repo });
						runningJobsEmpty = jobs.length === 0;
						if (!runningJobsEmpty) {
							this.#log(
								`lane_abandonment_refused name=${name} session=${lane.sessionId} reason=running_jobs count=${jobs.length}`,
							);
						}
					} catch (error) {
						const detail = sanitizeDiagnostic(diagnostic(error));
						this.#log(`lane_running_jobs_check_failed name=${name} session=${lane.sessionId} reason=${detail}`);
						// Conservative: cannot confirm jobs are empty, refuse abandonment
						runningJobsEmpty = false;
					}
				}

				// Allow abandonment only if all broker conditions and job status are met
				canRetireAsAbandonment = brokerActivityIdle && opStatusUnknown && runningJobsEmpty;
			}

			// Allow retiring if:
			// 1. Session is dead/disowned (normal case), OR
			// 2. Session is live but idle with broker confirmation (operator abandonment), OR
			// 3. Session is live but idle with an attempt already settled as operator_abandoned (may be retrying close after transient failure)
			//    But only if there are no running jobs to protect independent background work.
			const sessionIsDeadOrDisowned = liveness.live === false || liveness.disowned;
			// For retry-after-transient-close-failure, only allow if the attempt was settled as operator_abandoned,
			// not for other end reasons like session_dead or session_disowned from a reaped wait or other failure.
			// Do not require isIdleEnough for retry: settlement's activity update has made the lane appear newly active.
			// Instead, revalidate current liveness and running jobs; the abandonment intent is persisted in the terminal reason.
			let isAlreadySettledAbandon = false;
			let retryRunningJobsEmpty = true;
			if (lastAttempt && lastAttempt.endedAt && liveness.live === true && !liveness.disowned) {
				// Check if the attempt was settled with operator_abandoned reason
				const runtime = this.#database.work.workAttemptGet(lastAttempt.opRef);
				if (runtime && runtime.terminal?.reasonCode === "operator_abandoned") {
					// Before allowing retry, verify no new running jobs have started since settlement
					if (this.#port.runningJobs) {
						try {
							const jobs = await this.#port.runningJobs({ sessionId: lane.sessionId, repo });
							retryRunningJobsEmpty = jobs.length === 0;
							if (!retryRunningJobsEmpty) {
								this.#log(
									`lane_retry_abandon_refused name=${name} session=${lane.sessionId} reason=running_jobs count=${jobs.length}`,
								);
							}
						} catch (error) {
							const detail = sanitizeDiagnostic(diagnostic(error));
							this.#log(`lane_retry_running_jobs_check_failed name=${name} session=${lane.sessionId} reason=${detail}`);
							// Conservative: cannot confirm jobs are empty, refuse retry
							retryRunningJobsEmpty = false;
						}
					}
					isAlreadySettledAbandon = retryRunningJobsEmpty;
				}
			}

			if (!sessionIsDeadOrDisowned && !canRetireAsAbandonment && !isAlreadySettledAbandon) {
				this.#log(`lane_force_retire_rejected name=${name} session=${lane.sessionId} reason=session_still_live`);
				return {
					retired: false,
					sessionKey,
					reason: "session is still live; cannot force retire",
				};
			}

			// Session is confirmed dead, disowned, or idle+open (operator abandonment).
			// The attempt owner closes the history and runtime row together before we retire the binding.
			// A completed attempt may also own an unresolved checks cycle that must end
			// when its lane is force-retired.
			if (lastAttempt && (!lastAttempt.endedAt || record?.state === "awaiting_checks")) {
				let settleReason: LaneForceRetireReason;
				if (canRetireAsAbandonment) {
					// Operator force-retired an idle open attempt (broker status unknown)
					settleReason = "operator_abandoned";
				} else if (liveness.disowned) {
					settleReason = "session_disowned";
				} else {
					settleReason = "session_dead";
				}
				const endedAt = new Date(this.#now()).toISOString();
				if (!this.#forceRetireSettlement?.(name, lastAttempt.opRef, settleReason, endedAt)) {
					const detail = "work attempt could not be settled";
					this.#log(`lane_force_retire_failed name=${name} opRef=${lastAttempt.opRef} reason=${detail}`);
					return { retired: false, sessionKey, reason: detail };
				}
			}
			// Forced retirement is unattended; preserve the durable worktree and
			// branch so its commits and the stored worktree path remain resumable.
			// Close the session and rebind the epoch.
			let closed = false;
			try {
				await this.#port.close({ sessionId: lane.sessionId, repo });
				closed = true;
			} catch (error) {
				const detail = sanitizeDiagnostic(diagnostic(error));
				this.#log(`lane_close_failed name=${name} session=${lane.sessionId} detail=${detail} action=force_close`);
				// On close failure, do a fresh liveness check before proceeding with rotateEpoch.
				// Only proceed if we can confirm the host is dead/disowned; otherwise preserve the binding.
				const closeFailureLiveness = await this.#safeLiveness(lane.sessionId, repo, probeQueueMs);
				if (closeFailureLiveness.live !== false && !closeFailureLiveness.disowned) {
					// Host may still be live or liveness is unknown; must not rotate epoch without confirmation it is dead/disowned.
					return { retired: false, sessionKey, reason: `session close failed: ${detail}` };
				}
				// For dead/disowned sessions confirmed by fresh liveness check, proceed with rotation.
			}
			this.#database.transaction((tx) => this.#database.bindings.rotateEpoch(tx, sessionKey));
			const logReason = canRetireAsAbandonment ? "operator_abandoned" : "operator_force";
			this.#log(`lane_retired name=${name} session=${lane.sessionId} reason=${logReason} closed=${closed}`);
			return { retired: true, sessionKey, sessionId: lane.sessionId, closed, forced: true };
		});
	}

	/**
	 * Retire all lanes whose sessions are provably dead or disowned.
	 * Returns count and names of lanes successfully retired.
	 */
	async retireAllDead(now = this.#now()): Promise<{ count: number; names: string[] }> {
		if (this.#stopped) return { count: 0, names: [] };
		const retired: string[] = [];
		for (const lane of this.activeLanes(now)) {
			if (this.#database.bindings.isQuarantined("work", laneJobIdentity(lane.name).jobId)) continue;
			const job = this.#job(lane.name);
			const record = job === "corrupt" ? undefined : job;
			let repo = record?.lane.worktreePath;
			if (!repo) {
				repo = this.#database.bindings.workLaneRepoBySessionId(lane.sessionId);
			}
			if (!repo) {
				if (this.#database.bindings.isBrokerMode()) {
					continue; // Skip orphan lanes
				}
				repo = process.cwd();
			}
			const liveness = await this.#safeLiveness(lane.sessionId, repo, DEAD_SWEEP_PROBE_QUEUE_MS);
			if (liveness.live !== false && !liveness.disowned) continue; // Session is still live
			try {
				const outcome = await this.forceRetire(lane.name, true);
				if (outcome.retired) retired.push(lane.name);
			} catch (error) {
				const detail = sanitizeDiagnostic(diagnostic(error));
				this.#log(`lane_retire_failed name=${lane.name} session=${lane.sessionId} reason=${detail}`);
			}
		}
		return { count: retired.length, names: retired };
	}

	/** The sweep predicate, evaluated on a fresh lane view; undefined when the lane must stay. */
	#sweepReason(lane: ActiveLane): SweepReason | undefined {
		if (lane.attemptOpen) return undefined;
		if (TERMINAL_JOB_STATES.has(lane.state)) return `job_${lane.state}` as SweepReason;
		return lane.idleMs >= this.idleRetireMs ? "idle" : undefined;
	}

	/**
	 * Runtime terminality for the ledger's last attempt. `endedAt` is the
	 * gateway's observation, not the broker's: `attempt_ended` (reaped wait)
	 * and `terminal_uncertain` (crash-left) attempts may still be running. They
	 * are settled only when `status` reports a terminal op, or reports an
	 * unknown op on a session the broker says is dead (nothing can be running).
	 * Status errors (e.g. session_unavailable) are also treated as proof the
	 * session is gone: consult liveness and settle if dead/disowned.
	 */
	async #runtimeSettled(
		job: LaneJobRecord | undefined,
		sessionId: string,
		repo: string,
	): Promise<{ readonly settled: true } | { readonly settled: false; readonly reason: string }> {
		const last = job?.attempts.at(-1);
		if (!last || last.sessionId !== sessionId || !UNPROVEN_END_STATES.has(last.endState ?? ""))
			return { settled: true };
		let status: string;
		let statusError: string | undefined;
		try {
			status = (await this.#port.status({ sessionId, repo, opRef: last.opRef })).status.status;
		} catch (error) {
			// Status unavailable (e.g., session_unavailable) means the broker says
			// the session is gone. Treat it the same as unknown: check liveness.
			statusError = sanitizeDiagnostic(diagnostic(error));
			status = "unknown";
		}
		if (status === "terminal_ok" || status === "failed") return { settled: true };
		if (status === "unknown") {
			const liveness = await this.#liveness(sessionId, repo);
			if (liveness.live === false || liveness.disowned) return { settled: true };
		}
		const detail = statusError ? `status error: ${statusError}` : status;
		return {
			settled: false,
			reason: `attempt ${last.opRef} ended ${last.endState} in the ledger but the broker reports ${detail}`,
		};
	}

	async #liveness(
		sessionId: string,
		repo: string,
		queueTimeoutMs?: number,
	): Promise<{ live: boolean | undefined; disowned: boolean }> {
		if (!this.#port.liveness) return { live: undefined, disowned: false };
		return await this.#port.liveness({ sessionId, repo, queueTimeoutMs });
	}

	/**
	 * Safe liveness probe: catches errors and logs them instead of throwing.
	 * Errors are conservative: assume session is still alive (live: undefined).
	 */
	async #safeLiveness(
		sessionId: string,
		repo: string,
		queueTimeoutMs?: number,
	): Promise<{ live: boolean | undefined; disowned: boolean }> {
		try {
			return await this.#liveness(sessionId, repo, queueTimeoutMs);
		} catch (error) {
			const detail = sanitizeDiagnostic(diagnostic(error));
			this.#log(`liveness_probe_failed session=${sessionId} repo=${repo} reason=${detail}`);
			// Conservative: assume session still alive if we can't probe.
			return { live: undefined, disowned: false };
		}
	}

	/** Cleans up a runtime-created worktree and its branch. Throws on error (issue #480). */
	async #cleanupWorktree(
		name: string,
		sessionId: string,
		worktreePath: string,
		repository: string,
		removeRepository: boolean,
	): Promise<void> {
		if (removeRepository) assertManagedRepositoryPath(this.#laneRoot, name, repository);

		// A previous cleanup can have removed the managed bare repository before
		// the binding epoch was rotated. Treat that state as already cleaned up.
		if (removeRepository && !existsSync(repository)) {
			if (existsSync(worktreePath)) throw new Error("managed repository is missing while the worktree still exists");
			return;
		}
		// Remove the worktree using git worktree remove --force
		const removeResult = await runGit(["worktree", "remove", "--force", worktreePath], { cwd: repository });

		if (removeResult.exitCode !== 0) {
			const stderr = removeResult.stderr.trim() || "unknown error";
			if (existsSync(worktreePath)) throw new Error(`git worktree remove failed: ${stderr}`);

			// External deletion leaves a stale administrative worktree record. Prune
			// only after confirming the path is absent, then verify it is unregistered.
			const pruneResult = await runGit(["worktree", "prune"], { cwd: repository });
			if (pruneResult.exitCode !== 0) {
				const pruneError = pruneResult.stderr.trim() || "unknown error";
				throw new Error(`git worktree prune failed: ${pruneError}`);
			}
			const listResult = await runGit(["worktree", "list", "--porcelain"], { cwd: repository });
			if (listResult.exitCode !== 0) {
				const listError = listResult.stderr.trim() || "unknown error";
				throw new Error(`git worktree list failed: ${listError}`);
			}
			const canonicalWorktreePath = canonicalPathIncludingMissing(worktreePath);
			const stillRegistered = listResult.stdout.split(/\r?\n/).some((line) => {
				if (!line.startsWith("worktree ")) return false;
				try {
					return canonicalPathIncludingMissing(line.slice("worktree ".length)) === canonicalWorktreePath;
				} catch {
					// If a listed path cannot be canonicalized, do not delete the repository.
					return true;
				}
			});
			if (stillRegistered) throw new Error(`worktree remains registered after pruning: ${stderr}`);
		}

		// Delete the branch using git branch -D
		const branchName = managedLaneBranchName(name);
		// Branch deletion failure (including its deadline) is non-fatal; only log it
		const branchResult = await runGit(["branch", "-D", branchName], { cwd: repository }).catch((error: unknown) => ({
			exitCode: -1,
			stdout: "",
			stderr: error instanceof Error ? error.message : String(error),
		}));
		if (branchResult.exitCode !== 0) {
			const stderr = branchResult.stderr.trim() || "unknown error";
			this.#log(
				`lane_branch_delete_failed name=${name} session=${sessionId} branch=${branchName} detail=${stderr}`,
				"warn",
			);
		}
		if (removeRepository) rmSync(repository, { recursive: true, force: true });
	}

	/** `undefined` when no job row exists; `"corrupt"` when one exists but cannot be trusted. */
	#job(name: string): LaneJobRecord | "corrupt" | undefined {
		const json = this.#database.work.laneJobJson(laneJobIdentity(name).jobId);
		// A row that exists with an empty body is damage, not absence.
		if (json === undefined) return undefined;
		try {
			return parseLaneJobRecord(json);
		} catch {
			return "corrupt";
		}
	}
}

function assertManagedRepositoryPath(laneRoot: string | undefined, name: string, repository: string): void {
	if (laneRoot === undefined) throw new Error("configured lane root is unavailable for managed repository cleanup");
	const expectedPath = managedLaneRepositoryPath(laneRoot, name);
	if (resolve(repository) !== expectedPath) throw new Error("managed repository path does not match its lane name");
	if (!existsSync(repository)) return;

	const repositoryStat = lstatSync(repository);
	if (!repositoryStat.isDirectory() || repositoryStat.isSymbolicLink())
		throw new Error("managed repository path is not a real directory");
	const canonicalLaneRoot = realpathSync(laneRoot);
	const canonicalRepositoryRoot = realpathSync(join(laneRoot, "repositories"));
	const canonicalRepository = realpathSync(repository);
	const expectedCanonicalPath = join(canonicalRepositoryRoot, Buffer.from(name, "utf8").toString("hex"));
	const laneRootPrefix = canonicalLaneRoot.endsWith(sep) ? canonicalLaneRoot : `${canonicalLaneRoot}${sep}`;
	const repositoryRootPrefix = canonicalRepositoryRoot.endsWith(sep)
		? canonicalRepositoryRoot
		: `${canonicalRepositoryRoot}${sep}`;
	if (
		!canonicalRepository.startsWith(laneRootPrefix) ||
		!canonicalRepositoryRoot.startsWith(laneRootPrefix) ||
		canonicalRepository !== expectedCanonicalPath ||
		!canonicalRepository.startsWith(repositoryRootPrefix)
	)
		throw new Error("managed repository path escapes its configured lane root");
}

function canonicalPathIncludingMissing(target: string): string {
	let current = resolve(target);
	const missing: string[] = [];
	while (true) {
		try {
			return resolve(realpathSync(current), ...missing.reverse());
		} catch (error) {
			const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
			const parent = dirname(current);
			if (parent === current) throw error;
			missing.push(basename(current));
			current = parent;
		}
	}
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
	if (value === undefined) return fallback;
	if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
	return value;
}

function unsettled(sessionKey: string, lane: ActiveLane): LaneRetireOutcome {
	return {
		retired: false,
		sessionKey,
		reason:
			lane.state === "corrupt"
				? `lane job record for ${sessionKey} is corrupt; reconcile it before retiring`
				: `attempt still open on ${sessionKey}; let it end first`,
	};
}

function diagnostic(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
