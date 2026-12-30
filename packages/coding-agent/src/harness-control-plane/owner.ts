/**
 * RuntimeOwner — the detached per-session process that makes live control honest.
 *
 * Responsibilities:
 *  - hold the {@link SessionLease} (single writer),
 *  - own an injected SDK session transport,
 *  - serve owner-routed primitives over the {@link ControlServer} endpoint,
 *  - be the SOLE writer of the severity event stream,
 *  - heartbeat the lease.
 *
 * Stateless `gjc harness` CLI calls reach the owner via {@link resolveOwner} + the endpoint.
 */

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import { existsSync } from "node:fs";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import type { AgentWireOwnerObservation } from "../modes/shared/agent-wire/event-contract";
import { observeAgentWireFrame } from "../modes/shared/agent-wire/event-observation";
import { classifyRecovery } from "./classifier";
import { ControlServer, type EndpointHandler, type EndpointHandlerRequest } from "./control-endpoint";
import {
	defaultFinalizeChecks,
	type FinalizeChecks,
	runFinalize,
	type ValidationCommandSpec,
	ValidationObservationUncertainError,
	type ValidationRun,
} from "./finalize";
import {
	applyLegacyAmbiguousDispatchFence,
	DISPATCH_TARGET_BLOCKER,
	DISPATCH_UNKNOWN_BLOCKER,
	hasOwnerNeverStartedProof,
	isLegacyAmbiguousDispatchState,
	isOwnerLivenessBlocker,
	OWNER_STARTUP_BLOCKER,
	PROMPT_FAILED_BLOCKER,
} from "./lifecycle-reconciliation";
import { type OperateResult, operate } from "./operate";
import { preserveDirtyWorktree } from "./preserve";
import { RECEIPT_SPOOL_DIR_ENV, withReceiptSpoolDir } from "./receipt-spool";
import {
	buildReceipt,
	type ReceiptEnvelope,
	type ReceiptSubject,
	requiresVanishBeforeAction,
	type ValidationEvidence,
	type VanishEvidence,
	validateReceipt,
} from "./receipts";
import {
	acquireLease,
	canonicalLeaseSocket,
	canWriteEvents,
	classifyLeaseStatus,
	clearOwnerSocketRecord,
	heartbeat,
	LeaseError,
	type OwnerSocketRecordIdentity,
	publishOwnerSocketRecord,
	readLease,
	releaseLease,
	type SessionLease,
} from "./session-lease";
import {
	type AcceptanceResult,
	type HarnessSessionTransport,
	type HarnessSessionTransportCloseContext,
	PromptNotAdmittedError,
	type PromptReconciliationResult,
	type SessionStateSnapshot,
	singleFlightAccept,
} from "./session-transport";
import { buildStateView, isTerminal, nextAllowedActions, submitUnavailableReason } from "./state-machine";
import {
	appendEvent,
	controlSocketPath,
	type ReceiptIndexEntry,
	readEvents,
	readSessionState,
	sessionPaths,
	writeReceiptImmutable,
	writeSessionState,
} from "./storage";
import type {
	DispatchIntent,
	EventEnvelope,
	GitDelta,
	Observation,
	PrimitiveResponse,
	SessionState,
	Severity,
} from "./types";
import { DEFAULT_RETRY_BUDGET, OBSERVED_SIGNALS, SESSION_SCHEMA_VERSION } from "./types";

function isStartupLivenessBlocker(blocker: string): boolean {
	return blocker === "detached-owner-not-live";
}

function isOwnerVanishedBlocker(blocker: string): boolean {
	return blocker.startsWith("owner-vanished:");
}

function reconcileLiveOwnerState(state: SessionState): { state: SessionState; reconciled: boolean } {
	const next: SessionState = { ...state, blockers: [...state.blockers] };
	const fenced = applyLegacyAmbiguousDispatchFence(next);
	const blockers = next.blockers.filter(blocker => !isStartupLivenessBlocker(blocker));
	const hadLivenessBlocker = blockers.length !== next.blockers.length;
	const lifecycle =
		hadLivenessBlocker && next.lifecycle === "blocked" && blockers.length === 0 ? "observing" : next.lifecycle;
	if (!fenced && !hadLivenessBlocker && lifecycle === state.lifecycle) return { state, reconciled: false };
	return {
		state: {
			...next,
			lifecycle,
			blockers,
			updatedAt: new Date().toISOString(),
		},
		reconciled: true,
	};
}

function flattenAggregateCauses(errors: readonly unknown[]): unknown[] {
	const causes: unknown[] = [];
	for (const error of errors) {
		if (error instanceof AggregateError) causes.push(...flattenAggregateCauses(error.errors));
		else causes.push(error);
	}
	return causes;
}

/**
 * Nominal sentinel: raised only after #stopOnce has verified teardown so the
 * retry loop can rethrow it immediately. A private class prevents a lookalike
 * cleanup AggregateError (message collision) from bypassing verification retries.
 */
class FramePumpAfterVerifiedCleanupError extends AggregateError {}

export interface OwnerOptions {
	root: string;
	sessionId: string;
	transport: HarnessSessionTransport;
	ownerId?: string;
	ttlMs?: number;
	heartbeatMs?: number;
	acceptanceTimeoutMs?: number;
	clock?: () => number;
	finalizeChecks?: FinalizeChecks;
	validationCommands?: ValidationCommandSpec[];
	/** Test seam for deterministic control-endpoint teardown failures. */
	controlServerFactory?: (socketPath: string, handler: EndpointHandler) => ControlServer;
	/** Test seam for deterministic lease-release teardown failures. */
	leaseRelease?: typeof releaseLease;
	/** Test seam for deterministic lease-heartbeat behavior (e.g. renewal barriers). */
	leaseHeartbeat?: typeof heartbeat;
	/** Test seams for frame persistence failures. */
	framePersistence?: {
		appendEvent?: typeof appendEvent;
		writeSessionState?: typeof writeSessionState;
	};
	/** Retry cadence for an admitted preflight awaiting acceptance or rejection. */
	admissionReconcileMs?: number;
	/** Test seams; production retries verified shutdown without a finite limit. */
	cleanupRetryMs?: number;
	cleanupRetryLimit?: number;
}

export interface OwnerStartInfo {
	ownerId: string;
	socketPath: string;
	leaseEpoch: number;
}

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_ACCEPT_TIMEOUT_MS = 60_000;
const DEFAULT_CLEANUP_RETRY_MS = 500;
const DEFAULT_ADMISSION_RECONCILE_MS = 250;
const MAX_RETAINED_CLEANUP_FAILURES = 32;
const DISPATCH_UNSUPPORTED_REASON = "unsupported-host:turn-prompt-correlation";
const PROMPT_TERMINAL_PENDING_REASON = "prompt-terminal-pending";
const FINALIZE_IN_PROGRESS_REASON = "finalize-in-progress";
const LEGACY_DISPATCH_AMBIGUOUS_REASON = "legacy-dispatch-ambiguous";

class DispatchGateError extends Error {
	constructor(readonly reason: string) {
		super(reason);
		this.name = "DispatchGateError";
	}
}

function addBlockers(blockers: string[], additions: readonly string[]): string[] {
	return [...new Set([...blockers, ...additions])];
}

function isExplicitNonAdmission(error: unknown): boolean {
	if (error instanceof PromptNotAdmittedError) return true;
	return typeof error === "object" && error !== null && (error as { admitted?: unknown }).admitted === false;
}

function errorCodeOf(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as { code?: unknown }).code;
	if (typeof code === "string" && code.length > 0) return code;
	const cause = (error as { cause?: unknown }).cause;
	return errorCodeOf(cause);
}

function removeDispatchBlockers(blockers: string[]): string[] {
	return blockers.filter(blocker => blocker !== DISPATCH_UNKNOWN_BLOCKER && blocker !== DISPATCH_TARGET_BLOCKER);
}

function isRecoveryBlocker(blocker: string): boolean {
	return (
		blocker === DISPATCH_TARGET_BLOCKER || blocker === DISPATCH_UNKNOWN_BLOCKER || blocker === PROMPT_FAILED_BLOCKER
	);
}

function dispatchFenceReason(state: SessionState): string | null {
	if (state.blockers.includes(DISPATCH_TARGET_BLOCKER)) return DISPATCH_TARGET_BLOCKER;
	if (state.blockers.includes(DISPATCH_UNKNOWN_BLOCKER)) return DISPATCH_UNKNOWN_BLOCKER;
	if (state.blockers.includes(PROMPT_FAILED_BLOCKER)) return PROMPT_FAILED_BLOCKER;
	const pending = state.pendingDispatch;
	if (!pending) return null;
	return pending.phase === "acknowledged" ? PROMPT_TERMINAL_PENDING_REASON : DISPATCH_UNKNOWN_BLOCKER;
}

function ownerFrameCommandId(frame: Record<string, unknown>): string | undefined {
	const payload = frame.payload;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		return typeof frame.commandId === "string" ? frame.commandId : undefined;
	}
	const recordPayload = payload as Record<string, unknown>;
	const nested =
		recordPayload.event && typeof recordPayload.event === "object" && !Array.isArray(recordPayload.event)
			? (recordPayload.event as Record<string, unknown>)
			: undefined;
	if (typeof nested?.commandId === "string") return nested.commandId;
	if (typeof recordPayload.commandId === "string") return recordPayload.commandId;
	return typeof frame.commandId === "string" ? frame.commandId : undefined;
}

const FAILED_PROMPT = "prompt-terminal-failed";
// Operate stops with these when it needs an operator. Rerunning checks cannot resolve them.
const OPERATOR_HOLDS = new Set(["human-check-required", "fallback-codex-exec-requested", "invalid-vanish-receipt"]);

/** The untouched state written by start without --detach. Also require no prior lease or events. */
export function isUnlaunchedSession(state: SessionState): boolean {
	const { processHandle, ownerHandle, viewportHandle } = state.handle;
	return (
		state.lifecycle === "started" &&
		state.createdAt === state.updatedAt &&
		state.blockers.length === 0 &&
		Object.keys(state.retries).length === 0 &&
		state.promptCommandId == null &&
		state.pendingDispatch === undefined &&
		state.promptDispatchPending === undefined &&
		state.promptStartPending === undefined &&
		state.promptDigest === undefined &&
		state.completionEventId === undefined &&
		processHandle?.ownerId === null &&
		processHandle?.pid === null &&
		ownerHandle?.endpoint === null &&
		ownerHandle?.heartbeatAt === null &&
		viewportHandle?.tmuxSessionName === null
	);
}

function missingPromptIdentity(state: SessionState, events: EventEnvelope[]): boolean {
	if (state.promptDispatchPending) return true;
	// Durable dispatch intents are reconciled from their own persisted identity.
	if (state.pendingDispatch) return false;
	if (state.promptCommandId || isTerminal(state.lifecycle)) return false;
	if (state.lifecycle === "submitted" || state.promptStartPending || state.completionEventId) return true;
	// Legacy review-only sessions can finalize an already finished review without dispatch.
	if (state.lifecycle === "finalizing") return false;
	// A legacy writer can preserve a newer owner's explicit idle marker. An
	// acceptance event outweighs it, but a missing event does not prove idle.
	if (events.some(event => event.kind === "prompt_accepted" || event.evidence?.signal === "prompt-accepted"))
		return true;
	// Legacy owners could reach SDK dispatch while the record still said started.
	return state.promptCommandId !== null && state.lifecycle !== "new";
}

function pendingCommand(state: SessionState): string | undefined {
	if (state.promptDispatchPending || state.completionEventId || state.blockers.includes(FAILED_PROMPT))
		return undefined;
	if (isTerminal(state.lifecycle) || state.lifecycle === "finalizing") return undefined;
	return state.promptCommandId ?? undefined;
}

function pendingSubmitReason(state: SessionState): string | null {
	if (state.promptStartPending) return "prompt-start-pending";
	return pendingCommand(state) ? "prompt-terminal-pending" : null;
}

function hasCommandCompletion(state: SessionState, events: EventEnvelope[]): boolean {
	return (
		!!state.promptCommandId &&
		!!state.completionEventId &&
		events.some(
			event =>
				event.eventId === state.completionEventId &&
				event.kind === "rpc_agent_completed" &&
				event.evidence.commandId === state.promptCommandId,
		)
	);
}

// A manual review can start in finalizing without ever dispatching a turn.
function isUndispatchedReview(state: SessionState, events: EventEnvelope[]): boolean {
	return (
		state.handle.mode === "review" &&
		state.promptDigest === undefined &&
		state.completionEventId === undefined &&
		events.every(
			event =>
				event.state.sessionId === state.sessionId &&
				(event.kind === "owner_started" ||
					(event.kind === "validated" && event.evidence.reviewOnly === true && event.evidence.count === 0)),
		)
	);
}

