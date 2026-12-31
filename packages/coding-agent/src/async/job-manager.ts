import * as path from "node:path";
import { logger } from "@gajae-code/utils";
import type { SessionManager } from "../session/session-manager";
import {
	lookupOwnedRegistration,
	migrateOwnedAttemptSaturationsForEndpoint,
	registerOwnedRegistration,
	relocateOwnedEndpoint,
	resolveToolLineage,
	retireOwnedRegistrationForDeadLetter,
	unregisterOwnedRegistration,
} from "../session/terminal-abort";
import type { AgentProgress, AgentSource, LocalErrorSummary } from "../task/types";
import { pathContainsPath, pathLocationsEqual } from "../utils/path-containment";
import type { AwaitedJobs } from "./awaited-jobs";

const DELIVERY_RETRY_BASE_MS = 500;
const DELIVERY_RETRY_MAX_MS = 30_000;
const DELIVERY_RETRY_JITTER_MS = 200;
const DEFAULT_RETENTION_MS = 5 * 60 * 1000;
const DEFAULT_MAX_RUNNING_JOBS = 15;
const MONITOR_TOMBSTONE_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_DELIVERY_QUEUE = 100;
const DELIVERY_MAX_TEXT_BYTES = 64 * 1024;
const DELIVERY_PREVIEW_HEAD_BYTES = 32 * 1024;
const DELIVERY_PREVIEW_TAIL_BYTES = 32 * 1024;
const DELIVERY_MAX_ATTEMPTS = 3;
const MAX_DEAD_LETTERED_DELIVERIES = 50;
const MAX_DEAD_LETTER_OVERFLOW_OWNERS = 64;
const MAX_EVICTED_DEAD_LETTERS = 64;

export interface AsyncJob {
	readonly awaited?: boolean;
	id: string;
	readonly generation: string;
	type: "bash" | "task";
	status: "running" | "completed" | "failed" | "cancelled" | "paused";
	startTime: number;

	/**
	 * Wall-clock ms when the job left the `running` state (completed, failed,
	 * cancelled, or paused). Undefined while running. Frozen on the first
	 * terminal/pause transition so elapsed-time renderers stop counting once a
	 * job is no longer active instead of growing forever against `Date.now()`.
	 */
	endTime?: number;
	label: string;
	abortController: AbortController;
	readonly promise: Promise<void>;
	resultText?: string;
	errorText?: string;
	/** Safe, bounded cause when session setup failed before the LLM began work. */
	setupFailureSummary?: string;
	/** Safe, bounded summary of a terminal local (non-provider) failure kind. */
	localErrorSummary?: LocalErrorSummary;
	/** Compact delivery-failure marker retained while the job row remains live. */
	deliveryFailure?: { attempt: number; lastError?: string; recordedAt: number };
	metadata?: AsyncJobMetadata;
	/**
	 * Registry id of the agent that registered the job (e.g. "0-Main",
	 * "3-AuthLoader"). Used by scoped cancel/list APIs so a subagent's teardown
	 * does not cancel its parent's jobs. Undefined for callers that don't
	 * supply an id (e.g. legacy tests, SDK consumers without an agent context).
	 */
	ownerId?: string;
}

/**
 * Elapsed wall-clock ms for a job, frozen once it stops running. While the job
 * is active (`endTime` undefined) this counts against `now`; after it stops it
 * returns the fixed `endTime - startTime` span so status renderers do not keep
 * incrementing a completed job's timer.
 */
export function jobElapsedMs(job: Pick<AsyncJob, "startTime" | "endTime">, now: number = Date.now()): number {
	return Math.max(0, (job.endTime ?? now) - job.startTime);
}

/**
 * Why a foreground wait left the foreground. Every fold path names its
 * trigger so job snapshots and SDK clients can tell a user steer from the
 * chord, the auto-background timer, or the explicit `bash.background` control.
 */
export type FoldReason = "steer" | "chord" | "timer" | "sdk_control";

/** A fold observed by the manager; published to SDK clients as `bash_folded`. */
export interface JobFoldEvent {
	jobId: string;
	generation: string;
	reason: FoldReason;
}

export interface AsyncJobMetadata {
	/** Set once a foreground wait has been folded, so surfacing can show folded work. */
	backgrounded?: boolean;
	/** Why a foreground wait was folded; absent for jobs started directly in the background (`async: true`). */
	foldReason?: FoldReason;
	subagent?: {
		id: string;
		agent: string;
		agentSource: AgentSource;
		description?: string;
		assignment?: string;
		duplicateIdentity?: string;
		duplicateDisposition?: "warned" | "superseded";
	};
	/** True when this bash job was started by the `monitor` tool (vs plain async bash). */
	monitor?: boolean;
}

/**
 * Typed outcome a subagent task run may produce. A `paused` outcome is
 * non-terminal and non-delivering: the run suspended at a safe boundary and the
 * subagent can be resumed from its persisted sessionFile. `completed` always
 * wins a race with a late pause because the run returns it once it has actually
 * finished. A `failed` outcome retains a safe setup diagnostic for receipt rendering.
 */
export type SubagentRunOutcome =
	| { kind: "completed"; text: string }
	| { kind: "failed"; text: string; setupFailureSummary?: string; localErrorSummary?: LocalErrorSummary }
	| { kind: "paused"; note?: string };

/** Canonical lifecycle of a subagent across pause/resume cycles. */
export type SubagentLifecycle = "running" | "paused" | "queued" | "completed" | "failed" | "cancelled";

/** Maximum time allowed to prove owned subagents have stopped before replacement. */
export const OWNER_SUBAGENT_SHUTDOWN_TIMEOUT_MS = 5_000;

export class OwnerSubagentShutdownError extends Error {
	readonly code = "owner_shutdown_in_progress";

	constructor() {
		super("Cannot start subagent while owner shutdown is in progress.");
		this.name = "OwnerSubagentShutdownError";
	}
}

export interface OwnerSubagentShutdownTarget {
	subagentId: string;
	jobId: string | null;
	source: "record" | "metadata_job";
}

export interface OwnerSubagentShutdownLease {
	ownerId: string;
	id: string;
	targets: readonly OwnerSubagentShutdownTarget[];
}

export interface OwnerSubagentShutdownProof {
	ownerId: string;
	leaseId: string;
	confirmed: boolean;
	reason: "confirmed" | "deadline_exceeded" | "missing_terminal_evidence" | "lease_lost";
	targets: readonly OwnerSubagentShutdownTarget[];
	terminalIds: readonly string[];
	unresolvedIds: readonly string[];
}

interface OwnerSubagentShutdownLeaseState {
	lease: OwnerSubagentShutdownLease;
	backingExecutions: ReadonlyMap<string, readonly AsyncJobExecution[]>;
	records: ReadonlyMap<string, OwnerSubagentShutdownRecordCapture>;
	phase: "active" | "proving" | "proved";
	proof?: OwnerSubagentShutdownProof;
}

/**
 * Live, executor-owned control handle for a RUNNING subagent. Registered when a
 * subagent run starts and removed on pause/terminal so a paused subagent retains
 * no live `AgentSession` reference (leak-free).
 */
export interface SubagentLiveHandle {
	/** Request a cooperative safe-boundary pause (never aborts the in-flight tool). */
	requestPause(): void;
	/** Inject a steering message into the live session. */
	injectMessage(
		content: string,
		deliverAs: "steer" | "followUp" | "nextTurn",
		opts?: { fromAgentId?: string },
	): Promise<void>;
}

/** Detached compare-and-set target; never carries execution authority. */
export interface SubagentControlTarget {
	id: string;
	generation: string;
}

export interface SubagentControlCapabilities {
	cancel: boolean;
	pause: boolean;
	resume: boolean;
}

export interface SubagentControlSnapshot {
	id: string;
	status: SubagentLifecycle;
	currentJobId: string | null;
	currentJobGeneration?: string;
	terminalGeneration?: string;
	requestedModel?: string;
	effectiveModel?: string;
	target: SubagentControlTarget;
	capabilities: SubagentControlCapabilities;
}

export type SubagentControlErrorCode =
	| "disposed"
	| "not_found"
	| "stale_generation"
	| "already_terminal"
	| "no_live_job"
	| "control_in_progress"
	| "not_running"
	| "no_live_handle"
	| "already_running"
	| "already_queued"
	| "context_unavailable"
	| "no_runner"
	| "resume_failed"
	| "owner_shutdown_in_progress";

export class SubagentControlError extends Error {
	constructor(readonly code: SubagentControlErrorCode) {
		super(`Subagent control: ${code}`);
		this.name = "SubagentControlError";
	}
}

export interface SubagentControlSuccess {
	ok: true;
	status: SubagentLifecycle;
	jobId?: string;
	queued?: boolean;
	reason?: never;
}

export type SubagentControlResult =
	| SubagentControlSuccess
	| {
			ok: false;
			status?: SubagentLifecycle;
			jobId?: never;
			queued?: never;
			reason: SubagentControlErrorCode;
	  };

interface SubagentControlExpectation {
	ownerId: string;
	scope: string;
	generation: string;
}

/** In-memory producer authority retained on a record after its job evicts. */
export interface SubagentOutputOwnershipProof {
	readonly artifactScope: symbol;
	readonly isProducerCurrent?: (receiver?: SessionManager | symbol) => boolean;
}

/** Canonical stable-id record, retained across pause/resume and job eviction. */
export interface SubagentRecord {
	subagentId: string;
	ownerId?: string;
	/** Current live/last AsyncJob id; null while queued with no active job. */
	currentJobId: string | null;
	historicalJobIds: string[];
	status: SubagentLifecycle;
	sessionFile: string | null;
	/**
	 * Explicit veto, not a complete availability result. False always denies;
	 * true still requires an owner-compatible descriptor or non-blank session
	 * file, followed by a separately available runner (`no_runner` otherwise).
	 */
	resumable: boolean;
	queued?: {
		ownerId?: string;
		seq: number;
		message?: string;
		resumeToolCallId?: string;
		admissionEndpointId?: string;
		ownedRegistrationEndpointId?: string;
		createdAt: number;
	};
	/** Last queued-resume seq for a CANCELLED queued resume (rec.queued is
	 *  cleared on cancel): retained on the record so owned settlement's second
	 *  proof can still see the generation as provably cancelled, without a
	 *  separate FIFO-capped evidence set that could evict an in-flight
	 *  settlement's generation (review thread P2). */
	terminalQueuedSeq?: number;
	/** Resolved model the subagent was asked to use, e.g. "openai-codex/gpt-5.5". */
	requestedModel?: string;
	/** Model actually used after auth fallback (#985); equals requestedModel when no fallback. */
	effectiveModel?: string;
	/** True when the requested model lacked credentials and the subagent fell back to the parent model. */
	modelFellBack?: boolean;
	/** Why the subagent left its requested model: `no_credentials`, or the fallback trigger class (e.g. `rate_limit`). */
	modelFallbackReason?: string;
	/** True when the effective subagent provider is in fast mode. */
	fastMode?: boolean;
	duplicateIdentity?: string;
	duplicateDisposition?: "warned" | "superseded";
	terminalGeneration?: string;
	/** Generation of currentJobId, preventing stale ID reuse from mutating this record. */
	currentJobGeneration?: string;
	/**
	 * Absolute path directory of a path-backed Task store. Managed-store Tasks
	 * leave this unset; explicit path moves only block/revoke records bound here.
	 */
	taskPathStore?: string;
	/**
	 * Output-producer authority retained when the job that produced this record's
	 * output evicts. Read via `isRecordOutputCurrent()`; never serialized.
	 */
	outputOwnershipProof?: SubagentOutputOwnershipProof;
}

/** Retains one exact job object until its runner and deferred eviction cleanup settle. */
interface AsyncJobExecution {
	readonly job: AsyncJob;
	readonly artifactScope: symbol;
	readonly isProducerCurrent?: (receiver?: SessionManager | symbol) => boolean;
	readonly taskPathStore?: string;
	readonly ownerTranscriptFile?: string;
	readonly physicalCompletion: Promise<void>;
	physicallySettled: boolean;
	/** An evicted row's lifecycle cleanup must not race its still-running runner. */
	pendingEvictionCleanup: boolean;
}

/** One explicit transcript/Task-store authority set retired by a committed move. */
interface TaskMoveScope {
	readonly taskPathStore: string;
	readonly ownerTranscriptFile?: string;
}

/** Marker attached to a child's inherited-owner predicate by the SDK. */
export const TASK_OWNER_TRANSCRIPT = Symbol("task-owner-transcript");

/**
 * Carry the explicit transcript that owns a Task execution alongside the output
 * predicate without changing the public `AsyncJobRegisterOptions` call shape.
 * The presence of the symbol (even when its value is undefined for managed
 * destinations) separates a known child owner from an absent predicate.
 */
export function attachTaskOwnerTranscript<T extends (receiver?: SessionManager | symbol) => boolean>(
	predicate: T,
	transcriptFile: string | undefined,
): T {
	Object.defineProperty(predicate, TASK_OWNER_TRANSCRIPT, {
		value: transcriptFile ? path.resolve(transcriptFile) : undefined,
		enumerable: false,
		configurable: false,
		writable: false,
	});
	return predicate;
}

interface EvictedOutputOwnershipProof {
	readonly generation: string;
	readonly proof: SubagentOutputOwnershipProof;
}

interface OwnerSubagentShutdownRecordCapture {
	readonly record: SubagentRecord;
	readonly currentJobId: string | null;
	readonly currentJobGeneration?: string;
	readonly queuedSeq?: number;
}

/** Lightweight, manager-owned resume payload. The async layer treats `data` as opaque. */
export interface ResumeDescriptor {
	subagentId: string;
	ownerId?: string;
	/** Path-backed Task store this descriptor's runner/transcript belongs to, if any. */
	taskPathStore?: string;
	data: unknown;
}

/**
 * In-memory resume runner bound to the session that originally launched a
 * subagent. Never serialized: process restart drops it so resume fails closed.
 */
export type ResumeRunner = (
	subagentId: string,
	message?: string,
	descriptor?: ResumeDescriptor,
	resumeToolCallId?: string,
	admissionEndpointId?: string,
	ownedRegistrationEndpointId?: string,
) => string | undefined;

function sessionFileFromResumeDescriptorData(data: unknown): string | null {
	if (typeof data !== "object" || data === null) return null;
	const sessionFile = (data as { sessionFile?: unknown }).sessionFile;
	return typeof sessionFile === "string" && sessionFile.trim().length > 0 ? sessionFile : null;
}

/**
 * Derive retained context from an already owner-compatible descriptor or a
 * legacy session file. A descriptor is sufficient even when `sessionFile` is
 * null because the descriptor is the payload the resume runner consumes.
 */
function hasRetainedResumeContext(input: {
	resumable: boolean;
	sessionFile: string | null;
	descriptor: ResumeDescriptor | undefined;
}): boolean {
	if (!input.resumable) return false;
	return (
		input.descriptor !== undefined || (typeof input.sessionFile === "string" && input.sessionFile.trim().length > 0)
	);
}

/** A pending resume awaiting a free concurrency slot. */
interface ResumeQueueEntry {
	controlExpectation?: SubagentControlExpectation;
	subagentId: string;
	ownerId?: string;
	seq: number;
	message?: string;
	resumeToolCallId?: string;
	admissionEndpointId?: string;
	ownedRegistrationEndpointId?: string;
	createdAt: number;
}

export interface AsyncJobManagerOptions {
	/** @internal Capture transcript authority independently of endpoint routing. */
	captureArtifactOwner?: () => () => boolean;
	/** @internal Explicit owner transcript for tasks admitted through this manager. */
	captureTaskOwnerTranscript?: () => string | undefined;
	onJobComplete: (jobId: string, text: string, job?: AsyncJob) => void | Promise<void>;
	maxRunningJobs?: number;
	retentionMs?: number;
	maxDeadLetterOverflowOwners?: number;
}

export interface AsyncJobAdmission {
	readonly manager: AsyncJobManager;
}

export interface AsyncJobDisposeDiagnostics {
	stuckJobIds: string[];
	deliveriesDrained: boolean;
}

interface AsyncJobDelivery {
	jobId: string;
	generation: string;
	job: AsyncJob;
	/** Delivery-owned public projection fields retained after the live job is evicted. */
	kind: AsyncJob["type"];
	label: string;
	status: AsyncJob["status"];
	backgrounded: boolean;
	foldReason?: FoldReason;
	text: string;
	originalBytes?: number;
	truncated?: boolean;
	attempt: number;
	nextAttemptAt: number;
	lastError?: string;
	ownerId?: string;
	/** Cleanup-triggered terminal deliveries may retry while disposal drains them. */
	retryDuringDispose: boolean;
	promise?: Promise<void>;
}

interface AsyncJobReceiptClaim {
	jobId: string;
	generation: string;
	kind: AsyncJob["type"];
	label: string;
	status: AsyncJob["status"];
	backgrounded: boolean;
	foldReason?: FoldReason;
	ownerId?: string;
}

interface DeadLetteredDelivery {
	jobId: string;
	generation: string;
	attempt: number;
	lastError?: string;
	recordedAt: number;
}

/**
 * A retry-cap delivery failure recorded AFTER its job record was evicted.
 *
 * The ordinary dead-letter map is pruned by record existence
 * ({@link AsyncJobManager.prototype constructor}'s `#pruneEvictedDeadLetters`),
 * so a failure in that window would otherwise leave no visible terminal state
 * and breach the no-silent-starvation contract. Scalar-only by design: nothing
 * here retains an `AsyncJob`.
 */
interface EvictedDeadLetteredDelivery {
	jobId: string;
	generation: string;
	ownerId?: string;
	backgrounded: boolean;
	attempt: number;
	lastError?: string;
	recordedAt: number;
}

/** Per-job public delivery classification. Exactly one value per terminal job. */
export type JobDeliveryState = "pending" | "delivered" | "failed-visible";

/** One job as projected by {@link AsyncJobManager.getJobsSnapshot}. */
export interface AsyncJobSnapshotEntry {
	id: string;
	kind: string;
	label: string;
	status: AsyncJob["status"];
	generation: string;
	backgrounded: boolean;
	/** Present when `backgrounded` was set by a fold; absent for direct background starts. */
	foldReason?: FoldReason;
	deliveryState: JobDeliveryState;
}

/** Scalar delivery-failure evidence that may outlive its AsyncJob record. */
export interface DeadLetteredJobSnapshotEntry {
	jobId: string;
	generation: string;
	ownerId?: string;
	/** Whether the failed delivery originated from a backgrounded job. */
	backgrounded?: boolean;
	attempt: number;
	lastError?: string;
	recordedAt: number;
}

/**
 * One atomic projection of job + delivery state.
 *
 * Computed in a single synchronous pass with no interleaved awaits so it cannot
 * tear, and consumed verbatim: a UI that re-derives delivery classification from
 * separate getters can disagree with this and produce a job that is in no public
 * state at all.
 */
export interface AsyncJobsSnapshot {
	jobs: AsyncJobSnapshotEntry[];
	deadLettered: DeadLetteredJobSnapshotEntry[];
}

export interface AsyncJobDeliveryState {
	queued: number;
	delivering: boolean;
	nextRetryAt?: number;
	pendingJobIds: string[];
	deadLettered: number;
}

export interface AsyncJobLifecycleCleanup {
	onCancel?: (job: AsyncJob) => void;
	onTerminal?: (job: AsyncJob) => void;
	onEvict?: (job: AsyncJob) => void;
	/**
	 * Idempotent residual cleanup invoked by a post-eviction tombstone purge
	 * (e.g. a late `job cancel` after the job left the registry). Kept distinct
	 * from the at-most-once lifecycle phases so a tombstone purge never has to
	 * re-invoke a phase hook. Must be safe to call repeatedly.
	 */
	onTombstonePurge?: (job: AsyncJob) => void;
}

export interface MonitorTombstone {
	jobId: string;
	ownerId?: string;
	status: AsyncJob["status"];
	expiresAt: number;
	purge: () => unknown;
}

export interface AsyncJobRegisterOptions {
	/** @internal Extra output fence when a child borrows this manager. */
	isProducerCurrent?: (receiver?: SessionManager | symbol) => boolean;
	/** @internal Path-backed Task store this job writes through, if any. */
	taskPathStore?: string;
	await?: boolean;
	id?: string;
	/** Registry id of the agent that owns this job; used to scope cancelAll. */
	ownerId?: string;
	/** Structured metadata for tool-specific control surfaces. */
	metadata?: AsyncJobMetadata;
	onProgress?: (text: string, details?: Record<string, unknown>) => void | Promise<void>;
	lifecycle?: AsyncJobLifecycleCleanup;
	/** Reserved capacity consumed atomically by this registration. */
	admissionToken?: AsyncJobAdmission;
}

/**
 * Filter applied to job query/cancel APIs. With `ownerId`, results are
 * restricted to jobs registered by that agent (registry id from
 * `AgentRegistry`, e.g. "0-Main", "3-AuthLoader").
 */
export interface AsyncJobFilter {
	ownerId?: string;
}

export type AsyncJobWaitCondition = "all_terminal" | "any_terminal";
export type AsyncJobWaitOutcome = "completed" | "timed_out_wait" | "interrupted";

export interface AsyncJobWaitTarget {
	targetId: string;
	jobId: string | null;
	subagentId?: string;
	generation: string;
	ownerId?: string;
	initialStatus: AsyncJob["status"] | "queued" | "not_found";
}

export interface AsyncJobWaitResult {
	outcome: AsyncJobWaitOutcome;
	condition: AsyncJobWaitCondition;
	terminalJobIds: string[];
	pendingJobIds: string[];
}

export interface AsyncJobWaitHandle {
	readonly token: string;
	readonly result: Promise<AsyncJobWaitResult>;
	acknowledge(targetIds?: readonly string[]): { acknowledged: boolean; jobIds: string[] };
	close(): void;
}

export interface AsyncJobWatchHandle {
	close(): number;
}

interface TerminalEvent {
	generation: string;
	jobId: string | null;
	subagentId?: string;
	ownerId?: string;
	status: "completed" | "failed" | "cancelled";
	createdAt: number;
}

interface TerminalWaitState {
	token: string;
	targets: AsyncJobWaitTarget[];
	condition: AsyncJobWaitCondition;
	resolve: (result: AsyncJobWaitResult) => void;
	settled: boolean;
	acknowledged: boolean;
	terminalGenerations: Set<string>;
}

function sliceTextFromUtf8ByteOffset(text: string, offsetBytes: number): string {
	if (offsetBytes <= 0) return text;
	let consumedBytes = 0;
	let codeUnitIndex = 0;
	for (const char of text) {
		const charBytes = Buffer.byteLength(char, "utf8");
		if (consumedBytes + charBytes > offsetBytes) break;
		consumedBytes += charBytes;
		codeUnitIndex += char.length;
	}
	return text.slice(codeUnitIndex);
}

function sliceTextAfterUtf8ByteOffset(text: string, offsetBytes: number): string {
	if (offsetBytes <= 0) return text;
	let consumedBytes = 0;
	let codeUnitIndex = 0;
	for (const char of text) {
		const charBytes = Buffer.byteLength(char, "utf8");
		consumedBytes += charBytes;
		codeUnitIndex += char.length;
		if (consumedBytes >= offsetBytes) break;
	}
	return text.slice(codeUnitIndex);
}

function sliceTextToUtf8ByteLength(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	let consumedBytes = 0;
	let codeUnitIndex = 0;
	for (const char of text) {
		const charBytes = Buffer.byteLength(char, "utf8");
		if (consumedBytes + charBytes > maxBytes) break;
		consumedBytes += charBytes;
		codeUnitIndex += char.length;
	}
	return text.slice(0, codeUnitIndex);
}

/**
 * A slice of process-stream output for a background job, as recorded by
 * `appendOutput` / read by `readOutputSince`.
 *
 * The cursor model is monotonic UTF-8 byte offsets. `nextOffset` is the offset
 * to pass to the next read to receive only fresh bytes; `startOffset` is the
 * first byte the manager still retains for this job. When the requested offset
 * is older than `startOffset`, the manager returns the retained tail and sets
 * `truncated: true`.
 */
export interface AsyncJobOutputSlice {
	jobId: string;
	status: AsyncJob["status"];
	text: string;
	startOffset: number;
	nextOffset: number;
	truncated: boolean;
}

/** Internal: a single chunk of captured stdout/stderr keyed by its byte range. */
interface AsyncJobOutputChunk {
	startByte: number;
	endByte: number;
	text: string;
}

interface AsyncJobOutputState {
	chunks: AsyncJobOutputChunk[];
	startOffset: number;
	nextOffset: number;
	retainedBytes: number;
}

/** Default retention cap for per-job captured output. ~512 KiB matches the
 *  bash tail-buffer order of magnitude without dominating session memory. */
export const DEFAULT_JOB_OUTPUT_RETENTION_BYTES = 512 * 1024;

