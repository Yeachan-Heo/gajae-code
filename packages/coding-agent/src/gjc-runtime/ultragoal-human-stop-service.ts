import * as fsSync from "node:fs";
import { logger } from "@gajae-code/utils";
import type { AgentSession } from "../session/agent-session";
import { appendAuditEntry, withWorkflowStateLock, writeJsonAtomic } from "./state-writer";
import {
	completeHumanStopRecoveryIndex,
	completeStoppedHistoryRecoveryIndex,
	createHumanCancellationMarker,
	createInlineGoalCancellationMarker,
	createInlineGoalCancellationMarkerAtFile,
	createPublicationGenerationMarker,
	createStoppedHistoryMarker,
	hasIndexedStoppedHistoryReceipt,
	humanCancellationPath,
	inlineGoalCancellationPath,
	isUltragoalRunHeld,
	listPendingInlineGoalCancellations,
	markHumanCancellationMarkerPublished,
	markStoppedHistoryMarkerPublished,
	publicationGenerationPath,
	readAuthenticatedStopGenerations,
	readHumanCancellationGoalId,
	readStoppedHistoryMarker,
	type SignedStoppedHistoryMarker,
	stoppedHistoryFencePath,
	ultragoalStopFenceLockPath,
} from "./ultragoal-cancellation";
import {
	appendLedger,
	getUltragoalPaths,
	inspectUltragoalStopEvidence,
	readUltragoalLedger,
	reconcilePendingInlineGoalCancellations,
	reconcileUltragoalState,
	retirePendingInlineGoalCancellations,
	withUltragoalPlanOwnership,
} from "./ultragoal-runtime";

/**
 * Sessions that hold the live human-stop authority for this process. The
 * capability is registered by the owning AgentSession and never by a model
 * tool, CLI verb, or serialized session identity.
 */
const authorizedHumanStopSessions = new WeakSet<AgentSession>();

/** @internal Register the live host session that may publish a human stop. */
export function registerUltragoalHumanStopSession(session: AgentSession): void {
	authorizedHumanStopSessions.add(session);
}

type HumanGoalStopAbortHandler = (key: string) => Promise<unknown>;

/**
 * Sessions whose owning SDK host bound a terminal-abort handler for confirmed
 * human goal stops. Kept outside the public AgentSession surface so a consumer
 * sharing an in-process session cannot replace the host's abort behavior.
 */
const humanGoalStopAbortHosts = new WeakMap<AgentSession, HumanGoalStopAbortHandler>();

/** @internal Bind the owning host's terminal-abort handler for human goal stops. */
export function registerHumanGoalStopAbortHost(session: AgentSession, abort: HumanGoalStopAbortHandler): void {
	humanGoalStopAbortHosts.set(session, abort);
}

/** @internal Resolve the host-bound terminal-abort handler, if one is registered. */
export function humanGoalStopAbortHost(session: AgentSession): HumanGoalStopAbortHandler | undefined {
	return humanGoalStopAbortHosts.get(session);
}

function stoppedHistoryFenceIdentity(path: string): string | undefined {
	const stat = fsSync.lstatSync(path, { bigint: true, throwIfNoEntry: false });
	return stat ? `${path}:${stat.ino}:${stat.ctimeNs}` : undefined;
}

async function stoppedHistoryFenceCoversStop(cwd: string, sessionId: string, stopGeneration: string): Promise<boolean> {
	const marker = await readStoppedHistoryMarker(cwd, sessionId);
	return marker?.state === "stopped" && (marker.stopGenerations?.includes(stopGeneration) ?? false);
}

async function publishStoppedHistoryMarker(
	cwd: string,
	sessionId: string,
	path: string,
	marker: SignedStoppedHistoryMarker,
): Promise<void> {
	await writeJsonAtomic(path, marker, { cwd, durable: true, lockHeld: true });
	if (!(await markStoppedHistoryMarkerPublished(cwd, sessionId, marker))) {
		throw new Error("Unable to mark host stopped-history stop recovery receipt published");
	}
}