function finalizingCompletion(
	state: SessionState,
	events: EventEnvelope[],
	transport: HarnessSessionTransport,
	goal?: string,
): "verified" | "goal-mismatch" | "invalid" {
	if (state.promptCommandId !== undefined || state.completionEventId !== undefined)
		return hasCommandCompletion(state, events) ? "verified" : "invalid";
	// Neither the legacy ACK nor its mapped terminal retained a command ID.
	// Require a single owner submission AND a single successful SDK execution.
	if (
		state.promptDispatchPending !== undefined ||
		state.promptStartPending !== undefined ||
		state.promptDigest !== undefined ||
		!transport.legacyCompletedCommandId
	)
		return "invalid";
	if (transport.initialReplay !== "complete") {
		// Production SDK generations are allocated at or above the host start
		// time. A replacement host's complete ring cannot attest an older run.
		const generation = transport.legacyReplayGeneration;
		const first = events[0];
		if (
			transport.initialReplay !== "gap" ||
			generation === undefined ||
			!Number.isSafeInteger(generation) ||
			generation <= 0 ||
			!first ||
			!(generation <= Date.parse(first.createdAt))
		)
			return "invalid";
	}
	let writer: EventEnvelope["writer"] | undefined;
	let originalGoal: string | undefined;
	let started = false;
	let accepted = false;
	let completed = false;
	let displacedByValidation = false;
	let validationPending = false;
	for (const [index, event] of events.entries()) {
		const { kind, evidence } = event;
		if (
			event.cursor !== index + 1 ||
			!event.eventId ||
			event.state?.sessionId !== state.sessionId ||
			!evidence ||
			evidence.commandId !== undefined
		)
			return "invalid";
		// The old writer persisted validating before appending validated. Its
		// operate ACK can race that append; require both by the end of the tape.
		if (completed && event.state.lifecycle !== "finalizing") {
			if (event.state.lifecycle !== "validating") return "invalid";
			if (kind === "validated") {
				const count = evidence.count;
				if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return "invalid";
				displacedByValidation = true;
				validationPending = false;
			} else if (!displacedByValidation) {
				if (kind !== "prompt_accepted") return "invalid";
				validationPending = true;
			}
		}
		if (kind === "owner_started") {
			if (writer && (!completed || !accepted || validationPending)) return "invalid";
			writer = event.writer;
			if (
				!writer?.ownerId ||
				writer.ownerId !== evidence.ownerId ||
				!Number.isSafeInteger(writer.leaseEpoch) ||
				writer.leaseEpoch < 1 ||
				writer.leaseEpoch !== evidence.leaseEpoch
			)
				return "invalid";
			continue;
		}
		if (!writer || writer.ownerId !== event.writer?.ownerId || writer.leaseEpoch !== event.writer.leaseEpoch)
			return "invalid";
		if (completed && kind !== "prompt_accepted") {
			// A failed finalization check is not a new execution. It is safe to
			// retry the checks, but never to submit again or reuse a success receipt.
			if ((kind === "operate_finalized" || kind === "finalized") && evidence.completed === false) continue;
			// Old operate_started always preceded a dispatch, even while finalizing.
			if (
				kind !== "operate_resumed" &&
				kind !== "classified:continue" &&
				kind !== "recover_classified" &&
				kind !== "rpc_activity" &&
				kind !== "validation_uncertain" &&
				kind !== "validated"
			)
				return "invalid";
			continue;
		}
		switch (kind) {
			case "operate_started":
				if (started || accepted || originalGoal || typeof evidence.goal !== "string" || !evidence.goal)
					return "invalid";
				originalGoal = evidence.goal;
				break;
			case "prompt_accepted": {
				// Legacy operate logged its ACK after waiting for agent_start. A fast
				// terminal could already have been persisted by the same owner.
				if (completed && !originalGoal) return "invalid";
				if (accepted || evidence.reason !== "protocol-ack-single-flight") return "invalid";
				// Only direct submit stored the start cursor; operate stored the goal instead.
				const cursor = evidence.agentStartCursor;
				const direct = typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor > 0;
				if (originalGoal ? cursor !== undefined : !direct) return "invalid";
				accepted = true;
				break;
			}
			case "rpc_agent_started":
				if (started || evidence.signal !== "SessionStart") return "invalid";
				started = true;
				break;
			case "rpc_turn_started":
				// A single SDK run can have many internal turns, not many owner ACKs.
				// A turn may be broadcast while agent_start persistence is still pending.
				if (evidence.signal !== "prompt-accepted") return "invalid";
				break;
			case "rpc_agent_completed":
				if (!started || event.state.lifecycle !== "finalizing") return "invalid";
				if (evidence.signal !== "completed" || evidence.stopReason !== "completed") return "invalid";
				completed = true;
				break;
			case "prompt_not_accepted":
			case "rpc_agent_failed":
			case "rpc_agent_end_pending":
				return "invalid";
			default:
				if (evidence.signal === "completed" || evidence.signal === "prompt-accepted") return "invalid";
		}
	}
	if (!completed || !accepted || validationPending || (state.lifecycle === "validating" && !displacedByValidation))
		return "invalid";
	return goal !== undefined && originalGoal && originalGoal !== goal ? "goal-mismatch" : "verified";
}

