import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as util from "node:util";

import { toError } from "@gajae-code/utils";
import {
	CONFINED_SESSION_VERSION,
	isSupportedSessionHeader,
	isSupportedSessionVersion,
} from "../sdk/session-readonly/format";
import {
	canonicalDeviceId,
	captureManagedFilePrefixNoFollow,
	identity,
	type ManagedFileSnapshot,
	sameIdentity,
} from "../sdk/session-readonly/inspection";
import type { ManagedScope } from "../sdk/session-readonly/scope";
import type { SessionStorageSnapshot } from "../sdk/session-readonly/storage";
import { LegacyArtifactGcFence } from "./internal/legacy-artifact-gc-fence";
import type {
	ManagedGcSessionRetirementReceipt,
	ManagedGcSessionRetirementTarget,
} from "./internal/managed-gc-retirement-codec";
import {
	bindManagedGcSessionRetirementTarget,
	ManagedGcArtifactJournal,
	managedGcProtocolScopeInspectorForScope,
	managedGcReceiptTargetMatches,
	managedScopePlatform,
	publishManagedGcSessionRetirementReceipt,
	readManagedGcSessionRetirementReceiptReadOnly,
	taskArtifactOwnerStorageContextForScope,
} from "./internal/managed-session-scope";
import { captureTaskArtifactOwnerDeletionEvidence } from "./internal/task-artifact-owner-access";
import {
	hasSiblingTaskArtifactOwnerTranscript,
	taskArtifactOwnerLocatorFromTranscriptBytes,
} from "./internal/task-artifact-owner-transcript";
import { parseFilesystemScope } from "./session-confinement";
import {
	type FileSessionStorage,
	SessionDeleteVerificationError,
	type SessionStorageFileIdentity,
	type VerifiedSessionDeleteTarget,
} from "./session-storage";
import { parseFirstJsonlLine } from "./session-transcript-header";
import {
	sameTaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerLocator,
	type TaskArtifactOwnerRetirementContinuation,
	type TaskArtifactOwnerRetirementOutcome,
	type TaskArtifactOwnerStorageContext,
} from "./task-artifact-owner-codec";
import {
	retireTaskArtifactOwner,
	verifyTaskArtifactOwnerPhysicalRetirement,
	verifyTaskArtifactOwnerRetirementContinuation,
} from "./task-artifact-owner-retirement";

export interface SessionRetirementContinuation {
	readonly managedScope: ManagedScope;
	readonly journal?: ManagedGcArtifactJournal;
}

/** Bounded header prefix for destructive-GC format checks; mirrors the read-only list cap. */
const SESSION_FORMAT_HEADER_MAX_BYTES = 64 * 1024;

type SessionTranscriptFormatInspection =
	| { kind: "supported"; cwd: string; recheck: () => string | undefined }
	| { kind: "unsupported"; reason: string }
	| { kind: "failed"; reason: "transcript_header_check_failed" | "artifact_namespace_check_failed" };

/**
 * Why a header is outside the format this build's destructive retirement may
 * touch, or undefined when it is supported. Legacy v3/v5 and confined v6
 * headers pass; future versions, version/scope contradictions and malformed
 * scope fields fail closed with a stable reason.
 */
function unsupportedSessionFormatReason(header: Record<string, unknown>): string | undefined {
	const scope = header.filesystemScope;
	if (scope !== undefined && parseFilesystemScope(scope) === undefined) return "transcript_invalid_filesystem_scope";
	if (header.version !== undefined && !isSupportedSessionVersion(header.version))
		return "transcript_unsupported_session_version";
	if (!isSupportedSessionHeader(header)) return "transcript_filesystem_scope_mismatch";
	if (scope === "cwd" && header.version !== CONFINED_SESSION_VERSION) return "transcript_filesystem_scope_mismatch";
	return undefined;
}

/**
 * Bounded, no-follow header check for artifacts GC is otherwise about to
 * reclaim. Only the first line of the bounded prefix is parsed; any open, parse
 * or short-line failure is reported as failed so the caller keeps artifacts.
 */