async function writeStoppedHistoryFence(cwd: string, sessionId: string, stopGeneration: string): Promise<void> {
	const path = stoppedHistoryFencePath(cwd, sessionId);
	await withWorkflowStateLock(
		path,
		async () => {
			const current = await readAuthenticatedStopGenerations(cwd, sessionId);
			const stopGenerations = [...current.generations, stopGeneration].sort();
			const marker = await createStoppedHistoryMarker(cwd, sessionId, "stopped", stopGenerations);
			await publishStoppedHistoryMarker(cwd, sessionId, path, marker);
		},
		{ cwd },
	);
}

/** Record that fresh work persisted after a stop, so recovery can distinguish it from the stopped tail. */
export async function clearStoppedHistoryFence(cwd: string, sessionId: string): Promise<void> {
	const path = stoppedHistoryFencePath(cwd, sessionId);
	// Bind resumption to the stopped marker that existed when this persisted
	// message reached the fence. A stop committed while marker signing or file
	// publication awaits must leave its newer stopped marker authoritative.
	const observed = stoppedHistoryFenceIdentity(path);
	if (observed === undefined && !(await hasIndexedStoppedHistoryReceipt(cwd, sessionId))) {
		return;
	}
	await withWorkflowStateLock(
		path,
		async () => {
			if (observed === undefined) {
				// A host-recovered stop marker remains resumable after the workspace file was deleted.
				if (stoppedHistoryFenceIdentity(path) !== undefined) return;
			} else if (stoppedHistoryFenceIdentity(path) !== observed) {
				return;
			}
			const stopped = await readStoppedHistoryMarker(cwd, sessionId);
			if (stopped?.state === "resumed") {
				const current = await readAuthenticatedStopGenerations(cwd, sessionId);
				const recorded = new Set(stopped.stopGenerations ?? []);
				const coversAll =
					!current.unreadable &&
					!current.ungenerated &&
					current.generations.every(generation => recorded.has(generation));
				if (coversAll && !(await completeStoppedHistoryRecoveryIndex(cwd, sessionId))) {
					throw new Error("Unable to mark host stopped-history stop recovery receipt published");
				}
				return;
			}
			if (stopped?.state !== "stopped") return;
			// Supersede only the stop generations recorded by the stopped marker
			// being cleared. A newer stop that committed before rewriting its
			// stopped marker keeps its own generation outside this list.
			const marker = await createStoppedHistoryMarker(cwd, sessionId, "resumed", stopped.stopGenerations ?? []);
			await publishStoppedHistoryMarker(cwd, sessionId, path, marker);
		},
		{ cwd },
	);
}