export class AsyncJobManager {
	static #instance: AsyncJobManager | undefined;

	/** Process-global instance shared by internal URL protocol handlers and tools. */
	static instance(): AsyncJobManager | undefined {
		return AsyncJobManager.#instance;
	}

	static readonly #byEndpoint = new Map<string, AsyncJobManager>();
	static readonly #pendingEndpoints = new Map<string, AsyncJobManager>();

	/** Keep the successor private until a cold fork finishes retiring MCP controls. */
	reserveSuccessorEndpoint(endpointId: string): Disposable {
		const pending = AsyncJobManager.#pendingEndpoints;
		const owner = AsyncJobManager.forEndpoint(endpointId);
		if (this.#disposed || this.#registrationClosed || pending.has(endpointId) || (owner && owner !== this)) {
			throw new Error(`Session identity transition rejected: endpoint "${endpointId}" is unavailable.`);
		}
		pending.set(endpointId, this);
		let released = false;
		return {
			[Symbol.dispose]: () => {
				if (!released) pending.delete(endpointId);
				released = true;
			},
		};
	}

	readonly #movingTaskMoveScopes = new Map<symbol, TaskMoveScope>();
	/** Committed moves refuse late registrations aimed at the retired source authority. */
	readonly #retiredTaskMoveScopes: TaskMoveScope[] = [];
	/** Explicit owner transcript recorded at Task admission, keyed by subagent id. */
	readonly #taskOwnerTranscripts = new Map<string, string | undefined>();
	readonly #subagentOwnerTranscripts = new WeakMap<SubagentRecord, string>();
	readonly #resumeDescriptorOwnerTranscripts = new WeakMap<ResumeDescriptor, string>();