export function inspectSessionTranscriptFormatBounded(
	transcriptPath: string,
	guard: LegacyArtifactGcFence,
): SessionTranscriptFormatInspection {
	let snapshot: ManagedFileSnapshot;
	try {
		snapshot = captureManagedFilePrefixNoFollow(transcriptPath, SESSION_FORMAT_HEADER_MAX_BYTES);
	} catch {
		return { kind: "failed", reason: "transcript_header_check_failed" };
	}
	const lineEnd = snapshot.bytes.indexOf(0x0a);
	if (lineEnd < 0) return { kind: "failed", reason: "transcript_header_check_failed" };
	const header = parseFirstJsonlLine(snapshot.bytes.subarray(0, lineEnd));
	if (header?.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string")
		return { kind: "failed", reason: "transcript_header_check_failed" };
	const reason = unsupportedSessionFormatReason(header);
	if (reason) return { kind: "unsupported", reason };
	const fence = guard.recheck(transcriptPath);
	if (fence === "artifact_namespace_check_failed") return { kind: "failed", reason: fence };
	if (fence) return { kind: "unsupported", reason: fence };
	const expected = snapshot.identity;
	return {
		kind: "supported",
		cwd: header.cwd,
		recheck() {
			try {
				const current = fs.lstatSync(transcriptPath, { bigint: true });
				if (!current.isFile() || current.isSymbolicLink() || !sameIdentity(expected, identity(current)))
					return "transcript_changed";
			} catch {
				return "transcript_changed";
			}
			return guard.recheck(transcriptPath);
		},
	};
}

/**
 * Outcome of a disk-retention retirement attempt.
 *
 * `kept` means the transcript survived and nothing of the session was
 * destroyed, with the exact reason so `gjc gc --disk` can report it.
 * `cleanup_pending` means the delete authority already detached or removed the
 * session's artifact tree (or quarantined the transcript) before it stopped:
 * the record survives, the session does not, and a caller must NOT report that
 * as an ordinary keep. `effect_unknown` means a prepared receipt cannot tell
 * us whether artifact deletion took effect. It is not evidence of loss.
 */
export type SessionRetirementOutcome =
	| IndeterminateArtifactPhase
	| { kind: "retired"; taskArtifactOwnerRetired?: true }
	| { kind: "kept"; reason: string }
	| {
			kind: "cleanup_pending";
			reason: string;
			phase?: "artifacts" | "transcript";
			taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
			taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
			taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
			taskArtifactOwnerPayloadRetired?: true;
			taskArtifactOwnerNamespaceRetained?: true;
			taskArtifactOwnerRetired?: true;
	  };

type IndeterminateArtifactPhase = {
	kind: "effect_unknown";
	phase: "artifacts";
	reason: string;
} & OwnerRetirementFields;

/** A retirement that cleared every precondition the retention pass itself owns. */
type SessionRetirementPlan =
	| IndeterminateArtifactPhase
	| {
			kind: "retirable";
			target: VerifiedSessionDeleteTarget & {
				legacyArtifactGcFence: LegacyArtifactGcFence;
				plannedArtifactsPath: string;
			};
			artifactsPresent: boolean;
			taskArtifactOwnerLocator?: TaskArtifactOwnerLocator;
			gcContinuationReceipt?: ManagedGcSessionRetirementReceipt;
	  }
	| { kind: "owner_shared"; reason: string; gcContinuationReceipt?: ManagedGcSessionRetirementReceipt }
	| { kind: "cleanup_pending"; reason: string; gcContinuationReceipt: ManagedGcSessionRetirementReceipt }
	| { kind: "kept"; reason: string };

type OwnerRetirementFields = {
	taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
	taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
	taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
	taskArtifactOwnerPayloadRetired?: true;
	taskArtifactOwnerNamespaceRetained?: true;
	taskArtifactOwnerRetired?: true;
};

export type SessionRetirementProbeOutcome =
	| IndeterminateArtifactPhase
	| Extract<SessionRetirementOutcome, { kind: "cleanup_pending" }>
	| {
			kind: "retirable";
			taskArtifactOwnerDeletionEvidence?: TaskArtifactOwnerDeletionEvidence;
			taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
			taskArtifactOwnerRetired?: true;
			taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
			taskArtifactOwnerPayloadRetired?: true;
			taskArtifactOwnerNamespaceRetained?: true;
	  }
	| { kind: "kept"; reason: string };

function isWithinPath(root: string, target: string): boolean {
	const relative = path.relative(path.resolve(root), path.resolve(target));
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function sameTranscriptIdentity(
	left: SessionStorageFileIdentity,
	right: SessionStorageFileIdentity,
	platform: NodeJS.Platform,
): boolean {
	return (
		canonicalDeviceId(left.dev, platform) === canonicalDeviceId(right.dev, platform) &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.sha256 === right.sha256
	);
}

function sameEvidence(left: TaskArtifactOwnerDeletionEvidence, right: TaskArtifactOwnerDeletionEvidence): boolean {
	return sameTaskArtifactOwnerDeletionEvidence(left, right);
}

function targetFromReceipt(receipt: ManagedGcSessionRetirementReceipt): ManagedGcSessionRetirementTarget {
	return {
		transcriptPath: receipt.transcriptPath,
		sessionId: receipt.sessionId,
		cwd: receipt.cwd,
		transcriptIdentity: receipt.transcriptIdentity,
		taskArtifactOwnerLocator: receipt.taskArtifactOwnerLocator,
	};
}

function ownerOutcomeFields(
	evidence: TaskArtifactOwnerDeletionEvidence,
	outcome: TaskArtifactOwnerRetirementOutcome | undefined,
	ownerRetired: boolean,
): OwnerRetirementFields {
	return {
		taskArtifactOwnerDeletionEvidence: evidence,
		...(outcome ? { taskArtifactOwnerRetirementOutcome: outcome } : {}),
		...(outcome && outcome.kind !== "completed"
			? { taskArtifactOwnerRetirementContinuation: outcome.continuation }
			: {}),
		...(outcome?.kind === "payload_retired"
			? { taskArtifactOwnerPayloadRetired: true as const, taskArtifactOwnerNamespaceRetained: true as const }
			: {}),
		...(ownerRetired ? { taskArtifactOwnerRetired: true as const } : {}),
	};
}

function planRetirementOutcome(
	plan: Extract<SessionRetirementPlan, { kind: "retirable" }>,
): SessionRetirementProbeOutcome {
	const receipt = plan.gcContinuationReceipt;
	const outcome = receipt?.taskArtifactOwnerRetirementOutcome;
	return {
		kind: "retirable",
		...(receipt ? { taskArtifactOwnerDeletionEvidence: receipt.taskArtifactOwnerDeletionEvidence } : {}),
		...(outcome ? { taskArtifactOwnerRetirementOutcome: outcome } : {}),
		...(receipt?.state === "owner_retired" ? { taskArtifactOwnerRetired: true as const } : {}),
		...(outcome && outcome.kind !== "completed"
			? { taskArtifactOwnerRetirementContinuation: outcome.continuation }
			: {}),
		...(outcome?.kind === "payload_retired"
			? { taskArtifactOwnerPayloadRetired: true as const, taskArtifactOwnerNamespaceRetained: true as const }
			: {}),
	};
}

/**
 * Evaluate the preconditions retirement owns — the transcript must be readable
 * and carry a usable session header — and bind the delete target to the exact
 * bytes just read. Nothing here mutates the store.
 */
async function planSessionRetirement(
	storage: FileSessionStorage,
	sessionsRoot: string,
	transcriptPath: string,
	guard: LegacyArtifactGcFence,
	continuation?: SessionRetirementContinuation,
): Promise<SessionRetirementPlan> {
	let snapshot: SessionStorageSnapshot;
	try {
		snapshot = storage.readSnapshotSync(transcriptPath);
	} catch (err) {
		return { kind: "kept", reason: `transcript_unreadable: ${toError(err).message}` };
	}

	const header = parseFirstJsonlLine(snapshot.bytes);
	if (header?.type !== "session" || typeof header.id !== "string" || typeof header.cwd !== "string") {
		return { kind: "kept", reason: "transcript_header_unusable" };
	}
	const formatReason = unsupportedSessionFormatReason(header) ?? guard.recheck(transcriptPath);
	// An older collector may already have completed a destructive phase.
	// Report that exact journal without advancing it or validating new effects.
	if (formatReason && !continuation) return { kind: "kept", reason: formatReason };

	// The verified delete authority only unlinks a single-link transcript, so a
	// hard-linked one can never be retired. Refusing here keeps the dry run from
	// promising bytes prune cannot release, and — because this runs before the
	// artifact phase — keeps a doomed retirement from destroying its artifacts.
	if (snapshot.stat.nlink === undefined || snapshot.stat.nlink !== 1n) {
		return { kind: "kept", reason: "transcript_not_single_link" };
	}

	let ownerLocator: TaskArtifactOwnerLocator | undefined;
	try {
		ownerLocator = taskArtifactOwnerLocatorFromTranscriptBytes(snapshot.bytes, header.id);
	} catch (error) {
		return { kind: "kept", reason: `task_artifact_owner_locator_invalid: ${toError(error).message}` };
	}

	let ownerContext: TaskArtifactOwnerStorageContext | undefined;
	let ownerEvidence: TaskArtifactOwnerDeletionEvidence | undefined;
	let gcContinuationReceipt: ManagedGcSessionRetirementReceipt | undefined;
	let managedTarget: ManagedGcSessionRetirementTarget | undefined;
	let partialReceipt: ManagedGcSessionRetirementReceipt | undefined;
	const continuationRefusal = (reason: string): SessionRetirementPlan =>
		partialReceipt
			? { kind: "cleanup_pending", reason, gcContinuationReceipt: partialReceipt }
			: { kind: "kept", reason };
	guard.verifyTranscript(transcriptPath);
	guard.verifyDescendants();
	if (guard.reserved) return { kind: "kept", reason: "retirement_journal_protected" };
	if (formatReason && !ownerLocator) return { kind: "kept", reason: formatReason };
	// A replacement transcript without a locator must not bypass a prior
	// owner's journal or a failed discovery by taking the ordinary delete path.
	const historical = !continuation && /^v2-[a-z2-7]{52}$/iu.test(path.basename(path.dirname(transcriptPath)));
	if (!ownerLocator) {
		// Historical scopes without a live workspace cannot acquire journal
		// authority. Only a transcript-only deletion can proceed there.
		if (historical) {
			if (!guard.verifyHistoricalAbsence || guard.recheckRemoved(transcriptPath))
				return { kind: "kept", reason: "retirement_journal_protected" };
			try {
				guard.verifyHistoricalAbsence();
			} catch {
				return { kind: "kept", reason: "retirement_journal_protected" };
			}
		}
		if (
			guard.retirementPending ||
			(continuation &&
				(continuation.journal ?? new ManagedGcArtifactJournal()).isProtected(
					continuation.managedScope,
					transcriptPath,
				))
		) {
			guard.protectRetirementFiles();
			return { kind: "kept", reason: "retirement_journal_protected" };
		}
	}
	if (ownerLocator) {
		if (!continuation) return { kind: "kept", reason: "task_artifact_owner_context_missing" };
		try {
			ownerContext = taskArtifactOwnerStorageContextForScope(continuation.managedScope);
			if (path.resolve(ownerContext.sessionsRoot) !== path.resolve(sessionsRoot))
				return { kind: "kept", reason: "task_artifact_owner_root_mismatch" };
			managedTarget = bindManagedGcSessionRetirementTarget(continuation.managedScope, transcriptPath);
			const platform = managedScopePlatform(continuation.managedScope);
			const snapshotIdentity: SessionStorageFileIdentity = {
				dev: canonicalDeviceId(snapshot.stat.dev, platform),
				ino: snapshot.stat.ino,
				nlink: snapshot.stat.nlink,
				size: snapshot.stat.size,
				mtimeNs: snapshot.stat.mtimeNs,
				sha256: crypto.createHash("sha256").update(snapshot.bytes).digest("hex"),
			};
			if (
				managedTarget.sessionId !== header.id ||
				managedTarget.cwd !== header.cwd ||
				!sameTranscriptIdentity(managedTarget.transcriptIdentity, snapshotIdentity, platform) ||
				!util.isDeepStrictEqual(managedTarget.taskArtifactOwnerLocator, ownerLocator)
			)
				return { kind: "kept", reason: "task_artifact_owner_continuation_transcript_replaced" };
			continuation.journal?.assertRoles(continuation.managedScope);
			gcContinuationReceipt = await readManagedGcSessionRetirementReceiptReadOnly(
				continuation.managedScope,
				transcriptPath,
				guard,
			);
			if (gcContinuationReceipt) {
				if (!managedGcReceiptTargetMatches(continuation.managedScope, gcContinuationReceipt, managedTarget))
					return { kind: "kept", reason: "task_artifact_owner_continuation_transcript_replaced" };
				ownerLocator = gcContinuationReceipt.taskArtifactOwnerLocator;
				if (gcContinuationReceipt.artifactsRemoved) partialReceipt = gcContinuationReceipt;
			}
			if (formatReason) {
				// A previous collector could have crashed after deletion but before
				// recording artifacts_removed. Never replay or infer loss from absence.
				if (gcContinuationReceipt?.state === "prepared") return unknownPreparedEffect(formatReason);
				return continuationRefusal(formatReason);
			}
			if (gcContinuationReceipt) {
				ownerEvidence = gcContinuationReceipt.taskArtifactOwnerDeletionEvidence;
				if (!ownerEvidence) return continuationRefusal("task_artifact_owner_continuation_evidence_missing");
				if (gcContinuationReceipt.state === "prepared" || gcContinuationReceipt.state === "artifacts_removed") {
					const currentEvidence = captureTaskArtifactOwnerDeletionEvidence(ownerContext, header.id, ownerLocator);
					if (!currentEvidence || !sameEvidence(currentEvidence, ownerEvidence))
						return continuationRefusal("task_artifact_owner_continuation_evidence_mismatch");
				} else if (gcContinuationReceipt.state === "owner_pending") {
					const outcome = gcContinuationReceipt.taskArtifactOwnerRetirementOutcome;
					if (!outcome || outcome.kind === "completed")
						return continuationRefusal("task_artifact_owner_continuation_outcome_mismatch");
					verifyTaskArtifactOwnerRetirementContinuation(ownerContext, ownerEvidence, outcome.continuation);
				} else {
					const outcome = gcContinuationReceipt.taskArtifactOwnerRetirementOutcome;
					if (outcome?.kind !== "completed")
						return continuationRefusal("task_artifact_owner_continuation_outcome_mismatch");
					verifyTaskArtifactOwnerPhysicalRetirement(ownerContext, ownerEvidence, outcome);
				}
			} else {
				// Discovery matched this file by identity, but not by the exact journal key.
				if (
					guard.retirementPending ||
					(continuation.journal ?? new ManagedGcArtifactJournal()).isProtected(
						continuation.managedScope,
						transcriptPath,
					)
				)
					return { kind: "kept", reason: "retirement_journal_protected" };
				ownerEvidence = captureTaskArtifactOwnerDeletionEvidence(ownerContext, header.id, ownerLocator);
				if (!ownerEvidence) return { kind: "kept", reason: "task_artifact_owner_continuation_evidence_missing" };
				ownerLocator = ownerEvidence.locator;
			}
			const shared = await hasSiblingTaskArtifactOwnerTranscript(
				storage,
				transcriptPath,
				ownerLocator,
				ownerContext,
				managedGcProtocolScopeInspectorForScope(continuation.managedScope),
				guard,
			);
			if (gcContinuationReceipt) {
				const refusal = gcContinuationReceipt.artifactsRemoved
					? guard.recheckRemoved(transcriptPath)
					: guard.recheck(transcriptPath);
				if (refusal)
					return gcContinuationReceipt.state === "prepared"
						? unknownPreparedEffect(refusal)
						: continuationRefusal(refusal);
			}
			if (shared)
				return {
					kind: "owner_shared",
					reason: "task_artifact_owner_shared_with_sibling_transcript",
					...(gcContinuationReceipt ? { gcContinuationReceipt } : {}),
				};
		} catch (error) {
			return continuationRefusal(`task_artifact_owner_continuation_invalid: ${toError(error).message}`);
		}
	}

	const directory = path.dirname(transcriptPath);
	const artifactsPresent = storage.existsSync(transcriptPath.slice(0, -".jsonl".length));
	if (!artifactsPresent && gcContinuationReceipt?.state === "prepared") {
		if (gcContinuationReceipt.artifactPlan?.directory)
			return unknownPreparedEffect("artifact_removal_effect_unknown");
		const refusal = guard.recheck(transcriptPath);
		if (refusal) return unknownPreparedEffect(refusal);
	}
	if (ownerLocator && artifactsPresent && !gcContinuationReceipt?.artifactsRemoved) {
		try {
			guard.preflight(sessionsRoot);
		} catch (error) {
			guard.protectRetirementFiles();
			return continuationRefusal(`retirement_journal_protected: ${toError(error).message}`);
		}
	}
	return {
		kind: "retirable",
		artifactsPresent,
		...(ownerLocator ? { taskArtifactOwnerLocator: ownerLocator } : {}),
		...(gcContinuationReceipt ? { gcContinuationReceipt } : {}),
		target: {
			...(ownerContext ? { taskArtifactOwnerStorageContext: ownerContext } : {}),
			...(ownerEvidence ? { taskArtifactOwnerDeletionEvidence: ownerEvidence } : {}),
			...(ownerLocator ? { deferTaskArtifactOwnerRetirement: true as const } : {}),
			sessionsRoot,
			transcriptPath,
			sessionId: header.id,
			cwd: header.cwd,
			transcriptIdentity: {
				dev: snapshot.stat.dev,
				ino: snapshot.stat.ino,
				nlink: snapshot.stat.nlink,
				size: snapshot.stat.size,
				mtimeNs: snapshot.stat.mtimeNs,
				sha256: crypto.createHash("sha256").update(snapshot.bytes).digest("hex"),
			},
			legacyArtifactGcFence: guard,
			...(historical || (!ownerLocator && !artifactsPresent)
				? { artifactsAbsentAtAuthorization: true as const }
				: {}),
			plannedArtifactsPath: path.join(
				directory,
				gcContinuationReceipt?.artifactPlan?.quarantineName ?? `.gjc-delete-gc-${crypto.randomUUID()}-artifacts`,
			),
			plannedTranscriptPath: path.join(directory, `.gjc-delete-gc-${crypto.randomUUID()}-transcript`),
		},
	};
}

/**
 * Non-mutating projection of {@link retireSessionTranscript}: would the
 * retention pass's own preconditions let this transcript be retired at all?
 *
 * `gjc gc --disk` runs it so a dry run reports the verdict a prune would reach
 * instead of promising bytes the delete authority will refuse to release. The
 * authority's verdict (containment, identity, artifact tree) is deliberately
 * not predicted here — it is re-derived against live state at delete time.
 */
export async function probeSessionRetirement(
	storage: FileSessionStorage,
	sessionsRoot: string,
	transcriptPath: string,
	guard: LegacyArtifactGcFence,
	continuation?: SessionRetirementContinuation,
): Promise<SessionRetirementProbeOutcome> {
	const plan = await planSessionRetirement(storage, sessionsRoot, transcriptPath, guard, continuation);
	if (plan.kind === "kept" || plan.kind === "effect_unknown") return plan;
	if (plan.kind === "owner_shared" || plan.kind === "cleanup_pending") {
		const receipt = plan.gcContinuationReceipt;
		if (!receipt?.artifactsRemoved) return { kind: "kept", reason: plan.reason };
		return cleanupPending(
			plan.reason,
			receipt.taskArtifactOwnerDeletionEvidence,
			receipt.taskArtifactOwnerRetirementOutcome,
			receipt.state === "owner_retired",
		);
	}
	return planRetirementOutcome(plan);
}

/**
 * A transcript that survives after its artifacts are already gone is not a
 * benign keep: the session is half-destroyed and the caller has to surface it.
 */
function retirementIncomplete(artifactsRemoved: boolean, reason: string): SessionRetirementOutcome {
	return artifactsRemoved ? { kind: "cleanup_pending", reason } : { kind: "kept", reason };
}

function cleanupPending(
	reason: string,
	evidence: TaskArtifactOwnerDeletionEvidence,
	outcome: TaskArtifactOwnerRetirementOutcome | undefined,
	ownerRetired: boolean,
	phase: "artifacts" | "transcript" = "artifacts",
): Extract<SessionRetirementOutcome, { kind: "cleanup_pending" }> {
	return { kind: "cleanup_pending", reason, phase, ...ownerOutcomeFields(evidence, outcome, ownerRetired) };
}

function errorMessage(error: unknown): string {
	if (!(error instanceof AggregateError)) return toError(error).message;
	const details = [...error.errors].map(cause => toError(cause).message).join("; ");
	return details ? `${error.message}: ${details}` : error.message;
}

function unknownPreparedEffect(reason: string): IndeterminateArtifactPhase {
	return { kind: "effect_unknown", phase: "artifacts", reason: `${reason}: prepared_artifact_effect_unknown` };
}

type ManagedGcOwnerProgress =
	| { kind: "owner_retired"; receipt: ManagedGcSessionRetirementReceipt; outcome: TaskArtifactOwnerRetirementOutcome }
	| { kind: "owner_pending"; receipt: ManagedGcSessionRetirementReceipt; outcome: TaskArtifactOwnerRetirementOutcome };

async function advanceManagedGcOwnerRetirement(
	scope: ManagedScope,
	receipt: ManagedGcSessionRetirementReceipt,
	context: TaskArtifactOwnerStorageContext,
	evidence: TaskArtifactOwnerDeletionEvidence,
	guard: LegacyArtifactGcFence,
	journal?: ManagedGcArtifactJournal,
	transcriptState: "live" | "orphan" = "live",
): Promise<ManagedGcOwnerProgress> {
	if (receipt.state === "owner_retired") {
		const outcome = receipt.taskArtifactOwnerRetirementOutcome;
		if (outcome?.kind !== "completed") throw new Error("task_artifact_owner_continuation_outcome_mismatch");
		verifyTaskArtifactOwnerPhysicalRetirement(context, evidence, outcome);
		return { kind: "owner_retired", receipt, outcome };
	}
	if (receipt.state === "prepared") throw new Error("task_artifact_owner_continuation_state_order_invalid");
	// `artifacts_removed` is the durable authorization for the first native
	// scrub. Persist owner_pending only after that scrub returns its real proof;
	// a replay from owner_pending revalidates the prior continuation first.
	let previousContinuation: TaskArtifactOwnerRetirementContinuation | undefined;
	if (receipt.state === "owner_pending") {
		const previous = receipt.taskArtifactOwnerRetirementOutcome;
		if (!previous || previous.kind === "completed")
			throw new Error("task_artifact_owner_continuation_outcome_mismatch");
		previousContinuation = verifyTaskArtifactOwnerRetirementContinuation(context, evidence, previous.continuation);
	}
	// Both live and orphaned journals yield while checking sibling owners.
	const refusal = guard.recheckRemoved(receipt.transcriptPath);
	if (refusal) throw new Error(refusal);
	journal?.assertRoles(scope);
	// The sibling scan deliberately skips the journal's own transcript name.
	// Reject even a dangling symlink installed there while the scan yielded.
	if (transcriptState === "orphan" && fs.lstatSync(receipt.transcriptPath, { throwIfNoEntry: false }))
		throw new Error("task_artifact_owner_orphan_transcript_reappeared");
	const outcome = retireTaskArtifactOwner(context, evidence, previousContinuation);
	if (outcome.kind === "completed") {
		const retired = await publishManagedGcSessionRetirementReceipt(
			scope,
			{
				...targetFromReceipt(receipt),
				state: "owner_retired",
				taskArtifactOwnerDeletionEvidence: evidence,
				artifactsRemoved: true,
				taskArtifactOwnerRetirementOutcome: outcome,
				taskArtifactOwnerRetired: true,
			},
			undefined,
			journal,
		);
		return { kind: "owner_retired", receipt: retired, outcome: retired.taskArtifactOwnerRetirementOutcome! };
	}
	const pending = await publishManagedGcSessionRetirementReceipt(
		scope,
		{
			...targetFromReceipt(receipt),
			state: "owner_pending",
			taskArtifactOwnerDeletionEvidence: evidence,
			artifactsRemoved: true,
			taskArtifactOwnerRetirementOutcome: outcome,
			taskArtifactOwnerRetirementContinuation: outcome.continuation,
			...(outcome.kind === "payload_retired"
				? { taskArtifactOwnerPayloadRetired: true as const, taskArtifactOwnerNamespaceRetained: true as const }
				: {}),
		},
		undefined,
		journal,
	);
	return { kind: "owner_pending", receipt: pending, outcome: pending.taskArtifactOwnerRetirementOutcome! };
}

/** Resume journaled owner cleanup without broadening the captured tree authority. */
async function retireGcOwnerTranscript(
	storage: FileSessionStorage,
	plan: Extract<SessionRetirementPlan, { kind: "retirable" }>,
	continuation: SessionRetirementContinuation,
): Promise<SessionRetirementOutcome> {
	const target = plan.target;
	const ownerContext = target.taskArtifactOwnerStorageContext;
	const evidence = target.taskArtifactOwnerDeletionEvidence;
	const locator = plan.taskArtifactOwnerLocator;
	if (!ownerContext || !evidence || !locator)
		return { kind: "kept", reason: "task_artifact_owner_continuation_evidence_missing" };
	const receiptTarget: ManagedGcSessionRetirementTarget = {
		transcriptPath: target.transcriptPath,
		sessionId: target.sessionId,
		cwd: target.cwd,
		transcriptIdentity: {
			...target.transcriptIdentity,
			dev: canonicalDeviceId(target.transcriptIdentity.dev, managedScopePlatform(continuation.managedScope)),
		},
		taskArtifactOwnerLocator: evidence.locator,
	};
	let receipt = plan.gcContinuationReceipt;
	let artifactsRemoved = receipt?.artifactsRemoved === true;
	let ownerOutcome = receipt?.taskArtifactOwnerRetirementOutcome;
	let ownerRetired = receipt?.state === "owner_retired";
	try {
		const sharedOrUnverified = () =>
			hasSiblingTaskArtifactOwnerTranscript(
				storage,
				target.transcriptPath,
				locator,
				ownerContext,
				managedGcProtocolScopeInspectorForScope(continuation.managedScope),
				target.legacyArtifactGcFence,
			);
		if (await sharedOrUnverified())
			return artifactsRemoved
				? cleanupPending("task_artifact_owner_shared_with_sibling_transcript", evidence, ownerOutcome, ownerRetired)
				: { kind: "kept", reason: "task_artifact_owner_shared_with_sibling_transcript" };

		const refusal = target.legacyArtifactGcFence.recheck(target.transcriptPath);
		if (refusal) {
			if (receipt?.state === "prepared") return unknownPreparedEffect(refusal);
			return artifactsRemoved
				? cleanupPending(refusal, evidence, ownerOutcome, ownerRetired)
				: { kind: "kept", reason: refusal };
		}
		if (!receipt) {
			// A publication failure may be reported after the prepared record is durable.
			target.legacyArtifactGcFence.protectRetirementFiles();
			receipt = await publishManagedGcSessionRetirementReceipt(
				continuation.managedScope,
				{
					...receiptTarget,
					state: "prepared",
					artifactPlan: target.legacyArtifactGcFence.capturePlan(
						target.transcriptPath,
						path.basename(target.plannedArtifactsPath),
					),
					taskArtifactOwnerDeletionEvidence: evidence,
				},
				undefined,
				continuation.journal,
			);
			if (receipt.state !== "prepared" || !receipt.artifactPlan)
				return { kind: "kept", reason: "task_artifact_owner_continuation_state_changed" };
			target.legacyArtifactGcFence.beginPreparedReplay(receipt.artifactPlan);
		}
		if (receipt.state === "prepared") {
			const artifactPhase = await storage.deleteSessionVerified(
				{
					...target,
					taskArtifactOwnerStorageContext: ownerContext,
					taskArtifactOwnerDeletionEvidence: evidence,
					deferTaskArtifactOwnerRetirement: true,
				},
				managedGcProtocolScopeInspectorForScope(continuation.managedScope),
				() => continuation.journal?.assertRoles(continuation.managedScope),
			);
			if (target.legacyArtifactGcFence.reason) return unknownPreparedEffect(target.legacyArtifactGcFence.reason);
			if (artifactPhase.kind === "cleanup_pending") {
				if (artifactPhase.phase === "task_artifact_owner" && artifactPhase.artifactsRemoved === false)
					return { kind: "kept", reason: artifactPhase.error.message };
				return cleanupPending(
					`cleanup_pending_${artifactPhase.phase}: ${artifactPhase.error.message}`,
					evidence,
					ownerOutcome,
					ownerRetired,
					"artifacts",
				);
			}
			if (artifactPhase.kind !== "artifacts_removed") {
				return { kind: "kept", reason: "task_artifact_owner_continuation_artifact_phase_incomplete" };
			}
			// A legacy detach name cannot be tested by point lookup. Revalidate
			// the bounded sibling inventory after the last storage await, before
			// durably advancing past the only record of uncertain artifact effects.
			if (!receipt.artifactPlan && (await sharedOrUnverified()))
				return unknownPreparedEffect("artifact_quarantine_scope_unverified");
			const retained = target.legacyArtifactGcFence.recheckRemoved(target.transcriptPath);
			if (retained) return unknownPreparedEffect(retained);
			const planned = receipt.artifactPlan?.directory;
			if (planned && !target.legacyArtifactGcFence.removedPlan(target.transcriptPath, planned))
				return unknownPreparedEffect("artifact_removal_effect_unknown");
			artifactsRemoved = true;
			receipt = await publishManagedGcSessionRetirementReceipt(
				continuation.managedScope,
				{
					...receiptTarget,
					state: "artifacts_removed",
					taskArtifactOwnerDeletionEvidence: evidence,
					artifactsRemoved: true,
				},
				target.legacyArtifactGcFence,
				continuation.journal,
			);
		}
		if (await sharedOrUnverified())
			return cleanupPending(
				"task_artifact_owner_shared_with_sibling_transcript",
				evidence,
				ownerOutcome,
				ownerRetired,
			);

		const progress = await advanceManagedGcOwnerRetirement(
			continuation.managedScope,
			receipt,
			ownerContext,
			evidence,
			target.legacyArtifactGcFence,
			continuation.journal,
		);
		receipt = progress.receipt;
		ownerOutcome = progress.outcome;
		ownerRetired = progress.kind === "owner_retired";
		if (progress.kind === "owner_pending")
			return cleanupPending(
				progress.outcome.kind === "uncertain"
					? progress.outcome.reason
					: "task_artifact_owner_namespace_cleanup_pending",
				evidence,
				progress.outcome,
				false,
			);
		if (await sharedOrUnverified())
			return cleanupPending("task_artifact_owner_shared_with_sibling_transcript", evidence, ownerOutcome, true);

		const deletion = await storage.deleteSessionVerified(
			{
				...target,
				taskArtifactOwnerStorageContext: ownerContext,
				taskArtifactOwnerDeletionEvidence: evidence,
				taskArtifactOwnerRetirementOutcome: ownerOutcome,
				taskArtifactOwnerRetired: true,
				deferTaskArtifactOwnerRetirement: true,
				artifactsRemoved: true,
			},
			managedGcProtocolScopeInspectorForScope(continuation.managedScope),
			() => continuation.journal?.assertRoles(continuation.managedScope),
		);
		if (deletion.kind === "deleted") return { kind: "retired", taskArtifactOwnerRetired: true };
		if (deletion.kind === "cleanup_pending")
			return cleanupPending(
				`cleanup_pending_${deletion.phase}: ${deletion.error.message}`,
				evidence,
				ownerOutcome,
				true,
				deletion.phase === "transcript" ? "transcript" : "artifacts",
			);
		return cleanupPending("transcript_not_deleted", evidence, ownerOutcome, true, "transcript");
	} catch (error) {
		if (receipt?.state === "prepared" && !artifactsRemoved) {
			const removed = receipt.artifactPlan?.directory;
			if (removed && target.legacyArtifactGcFence.removedPlan(target.transcriptPath, removed))
				return unknownPreparedEffect(errorMessage(error));
			// Native capture may reject a newly arrived link without returning its name.
			const refusal = target.legacyArtifactGcFence.recheck(target.transcriptPath);
			if (refusal) return unknownPreparedEffect(refusal);
		}
		const reason = `gc_task_artifact_owner_continuation_failed: ${errorMessage(error)}`;
		return artifactsRemoved ? cleanupPending(reason, evidence, ownerOutcome, ownerRetired) : { kind: "kept", reason };
	}
}

export async function retireOrphanSessionTranscript(
	storage: FileSessionStorage,
	sessionsRoot: string,
	continuation: SessionRetirementContinuation,
	receipt: ManagedGcSessionRetirementReceipt,
): Promise<SessionRetirementOutcome> {
	const evidence = receipt.taskArtifactOwnerDeletionEvidence;
	let ownerOutcome = receipt.taskArtifactOwnerRetirementOutcome;
	let ownerRetired = receipt.state === "owner_retired";
	const artifactsRemoved = receipt.artifactsRemoved === true;
	try {
		const ownerContext = taskArtifactOwnerStorageContextForScope(continuation.managedScope);
		if (
			path.resolve(ownerContext.sessionsRoot) !== path.resolve(sessionsRoot) ||
			!path.isAbsolute(receipt.transcriptPath) ||
			path.resolve(receipt.transcriptPath) !== receipt.transcriptPath ||
			!isWithinPath(sessionsRoot, receipt.transcriptPath) ||
			path.dirname(receipt.transcriptPath) !== continuation.managedScope.directoryPath
		)
			return { kind: "kept", reason: "task_artifact_owner_continuation_authority_mismatch" };
		const guard = new LegacyArtifactGcFence();
		continuation.journal?.assertRoles(continuation.managedScope);
		const currentReceipt = await readManagedGcSessionRetirementReceiptReadOnly(
			continuation.managedScope,
			receipt.transcriptPath,
			guard,
		);
		if (!currentReceipt || !util.isDeepStrictEqual(currentReceipt, receipt))
			return { kind: "kept", reason: "task_artifact_owner_continuation_state_changed" };
		if (storage.existsSync(receipt.transcriptPath))
			return { kind: "kept", reason: "task_artifact_owner_orphan_transcript_reappeared" };
		if (receipt.state === "prepared")
			return cleanupPending("transcript_missing_before_artifact_phase", evidence, ownerOutcome, false, "transcript");
		if (
			await hasSiblingTaskArtifactOwnerTranscript(
				storage,
				receipt.transcriptPath,
				evidence.locator,
				ownerContext,
				managedGcProtocolScopeInspectorForScope(continuation.managedScope),
				guard,
			)
		)
			return cleanupPending(
				"task_artifact_owner_shared_with_sibling_transcript",
				evidence,
				ownerOutcome,
				ownerRetired,
			);

		const progress = await advanceManagedGcOwnerRetirement(
			continuation.managedScope,
			receipt,
			ownerContext,
			evidence,
			guard,
			continuation.journal,
			"orphan",
		);
		ownerOutcome = progress.outcome;
		ownerRetired = progress.kind === "owner_retired";
		if (progress.kind === "owner_pending")
			return cleanupPending(
				progress.outcome.kind === "uncertain"
					? progress.outcome.reason
					: "task_artifact_owner_namespace_cleanup_pending",
				evidence,
				progress.outcome,
				false,
			);
		return cleanupPending(
			"transcript_missing_without_verified_retirement",
			evidence,
			ownerOutcome,
			ownerRetired,
			"transcript",
		);
	} catch (error) {
		const reason = `gc_task_artifact_owner_continuation_failed: ${errorMessage(error)}`;
		return artifactsRemoved ? cleanupPending(reason, evidence, ownerOutcome, ownerRetired) : { kind: "kept", reason };
	}
}

/**
 * Retire one managed session transcript through the verified hard-delete
 * authority.
 *
 * This is the only supported way for a retention pass to remove a transcript:
 * identity, containment, header id/cwd, artifact tree and parent directory are
 * all re-verified inside {@link FileSessionStorage.deleteSessionVerified}, and
 * anything ambiguous fails closed as `kept` rather than deleting bytes. The
 * caller owns the retention policy; this function owns nothing but the delete
 * authority.
 */
export async function retireSessionTranscript(
	storage: FileSessionStorage,
	sessionsRoot: string,
	transcriptPath: string,
	guard: LegacyArtifactGcFence,
	continuation?: SessionRetirementContinuation,
): Promise<SessionRetirementOutcome> {
	const plan = await planSessionRetirement(storage, sessionsRoot, transcriptPath, guard, continuation);
	if (plan.kind === "kept" || plan.kind === "effect_unknown") return plan;
	if (plan.kind === "owner_shared" || plan.kind === "cleanup_pending") {
		const receipt = plan.gcContinuationReceipt;
		if (!receipt?.artifactsRemoved) return { kind: "kept", reason: plan.reason };
		return cleanupPending(
			plan.reason,
			receipt.taskArtifactOwnerDeletionEvidence,
			receipt.taskArtifactOwnerRetirementOutcome,
			receipt.state === "owner_retired",
		);
	}
	if (plan.taskArtifactOwnerLocator && continuation) return retireGcOwnerTranscript(storage, plan, continuation);
	if (!continuation) return retireOrdinaryTranscript(storage, plan, guard.verifyHistoricalAbsence);

	// A concurrent preparation can supersede the read-only plan. Serialize
	// both phases with publication, not just the per-file sweep.
	let result: SessionRetirementOutcome | undefined;
	const swept = await (continuation.journal ?? new ManagedGcArtifactJournal()).sweepUnjournaledGcArtifacts(
		continuation.managedScope,
		transcriptPath,
		async assertOwned => {
			result = await retireOrdinaryTranscript(storage, plan, assertOwned);
		},
	);
	if (!swept) guard.protectRetirementFiles();
	return result ?? { kind: "kept", reason: "retirement_journal_protected" };
}

async function retireOrdinaryTranscript(
	storage: FileSessionStorage,
	plan: Extract<SessionRetirementPlan, { kind: "retirable" }>,
	assertOwned?: () => void,
): Promise<SessionRetirementOutcome> {
	let artifactsRemoved = false;
	try {
		// Phase 1 removes the sibling artifact directory (or proves it absent);
		// phase 2 unlinks the transcript only against the same bound identity.
		assertOwned?.();
		const artifacts = await storage.deleteSessionVerified(plan.target, undefined, assertOwned);
		if (artifacts.kind === "deleted") return { kind: "retired" };
		if (artifacts.kind === "cleanup_pending") {
			return { kind: "cleanup_pending", reason: `cleanup_pending_${artifacts.phase}: ${artifacts.error.message}` };
		}
		artifactsRemoved = plan.artifactsPresent;
		assertOwned?.();
		const deletion = await storage.deleteSessionVerified(
			{ ...plan.target, artifactsRemoved: true },
			undefined,
			assertOwned,
		);
		if (deletion.kind === "deleted") return { kind: "retired" };
		if (deletion.kind === "cleanup_pending") {
			return { kind: "cleanup_pending", reason: `cleanup_pending_${deletion.phase}: ${deletion.error.message}` };
		}
		return retirementIncomplete(artifactsRemoved, "transcript_not_deleted");
	} catch (err) {
		const error = toError(err);
		const kind = err instanceof SessionDeleteVerificationError ? err.kind : "error";
		return retirementIncomplete(artifactsRemoved, `verified_delete_rejected(${kind}): ${error.message}`);
	}
}