export class RuntimeOwner {
	readonly ownerId: string;
	#opts: Required<
		Omit<
			OwnerOptions,
			"clock" | "finalizeChecks" | "validationCommands" | "controlServerFactory" | "framePersistence"
		>
	> & { clock?: () => number };
	#server: ControlServer;
	#cursor = 0;
	#leaseEpoch = 0;
	#leaseHeld = false;
	#heartbeatTimer: NodeJS.Timeout | null = null;
	#heartbeatFenced = false;
	// Every renewal the heartbeat interval starts is tracked here until it settles.
	// Teardown drains the whole set so no already-started renewal can still be
	// polling the lease mutation lock when releaseLease runs.
	#heartbeatInFlight = new Set<Promise<unknown>>();
	#socketPath: string;
	#socketRecord: OwnerSocketRecordIdentity | null = null;
	#finalizeChecks?: FinalizeChecks;
	#validationCommands?: ValidationCommandSpec[];
	#unsubscribeFrames: (() => void) | null = null;
	#unsubscribeReconnect: (() => void) | null = null;
	#startupReconciling = false;
	#reconnectPending = false;
	#reconcileScheduled = false;
	#reconcileChain: Promise<void> = Promise.resolve();
	#admissionRetryTimer: NodeJS.Timeout | null = null;
	#admissionReconcileActive = false;
	#finalizationInProgress = false;
	#framePump: Promise<void> = Promise.resolve();
	#framePumpFailure: unknown = null;
	#pendingEnds?: Map<string, { cursor: number; mapped: AgentWireOwnerObservation; failed: boolean }>;
	#coalesced = new Map<string, true>();
	#bufferedTerminalFrames: Array<{ mapped: AgentWireOwnerObservation; commandId: string; failed: boolean }> = [];
	#stopPromise: Promise<void> | null = null;
	#preserveUnreadableLease = false;
	#retiring = false;
	#retirePromise: Promise<PrimitiveResponse> | null = null;
	#lifecycleMutation: Promise<void> = Promise.resolve();
	#activeRetirementSensitiveWork = new Set<Promise<void>>();
	#promptOperationActive = 0;
	#missingCompletion?: { commandId: string; eventId: string };
	#recoveryFence?: "prompt-identity-unknown" | "prompt-replay-gap" | "prompt-terminal-pending";
	#activeValidationWork = new Set<{
		controller: AbortController;
		done: Promise<void>;
	}>();
	#validationStopFailure: unknown = null;
	#lastStopFailures: unknown[] = [];
	#reportedStopFailures = new Set<string>();
	#transportClosed = false;
	#serverClosed = false;
	#framePersistence: Required<NonNullable<OwnerOptions["framePersistence"]>>;

	constructor(opts: OwnerOptions) {
		this.ownerId = opts.ownerId ?? `owner-${crypto.randomUUID()}`;
		this.#socketPath = controlSocketPath(opts.root, opts.sessionId);
		this.#opts = {
			root: opts.root,
			sessionId: opts.sessionId,
			transport: opts.transport,
			ownerId: this.ownerId,
			ttlMs: opts.ttlMs ?? DEFAULT_TTL_MS,
			heartbeatMs: opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
			acceptanceTimeoutMs: opts.acceptanceTimeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS,
			clock: opts.clock,
			admissionReconcileMs: opts.admissionReconcileMs ?? DEFAULT_ADMISSION_RECONCILE_MS,
			cleanupRetryMs: opts.cleanupRetryMs ?? DEFAULT_CLEANUP_RETRY_MS,
			cleanupRetryLimit: opts.cleanupRetryLimit ?? Number.POSITIVE_INFINITY,
			leaseRelease: opts.leaseRelease ?? releaseLease,
			leaseHeartbeat: opts.leaseHeartbeat ?? heartbeat,
		};
		this.#finalizeChecks = opts.finalizeChecks;
		this.#validationCommands = opts.validationCommands;
		this.#framePersistence = {
			appendEvent: opts.framePersistence?.appendEvent ?? appendEvent,
			writeSessionState: opts.framePersistence?.writeSessionState ?? writeSessionState,
		};
		this.#server = (opts.controlServerFactory ?? ((socketPath, handler) => new ControlServer(socketPath, handler)))(
			this.#socketPath,
			req => this.#handle(req),
		);
	}

	async start(launch?: { restore: boolean; tmuxSessionName: string | null }): Promise<OwnerStartInfo> {
		try {
			return await this.#startOnce(launch);
		} catch (startError) {
			try {
				await this.stop();
			} catch (cleanupError) {
				const cleanupCauses = flattenAggregateCauses([cleanupError]);
				throw new AggregateError(
					[startError, ...cleanupCauses],
					"Runtime owner startup and exact-child rollback failed.",
				);
			}
			if (this.#lastStopFailures.length > 0)
				throw new AggregateError(
					[startError, ...flattenAggregateCauses(this.#lastStopFailures)],
					"Runtime owner startup failed after retrying exact-child rollback.",
				);
			throw startError;
		}
	}

	async #startOnce(launch?: { restore: boolean; tmuxSessionName: string | null }): Promise<OwnerStartInfo> {
		this.#startupReconciling = true;
		const { root, sessionId } = this.#opts;
		const eventsPath = sessionPaths(root, sessionId).events;
		const { lease } = await acquireLease(root, sessionId, {
			ownerId: this.ownerId,
			pid: process.pid,
			endpoint: { kind: "unix-socket", path: this.#socketPath },
			eventsPath,
			ttlMs: this.#opts.ttlMs,
			clock: this.#opts.clock,
		});
		this.#leaseHeld = true;
		this.#leaseEpoch = lease.leaseEpoch;
		this.#socketRecord = {
			ownerId: this.ownerId,
			leaseEpoch: lease.leaseEpoch,
			nonce: lease.leaseTokenHash,
		};
		await publishOwnerSocketRecord(root, sessionId, this.#socketPath, this.#socketRecord);
		this.#heartbeatTimer = setInterval(() => {
			// Once teardown fences the heartbeat we must never start a renewal again:
			// a renewal here would contend the lease mutation lock with the release
			// path and can starve it (lease_lock_timeout).
			if (this.#heartbeatFenced) return;
			const renewal = this.#opts
				.leaseHeartbeat(root, sessionId, this.ownerId, this.#opts.ttlMs, this.#opts.clock)
				.catch(err => {
					// Self-stop if a legitimate dead-owner takeover revoked our lease.
					if (err instanceof Error && err.message.includes("not_lease_holder")) void this.stop().catch(() => {});
				});
			// Track every in-flight renewal so teardown can drain them ALL before
			// releasing the lease. setInterval can start a new renewal before the
			// previous one settles, and lock acquisition is non-FIFO, so awaiting only
			// the latest would leave an older renewal able to contend releaseLease.
			this.#heartbeatInFlight.add(renewal);
			void renewal.finally(() => {
				this.#heartbeatInFlight.delete(renewal);
			});
		}, this.#opts.heartbeatMs);
		this.#heartbeatTimer.unref?.();
		// Inspect the log only after acquiring the lease: the previous writer may
		// have appended its terminal between the state rename and our takeover.
		const existing = await readEvents(root, sessionId, 0);
		// Only the lease holder publishes handles, before exposing the endpoint.
		if (launch) {
			const state = await this.#loadState();
			// Recheck bootstrap evidence before replacing the original handles. A
			// takeover or prior launch could have dispatched without recording an ACK.
			if (launch.restore && lease.leaseEpoch === 1 && existing.length === 0 && isUnlaunchedSession(state)) {
				state.promptCommandId = null;
			}
			state.handle.processHandle = { kind: "runtime-owner", ownerId: this.ownerId, pid: lease.pid };
			state.handle.ownerHandle.endpoint = this.#socketPath;
			state.handle.ownerHandle.heartbeatAt = lease.heartbeatAt;
			state.handle.viewportHandle.tmuxSessionName = launch.tmuxSessionName;
			if (launch.restore) {
				state.blockers = state.blockers.filter(
					blocker => !isOwnerLivenessBlocker(blocker) && blocker !== OWNER_STARTUP_BLOCKER,
				);
				if (state.lifecycle === "started" || (state.lifecycle === "blocked" && !state.blockers.length))
					state.lifecycle = state.promptStartPending ? "submitted" : "observing";
			}
			state.updatedAt = new Date(this.#opts.clock ? this.#opts.clock() : Date.now()).toISOString();
			await this.#framePersistence.writeSessionState(root, state);
		}
		this.#cursor = existing.reduce((max, e) => Math.max(max, e.cursor), 0);
		const previous = await readSessionState(root, sessionId);
		if (
			previous?.promptCommandId &&
			!isTerminal(previous.lifecycle) &&
			!previous.blockers.includes(FAILED_PROMPT) &&
			previous.completionEventId &&
			!previous.promptDispatchPending
		) {
			const missing = !existing.some(event => event.eventId === previous.completionEventId);
			// A manual hold cannot become permission to retry, and an occupied event
			// ID from another command cannot be repaired by a terminal replay.
			if (
				previous.blockers.some(blocker => OPERATOR_HOLDS.has(blocker)) ||
				(!missing && !hasCommandCompletion(previous, existing))
			) {
				this.#recoveryFence = "prompt-identity-unknown";
			} else {
				if (missing)
					this.#missingCompletion = { commandId: previous.promptCommandId, eventId: previous.completionEventId };
			}
			// Older validation writes could displace finalizing before or after its event
			// append. Restore the fence so a retry never sends a completed command again.
			if (previous.lifecycle !== "finalizing" && !this.#recoveryFence) {
				previous.lifecycle = "finalizing";
				await this.#framePersistence.writeSessionState(root, previous);
			}
		}
		// Repair only an evidenced legacy validation overwrite, before the
		// identity fence or our owner_started event can obscure the original tape.
		if (
			previous?.lifecycle === "validating" &&
			previous.promptCommandId === undefined &&
			previous.completionEventId === undefined &&
			!previous.blockers.includes(FAILED_PROMPT) &&
			finalizingCompletion(previous, existing, this.#opts.transport) === "verified"
		) {
			previous.lifecycle = "finalizing";
			await this.#framePersistence.writeSessionState(root, previous);
		}
		const ownerNeverStartedProof = previous ? hasOwnerNeverStartedProof(previous) : false;
		const resumeCommand = this.#missingCompletion?.commandId ?? (previous ? pendingCommand(previous) : undefined);
		const replay = this.#opts.transport.initialReplay;
		if (previous && !ownerNeverStartedProof && missingPromptIdentity(previous, existing))
			this.#recoveryFence = "prompt-identity-unknown";
		else if (resumeCommand && (replay || this.#missingCompletion))
			this.#recoveryFence = replay === "gap" ? "prompt-replay-gap" : "prompt-terminal-pending";
		// Subscribe before reconciling so a host turn that finishes and a transport
		// reconnect that happens during owner replacement cannot be lost.
		const startupFrames: Record<string, unknown>[] = [];
		let bufferingStartupFrames = true;
		if (this.#opts.transport.onEventFrame) {
			this.#unsubscribeFrames = this.#opts.transport.onEventFrame(frame => {
				if (bufferingStartupFrames) {
					startupFrames.push(frame);
					if (startupFrames.length > 256) startupFrames.shift();
				} else {
					this.#handleFrame(frame);
				}
			}, resumeCommand);
		}
		if (this.#opts.transport.onReconnect) {
			this.#unsubscribeReconnect = this.#opts.transport.onReconnect(() => {
				void this.#requestReconcile();
			});
		}
		const reconciliationEvents: Array<{
			severity: Severity;
			kind: string;
			evidence: Record<string, unknown>;
		}> = [];
		const initialReconciliation = await this.#reconcilePendingDispatch();
		if (initialReconciliation) reconciliationEvents.push(initialReconciliation);
		// A reconnect observed during startup reconciliation must trigger a serialized
		// recheck before startup declares the initial fence final.
		while (this.#reconnectPending) {
			this.#reconnectPending = false;
			const rechecked = await this.#reconcilePendingDispatch();
			if (rechecked) reconciliationEvents.push(rechecked);
		}
		await this.#server.listen();
		await this.#emit("info", "owner_started", { ownerId: this.ownerId, leaseEpoch: this.#leaseEpoch });
		for (const event of reconciliationEvents) {
			await this.#emit(event.severity, event.kind, event.evidence);
		}
		bufferingStartupFrames = false;
		for (const frame of startupFrames) this.#handleFrame(frame);
		if (this.#unsubscribeFrames) await this.#drainOperateFrames();
		this.#startupReconciling = false;
		if (this.#reconnectPending) await this.#requestReconcile();
		return { ownerId: this.ownerId, socketPath: this.#socketPath, leaseEpoch: this.#leaseEpoch };
	}

	#nowIso(): string {
		return new Date(this.#opts.clock ? this.#opts.clock() : Date.now()).toISOString();
	}

	#dispatchFence(state: SessionState): string | null {
		const stateReason = dispatchFenceReason(state);
		if (stateReason) {
			if (this.#opts.transport.supportsPromptCorrelation?.() !== true && this.#recoveryFence)
				return this.#recoveryFence;
			return stateReason;
		}
		return this.#recoveryFence ?? null;
	}

	#requestReconcile(): Promise<void> {
		if (this.#stopPromise || this.#retiring) return Promise.resolve();
		this.#reconnectPending = true;
		if (this.#startupReconciling) return Promise.resolve();
		if (this.#reconcileScheduled) return this.#reconcileChain;
		this.#reconcileScheduled = true;
		const run = this.#reconcileChain.then(async () => {
			try {
				while (this.#reconnectPending && !this.#stopPromise && !this.#retiring) {
					this.#reconnectPending = false;
					await this.#reconcileAfterReconnect();
				}
			} finally {
				this.#reconcileScheduled = false;
			}
		});
		this.#reconcileChain = run.catch(() => undefined);
		return this.#reconcileChain;
	}

	#scheduleAdmissionReconcile(): void {
		if (this.#admissionRetryTimer !== null || this.#stopPromise || this.#retiring) return;
		const timer = setTimeout(() => {
			this.#admissionRetryTimer = null;
			if (this.#stopPromise || this.#retiring) return;
			void this.#requestReconcile();
		}, this.#opts.admissionReconcileMs);
		timer.unref?.();
		this.#admissionRetryTimer = timer;
	}

	#clearAdmissionRetryTimer(): void {
		if (this.#admissionRetryTimer === null) return;
		clearTimeout(this.#admissionRetryTimer);
		this.#admissionRetryTimer = null;
	}

	async #ensureReconciledCompletionEvent(commandId: string, turnId?: string): Promise<string> {
		const existing = (await readEvents(this.#opts.root, this.#opts.sessionId, 0)).find(
			event => event.kind === "rpc_agent_completed" && event.evidence.commandId === commandId,
		);
		if (existing) return existing.eventId;
		const eventId = crypto.randomUUID();
		await this.#emit(
			"info",
			"rpc_agent_completed",
			{
				commandId,
				...(turnId === undefined ? {} : { turnId }),
				signal: "completed",
				stopReason: "completed",
				reconciled: true,
			},
			true,
			eventId,
		);
		const persisted = (await readEvents(this.#opts.root, this.#opts.sessionId, 0)).some(
			event =>
				event.eventId === eventId && event.kind === "rpc_agent_completed" && event.evidence.commandId === commandId,
		);
		if (!persisted) throw new Error("frame-persistence-failed");
		return eventId;
	}

	async #persistPendingDispatch(
		clientRef: string,
		mutate: (state: SessionState, pending: DispatchIntent) => boolean | undefined,
	): Promise<SessionState> {
		return await this.#withLifecycleMutation(async () => {
			const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (!state) throw new Error(`session_not_found:${this.#opts.sessionId}`);
			const pending = state.pendingDispatch;
			if (!pending || pending.clientRef !== clientRef) throw new Error("dispatch-intent-lost");
			delete state.ownerNeverStarted;
			const changed = mutate(state, pending);
			if (changed === false) return state;
			state.schemaVersion = SESSION_SCHEMA_VERSION;
			state.updatedAt = this.#nowIso();
			await this.#framePersistence.writeSessionState(this.#opts.root, state);
			return state;
		});
	}

	async #markDispatchUnresolved(clientRef: string): Promise<SessionState> {
		return await this.#persistPendingDispatch(clientRef, state => {
			if (!isTerminal(state.lifecycle)) state.lifecycle = "blocked";
			state.blockers = addBlockers(state.blockers, [DISPATCH_UNKNOWN_BLOCKER]);
		});
	}

	async #clearDispatchIntent(clientRef: string): Promise<SessionState> {
		this.#admissionReconcileActive = false;
		this.#clearAdmissionRetryTimer();
		return await this.#persistPendingDispatch(clientRef, state => {
			const pending = state.pendingDispatch;
			delete state.pendingDispatch;
			delete state.promptDispatchPending;
			if (
				pending?.commandId !== undefined &&
				(state.promptCommandId === pending.commandId || state.promptCommandId === null)
			) {
				state.promptCommandId = null;
				delete state.promptDigest;
				delete state.promptStartPending;
			}
			state.blockers = removeDispatchBlockers(state.blockers);
			if (state.blockers.length === 0 && (state.lifecycle === "blocked" || state.lifecycle === "submitted"))
				state.lifecycle = "observing";
		});
	}

	/**
	 * A pre-send persistence failure can happen after the intent file was renamed
	 * but before sendPrompt ran (for example a post-rename directory-sync error).
	 * Roll the matching intent back; a failed rollback leaves it for the outer
	 * ambiguous-dispatch fence.
	 */
	async #rollbackUnsentDispatchIntent(clientRef: string): Promise<void> {
		const current = await readSessionState(this.#opts.root, this.#opts.sessionId).catch(() => null);
		if (current?.pendingDispatch?.clientRef !== clientRef) return;
		await this.#clearDispatchIntent(clientRef).catch(() => undefined);
	}

	async #startAmbiguousDispatchReconciliation(clientRef: string): Promise<void> {
		this.#admissionReconcileActive = true;
		await this.#markDispatchUnresolved(clientRef).catch(() => undefined);
		void this.#requestReconcile();
	}

	async #reconcileAfterReconnect(): Promise<void> {
		if (this.#stopPromise || this.#retiring) return;
		try {
			const event = await this.#reconcilePendingDispatch();
			if (event) await this.#emit(event.severity, event.kind, event.evidence);
		} catch {
			// Keep the existing fence; a later reconnect or owner replacement can retry.
			if (this.#admissionReconcileActive) this.#scheduleAdmissionReconcile();
		}
	}

	async #reconcilePendingDispatch(): Promise<{
		severity: Severity;
		kind: string;
		evidence: Record<string, unknown>;
	} | null> {
		const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
		if (!state) return null;
		if (!state.pendingDispatch) {
			this.#admissionReconcileActive = false;
			if (hasOwnerNeverStartedProof(state)) {
				await this.#withLifecycleMutation(async () => {
					const current = await readSessionState(this.#opts.root, this.#opts.sessionId);
					if (!current || !hasOwnerNeverStartedProof(current)) return;
					delete current.ownerNeverStarted;
					if (current.promptCommandId == null) current.promptCommandId = null;
					current.schemaVersion = SESSION_SCHEMA_VERSION;
					current.updatedAt = this.#nowIso();
					await this.#framePersistence.writeSessionState(this.#opts.root, current);
				});
				return null;
			}
			if (!isLegacyAmbiguousDispatchState(state)) return null;
			let fenced = false;
			await this.#withLifecycleMutation(async () => {
				const current = await readSessionState(this.#opts.root, this.#opts.sessionId);
				if (!current || !isLegacyAmbiguousDispatchState(current)) return;
				applyLegacyAmbiguousDispatchFence(current);
				current.updatedAt = this.#nowIso();
				await this.#framePersistence.writeSessionState(this.#opts.root, current);
				fenced = true;
			});
			if (!fenced) return null;
			return {
				severity: "critical",
				kind: "dispatch_reconcile_unresolved",
				evidence: { reason: LEGACY_DISPATCH_AMBIGUOUS_REASON, schemaVersion: state.schemaVersion },
			};
		}
		const pending = state.pendingDispatch;
		const unresolved = async (reason: string, extra: Record<string, unknown> = {}) => {
			this.#admissionReconcileActive = false;
			this.#clearAdmissionRetryTimer();
			await this.#persistPendingDispatch(pending.clientRef, current => {
				if (!isTerminal(current.lifecycle)) current.lifecycle = "blocked";
				current.blockers = addBlockers(current.blockers, [DISPATCH_UNKNOWN_BLOCKER]);
			});
			return {
				severity: "critical" as const,
				kind: "dispatch_reconcile_unresolved",
				evidence: { reason, clientRef: pending.clientRef, ...extra },
			};
		};
		if (pending.targetSessionId !== this.#opts.sessionId) {
			await this.#persistPendingDispatch(pending.clientRef, current => {
				if (!isTerminal(current.lifecycle)) current.lifecycle = "blocked";
				current.blockers = addBlockers(current.blockers, [DISPATCH_TARGET_BLOCKER, DISPATCH_UNKNOWN_BLOCKER]);
			});
			return {
				severity: "critical",
				kind: "dispatch_reconcile_unresolved",
				evidence: {
					reason: "target-mismatch",
					clientRef: pending.clientRef,
					targetSessionId: pending.targetSessionId,
				},
			};
		}
		if (this.#opts.transport.supportsPromptCorrelation?.() === false) {
			return await unresolved("host-unsupported");
		}
		if (!this.#opts.transport.reconcilePrompt) {
			// Legacy/test transports only retain replay evidence. An acknowledged
			// command is already bound and can wait for its exact terminal frame;
			// only an unacknowledged intent is ambiguous without reconciliation.
			if (pending.phase === "acknowledged") return null;
			return await unresolved("reconcile-unavailable");
		}
		let reconciled: PromptReconciliationResult;
		try {
			reconciled = await this.#opts.transport.reconcilePrompt(pending.clientRef);
		} catch (error) {
			if (this.#admissionReconcileActive) {
				this.#scheduleAdmissionReconcile();
				return null;
			}
			return await unresolved("reconcile-query-failed", {
				errorName: error instanceof Error ? error.name : "Error",
			});
		}
		if (reconciled.status === "unsupported") return await unresolved("host-unsupported");
		if (reconciled.status === "unknown") return await unresolved("host-outcome-unknown");
		if (reconciled.status === "admitted") {
			// Preflight is still neither accepted nor rejected: keep the pre-ACK
			// state and dispatch fence, record the host correlation, and keep
			// reconciling by clientRef until acceptance, refusal, or terminal evidence.
			this.#admissionReconcileActive = true;
			let changed = false;
			await this.#persistPendingDispatch(pending.clientRef, current => {
				const target = current.pendingDispatch;
				if (!target) return false;
				// A stale preflight observation never downgrades a real ACK.
				if (target.phase === "acknowledged") return false;
				const needsUpdate =
					target.phase !== "admitted" ||
					target.commandId !== reconciled.commandId ||
					(reconciled.turnId !== undefined && target.turnId !== reconciled.turnId);
				if (!needsUpdate) return false;
				target.phase = "admitted";
				target.commandId = reconciled.commandId;
				if (reconciled.turnId !== undefined) target.turnId = reconciled.turnId;
				target.updatedAt = this.#nowIso();
				current.schemaVersion = SESSION_SCHEMA_VERSION;
				current.updatedAt = this.#nowIso();
				changed = true;
				return true;
			});
			this.#scheduleAdmissionReconcile();
			await this.#drainBufferedTerminalFrames(reconciled.commandId);
			if (!changed) return null;
			return {
				severity: "info",
				kind: "dispatch_reconciled",
				evidence: {
					status: reconciled.status,
					clientRef: pending.clientRef,
					commandId: reconciled.commandId,
				},
			};
		}
		if (reconciled.status === "accepted" || reconciled.status === "in_flight") {
			this.#admissionReconcileActive = false;
			this.#clearAdmissionRetryTimer();
			let changed = false;
			await this.#persistPendingDispatch(pending.clientRef, current => {
				const target = current.pendingDispatch;
				if (!target) return false;
				const blockers = removeDispatchBlockers(current.blockers);
				let nextLifecycle = current.lifecycle;
				if (
					current.lifecycle === "started" ||
					current.lifecycle === "new" ||
					(current.lifecycle === "blocked" && blockers.length === 0)
				)
					nextLifecycle = reconciled.status === "in_flight" ? "observing" : "submitted";
				const needsUpdate =
					target.phase !== "acknowledged" ||
					target.commandId !== reconciled.commandId ||
					(reconciled.turnId !== undefined && target.turnId !== reconciled.turnId) ||
					current.blockers.length !== blockers.length ||
					nextLifecycle !== current.lifecycle ||
					current.promptDispatchPending === true ||
					current.promptCommandId !== reconciled.commandId ||
					(current.promptDigest === undefined && target.promptDigest.length > 0) ||
					(reconciled.status !== "in_flight" && current.promptStartPending !== true);
				if (!needsUpdate) return false;
				target.phase = "acknowledged";
				target.commandId = reconciled.commandId;
				if (reconciled.turnId !== undefined) target.turnId = reconciled.turnId;
				target.updatedAt = this.#nowIso();
				delete current.promptDispatchPending;
				current.promptCommandId = reconciled.commandId;
				if (current.promptDigest === undefined) current.promptDigest = target.promptDigest;
				if (reconciled.status !== "in_flight") current.promptStartPending = true;
				current.schemaVersion = SESSION_SCHEMA_VERSION;
				current.blockers = blockers;
				current.lifecycle = nextLifecycle;
				changed = true;
				return true;
			});
			this.#recoveryFence = undefined;
			await this.#drainBufferedTerminalFrames(reconciled.commandId);
			if (!changed) return null;
			return {
				severity: "info",
				kind: "dispatch_reconciled",
				evidence: {
					status: reconciled.status,
					clientRef: pending.clientRef,
					commandId: reconciled.commandId,
				},
			};
		}
		if (reconciled.status === "terminal_ok") {
			this.#admissionReconcileActive = false;
			this.#clearAdmissionRetryTimer();
			const failedOutcome = reconciled.outcome?.kind === "failed" || reconciled.outcome?.reason === "cancelled";
			if (failedOutcome) {
				const refusalNotAdmitted = reconciled.outcome?.admitted === false;
				await this.#persistPendingDispatch(pending.clientRef, current => {
					delete current.pendingDispatch;
					delete current.promptDispatchPending;
					delete current.promptStartPending;
					delete current.completionEventId;
					current.promptCommandId = reconciled.commandId;
					if (current.promptDigest === undefined) current.promptDigest = pending.promptDigest;
					current.schemaVersion = SESSION_SCHEMA_VERSION;
					current.blockers = removeDispatchBlockers(current.blockers);
					if (refusalNotAdmitted) {
						current.promptCommandId = null;
						delete current.promptDigest;
						if (
							current.blockers.length === 0 &&
							(current.lifecycle === "blocked" || current.lifecycle === "submitted")
						)
							current.lifecycle = "observing";
					} else {
						current.blockers = addBlockers(current.blockers, [FAILED_PROMPT, PROMPT_FAILED_BLOCKER]);
						if (!isTerminal(current.lifecycle)) current.lifecycle = "blocked";
					}
				});
				this.#recoveryFence = undefined;
				return {
					severity: refusalNotAdmitted ? "warn" : "critical",
					kind: "dispatch_reconciled",
					evidence: {
						status: "failed",
						clientRef: pending.clientRef,
						commandId: reconciled.commandId,
						hostStatus: "terminal_ok",
						...(reconciled.outcome === undefined ? {} : { outcome: reconciled.outcome }),
						...(refusalNotAdmitted ? { refusalNotAdmitted: true } : {}),
					},
				};
			}
			const completionEventId = await this.#ensureReconciledCompletionEvent(reconciled.commandId, reconciled.turnId);
			await this.#persistPendingDispatch(pending.clientRef, current => {
				delete current.pendingDispatch;
				delete current.promptDispatchPending;
				delete current.promptStartPending;
				current.promptCommandId = reconciled.commandId;
				current.completionEventId = completionEventId;
				if (current.promptDigest === undefined) current.promptDigest = pending.promptDigest;
				current.schemaVersion = SESSION_SCHEMA_VERSION;
				current.blockers = removeDispatchBlockers(current.blockers);
				if (!isTerminal(current.lifecycle) && current.lifecycle !== "finalizing") current.lifecycle = "finalizing";
			});
			this.#recoveryFence = undefined;
			return {
				severity: "info",
				kind: "dispatch_reconciled",
				evidence: {
					status: "terminal_ok",
					clientRef: pending.clientRef,
					commandId: reconciled.commandId,
					reconciledTerminal: true,
				},
			};
		}
		if (reconciled.refusalNotAdmitted) {
			this.#admissionReconcileActive = false;
			this.#clearAdmissionRetryTimer();
			await this.#persistPendingDispatch(pending.clientRef, current => {
				delete current.pendingDispatch;
				delete current.promptDispatchPending;
				delete current.promptStartPending;
				if (current.promptCommandId === reconciled.commandId || current.promptCommandId === null) {
					current.promptCommandId = null;
					delete current.promptDigest;
				}
				current.schemaVersion = SESSION_SCHEMA_VERSION;
				current.blockers = removeDispatchBlockers(current.blockers);
				if (current.blockers.length === 0 && (current.lifecycle === "blocked" || current.lifecycle === "submitted"))
					current.lifecycle = "observing";
			});
			this.#recoveryFence = undefined;
			return {
				severity: "info",
				kind: "dispatch_reconciled",
				evidence: {
					status: "failed",
					refusalNotAdmitted: true,
					clientRef: pending.clientRef,
					commandId: reconciled.commandId,
				},
			};
		}
		this.#admissionReconcileActive = false;
		this.#clearAdmissionRetryTimer();
		await this.#persistPendingDispatch(pending.clientRef, current => {
			delete current.pendingDispatch;
			delete current.promptDispatchPending;
			delete current.promptStartPending;
			current.schemaVersion = SESSION_SCHEMA_VERSION;
			current.blockers = addBlockers(removeDispatchBlockers(current.blockers), [
				FAILED_PROMPT,
				PROMPT_FAILED_BLOCKER,
			]);
			if (!isTerminal(current.lifecycle)) current.lifecycle = "blocked";
		});
		this.#recoveryFence = undefined;
		return {
			severity: "critical",
			kind: "dispatch_reconciled",
			evidence: {
				status: "failed",
				clientRef: pending.clientRef,
				commandId: reconciled.commandId,
				...(reconciled.errorCode === undefined ? {} : { errorCode: reconciled.errorCode }),
			},
		};
	}

	async #loadState(): Promise<SessionState> {
		const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
		if (!state) throw new Error(`session_not_found:${this.#opts.sessionId}`);
		const reconciled = reconcileLiveOwnerState(state);
		if (reconciled.reconciled)
			return this.#withLifecycleMutation(async () => {
				const latest = await readSessionState(this.#opts.root, this.#opts.sessionId);
				if (!latest) throw new Error(`session_not_found:${this.#opts.sessionId}`);
				const current = reconcileLiveOwnerState(latest);
				if (current.reconciled) {
					current.state.schemaVersion = SESSION_SCHEMA_VERSION;
					await this.#framePersistence.writeSessionState(this.#opts.root, current.state);
				}
				return current.state;
			});
		return state;
	}

	/** Map an RPC frame and route it: semantic/signal-bearing -> serial emit; high-frequency progress -> coalesce. */
	#handleFrame(frame: Record<string, unknown>): void {
		const mapped = observeAgentWireFrame(frame);
		if (!mapped) return;
		if (mapped.semantic || (mapped.signal && !mapped.coalesceKey)) {
			const commandId = ownerFrameCommandId(frame);
			const payload = frame.payload;
			const event = payload && typeof payload === "object" && "event" in payload ? payload.event : frame;
			const outcome = event && typeof event === "object" && "outcome" in event ? event.outcome : undefined;
			const failed =
				!!outcome &&
				typeof outcome === "object" &&
				(("kind" in outcome && outcome.kind === "failed") ||
					("reason" in outcome && outcome.reason === "cancelled"));
			const pending = this.#pendingEnds;
			if (mapped.kind === "rpc_agent_completed" && pending) {
				if (typeof commandId !== "string") return;
				if (pending.has(commandId)) return;
				pending.set(commandId, { cursor: this.#opts.transport.eventCursor(), mapped, failed });
				// An offline observer treats rpc_agent_completed as terminal. Never
				// publish that signal until the ACK identifies the owning command.
				this.#enqueueFrame(() => this.#emit("info", "rpc_agent_end_pending", {}, true));
				return;
			}
			this.#enqueueFrame(() => this.#emitMapped(mapped, commandId, failed));
		} else if (mapped.coalesceKey) {
			// Coalesce progress-noise by key; never enqueues a per-frame emit, so a message_update
			// storm cannot starve semantic frames. Bound memory.
			this.#coalesced.set(mapped.coalesceKey, true);
			if (this.#coalesced.size > 256) {
				const oldest = this.#coalesced.keys().next().value;
				if (oldest !== undefined) this.#coalesced.delete(oldest);
			}
		}
	}

	#enqueueFrame(write: () => Promise<void>, kind: "frame" | "admission" = "frame"): void {
		this.#framePump = this.#framePump
			.then(async () => {
				// Even if an earlier append failed, persist the admission fence:
				// restart must neither resend the turn nor infer a missing terminal.
				if (kind === "frame") {
					if (this.#framePumpFailure !== null) return;
					await this.#flushCoalesced();
				}
				await write();
			})
			.catch(error => {
				if (this.#framePumpFailure === null) this.#framePumpFailure = error;
			});
	}

	async #flushCoalesced(): Promise<void> {
		if (this.#coalesced.size === 0) return;
		const coalescedFrames = this.#coalesced.size;
		this.#coalesced.clear();
		await this.#emit("info", "rpc_activity", { coalescedFrames }, true);
	}

	async #drainBufferedTerminalFrames(commandId?: string): Promise<void> {
		const buffered = this.#bufferedTerminalFrames;
		if (buffered.length === 0) return;
		this.#bufferedTerminalFrames = [];
		for (const frame of buffered) {
			if (commandId !== undefined && frame.commandId !== commandId) continue;
			await this.#emitMapped(frame.mapped, frame.commandId, frame.failed);
		}
	}

	async #emitMapped(mapped: AgentWireOwnerObservation, commandId: unknown, failed = false): Promise<void> {
		const isTerminalFrame = mapped.kind === "rpc_agent_completed" || mapped.kind === "rpc_agent_failed";
		const failedOutcome =
			failed || (mapped.kind === "rpc_agent_completed" && mapped.evidence.outcomeKind === "failed");
		const refusedNotAdmitted = failedOutcome && mapped.evidence.outcomeAdmitted === false;
		let eventId: string = crypto.randomUUID();
		if (isTerminalFrame) {
			const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (state?.pendingDispatch) {
				const pending = state.pendingDispatch;
				// Before the ACK persists the commandId, a fast invocation can already
				// emit its correlated terminal frame. Buffer it while intent identity is
				// open, then drain it against the durable commandId after ACK persistence.
				if (pending.phase === "intent") {
					if (typeof commandId === "string") {
						this.#bufferedTerminalFrames.push({ mapped, commandId, failed });
						if (this.#bufferedTerminalFrames.length > 16) this.#bufferedTerminalFrames.shift();
						if (state.blockers.includes(DISPATCH_UNKNOWN_BLOCKER)) {
							this.#admissionReconcileActive = true;
							void this.#requestReconcile();
						}
					}
					return;
				}
				// An unrelated host run or an uncorrelated frame cannot settle the
				// harness-owned command. Only its exact accepted commandId may.
				if (typeof commandId !== "string" || commandId !== pending.commandId) return;
			}
			if (mapped.kind === "rpc_agent_completed") {
				const applicable = await this.#withLifecycleMutation(async () => {
					const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
					if (!state) return null;
					const pending = state.pendingDispatch;
					if (typeof commandId !== "string") {
						if (pending || pendingCommand(state) !== undefined) return false;
						if (refusedNotAdmitted || failedOutcome) return false;
						if (state.lifecycle !== "started") return false;
						state.lifecycle = "finalizing";
						state.schemaVersion = SESSION_SCHEMA_VERSION;
						state.updatedAt = this.#nowIso();
						await this.#framePersistence.writeSessionState(this.#opts.root, state);
						return true;
					}
					const matchesPending =
						pending !== undefined &&
						(pending.phase === "acknowledged" || pending.phase === "admitted") &&
						pending.commandId === commandId;
					if (pending && !matchesPending) return false;
					const missing = this.#missingCompletion;
					if (
						missing &&
						missing.commandId === commandId &&
						state.lifecycle === "finalizing" &&
						state.promptCommandId === commandId &&
						state.completionEventId === missing.eventId
					) {
						// Replay repairs only the reserved event, never a different command or a duplicate.
						this.#missingCompletion = undefined;
						if (!failedOutcome) {
							eventId = missing.eventId;
							if (matchesPending) {
								delete state.pendingDispatch;
								this.#admissionReconcileActive = false;
								this.#clearAdmissionRetryTimer();
								state.blockers = removeDispatchBlockers(state.blockers);
								state.schemaVersion = SESSION_SCHEMA_VERSION;
								state.updatedAt = this.#nowIso();
								await this.#framePersistence.writeSessionState(this.#opts.root, state);
							}
							return true;
						}
						delete state.completionEventId;
					} else if (!matchesPending && pendingCommand(state) !== commandId) return false;
					delete state.promptStartPending;
					delete state.promptDispatchPending;
					if (matchesPending) {
						delete state.pendingDispatch;
						this.#admissionReconcileActive = false;
						this.#clearAdmissionRetryTimer();
						if (state.promptCommandId == null) state.promptCommandId = commandId;
						if (state.promptDigest === undefined && pending) state.promptDigest = pending.promptDigest;
						state.blockers = removeDispatchBlockers(state.blockers);
						state.schemaVersion = SESSION_SCHEMA_VERSION;
					}
					if (failedOutcome) {
						if (refusedNotAdmitted) {
							state.blockers = removeDispatchBlockers(state.blockers);
							if (state.promptCommandId === commandId) {
								state.promptCommandId = null;
								delete state.promptDigest;
							}
							delete state.promptStartPending;
							if (
								state.blockers.length === 0 &&
								(state.lifecycle === "blocked" ||
									state.lifecycle === "submitted" ||
									state.lifecycle === "observing")
							)
								state.lifecycle = "observing";
						} else {
							state.lifecycle = "blocked";
							state.blockers = addBlockers(removeDispatchBlockers(state.blockers), [
								FAILED_PROMPT,
								PROMPT_FAILED_BLOCKER,
							]);
						}
					} else {
						state.lifecycle = "finalizing";
						state.completionEventId = eventId;
						// An exact terminal for a persisted command settles a state that the
						// legacy ambiguity fence marked unknown despite having its commandId.
						if (state.promptCommandId === commandId)
							state.blockers = state.blockers.filter(blocker => blocker !== DISPATCH_UNKNOWN_BLOCKER);
					}
					state.updatedAt = this.#nowIso();
					await this.#framePersistence.writeSessionState(this.#opts.root, state);
					return true;
				});
				if (this.#framePumpFailure !== null) return;
				if (applicable) {
					this.#recoveryFence = undefined;
					if (failedOutcome && !refusedNotAdmitted)
						return this.#emit("critical", "rpc_agent_failed", { signal: "error", commandId }, true, eventId);
				} else if (!refusedNotAdmitted) return;
			}
		}
		const emittedSignal = refusedNotAdmitted ? "error" : mapped.signal;
		await this.#emit(
			refusedNotAdmitted ? "warn" : mapped.severity,
			mapped.kind,
			emittedSignal
				? {
						...mapped.evidence,
						signal: emittedSignal,
						...(mapped.kind === "rpc_agent_completed" && typeof commandId === "string" ? { commandId } : {}),
					}
				: mapped.evidence,
			true,
			eventId,
		);
	}

	#aggregateSignals(events: EventEnvelope[]): string[] {
		const out: string[] = [];
		const vocab = OBSERVED_SIGNALS as readonly string[];
		const add = (s: unknown): void => {
			if (typeof s === "string" && vocab.includes(s) && !out.includes(s)) out.push(s);
		};
		for (const e of events) {
			add((e.evidence as { signal?: unknown } | undefined)?.signal);
			if (e.kind === "prompt_accepted") add("prompt-accepted");
		}
		return out;
	}

	#eventSubmitGateReason(kind: string, evidence: Record<string, unknown>): string | null {
		const reason = typeof evidence.reason === "string" ? evidence.reason : null;
		const signal = typeof evidence.signal === "string" ? evidence.signal : null;
		const rpcActive =
			kind === "prompt_accepted" ||
			reason === "pre-state-not-idle" ||
			kind.startsWith("rpc_") ||
			signal === "prompt-accepted" ||
			signal === "streaming" ||
			signal === "tool-call" ||
			signal === "test-running";
		return rpcActive ? "rpc-not-idle" : null;
	}

	async #emit(
		severity: Severity,
		kind: string,
		evidence: Record<string, unknown>,
		framePersistence = false,
		eventId: string = crypto.randomUUID(),
	): Promise<void> {
		const lease = await readLease(this.#opts.root, this.#opts.sessionId);
		// Single-writer guard: only emit while we still hold a live lease.
		if (!lease || !canWriteEvents(lease, this.ownerId, this.#opts.clock)) return;
		const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
		const view = state
			? buildStateView(state, true)
			: {
					sessionId: this.#opts.sessionId,
					lifecycle: "started" as const,
					harness: "gajae-code" as const,
					ownerLive: true,
					blockers: [],
				};
		const recoveryFence = state ? this.#dispatchFence(state) : null;
		const submitGateReason =
			recoveryFence ?? (state && pendingSubmitReason(state)) ?? this.#eventSubmitGateReason(kind, evidence);
		const envelope: EventEnvelope = {
			eventId,
			cursor: ++this.#cursor,
			createdAt: new Date(this.#opts.clock ? this.#opts.clock() : Date.now()).toISOString(),
			severity,
			kind,
			state: view,
			evidence,
			nextAllowedActions: nextAllowedActions(view.lifecycle, true, {
				submitUnavailableReason: submitGateReason,
				recoveryFence,
			}),
			writer: { ownerId: this.ownerId, leaseEpoch: this.#leaseEpoch },
		};
		await (framePersistence ? this.#framePersistence.appendEvent : appendEvent)(
			this.#opts.root,
			this.#opts.sessionId,
			envelope,
		);
	}

	#response(
		state: SessionState,
		evidence: Record<string, unknown>,
		ok = true,
		submitGateReason: string | null = null,
	): PrimitiveResponse {
		const recoveryFence = this.#dispatchFence(state);
		return {
			ok,
			state: buildStateView(state, true),
			evidence,
			nextAllowedActions: nextAllowedActions(state.lifecycle, true, {
				submitUnavailableReason: recoveryFence ?? submitGateReason ?? pendingSubmitReason(state),
				recoveryFence,
			}),
		};
	}

	#submitGateReason(state: SessionState, rpcState: SessionStateSnapshot | null): string | null {
		const recoveryFence = this.#dispatchFence(state);
		if (recoveryFence) return recoveryFence;
		if (this.#finalizationInProgress) return FINALIZE_IN_PROGRESS_REASON;
		if (this.#opts.transport.supportsPromptCorrelation?.() === false) return DISPATCH_UNSUPPORTED_REASON;
		const rpcReason = rpcState
			? rpcState.isStreaming || rpcState.steeringQueueDepth > 0 || rpcState.followupQueueDepth > 0
				? "rpc-not-idle"
				: null
			: "rpc-not-live";
		return (
			this.#recoveryFence ?? submitUnavailableReason(state.lifecycle, true, rpcReason ?? pendingSubmitReason(state))
		);
	}

	async #withReceiptSpoolFromInput<T>(input: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
		const requested = input[RECEIPT_SPOOL_DIR_ENV];
		if (typeof requested === "string" && requested.trim()) return withReceiptSpoolDir(requested, fn);
		return fn();
	}

	async #withLifecycleMutation<T>(fn: () => Promise<T>): Promise<T> {
		const previous = this.#lifecycleMutation;
		let unlock!: () => void;
		this.#lifecycleMutation = new Promise<void>(resolve => {
			unlock = resolve;
		});
		await previous;
		try {
			return await fn();
		} finally {
			unlock();
		}
	}

	#withRetirementSensitiveWork<T>(work: () => Promise<T>): Promise<T> {
		const operation = work();
		let done!: Promise<void>;
		done = operation
			.then(
				() => undefined,
				() => undefined,
			)
			.then(() => {
				this.#activeRetirementSensitiveWork.delete(done);
			});
		this.#activeRetirementSensitiveWork.add(done);
		return operation;
	}

	async #joinRetirementSensitiveWork(): Promise<void> {
		await Promise.all([...this.#activeRetirementSensitiveWork]);
	}

	#withOwnedValidationWork<T>(requestSignal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const controller = new AbortController();
		const done = Promise.withResolvers<void>();
		const active = { controller, done: done.promise };
		const abortFromRequest = (): void => controller.abort(requestSignal.reason);
		if (requestSignal.aborted) abortFromRequest();
		else requestSignal.addEventListener("abort", abortFromRequest, { once: true });
		if (this.#stopPromise) controller.abort(new Error("owner_stopping"));
		this.#activeValidationWork.add(active);
		return (async () => {
			try {
				return await work(controller.signal);
			} catch (error) {
				if (controller.signal.aborted && !(error instanceof ValidationObservationUncertainError)) {
					this.#validationStopFailure = error;
				}
				throw error;
			} finally {
				requestSignal.removeEventListener("abort", abortFromRequest);
				this.#activeValidationWork.delete(active);
				done.resolve();
			}
		})();
	}

	async #stopActiveValidationWork(): Promise<void> {
		const active = [...this.#activeValidationWork];
		for (const work of active) work.controller.abort(new Error("owner_stopping"));
		await Promise.all(active.map(work => work.done));
		if (this.#validationStopFailure !== null) {
			throw new AggregateError([this.#validationStopFailure], "Runtime owner validation cleanup failed.");
		}
	}

	async #persistValidationLifecycle(
		signal: AbortSignal,
		lifecycle: SessionState["lifecycle"],
		blockers?: string[],
	): Promise<{ state: SessionState; persisted: boolean }> {
		return this.#withLifecycleMutation(async () => {
			const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (!state) throw new Error(`session_not_found:${this.#opts.sessionId}`);
			if (signal.aborted || state.lifecycle === "retired") {
				return { state, persisted: false };
			}
			if (state.lifecycle === "completed") return { state, persisted: lifecycle === "completed" };
			if (
				state.promptDispatchPending ||
				state.blockers.includes(FAILED_PROMPT) ||
				(state.promptStartPending && lifecycle !== "submitted")
			)
				return { state, persisted: false };
			if (
				state.completionEventId &&
				!hasCommandCompletion(state, await readEvents(this.#opts.root, this.#opts.sessionId, 0))
			)
				return { state, persisted: false };
			// A validation result does not consume the completed turn. Keep it
			// resumable by operate, including after an owner restart.
			if (state.lifecycle === "finalizing" && lifecycle === "validating") return { state, persisted: true };
			if (lifecycle === "completed" && (state.pendingDispatch || this.#dispatchFence(state) !== null))
				return { state, persisted: false };
			if (lifecycle === "completed" && state.promptCommandId && !state.completionEventId)
				return { state, persisted: false };
			if (state.lifecycle === "finalizing" && (lifecycle === "observing" || lifecycle === "submitted")) {
				return { state, persisted: false };
			}
			// Failed checks do not undo a dispatch. Keep both bound completions and
			// incomplete legacy terminals fenced until finalization can be retried.
			const keepDispatchFence =
				lifecycle === "blocked" &&
				state.lifecycle === "finalizing" &&
				(!!state.promptCommandId ||
					!isUndispatchedReview(state, await readEvents(this.#opts.root, this.#opts.sessionId, 0)));
			if (!keepDispatchFence) {
				state.lifecycle = lifecycle;
				if (lifecycle === "completed" || lifecycle === "retired") delete state.pendingDispatch;
			}
			if (blockers) state.blockers = addBlockers(blockers, state.blockers.filter(isRecoveryBlocker));
			state.schemaVersion = SESSION_SCHEMA_VERSION;
			state.updatedAt = new Date(this.#opts.clock ? this.#opts.clock() : Date.now()).toISOString();
			await writeSessionState(this.#opts.root, state);
			return { state, persisted: true };
		});
	}

	async #persistOwnedReceipt(
		signal: AbortSignal,
		family: "validation" | "completion" | "review-failure" | "review-verdict",
		receipt: ReceiptEnvelope<unknown>,
		legacyCommandId?: string,
	): Promise<ReceiptIndexEntry | null> {
		// A queued terminal may itself need the lifecycle lock. Drain first.
		await this.#drainOperateFrames();
		return this.#withLifecycleMutation(async () => {
			const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (!state) throw new Error(`session_not_found:${this.#opts.sessionId}`);
			if (
				signal.aborted ||
				this.#retiring ||
				this.#stopPromise ||
				state.promptDispatchPending ||
				state.promptStartPending ||
				state.blockers.includes(FAILED_PROMPT) ||
				state.lifecycle === "retired" ||
				state.lifecycle === "completed"
			) {
				return null;
			}
			// A start ACK only permits validation. Once a command is bound,
			// terminal receipts need the exact successful end under this lock.
			if (
				family !== "validation" &&
				state.promptCommandId &&
				!hasCommandCompletion(state, await readEvents(this.#opts.root, this.#opts.sessionId, 0))
			)
				return null;
			// A disconnect or a new live event can invalidate the replay during validation.
			if (
				family !== "validation" &&
				legacyCommandId &&
				(state.lifecycle !== "finalizing" ||
					state.promptCommandId !== undefined ||
					this.#opts.transport.legacyCompletedCommandId !== legacyCommandId)
			)
				throw new Error("frame-persistence-failed");
			return writeReceiptImmutable(this.#opts.root, this.#opts.sessionId, family, receipt.receiptId, receipt);
		});
	}

	#finalizeChecksForOwner(checks: FinalizeChecks, signal: AbortSignal, legacyCommandId?: string): FinalizeChecks {
		return {
			runValidation: (spec, validationSignal) => checks.runValidation(spec, validationSignal ?? signal),
			resolveCommit: () => checks.resolveCommit(),
			commitOnBranch: (commit, branch) => checks.commitOnBranch(commit, branch),
			prOrIssue: () => checks.prOrIssue(),
			writeReceipt: (family, receipt) => this.#persistOwnedReceipt(signal, family, receipt, legacyCommandId),
		};
	}

	async #handle(req: EndpointHandlerRequest): Promise<unknown> {
		if (this.#stopPromise && !this.#retiring && req.verb === "retire") {
			return { ok: false, error: "owner_stopping" };
		}
		if (
			(this.#stopPromise || this.#retiring) &&
			(req.verb === "submit" ||
				req.verb === "recover" ||
				req.verb === "observe" ||
				req.verb === "validate" ||
				req.verb === "finalize" ||
				req.verb === "operate")
		) {
			return { ok: false, error: this.#retiring ? "owner_retiring" : "owner_stopping" };
		}
		const promptOperation = req.verb === "submit" || req.verb === "operate";
		if (promptOperation && this.#promptOperationActive > 0) {
			return this.#response(
				await this.#loadState(),
				{ accepted: false, submitted: false, reason: "rpc-not-idle" },
				false,
				"rpc-not-idle",
			);
		}
		if (promptOperation) this.#promptOperationActive += 1;
		try {
			return await this.#handleRequest(req);
		} finally {
			if (promptOperation) this.#promptOperationActive -= 1;
		}
	}

	async #handleRequest(req: EndpointHandlerRequest): Promise<unknown> {
		if (
			req.verb === "submit" ||
			req.verb === "recover" ||
			req.verb === "validate" ||
			req.verb === "finalize" ||
			req.verb === "operate"
		) {
			if (this.#recoveryFence) await this.#drainOperateFrames();
			else await this.#framePump;
			const state = await this.#loadState();
			const fence = this.#dispatchFence(state);
			const pendingAcknowledged = state.pendingDispatch?.phase === "acknowledged";
			if (fence && !(req.verb === "validate" && pendingAcknowledged)) {
				const reason =
					req.verb === "operate" && state.blockers.includes(FAILED_PROMPT) && fence === PROMPT_FAILED_BLOCKER
						? FAILED_PROMPT
						: fence;
				return this.#response(state, { accepted: false, submitted: false, reason }, false, reason);
			}
		}
		switch (req.verb) {
			case "ping":
				return { ok: true, ownerId: this.ownerId, leaseEpoch: this.#leaseEpoch };
			case "submit":
				return await this.#withRetirementSensitiveWork(() => this.#submit(req.input));
			case "operate":
				return await this.#withReceiptSpoolFromInput(req.input, () => this.#operate(req.input, req.signal));
			case "observe":
				return this.#withRetirementSensitiveWork(() => this.#observe());
			case "retire":
				return this.#retire();
			case "finalize":
				return this.#withReceiptSpoolFromInput(req.input, () => this.#finalize(req.input, req.signal));
			case "recover":
				return this.#withRetirementSensitiveWork(() =>
					this.#withReceiptSpoolFromInput(req.input, () => this.#recover()),
				);
			case "validate":
				return this.#withReceiptSpoolFromInput(req.input, () => this.#validate(req.signal));
			default:
				return { ok: false, error: `owner_unsupported_verb:${req.verb}` };
		}
	}

	async #observeGit(operateGoal?: string): Promise<Observation> {
		const forOperate = operateGoal !== undefined;
		const state = await this.#loadState();
		const workspace = state.handle.workspace;
		let streaming = false;
		let rpcState: SessionStateSnapshot | null = null;
		try {
			rpcState = await this.#opts.transport.getState();
			streaming = rpcState.isStreaming;
		} catch {
			streaming = false;
		}
		let gitDelta: GitDelta = "unknown";
		let branch = state.handle.branch;
		let deleted = false;
		if (!existsSync(workspace)) {
			deleted = true;
		} else {
			try {
				branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
					env: projectSafeSpawnEnv(),
					cwd: workspace,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				}).trim();
			} catch {
				// keep prior branch
			}
			try {
				const porcelain = execFileSync("git", ["status", "--porcelain"], {
					env: projectSafeSpawnEnv(),
					cwd: workspace,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "ignore"],
				});
				gitDelta = porcelain.trim().length > 0 ? "dirty" : "clean";
			} catch {
				gitDelta = "unknown";
			}
		}
		const rpcLive = this.#opts.transport.isLive ? this.#opts.transport.isLive() : rpcState !== null;
		const rpcLastFrameAt = this.#opts.transport.lastFrameAt ? this.#opts.transport.lastFrameAt() : null;
		// Sticky semantic signals come from the persisted owner event log -> survive polling gaps.
		if (forOperate) await this.#drainOperateFrames();
		const events = await readEvents(this.#opts.root, this.#opts.sessionId, 0);
		if (forOperate && state.lifecycle === "finalizing") {
			if (finalizingCompletion(state, events, this.#opts.transport, operateGoal) !== "verified")
				throw new Error("frame-persistence-failed");
			if (
				state.promptCommandId === undefined &&
				(!rpcLive || !rpcState || streaming || rpcState.steeringQueueDepth || rpcState.followupQueueDepth)
			)
				throw new Error("frame-persistence-failed");
		}
		const recent = events.slice(-200);
		// Sticky completion is useful to observers, but cannot authorize a new turn.
		const observedSignals = this.#aggregateSignals(recent)
			.filter(
				signal =>
					signal !== "completed" ||
					(!forOperate &&
						(state.lifecycle === "finalizing" || state.lifecycle === "completed") &&
						hasCommandCompletion(state, recent)),
			)
			.slice(0, 7);
		observedSignals.push(streaming ? "streaming" : "idle");
		const stamps = [state.updatedAt, rpcLastFrameAt, recent.at(-1)?.createdAt].filter(
			(t): t is string => typeof t === "string",
		);
		const lastActivityAt = stamps.length > 0 ? (stamps.sort().at(-1) ?? state.updatedAt) : state.updatedAt;
		const submitGateReason = this.#submitGateReason(state, rpcState);
		return {
			lifecycle: state.lifecycle,
			ownerLive: true,
			cwd: workspace,
			branch,
			gitDelta,
			lastActivityAt,
			observedSignals,
			risk: deleted ? "deleted-worktree" : "normal",
			rpcLive,
			rpcLastFrameAt,
			readyForSubmit: submitGateReason === null,
			submitUnavailableReason: submitGateReason,
		};
	}

	async #validate(requestSignal: AbortSignal): Promise<PrimitiveResponse> {
		return this.#withOwnedValidationWork(requestSignal, async signal => {
			const state = await this.#loadState();
			const canceledResponse = async (evidence: Record<string, unknown>): Promise<PrimitiveResponse> => {
				const latest = await readSessionState(this.#opts.root, this.#opts.sessionId);
				if (!latest) throw new Error(`session_not_found:${this.#opts.sessionId}`);
				return this.#response(latest, evidence, false);
			};
			if (signal.aborted) return canceledResponse({ canceled: true, validation: [] });
			if (state.handle.mode === "review") {
				// Review-only sessions do not run implementation validation and never attach PR metadata.
				const updated = await this.#persistValidationLifecycle(signal, "validating");
				if (updated.persisted) await this.#emit("info", "validated", { count: 0, reviewOnly: true });
				return this.#response(updated.state, { validation: [], reviewOnly: true }, updated.persisted);
			}
			const checks = this.#finalizeChecks ?? defaultFinalizeChecks(state.handle.workspace);
			const commit = await checks.resolveCommit();
			if (signal.aborted) return canceledResponse({ canceled: true, validation: [] });
			const subject: ReceiptSubject = {
				workspace: state.handle.workspace,
				branch: state.handle.branch,
				head: commit,
				commit,
			};
			const validation: { name: string; valid: boolean; exitStatus: number }[] = [];
			for (const spec of this.#validationCommands ?? []) {
				if (signal.aborted) return canceledResponse({ canceled: true, validation });
				let run: ValidationRun;
				try {
					run = await checks.runValidation(spec, signal);
				} catch (caught) {
					if (caught instanceof ValidationObservationUncertainError) {
						if (signal.aborted) return canceledResponse({ canceled: true, validation });
						const updated = await this.#persistValidationLifecycle(signal, "blocked", [
							`validation-unknown:${spec.name}`,
						]);
						if (updated.persisted) {
							await this.#emit("critical", "validation_uncertain", {
								name: spec.name,
								exactCommand: caught.exactCommand,
								cwd: caught.cwd,
							});
						}
						return this.#response(updated.state, { uncertain: true, name: spec.name, validation }, false);
					}
					throw caught;
				}
				if (signal.aborted) return canceledResponse({ canceled: true, validation });
				const evidence: ValidationEvidence = {
					command: spec.name,
					exactCommand: run.exactCommand,
					cwd: run.cwd,
					exitStatus: run.exitStatus,
					pass: run.pass,
					commitUnderTest: commit,
				};
				const receipt = buildReceipt<ValidationEvidence>({
					receiptId: `val-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
					sessionId: this.#opts.sessionId,
					family: "validation",
					source: "owner",
					subject,
					evidence,
					valid: run.pass,
				});
				const entry = await this.#persistOwnedReceipt(signal, "validation", receipt);
				if (!entry) return canceledResponse({ canceled: true, validation });
				validation.push({ name: spec.name, valid: validateReceipt(receipt).valid, exitStatus: run.exitStatus });
			}
			const updated = await this.#persistValidationLifecycle(signal, "validating");
			if (updated.persisted) await this.#emit("info", "validated", { count: validation.length });
			return this.#response(updated.state, { validation }, updated.persisted);
		});
	}

	async #recover(): Promise<PrimitiveResponse> {
		const obs = await this.#observeGit();
		let state = await this.#loadState();
		const recoveringPriorVanish = state.blockers.some(isOwnerVanishedBlocker);
		const recoveryObservation: Observation = recoveringPriorVanish
			? { ...obs, ownerLive: false, risk: obs.gitDelta === "dirty" ? "vanished-dirty" : obs.risk }
			: obs;
		const decision = classifyRecovery({ observation: recoveryObservation, retryBudget: { ...DEFAULT_RETRY_BUDGET } });
		let vanishReceiptId: string | null = null;
		if (requiresVanishBeforeAction(decision.classification)) {
			const dirty = recoveryObservation.gitDelta === "dirty" || recoveryObservation.gitDelta === "unknown";
			const p = dirty ? preserveDirtyWorktree(recoveryObservation.cwd) : null;
			const evidence: VanishEvidence = {
				classification: decision.classification,
				gitDelta: recoveryObservation.gitDelta,
				gitStatusPorcelain: p
					? `tracked:${p.trackedDiffSha256};untracked:${p.untrackedManifest.length}`
					: recoveryObservation.observedSignals.join(","),
				untrackedManifest: p?.untrackedManifest ?? [],
				preservation: p?.stashRef ? "stash" : "snapshot",
				stashRef: p?.stashRef ?? null,
				snapshotComplete: p?.snapshotComplete ?? true,
				forbiddenActions: dirty ? ["restart-clean", "delete", "reset"] : [],
			};
			const receipt = buildReceipt<VanishEvidence>({
				receiptId: `vanish-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
				sessionId: this.#opts.sessionId,
				family: "vanish",
				source: "owner",
				subject: {
					workspace: recoveryObservation.cwd,
					branch: recoveryObservation.branch,
					head: null,
					commit: null,
				},
				evidence,
			});
			await writeReceiptImmutable(this.#opts.root, this.#opts.sessionId, "vanish", receipt.receiptId, receipt);
			vanishReceiptId = receipt.receiptId;
		}
		if (vanishReceiptId) {
			state = await this.#withLifecycleMutation(async () => {
				const current = await readSessionState(this.#opts.root, this.#opts.sessionId);
				if (!current) throw new Error(`session_not_found:${this.#opts.sessionId}`);
				const legacyFenced = applyLegacyAmbiguousDispatchFence(current);
				if (
					!legacyFenced &&
					(current.lifecycle !== "blocked" ||
						current.promptDispatchPending ||
						!current.blockers.some(isOwnerVanishedBlocker))
				)
					return current;
				current.blockers = current.blockers.filter(blocker => !isOwnerVanishedBlocker(blocker));
				if (!current.blockers.length) current.lifecycle = current.promptStartPending ? "submitted" : "observing";
				current.updatedAt = new Date(this.#opts.clock ? this.#opts.clock() : Date.now()).toISOString();
				await writeSessionState(this.#opts.root, current);
				return current;
			});
		}
		await this.#emit(decision.severity, "recover_classified", { classification: decision.classification });
		return this.#response(state, { decision, observation: recoveryObservation, vanishReceiptId });
	}

	async #operate(input: Record<string, unknown>, requestSignal: AbortSignal): Promise<PrimitiveResponse> {
		return this.#withOwnedValidationWork(requestSignal, signal => this.#operateOwned(input, signal));
	}

	async #drainOperateFrames(): Promise<void> {
		await this.#framePump;
		if (this.#framePumpFailure !== null)
			throw new Error("frame-persistence-failed", { cause: this.#framePumpFailure });
	}

	async #operateOwned(input: Record<string, unknown>, signal: AbortSignal): Promise<PrimitiveResponse> {
		const goal = typeof input.goal === "string" ? input.goal : "";
		await this.#framePump;
		const state = await this.#loadState();
		if (this.#framePumpFailure !== null)
			return this.#response(state, { reason: "frame-persistence-failed" }, false, "frame-persistence-failed");
		if (!goal) return this.#response(state, { error: "empty-goal" }, false);
		if (state.blockers.includes(FAILED_PROMPT))
			return this.#response(state, { reason: FAILED_PROMPT }, false, FAILED_PROMPT);
		if (state.lifecycle === "finalizing") {
			const events = await readEvents(this.#opts.root, this.#opts.sessionId, 0);
			const completion = finalizingCompletion(state, events, this.#opts.transport, goal);
			if (completion === "invalid") {
				if (state.promptCommandId && state.completionEventId === undefined)
					return this.#response(
						state,
						{ accepted: false, submitted: false, reason: "lifecycle-not-idle:finalizing" },
						false,
						"lifecycle-not-idle:finalizing",
					);
				throw new Error("frame-persistence-failed");
			}
			if (completion === "goal-mismatch")
				return this.#response(state, { reason: "prompt-goal-mismatch" }, false, "prompt-goal-mismatch");
		}
		if (state.promptStartPending)
			return this.#response(state, { reason: "prompt-start-pending" }, false, "prompt-start-pending");
		if (
			state.lifecycle === "finalizing" &&
			state.promptDigest &&
			state.promptDigest !== crypto.createHash("sha256").update(goal).digest("hex")
		)
			return this.#response(state, { reason: "prompt-goal-mismatch" }, false, "prompt-goal-mismatch");
		if (isTerminal(state.lifecycle))
			return this.#response(state, { reason: `lifecycle-terminal:${state.lifecycle}` }, false);
		const baseChecks = this.#finalizeChecks ?? defaultFinalizeChecks(state.handle.workspace);
		const legacyCommandId =
			state.lifecycle === "finalizing" && state.promptCommandId === undefined
				? this.#opts.transport.legacyCompletedCommandId
				: undefined;
		const finalizeChecks = this.#finalizeChecksForOwner(baseChecks, signal, legacyCommandId);
		const emitOperateEvent = async (
			severity: Severity,
			kind: string,
			evidence: Record<string, unknown>,
		): Promise<void> => {
			if (signal.aborted) return;
			if (kind === "operate_observation_window_ended") {
				const lifecycle = evidence.lifecycle === "submitted" ? "submitted" : "observing";
				const persisted = await this.#persistValidationLifecycle(signal, lifecycle, []);
				if (!persisted.persisted) return;
			} else if (kind === "operate_blocked" || kind === "operate_finalized") {
				const lifecycle = kind === "operate_finalized" && evidence.completed === true ? "completed" : "blocked";
				const blockers = Array.isArray(evidence.blockers)
					? evidence.blockers.filter((blocker): blocker is string => typeof blocker === "string")
					: lifecycle === "completed"
						? []
						: undefined;
				const persisted = await this.#persistValidationLifecycle(signal, lifecycle, blockers);
				if (!persisted.persisted) return;
			}
			if (kind === "operate_started" && state.lifecycle === "finalizing" && state.promptCommandId === undefined)
				return this.#emit(severity, "operate_resumed", {});
			await this.#emit(severity, kind, evidence);
		};
		const result: OperateResult = await operate(goal, {
			root: this.#opts.root,
			sessionId: this.#opts.sessionId,
			workspace: state.handle.workspace,
			branch: state.handle.branch ?? "",
			transport: this.#opts.transport,
			acceptanceTimeoutMs: this.#opts.acceptanceTimeoutMs,
			acceptPrompt: (transport, prompt, timeout) => this.#acceptPrompt(transport, prompt, timeout),
			finalizing: state.lifecycle === "finalizing",
			isFinalizing: async () => {
				await this.#drainOperateFrames();
				return (await this.#loadState()).lifecycle === "finalizing";
			},
			observe: async () => {
				await this.#drainOperateFrames();
				return this.#observeGit(goal);
			},
			finalizeBlocker: async () => this.#dispatchFence(await this.#loadState()),
			finalizeChecks,
			validationCommands: this.#validationCommands,
			maxIterations: typeof input.maxIterations === "number" ? input.maxIterations : 5,
			emit: emitOperateEvent,
		});
		if (signal.aborted) {
			const latest = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (!latest) throw new Error(`session_not_found:${this.#opts.sessionId}`);
			return this.#response(latest, { canceled: true, operate: result }, false);
		}
		// Persist the loop's lifecycle/blockers from a fresh state under the same lock
		// as retire so an older operation snapshot cannot resurrect terminal state.
		const persisted = await this.#persistValidationLifecycle(signal, result.lifecycle, result.blockers);
		const operated =
			!result.completed && persisted.state.blockers.includes(PROMPT_FAILED_BLOCKER)
				? { ...result, lifecycle: persisted.state.lifecycle, blockers: [PROMPT_FAILED_BLOCKER] }
				: result;
		return this.#response(persisted.state, { operate: operated }, result.completed && persisted.persisted);
	}

	async #finalize(input: Record<string, unknown>, requestSignal: AbortSignal): Promise<PrimitiveResponse> {
		return this.#withOwnedValidationWork(requestSignal, signal => this.#finalizeOwned(input, signal));
	}

	async #finalizeOwned(input: Record<string, unknown>, signal: AbortSignal): Promise<PrimitiveResponse> {
		await this.#drainOperateFrames();
		const claim = await this.#withLifecycleMutation(async () => {
			const current = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (!current) throw new Error(`session_not_found:${this.#opts.sessionId}`);
			if (this.#finalizationInProgress) return { state: current, rejected: FINALIZE_IN_PROGRESS_REASON };
			const fence = this.#dispatchFence(current);
			if (fence) return { state: current, rejected: fence };
			const reason = current.blockers.includes(FAILED_PROMPT) ? FAILED_PROMPT : pendingSubmitReason(current);
			if (reason) return { state: current, rejected: reason };
			this.#finalizationInProgress = true;
			return { state: current, rejected: null };
		});
		if (claim.rejected) {
			return this.#response(
				claim.state,
				{ accepted: false, submitted: false, reason: claim.rejected },
				false,
				claim.rejected,
			);
		}
		try {
			return await this.#finalizeClaimed(input, signal, claim.state);
		} finally {
			this.#finalizationInProgress = false;
		}
	}

	async #finalizeClaimed(
		input: Record<string, unknown>,
		signal: AbortSignal,
		state: SessionState,
	): Promise<PrimitiveResponse> {
		const workspace = state.handle.workspace;
		const reviewOnly = state.handle.mode === "review";
		let legacyCommandId: string | undefined;
		if (state.lifecycle === "finalizing" && !state.promptCommandId) {
			const events = await readEvents(this.#opts.root, this.#opts.sessionId, 0);
			if (!isUndispatchedReview(state, events)) {
				const transport = this.#opts.transport;
				const rpc = await transport.getState();
				if (
					transport.isLive?.() === false ||
					rpc.isStreaming ||
					rpc.steeringQueueDepth ||
					rpc.followupQueueDepth ||
					finalizingCompletion(state, events, transport) !== "verified"
				)
					throw new Error("frame-persistence-failed");
				legacyCommandId = transport.legacyCompletedCommandId;
			}
		}
		const checks = this.#finalizeChecksForOwner(
			this.#finalizeChecks ?? defaultFinalizeChecks(workspace),
			signal,
			legacyCommandId,
		);
		const inputVerdict = reviewOnly ? (typeof input.verdict === "string" ? input.verdict : null) : undefined;
		// Review-only finalize with no explicit verdict pulls the final assistant text from the live
		// RPC owner so the verdict can be extracted deterministically instead of demanded from the operator.
		let assistantText: string | null = null;
		if (reviewOnly && inputVerdict == null && this.#opts.transport.getLastAssistantText) {
			assistantText = await this.#opts.transport.getLastAssistantText().catch(() => null);
		}
		if (signal.aborted) {
			const latest = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (!latest) throw new Error(`session_not_found:${this.#opts.sessionId}`);
			return this.#response(latest, { canceled: true }, false);
		}
		const fin = await runFinalize({
			root: this.#opts.root,
			sessionId: this.#opts.sessionId,
			workspace,
			branch: state.handle.branch ?? "",
			reviewOnly,
			verdict: inputVerdict,
			assistantText: reviewOnly ? assistantText : undefined,
			prTarget: reviewOnly ? state.handle.issueOrPr : undefined,
			requireTests: input.requireTests !== false,
			requireCommit: input.requireCommit !== false,
			requirePr: input.requirePr !== false,
			validationCommands: this.#validationCommands,
			checks,
			signal,
			clock: this.#opts.clock,
		});
		if (signal.aborted) {
			const latest = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (!latest) throw new Error(`session_not_found:${this.#opts.sessionId}`);
			return this.#response(latest, { canceled: true, finalize: fin }, false);
		}
		const persisted = await this.#persistValidationLifecycle(
			signal,
			fin.completed ? "completed" : "blocked",
			fin.completed ? (legacyCommandId || state.promptCommandId ? [] : undefined) : fin.blockers,
		);
		if (!persisted.persisted) {
			return this.#response(persisted.state, { canceled: signal.aborted, finalize: fin }, false);
		}
		await this.#emit(fin.completed ? "info" : "critical", "finalized", {
			completed: fin.completed,
			blockers: fin.blockers,
			...(reviewOnly ? { verdict: fin.verdict ?? null, reviewOnly: true } : {}),
		});
		return this.#response(persisted.state, { finalize: fin }, fin.completed);
	}

	async #acceptPrompt(
		transport: HarnessSessionTransport,
		prompt: string,
		timeoutMs: number,
		onIntent?: (clientRef: string) => void,
	): Promise<AcceptanceResult> {
		const ends = new Map<string, { cursor: number; mapped: AgentWireOwnerObservation; failed: boolean }>();
		this.#pendingEnds = ends;
		let result: AcceptanceResult | undefined;
		let acknowledged = false;
		let notAdmitted = false;
		let dispatchedClientRef: string | null = null;
		try {
			// A prior turn may have finished while operate_started was being recorded.
			await this.#drainOperateFrames();
			const prior = await this.#loadState();
			const { lifecycle, promptCommandId, promptStartPending, blockers } = prior;
			if (blockers.includes(FAILED_PROMPT)) throw new Error(FAILED_PROMPT);
			if (promptStartPending) throw new Error("prompt-start-pending");
			if (isTerminal(lifecycle) || lifecycle === "finalizing") throw new Error(`lifecycle-not-idle:${lifecycle}`);
			result = await singleFlightAccept(transport, prompt, timeoutMs, {
				beforeDispatch: async ({ clientRef, promptDigest }) => {
					if (promptCommandId && ends.has(promptCommandId)) throw new Error("lifecycle-not-idle:finalizing");
					// An idle snapshot can precede delivery of the prior end. Never open a
					// successor ACK window until the persisted command has settled.
					if (pendingCommand(prior)) throw new Error("prompt-terminal-pending");
					if (this.#framePumpFailure !== null)
						throw new Error("frame-persistence-failed", { cause: this.#framePumpFailure });
					dispatchedClientRef = clientRef;
					try {
						await this.#withLifecycleMutation(async () => {
							const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
							if (!state) throw new Error(`session_not_found:${this.#opts.sessionId}`);
							if (this.#finalizationInProgress) throw new DispatchGateError(FINALIZE_IN_PROGRESS_REASON);
							if (
								state.promptDispatchPending ||
								state.pendingDispatch ||
								pendingCommand(state) ||
								state.blockers.includes(FAILED_PROMPT) ||
								isTerminal(state.lifecycle) ||
								state.lifecycle === "finalizing"
							)
								throw new Error("prompt-dispatch-unavailable");
							const fence = this.#dispatchFence(state);
							if (fence) throw new DispatchGateError(fence);
							const lifecycleGate = submitUnavailableReason(state.lifecycle, true);
							if (lifecycleGate) throw new DispatchGateError(lifecycleGate);
							const now = this.#nowIso();
							delete state.ownerNeverStarted;
							state.promptDispatchPending = true;
							state.pendingDispatch = {
								clientRef,
								targetSessionId: this.#opts.sessionId,
								promptDigest,
								phase: "intent",
								createdAt: now,
								updatedAt: now,
							};
							state.schemaVersion = SESSION_SCHEMA_VERSION;
							state.updatedAt = now;
							await this.#framePersistence.writeSessionState(this.#opts.root, state, {
								requireDirectorySync: true,
							});
							this.#recoveryFence = "prompt-identity-unknown";
						});
					} catch (error) {
						await this.#rollbackUnsentDispatchIntent(clientRef);
						throw error;
					}
					onIntent?.(clientRef);
				},
				onAcknowledged: async ({ clientRef, commandId, turnId, preSubmitCursor }) => {
					// From this point the frame pump knows the command. Never defer
					// a correlated terminal until the start deadline expires.
					acknowledged = true;
					this.#pendingEnds = undefined;
					this.#enqueueFrame(
						() =>
							this.#withLifecycleMutation(async () => {
								const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
								if (
									!state ||
									isTerminal(state.lifecycle) ||
									state.lifecycle === "finalizing" ||
									state.completionEventId !== undefined
								)
									return;
								const pending = state.pendingDispatch;
								if (!pending || pending.clientRef !== clientRef) return;
								delete state.promptDispatchPending;
								state.promptCommandId = commandId;
								state.promptDigest = crypto.createHash("sha256").update(prompt).digest("hex");
								state.promptStartPending = true;
								pending.phase = "acknowledged";
								pending.commandId = commandId;
								if (turnId !== undefined) pending.turnId = turnId;
								pending.updatedAt = this.#nowIso();
								state.lifecycle = "submitted";
								delete state.completionEventId;
								state.schemaVersion = SESSION_SCHEMA_VERSION;
								state.updatedAt = this.#nowIso();
								await this.#framePersistence.writeSessionState(this.#opts.root, state);
								this.#recoveryFence = undefined;
							}),
						"admission",
					);
					const early = ends.get(commandId);
					if (early && early.cursor > preSubmitCursor)
						this.#enqueueFrame(() => this.#emitMapped(early.mapped, commandId, early.failed), "admission");
					await this.#drainOperateFrames();
					await this.#drainBufferedTerminalFrames(commandId);
				},
			});
			return result;
		} catch (error) {
			notAdmitted = error instanceof PromptNotAdmittedError || isExplicitNonAdmission(error);
			if (dispatchedClientRef !== null) {
				const current = await readSessionState(this.#opts.root, this.#opts.sessionId).catch(() => null);
				if (current?.pendingDispatch?.clientRef === dispatchedClientRef) {
					if (isExplicitNonAdmission(error))
						await this.#clearDispatchIntent(dispatchedClientRef).catch(() => undefined);
					else await this.#startAmbiguousDispatchReconciliation(dispatchedClientRef);
				}
			}
			throw error;
		} finally {
			this.#pendingEnds = undefined;
			// Enqueue before later frames. Even a failed preflight must deliver
			// the preceding admitted turn's end through the normal persistence path.
			this.#enqueueFrame(async () => {
				const commandId = await this.#withLifecycleMutation(async () => {
					const state = await readSessionState(this.#opts.root, this.#opts.sessionId);
					if (!state || isTerminal(state.lifecycle) || state.lifecycle === "finalizing") return;
					// Only proof that nothing ran lifts the fence; a timeout or lost reply keeps it.
					if (notAdmitted || result?.reason === "no-ack") {
						this.#recoveryFence = undefined;
						if (state.promptDispatchPending || state.pendingDispatch) {
							delete state.promptDispatchPending;
							if (state.pendingDispatch) {
								delete state.pendingDispatch;
								state.blockers = removeDispatchBlockers(state.blockers);
								if (
									state.blockers.length === 0 &&
									(state.lifecycle === "blocked" || state.lifecycle === "submitted")
								)
									state.lifecycle = "observing";
							}
							state.updatedAt = this.#nowIso();
							await this.#framePersistence.writeSessionState(this.#opts.root, state);
						}
					}
					if (result?.accepted && state.promptCommandId === result.commandId) {
						delete state.promptStartPending;
						if (state.lifecycle === "submitted") state.lifecycle = "observing";
						state.updatedAt = this.#nowIso();
						await this.#framePersistence.writeSessionState(this.#opts.root, state);
					}
					return state.promptCommandId;
				});
				const end = !acknowledged && commandId && ends.get(commandId);
				if (end) await this.#emitMapped(end.mapped, commandId, end.failed);
			}, "admission");
			await this.#drainOperateFrames();
		}
	}

	async #submit(input: Record<string, unknown>): Promise<PrimitiveResponse> {
		const prompt = typeof input.prompt === "string" ? input.prompt : "";
		await this.#framePump;
		let state = await this.#loadState();
		if (!prompt) {
			return this.#response(
				state,
				{ accepted: false, submitted: false, reason: "empty-prompt" },
				false,
				"empty-prompt",
			);
		}
		const recoveryFence = this.#dispatchFence(state);
		if (recoveryFence) {
			return this.#response(
				state,
				{ accepted: false, submitted: false, reason: recoveryFence },
				false,
				recoveryFence,
			);
		}
		const lifecycleGate = submitUnavailableReason(
			state.lifecycle,
			true,
			this.#framePumpFailure !== null ? "frame-persistence-failed" : pendingSubmitReason(state),
		);
		if (lifecycleGate) {
			return this.#response(
				state,
				{ accepted: false, submitted: false, reason: lifecycleGate },
				false,
				lifecycleGate,
			);
		}
		if (this.#finalizationInProgress) {
			return this.#response(
				state,
				{ accepted: false, submitted: false, reason: FINALIZE_IN_PROGRESS_REASON },
				false,
				FINALIZE_IN_PROGRESS_REASON,
			);
		}
		const captured: { clientRef: string | null } = { clientRef: null };
		let result: AcceptanceResult;
		try {
			result = await this.#acceptPrompt(this.#opts.transport, prompt, this.#opts.acceptanceTimeoutMs, clientRef => {
				captured.clientRef = clientRef;
			});
		} catch (error) {
			const latest = await this.#loadState();
			if (isExplicitNonAdmission(error) && captured.clientRef !== null) {
				state =
					latest.pendingDispatch?.clientRef === captured.clientRef
						? await this.#clearDispatchIntent(captured.clientRef)
						: latest;
				const errorCode = errorCodeOf(error);
				await this.#emit("warn", "prompt_not_accepted", {
					reason: "prompt-not-admitted",
					...(errorCode === undefined ? {} : { errorCode }),
				});
				return this.#response(
					state,
					{
						accepted: false,
						submitted: false,
						reason: "prompt-not-admitted",
						...(errorCode === undefined ? {} : { errorCode }),
					},
					false,
					null,
				);
			}
			if (captured.clientRef !== null) {
				const pending = latest.pendingDispatch;
				if (
					pending?.clientRef === captured.clientRef &&
					pending.phase === "intent" &&
					!latest.blockers.includes(DISPATCH_UNKNOWN_BLOCKER)
				)
					await this.#startAmbiguousDispatchReconciliation(captured.clientRef);
				state = await this.#loadState();
				await this.#emit("critical", "dispatch_reconcile_unresolved", {
					reason: "dispatch-send-failed",
					clientRef: captured.clientRef,
					errorName: error instanceof Error ? error.name : "Error",
				});
				return this.#response(
					state,
					{ accepted: false, submitted: false, reason: DISPATCH_UNKNOWN_BLOCKER },
					false,
					DISPATCH_UNKNOWN_BLOCKER,
				);
			}
			if (error instanceof DispatchGateError) {
				return this.#response(
					latest,
					{ accepted: false, submitted: false, reason: error.reason },
					false,
					error.reason,
				);
			}
			throw error;
		}
		if (result.accepted) {
			// Drain already received frames outside the lifecycle lock: completion
			// can be queued or durable by the time the ACK arrives.
			await this.#framePump;
			state = await this.#withLifecycleMutation(async () => {
				const current = await readSessionState(this.#opts.root, this.#opts.sessionId);
				if (!current) throw new Error(`session_not_found:${this.#opts.sessionId}`);
				if (this.#framePumpFailure !== null || submitUnavailableReason(current.lifecycle, true)) return current;
				current.lifecycle = "observing";
				current.schemaVersion = SESSION_SCHEMA_VERSION;
				current.updatedAt = this.#nowIso();
				await this.#framePersistence.writeSessionState(this.#opts.root, current);
				return current;
			});
			await this.#emit("info", "prompt_accepted", {
				reason: result.reason,
				agentStartCursor: result.agentStartCursor,
				...(result.commandId === null ? {} : { commandId: result.commandId }),
			});
		} else {
			state = await this.#loadState();
			if (
				state.pendingDispatch &&
				captured.clientRef !== null &&
				state.pendingDispatch.clientRef === captured.clientRef
			) {
				if (result.reason === "no-ack") {
					await this.#clearDispatchIntent(captured.clientRef);
					state = await this.#loadState();
				} else if (result.reason !== "no-agent-start-within-timeout") {
					await this.#markDispatchUnresolved(captured.clientRef);
					state = await this.#loadState();
					await this.#emit("critical", "dispatch_reconcile_unresolved", {
						reason: result.reason,
						clientRef: captured.clientRef,
					});
				}
			}
			await this.#emit("warn", "prompt_not_accepted", {
				reason: result.reason,
				...(result.commandId === null ? {} : { commandId: result.commandId }),
			});
		}
		const submitGateReason = result.accepted
			? null
			: this.#framePumpFailure !== null
				? "frame-persistence-failed"
				: result.reason === "pre-state-not-idle"
					? "rpc-not-idle"
					: result.reason === DISPATCH_UNSUPPORTED_REASON || this.#dispatchFence(state) !== null
						? (this.#dispatchFence(state) ?? result.reason)
						: null;
		return this.#response(
			state,
			{
				accepted: result.accepted,
				submitted: result.commandId !== null,
				reason: result.reason,
				commandId: result.commandId,
				preSubmitCursor: result.preSubmitCursor,
				agentStartCursor: result.agentStartCursor,
				acceptanceEvidence: result.preSubmitState,
			},
			result.accepted,
			submitGateReason,
		);
	}

	async #observe(): Promise<PrimitiveResponse> {
		// Observation is a read barrier over every frame accepted before this request.
		// Without it, a fast poll can read state/event storage while the serial frame
		// pump is still persisting a terminal event, losing sticky completion evidence.
		await this.#framePump;
		const state = await this.#loadState();
		if (this.#framePumpFailure !== null) {
			const failedState: SessionState = {
				...state,
				lifecycle: "blocked",
				blockers: [...new Set([...state.blockers, "frame-persistence-failed"])],
			};
			return this.#response(
				failedState,
				{
					observation: {
						lifecycle: "blocked",
						observedSignals: ["frame-persistence-failed"],
						rpcLive: this.#opts.transport.isLive?.() ?? true,
					},
					framePumpFailure: { severity: "critical", error: String(this.#framePumpFailure) },
					ownerRouted: true,
				},
				false,
			);
		}
		const observation = await this.#observeGit();
		const submitGateReason =
			typeof observation.submitUnavailableReason === "string" ? observation.submitUnavailableReason : null;
		return this.#response(state, { observation, ownerRouted: true }, true, submitGateReason);
	}

	#retire(): Promise<PrimitiveResponse> {
		if (this.#retirePromise) return this.#retirePromise;
		this.#retiring = true;
		this.#retirePromise = this.#retireOnce();
		void this.#retirePromise.then(
			() => queueMicrotask(() => void this.stop().catch(() => {})),
			() => {},
		);
		return this.#retirePromise;
	}

	async #retireOnce(): Promise<PrimitiveResponse> {
		// Fence new mutating work first, then abort validation and join every request
		// that could still commit state or a receipt before recording retirement.
		await this.#stopActiveValidationWork();
		await this.#joinRetirementSensitiveWork();
		const state = await this.#withLifecycleMutation(async () => {
			const current = await readSessionState(this.#opts.root, this.#opts.sessionId);
			if (!current) throw new Error(`session_not_found:${this.#opts.sessionId}`);
			current.lifecycle = "retired";
			current.schemaVersion = SESSION_SCHEMA_VERSION;
			current.updatedAt = new Date(this.#opts.clock ? this.#opts.clock() : Date.now()).toISOString();
			await writeSessionState(this.#opts.root, current);
			return current;
		});
		await this.#emit("info", "owner_retired", {});
		return this.#response(state, { retired: true });
	}

	stop(options: { preserveUnreadableLease?: boolean } = {}): Promise<void> {
		this.#preserveUnreadableLease ||= options.preserveUnreadableLease === true;
		// Every public caller receives the one truthful shared teardown result. Only
		// the object capability passed to the exact transport.close() invocation can
		// break a direct cleanup cycle; ambient synchronous callers have no bypass.
		if (this.#stopPromise) return this.#stopPromise;
		const pending = Promise.withResolvers<void>();
		this.#stopPromise = pending.promise;
		void this.#stopUntilVerified().then(pending.resolve, pending.reject);
		return pending.promise;
	}

	#closeTransport(): Promise<void> {
		let available = true;
		// `available` is the authority boundary; freezing the wrapper is only
		// defense-in-depth against mutation by the receiving transport.
		const context: HarnessSessionTransportCloseContext = Object.freeze({
			acknowledgeDirectOwnerStopReentry(): Promise<void> {
				if (!available) throw new Error("Runtime owner direct stop reentry capability is no longer available.");
				available = false;
				return Promise.resolve();
			},
		});
		try {
			return this.#opts.transport.close(context);
		} finally {
			// An async close implementation runs synchronously until it returns its
			// promise. Expire the capability at that boundary so descendants cannot
			// acquire completion authority after the direct invocation.
			available = false;
		}
	}

	async #stopUntilVerified(): Promise<void> {
		this.#lastStopFailures = [];
		this.#reportedStopFailures.clear();
		for (let attempt = 1; ; attempt++) {
			try {
				await this.#stopOnce();
				if (this.#framePumpFailure !== null) {
					throw new FramePumpAfterVerifiedCleanupError(
						[this.#framePumpFailure, ...flattenAggregateCauses(this.#lastStopFailures)],
						`Runtime owner frame pump failed after verified cleanup: ${String(this.#framePumpFailure)}`,
					);
				}
				return;
			} catch (error) {
				if (error instanceof FramePumpAfterVerifiedCleanupError) throw error;
				if (this.#lastStopFailures.length === MAX_RETAINED_CLEANUP_FAILURES) this.#lastStopFailures.shift();
				this.#lastStopFailures.push(error);
				if (attempt >= this.#opts.cleanupRetryLimit)
					throw new AggregateError(
						[
							...(this.#framePumpFailure === null ? [] : [this.#framePumpFailure]),
							...flattenAggregateCauses(this.#lastStopFailures),
						],
						"Runtime owner cleanup could not be verified.",
					);
				await Bun.sleep(this.#opts.cleanupRetryMs);
			}
		}
	}

	async #reportStopFailure(kind: string, error: unknown): Promise<unknown | null> {
		if (this.#reportedStopFailures.has(kind)) return null;
		this.#reportedStopFailures.add(kind);
		try {
			await this.#emit("critical", kind, { error: String(error) });
			return null;
		} catch (reportError) {
			return reportError;
		}
	}

	async #stopOnce(): Promise<void> {
		const failures: unknown[] = [];
		const recordFailure = async (kind: string, error: unknown): Promise<void> => {
			failures.push(error);
			const reportFailure = await this.#reportStopFailure(kind, error);
			if (reportFailure !== null) failures.push(reportFailure);
		};
		// A retirement already in progress must finish its state commit before stop
		// tears down the endpoint or relinquishes the lease.
		if (this.#retirePromise) await this.#retirePromise;
		// Validation owns independent subprocess groups. Cancel and join those exact
		// requests before transport/endpoint teardown can surrender the owner lease.
		await this.#stopActiveValidationWork();
		await this.#joinRetirementSensitiveWork();
		this.#clearAdmissionRetryTimer();
		await this.#reconcileChain;
		const unsubscribe = this.#unsubscribeFrames;
		if (unsubscribe) {
			try {
				unsubscribe();
				this.#unsubscribeFrames = null;
			} catch (error) {
				await recordFailure("owner_unsubscribe_failed", error);
			}
		}
		const unsubscribeReconnect = this.#unsubscribeReconnect;
		if (unsubscribeReconnect) {
			try {
				unsubscribeReconnect();
				this.#unsubscribeReconnect = null;
			} catch (error) {
				await recordFailure("owner_unsubscribe_failed", error);
			}
		}
		await this.#framePump;

		// The transport owns the exact spawned child. Do not surrender the lease while
		// it is unverified; once each stage succeeds, retain that proof across retries.
		if (!this.#transportClosed) {
			try {
				await this.#closeTransport();
				this.#transportClosed = true;
			} catch (error) {
				await recordFailure("owner_transport_stop_failed", error);
			}
		}
		if (!this.#transportClosed) throw new AggregateError(failures, "Runtime owner transport cleanup failed.");

		if (!this.#serverClosed) {
			try {
				await this.#server.close();
				this.#serverClosed = true;
			} catch (error) {
				await recordFailure("owner_server_stop_failed", error);
			}
		}
		if (!this.#serverClosed) throw new AggregateError(failures, "Runtime owner endpoint cleanup failed.");

		// Transport and endpoint are verified closed, so we are committed to
		// surrendering the lease. Stop, fence, and join the heartbeat first: an
		// in-flight or scheduled renewal would otherwise contend the lease mutation
		// lock with releaseLease and can starve it (lease_lock_timeout). Fencing
		// before release preserves exact-owner fencing — a fenced owner never renews,
		// so it can neither revive its own lease nor touch a successor's.
		await this.#fenceHeartbeat();

		if (this.#leaseHeld) {
			try {
				await this.#opts.leaseRelease(this.#opts.root, this.#opts.sessionId, this.ownerId);
				this.#leaseHeld = false;
			} catch (error) {
				if (error instanceof LeaseError && error.code === "not_lease_holder") {
					// A successor already owns the lease. Our transport and endpoint are
					// verified closed, so there is no old authority left to release.
					this.#leaseHeld = false;
				} else {
					let unreadable = false;
					if (this.#preserveUnreadableLease) {
						try {
							await readLease(this.#opts.root, this.#opts.sessionId);
						} catch {
							unreadable = true;
						}
					}
					if (unreadable) {
						// Terminal watchdog shutdown has already fenced and joined the
						// heartbeat and verified child + endpoint cleanup. Leave the
						// unreadable lease untouched: deleting it could erase a successor.
						// Process exit makes any remaining lease for our PID terminal.
						this.#leaseHeld = false;
					} else {
						await recordFailure("owner_lease_release_failed", error);
					}
				}
			}
		}
		if (this.#leaseHeld) throw new AggregateError(failures, "Runtime owner lease cleanup failed.");

		// Heartbeat was already fenced before the lease release above; this is a
		// defensive no-op that also covers any path that skipped the release stage.
		if (this.#heartbeatTimer) {
			clearInterval(this.#heartbeatTimer);
			this.#heartbeatTimer = null;
		}
		if (this.#socketRecord) {
			const identity = this.#socketRecord;
			await clearOwnerSocketRecord(this.#opts.root, this.#opts.sessionId, identity);
			this.#socketRecord = null;
		}
		if (failures.length > 0) throw new AggregateError(failures, "Runtime owner cleanup failed.");
	}

	/**
	 * Permanently stop the lease heartbeat and drain every in-flight renewal.
	 *
	 * Fencing is terminal: `#heartbeatFenced` stays set so no scheduled interval
	 * callback can start a new renewal after teardown begins. The interval is
	 * cleared, then EVERY renewal already started (there may be more than one, since
	 * `setInterval` does not wait for the async `heartbeat()` of a prior tick) is
	 * awaited so each releases the lease mutation lock before the release path
	 * acquires it. This eliminates heartbeat/release self-contention on the
	 * non-FIFO lock (lease_lock_timeout) without weakening exact-owner fencing.
	 */
	async #fenceHeartbeat(): Promise<void> {
		this.#heartbeatFenced = true;
		if (this.#heartbeatTimer) {
			clearInterval(this.#heartbeatTimer);
			this.#heartbeatTimer = null;
		}
		// Snapshot then drain: no new renewal can be added once fenced, so this
		// settles every renewal that could still hold or be waiting on the lock.
		const inFlight = [...this.#heartbeatInFlight];
		this.#heartbeatInFlight.clear();
		if (inFlight.length > 0) await Promise.allSettled(inFlight);
	}
}

export interface ResolvedOwner {
	live: boolean;
	socketPath: string | null;
	lease: SessionLease | null;
}

/** Determine whether a live owner currently holds the session (for CLI routing). */
export async function resolveOwner(root: string, sessionId: string): Promise<ResolvedOwner> {
	const lease = await readLease(root, sessionId);
	if (!lease) return { live: false, socketPath: null, lease: null };
	const status = classifyLeaseStatus(lease);
	// Owner process alive (live / lease-expired-but-alive / EPERM-alive) => endpoint reachable => routable.
	const live = status === "live" || status === "expiredAlive" || status === "epermAlive";
	const endpointPath = lease.endpoint?.kind === "unix-socket" ? lease.endpoint.path : null;
	// The dial path is the private socket. A workspace lease does not choose a different path.
	const socketPath = live && endpointPath ? canonicalLeaseSocket(root, sessionId, endpointPath, lease) : null;
	return { live, socketPath, lease };
}

/**
 * Owner liveness for verbs that do not route to the owner (e.g. `classify`): a routable owner
 * has a live lease and a socket endpoint. This is the same lease/socket probe `observe` uses to
 * decide routing, so non-routing verbs derive `ownerLive` consistently instead of assuming the
 * owner is gone (which would misclassify a live owner as vanished/restart-clean).
 */
export async function resolveOwnerLive(root: string, sessionId: string): Promise<boolean> {
	const owner = await resolveOwner(root, sessionId);
	return owner.live && owner.socketPath !== null;
}