	#taskPathStoreCovers(movingRoot: string, taskPathStore: string | undefined): boolean {
		if (taskPathStore === undefined) return false;
		return pathContainsPath(movingRoot, taskPathStore);
	}

	#moveScopeMatches(scope: TaskMoveScope, target: { taskPathStore?: string; ownerTranscriptFile?: string }): boolean {
		if (this.#taskPathStoreCovers(scope.taskPathStore, target.taskPathStore)) return true;
		if (scope.ownerTranscriptFile !== undefined && target.ownerTranscriptFile !== undefined) {
			if (pathLocationsEqual(scope.ownerTranscriptFile, target.ownerTranscriptFile)) return true;
		}
		return (
			target.ownerTranscriptFile !== undefined &&
			this.#taskPathStoreCovers(scope.taskPathStore, target.ownerTranscriptFile)
		);
	}

	#moveScopesOverlap(left: TaskMoveScope, right: TaskMoveScope): boolean {
		return (
			this.#taskPathStoreCovers(left.taskPathStore, right.taskPathStore) ||
			this.#taskPathStoreCovers(right.taskPathStore, left.taskPathStore) ||
			(left.ownerTranscriptFile !== undefined &&
				right.ownerTranscriptFile !== undefined &&
				pathLocationsEqual(left.ownerTranscriptFile, right.ownerTranscriptFile)) ||
			(right.ownerTranscriptFile !== undefined &&
				this.#taskPathStoreCovers(left.taskPathStore, right.ownerTranscriptFile)) ||
			(left.ownerTranscriptFile !== undefined &&
				this.#taskPathStoreCovers(right.taskPathStore, left.ownerTranscriptFile))
		);
	}

	#isTaskAuthorityMoving(taskPathStore?: string, ownerTranscriptFile?: string): boolean {
		if (taskPathStore === undefined && ownerTranscriptFile === undefined) return false;
		for (const moving of this.#movingTaskMoveScopes.values()) {
			if (this.#moveScopeMatches(moving, { taskPathStore, ownerTranscriptFile })) return true;
		}
		return false;
	}

	#isTaskAuthorityRetired(taskPathStore?: string, ownerTranscriptFile?: string): boolean {
		if (taskPathStore === undefined && ownerTranscriptFile === undefined) return false;
		return this.#retiredTaskMoveScopes.some(scope =>
			this.#moveScopeMatches(scope, { taskPathStore, ownerTranscriptFile }),
		);
	}

	#recordTaskOwnerTranscript(record: SubagentRecord): string | undefined {
		const stored = this.#subagentOwnerTranscripts.get(record);
		if (stored !== undefined) return stored;
		const mapped = this.#taskOwnerTranscripts.get(record.subagentId);
		if (mapped !== undefined) {
			this.#subagentOwnerTranscripts.set(record, mapped);
			return mapped;
		}
		if (record.currentJobId) {
			const job = this.#jobs.get(record.currentJobId);
			const execution = job ? this.#executionsByJob.get(job) : undefined;
			if (execution?.ownerTranscriptFile) {
				this.#subagentOwnerTranscripts.set(record, execution.ownerTranscriptFile);
				return execution.ownerTranscriptFile;
			}
		}
		return undefined;
	}

	#resumeDescriptorOwnerTranscript(descriptor: ResumeDescriptor): string | undefined {
		const stored = this.#resumeDescriptorOwnerTranscripts.get(descriptor);
		if (stored !== undefined) return stored;
		const mapped = this.#taskOwnerTranscripts.get(descriptor.subagentId);
		if (mapped !== undefined) {
			this.#resumeDescriptorOwnerTranscripts.set(descriptor, mapped);
			return mapped;
		}
		return undefined;
	}

	#taskAuthorityForSubagentId(subagentId: string): { taskPathStore?: string; ownerTranscriptFile?: string } {
		const record = this.#subagentRecords.get(subagentId);
		if (record) {
			return {
				taskPathStore: record.taskPathStore,
				ownerTranscriptFile: this.#recordTaskOwnerTranscript(record),
			};
		}
		for (const candidate of this.#subagentRecords.values()) {
			if (candidate.currentJobId === subagentId) {
				return {
					taskPathStore: candidate.taskPathStore,
					ownerTranscriptFile: this.#recordTaskOwnerTranscript(candidate),
				};
			}
		}
		const job = this.#jobs.get(subagentId);
		const execution = job ? this.#executionsByJob.get(job) : undefined;
		return {
			taskPathStore: execution?.taskPathStore,
			ownerTranscriptFile: execution?.ownerTranscriptFile ?? this.#taskOwnerTranscripts.get(subagentId),
		};
	}

	#hasActiveWorkForTaskMoveScope(scope: TaskMoveScope): boolean {
		return (
			[...this.#activeExecutions].some(
				execution =>
					execution.job.type === "task" &&
					this.#moveScopeMatches(scope, {
						taskPathStore: execution.taskPathStore,
						ownerTranscriptFile: execution.ownerTranscriptFile,
					}),
			) ||
			[...this.#subagentRecords.values()].some(
				record =>
					!this.#isTerminalSubagentStatus(record.status) &&
					this.#moveScopeMatches(scope, {
						taskPathStore: record.taskPathStore,
						ownerTranscriptFile: this.#recordTaskOwnerTranscript(record),
					}),
			) ||
			[...this.#publicationCleanups.values()].some(subagentId =>
				this.#moveScopeMatches(scope, this.#taskAuthorityForSubagentId(subagentId)),
			)
		);
	}

	#retireTaskMoveScope(scope: TaskMoveScope): void {
		if (
			this.#retiredTaskMoveScopes.some(
				retired =>
					pathLocationsEqual(retired.taskPathStore, scope.taskPathStore) &&
					(retired.ownerTranscriptFile === undefined || scope.ownerTranscriptFile === undefined
						? retired.ownerTranscriptFile === scope.ownerTranscriptFile
						: pathLocationsEqual(retired.ownerTranscriptFile, scope.ownerTranscriptFile)),
			)
		)
			return;
		this.#retiredTaskMoveScopes.push(scope);
		while (this.#retiredTaskMoveScopes.length > 256) this.#retiredTaskMoveScopes.shift();
	}

	#rememberTaskOwnerTranscript(subagentId: string, ownerTranscriptFile: string | undefined): void {
		if (this.#taskOwnerTranscripts.has(subagentId)) this.#taskOwnerTranscripts.delete(subagentId);
		this.#taskOwnerTranscripts.set(subagentId, ownerTranscriptFile);
		while (this.#taskOwnerTranscripts.size > 4096) {
			const oldest = this.#taskOwnerTranscripts.keys().next().value;
			if (oldest === undefined) break;
			this.#taskOwnerTranscripts.delete(oldest);
		}
	}

	#resolveTaskOwnerTranscript(options?: AsyncJobRegisterOptions): string | undefined {
		const predicate = options?.isProducerCurrent as
			| (((receiver?: SessionManager | symbol) => boolean) & { [TASK_OWNER_TRANSCRIPT]?: string })
			| undefined;
		if (predicate && TASK_OWNER_TRANSCRIPT in predicate) {
			const value = predicate[TASK_OWNER_TRANSCRIPT];
			return value ? path.resolve(value) : undefined;
		}
		if (this.#captureTaskOwnerTranscript) {
			const value = this.#captureTaskOwnerTranscript();
			return value ? path.resolve(value) : undefined;
		}
		return undefined;
	}

	/** A cwd move preserves the logical session, even when the provider endpoint
	 * includes its file. Reserve the new key before any filesystem publication.
	 * Endpoint relocation is independent of Task output-store relocation. */
	prepareEndpointMove(expected: string, next: string): Disposable & { commit(): void } {
		const previous = AsyncJobManager.endpointIdOf(this);
		if (previous !== undefined && previous !== expected) throw new Error("Session job endpoint changed before move.");
		const reservation = previous && previous !== next ? this.reserveSuccessorEndpoint(next) : undefined;
		let released = false;
		return {
			commit: () => {
				if (released) return;
				if (!reservation || !previous || AsyncJobManager.forEndpoint(previous) !== this) return;
				relocateOwnedEndpoint(previous, next);
				for (const entry of this.#resumeQueue) {
					if (entry.admissionEndpointId === previous) entry.admissionEndpointId = next;
					if (entry.ownedRegistrationEndpointId === previous) entry.ownedRegistrationEndpointId = next;
				}
				for (const { queued } of this.#subagentRecords.values()) {
					if (queued?.admissionEndpointId === previous) queued.admissionEndpointId = next;
					if (queued?.ownedRegistrationEndpointId === previous) queued.ownedRegistrationEndpointId = next;
				}
				AsyncJobManager.#byEndpoint.delete(previous);
				AsyncJobManager.#byEndpoint.set(next, this);
			},
			[Symbol.dispose]: () => {
				if (released) return;
				released = true;
				reservation?.[Symbol.dispose]();
			},
		};
	}

	/** Block a move before publication when Task output is active or resumable
	 * on a moving path-backed store tree or explicit transcript, then revoke that
	 * resume authority and retire the source paths on commit. Normal managed-store
	 * Tasks have no path store and remain unaffected. */
	prepareTaskPathMove(
		taskPathStore: string,
		options?: { ownerTranscriptFile?: string; additionalTaskPathStores?: readonly string[] },
	): Disposable & { commit(): void } {
		const ownerTranscriptFile = options?.ownerTranscriptFile ? path.resolve(options.ownerTranscriptFile) : undefined;
		const requestedStores = [taskPathStore, ...(options?.additionalTaskPathStores ?? [])].map(store =>
			path.resolve(store),
		);
		const uniqueStores: string[] = [];
		for (const store of requestedStores) {
			if (!uniqueStores.some(existing => pathLocationsEqual(existing, store))) uniqueStores.push(store);
		}
		const movingStores = uniqueStores.filter(
			store => !uniqueStores.some(other => other !== store && this.#taskPathStoreCovers(other, store)),
		);
		const moveScopes: TaskMoveScope[] = movingStores.map(store => ({
			taskPathStore: store,
			...(ownerTranscriptFile ? { ownerTranscriptFile } : {}),
		}));
		if (
			moveScopes.some(
				scope =>
					[...this.#movingTaskMoveScopes.values()].some(moving => this.#moveScopesOverlap(moving, scope)) ||
					this.#hasActiveWorkForTaskMoveScope(scope),
			)
		) {
			throw new Error("Cannot move a session while Task output is active or resumable.");
		}
		const tokens = moveScopes.map(() => Symbol("task-move-scope"));
		for (let index = 0; index < moveScopes.length; index += 1) {
			this.#movingTaskMoveScopes.set(tokens[index]!, moveScopes[index]!);
		}
		let released = false;
		let committed = false;
		return {
			commit: () => {
				if (released || committed) return;
				committed = true;
				for (const scope of moveScopes) {
					this.#revokeTaskPathResumeAuthority(scope);
					this.#retireTaskMoveScope(scope);
				}
			},
			[Symbol.dispose]: () => {
				if (released) return;
				released = true;
				for (const token of tokens) this.#movingTaskMoveScopes.delete(token);
			},
		};
	}

	#revokeTaskPathResumeAuthority(scope: TaskMoveScope): void {
		// Admission excluded running, paused and queued Tasks bound to this move
		// authority. Every retained runner/record bound to the old explicit
		// transcript (even with an external adopted store) or to a nested store
		// moved inside the directory is revoked here; records belonging to
		// independent sibling transcripts/stores keep their authority.
		let changed = false;
		for (const [subagentId, descriptor] of [...this.#resumeDescriptors]) {
			if (
				!this.#moveScopeMatches(scope, {
					taskPathStore: descriptor.taskPathStore,
					ownerTranscriptFile: this.#resumeDescriptorOwnerTranscript(descriptor),
				})
			)
				continue;
			this.#resumeDescriptors.delete(subagentId);
			this.#descriptorResumeRunners.delete(subagentId);
			this.#descriptorResumeRunnerDescriptors.delete(subagentId);
			changed = true;
		}
		for (const record of this.#subagentRecords.values()) {
			if (
				!record.resumable ||
				!this.#moveScopeMatches(scope, {
					taskPathStore: record.taskPathStore,
					ownerTranscriptFile: this.#recordTaskOwnerTranscript(record),
				})
			)
				continue;
			record.resumable = false;
			this.#touchSubagentControl(record);
			changed = true;
		}
		if (changed) this.#notifyChange();
	}

	/** Register a manager for a top-level session endpoint so concurrent
	 *  sessions' owned work can be settled in the ABORTING endpoint's manager
	 *  instead of the last-created process-global instance (review thread P1).
	 *  Returns TRUE when the mapping was installed (or already held by this
	 *  manager); returns FALSE when the endpoint id is already held by a
	 *  FOREIGN manager whose authority has not fully settled — a second
	 *  top-level session constructed or resumed under that endpoint must then
	 *  fail construction instead of silently replacing the first manager, which
	 *  would make the first session's tools resolve the second manager and let
	 *  same-id jobs be queried, registered, or cancelled across sessions
	 *  (review thread P1). */
	static registerForEndpoint(endpointId: string, manager: AsyncJobManager): boolean {
		if (AsyncJobManager.#pendingEndpoints.has(endpointId)) return false;
		const holder = AsyncJobManager.#byEndpoint.get(endpointId);
		if (manager.#disposed || manager.#registrationClosed) return false;
		if (holder !== undefined && holder !== manager) {
			// A manager remains the endpoint owner until all authority retained
			// past its disposal deadline has physically settled. Logical shutdown
			// alone must not admit a replacement while late callbacks can still run.
			if (!holder.#disposed || !holder.#disposalSettled) return false;
			AsyncJobManager.#byEndpoint.delete(endpointId);
		}
		if (holder !== manager) manager.#invalidateSubagentControlScope();
		AsyncJobManager.#byEndpoint.set(endpointId, manager);
		return true;
	}

	static forEndpoint(endpointId: string | undefined): AsyncJobManager | undefined {
		if (endpointId === undefined) return undefined;
		return AsyncJobManager.#byEndpoint.get(endpointId);
	}

	static unregisterForEndpoint(endpointId: string, manager?: AsyncJobManager): void {
		const holder = AsyncJobManager.#byEndpoint.get(endpointId);
		if (manager !== undefined && holder !== manager) return;
		if (holder) holder.#invalidateSubagentControlScope();
		AsyncJobManager.#byEndpoint.delete(endpointId);
	}

	/** Reverse lookup: the endpoint this manager is registered under, if any
	 *  (review thread P1 — endpoint-scoped lineage resolution). */
	static endpointIdOf(manager: AsyncJobManager | undefined): string | undefined {
		if (!manager) return undefined;
		for (const [endpointId, candidate] of AsyncJobManager.#byEndpoint) {
			if (candidate === manager) return endpointId;
		}
		return undefined;
	}

	/** Re-register a manager under a successor endpoint id after a committed
	 *  session-identity transition (newSession / switchSession / handoff).
	 *  Lineage bindings made after the transition use the successor id, so the
	 *  process-global endpoint registry must follow — otherwise
	 *  `endpointIdOf()` keeps resolving the predecessor and a queued subagent
	 *  resume can neither resolve its lineage nor register its owned tuple
	 *  (review thread P1). Returns TRUE when the mapping was moved (or no move
	 *  was needed); returns FALSE when the successor endpoint is owned by a
	/**
	 *  BEFORE retiring predecessor state, because leaving this manager under
	 *  the predecessor while tools resolve the successor to the foreign
	 *  manager sends jobs to the wrong session and owned aborts lose their
	 *  causal set (review thread P1). */
	static rekeyForEndpoint(
		predecessorEndpointId: string,
		successorEndpointId: string,
		manager: AsyncJobManager | undefined,
	): boolean {
		if (!manager || predecessorEndpointId === successorEndpointId) return true;
		if (manager.#disposed || manager.#registrationClosed) return false;
		if (AsyncJobManager.#byEndpoint.get(predecessorEndpointId) !== manager) return true;
		const reservation = AsyncJobManager.#pendingEndpoints.get(successorEndpointId);
		if (reservation && reservation !== manager) return false;
		const successorOwner = AsyncJobManager.#byEndpoint.get(successorEndpointId);
		if (successorOwner !== undefined && successorOwner !== manager) {
			if (!successorOwner.#disposed || !successorOwner.#disposalSettled) return false;
			AsyncJobManager.#byEndpoint.delete(successorEndpointId);
		}
		manager.#invalidateSubagentControlScope(true);
		AsyncJobManager.#byEndpoint.delete(predecessorEndpointId);
		AsyncJobManager.#byEndpoint.set(successorEndpointId, manager);
		migrateOwnedAttemptSaturationsForEndpoint(predecessorEndpointId, successorEndpointId);
		// Migrate queued ownership registrations from the predecessor endpoint to
		// the successor. The admission endpoint remains unchanged for exact lineage
		// lookup; each queue entry tracks the separate endpoint used for ownership.
		manager.#migrateQueuedResumeRegistrations(predecessorEndpointId, successorEndpointId);
		return true;
	}

	/** Remove every endpoint registration owned by the manager. Disposal-safe:
	 *  covers registrations whose key drifted from the session's current id
	 *  (provider session ids, mid-transition teardown) and stale predecessor
	 *  keys, so teardown cannot leave a dead manager behind. */
	static unregisterManager(manager: AsyncJobManager | undefined): void {
		if (!manager) return;
		for (const [endpointId, candidate] of [...AsyncJobManager.#byEndpoint]) {
			if (candidate === manager) {
				manager.#invalidateSubagentControlScope();
				AsyncJobManager.#byEndpoint.delete(endpointId);
			}
		}
	}

	/** Install or clear the process-global instance. */
	static setInstance(value: AsyncJobManager | undefined): void {
		AsyncJobManager.#instance = value;
	}

	/** Reset the process-global instance. Test-only. */
	static resetForTests(): void {
		AsyncJobManager.#instance = undefined;
		for (const manager of new Set(AsyncJobManager.#byEndpoint.values())) manager.#invalidateSubagentControlScope();
		AsyncJobManager.#byEndpoint.clear();
		AsyncJobManager.#pendingEndpoints.clear();
	}

	readonly #jobs = new Map<string, AsyncJob>();
	#retainedDisposalCompletion: Promise<void> = Promise.resolve();
	#disposePromise: Promise<boolean> | undefined;
	readonly #deliveries: AsyncJobDelivery[] = [];
	readonly #inFlightDeliveries: AsyncJobDelivery[] = [];
	readonly #suppressedDeliveries = new Set<string>();
	/** Job ids retained by suppressed generations after terminal-event eviction. */
	readonly #suppressedDeliveryJobIds = new Map<string, string>();
	readonly #deliveryAckOwners = new Map<string, string>();
	readonly #watchedJobs = new Map<string, number>();
	readonly #watchedGenerations = new Map<string, number>();
	readonly #evictionTimers = new Map<string, NodeJS.Timeout>();
	readonly #outputState = new Map<string, AsyncJobOutputState>();
	readonly #ownerCleanups = new Map<string, Set<() => void>>();
	readonly #lifecycles = new WeakMap<AsyncJob, AsyncJobLifecycleCleanup>();
	readonly #lifecyclePhases = new WeakMap<AsyncJob, Set<"cancel" | "terminal" | "evict">>();
	readonly #executionsByJob = new WeakMap<AsyncJob, AsyncJobExecution>();
	readonly #activeExecutions = new Set<AsyncJobExecution>();
	readonly #publicationCleanups = new Map<Promise<void>, string>();
	readonly #monitorTombstones = new Map<string, MonitorTombstone>();
	readonly #outputRetentionBytes = DEFAULT_JOB_OUTPUT_RETENTION_BYTES;
	readonly #onJobComplete: AsyncJobManagerOptions["onJobComplete"];
	readonly #captureArtifactOwner: AsyncJobManagerOptions["captureArtifactOwner"];
	readonly #captureTaskOwnerTranscript: AsyncJobManagerOptions["captureTaskOwnerTranscript"];
	readonly #awaitedOwners = new Map<string | undefined, { barrier: AwaitedJobs; canWake: () => boolean }>();
	readonly #maxRunningJobs: number;
	#pendingAdmissions = 0;
	readonly #admissions = new WeakMap<AsyncJobAdmission, boolean>();
	readonly #retentionMs: number;
	readonly #maxDeadLetterOverflowOwners: number;
	#deliveryLoop: Promise<void> | undefined;
	#disposed = false;
	/** Set only after all authority retained past a disposal deadline settles. */
	#disposalSettled = false;
	#runningOwnerCleanups = false;
	readonly #subagentRecords = new Map<string, SubagentRecord>();
	/** Proof for a Task job that evicted before its record was registered. */
	readonly #unclaimedEvictedOutputProofs = new Map<string, EvictedOutputOwnershipProof>();
	readonly #subagentControlGenerations = new WeakMap<SubagentRecord, string>();
	readonly #subagentControlsInFlight = new Set<SubagentRecord>();
	readonly #subagentControlIdentity = crypto.randomUUID();
	#subagentControlSeq = 0;
	#artifactScope = Symbol("artifact-endpoint");
	#isArtifactOwnerCurrent?: () => boolean;
	#subagentControlScopeSeq = 0;
	#subagentControlScope = `${this.#subagentControlIdentity}:scope:0`;
	readonly #terminalEvents = new Map<string, TerminalEvent>();
	readonly #waitGenerationAliases = new Map<string, string>();
	readonly #terminalWaits = new Map<string, TerminalWaitState>();
	#waitSeq = 0;
	readonly #publishedTerminalGenerations = new Set<string>();
	readonly #settledJobs = new Set<AsyncJob>();
	#jobGenerationSeq = 0;
	readonly #liveHandles = new Map<string, SubagentLiveHandle>();
	readonly #subagentProgress = new Map<string, AgentProgress>();
	readonly #resumeQueue: ResumeQueueEntry[] = [];
	#drainingResumeQueue = false;
	#resumeSeq = 0;
	#resumeRunner?: ResumeRunner;
	readonly #resumeDescriptors = new Map<string, ResumeDescriptor>();
	/**
	 * Per-descriptor in-memory resume runners, keyed by subagentId, captured at
	 * registerResumeDescriptor time so each resume executes under the authority of
	 * the session that originally launched that subagent. Fixes #2303's global
	 * last-writer-wins slot. In-memory only: a process restart drops these and
	 * resume fails closed with reason "no_runner".
	 */
	readonly #descriptorResumeRunners = new Map<string, ResumeRunner>();
	/** Exact descriptor registration paired with each session-captured runner. */
	readonly #descriptorResumeRunnerDescriptors = new Map<string, ResumeDescriptor>();
	readonly #deadLetteredDeliveries = new Map<string, DeadLetteredDelivery>();
	readonly #deadLetteredDeliveryOwners = new Map<string, string | undefined>();
	readonly #deadLetterOverflowByOwner = new Map<string | undefined, number>();
	readonly #deadLetterOverflowRecordedAt = new Map<string | undefined, number>();
	/** Retry-cap failures whose job record was already evicted, keyed by the unique generation. */
	readonly #evictedDeadLetters = new Map<string, EvictedDeadLetteredDelivery>();
	readonly #parkedDeliveries = new Map<string, AsyncJobDelivery>();
	readonly #receiptClaims = new Map<string, AsyncJobReceiptClaim>();
	/** Generations settled by failNow, so the runner's later terminal path is a no-op. */
	readonly #externallySettled = new Set<string>();
	/** Closed before #disposed so owner cleanups can settle work but cannot register more. */
	#registrationClosed: false | "idle-release" | "dispose" = false;
	readonly #ownerSubagentShutdownLeases = new Map<string, OwnerSubagentShutdownLeaseState>();
	#ownerSubagentShutdownSeq = 0;
	#lastDisposeDiagnostics: AsyncJobDisposeDiagnostics = { stuckJobIds: [], deliveriesDrained: true };
	/**
	 * Change listeners notified on any mutation that can alter the live job set
	 * (register, terminal/eviction transitions, dispose). Used by the status-line
	 * jobs widget / overlay to refresh event-driven without polling.
	 */
	readonly #changeListeners = new Set<() => void>();

	#pruneTerminalEvents(): void {
		const cutoff = Date.now() - Math.max(this.#retentionMs, 300_000);
		for (const [generation, event] of this.#terminalEvents) {
			if (event.createdAt >= cutoff) continue;
			this.#terminalEvents.delete(generation);
			this.#publishedTerminalGenerations.delete(generation);
			this.#deliveryAckOwners.delete(generation);
		}
	}

	#eventForTarget(target: AsyncJobWaitTarget): TerminalEvent | undefined {
		this.#pruneTerminalEvents();
		const aliasedGeneration = this.#waitGenerationAliases.get(target.generation);
		if (aliasedGeneration) return this.#terminalEvents.get(aliasedGeneration);
		const job = target.jobId ? this.#jobs.get(target.jobId) : undefined;
		if (job) {
			if (job.generation !== target.generation) return undefined;
			if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
				return {
					generation: job.generation,
					jobId: job.id,
					subagentId: target.subagentId,
					ownerId: job.ownerId,
					status: job.status,
					createdAt: job.endTime ?? Date.now(),
				};
			}
			return undefined;
		}
		return this.#terminalEvents.get(target.generation);
	}

	#resultForWait(state: TerminalWaitState, outcome: AsyncJobWaitOutcome): AsyncJobWaitResult {
		const terminalJobIds: string[] = [];
		const pendingJobIds: string[] = [];
		for (const target of state.targets) {
			if (this.#eventForTarget(target)) terminalJobIds.push(target.targetId);
			else pendingJobIds.push(target.targetId);
		}
		return { outcome, condition: state.condition, terminalJobIds, pendingJobIds };
	}

	#maybeResolveWait(state: TerminalWaitState): void {
		if (state.settled) return;
		const terminalCount = state.targets.filter(target => this.#eventForTarget(target)).length;
		if (state.condition === "all_terminal" ? terminalCount !== state.targets.length : terminalCount === 0) return;
		state.settled = true;
		this.#terminalWaits.delete(state.token);
		state.resolve(this.#resultForWait(state, "completed"));
	}

	#publishQueuedTerminal(subagentId: string, generation: string, status: "completed" | "failed" | "cancelled"): void {
		if (this.#publishedTerminalGenerations.has(generation)) return;
		this.#publishedTerminalGenerations.add(generation);
		const record = this.#subagentRecords.get(subagentId);
		this.#awaitedOwners.get(record?.ownerId)?.barrier.settleQueuedSubagent(subagentId, status);
		if (record) {
			this.#touchSubagentControl(record);
			record.currentJobId = null;
			record.terminalGeneration = generation;
			record.status = status;
			record.queued = undefined;
		}
		this.#terminalEvents.set(generation, {
			generation,
			jobId: null,
			subagentId,
			ownerId: record?.ownerId,
			status,
			createdAt: Date.now(),
		});
		for (const state of this.#terminalWaits.values()) {
			if (
				state.targets.some(
					target =>
						target.generation === generation || this.#waitGenerationAliases.get(target.generation) === generation,
				)
			)
				this.#maybeResolveWait(state);
		}
	}

	#publishTerminal(job: AsyncJob): void {
		if (job.status !== "completed" && job.status !== "failed" && job.status !== "cancelled") return;
		if (this.#publishedTerminalGenerations.has(job.generation)) return;
		this.#publishedTerminalGenerations.add(job.generation);
		if (job.awaited) {
			if (job.status === "cancelled" && !job.resultText) {
				job.resultText = this.readOutputSince(job.id, 0)?.text;
			}
			queueMicrotask(() => this.#notifyChange());
		}
		const record = Array.from(this.#subagentRecords.values()).find(
			item => item.currentJobId === job.id && item.currentJobGeneration === job.generation,
		);
		if (record) {
			this.#touchSubagentControl(record);
			record.terminalGeneration = job.generation;
		}
		this.#terminalEvents.set(job.generation, {
			generation: job.generation,
			jobId: job.id,
			subagentId: record?.subagentId,
			ownerId: job.ownerId,
			status: job.status,
			createdAt: Date.now(),
		});
		for (const state of this.#terminalWaits.values()) {
			if (
				state.targets.some(
					target =>
						target.generation === job.generation ||
						target.jobId === job.id ||
						this.#waitGenerationAliases.get(target.generation) === job.generation,
				)
			)
				this.#maybeResolveWait(state);
		}
	}

	resolveSubagentWaitTarget(id: string, filter?: AsyncJobFilter): AsyncJobWaitTarget | undefined {
		const targetId = id.trim();
		if (!targetId) return undefined;
		this.#pruneTerminalEvents();
		const record = this.getSubagentRecord(targetId, filter);
		if (record) {
			if (filter?.ownerId && record.ownerId !== filter.ownerId) return undefined;
			if (record.status === "queued" && record.queued?.seq !== undefined) {
				return {
					targetId,
					jobId: null,
					subagentId: record.subagentId,
					generation: `queued:${record.subagentId}:${record.queued.seq}`,
					ownerId: record.ownerId,
					initialStatus: "queued",
				};
			}
			if (record.terminalGeneration && this.#terminalEvents.has(record.terminalGeneration)) {
				const generation = record.terminalGeneration;
				const event = this.#terminalEvents.get(generation);
				const current = record.currentJobId ? this.#jobs.get(record.currentJobId) : undefined;
				if (!current || current.generation !== record.currentJobGeneration || current.generation !== generation) {
					return {
						targetId,
						jobId: event?.jobId ?? null,
						subagentId: record.subagentId,
						generation,
						ownerId: record.ownerId,
						initialStatus: record.status,
					};
				}
			}
			if (record.currentJobId) {
				const job = this.#jobs.get(record.currentJobId);
				if (job && record.currentJobGeneration === job.generation)
					return {
						targetId,
						jobId: record.currentJobId,
						subagentId: record.subagentId,
						generation: job.generation,
						ownerId: record.ownerId,
						initialStatus: job.status,
					};
			}
			if (record.terminalGeneration && this.#terminalEvents.has(record.terminalGeneration)) {
				const generation = record.terminalGeneration;
				return {
					targetId,
					jobId: generation.startsWith("queued:") ? null : generation,
					subagentId: record.subagentId,
					generation,
					ownerId: record.ownerId,
					initialStatus: record.status,
				};
			}
			return undefined;
		}
		const job = this.#jobs.get(targetId);
		if (job && (!filter?.ownerId || job.ownerId === filter.ownerId))
			return {
				targetId,
				jobId: job.id,
				subagentId: job.metadata?.subagent?.id,
				generation: job.generation,
				ownerId: job.ownerId,
				initialStatus: job.status,
			};
		const metadataJobs = Array.from(this.#jobs.values()).filter(
			candidate =>
				candidate.metadata?.subagent?.id === targetId && (!filter?.ownerId || candidate.ownerId === filter.ownerId),
		);
		const metadataJob = metadataJobs.sort((a, b) => b.startTime - a.startTime)[0];
		if (metadataJob)
			return {
				targetId,
				jobId: metadataJob.id,
				subagentId: metadataJob.metadata?.subagent?.id,
				generation: metadataJob.generation,
				ownerId: metadataJob.ownerId,
				initialStatus: metadataJob.status,
			};
		const event = this.#terminalEvents.get(targetId);
		if (event && (!filter?.ownerId || event.ownerId === filter.ownerId))
			return {
				targetId,
				jobId: event.jobId,
				subagentId: event.subagentId,
				generation: event.generation,
				ownerId: event.ownerId,
				initialStatus: event.status,
			};
		return undefined;
	}

	subscribeTerminalWait(
		targets: readonly AsyncJobWaitTarget[],
		condition: AsyncJobWaitCondition = "all_terminal",
	): AsyncJobWaitHandle {
		const deduped: AsyncJobWaitTarget[] = [];
		const seen = new Set<string>();
		for (const target of targets) {
			if (seen.has(target.generation)) continue;
			seen.add(target.generation);
			deduped.push(target);
		}
		let resolve!: (result: AsyncJobWaitResult) => void;
		const result = new Promise<AsyncJobWaitResult>(resolver => {
			resolve = resolver;
		});
		const state: TerminalWaitState = {
			token: `wait_${++this.#waitSeq}`,
			targets: deduped,
			condition,
			resolve,
			settled: false,
			acknowledged: false,
			terminalGenerations: new Set(),
		};
		const handle: AsyncJobWaitHandle = {
			token: state.token,
			result,
			acknowledge: (targetIds?: readonly string[]) => {
				if (state.acknowledged) return { acknowledged: false, jobIds: [] };
				state.acknowledged = true;
				const allowed = targetIds ? new Set(targetIds) : undefined;
				const ids: string[] = [];
				for (const target of deduped) {
					if (allowed && !allowed.has(target.targetId)) continue;
					const event = this.#eventForTarget(target);
					if (!event) continue;
					ids.push(event.jobId ?? event.generation);
					const owner = this.#deliveryAckOwners.get(event.generation);
					if (owner && owner !== state.token) continue;
					this.#deliveryAckOwners.set(event.generation, state.token);
					this.#suppressDelivery(event.jobId, event.generation);
				}
				this.#deliveries.splice(
					0,
					this.#deliveries.length,
					...this.#deliveries.filter(
						delivery => !this.#isDeliveryAcknowledged(delivery.jobId, delivery.generation),
					),
				);
				return { acknowledged: ids.length > 0, jobIds: ids };
			},
			close: () => {
				if (state.settled) return;
				state.settled = true;
				this.#terminalWaits.delete(state.token);
				resolve(this.#resultForWait(state, "interrupted"));
			},
		};
		this.#terminalWaits.set(state.token, state);
		this.#maybeResolveWait(state);
		return handle;
	}

	#filterJobs(jobs: Iterable<AsyncJob>, filter?: AsyncJobFilter): AsyncJob[] {
		const ownerId = filter?.ownerId;
		if (!ownerId) return Array.from(jobs);
		const out: AsyncJob[] = [];
		for (const job of jobs) {
			if (job.ownerId === ownerId) out.push(job);
		}
		return out;
	}

	constructor(options: AsyncJobManagerOptions) {
		this.#onJobComplete = options.onJobComplete;
		this.#captureArtifactOwner = options.captureArtifactOwner;
		this.#captureTaskOwnerTranscript = options.captureTaskOwnerTranscript;
		this.#maxRunningJobs = Math.max(1, Math.floor(options.maxRunningJobs ?? DEFAULT_MAX_RUNNING_JOBS));
		this.#retentionMs = Math.max(0, Math.floor(options.retentionMs ?? DEFAULT_RETENTION_MS));
		this.#maxDeadLetterOverflowOwners = Math.max(
			1,
			Math.floor(options.maxDeadLetterOverflowOwners ?? MAX_DEAD_LETTER_OVERFLOW_OWNERS),
		);
	}

	/**
	 * Subscribe to live-job-set change events. Returns an unsubscribe function.
	 * Listener errors are isolated so one bad subscriber cannot break others.
	 */
	onChange(cb: () => void): () => void {
		this.#changeListeners.add(cb);
		return () => {
			this.#changeListeners.delete(cb);
		};
	}

	readonly #foldListeners = new Set<(event: JobFoldEvent) => void>();

	#notifyChange(): void {
		for (const cb of this.#changeListeners) {
			try {
				cb();
			} catch (error) {
				logger.warn("Async job change listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	assertAwaitedJobsSupported(ownerId: string | undefined): void {
		if (!this.#awaitedOwners.get(ownerId)?.canWake()) {
			throw new Error("This host cannot wake automatically for awaited jobs.");
		}
	}

	/** Bind hosts that can continue with results, either in a held or agent-initiated turn. */
	bindAwaitedJobs(ownerId: string | undefined, barrier: AwaitedJobs, canWake: () => boolean): () => void {
		if (this.#awaitedOwners.has(ownerId)) throw new Error("Awaited-job owner already bound");
		const binding = { barrier, canWake };
		this.#awaitedOwners.set(ownerId, binding);
		return () => {
			if (this.#awaitedOwners.get(ownerId) !== binding) return;
			this.#awaitedOwners.delete(ownerId);
			barrier.clear();
		};
	}

	register(
		type: "bash" | "task",
		label: string,
		run: (ctx: {
			jobId: string;
			signal: AbortSignal;
			reportProgress: (text: string, details?: Record<string, unknown>) => Promise<void>;
		}) => Promise<string | SubagentRunOutcome>,
		options?: AsyncJobRegisterOptions,
	): string {
		if (this.#disposed) {
			throw new Error("Async job manager is disposed");
		}
		const awaited = options?.await ? this.#awaitedOwners.get(options.ownerId) : undefined;
		if (options?.await) this.assertAwaitedJobsSupported(options.ownerId);
		if (options?.ownerId && this.#isOwnerSubagentShutdownFenced(options.ownerId)) {
			throw new OwnerSubagentShutdownError();
		}
		if (this.#registrationClosed) throw new Error("Async job manager is shutting down");
		const taskPathStore = type === "task" ? options?.taskPathStore : undefined;
		const ownerTranscriptFile = type === "task" ? this.#resolveTaskOwnerTranscript(options) : undefined;
		if (type === "task" && this.#isTaskAuthorityMoving(taskPathStore, ownerTranscriptFile)) {
			throw new Error("Session Task output paths are moving.");
		}
		if (type === "task" && this.#isTaskAuthorityRetired(taskPathStore, ownerTranscriptFile)) {
			throw new Error("Session Task output path has moved.");
		}
		this.#bindArtifactScope();
		const admissionToken = options?.admissionToken;
		if (admissionToken) {
			if (!this.#consumeAdmission(admissionToken)) throw new Error("Invalid or expired job admission token");
		} else if (!this.hasCapacity()) {
			throw new Error(
				`Background job limit reached (${this.#maxRunningJobs}). Wait for running jobs to finish or cancel one.`,
			);
		}

		this.#expireMonitorTombstones();
		const id = this.#resolveJobId(options?.id);
		this.#unclaimedEvictedOutputProofs.delete(id);
		const abortController = new AbortController();
		const startTime = Date.now();
		const completion = Promise.withResolvers<void>();

		const job: AsyncJob = {
			awaited: options?.await,
			id,
			generation: `job:${++this.#jobGenerationSeq}`,
			type,
			status: "running",
			startTime,
			label,
			abortController,
			promise: completion.promise,
			ownerId: options?.ownerId,
			metadata: options?.metadata,
		};
		Object.defineProperty(job, "promise", { writable: false, configurable: false });
		if (options?.lifecycle) this.#lifecycles.set(job, options.lifecycle);
		if (type === "task" && options?.metadata?.subagent?.id) {
			this.#rememberTaskOwnerTranscript(options.metadata.subagent.id, ownerTranscriptFile);
		}
		const execution: AsyncJobExecution = {
			job,
			artifactScope: this.#artifactScope,
			isProducerCurrent: options?.isProducerCurrent,
			taskPathStore,
			...(ownerTranscriptFile ? { ownerTranscriptFile } : {}),
			physicalCompletion: completion.promise,
			physicallySettled: false,
			pendingEvictionCleanup: false,
		};
		this.#executionsByJob.set(job, execution);
		this.#activeExecutions.add(execution);

		const reportProgress = async (text: string, details?: Record<string, unknown>): Promise<void> => {
			if (!options?.onProgress) return;
			try {
				await options.onProgress(text, details);
			} catch (error) {
				logger.warn("Async job progress callback failed", {
					jobId: id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		this.#jobs.set(id, job);
		awaited?.barrier.enroll(job);
		void (async () => {
			try {
				const result = await run({ jobId: id, signal: abortController.signal, reportProgress });
				const outcome: SubagentRunOutcome =
					typeof result === "string" ? { kind: "completed", text: result } : result;

				// failNow already published a terminal state AND enqueued its delivery
				// for this generation; re-running the terminal path here would publish
				// twice and deliver twice.
				if (this.#externallySettled.has(job.generation)) {
					this.#drainResumeQueue();
					return;
				}
				if (job.status === "cancelled") {
					job.resultText = outcome.kind === "paused" ? outcome.note : outcome.text;
					this.#markRecordTerminal(id, "cancelled", job.generation);
					this.#publishTerminal(job);
					this.#runLifecycle(job, "terminal");
					this.#scheduleEviction(job);
					this.#drainResumeQueue();
					// The run has now actually unwound: retire the owned tuple so a
					// later scope:"owned" abort of the same turn does not report
					// stopped/stopped_owned while this job is still executing
					// (review thread P1).
					this.#retireCancelledJobOwned(id, job.generation);
					return;
				}
				if (outcome.kind === "paused") {
					// Sole canonical writer of the running -> paused transition. No
					// delivery and no eviction scheduling: a paused subagent stays
					// listed and resumable from its retained resume context.
					job.status = "paused";
					this.#freezeEndTime(job);
					if (outcome.note) job.resultText = outcome.note;
					this.#markRecordPaused(id, job.generation);
					this.#notifyChange();
					this.#drainResumeQueue();
					return;
				}
				if (outcome.kind === "failed") {
					job.status = "failed";
					job.setupFailureSummary = outcome.setupFailureSummary;
					job.localErrorSummary = outcome.localErrorSummary;
					this.#freezeEndTime(job);
					job.errorText = outcome.text;
					this.#markRecordTerminal(id, "failed", job.generation);
					this.#publishTerminal(job);
					this.#enqueueDelivery(id, outcome.text);
					this.#runLifecycle(job, "terminal");
					this.#scheduleEviction(job);
					this.#drainResumeQueue();
					return;
				}

				job.status = "completed";
				this.#freezeEndTime(job);
				job.resultText = outcome.text;
				this.#markRecordTerminal(id, "completed", job.generation);
				this.#publishTerminal(job);
				this.#enqueueDelivery(id, outcome.text);
				this.#runLifecycle(job, "terminal");
				this.#scheduleEviction(job);
				this.#drainResumeQueue();
			} catch (error) {
				if (this.#externallySettled.has(job.generation)) {
					this.#drainResumeQueue();
					return;
				}
				if (job.status === "cancelled") {
					job.errorText = error instanceof Error ? error.message : String(error);
					this.#markRecordTerminal(id, "cancelled", job.generation);
					this.#publishTerminal(job);
					this.#runLifecycle(job, "terminal");
					this.#scheduleEviction(job);
					this.#drainResumeQueue();
					this.#retireCancelledJobOwned(id, job.generation);
					return;
				}
				const errorText = error instanceof Error ? error.message : String(error);
				job.status = "failed";
				this.#freezeEndTime(job);
				job.errorText = errorText;
				this.#markRecordTerminal(id, "failed", job.generation);
				this.#publishTerminal(job);
				this.#enqueueDelivery(id, errorText);
				this.#runLifecycle(job, "terminal");
				this.#scheduleEviction(job);
				this.#drainResumeQueue();
			}
		})()
			.finally(() => {
				this.#externallySettled.delete(job.generation);
				if (this.#jobs.get(id) === job) this.#settledJobs.add(job);
				this.#settleExecution(execution);
				if (!this.#disposed && !this.#registrationClosed) this.#drainResumeQueue();
			})
			.then(completion.resolve, completion.reject);

		this.#notifyChange();
		return id;
	}

	#settleExecution(execution: AsyncJobExecution): void {
		if (execution.physicallySettled) return;
		try {
			if (execution.pendingEvictionCleanup) this.#finishEvictionCleanup(execution.job);
		} finally {
			execution.physicallySettled = true;
			this.#activeExecutions.delete(execution);
		}
	}

	#finishEvictionCleanup(job: AsyncJob): void {
		this.#runLifecycle(job, "evict");
		this.#purgeTerminalSubagentStateForJob(job.id, job.generation);
	}

	#cancelExactExecution(execution: AsyncJobExecution): boolean {
		const job = execution.job;
		if (this.#jobs.get(job.id) !== job) return false;
		return this.cancel(job.id, job.ownerId ? { ownerId: job.ownerId } : undefined);
	}

	/**
	 * Cancel a single job by id. When `filter.ownerId` is set and does not
	 * match the job's owner, the call is treated as not-found (returns false)
	 * so cross-agent cancellation is rejected at the manager level.
	 */
	cancel(id: string, filter?: AsyncJobFilter): boolean {
		if (id.startsWith("queued:")) {
			// A queued resume (no real job yet): owned settlement cancels it by
			// removing the queued subagent record and publishing the terminal.
			// Preserve generation identity by checking that the requested sequence
			// matches the current record's queued sequence (review thread P2).
			const colon = id.lastIndexOf(":");
			const subagentId = colon > "queued:".length ? id.slice("queued:".length, colon) : undefined;
			if (!subagentId) return false;
			const seqStr = id.slice(colon + 1);
			// Validate that seqStr is exactly a positive integer without leading zeros (e.g., 1, 123, not 01, 1junk, 1.5)
			if (!/^[1-9][0-9]*$/.test(seqStr)) return false;
			const seq = parseInt(seqStr, 10);
			if (Number.isNaN(seq)) return false;
			const rec = this.getSubagentRecord(subagentId);
			if (rec?.status !== "queued" || rec.queued?.seq !== seq) return false;
			return this.cancelSubagent(subagentId, filter);
		}
		const job = this.#jobs.get(id);
		if (!job) return false;
		if (filter?.ownerId && job.ownerId !== filter.ownerId) return false;
		if (job.status === "paused") {
			// Paused jobs have no running promise to abort; transition directly.
			// The session file is kept, so the record stays resumable by id.
			job.status = "cancelled";
			this.#markRecordTerminal(id, "cancelled", job.generation);
			this.#freezeEndTime(job);
			this.#publishTerminal(job);
			this.#runLifecycle(job, "cancel");
			this.#scheduleEviction(job);
			this.#drainResumeQueue();
			// A PAUSED job's run has already unwound (it returned "paused"), so
			// its owned tuple is retired here; a RUNNING job's tuple is retired
			// from the settlement path once the run actually unwinds below.
			this.#retireCancelledJobOwned(id, job.generation);
			return true;
		}
		if (job.status !== "running") return false;
		job.status = "cancelled";
		this.#freezeEndTime(job);
		this.#markRecordTerminal(id, "cancelled", job.generation);
		this.#publishTerminal(job);
		this.#runLifecycle(job, "cancel");
		job.abortController.abort();
		this.#notifyChange();
		return true;
	}

	/**
	 * Freeze the wall-clock instant a job stopped running. Idempotent: the
	 * first stop (completed/failed/cancelled/paused) wins so elapsed-time
	 * renderers report a stable duration instead of counting against
	 * `Date.now()` forever. A resumed subagent registers a brand-new job with
	 * its own `startTime`, so a paused job's frozen `endTime` is never reused.
	 */
	#freezeEndTime(job: AsyncJob): void {
		job.endTime ??= Date.now();
	}

	#runLifecycle(job: AsyncJob, phase: "cancel" | "terminal" | "evict"): void {
		const lifecycle = this.#lifecycles.get(job);
		if (!lifecycle) return;
		const jobId = job.id;
		const fired = this.#lifecyclePhases.get(job) ?? new Set<"cancel" | "terminal" | "evict">();
		if (fired.has(phase)) return;
		fired.add(phase);
		this.#lifecyclePhases.set(job, fired);
		try {
			if (phase === "cancel") lifecycle.onCancel?.(job);
			else if (phase === "terminal") lifecycle.onTerminal?.(job);
			else lifecycle.onEvict?.(job);
		} catch (error) {
			logger.warn("Async job lifecycle cleanup failed", {
				jobId,
				phase,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#expireMonitorTombstones(): void {
		const now = Date.now();
		for (const [jobId, tombstone] of this.#monitorTombstones) {
			if (tombstone.expiresAt <= now) this.#monitorTombstones.delete(jobId);
		}
	}

	#recordMonitorTombstone(job: AsyncJob): void {
		const jobId = job.id;
		if (!job.metadata?.monitor) return;
		const lifecycle = this.#lifecycles.get(job);
		this.#monitorTombstones.set(jobId, {
			jobId,
			ownerId: job.ownerId,
			status: job.status,
			expiresAt: Date.now() + MONITOR_TOMBSTONE_TTL_MS,
			purge: () => lifecycle?.onTombstonePurge?.(job),
		});
	}

	getMonitorTombstone(jobId: string, filter?: AsyncJobFilter): MonitorTombstone | undefined {
		this.#expireMonitorTombstones();
		const tombstone = this.#monitorTombstones.get(jobId);
		if (!tombstone) return undefined;
		if (filter?.ownerId && tombstone.ownerId !== filter.ownerId) return undefined;
		return tombstone;
	}

	purgeMonitorTombstone(jobId: string, filter?: AsyncJobFilter): { found: boolean; status?: AsyncJob["status"] } {
		const tombstone = this.getMonitorTombstone(jobId, filter);
		if (!tombstone) return { found: false };
		this.#monitorTombstones.delete(jobId);
		try {
			tombstone.purge();
		} catch (error) {
			logger.warn("Monitor tombstone purge failed", {
				jobId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return { found: true, status: tombstone.status };
	}

	// ── Subagent control plane (pause / resume / steer support) ──────────

	#invalidateSubagentControlScope(rekey = false): void {
		// In-place adoption may already have admitted jobs for the successor
		// while MCP retirement was pending. Routing must not retire those jobs.
		if (!rekey || !this.#isArtifactOwnerCurrent?.()) this.#rotateArtifactScope();
		this.#subagentControlScope = `${this.#subagentControlIdentity}:scope:${++this.#subagentControlScopeSeq}`;
	}

	#touchSubagentControl(record: SubagentRecord): void {
		this.#subagentControlGenerations.set(record, `${this.#subagentControlIdentity}:${++this.#subagentControlSeq}`);
	}

	/** Captured once by a host facade; endpoint rebinds permanently invalidate it. */
	getSubagentControlScope(): string {
		return this.#subagentControlScope;
	}

	#bindArtifactScope(): void {
		// A transcript may already have changed while the endpoint is still waiting
		// for MCP retirement. Never mix registrations on the two sides of that gap.
		if (this.#isArtifactOwnerCurrent && !this.#isArtifactOwnerCurrent()) this.#rotateArtifactScope();
		this.#isArtifactOwnerCurrent ??= this.#captureArtifactOwner?.();
	}

	/** @internal Detached Task runs and their resume descriptors follow verified
	 * transcript rollback, not the permanently invalidated control handles. */
	captureTaskArtifactOwner(): () => boolean {
		this.#bindArtifactScope();
		const scope = this.#artifactScope;
		return () => !this.#disposed && this.#artifactScope === scope && this.#isArtifactOwnerCurrent?.() === true;
	}

	#rotateArtifactScope(): void {
		this.#artifactScope = Symbol("artifact-endpoint");
		this.#isArtifactOwnerCurrent = undefined;
	}

	/** @internal Restore output rights after a verified transcript rollback. Any
	 * control facade invalidated by rekeying stays retired. */
	captureArtifactScopeRollback(endpointId: string): ((rekeyed: boolean) => void) | undefined {
		// A first registration can arrive while the switch awaits transcript I/O.
		this.#bindArtifactScope();
		if (!this.#isArtifactOwnerCurrent?.()) return undefined;
		const scope = this.#artifactScope;
		const sequence = this.#subagentControlScopeSeq;
		return rekeyed => {
			if (
				!this.#registrationClosed &&
				!this.#disposed &&
				this.#subagentControlScopeSeq === sequence + (rekeyed ? 2 : 0) &&
				AsyncJobManager.forEndpoint(endpointId) === this
			) {
				// Rollback restores the same transcript under a new manager generation.
				this.#isArtifactOwnerCurrent = this.#captureArtifactOwner?.();
				this.#artifactScope = scope;
			}
		};
	}

	/** A pending delivery can outlive the endpoint that registered its job. */
	isCurrentEndpointJob(job: AsyncJob, receiver?: SessionManager | symbol): boolean {
		const execution = this.#executionsByJob.get(job);
		// A child inspecting its own job does not consume the parent's queue.
		// Its token proves the exact producer even after parent scope rotation.
		if (typeof receiver === "symbol" && execution?.isProducerCurrent) return execution.isProducerCurrent(receiver);
		return (
			execution?.artifactScope === this.#artifactScope &&
			(this.#isArtifactOwnerCurrent?.() ?? true) &&
			(execution.isProducerCurrent?.(receiver) ?? true)
		);
	}

	/**
	 * Whether output for `record` is still owned by the current endpoint. This is
	 * the consumer API for the job-less fallback path (e.g. `tools/subagent.ts`
	 * after a job expires): a live job is evaluated with `isCurrentEndpointJob`,
	 * while an evicted job evaluates the retained producer proof on the record
	 * instead of re-exposing `agent://` from sidecar existence alone. Consumers
	 * gate fallback `outputRef` as
	 * `verifiedOutputIds.has(record.subagentId) && manager.isRecordOutputCurrent(record, token)`.
	 */
	isRecordOutputCurrent(record: SubagentRecord, receiver?: SessionManager | symbol): boolean {
		const job = record.currentJobId ? this.#jobs.get(record.currentJobId) : undefined;
		if (job) {
			if (record.currentJobGeneration && job.generation !== record.currentJobGeneration) return false;
			return this.isCurrentEndpointJob(job, receiver);
		}
		const proof = record.outputOwnershipProof;
		if (!proof) return false;
		if (typeof receiver === "symbol" && proof.isProducerCurrent) return proof.isProducerCurrent(receiver);
		return (
			proof.artifactScope === this.#artifactScope &&
			(this.#isArtifactOwnerCurrent?.() ?? true) &&
			(proof.isProducerCurrent?.(receiver) ?? true)
		);
	}

	#retainOutputOwnershipForEvictedJob(job: AsyncJob, execution: AsyncJobExecution): void {
		const proof: SubagentOutputOwnershipProof = {
			artifactScope: execution.artifactScope,
			isProducerCurrent: execution.isProducerCurrent,
		};
		const record =
			this.#recordByJobId(job.id, job.generation) ??
			[...this.#subagentRecords.values()].find(
				record => record.currentJobId === job.id && record.currentJobGeneration === undefined,
			);
		if (record) {
			record.outputOwnershipProof = proof;
			return;
		}
		if (job.type !== "task") return;
		// A zero retention window can evict before the Task tool registers its
		// record; retain the proof for that record's registration instead of
		// falling back to sidecar existence.
		this.#unclaimedEvictedOutputProofs.set(job.id, { generation: job.generation, proof });
		while (this.#unclaimedEvictedOutputProofs.size > 256) {
			const oldest = this.#unclaimedEvictedOutputProofs.keys().next().value;
			if (oldest === undefined) break;
			this.#unclaimedEvictedOutputProofs.delete(oldest);
		}
	}

	#subagentControlFailure(
		subagentId: string,
		expected: SubagentControlExpectation,
	): SubagentControlErrorCode | undefined {
		if (this.#disposed || this.#registrationClosed) return "disposed";
		if (expected.scope !== this.#subagentControlScope) return "stale_generation";
		const record = this.#subagentRecords.get(subagentId);
		if (!record || record.ownerId !== expected.ownerId) return "not_found";
		if (
			this.#subagentRecords.get(subagentId) !== record ||
			this.#subagentControlGenerations.get(record) !== expected.generation ||
			expected.scope !== this.#subagentControlScope
		)
			return "stale_generation";
		if (this.#disposed || this.#registrationClosed) return "disposed";
		if (this.#subagentControlsInFlight.has(record)) return "control_in_progress";
		return undefined;
	}

	/** Scalar-only projection; no handles, descriptors, session files, or runner authority. */
	getSubagentControlSnapshot(ownerId: string, scope: string): SubagentControlSnapshot[] {
		if (this.#disposed || this.#registrationClosed) throw new SubagentControlError("disposed");
		if (scope !== this.#subagentControlScope) throw new SubagentControlError("stale_generation");
		const snapshots: SubagentControlSnapshot[] = [];
		for (const record of this.#subagentRecords.values()) {
			if (record.ownerId !== ownerId) continue;
			const descriptor = this.#descriptorForRecord(record);
			const job = record.currentJobId ? this.#jobs.get(record.currentJobId) : undefined;
			const exactJob = job?.ownerId === ownerId && job?.generation === record.currentJobGeneration;
			const available = !this.#subagentControlsInFlight.has(record);
			snapshots.push({
				id: record.subagentId,
				status: record.status,
				currentJobId: record.currentJobId,
				currentJobGeneration: record.currentJobGeneration,
				terminalGeneration: record.terminalGeneration,
				requestedModel: record.requestedModel,
				effectiveModel: record.effectiveModel,
				target: { id: record.subagentId, generation: this.#subagentControlGenerations.get(record)! },
				capabilities: {
					cancel:
						available &&
						(record.status === "paused" ||
							record.status === "queued" ||
							(record.status === "running" && exactJob && job?.status === "running")),
					pause:
						available &&
						record.status === "running" &&
						exactJob &&
						job?.status === "running" &&
						this.#liveHandles.has(record.subagentId),
					resume:
						available &&
						!this.#isTaskAuthorityMoving(record.taskPathStore, this.#recordTaskOwnerTranscript(record)) &&
						!this.#isTaskAuthorityRetired(record.taskPathStore, this.#recordTaskOwnerTranscript(record)) &&
						record.status !== "running" &&
						record.status !== "queued" &&
						!this.#isOwnerSubagentShutdownFenced(ownerId) &&
						hasRetainedResumeContext({
							resumable: record.resumable,
							sessionFile: record.sessionFile,
							descriptor,
						}) &&
						this.#resolveOwnedResumeRunner(record, descriptor) !== undefined,
				},
			});
		}
		return snapshots;
	}

	/** Owner is host-captured. The final CAS is performed inside the canonical lifecycle operation. */
	controlOwnedSubagent(
		ownerId: string,
		scope: string,
		target: SubagentControlTarget,
		action: "cancel" | "pause" | "resume",
		message?: string,
	): SubagentControlResult {
		const { id, generation } = target;
		const expected = { ownerId, scope, generation };
		const reason = this.#subagentControlFailure(id, expected);
		if (reason) return { ok: false, reason };
		if (action === "pause") return this.pauseSubagent(id, { ownerId }, expected);
		if (action === "resume") return this.resumeSubagent(id, { ownerId }, message, undefined, expected);
		const record = this.#subagentRecords.get(id)!;
		if (this.#isTerminalSubagentStatus(record.status)) return { ok: false, reason: "already_terminal" };
		if (!this.cancelSubagent(id, { ownerId }, expected)) {
			return { ok: false, reason: this.#subagentControlFailure(id, expected) ?? "no_live_job" };
		}
		return { ok: true, status: "cancelled" };
	}

	/** Register or replace the canonical record for a subagent. */
	registerSubagentRecord(record: SubagentRecord): void {
		const ownerTranscriptFile = this.#recordTaskOwnerTranscript(record);
		if (this.#isTaskAuthorityMoving(record.taskPathStore, ownerTranscriptFile)) {
			throw new Error("Session Task output paths are moving.");
		}
		if (this.#isTaskAuthorityRetired(record.taskPathStore, ownerTranscriptFile)) {
			throw new Error("Session Task output path has moved.");
		}
		const previous = this.#subagentRecords.get(record.subagentId);
		if (previous && previous !== record) {
			this.#liveHandles.delete(record.subagentId);
			this.#subagentProgress.delete(record.subagentId);
		}
		const currentJob = record.currentJobId ? this.#jobs.get(record.currentJobId) : undefined;
		if (currentJob && record.currentJobGeneration === undefined) record.currentJobGeneration = currentJob.generation;
		if (!currentJob && record.currentJobId) {
			const pending = this.#unclaimedEvictedOutputProofs.get(record.currentJobId);
			if (
				pending &&
				(record.currentJobGeneration === undefined || record.currentJobGeneration === pending.generation)
			) {
				record.outputOwnershipProof = pending.proof;
				this.#unclaimedEvictedOutputProofs.delete(record.currentJobId);
			}
		}
		this.#touchSubagentControl(record);
		this.#subagentRecords.set(record.subagentId, record);
		this.#notifyChange();
		// Drain stale entries in case this replacement invalidated queued resumes
		// for the previous owner/generation. Stale-entry retirement is independent
		// of capacity, so it happens immediately, not waiting for a free slot.
		this.#drainResumeQueue();
	}

	/**
	 * Patch model/runtime metadata onto an existing subagent record (best-effort; no-op if
	 * unknown). Every field is optional and omitting one preserves its current value, so a
	 * narrow patch like `{ fastMode: true }` cannot erase model identity recorded earlier.
	 * A field therefore cannot be cleared back to `undefined` through this method.
	 */
	updateSubagentModel(
		subagentId: string,
		model: {
			requestedModel?: string;
			effectiveModel?: string;
			modelFellBack?: boolean;
			modelFallbackReason?: string;
			fastMode?: boolean;
		},
	): void {
		const record = this.#subagentRecords.get(subagentId);
		if (!record) return;
		record.requestedModel = model.requestedModel ?? record.requestedModel;
		record.effectiveModel = model.effectiveModel ?? record.effectiveModel;
		record.modelFellBack = model.modelFellBack ?? record.modelFellBack;
		record.modelFallbackReason = model.modelFallbackReason ?? record.modelFallbackReason;
		record.fastMode = model.fastMode ?? record.fastMode;
	}

	#recordFromResumeDescriptor(subagentId: string, filter?: AsyncJobFilter): SubagentRecord | undefined {
		const descriptor = this.getResumeDescriptor(subagentId, filter);
		if (!descriptor) return undefined;
		const sessionFile = sessionFileFromResumeDescriptorData(descriptor.data);
		const record: SubagentRecord = {
			subagentId: descriptor.subagentId,
			ownerId: descriptor.ownerId,
			currentJobId: null,
			historicalJobIds: [],
			status: "completed",
			sessionFile,
			...(descriptor.taskPathStore ? { taskPathStore: descriptor.taskPathStore } : {}),
			// The synthesized record copies this descriptor's owner, so the
			// descriptor is owner-compatible with the record by construction.
			resumable: hasRetainedResumeContext({ resumable: true, sessionFile, descriptor }),
		};
		const ownerTranscriptFile = this.#resumeDescriptorOwnerTranscript(descriptor);
		if (ownerTranscriptFile) this.#subagentOwnerTranscripts.set(record, ownerTranscriptFile);
		this.#touchSubagentControl(record);
		this.#subagentRecords.set(record.subagentId, record);
		return record;
	}

	getSubagentRecord(subagentId: string, filter?: AsyncJobFilter): SubagentRecord | undefined {
		const trimmed = subagentId.trim();
		const rec = this.#subagentRecords.get(trimmed);
		if (rec) {
			if (filter?.ownerId && rec.ownerId !== filter.ownerId) return undefined;
			return rec;
		}
		return this.#recordFromResumeDescriptor(trimmed, filter);
	}

	getSubagentRecords(filter?: AsyncJobFilter): SubagentRecord[] {
		const ownerId = filter?.ownerId;
		const out: SubagentRecord[] = [];
		for (const rec of this.#subagentRecords.values()) {
			if (ownerId && rec.ownerId !== ownerId) continue;
			out.push(rec);
		}
		return out;
	}

	registerLiveHandle(subagentId: string, handle: SubagentLiveHandle): void {
		this.#liveHandles.set(subagentId, handle);
		const record = this.#subagentRecords.get(subagentId);
		if (record) this.#touchSubagentControl(record);
		this.#notifyChange();
	}

	getLiveHandle(subagentId: string): SubagentLiveHandle | undefined {
		return this.#liveHandles.get(subagentId);
	}

	removeLiveHandle(subagentId: string): void {
		if (!this.#liveHandles.delete(subagentId)) return;
		const record = this.#subagentRecords.get(subagentId);
		if (record) this.#touchSubagentControl(record);
		this.#notifyChange();
	}

	/**
	 * Retain the latest live `AgentProgress` for a subagent (deep-cloned so later
	 * mutation of the live object cannot corrupt retained state). Read by the
	 * `subagent` await panel; cleared on terminal/cancel/purge/dispose.
	 *
	 * Ignored for ids without a canonical `SubagentRecord` (e.g. foreground/inline
	 * task runs that share the executor path) so the map only holds detached
	 * subagent progress and never accumulates untracked foreground task state.
	 */
	recordSubagentProgress(subagentId: string, progress: AgentProgress): void {
		if (!this.#subagentRecords.has(subagentId)) return;
		this.#subagentProgress.set(subagentId, structuredClone(progress));
	}

	getSubagentProgress(subagentId: string): AgentProgress | undefined {
		return this.#subagentProgress.get(subagentId);
	}

	/**
	 * True only when a live, in-session progress producer exists for this id: a
	 * canonical registered record with a live handle or an in-memory running job.
	 * False for `SubagentTool` backward-compat job synthesis and resumed-from-disk
	 * records, which have no live producer to stream from.
	 */
	hasLiveSubagent(subagentId: string, filter?: AsyncJobFilter): boolean {
		const rec = this.getSubagentRecord(subagentId, filter);
		if (!rec) return false;
		if (this.#liveHandles.has(rec.subagentId)) return true;
		const job = rec.currentJobId ? this.#jobs.get(rec.currentJobId) : undefined;
		return job?.status === "running";
	}

	/** Install the TaskTool-owned resume runner. Returns the new job id, or undefined on failure. */
	setResumeRunner(runner: ResumeRunner): void {
		this.#resumeRunner = runner;
	}

	registerResumeDescriptor(descriptor: ResumeDescriptor, runner?: ResumeRunner): void {
		const ownerTranscriptFile = this.#resumeDescriptorOwnerTranscript(descriptor);
		if (this.#isTaskAuthorityMoving(descriptor.taskPathStore, ownerTranscriptFile)) {
			throw new Error("Session Task output paths are moving.");
		}
		if (this.#isTaskAuthorityRetired(descriptor.taskPathStore, ownerTranscriptFile)) {
			throw new Error("Session Task output path has moved.");
		}
		if (ownerTranscriptFile) {
			this.#resumeDescriptorOwnerTranscripts.set(descriptor, ownerTranscriptFile);
		}
		this.#resumeDescriptors.set(descriptor.subagentId, descriptor);
		if (runner) {
			this.#descriptorResumeRunners.set(descriptor.subagentId, runner);
			this.#descriptorResumeRunnerDescriptors.set(descriptor.subagentId, descriptor);
		}
		const record = this.#subagentRecords.get(descriptor.subagentId);
		if (record) this.#touchSubagentControl(record);
		this.#notifyChange();
	}

	/**
	 * Resolve a descriptor only when `ownerId` matches the record by strict
	 * equality. Two undefined owners match; a distinguishably foreign descriptor
	 * is treated as absent for eligibility, runner selection, and execution.
	 */
	#descriptorForRecord(rec: SubagentRecord): ResumeDescriptor | undefined {
		const descriptor = this.#resumeDescriptors.get(rec.subagentId);
		return descriptor !== undefined && descriptor.ownerId === rec.ownerId ? descriptor : undefined;
	}

	/**
	 * Resolve the resume runner for a record and its already owner-compatible
	 * descriptor. Per-descriptor authority is unavailable when the descriptor is foreign.
	 */
	#resolveResumeRunner(rec: SubagentRecord, descriptor: ResumeDescriptor | undefined): ResumeRunner | undefined {
		return (
			(descriptor !== undefined ? this.#descriptorResumeRunners.get(rec.subagentId) : undefined) ??
			this.#resumeRunner
		);
	}

	/** SDK controls may never borrow the process-global or a prior descriptor's runner. */
	#resolveOwnedResumeRunner(rec: SubagentRecord, descriptor: ResumeDescriptor | undefined): ResumeRunner | undefined {
		if (!descriptor || this.#descriptorResumeRunnerDescriptors.get(rec.subagentId) !== descriptor) return undefined;
		return this.#descriptorResumeRunners.get(rec.subagentId);
	}

	getResumeDescriptor(subagentId: string, filter?: AsyncJobFilter): ResumeDescriptor | undefined {
		const descriptor = this.#resumeDescriptors.get(subagentId.trim());
		if (!descriptor) return undefined;
		if (filter?.ownerId && descriptor.ownerId !== filter.ownerId) return undefined;
		return descriptor;
	}

	#isOwnerSubagentShutdownFenced(ownerId: string | undefined): boolean {
		return ownerId !== undefined && this.#ownerSubagentShutdownLeases.has(ownerId);
	}

	#isTerminalSubagentStatus(status: SubagentLifecycle): boolean {
		return status === "completed" || status === "failed" || status === "cancelled";
	}

	beginOwnerSubagentShutdown(ownerId: string): OwnerSubagentShutdownLease | undefined {
		if (!ownerId || this.#ownerSubagentShutdownLeases.has(ownerId)) return undefined;
		const targets = new Map<string, OwnerSubagentShutdownTarget>();
		const backingExecutions = new Map<string, Set<AsyncJobExecution>>();
		const records = new Map<string, OwnerSubagentShutdownRecordCapture>();
		const findExecution = (jobId: string, generation?: string): AsyncJobExecution | undefined => {
			if (generation === undefined) return undefined;
			const job = this.#jobs.get(jobId);
			if (job?.generation === generation) {
				return this.#executionsByJob.get(job);
			}
			for (const execution of this.#activeExecutions) {
				if (execution.job.id === jobId && execution.job.generation === generation) return execution;
			}
			return undefined;
		};
		const addBackingExecution = (subagentId: string, execution: AsyncJobExecution | undefined): void => {
			if (!execution || execution.job.ownerId !== ownerId) return;
			const executions = backingExecutions.get(subagentId) ?? new Set<AsyncJobExecution>();
			executions.add(execution);
			backingExecutions.set(subagentId, executions);
		};
		for (const record of this.#subagentRecords.values()) {
			if (record.ownerId !== ownerId) continue;
			const backingExecution =
				record.currentJobId && record.currentJobGeneration
					? findExecution(record.currentJobId, record.currentJobGeneration)
					: undefined;
			records.set(record.subagentId, {
				record,
				currentJobId: record.currentJobId,
				currentJobGeneration: record.currentJobGeneration,
				queuedSeq: record.status === "queued" ? record.queued?.seq : undefined,
			});
			if (this.#isTerminalSubagentStatus(record.status) && backingExecution?.physicallySettled !== false) continue;
			targets.set(record.subagentId, {
				subagentId: record.subagentId,
				jobId: record.status === "queued" ? null : record.currentJobId,
				source: "record",
			});
			addBackingExecution(record.subagentId, backingExecution);
		}
		const candidateJobs = new Set<AsyncJob>(this.#jobs.values());
		for (const execution of this.#activeExecutions) candidateJobs.add(execution.job);
		for (const job of candidateJobs) {
			const subagentId = job.metadata?.subagent?.id;
			const execution = this.#executionsByJob.get(job);
			const physicallyActive = execution !== undefined && !execution.physicallySettled;
			if (
				job.ownerId !== ownerId ||
				!subagentId ||
				(!physicallyActive && job.status !== "running" && job.status !== "paused" && job.status !== "cancelled")
			) {
				continue;
			}
			if (job.status === "cancelled" && execution?.physicallySettled && !this.#subagentRecords.has(subagentId))
				continue;
			if (!targets.has(subagentId)) {
				targets.set(subagentId, { subagentId, jobId: job.id, source: "metadata_job" });
			}
			addBackingExecution(subagentId, execution);
		}
		const lease: OwnerSubagentShutdownLease = {
			ownerId,
			id: `owner_shutdown_${++this.#ownerSubagentShutdownSeq}`,
			targets: Array.from(targets.values()),
		};
		this.#ownerSubagentShutdownLeases.set(ownerId, {
			lease,
			backingExecutions: new Map<string, readonly AsyncJobExecution[]>(
				Array.from(backingExecutions, ([subagentId, executions]): [string, readonly AsyncJobExecution[]] => [
					subagentId,
					Array.from(executions),
				]),
			),
			records,
			phase: "active",
		});
		return lease;
	}

	runOwnerProducerCleanups(filter?: AsyncJobFilter): void {
		this.#runOwnerProducerCleanups(filter, false);
	}

	runOwnerProducerCleanupsStrict(filter?: AsyncJobFilter): void {
		this.#runOwnerProducerCleanups(filter, true);
	}

	#runOwnerProducerCleanups(filter: AsyncJobFilter | undefined, strict: boolean): void {
		const ownerId = filter?.ownerId;
		const targets: Array<[string, Set<() => void>]> = [];
		if (ownerId) {
			const bag = this.#ownerCleanups.get(ownerId);
			if (bag) targets.push([ownerId, bag]);
		} else {
			for (const entry of this.#ownerCleanups.entries()) targets.push(entry);
		}
		const errors: unknown[] = [];
		for (const [id, bag] of targets) {
			const callbacks = Array.from(bag);
			bag.clear();
			this.#ownerCleanups.delete(id);
			for (const cleanup of callbacks) {
				try {
					cleanup();
				} catch (error) {
					errors.push(error);
					if (strict) {
						let retryBag = this.#ownerCleanups.get(id);
						if (!retryBag) {
							retryBag = new Set();
							this.#ownerCleanups.set(id, retryBag);
						}
						retryBag.add(cleanup);
					}
					logger.warn("Async job owner cleanup failed", {
						ownerId: id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		if (strict && errors.length > 0) throw new AggregateError(errors, "Async job owner cleanup failed");
	}

	async cancelAndProveOwnerSubagents(
		lease: OwnerSubagentShutdownLease,
		options?: { timeoutMs?: number },
	): Promise<OwnerSubagentShutdownProof> {
		const state = this.#ownerSubagentShutdownLeases.get(lease.ownerId);
		if (!state || state.lease.id !== lease.id) {
			return this.#ownerSubagentShutdownProof(
				lease,
				"lease_lost",
				lease.targets.map(target => target.subagentId),
			);
		}
		if (state.phase === "proved" && state.proof?.confirmed) return state.proof;
		state.phase = "proving";
		const promises = new Set<Promise<void>>();
		for (const target of lease.targets) {
			const executions = state.backingExecutions.get(target.subagentId) ?? [];
			const capture = state.records.get(target.subagentId);
			const record = capture?.record;
			const preserveQueuedRecord =
				target.source === "record" &&
				target.jobId === null &&
				capture !== undefined &&
				record !== undefined &&
				this.#subagentRecords.get(target.subagentId) === record &&
				record.ownerId === lease.ownerId &&
				record.currentJobId === capture.currentJobId &&
				record.currentJobGeneration === capture.currentJobGeneration &&
				record.status === "queued" &&
				record.queued?.seq === capture.queuedSeq;
			for (const execution of executions) {
				if (!preserveQueuedRecord) this.#cancelExactExecution(execution);
				promises.add(execution.physicalCompletion);
			}
			if (target.source !== "record" || executions.length > 0) continue;
			if (!capture || !record || this.#subagentRecords.get(target.subagentId) !== record) continue;
			if (record.status === "paused") {
				const row = record.currentJobId ? this.#jobs.get(record.currentJobId) : undefined;
				if (row && row.generation === capture.currentJobGeneration) continue;
				this.#touchSubagentControl(record);
				record.status = "cancelled";
				this.#liveHandles.delete(record.subagentId);
				this.#subagentProgress.delete(record.subagentId);
				this.#notifyChange();
			}
		}
		const timeoutMs = Math.max(0, options?.timeoutMs ?? OWNER_SUBAGENT_SHUTDOWN_TIMEOUT_MS);
		let deadlineExceeded = false;
		await Promise.race([
			Promise.allSettled([...promises]),
			Bun.sleep(timeoutMs).then(() => {
				deadlineExceeded = true;
			}),
		]);
		const current = this.#ownerSubagentShutdownLeases.get(lease.ownerId);
		if (!current || current.lease.id !== lease.id || current.phase !== "proving") {
			return this.#ownerSubagentShutdownProof(
				lease,
				"lease_lost",
				lease.targets.map(target => target.subagentId),
			);
		}
		const unresolvedIds = lease.targets
			.filter(target => !this.#hasTerminalShutdownEvidence(target, lease.ownerId, current))
			.map(target => target.subagentId);
		const reason =
			unresolvedIds.length === 0
				? "confirmed"
				: deadlineExceeded
					? "deadline_exceeded"
					: "missing_terminal_evidence";
		const proof = this.#ownerSubagentShutdownProof(lease, reason, unresolvedIds);
		current.phase = "proved";
		current.proof = proof;
		return proof;
	}

	#hasTerminalShutdownEvidence(
		target: OwnerSubagentShutdownTarget,
		ownerId: string,
		state: OwnerSubagentShutdownLeaseState,
	): boolean {
		const capture = state.records.get(target.subagentId);
		const record = capture?.record;
		const physicallySettled = (state.backingExecutions.get(target.subagentId) ?? []).every(
			execution => execution.job.ownerId === ownerId && execution.physicallySettled,
		);
		if (!capture || !record) return false;

		// A queued record is terminal only for the captured owner record and generation:
		// the lease fence keeps it queued until release or commit, and it must not be
		// cancelled merely to collect shutdown evidence.
		if (
			target.source === "record" &&
			target.jobId === null &&
			this.#subagentRecords.get(target.subagentId) === record &&
			record.ownerId === ownerId &&
			record.currentJobId === capture.currentJobId &&
			record.currentJobGeneration === capture.currentJobGeneration &&
			record.status === "queued" &&
			record.queued?.seq === capture.queuedSeq
		) {
			return physicallySettled;
		}

		if (
			this.#subagentRecords.get(target.subagentId) !== record ||
			record.ownerId !== ownerId ||
			!this.#isTerminalSubagentStatus(record.status)
		) {
			return false;
		}
		if (capture.queuedSeq !== undefined) {
			const queuedGeneration = `queued:${target.subagentId}:${capture.queuedSeq}`;
			if (
				record.status !== "cancelled" ||
				record.terminalQueuedSeq !== capture.queuedSeq ||
				record.terminalGeneration !== queuedGeneration
			) {
				return false;
			}
		} else if (
			record.currentJobId !== capture.currentJobId ||
			record.currentJobGeneration !== capture.currentJobGeneration
		) {
			return false;
		}
		return physicallySettled;
	}

	#ownerSubagentShutdownProof(
		lease: OwnerSubagentShutdownLease,
		reason: OwnerSubagentShutdownProof["reason"],
		unresolvedIds: readonly string[],
	): OwnerSubagentShutdownProof {
		const unresolved = new Set(unresolvedIds);
		return {
			ownerId: lease.ownerId,
			leaseId: lease.id,
			confirmed: reason === "confirmed",
			reason,
			targets: lease.targets,
			terminalIds: lease.targets
				.filter(target => !unresolved.has(target.subagentId))
				.map(target => target.subagentId),
			unresolvedIds: [...unresolvedIds],
		};
	}

	finishOwnerSubagentShutdown(
		lease: OwnerSubagentShutdownLease,
		outcome: "commit" | "release",
		options?: { drainResumeQueue?: boolean },
	): void {
		const state = this.#ownerSubagentShutdownLeases.get(lease.ownerId);
		if (!state || state.lease.id !== lease.id) return;
		if (outcome === "commit" && state.proof?.confirmed) {
			const pendingJobIds = this.getDeliveryState({ ownerId: lease.ownerId }).pendingJobIds;
			this.acknowledgeDeliveries(pendingJobIds);
			this.#purgeOwnerSubagentState(lease.ownerId);
		}
		this.#ownerSubagentShutdownLeases.delete(lease.ownerId);
		if (outcome === "release") {
			if (options?.drainResumeQueue && !this.#disposed && !this.#registrationClosed) this.#drainResumeQueue();
			this.#ensureDeliveryLoop();
		}
	}

	#recordByJobId(jobId: string, expectedGeneration?: string): SubagentRecord | undefined {
		for (const rec of this.#subagentRecords.values()) {
			if (rec.currentJobId !== jobId) continue;
			if (expectedGeneration !== undefined && rec.currentJobGeneration !== expectedGeneration) continue;
			return rec;
		}
		return undefined;
	}

	#markRecordPaused(jobId: string, generation?: string): void {
		const rec = this.#recordByJobId(jobId, generation);
		if (rec) {
			this.#touchSubagentControl(rec);
			rec.status = "paused";
			this.#liveHandles.delete(rec.subagentId);
			this.#subagentProgress.delete(rec.subagentId);
		}
	}

	#purgeTerminalSubagentStateForJob(jobId: string, generation?: string): void {
		const rec = this.#recordByJobId(jobId, generation);
		if (!rec) return;
		if (rec.status === "paused" || rec.status === "queued") return;
		this.#liveHandles.delete(rec.subagentId);
		this.#subagentProgress.delete(rec.subagentId);
	}

	#markRecordTerminal(jobId: string, status: "completed" | "failed" | "cancelled", generation?: string): void {
		const rec = this.#recordByJobId(jobId, generation);
		if (!rec) return;
		this.#touchSubagentControl(rec);
		rec.status = status;
		this.#liveHandles.delete(rec.subagentId);
		this.#subagentProgress.delete(rec.subagentId);
	}

	/** Request a graceful safe-boundary pause of a running subagent. */
	pauseSubagent(
		subagentId: string,
		filter?: AsyncJobFilter,
		expected?: SubagentControlExpectation,
	): SubagentControlResult {
		if (this.#registrationClosed) return { ok: false, reason: "owner_shutdown_in_progress" };
		if (expected) {
			const reason = this.#subagentControlFailure(subagentId, expected);
			if (reason) return { ok: false, reason };
		}
		const rec = this.getSubagentRecord(subagentId, filter);
		if (!rec) return { ok: false, reason: "not_found" };
		if (rec.status !== "running") return { ok: false, status: rec.status, reason: "not_running" };
		const handle = this.#liveHandles.get(rec.subagentId);
		if (!handle) return { ok: false, status: rec.status, reason: "no_live_handle" };
		const requestPause = handle.requestPause;
		if (expected) {
			const job = rec.currentJobId ? this.#jobs.get(rec.currentJobId) : undefined;
			const reason = this.#subagentControlFailure(subagentId, expected);
			if (reason) return { ok: false, reason };
			if (
				!job ||
				job.generation !== rec.currentJobGeneration ||
				job.ownerId !== expected.ownerId ||
				job.status !== "running"
			) {
				return { ok: false, reason: "no_live_job" };
			}
		}
		this.#touchSubagentControl(rec);
		if (expected) this.#subagentControlsInFlight.add(rec);
		try {
			requestPause.call(handle);
		} finally {
			if (expected) this.#subagentControlsInFlight.delete(rec);
			this.#notifyChange();
		}
		return { ok: true, status: rec.status };
	}

	/**
	 * Resume a non-running subagent from retained context: an owner-compatible
	 * descriptor or a legacy session file. Workflow routing keeps `not_found`,
	 * `context_unavailable`, `no_runner`, and `resume_failed` distinct.
	 */
	resumeSubagent(
		subagentId: string,
		filter?: AsyncJobFilter,
		message?: string,
		resumeToolCallId?: string,
		expected?: SubagentControlExpectation,
	): SubagentControlResult {
		if (this.#registrationClosed) return { ok: false, reason: "owner_shutdown_in_progress" };
		if (expected) {
			const reason = this.#subagentControlFailure(subagentId, expected);
			if (reason) return { ok: false, reason };
		}
		const rec = this.getSubagentRecord(subagentId, filter);
		if (!rec) return { ok: false, reason: "not_found" };
		if (this.#isTaskAuthorityMoving(rec.taskPathStore, this.#recordTaskOwnerTranscript(rec)))
			return { ok: false, reason: "resume_failed" };
		if (this.#isTaskAuthorityRetired(rec.taskPathStore, this.#recordTaskOwnerTranscript(rec)))
			return { ok: false, reason: "context_unavailable" };
		if (this.#isOwnerSubagentShutdownFenced(rec.ownerId)) {
			return { ok: false, status: rec.status, reason: "owner_shutdown_in_progress" };
		}
		if (rec.status === "running") return { ok: false, status: "running", reason: "already_running" };
		if (rec.status === "queued") {
			if (expected) return { ok: false, status: "queued", reason: "already_queued" };
			if (message !== undefined && rec.queued) {
				this.#touchSubagentControl(rec);
				rec.queued.message = message;
				const queued = this.#resumeQueue.find(
					entry =>
						entry.subagentId === rec.subagentId && entry.ownerId === rec.ownerId && entry.seq === rec.queued?.seq,
				);
				if (queued) {
					queued.message = message;
					if (queued.controlExpectation)
						queued.controlExpectation.generation = this.#subagentControlGenerations.get(rec)!;
				}
				this.#notifyChange();
				return { ok: true, queued: true, status: "queued" };
			}
			return { ok: false, status: "queued", reason: "already_queued" };
		}
		const descriptor = this.#descriptorForRecord(rec);
		if (!hasRetainedResumeContext({ resumable: rec.resumable, sessionFile: rec.sessionFile, descriptor })) {
			return { ok: false, reason: "context_unavailable" };
		}
		const runner = expected
			? this.#resolveOwnedResumeRunner(rec, descriptor)
			: this.#resolveResumeRunner(rec, descriptor);
		if (!runner) return { ok: false, reason: "no_runner" };
		const shouldQueue = this.getRunningJobs().length >= this.#maxRunningJobs;
		if (expected) {
			const reason = this.#subagentControlFailure(subagentId, expected);
			if (reason) return { ok: false, reason };
		}
		if (shouldQueue) {
			const seq = ++this.#resumeSeq;
			this.#touchSubagentControl(rec);
			rec.terminalQueuedSeq = undefined;
			rec.status = "queued";
			// Resolve the admission endpoint before queueing: when the manager is
			// rekeyed before the queue is drained or the subagent is cancelled, we
			// need the original endpoint to unregister the queued registration.
			let admissionEndpointId: string | undefined;
			let ownedRegistrationEndpointId: string | undefined;
			if (resumeToolCallId) {
				const managerEndpointId = AsyncJobManager.endpointIdOf(this);
				const lineage = resolveToolLineage(resumeToolCallId, managerEndpointId);
				if (lineage) {
					admissionEndpointId = lineage.endpointId ?? managerEndpointId;
					ownedRegistrationEndpointId = managerEndpointId ?? lineage.endpointId;
				}
			}
			rec.queued = {
				ownerId: rec.ownerId,
				seq,
				message,
				...(resumeToolCallId ? { resumeToolCallId } : {}),
				...(admissionEndpointId ? { admissionEndpointId } : {}),
				...(ownedRegistrationEndpointId ? { ownedRegistrationEndpointId } : {}),
				createdAt: Date.now(),
			};
			this.#resumeQueue.push({
				...(expected
					? { controlExpectation: { ...expected, generation: this.#subagentControlGenerations.get(rec)! } }
					: {}),
				subagentId: rec.subagentId,
				ownerId: rec.ownerId,
				seq,
				message,
				...(resumeToolCallId ? { resumeToolCallId } : {}),
				...(admissionEndpointId ? { admissionEndpointId } : {}),
				...(ownedRegistrationEndpointId ? { ownedRegistrationEndpointId } : {}),
				createdAt: rec.queued.createdAt,
			});
			// Register the QUEUED generation as owned work of the resume request's
			// turn: no real job exists until #startResume drains it, so without a
			// registration a scope:"owned" abort of the requesting turn would see
			// an empty causal set, report stopped_owned, and then the queue would
			// drain and launch the resumed subagent anyway (review thread P1).
			if (resumeToolCallId) {
				const lineage = resolveToolLineage(resumeToolCallId, AsyncJobManager.endpointIdOf(this));
				if (lineage) {
					const queuedGeneration = `queued:${rec.subagentId}:${seq}`;
					registerOwnedRegistration({
						...(ownedRegistrationEndpointId ? { endpointId: ownedRegistrationEndpointId } : {}),
						lineageIdHash: lineage.lineageIdHash,
						promptAttemptEpoch: lineage.promptAttemptEpoch,
						endpointGeneration: lineage.endpointGeneration,
						jobId: queuedGeneration,
						jobGeneration: queuedGeneration,
						...(lineage.goalId !== undefined ? { goalId: lineage.goalId } : {}),
						...(lineage.goalSource !== undefined ? { goalSource: lineage.goalSource } : {}),
						...(lineage.goalRunId !== undefined ? { goalRunId: lineage.goalRunId } : {}),
					});
				}
			}
			this.#notifyChange();
			return { ok: true, queued: true, status: "queued" };
		}
		return this.#startResume(rec, message, descriptor, resumeToolCallId, undefined, undefined, expected);
	}

	/** Retire the owned registration of a job that settles WITHOUT a delivery
	 *  (explicit cancellation): the cancelled-job completion path deliberately
	 *  enqueues no delivery, so the tuple would otherwise persist until
	 *  eviction — an owned abort of the same turn then reports owned_unsettled
	 *  with no work remaining, and repeated cancellations exhaust the bounded
	 *  ownership registries (review thread P2). */
	#retireCancelledJobOwned(jobId: string, jobGeneration: string): void {
		const job = this.#jobs.get(jobId);
		if (
			job?.awaited &&
			job.generation === jobGeneration &&
			this.#awaitedOwners.get(job.ownerId)?.barrier.hasJobId(jobId) &&
			!this.#isDeliveryAcknowledged(jobId, jobGeneration)
		)
			return;
		const registration = lookupOwnedRegistration(jobId, jobGeneration, AsyncJobManager.endpointIdOf(this));
		if (registration) unregisterOwnedRegistration(registration);
	}

	#migrateQueuedResumeRegistrations(predecessorEndpointId: string, successorEndpointId: string): void {
		// Keep the admission endpoint for exact lineage lookup, but migrate each
		// queued ownership tuple with the manager so cleanup and resumed-job
		// ownership use the successor endpoint.

		// Iterate through both the resume queue and subagent records to migrate all
		// entries whose owned registration is still at the predecessor endpoint.
		const processedSeqs = new Set<number>();

		// First pass: migrate queue entries
		for (const queueEntry of this.#resumeQueue) {
			const queuedEndpointId =
				queueEntry.ownedRegistrationEndpointId ?? queueEntry.admissionEndpointId ?? predecessorEndpointId;
			if (queuedEndpointId === predecessorEndpointId) {
				processedSeqs.add(queueEntry.seq);

				// Migrate the owned registration from E1 to E2
				const queuedGeneration = `queued:${queueEntry.subagentId}:${queueEntry.seq}`;
				const oldReg = lookupOwnedRegistration(queuedGeneration, queuedGeneration, queuedEndpointId);
				if (oldReg) {
					unregisterOwnedRegistration(oldReg);
					registerOwnedRegistration({
						endpointId: successorEndpointId,
						lineageIdHash: oldReg.lineageIdHash,
						promptAttemptEpoch: oldReg.promptAttemptEpoch,
						endpointGeneration: oldReg.endpointGeneration,
						jobId: queuedGeneration,
						jobGeneration: queuedGeneration,
						...(oldReg.goalId !== undefined ? { goalId: oldReg.goalId } : {}),
						...(oldReg.goalSource !== undefined ? { goalSource: oldReg.goalSource } : {}),
						...(oldReg.goalRunId !== undefined ? { goalRunId: oldReg.goalRunId } : {}),
					});
				}
				queueEntry.ownedRegistrationEndpointId = successorEndpointId;
				const rec = this.#subagentRecords.get(queueEntry.subagentId);
				if (rec?.queued?.seq === queueEntry.seq) rec.queued.ownedRegistrationEndpointId = successorEndpointId;
			}
		}

		// Second pass: check subagent records for queued entries not in the queue
		// (e.g., entries that were queued before this rekey)
		for (const [, rec] of this.#subagentRecords) {
			if (rec.queued && !processedSeqs.has(rec.queued.seq)) {
				const queuedEndpointId =
					rec.queued.ownedRegistrationEndpointId ?? rec.queued.admissionEndpointId ?? predecessorEndpointId;
				if (queuedEndpointId === predecessorEndpointId) {
					// Migrate the owned registration
					const queuedGeneration = `queued:${rec.subagentId}:${rec.queued.seq}`;
					const oldReg = lookupOwnedRegistration(queuedGeneration, queuedGeneration, queuedEndpointId);
					if (oldReg) {
						unregisterOwnedRegistration(oldReg);
						registerOwnedRegistration({
							endpointId: successorEndpointId,
							lineageIdHash: oldReg.lineageIdHash,
							promptAttemptEpoch: oldReg.promptAttemptEpoch,
							endpointGeneration: oldReg.endpointGeneration,
							jobId: queuedGeneration,
							jobGeneration: queuedGeneration,
						});
					}
					rec.queued.ownedRegistrationEndpointId = successorEndpointId;
				}
			}
		}
	}

	#retireQueuedOwned(rec: SubagentRecord): void {
		const seq = rec.queued?.seq ?? rec.terminalQueuedSeq;
		if (seq === undefined) return;
		const queuedGeneration = `queued:${rec.subagentId}:${seq}`;
		// The ownership endpoint follows the manager during rekey, while the
		// admission endpoint remains tied to the original tool lineage.
		const endpointId =
			rec.queued?.ownedRegistrationEndpointId ??
			rec.queued?.admissionEndpointId ??
			(rec.queued?.resumeToolCallId
				? resolveToolLineage(rec.queued.resumeToolCallId, AsyncJobManager.endpointIdOf(this))?.endpointId
				: undefined) ??
			AsyncJobManager.endpointIdOf(this);
		const registration = lookupOwnedRegistration(queuedGeneration, queuedGeneration, endpointId);
		if (registration) unregisterOwnedRegistration(registration);
	}

	#startResume(
		rec: SubagentRecord,
		message: string | undefined,
		descriptor: ResumeDescriptor | undefined,
		resumeToolCallId?: string,
		admissionEndpointId?: string,
		ownedRegistrationEndpointId?: string,
		expected?: SubagentControlExpectation,
	): SubagentControlResult {
		if (this.#isTaskAuthorityMoving(rec.taskPathStore, this.#recordTaskOwnerTranscript(rec)))
			return { ok: false, reason: "resume_failed" };
		if (this.#isTaskAuthorityRetired(rec.taskPathStore, this.#recordTaskOwnerTranscript(rec)))
			return { ok: false, reason: "context_unavailable" };
		if (this.#isOwnerSubagentShutdownFenced(rec.ownerId)) {
			return { ok: false, status: rec.status, reason: "owner_shutdown_in_progress" };
		}
		const prevJobId = rec.currentJobId;
		const queuedGeneration = rec.queued?.seq !== undefined ? `queued:${rec.subagentId}:${rec.queued.seq}` : undefined;
		const queuedEndpointId =
			ownedRegistrationEndpointId ??
			rec.queued?.ownedRegistrationEndpointId ??
			rec.queued?.admissionEndpointId ??
			AsyncJobManager.endpointIdOf(this);
		const runner = expected
			? this.#resolveOwnedResumeRunner(rec, descriptor)
			: this.#resolveResumeRunner(rec, descriptor);
		if (expected) {
			if (!hasRetainedResumeContext({ resumable: rec.resumable, sessionFile: rec.sessionFile, descriptor })) {
				return { ok: false, reason: "context_unavailable" };
			}
			if (!runner) return { ok: false, reason: "no_runner" };
			const reason = this.#subagentControlFailure(rec.subagentId, expected);
			if (reason) return { ok: false, reason };
		}
		this.#touchSubagentControl(rec);
		const startedGeneration = this.#subagentControlGenerations.get(rec)!;
		// Clear only after the final CAS; descriptor accessors may have reentered.
		this.#subagentProgress.delete(rec.subagentId);
		let newJobId: string | undefined;
		let runnerReturned = false;
		if (expected) this.#subagentControlsInFlight.add(rec);
		try {
			newJobId = runner?.(
				rec.subagentId,
				message,
				descriptor,
				resumeToolCallId,
				admissionEndpointId ?? rec.queued?.admissionEndpointId,
				ownedRegistrationEndpointId ?? queuedEndpointId,
			);
			runnerReturned = true;
		} finally {
			if (expected) this.#subagentControlsInFlight.delete(rec);
			if (!runnerReturned) this.#notifyChange();
		}
		if (expected) {
			const reason = this.#subagentControlFailure(rec.subagentId, { ...expected, generation: startedGeneration });
			if (reason) return { ok: false, reason };
			const job = newJobId ? this.#jobs.get(newJobId) : undefined;
			if (newJobId && (!job || job.ownerId !== expected.ownerId || job.type !== "task")) {
				return { ok: false, reason: "resume_failed" };
			}
		}
		if (!newJobId) {
			// The queued resume FAILED to start: retire its owned registration
			// so the tuple does not accumulate indefinitely (review thread P2).
			this.#retireQueuedOwned(rec);
			this.#notifyChange();
			return { ok: false, reason: "resume_failed" };
		}
		if (prevJobId && prevJobId !== newJobId) rec.historicalJobIds.push(prevJobId);
		rec.terminalGeneration = undefined;
		rec.currentJobId = newJobId;
		rec.currentJobGeneration = this.#jobs.get(newJobId)?.generation;
		rec.status = this.#jobs.get(newJobId)?.status ?? "running";
		rec.queued = undefined;
		this.#touchSubagentControl(rec);
		if (queuedGeneration) {
			this.#waitGenerationAliases.set(queuedGeneration, this.#jobs.get(newJobId)?.generation ?? newJobId);
			// The queued resume's owned registration is superseded by the real
			// job's registration (bound by the task tool): remove it so the
			// causal set has exactly one tuple per job. The EXACT stored tuple
			// is looked up first — unregisterOwnedRegistration now verifies the
			// full five-tuple before deleting (review thread P1). The lookup is
			// ENDPOINT-qualified by the saved ownership endpoint. The tool lineage
			// is looked up at admissionEndpointId, but the queued registration may
			// have moved with the manager during rekey.
			const resumeEndpoint = queuedEndpointId;
			const queuedReg = lookupOwnedRegistration(queuedGeneration, queuedGeneration, resumeEndpoint);
			if (queuedReg) unregisterOwnedRegistration(queuedReg);
		}
		this.#notifyChange();
		return { ok: true, status: rec.status, jobId: newJobId };
	}

	/** Drain queued resumes while preserving fenced owners and allowing foreign progress. */
	#drainResumeQueue(): void {
		if (this.#resumeQueue.length === 0 || this.#drainingResumeQueue) return;
		this.#drainingResumeQueue = true;
		const generationBeforeDrain = this.#subagentControlSeq;
		try {
			this.#drainResumeQueueEntries();
		} finally {
			this.#drainingResumeQueue = false;
			if (generationBeforeDrain !== this.#subagentControlSeq) this.#notifyChange();
		}
	}

	#drainResumeQueueEntries(): void {
		this.#resumeQueue.sort((a, b) => a.seq - b.seq);

		// First pass: retire stale entries independently of capacity. This ensures
		// stale registrations are cleaned up even when the pool is saturated.
		let index = 0;
		while (index < this.#resumeQueue.length) {
			const entry = this.#resumeQueue[index];
			const rec = this.#subagentRecords.get(entry.subagentId);
			if (
				rec?.status !== "queued" ||
				rec.ownerId !== entry.ownerId ||
				rec.queued?.ownerId !== entry.ownerId ||
				rec.queued?.seq !== entry.seq
			) {
				// Retire the stale queued registration: the entry no longer matches
				// the current record state (owner changed, seq mismatch, or record
				// transitioned away from queued). Unregister its owned tuple so a
				// later owned abort does not see orphaned work.
				const staleQueuedGeneration = `queued:${entry.subagentId}:${entry.seq}`;
				// The tuple follows the manager's ownership endpoint during rekey;
				// the original admission endpoint remains solely for lineage lookup.
				const endpointId =
					entry.ownedRegistrationEndpointId ?? entry.admissionEndpointId ?? AsyncJobManager.endpointIdOf(this);
				const registration = lookupOwnedRegistration(staleQueuedGeneration, staleQueuedGeneration, endpointId);
				if (registration) unregisterOwnedRegistration(registration);
				// Mark the stale generation as terminal so waiters for that exact
				// generation do not block forever; do NOT update the current record
				// because it may belong to a different owner/generation.
				if (!this.#publishedTerminalGenerations.has(staleQueuedGeneration)) {
					this.#publishedTerminalGenerations.add(staleQueuedGeneration);
					this.#terminalEvents.set(staleQueuedGeneration, {
						generation: staleQueuedGeneration,
						jobId: null,
						subagentId: entry.subagentId,
						ownerId: entry.ownerId,
						status: "cancelled",
						createdAt: Date.now(),
					});
					// Notify any waiters for this exact generation.
					for (const state of this.#terminalWaits.values()) {
						if (
							state.targets.some(
								target =>
									target.generation === staleQueuedGeneration ||
									this.#waitGenerationAliases.get(target.generation) === staleQueuedGeneration,
							)
						)
							this.#maybeResolveWait(state);
					}
				}
				this.#resumeQueue.splice(index, 1);
				continue;
			}
			index += 1;
		}

		// Second pass: resume valid entries while capacity allows. By this point,
		// all stale entries have been retired, so we only process entries that
		// currently match their record state.
		index = 0;
		while (index < this.#resumeQueue.length && this.getRunningJobs().length < this.#maxRunningJobs) {
			const entry = this.#resumeQueue[index];
			const rec = this.#subagentRecords.get(entry.subagentId);
			if (rec?.status !== "queued" || rec.ownerId !== entry.ownerId || rec.queued?.seq !== entry.seq) {
				// This should not happen because we cleaned up all stale entries
				// in the first pass, but skip if we encounter an unexpected state.
				index += 1;
				continue;
			}
			if (this.#isOwnerSubagentShutdownFenced(entry.ownerId)) {
				index += 1;
				continue;
			}
			let priorExecutionActive = false;
			for (const execution of this.#activeExecutions) {
				if (
					execution.job.ownerId === entry.ownerId &&
					execution.job.metadata?.subagent?.id === entry.subagentId &&
					!execution.physicallySettled
				) {
					priorExecutionActive = true;
					break;
				}
			}
			if (priorExecutionActive) {
				index += 1;
				continue;
			}
			try {
				const result = this.#startResume(
					rec,
					entry.message,
					this.#descriptorForRecord(rec),
					rec.queued?.resumeToolCallId,
					entry.admissionEndpointId,
					entry.ownedRegistrationEndpointId,
					entry.controlExpectation,
				);
				if (!result.ok) {
					if (result.reason === "owner_shutdown_in_progress") {
						index += 1;
						continue;
					}
					if (
						this.#subagentRecords.get(entry.subagentId) === rec &&
						rec.status === "queued" &&
						rec.queued?.seq === entry.seq
					) {
						this.#retireQueuedOwned(rec);
						this.#publishQueuedTerminal(rec.subagentId, `queued:${rec.subagentId}:${entry.seq}`, "failed");
					}
				}
				const entryIndex = this.#resumeQueue.indexOf(entry);
				if (entryIndex !== -1) this.#resumeQueue.splice(entryIndex, 1);
			} catch (error) {
				if (error instanceof OwnerSubagentShutdownError) {
					index += 1;
					continue;
				}
				if (
					this.#subagentRecords.get(entry.subagentId) === rec &&
					rec.status === "queued" &&
					rec.queued?.seq === entry.seq
				) {
					this.#retireQueuedOwned(rec);
					this.#publishQueuedTerminal(rec.subagentId, `queued:${rec.subagentId}:${entry.seq}`, "failed");
				}
				const entryIndex = this.#resumeQueue.indexOf(entry);
				if (entryIndex !== -1) this.#resumeQueue.splice(entryIndex, 1);
			}
		}
	}

	/** Cancel a subagent by stable id across running/paused/queued states (keeps the session file). */
	cancelSubagent(subagentId: string, filter?: AsyncJobFilter, expected?: SubagentControlExpectation): boolean {
		if (expected && this.#subagentControlFailure(subagentId, expected)) return false;
		const rec = this.getSubagentRecord(subagentId, filter);
		if (!rec) return false;
		if (rec.status === "running" && rec.currentJobId) {
			const jobId = rec.currentJobId;
			const job = this.#jobs.get(jobId);
			if (!job || job.generation !== rec.currentJobGeneration || job.ownerId !== rec.ownerId) return false;
			if (expected && this.#subagentControlFailure(subagentId, expected)) return false;
			return this.cancel(jobId, filter);
		}
		if (rec.status === "paused") {
			const currentJobId = rec.currentJobId;
			const job = currentJobId ? this.#jobs.get(currentJobId) : undefined;
			// Direct tool callers historically cancel retained paused rows even when
			// only the canonical record carries an owner. SDK admission additionally
			// requires the backing row's owner; never grant it from the record alone.
			const shouldScheduleEviction =
				job?.status === "paused" &&
				job.generation === rec.currentJobGeneration &&
				(!expected || job.ownerId === expected.ownerId);
			if (expected && this.#subagentControlFailure(subagentId, expected)) return false;
			this.#touchSubagentControl(rec);
			if (shouldScheduleEviction) job.status = "cancelled";
			if (shouldScheduleEviction && job) this.#publishTerminal(job);
			rec.status = "cancelled";
			this.#liveHandles.delete(rec.subagentId);
			this.#subagentProgress.delete(rec.subagentId);
			if (shouldScheduleEviction && job) this.#scheduleEviction(job);
			else this.#notifyChange();
			this.#drainResumeQueue();
			// A paused run has already unwound (it returned "paused") and this
			// direct branch never reaches cancel(), so retire the owned tuple
			// here — the cancellation emits no completion delivery, and without
			// this the tuple survives job eviction and a later scope:"owned"
			// abort of the attempt reports owned_unsettled with no work left
			// (review thread P2).
			if (shouldScheduleEviction && currentJobId && job) this.#retireCancelledJobOwned(currentJobId, job.generation);
			return true;
		}
		if (rec.status === "queued") {
			if (expected && this.#subagentControlFailure(subagentId, expected)) return false;
			this.#touchSubagentControl(rec);
			const queuedSeq = rec.queued?.seq;
			const idx = this.#resumeQueue.findIndex(
				e => e.subagentId === rec.subagentId && e.ownerId === rec.ownerId && e.seq === queuedSeq,
			);
			if (idx !== -1) this.#resumeQueue.splice(idx, 1);
			rec.status = "cancelled";
			if (queuedSeq !== undefined) {
				this.#publishQueuedTerminal(rec.subagentId, `queued:${rec.subagentId}:${queuedSeq}`, "cancelled");
				// rec.queued is cleared below; retain terminal evidence ON THE
				// RECORD so owned settlement can prove the queued generation was
				// cancelled even when an in-flight settlement outlives any
				// bounded evidence set (review thread P2). The owned tuple is
				// retired at this terminal state too.
				rec.terminalQueuedSeq = queuedSeq;
				this.#retireQueuedOwned(rec);
			}
			rec.queued = undefined;
			this.#subagentProgress.delete(rec.subagentId);
			this.#notifyChange();
			return true;
		}
		return false;
	}

	#purgeOwnerSubagentState(ownerId?: string): void {
		for (let i = this.#resumeQueue.length - 1; i >= 0; i--) {
			const entry = this.#resumeQueue[i];
			if (!ownerId || entry.ownerId === ownerId) {
				// Retire stale queued registrations BEFORE removing the queue entry:
				// the purge removes the entry with no start, cancellation, or delivery
				// boundary, so the registration would otherwise leak into the global
				// ownership registries and eventually make later owned aborts fail
				// closed (review thread P2). Use the saved ownership endpoint after
				// rekey, not the immutable lineage/admission endpoint.
				const staleQueuedGeneration = `queued:${entry.subagentId}:${entry.seq}`;
				const endpointId =
					entry.ownedRegistrationEndpointId ?? entry.admissionEndpointId ?? AsyncJobManager.endpointIdOf(this);
				const registration = lookupOwnedRegistration(staleQueuedGeneration, staleQueuedGeneration, endpointId);
				if (registration) unregisterOwnedRegistration(registration);
				// Also publish a terminal event for this generation so any waiters know it won't resume.
				if (!this.#publishedTerminalGenerations.has(staleQueuedGeneration)) {
					this.#publishedTerminalGenerations.add(staleQueuedGeneration);
					this.#terminalEvents.set(staleQueuedGeneration, {
						generation: staleQueuedGeneration,
						jobId: null,
						subagentId: entry.subagentId,
						ownerId: entry.ownerId,
						status: "cancelled",
						createdAt: Date.now(),
					});
					// Notify any waiters for this exact generation.
					for (const state of this.#terminalWaits.values()) {
						if (
							state.targets.some(
								target =>
									target.generation === staleQueuedGeneration ||
									this.#waitGenerationAliases.get(target.generation) === staleQueuedGeneration,
							)
						)
							this.#maybeResolveWait(state);
					}
				}
				this.#resumeQueue.splice(i, 1);
			}
		}
		for (const [sid, rec] of this.#subagentRecords) {
			if (!ownerId || rec.ownerId === ownerId) {
				const queuedSeq = rec.status === "queued" ? rec.queued?.seq : undefined;
				if (queuedSeq !== undefined) {
					rec.terminalQueuedSeq = queuedSeq;
					this.#publishQueuedTerminal(sid, `queued:${sid}:${queuedSeq}`, "cancelled");
				}
				// Retire the queued resume's owned registration BEFORE deleting the
				// record: #publishQueuedTerminal above is the wait-notification
				// boundary for queued work; this removes the corresponding ownership
				// tuple so it cannot leak into later owned aborts. The helper is a
				// no-op for non-queued records.
				this.#retireQueuedOwned(rec);
				this.#liveHandles.delete(sid);
				this.#resumeDescriptors.delete(sid);
				this.#descriptorResumeRunners.delete(sid);
				this.#descriptorResumeRunnerDescriptors.delete(sid);
				this.#subagentRecords.delete(sid);
				this.#subagentProgress.delete(sid);
			}
		}
	}

	getJob(id: string): AsyncJob | undefined {
		if (id.startsWith("queued:")) {
			const colon = id.lastIndexOf(":");
			const subagentId = colon > "queued:".length ? id.slice("queued:".length, colon) : undefined;
			if (!subagentId) return undefined;

			// Check for stale queued tombstone in terminal events first.
			// If a queued generation was retired as stale, it's recorded here
			// for owned settlement to find even if the subagent record is gone.
			const tombstoneEvent = this.#terminalEvents.get(id);
			if (tombstoneEvent && id.startsWith(`queued:${subagentId}:`)) {
				return {
					id,
					generation: id,
					type: "task",
					status: tombstoneEvent.status as "cancelled" | "failed",
					startTime: tombstoneEvent.createdAt,
					label: `stale queued resume ${subagentId}`,
					abortController: new AbortController(),
					promise: Promise.resolve(),
				};
			}

			const rec = this.getSubagentRecord(subagentId);
			if (!rec) return undefined;
			const liveSeq = rec.queued?.seq;
			const terminalSeq = rec.terminalQueuedSeq;
			// A failed queued resume publishes its terminalGeneration (the
			// queued id) via #publishQueuedTerminal — that is retained
			// failed-generation evidence for the settlement proof.
			const terminalQueuedId = terminalSeq !== undefined ? `queued:${subagentId}:${terminalSeq}` : undefined;
			const publishedQueuedId = rec.terminalGeneration?.startsWith("queued:") ? rec.terminalGeneration : undefined;
			if (liveSeq === undefined && terminalQueuedId === undefined && publishedQueuedId === undefined)
				return undefined;
			const resolvedQueuedId =
				liveSeq !== undefined ? `queued:${subagentId}:${liveSeq}` : (terminalQueuedId ?? publishedQueuedId);
			if (resolvedQueuedId === undefined || id !== resolvedQueuedId) return undefined;
			if (liveSeq === undefined) {
				// The queued resume reached a TERMINAL state (cancelled or
				// failed, rec.queued cleared): the generation is provably
				// terminal so owned settlement's second proof succeeds
				// (review thread P2).
				return {
					id,
					generation: id,
					type: "task",
					status: rec.status === "failed" ? "failed" : "cancelled",
					startTime: Date.now(),
					label: `terminal queued resume ${subagentId}`,
					abortController: new AbortController(),
					promise: Promise.resolve(),
				};
			}
			if (id !== `queued:${subagentId}:${liveSeq}`) return undefined;
			return {
				id,
				generation: id,
				type: "task",
				// A still-queued resume is NOT quiescent ("paused" fails the owned
				// settlement's second proof); once cancelled it is terminal.
				status: rec.status === "cancelled" ? "cancelled" : "paused",
				startTime: rec.queued?.createdAt ?? Date.now(),
				label: `queued resume ${subagentId}`,
				abortController: new AbortController(),
				promise: Promise.resolve(),
			};
		}
		return this.#jobs.get(id);
	}

	/**
	 * The EXECUTION promise of the job record whose generation matches the
	 * captured generation, or undefined when the record is gone or rebound.
	 * The promise settles only when the job's function actually unwinds — the
	 * eagerly-updated cancel status is not proof of quiescence (review P1).
	 */
	getJobPromise(id: string, generation: string): Promise<void> | undefined {
		const job = this.#jobs.get(id);
		if (!job || job.generation !== generation) return undefined;
		return job.promise;
	}

	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#filterJobs(this.#jobs.values(), filter).filter(job => job.status === "running");
	}

	/** A host exits as a unit. Even unowned reservations and logically cancelled runners must be idle. */
	beginIdleRelease(): { stillIdle: () => boolean; rollback: () => void } | undefined {
		if (this.#registrationClosed) return undefined;
		const stillIdle = (): boolean => {
			const deliveries = this.getDeliveryState();
			return (
				!this.#disposed &&
				!this.#disposePromise &&
				this.#pendingAdmissions === 0 &&
				this.#activeExecutions.size === 0 &&
				this.#publicationCleanups.size === 0 &&
				this.getRunningJobs().length === 0 &&
				this.#resumeQueue.length === 0 &&
				!this.#drainingResumeQueue &&
				this.#subagentControlsInFlight.size === 0 &&
				this.#ownerSubagentShutdownLeases.size === 0 &&
				![...this.#subagentRecords.values()].some(record => !this.#isTerminalSubagentStatus(record.status)) &&
				deliveries.queued === 0 &&
				!deliveries.delivering &&
				deliveries.deadLettered === 0
			);
		};
		if (!stillIdle()) return undefined;
		this.#registrationClosed = "idle-release";
		let held = true;
		return {
			stillIdle,
			rollback: () => {
				if (held && this.#registrationClosed === "idle-release") this.#registrationClosed = false;
				held = false;
			},
		};
	}

	/** A reversible idle release blocks admissions but retains process-global ownership. */
	isLive(): boolean {
		return !this.#disposed && this.#registrationClosed !== "dispose" && this.#disposePromise === undefined;
	}

	/** Whether a new running job can be admitted without starting side effects. */
	hasCapacity(filter?: AsyncJobFilter): boolean {
		if (this.#registrationClosed || this.#disposed) return false;
		return this.getRunningJobs(filter).length + this.#pendingAdmissions < this.#maxRunningJobs;
	}

	reserveCapacity(): AsyncJobAdmission {
		if (this.#disposed || this.#registrationClosed || !this.hasCapacity()) {
			throw new Error(
				`Background job limit reached (${this.#maxRunningJobs}). Wait for running jobs to finish or cancel one.`,
			);
		}
		const token: AsyncJobAdmission = { manager: this };
		this.#admissions.set(token, true);
		this.#pendingAdmissions += 1;
		return token;
	}

	releaseCapacity(token: AsyncJobAdmission): void {
		if (!this.#consumeAdmission(token)) return;
		this.#notifyChange();
	}

	getRecentJobs(limit = 10, filter?: AsyncJobFilter): AsyncJob[] {
		return this.#filterJobs(this.#jobs.values(), filter)
			.filter(job => job.status !== "running")
			.sort((a, b) => b.startTime - a.startTime)
			.slice(0, limit);
	}

	getAllJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#filterJobs(this.#jobs.values(), filter);
	}

	/**
	 * Append a sanitized process-stream chunk for a background job. Called from
	 * the unthrottled bash-executor capture hook (`onRawChunk`) so monitor sees
	 * every chunk even when preview/progress callbacks are throttled.
	 *
	 * Offsets are in UTF-8 bytes. Storing chunk metadata avoids unsafe byte
	 * slicing across multibyte characters at read time. The retention window is
	 * a per-job rolling cap (`DEFAULT_JOB_OUTPUT_RETENTION_BYTES`); when it
	 * overflows, oldest whole chunks are evicted and `startOffset` advances —
	 * subsequent reads from a stale offset get `truncated: true`.
	 */
	appendOutput(jobId: string, chunk: string): void {
		if (this.#disposed) return;
		if (!chunk) return;
		if (!this.#jobs.has(jobId)) return;

		const state = this.#outputState.get(jobId) ?? {
			chunks: [],
			startOffset: 0,
			nextOffset: 0,
			retainedBytes: 0,
		};

		const byteLength = Buffer.byteLength(chunk, "utf8");
		if (byteLength === 0) return;

		const retainedChunk =
			byteLength > this.#outputRetentionBytes
				? sliceTextAfterUtf8ByteOffset(chunk, byteLength - this.#outputRetentionBytes)
				: chunk;
		const retainedByteLength = Buffer.byteLength(retainedChunk, "utf8");
		const skippedBytes = byteLength - retainedByteLength;
		const startByte = state.nextOffset + skippedBytes;
		const endByte = startByte + retainedByteLength;
		state.chunks.push({ startByte, endByte, text: retainedChunk });
		state.retainedBytes += retainedByteLength;
		state.nextOffset = endByte;
		if (skippedBytes > 0) state.startOffset = Math.max(state.startOffset, startByte);

		while (state.retainedBytes > this.#outputRetentionBytes && state.chunks.length > 0) {
			const dropped = state.chunks.shift();
			if (!dropped) break;
			const droppedBytes = dropped.endByte - dropped.startByte;
			state.retainedBytes -= droppedBytes;
			state.startOffset = Math.max(state.startOffset, dropped.endByte);
		}

		this.#outputState.set(jobId, state);
		this.#notifyChange();
	}

	/**
	 * Read fresh process-stream output for a job since `offset` (in UTF-8
	 * bytes). Returns `undefined` when the job does not exist, when an
	 * `ownerId` filter is set and the job belongs to a different owner, or when
	 * `generation` is supplied and the live record has been rebound to a
	 * successor generation — this mirrors the manager-level "not found" pattern
	 * used by `cancel`.
	 *
	 * - `offset < startOffset` returns the retained tail with `truncated: true`.
	 * - `offset > nextOffset` clamps to `nextOffset` and returns an empty text
	 *   slice with `truncated: false`.
	 * - Assembled text slices the leading retained chunk at a UTF-8 codepoint
	 *   boundary when needed, so multibyte characters cannot be split.
	 */
	readOutputSince(
		jobId: string,
		offset: number,
		filter?: AsyncJobFilter,
		generation?: string,
	): AsyncJobOutputSlice | undefined {
		const job = this.#jobs.get(jobId);
		if (!job) return undefined;
		if (filter?.ownerId && job.ownerId !== filter.ownerId) return undefined;
		if (generation !== undefined && job.generation !== generation) return undefined;

		const state = this.#outputState.get(jobId);
		if (!state) {
			return {
				jobId,
				status: job.status,
				text: "",
				startOffset: 0,
				nextOffset: 0,
				truncated: false,
			};
		}

		const requestedOffset = Math.max(0, Math.floor(offset));
		if (requestedOffset >= state.nextOffset) {
			return {
				jobId,
				status: job.status,
				text: "",
				startOffset: state.startOffset,
				nextOffset: state.nextOffset,
				truncated: false,
			};
		}

		const truncated = requestedOffset < state.startOffset;
		const effectiveOffset = truncated ? state.startOffset : requestedOffset;
		const parts: string[] = [];
		for (const chunk of state.chunks) {
			if (chunk.endByte <= effectiveOffset) continue;
			if (effectiveOffset > chunk.startByte) {
				parts.push(sliceTextFromUtf8ByteOffset(chunk.text, effectiveOffset - chunk.startByte));
				continue;
			}
			parts.push(chunk.text);
		}

		return {
			jobId,
			status: job.status,
			text: parts.join(""),
			startOffset: state.startOffset,
			nextOffset: state.nextOffset,
			truncated,
		};
	}

	/**
	 * Register an owner-scoped cleanup callback. Returns an unregister function.
	 *
	 * Used by Cron* tools to clear session-scoped timers when the owning agent
	 * is torn down. Invoked by `runOwnerCleanups({ ownerId })` before
	 * `cancelAll({ ownerId })` so timers cannot register new jobs during
	 * teardown.
	 */
	registerOwnerCleanup(ownerId: string, cleanup: () => void): () => void {
		if (!ownerId) {
			throw new Error("registerOwnerCleanup requires a non-empty ownerId");
		}
		let bag = this.#ownerCleanups.get(ownerId);
		if (!bag) {
			bag = new Set();
			this.#ownerCleanups.set(ownerId, bag);
		}
		bag.add(cleanup);
		return () => {
			const current = this.#ownerCleanups.get(ownerId);
			if (!current) return;
			current.delete(cleanup);
			if (current.size === 0) this.#ownerCleanups.delete(ownerId);
		};
	}

	/** Run producer cleanups, then perform the legacy destructive subagent purge. */
	runOwnerCleanups(filter?: AsyncJobFilter): void {
		this.runOwnerProducerCleanups(filter);
		this.#purgeOwnerSubagentState(filter?.ownerId);
	}

	getDeliveryState(filter?: AsyncJobFilter): AsyncJobDeliveryState {
		this.#expireMonitorTombstones();
		this.#pruneEvictedDeadLetters();
		const deliveries = this.#filterDeliveries(filter);
		const inFlightDeliveries = this.#filterInFlightDeliveries(filter);
		const ownerId = filter?.ownerId;
		const parked = Array.from(this.#parkedDeliveries.values()).filter(
			delivery => !ownerId || delivery.ownerId === ownerId,
		);
		const claims = Array.from(this.#receiptClaims.values()).filter(claim => !ownerId || claim.ownerId === ownerId);
		const evictedDeadLettered = ownerId
			? Array.from(this.#evictedDeadLetters.values()).filter(entry => entry.ownerId === ownerId).length
			: this.#evictedDeadLetters.size;
		const deadLettered =
			(ownerId
				? Array.from(this.#deadLetteredDeliveries.keys()).filter(
						jobId => this.#deadLetteredDeliveryOwners.get(jobId) === ownerId,
					).length
				: this.#deadLetteredDeliveries.size) + evictedDeadLettered;
		const nextRetryAt = deliveries.reduce<number | undefined>((next, delivery) => {
			if (next === undefined) return delivery.nextAttemptAt;
			return Math.min(next, delivery.nextAttemptAt);
		}, undefined);

		return {
			queued: deliveries.length + inFlightDeliveries.length + parked.length + claims.length,
			delivering:
				inFlightDeliveries.length > 0 ||
				parked.length > 0 ||
				claims.length > 0 ||
				(this.#deliveryLoop !== undefined && deliveries.length > 0),
			nextRetryAt,
			pendingJobIds: [...deliveries, ...inFlightDeliveries, ...parked, ...claims].map(delivery => delivery.jobId),
			deadLettered,
		};
	}

	/**
	 * One synchronous pass over jobs plus delivery state.
	 *
	 * Every returned job carries exactly one {@link JobDeliveryState}, and
	 * dead-lettered evidence is included even when its record is already gone, so
	 * no terminal job can end up invisible to the UI.
	 */
	getJobsSnapshot(filter?: AsyncJobFilter): AsyncJobsSnapshot {
		this.#expireMonitorTombstones();
		this.#pruneEvictedDeadLetters();
		this.#pruneSuppressedDeliveries();

		const pending = new Set<string>();
		for (const delivery of this.#deliveries) pending.add(`${delivery.jobId}:${delivery.generation}`);
		for (const delivery of this.#inFlightDeliveries) pending.add(`${delivery.jobId}:${delivery.generation}`);
		for (const delivery of this.#parkedDeliveries.values()) pending.add(`${delivery.jobId}:${delivery.generation}`);
		for (const claim of this.#receiptClaims.values()) pending.add(`${claim.jobId}:${claim.generation}`);

		const failedVisible = new Set<string>();
		for (const entry of this.#deadLetteredDeliveries.values()) {
			failedVisible.add(`${entry.jobId}:${entry.generation}`);
		}
		for (const entry of this.#evictedDeadLetters.values()) {
			failedVisible.add(`${entry.jobId}:${entry.generation}`);
		}
		for (const job of this.#jobs.values()) {
			if (job.deliveryFailure) failedVisible.add(`${job.id}:${job.generation}`);
		}

		const jobs = this.#filterJobs(this.#jobs.values(), filter).map<AsyncJobSnapshotEntry>(job => {
			const key = `${job.id}:${job.generation}`;
			const deliveryState: JobDeliveryState = failedVisible.has(key)
				? "failed-visible"
				: pending.has(key) || job.status === "running" || job.status === "paused"
					? "pending"
					: "delivered";
			return {
				id: job.id,
				kind: job.type,
				label: job.label,
				status: job.status,
				generation: job.generation,
				backgrounded: job.metadata?.backgrounded === true,
				foldReason: job.metadata?.foldReason,
				deliveryState,
			};
		});

		const ownerId = filter?.ownerId;
		const projectedKeys = new Set(jobs.map(job => `${job.id}:${job.generation}`));
		// A zero-retention job can disappear from #jobs while its completion
		// callback is still queued or in flight. Project that delivery from its
		// immutable scalar fields so folded work remains visible until the callback
		// reaches a terminal delivery boundary; do not retain or expose its payload.
		for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
			if (ownerId && delivery.ownerId !== ownerId) continue;
			const key = `${delivery.jobId}:${delivery.generation}`;
			if (projectedKeys.has(key)) continue;
			projectedKeys.add(key);
			jobs.push({
				id: delivery.jobId,
				kind: delivery.kind,
				label: delivery.label,
				status: delivery.status,
				generation: delivery.generation,
				backgrounded: delivery.backgrounded,
				foldReason: delivery.foldReason,
				deliveryState: "pending",
			});
		}
		for (const delivery of this.#parkedDeliveries.values()) {
			if (ownerId && delivery.ownerId !== ownerId) continue;
			const key = `${delivery.jobId}:${delivery.generation}`;
			if (projectedKeys.has(key)) continue;
			projectedKeys.add(key);
			jobs.push({
				id: delivery.jobId,
				kind: delivery.kind,
				label: delivery.label,
				status: delivery.status,
				generation: delivery.generation,
				backgrounded: delivery.backgrounded,
				foldReason: delivery.foldReason,
				deliveryState: "pending",
			});
		}
		for (const claim of this.#receiptClaims.values()) {
			if (ownerId && claim.ownerId !== ownerId) continue;
			const key = `${claim.jobId}:${claim.generation}`;
			if (projectedKeys.has(key)) continue;
			projectedKeys.add(key);
			jobs.push({
				id: claim.jobId,
				kind: claim.kind,
				label: claim.label,
				status: claim.status,
				generation: claim.generation,
				backgrounded: claim.backgrounded,
				foldReason: claim.foldReason,
				deliveryState: "pending",
			});
		}

		const deadLettered: DeadLetteredJobSnapshotEntry[] = [];
		for (const entry of this.#deadLetteredDeliveries.values()) {
			const entryOwner = this.#deadLetteredDeliveryOwners.get(entry.jobId);
			if (ownerId && entryOwner !== ownerId) continue;
			const currentJob = this.#jobs.get(entry.jobId);
			deadLettered.push({
				jobId: entry.jobId,
				generation: entry.generation,
				ownerId: entryOwner,
				backgrounded: currentJob?.generation === entry.generation && currentJob.metadata?.backgrounded === true,
				attempt: entry.attempt,
				lastError: entry.lastError,
				recordedAt: entry.recordedAt,
			});
		}
		for (const entry of this.#evictedDeadLetters.values()) {
			if (ownerId && entry.ownerId !== ownerId) continue;
			deadLettered.push({ ...entry });
		}
		for (const [entryOwner, count] of this.#deadLetterOverflowByOwner) {
			if (ownerId && entryOwner !== ownerId) continue;
			deadLettered.push({
				jobId: `dead-letter-overflow:${entryOwner ?? "unknown"}`,
				generation: `dead-letter-overflow:${entryOwner ?? "unknown"}`,
				ownerId: entryOwner,
				backgrounded: true,
				attempt: 0,
				lastError: `${count} additional undelivered completion(s) exceeded retained dead-letter capacity`,
				recordedAt: this.#deadLetterOverflowRecordedAt.get(entryOwner) ?? Date.now(),
			});
		}

		return { jobs, deadLettered };
	}

	retainParkedDelivery(job: AsyncJob, text: string): void {
		if (this.#disposed) return;
		this.#parkedDeliveries.set(job.generation, {
			jobId: job.id,
			generation: job.generation,
			job,
			kind: job.type,
			label: job.label,
			status: job.status,
			backgrounded: job.metadata?.backgrounded === true,
			foldReason: job.metadata?.foldReason,
			text,
			attempt: 0,
			nextAttemptAt: Date.now(),
			ownerId: job.ownerId,
			retryDuringDispose: false,
		});
		this.#notifyChange();
	}

	retainDeliveryClaim(job: AsyncJob): void {
		if (this.#disposed) return;
		this.#receiptClaims.set(job.generation, {
			jobId: job.id,
			generation: job.generation,
			kind: job.type,
			label: job.label,
			status: job.status,
			backgrounded: job.metadata?.backgrounded === true,
			foldReason: job.metadata?.foldReason,
			ownerId: job.ownerId,
		});
		this.#notifyChange();
	}

	releaseDeliveryClaim(generation: string): void {
		if (this.#receiptClaims.delete(generation)) this.#notifyChange();
	}

	clearParkedDelivery(generation: string): void {
		if (this.#parkedDeliveries.delete(generation)) this.#notifyChange();
	}

	hasPendingDeliveries(filter?: AsyncJobFilter): boolean {
		return this.getDeliveryState(filter).queued > 0;
	}

	watchJobGenerations(jobIds: string[]): AsyncJobWatchHandle {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		const generations: string[] = [];
		for (const jobId of uniqueJobIds) {
			const generation = this.#jobs.get(jobId)?.generation;
			if (!generation) continue;
			generations.push(generation);
			this.#watchedGenerations.set(generation, (this.#watchedGenerations.get(generation) ?? 0) + 1);
		}
		let closed = false;
		return {
			close: () => {
				if (closed) return 0;
				closed = true;
				let removed = 0;
				for (const generation of generations) {
					const watchers = this.#watchedGenerations.get(generation) ?? 0;
					if (watchers === 1) {
						this.#watchedGenerations.delete(generation);
						removed += 1;
					} else if (watchers > 1) this.#watchedGenerations.set(generation, watchers - 1);
				}
				if (removed > 0) this.#ensureDeliveryLoop();
				return removed;
			},
		};
	}

	watchJobs(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		for (const jobId of uniqueJobIds) {
			this.#watchedJobs.set(jobId, (this.#watchedJobs.get(jobId) ?? 0) + 1);
		}
		return uniqueJobIds.length;
	}

	unwatchJobs(jobIds: string[]): number {
		const uniqueJobIds = Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
		let removed = 0;
		for (const jobId of uniqueJobIds) {
			const watchers = this.#watchedJobs.get(jobId) ?? 0;
			if (watchers === 1) {
				this.#watchedJobs.delete(jobId);
				removed += 1;
			} else if (watchers > 1) this.#watchedJobs.set(jobId, watchers - 1);
		}
		if (removed > 0) this.#ensureDeliveryLoop();
		return removed;
	}

	/**
	 * Suppress pending deliveries. A bare job id keeps the legacy id-wide
	 * behavior; `{ id, generation }` targets one exact job generation so a
	 * same-ID successor (including one reused by the same owner) owns its own
	 * delivery tuple and is not acknowledged here.
	 */
	acknowledgeDeliveries(jobIds: Array<string | { id: string; generation: string }>): number {
		const targets: Array<{ jobId: string; generation?: string }> = [];
		const seen = new Set<string>();
		for (const target of jobIds) {
			const rawId = typeof target === "string" ? target : target.id;
			const jobId = rawId.trim();
			if (!jobId) continue;
			const generation = typeof target === "string" ? undefined : target.generation;
			const key = `${generation ?? ""}\u0000${jobId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			targets.push({ jobId, ...(generation !== undefined ? { generation } : {}) });
		}
		if (targets.length === 0) return 0;
		for (const { jobId, generation } of targets) {
			const currentJob = this.#jobs.get(jobId);
			if (currentJob && (generation === undefined || currentJob.generation === generation)) {
				this.#suppressDelivery(currentJob.id, currentJob.generation);
			}
			for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
				if (delivery.jobId !== jobId) continue;
				if (generation !== undefined && delivery.generation !== generation) continue;
				this.#suppressDelivery(delivery.jobId, delivery.generation);
			}
			for (const parked of this.#parkedDeliveries.values()) {
				if (parked.jobId !== jobId) continue;
				if (generation !== undefined && parked.generation !== generation) continue;
				this.#suppressDelivery(parked.jobId, parked.generation);
			}
			for (const claim of this.#receiptClaims.values()) {
				if (claim.jobId !== jobId) continue;
				if (generation !== undefined && claim.generation !== generation) continue;
				this.#suppressDelivery(claim.jobId, claim.generation);
			}
			for (const [parkedGeneration, parked] of this.#parkedDeliveries) {
				if (parked.jobId !== jobId) continue;
				if (generation !== undefined && parkedGeneration !== generation) continue;
				this.#parkedDeliveries.delete(parkedGeneration);
			}
			for (const [claimGeneration, claim] of this.#receiptClaims) {
				if (claim.jobId !== jobId) continue;
				if (generation !== undefined && claimGeneration !== generation) continue;
				this.#receiptClaims.delete(claimGeneration);
			}
		}
		const before = this.#deliveries.length;
		this.#deliveries.splice(
			0,
			this.#deliveries.length,
			...this.#deliveries.filter(delivery => !this.#isDeliveryAcknowledged(delivery.jobId, delivery.generation)),
		);
		this.#notifyChange();
		return before - this.#deliveries.length;
	}

	/**
	 * Cancel running jobs. With `filter.ownerId` set, cancels only jobs the
	 * matching agent registered; with no filter, cancels every running job
	 * (used by `dispose()` to nuke the manager's state).
	 */
	/**
	 * Synchronously fail a running job AND enqueue its delivery, exactly once.
	 *
	 * An externally owned wait -- an ACP client terminal, say -- can fail while its
	 * owner is being torn down. `cancel()` is the wrong tool there: it marks the job
	 * cancelled, and the cancelled path deliberately enqueues NO delivery, so the
	 * failure would never become visible to anyone. This is the single transition
	 * that both fails the job and delivers that failure in one synchronous block, so
	 * it cannot lose the race against disposal.
	 */
	failNow(jobId: string, generation: string, errorText: string, options?: { abort?: boolean }): boolean {
		const job = this.#jobs.get(jobId);
		if (!job || job.generation !== generation) return false;
		if (job.status !== "running") return false;
		if (this.#externallySettled.has(generation)) return false;
		this.#externallySettled.add(generation);
		if (options?.abort !== false) job.abortController.abort();
		job.status = "failed";
		this.#freezeEndTime(job);
		job.errorText = errorText;
		this.#markRecordTerminal(jobId, "failed", generation);
		this.#publishTerminal(job);
		this.#enqueueDelivery(jobId, errorText);
		this.#runLifecycle(job, "terminal");
		this.#scheduleEviction(job);
		this.#drainResumeQueue();
		this.#notifyChange();
		return true;
	}

	cancelAll(filter?: AsyncJobFilter): void {
		for (const job of this.getRunningJobs(filter)) {
			if (this.cancel(job.id, filter)) this.#scheduleEviction(job);
		}
	}

	async waitForOwnerInFlightDeliveries(ownerId: string, options?: { timeoutMs?: number }): Promise<boolean> {
		const inFlight = this.#inFlightDeliveries
			.filter(delivery => delivery.ownerId === ownerId)
			.map(delivery => delivery.promise)
			.filter((promise): promise is Promise<void> => promise !== undefined);
		if (inFlight.length === 0) return true;
		const timeoutMs = Math.max(0, options?.timeoutMs ?? OWNER_SUBAGENT_SHUTDOWN_TIMEOUT_MS);
		let timedOut = false;
		await Promise.race([
			Promise.allSettled(inFlight),
			Bun.sleep(timeoutMs).then(() => {
				timedOut = true;
			}),
		]);
		return !timedOut;
	}
	async cancelAndSettleOwnerJobs(ownerId: string, options?: { timeoutMs?: number }): Promise<boolean> {
		const jobs = this.getAllJobs({ ownerId });
		const executions = new Set<AsyncJobExecution>();
		for (const job of jobs) {
			const execution = this.#executionsByJob.get(job);
			if (execution) {
				executions.add(execution);
				this.#cancelExactExecution(execution);
			}
		}
		for (const execution of this.#activeExecutions) {
			if (execution.job.ownerId !== ownerId) continue;
			executions.add(execution);
			this.#cancelExactExecution(execution);
		}
		const timeoutMs = Math.max(0, options?.timeoutMs ?? OWNER_SUBAGENT_SHUTDOWN_TIMEOUT_MS);
		let timedOut = false;
		await Promise.race([
			Promise.allSettled([...executions].map(execution => execution.physicalCompletion)),
			Bun.sleep(timeoutMs).then(() => {
				timedOut = true;
			}),
		]);
		const inFlight = this.#inFlightDeliveries
			.filter(delivery => delivery.ownerId === ownerId)
			.map(delivery => delivery.promise)
			.filter((promise): promise is Promise<void> => promise !== undefined);
		if (inFlight.length === 0) return !timedOut;
		let deliveryTimedOut = false;
		await Promise.race([
			Promise.allSettled(inFlight),
			Bun.sleep(timeoutMs).then(() => {
				deliveryTimedOut = true;
			}),
		]);
		return !timedOut && !deliveryTimedOut;
	}

	getLastDisposeDiagnostics(): AsyncJobDisposeDiagnostics {
		return { ...this.#lastDisposeDiagnostics, stuckJobIds: [...this.#lastDisposeDiagnostics.stuckJobIds] };
	}

	async #waitForAllWithDeadline(timeoutMs: number): Promise<{ completed: boolean; stuckJobIds: string[] }> {
		const executions = [...this.#activeExecutions];
		if (executions.length === 0) return { completed: true, stuckJobIds: [] };
		let timedOut = false;
		await Promise.race([
			Promise.allSettled(executions.map(execution => execution.physicalCompletion)),
			Bun.sleep(Math.max(0, timeoutMs)).then(() => {
				timedOut = true;
			}),
		]);
		if (!timedOut) return { completed: true, stuckJobIds: [] };
		return {
			completed: false,
			stuckJobIds: executions.filter(execution => !execution.physicallySettled).map(execution => execution.job.id),
		};
	}

	/**
	 * Subscribe to fold events. Fires once per successful `markBackgrounded`
	 * transition (never on the idempotent repeat), so a subscriber can publish
	 * exactly one `bash_folded` frame per fold. Listener errors are isolated.
	 */
	onFold(cb: (event: JobFoldEvent) => void): () => void {
		this.#foldListeners.add(cb);
		return () => {
			this.#foldListeners.delete(cb);
		};
	}

	/**
	 * Mark a job that was launched directly in the background (`bash` with
	 * `async: true`). It never had a foreground wait, so this is not a fold: no
	 * `foldReason` is recorded and no fold listener fires.
	 */
	markStartedInBackground(jobId: string, generation: string): boolean {
		const job = this.#jobs.get(jobId);
		if (!job || job.generation !== generation) return false;
		if (job.metadata?.backgrounded === true) return true;
		job.metadata = { ...job.metadata, backgrounded: true };
		for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
			if (delivery.jobId === jobId && delivery.generation === generation) delivery.backgrounded = true;
		}
		this.#notifyChange();
		return true;
	}

	/**
	 * Mark a running job as backgrounded (folded out of its foreground call).
	 * Read by getJobsSnapshot so folded work stays visible; safe to call twice.
	 * The first transition records `reason` and notifies fold listeners; a
	 * repeat keeps the original reason and emits nothing.
	 */
	markBackgrounded(jobId: string, generation: string, reason: FoldReason): boolean {
		const job = this.#jobs.get(jobId);
		if (!job || job.generation !== generation) return false;
		if (job.metadata?.backgrounded === true) return true;
		job.metadata = { ...job.metadata, backgrounded: true, foldReason: reason };
		for (const delivery of [...this.#deliveries, ...this.#inFlightDeliveries]) {
			if (delivery.jobId === jobId && delivery.generation === generation) {
				delivery.backgrounded = true;
				delivery.foldReason = reason;
			}
		}
		this.#notifyChange();
		const event: JobFoldEvent = { jobId, generation, reason };
		for (const cb of this.#foldListeners) {
			try {
				cb(event);
			} catch (error) {
				logger.warn("Async job fold listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return true;
	}

	async waitForAll(): Promise<void> {
		await Promise.all([...this.#activeExecutions].map(execution => execution.physicalCompletion));
	}

	async drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean> {
		const timeoutMs = options?.timeoutMs;
		const filter = options?.filter;
		const hasDeadline = timeoutMs !== undefined;
		const deadline = hasDeadline ? Date.now() + Math.max(timeoutMs, 0) : Number.POSITIVE_INFINITY;

		while (this.hasPendingDeliveries(filter)) {
			if (filter?.ownerId) {
				const delivered = await this.#deliverNextFiltered(filter, deadline);
				if (delivered) continue;
				return false;
			}
			const inFlightDeliveries = this.#filterInFlightDeliveries();
			if (inFlightDeliveries.length > 0 && this.#filterDeliveries().length === 0) {
				const delivered = await this.#waitForDeliveryPromise(inFlightDeliveries[0]?.promise, deadline);
				if (delivered) continue;
				return false;
			}

			this.#ensureDeliveryLoop();
			const loop = this.#deliveryLoop;
			if (!loop) {
				const pending = this.#filterDeliveries()[0];
				if (!pending) return true;
				const index = this.#deliveries.indexOf(pending);
				if (index >= 0) this.#deliveries.splice(index, 1);
				await this.#deliverDelivery(pending);
				continue;
			}

			if (!hasDeadline) {
				await loop;
				continue;
			}

			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				return false;
			}

			await Promise.race([loop, Bun.sleep(remainingMs)]);
			if (Date.now() >= deadline && this.hasPendingDeliveries(filter)) {
				return false;
			}
		}

		return true;
	}

	/** @internal Register before starting a move: cancellation can return before its rollback finishes. */
	beginPublicationCleanup(jobId: string): () => void {
		if (this.#registrationClosed) throw new Error("Cannot publish a task during shutdown");
		const completion = Promise.withResolvers<void>();
		this.#publicationCleanups.set(completion.promise, jobId);
		return () => {
			this.#publicationCleanups.delete(completion.promise);
			completion.resolve();
		};
	}

	async dispose(options?: { timeoutMs?: number }): Promise<boolean> {
		if (this.#disposePromise) return this.#disposePromise;
		const disposal = this.#disposeInternal(options);
		this.#disposePromise = disposal;
		return disposal;
	}

	async #disposeInternal(options?: { timeoutMs?: number }): Promise<boolean> {
		// Close registration FIRST, then run owner cleanups, and only then mark the
		// manager disposed. Setting #disposed before the cleanups made
		// #ensureDeliveryLoop a no-op, so a failure an owner cleanup settled through
		// failNow could never be drained -- it sat in the queue and vanished. Closing
		// registration keeps the original protection (cleanups cannot register fresh
		// work) without disabling delivery. Errors in cleanups are logged, never
		// escalated.
		const unsettledExecutionPromises = new Set<Promise<void>>();
		const jobIdsByPromise = new Map<Promise<void>, string>();
		for (const execution of this.#activeExecutions) {
			const promise = execution.physicalCompletion;
			unsettledExecutionPromises.add(promise);
			jobIdsByPromise.set(promise, execution.job.id);
			void promise.then(
				() => unsettledExecutionPromises.delete(promise),
				() => unsettledExecutionPromises.delete(promise),
			);
		}
		this.#registrationClosed = "dispose";
		this.#clearEvictionTimers();
		this.#runningOwnerCleanups = true;
		try {
			this.runOwnerCleanups();
		} finally {
			this.#runningOwnerCleanups = false;
		}
		this.cancelAll();
		for (const tombstone of this.#monitorTombstones.values()) {
			try {
				tombstone.purge();
			} catch (error) {
				logger.warn("Monitor tombstone purge failed during dispose", {
					jobId: tombstone.jobId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		this.#monitorTombstones.clear();
		const timeoutMs = options?.timeoutMs ?? 3_000;
		const disposalDeadline = Date.now() + Math.max(timeoutMs, 0);
		const waitResult = await this.#waitForAllWithDeadline(timeoutMs);
		// Registration closed before cancellation. No new publication may enter this set.
		if (this.#publicationCleanups.size > 0) {
			await Promise.race([
				Promise.all(this.#publicationCleanups.keys()),
				Bun.sleep(Math.max(0, disposalDeadline - Date.now())),
			]);
		}
		const remainingDeliveryMs = Math.max(0, disposalDeadline - Date.now());
		const drained = await this.drainDeliveries({ timeoutMs: remainingDeliveryMs });
		if (!drained) this.#projectUndeliveredDisposalFailures();
		for (const [promise, jobId] of this.#publicationCleanups) {
			unsettledExecutionPromises.add(promise);
			jobIdsByPromise.set(promise, jobId);
		}
		const retainedAuthority = new Set<Promise<void>>(unsettledExecutionPromises);
		for (const delivery of this.#inFlightDeliveries) {
			if (delivery.promise) retainedAuthority.add(delivery.promise);
		}
		this.#retainedDisposalCompletion = Promise.allSettled(retainedAuthority).then(() => {});
		const physicalStuckJobIds = [...unsettledExecutionPromises]
			.map(promise => jobIdsByPromise.get(promise))
			.filter((id): id is string => id !== undefined);
		const stuckJobIds = [...new Set([...waitResult.stuckJobIds, ...physicalStuckJobIds])];
		const disposalCompleted = waitResult.completed && drained && retainedAuthority.size === 0;
		this.#lastDisposeDiagnostics = {
			stuckJobIds,
			deliveriesDrained: disposalCompleted,
		};
		if (stuckJobIds.length > 0) {
			logger.warn("Async job manager dispose timed out waiting for jobs", { stuckJobIds });
		}
		this.#clearEvictionTimers();
		this.#disposed = true;
		this.#jobs.clear();
		this.#settledJobs.clear();
		this.#deliveries.length = 0;
		this.#inFlightDeliveries.length = 0;
		this.#deadLetteredDeliveries.clear();
		this.#evictedDeadLetters.clear();
		this.#parkedDeliveries.clear();
		this.#receiptClaims.clear();
		this.#externallySettled.clear();
		this.#deadLetteredDeliveryOwners.clear();
		this.#deadLetterOverflowByOwner.clear();
		this.#deadLetterOverflowRecordedAt.clear();
		this.#suppressedDeliveries.clear();
		this.#suppressedDeliveryJobIds.clear();
		this.#deliveryAckOwners.clear();
		this.#waitGenerationAliases.clear();
		this.#watchedJobs.clear();
		this.#watchedGenerations.clear();
		this.#outputState.clear();
		this.#ownerCleanups.clear();
		this.#subagentRecords.clear();
		this.#liveHandles.clear();
		this.#subagentProgress.clear();
		this.#resumeDescriptors.clear();
		this.#descriptorResumeRunners.clear();
		this.#descriptorResumeRunnerDescriptors.clear();
		this.#resumeQueue.length = 0;
		this.#ownerSubagentShutdownLeases.clear();
		this.#notifyChange();
		this.#changeListeners.clear();
		this.#foldListeners.clear();
		const releaseEndpointOwnership = (): void => {
			this.#disposalSettled = true;
			AsyncJobManager.unregisterManager(this);
			if (AsyncJobManager.instance() === this) AsyncJobManager.setInstance(undefined);
		};
		if (disposalCompleted) releaseEndpointOwnership();
		else void this.#retainedDisposalCompletion.then(releaseEndpointOwnership);
		return disposalCompleted;
	}

	awaitRetainedDisposalCompletion(): Promise<void> {
		return this.#retainedDisposalCompletion;
	}

	#projectUndeliveredDisposalFailures(): void {
		const retained = [...this.#deliveries, ...this.#inFlightDeliveries];
		for (const delivery of retained) {
			delivery.attempt = Math.max(1, delivery.attempt);
			delivery.lastError ??= "delivery did not settle before manager disposal deadline";
			this.#recordDeadLetterOrEvicted(delivery);
		}
	}

	#resolveJobId(preferredId?: string): string {
		preferredId = preferredId?.trim();
		if (!preferredId) {
			let candidate = 1;
			while (true) {
				const id = `bg_${candidate}`;
				// Never recycle an id that still has a queued or in-flight delivery: the
				// recycled record would give the pending old delivery a mismatched
				// generation and #deliverDelivery would silently discard it before
				// onJobComplete ever ran.
				if (!this.#jobs.has(id) && !this.#hasDeliveryCollisionForJobId(id)) {
					return id;
				}
				candidate += 1;
			}
		}

		const base = preferredId.trim();
		if (!this.#jobs.has(base) && !this.#hasDeliveryCollisionForJobId(base)) return base;

		let suffix = 2;
		let candidate = `${base}-${suffix}`;
		while (this.#jobs.has(candidate) || this.#hasDeliveryCollisionForJobId(candidate)) {
			suffix += 1;
			candidate = `${base}-${suffix}`;
		}
		return candidate;
	}

	#consumeAdmission(token: AsyncJobAdmission): boolean {
		if (token.manager !== this || this.#admissions.get(token) !== true) return false;
		this.#admissions.set(token, false);
		this.#pendingAdmissions -= 1;
		return true;
	}

	#scheduleEviction(job: AsyncJob): void {
		const jobId = job.id;
		if (this.#disposed || this.#jobs.get(jobId) !== job) return;
		this.#notifyChange();
		if (this.#disposed || this.#jobs.get(jobId) !== job) return;
		if (this.#retentionMs <= 0) {
			this.#evictJob(job);
			// The terminal notification above precedes eviction so consumers can see
			// the terminal transition; publish once more after the record disappears
			// so observers can project any delivery that still owns the generation.
			this.#notifyChange();
			return;
		}
		const existing = this.#evictionTimers.get(jobId);
		if (existing) {
			clearTimeout(existing);
		}
		const timer = setTimeout(() => {
			if (this.#evictionTimers.get(jobId) !== timer) return;
			this.#evictionTimers.delete(jobId);
			this.#evictJob(job);
			this.#notifyChange();
		}, this.#retentionMs);
		timer.unref();
		this.#evictionTimers.set(jobId, timer);
	}

	#evictJob(job: AsyncJob): void {
		const jobId = job.id;
		if (this.#jobs.get(jobId) !== job) return;
		this.#expireMonitorTombstones();
		this.#recordMonitorTombstone(job);
		const execution = this.#executionsByJob.get(job);
		if (execution) this.#retainOutputOwnershipForEvictedJob(job, execution);
		if (execution && !execution.physicallySettled) execution.pendingEvictionCleanup = true;
		else this.#finishEvictionCleanup(job);
		if (this.#jobs.get(jobId) !== job) return;
		const deadLetter = this.#deadLetteredDeliveries.get(jobId);
		const failure =
			job.deliveryFailure && (!deadLetter || deadLetter.generation === job.generation)
				? job.deliveryFailure
				: deadLetter && job.generation === deadLetter.generation
					? deadLetter
					: undefined;
		if (failure) {
			this.#evictedDeadLetters.set(job.generation, {
				jobId: job.id,
				generation: job.generation,
				ownerId: this.#deadLetteredDeliveryOwners.get(jobId) ?? job.ownerId,
				backgrounded: job.metadata?.backgrounded === true,
				attempt: failure.attempt,
				lastError: failure.lastError,
				recordedAt: Date.now(),
			});
			while (this.#evictedDeadLetters.size > MAX_EVICTED_DEAD_LETTERS) {
				const oldestGeneration = this.#evictedDeadLetters.keys().next().value;
				if (oldestGeneration === undefined) break;
				const oldest = this.#evictedDeadLetters.get(oldestGeneration);
				if (oldest) this.#recordDeadLetterOverflow(oldest.ownerId);
				this.#evictedDeadLetters.delete(oldestGeneration);
			}
		}
		if (this.#jobs.get(jobId) !== job) return;
		this.#jobs.delete(jobId);
		this.#settledJobs.delete(job);
		this.#deadLetteredDeliveries.delete(jobId);
		this.#deadLetteredDeliveryOwners.delete(jobId);
		this.#publishedTerminalGenerations.delete(job.generation);
		this.#outputState.delete(jobId);
	}

	#clearEvictionTimers(): void {
		for (const timer of this.#evictionTimers.values()) {
			clearTimeout(timer);
		}
		this.#evictionTimers.clear();
	}

	#filterDeliveries(filter?: AsyncJobFilter): AsyncJobDelivery[] {
		const ownerId = filter?.ownerId;
		if (!ownerId)
			return this.#deliveries.filter(delivery => !this.isDeliverySuppressed(delivery.jobId, delivery.generation));
		return this.#deliveries.filter(
			delivery => delivery.ownerId === ownerId && !this.isDeliverySuppressed(delivery.jobId, delivery.generation),
		);
	}

	#filterInFlightDeliveries(filter?: AsyncJobFilter): AsyncJobDelivery[] {
		const ownerId = filter?.ownerId;
		if (!ownerId)
			return this.#inFlightDeliveries.filter(
				delivery => !this.isDeliverySuppressed(delivery.jobId, delivery.generation),
			);
		return this.#inFlightDeliveries.filter(
			delivery => delivery.ownerId === ownerId && !this.isDeliverySuppressed(delivery.jobId, delivery.generation),
		);
	}

	#isDeliveryFenced(delivery: AsyncJobDelivery): boolean {
		return Boolean(delivery.ownerId && this.#isOwnerSubagentShutdownFenced(delivery.ownerId));
	}

	#hasDeliverable(): boolean {
		return this.#deliveries.some(
			delivery =>
				!this.isDeliverySuppressed(delivery.jobId, delivery.generation) && !this.#isDeliveryFenced(delivery),
		);
	}

	async #deliverNextFiltered(filter: AsyncJobFilter, deadline: number): Promise<boolean> {
		while (true) {
			let selected: AsyncJobDelivery | undefined;
			for (const delivery of this.#deliveries) {
				if (delivery.ownerId !== filter.ownerId) continue;
				if (this.isDeliverySuppressed(delivery.jobId, delivery.generation) || this.#isDeliveryFenced(delivery))
					continue;
				if (!selected || delivery.nextAttemptAt < selected.nextAttemptAt) {
					selected = delivery;
				}
			}

			if (!selected) {
				const inFlight = this.#filterInFlightDeliveries(filter);
				if (inFlight.length === 0) return this.#filterDeliveries(filter).length === 0;
				return this.#waitForDeliveryPromise(inFlight[0]?.promise, deadline);
			}

			const now = Date.now();
			if (selected.nextAttemptAt > now) {
				if (selected.nextAttemptAt > deadline) return false;
				await Bun.sleep(selected.nextAttemptAt - now);
				continue;
			}

			const index = this.#deliveries.indexOf(selected);
			if (index === -1) continue;
			this.#deliveries.splice(index, 1);
			if (this.isDeliverySuppressed(selected.jobId, selected.generation)) continue;

			return this.#waitForDeliveryPromise(this.#deliverDelivery(selected), deadline);
		}
	}

	#isDeliveryAcknowledged(jobId: string, generation?: string): boolean {
		if (generation !== undefined) return this.#suppressedDeliveries.has(generation);
		for (const suppressedJobId of this.#suppressedDeliveryJobIds.values()) {
			if (suppressedJobId === jobId) return true;
		}
		return false;
	}

	#suppressDelivery(jobId: string | null, generation: string): void {
		this.#suppressedDeliveries.add(generation);
		if (jobId !== null) this.#suppressedDeliveryJobIds.set(generation, jobId);
	}

	isDeliverySuppressed(jobId: string, generation?: string): boolean {
		const watchedGeneration = generation ?? this.#jobs.get(jobId)?.generation;
		return (
			this.#isDeliveryAcknowledged(jobId, generation) ||
			(this.#watchedJobs.get(jobId) ?? 0) > 0 ||
			(watchedGeneration !== undefined && (this.#watchedGenerations.get(watchedGeneration) ?? 0) > 0)
		);
	}

	#pruneEvictedDeadLetters(): void {
		for (const jobId of this.#deadLetteredDeliveries.keys()) {
			if (this.#jobs.has(jobId)) continue;
			this.#deadLetteredDeliveries.delete(jobId);
			this.#deadLetteredDeliveryOwners.delete(jobId);
		}
	}

	/** Whether any queued or in-flight delivery still targets `jobId`. */
	#hasPendingDeliveryForJobId(jobId: string): boolean {
		return (
			this.#deliveries.some(delivery => delivery.jobId === jobId) ||
			this.#inFlightDeliveries.some(delivery => delivery.jobId === jobId)
		);
	}

	/** Whether a retained delivery generation already claims `jobId`. */
	#hasDeliveryCollisionForJobId(jobId: string): boolean {
		for (const { barrier } of this.#awaitedOwners.values()) {
			if (barrier.hasJobId(jobId)) return true;
		}
		if (this.#hasPendingDeliveryForJobId(jobId)) return true;
		for (const parked of this.#parkedDeliveries.values()) {
			if (parked.jobId === jobId) return true;
		}
		for (const claim of this.#receiptClaims.values()) {
			if (claim.jobId === jobId) return true;
		}
		for (const suppressedJobId of this.#suppressedDeliveryJobIds.values()) {
			if (suppressedJobId === jobId) return true;
		}
		if (this.#deadLetteredDeliveries.has(jobId)) return true;
		for (const entry of this.#evictedDeadLetters.values()) {
			if (entry.jobId === jobId) return true;
		}
		return false;
	}

	/** Drop suppression projections once no retained state can deliver the generation. */
	#pruneSuppressedDeliveries(): void {
		for (const generation of this.#suppressedDeliveries) {
			let jobRetainsGeneration = false;
			for (const job of this.#jobs.values()) {
				if (job.generation === generation) {
					jobRetainsGeneration = true;
					break;
				}
			}
			if (jobRetainsGeneration) continue;
			if (this.#deliveries.some(delivery => delivery.generation === generation)) continue;
			if (this.#inFlightDeliveries.some(delivery => delivery.generation === generation)) continue;
			if (this.#parkedDeliveries.has(generation) || this.#receiptClaims.has(generation)) continue;
			if ([...this.#deadLetteredDeliveries.values()].some(entry => entry.generation === generation)) continue;
			if (this.#evictedDeadLetters.has(generation)) continue;
			this.#suppressedDeliveries.delete(generation);
			this.#suppressedDeliveryJobIds.delete(generation);
		}
	}

	/**
	 * Record a retry-cap failure whose job record is already gone.
	 *
	 * Ordering mirrors {@link AsyncJobManager.prototype} `#recordDeadLetter`:
	 * insert, retire the exact owned tuple, then trim. Retiring before the trim
	 * means a later trimmed entry can never strand registry authority.
	 */
	#recordEvictedDeadLetter(delivery: AsyncJobDelivery): void {
		this.#evictedDeadLetters.delete(delivery.generation);
		this.#evictedDeadLetters.set(delivery.generation, {
			jobId: delivery.jobId,
			generation: delivery.generation,
			ownerId: delivery.ownerId,
			backgrounded: delivery.backgrounded,
			attempt: delivery.attempt,
			lastError: delivery.lastError,
			recordedAt: Date.now(),
		});
		retireOwnedRegistrationForDeadLetter(AsyncJobManager.endpointIdOf(this), delivery.jobId, delivery.generation);
		while (this.#evictedDeadLetters.size > MAX_EVICTED_DEAD_LETTERS) {
			const oldestGeneration = this.#evictedDeadLetters.keys().next().value;
			if (oldestGeneration === undefined) return;
			const oldest = this.#evictedDeadLetters.get(oldestGeneration);
			if (oldest) this.#recordDeadLetterOverflow(oldest.ownerId);
			this.#evictedDeadLetters.delete(oldestGeneration);
		}
	}

	#recordDeadLetter(delivery: AsyncJobDelivery): void {
		this.#pruneEvictedDeadLetters();
		const currentJob = this.#jobs.get(delivery.jobId);
		if (!currentJob || currentJob.generation !== delivery.generation) return;
		const recordedAt = Date.now();
		currentJob.deliveryFailure = { attempt: delivery.attempt, lastError: delivery.lastError, recordedAt };
		this.#deadLetteredDeliveries.delete(delivery.jobId);
		this.#deadLetteredDeliveryOwners.delete(delivery.jobId);
		this.#deadLetteredDeliveries.set(delivery.jobId, {
			jobId: delivery.jobId,
			generation: delivery.generation,
			attempt: delivery.attempt,
			lastError: delivery.lastError,
			recordedAt,
		});
		this.#deadLetteredDeliveryOwners.set(delivery.jobId, delivery.ownerId);
		// The dead-lettered delivery never injects a message and has no later
		// consumption boundary: retire the exact owned registration so the
		// terminal tuple does not occupy the global registries until a future
		// job-record eviction makes it invisible to settlement scans (review
		// thread P2).
		retireOwnedRegistrationForDeadLetter(AsyncJobManager.endpointIdOf(this), delivery.jobId, delivery.generation);
		while (this.#deadLetteredDeliveries.size > MAX_DEAD_LETTERED_DELIVERIES) {
			const oldestJobId = this.#deadLetteredDeliveries.keys().next().value;
			if (oldestJobId === undefined) return;
			this.#deadLetteredDeliveries.delete(oldestJobId);
			this.#deadLetteredDeliveryOwners.delete(oldestJobId);
		}
		this.#notifyChange();
	}

	#recordDeadLetterOverflow(ownerId: string | undefined): void {
		if (ownerId === undefined || this.#deadLetterOverflowByOwner.has(ownerId)) {
			this.#deadLetterOverflowByOwner.set(ownerId, (this.#deadLetterOverflowByOwner.get(ownerId) ?? 0) + 1);
			if (!this.#deadLetterOverflowRecordedAt.has(ownerId))
				this.#deadLetterOverflowRecordedAt.set(ownerId, Date.now());
			return;
		}

		const namedOwners = [...this.#deadLetterOverflowByOwner.keys()].filter((key): key is string => key !== undefined);
		if (namedOwners.length >= this.#maxDeadLetterOverflowOwners) {
			const oldestOwner = namedOwners[0];
			if (oldestOwner !== undefined) {
				const oldestCount = this.#deadLetterOverflowByOwner.get(oldestOwner) ?? 0;
				const oldestRecordedAt = this.#deadLetterOverflowRecordedAt.get(oldestOwner);
				this.#deadLetterOverflowByOwner.delete(oldestOwner);
				this.#deadLetterOverflowRecordedAt.delete(oldestOwner);
				this.#deadLetterOverflowByOwner.set(
					undefined,
					(this.#deadLetterOverflowByOwner.get(undefined) ?? 0) + oldestCount,
				);
				const unknownRecordedAt = this.#deadLetterOverflowRecordedAt.get(undefined);
				if (oldestRecordedAt !== undefined) {
					this.#deadLetterOverflowRecordedAt.set(
						undefined,
						unknownRecordedAt === undefined ? oldestRecordedAt : Math.min(unknownRecordedAt, oldestRecordedAt),
					);
				}
			}
		}
		this.#deadLetterOverflowByOwner.set(ownerId, 1);
		this.#deadLetterOverflowRecordedAt.set(ownerId, Date.now());
	}

	#recordDeadLetterOrEvicted(delivery: AsyncJobDelivery): void {
		const currentJob = this.#jobs.get(delivery.jobId);
		if (currentJob?.generation === delivery.generation) this.#recordDeadLetter(delivery);
		else this.#recordEvictedDeadLetter(delivery);
	}

	#enqueueDelivery(jobId: string, text: string): void {
		const job = this.#jobs.get(jobId);
		if (job?.awaited) return;
		if (!job || this.#isDeliveryAcknowledged(jobId, job.generation)) return;
		const deliveryText = this.#boundedDeliveryText(text);
		this.#deliveries.push({
			jobId,
			generation: job.generation,
			job,
			kind: job.type,
			label: job.label,
			status: job.status,
			backgrounded: job.metadata?.backgrounded === true,
			foldReason: job.metadata?.foldReason,
			text: deliveryText.text,
			originalBytes: deliveryText.originalBytes,
			truncated: deliveryText.truncated,
			attempt: 0,
			nextAttemptAt: Date.now(),
			ownerId: job.ownerId,
			retryDuringDispose: this.#runningOwnerCleanups,
		});
		while (this.#deliveries.length > DEFAULT_MAX_DELIVERY_QUEUE) {
			const dropped = this.#deliveries.shift();
			if (dropped) this.#recordDeadLetterOrEvicted(dropped);
		}
		this.#notifyChange();
		this.#ensureDeliveryLoop();
	}

	#boundedDeliveryText(text: string): { text: string; originalBytes?: number; truncated?: boolean } {
		const bytes = Buffer.byteLength(text, "utf8");
		if (bytes <= DELIVERY_MAX_TEXT_BYTES) return { text };
		const head = sliceTextToUtf8ByteLength(text, DELIVERY_PREVIEW_HEAD_BYTES);
		const tailStart = Math.max(0, bytes - DELIVERY_PREVIEW_TAIL_BYTES);
		const tail = sliceTextAfterUtf8ByteOffset(text, tailStart);
		return {
			text: `${head}\n\n[async delivery output truncated from ${bytes} bytes]\n\n${tail}`,
			originalBytes: bytes,
			truncated: true,
		};
	}

	#boundedDeliveryErrorText(text: string): string {
		const bytes = Buffer.byteLength(text, "utf8");
		if (bytes <= DELIVERY_MAX_TEXT_BYTES) return text;
		const marker = ` [async delivery error truncated from ${bytes} bytes]`;
		const prefixBytes = Math.max(0, DELIVERY_MAX_TEXT_BYTES - Buffer.byteLength(marker, "utf8"));
		return `${sliceTextToUtf8ByteLength(text, prefixBytes)}${marker}`;
	}

	#ensureDeliveryLoop(): void {
		if (this.#disposed) return;
		if (this.#deliveryLoop) {
			return;
		}

		const completion = Promise.withResolvers<void>();
		const promise = completion.promise;
		this.#deliveryLoop = promise;
		const operation = this.#runDeliveryLoop()
			.catch(error => {
				logger.error("Async job delivery loop crashed", { error: String(error) });
			})
			.finally(() => {
				if (this.#deliveryLoop === promise) {
					this.#deliveryLoop = undefined;
					if (!this.#disposed && this.#hasDeliverable()) {
						this.#ensureDeliveryLoop();
					}
				}
			});
		void operation.then(completion.resolve, completion.reject);
	}

	async #runDeliveryLoop(): Promise<void> {
		while (this.#deliveries.length > 0) {
			const delivery = this.#deliveries.find(
				candidate =>
					!this.isDeliverySuppressed(candidate.jobId, candidate.generation) && !this.#isDeliveryFenced(candidate),
			);
			if (!delivery) return;
			const waitMs = delivery.nextAttemptAt - Date.now();
			if (waitMs > 0) {
				await Bun.sleep(waitMs);
			}
			const index = this.#deliveries.indexOf(delivery);
			if (index === -1) continue;
			if (this.isDeliverySuppressed(delivery.jobId, delivery.generation) || this.#isDeliveryFenced(delivery))
				continue;

			this.#deliveries.splice(index, 1);
			await this.#deliverDelivery(delivery);
		}
	}

	#deliverDelivery(delivery: AsyncJobDelivery): Promise<void> {
		const completion = Promise.withResolvers<void>();
		delivery.promise = completion.promise;
		this.#inFlightDeliveries.push(delivery);
		const operation = (async () => {
			this.#notifyChange();
			try {
				const currentJob = this.#jobs.get(delivery.jobId);
				if (currentJob && currentJob.generation !== delivery.generation) return;
				if (this.#isDeliveryAcknowledged(delivery.jobId, delivery.generation)) return;
				await this.#onJobComplete(delivery.jobId, delivery.text, delivery.job);
			} catch (error) {
				delivery.attempt += 1;
				delivery.lastError = this.#boundedDeliveryErrorText(error instanceof Error ? error.message : String(error));
				if (this.#disposed) {
					logger.warn("Async job completion delivery dropped after manager disposal", {
						jobId: delivery.jobId,
						attempt: delivery.attempt,
						error: delivery.lastError,
					});
				} else if (delivery.attempt >= DELIVERY_MAX_ATTEMPTS) {
					// Record the failure in the bounded scalar map when its job record has
					// already been evicted; otherwise #recordDeadLetter is pruned by record
					// existence and the terminal failure would become invisible.
					this.#recordDeadLetterOrEvicted(delivery);
					logger.warn("Async job completion delivery reached retry cap", {
						jobId: delivery.jobId,
						attempt: delivery.attempt,
						error: delivery.lastError,
					});
				} else {
					delivery.nextAttemptAt = Date.now() + this.#getRetryDelay(delivery.attempt);
					const currentJob = this.#jobs.get(delivery.jobId);
					// An evicted record must not end retry eligibility: dispatch already
					// uses the retained delivery.job when #jobs no longer holds the record,
					// so only a PRESENT superseding generation discards.
					if (
						(currentJob === undefined || currentJob.generation === delivery.generation) &&
						!this.#isDeliveryAcknowledged(delivery.jobId, delivery.generation)
					) {
						this.#deliveries.push(delivery);
						this.#notifyChange();
					}
					logger.warn("Async job completion delivery failed", {
						jobId: delivery.jobId,
						attempt: delivery.attempt,
						nextRetryAt: delivery.nextAttemptAt,
						error: delivery.lastError,
					});
				}
			} finally {
				const index = this.#inFlightDeliveries.indexOf(delivery);
				if (index !== -1) this.#inFlightDeliveries.splice(index, 1);
				this.#notifyChange();
				if (!this.#disposed && this.#hasDeliverable()) this.#ensureDeliveryLoop();
			}
		})();
		void operation.then(completion.resolve, completion.reject);
		return completion.promise;
	}

	async #waitForDeliveryPromise(promise: Promise<void> | undefined, deadline: number): Promise<boolean> {
		// Missing an enrolled in-flight future is uncertainty, never evidence of
		// successful settlement.
		if (!promise) return false;
		if (deadline === Number.POSITIVE_INFINITY) {
			await promise;
			return true;
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) return false;
		let timedOut = false;
		await Promise.race([
			promise,
			Bun.sleep(remainingMs).then(() => {
				timedOut = true;
			}),
		]);
		return !timedOut;
	}

	#getRetryDelay(attempt: number): number {
		const exp = Math.min(Math.max(attempt - 1, 0), 8);
		const backoffMs = DELIVERY_RETRY_BASE_MS * 2 ** exp;
		const jitterMs = Math.floor(Math.random() * DELIVERY_RETRY_JITTER_MS);
		return Math.min(DELIVERY_RETRY_MAX_MS, backoffMs + jitterMs);
	}
}