/** Called only by the owning session's human-stop service, never a CLI mutation verb. */
export async function cancelUltragoalRun(
	session: AgentSession,
	confirmation: {
		eventId: string;
		cancelledAt: string;
		audited: boolean;
		goalId?: string;
		provenanceGoalId?: string;
		turnCaptured?: boolean;
	},
	durable: boolean,
	onCommit?: () => void,
	binding?: {
		revalidate?: () => void;
		identity?: () => { goalId?: string; provenanceGoalId?: string } | undefined;
		onExistingCommit?: () => void;
		onScope?: (scope: "inline" | "durable") => void;
		retryScope?: "inline" | "durable";
	},
): Promise<boolean> {
	if (!authorizedHumanStopSessions.has(session)) {
		throw new Error("Ultragoal cancellation requires a live human-stop session authority.");
	}
	const cwd = session.sessionManager.getCwd();
	const sessionId = session.sessionManager.getSessionId();
	const cleanupFailures: unknown[] = [];
	const committed = await withUltragoalPlanOwnership(cwd, sessionId, async () => {
		// Bind a pre-hydration stop to the authoritative persisted goal identity and
		// revalidate scope before publishing any fence. The identity is read again
		// after asynchronous checks so hydration cannot slip between validation and
		// the marker write.
		const bindIdentity = () => {
			binding?.revalidate?.();
			const resolved = binding?.identity?.();
			if (confirmation.goalId === undefined && resolved?.goalId !== undefined) {
				confirmation.goalId = resolved.goalId;
			}
			if (confirmation.provenanceGoalId === undefined && resolved?.provenanceGoalId !== undefined) {
				confirmation.provenanceGoalId = resolved.provenanceGoalId;
			}
		};
		bindIdentity();
		if (binding?.retryScope !== "inline") {
			await reconcilePendingInlineGoalCancellations(cwd, sessionId, { lockHeld: true });
		}
		// Retain the original stop scope across cleanup retries. An inline stop's
		// retry must clear its goal-scoped marker without promoting the stop to a
		// session-wide durable run hold unless a canonical run fence already exists.
		if (binding?.retryScope === "inline" && !(await isUltragoalRunHeld(cwd, sessionId))) {
			binding.onExistingCommit?.();
			const inlineGoalId = confirmation.goalId;
			const inlineMarker = inlineGoalId ? inlineGoalCancellationPath(cwd, sessionId, inlineGoalId) : undefined;
			if (inlineMarker && inlineGoalId) {
				try {
					await writeJsonAtomic(
						inlineMarker,
						await createInlineGoalCancellationMarker(cwd, sessionId, inlineGoalId, {
							eventId: confirmation.eventId,
						}),
						{ cwd, durable: true },
					);
				} catch (error) {
					logger.warn("Failed to clear pending inline goal cancellation marker", { error: String(error) });
					cleanupFailures.push(error);
				}
				try {
					// A previous durable stop may have left a `resumed` marker after an
					// ordinary follow-up; this committed inline stop still needs its own
					// stopped-history fence on cleanup retry.
					if (!(await stoppedHistoryFenceCoversStop(cwd, sessionId, confirmation.eventId))) {
						await writeStoppedHistoryFence(cwd, sessionId, confirmation.eventId);
					} else if (!(await completeStoppedHistoryRecoveryIndex(cwd, sessionId))) {
						throw new Error("Unable to mark host stopped-history stop recovery receipt published");
					}
				} catch (error) {
					logger.warn("Failed to persist stopped-history fence", { error: String(error) });
					cleanupFailures.push(error);
				}
			}
			try {
				await reconcilePendingInlineGoalCancellations(cwd, sessionId, { lockHeld: true });
			} catch (error) {
				logger.warn("Failed to reconcile pending inline goal cancellations", { error: String(error) });
				cleanupFailures.push(error);
			}
			if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "Inline goal marker cleanup failed.");
			return false;
		}
		// A first writer either published before this lock or must observe the
		// replacement generation. An inline stop must not hold future runs.
		const stopEvidence =
			onCommit && !durable && !(await isUltragoalRunHeld(cwd, sessionId))
				? await inspectUltragoalStopEvidence(cwd, sessionId)
				: undefined;
		if (stopEvidence && stopEvidence.cleanupErrors.length > 0) cleanupFailures.push(...stopEvidence.cleanupErrors);
		let durableNoGoalFence = false;
		if (stopEvidence && !stopEvidence.unfinished) {
			bindIdentity();
			// A no-goal turn captured when confirmation opened has no inline marker
			// to carry a restart-persistent fence, even if that turn fails before
			// confirmation resolves. Fall through to the durable shared-fence path so
			// an interrupted turn cannot resume after restart.
			durableNoGoalFence =
				binding?.identity !== undefined && binding.identity() === undefined && confirmation.turnCaptured === true;
		}
		if (stopEvidence && !stopEvidence.unfinished && !durableNoGoalFence) {
			// Publish the durable goal-scoped fence before the publication generation.
			// A crash after either write still leaves the saved goal held; writing the
			// generation first left a window where the persisted goal could restore and
			// auto-continue before its cancellation marker existed.
			const priorPendingEventIds = (await listPendingInlineGoalCancellations(cwd, sessionId))
				.map(entry => entry.eventId)
				.filter(eventId => eventId !== confirmation.eventId);
			const inlineGoalId = confirmation.goalId;
			const inlineMarker = inlineGoalId ? inlineGoalCancellationPath(cwd, sessionId, inlineGoalId) : undefined;
			if (inlineMarker && inlineGoalId) {
				await writeJsonAtomic(
					inlineMarker,
					await createInlineGoalCancellationMarker(cwd, sessionId, inlineGoalId, {
						publicationPending: true,
						eventId: confirmation.eventId,
					}),
					{ cwd, durable: true },
				);
			}
			await writeJsonAtomic(
				publicationGenerationPath(cwd, sessionId),
				await createPublicationGenerationMarker(cwd, sessionId, confirmation.eventId, priorPendingEventIds),
				{ cwd, durable: true },
			);
			// Dispatch owned abort at the publication commit, before the secondary marker
			// write can fail. A failure below then reports a cleanup gap instead of
			// leaving the foreground turn running behind a committed fence.
			binding?.onScope?.("inline");
			onCommit?.();
			if (inlineGoalId) {
				try {
					await writeStoppedHistoryFence(cwd, sessionId, confirmation.eventId);
				} catch (error) {
					logger.warn("Failed to persist stopped-history fence", { error: String(error) });
					cleanupFailures.push(error);
				}
			}
			if (inlineMarker && inlineGoalId) {
				try {
					await writeJsonAtomic(
						inlineMarker,
						await createInlineGoalCancellationMarker(cwd, sessionId, inlineGoalId, {
							eventId: confirmation.eventId,
						}),
						{ cwd, durable: true },
					);
				} catch (error) {
					logger.warn("Failed to clear pending inline goal cancellation marker", { error: String(error) });
					cleanupFailures.push(error);
				}
			}
			if (priorPendingEventIds.length > 0) {
				try {
					await retirePendingInlineGoalCancellations(cwd, sessionId, priorPendingEventIds);
				} catch (error) {
					logger.warn("Failed to retire superseded pending inline goal cancellation markers", {
						error: String(error),
					});
					cleanupFailures.push(error);
				}
			}
			if (cleanupFailures.length) throw new AggregateError(cleanupFailures, "Inline goal marker cleanup failed.");
			return false;
		}
		// Only the live host can distinguish a first confirmation from cleanup retry.
		const holdPath = humanCancellationPath(cwd, sessionId);
		const fenceLockPath = ultragoalStopFenceLockPath(cwd, sessionId);
		const { eventId, cancelledAt } = confirmation;
		// An early-startup retry may run before saved-goal restoration captures the
		// live goal ID. Preserve and re-publish any existing identity-bearing hold
		// instead of replacing it with an identity-less marker that would let the
		// saved user goal restore later.
		const goalId = confirmation.goalId ?? (await readHumanCancellationGoalId(cwd, sessionId));
		if (goalId !== undefined && confirmation.goalId === undefined) confirmation.goalId = goalId;
		bindIdentity();
		// Publish the shared run-level fence before any goal- or plan-scoped markers.
		// Session recovery and native plan admission/mutation both consume it, so a
		// crash after this write cannot leave a stopped run restorable or runnable.
		if (onCommit) {
			let recoveryPublishFailed = false;
			// Serialize the final stop-fence publication with hold-aware state writes:
			// a writer that already passed its hold check must either commit before this
			// fence is visible or recheck and refuse after the shared lock is released.
			await withWorkflowStateLock(
				fenceLockPath,
				async () => {
					const marker = await createHumanCancellationMarker(cwd, sessionId, goalId, eventId);
					await writeJsonAtomic(holdPath, marker, {
						cwd,
						durable: true,
					});
					if (!(await markHumanCancellationMarkerPublished(cwd, sessionId, marker))) {
						recoveryPublishFailed = true;
					}
				},
				{ cwd },
			);
			// Dispatch owned abort at the shared-fence commit, before any secondary
			// marker write can fail and prevent termination. The callback starts
			// settlement; it must not wait for it under this lock.
			binding?.onScope?.("durable");
			onCommit();
			if (recoveryPublishFailed) {
				cleanupFailures.push(new Error("Unable to mark host stop recovery receipt published"));
			}
		} else {
			// A cleanup retry re-enters after the canonical fence is already durable.
			// Let the owning session still attempt local terminal abort if its live
			// turn survived the earlier attempt.
			binding?.onExistingCommit?.();
			if (!(await completeHumanStopRecoveryIndex(cwd, sessionId))) {
				cleanupFailures.push(new Error("Unable to mark host stop recovery receipt published"));
			}
		}
		try {
			// The fence may already be durable from an earlier stop whose history was
			// resumed by an ordinary follow-up. A cleanup retry for this committed
			// stop must reassert `stopped`, not skip because the old marker remains.
			if (onCommit || !(await stoppedHistoryFenceCoversStop(cwd, sessionId, confirmation.eventId))) {
				await writeStoppedHistoryFence(cwd, sessionId, confirmation.eventId);
			} else if (!(await completeStoppedHistoryRecoveryIndex(cwd, sessionId))) {
				throw new Error("Unable to mark host stopped-history stop recovery receipt published");
			}
		} catch (error) {
			logger.warn("Failed to persist stopped-history fence", { error: String(error) });
			cleanupFailures.push(error);
		}
		// Persist the goal-scoped fences too. User-provenance goals do not otherwise
		// consult the run hold, so the shared fence carries their live goal id above;
		// the provenance marker remains for native admission when workspace markers
		// are reset without parsing marker contents. A marker destination failure is
		// a retryable cleanup failure; it must not skip accounting or conceal abort.
		const writeSecondaryMarker = async (file: string) => {
			try {
				await writeJsonAtomic(
					file,
					await createInlineGoalCancellationMarkerAtFile(cwd, sessionId, file, {
						eventId: confirmation.eventId,
					}),
					{ cwd, durable: true },
				);
			} catch (error) {
				logger.warn("Failed to persist goal-scoped cancellation marker", { error: String(error) });
				cleanupFailures.push(error);
			}
		};
		const inlineMarker = goalId ? inlineGoalCancellationPath(cwd, sessionId, goalId) : undefined;
		if (inlineMarker) await writeSecondaryMarker(inlineMarker);
		// Ultragoal plan goals use plan-local ids (G001, ...), while the live
		// goal mode id is a generated id. Persist the provenance goal marker too
		// so native Ultragoal admission can honor the stop after a workspace
		// session-marker deletion without parsing marker contents.
		const provenanceInlineMarker =
			confirmation.provenanceGoalId && confirmation.provenanceGoalId !== confirmation.goalId
				? inlineGoalCancellationPath(cwd, sessionId, confirmation.provenanceGoalId)
				: undefined;
		if (provenanceInlineMarker) await writeSecondaryMarker(provenanceInlineMarker);
		if (!confirmation.audited) {
			await appendAuditEntry(cwd, sessionId, {
				ts: cancelledAt,
				category: "state",
				verb: "write",
				owner: "gjc-runtime",
				mutation_id: eventId,
				forced: false,
				paths: [holdPath],
			});
			confirmation.audited = true;
		}
		try {
			await withWorkflowStateLock(
				getUltragoalPaths(cwd, sessionId).ledgerPath,
				async () => {
					if (!onCommit) {
						const rows = await readUltragoalLedger(cwd, sessionId);
						if (rows.some(row => row.eventId === eventId && row.event === "human_cancelled")) return;
					}
					await appendLedger(cwd, { eventId, event: "human_cancelled", source: "human", cancelledAt }, sessionId);
				},
				{ cwd },
			);
		} catch (error) {
			cleanupFailures.push(error);
		}
		return true;
	});
	if (committed) {
		try {
			await reconcileUltragoalState(cwd, undefined, sessionId, true);
		} catch (error) {
			cleanupFailures.push(error);
		}
	}
	if (cleanupFailures.length > 0) {
		throw cleanupFailures.length === 1
			? cleanupFailures[0]
			: new AggregateError(cleanupFailures, "Human cancellation cleanup failed.");
	}
	return committed;
}
