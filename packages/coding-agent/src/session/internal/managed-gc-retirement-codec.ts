import * as path from "node:path";
import { isRecord } from "@gajae-code/utils";
import { canonicalPersistedDeviceId, windowsVolumeGuidFromCanonicalPath } from "../../sdk/session-readonly/inspection";
import type { SessionStorageFileIdentity } from "../session-storage";
import {
	assertSessionRoot,
	EMPTY_PAYLOAD_SHA256,
	parseTaskArtifactOwnerDeletionEvidence,
	parseTaskArtifactOwnerLocator,
	parseTaskArtifactOwnerRetirementContinuation,
	parseTaskArtifactOwnerRetirementOutcome,
	rebindTaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerDeletionEvidence,
	type TaskArtifactOwnerLocator,
	type TaskArtifactOwnerRetirementContinuation,
	type TaskArtifactOwnerRetirementOutcome,
	type TaskArtifactOwnerStorageContext,
} from "../task-artifact-owner-codec";

export type ManagedGcSessionRetirementState = "prepared" | "artifacts_removed" | "owner_pending" | "owner_retired";

export interface ManagedGcSessionRetirementTarget {
	readonly transcriptPath: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly transcriptIdentity: SessionStorageFileIdentity;
	readonly taskArtifactOwnerLocator: TaskArtifactOwnerLocator;
}

export interface ManagedGcArtifactPlan {
	readonly quarantineName: string;
	readonly directory: {
		dev: string;
		ino: string;
		nlink: string;
		size: string;
		mtimeNs: string;
		ctimeNs: string;
	} | null;
}

/**
 * Reconcile a captured plan's Windows volume serial after same-volume continuity
 * has been verified. Other identity fields stay strict, and a plan recorded for
 * an unrelated device is left untouched so the fence still refuses it.
 */
export function rebindManagedGcArtifactPlanDevice(
	plan: ManagedGcArtifactPlan | undefined,
	oldDevice: bigint,
	newDevice: bigint,
	platform: NodeJS.Platform,
): ManagedGcArtifactPlan | undefined {
	if (!plan?.directory) return plan;
	let persisted: bigint;
	try {
		persisted = canonicalPersistedDeviceId(BigInt(plan.directory.dev), platform);
	} catch {
		return plan;
	}
	if (persisted !== canonicalPersistedDeviceId(oldDevice, platform)) return plan;
	const reboundDevice = canonicalPersistedDeviceId(newDevice, platform).toString();
	if (plan.directory.dev === reboundDevice) return plan;
	return { ...plan, directory: { ...plan.directory, dev: reboundDevice } };
}

export interface ManagedGcSessionRetirementReceipt extends ManagedGcSessionRetirementTarget {
	/** Only new GC prepared records carry this. It never authorizes deletion of a detached tree. */
	readonly artifactPlan?: ManagedGcArtifactPlan;
	readonly state: ManagedGcSessionRetirementState;
	readonly taskArtifactOwnerDeletionEvidence: TaskArtifactOwnerDeletionEvidence;
	readonly artifactsRemoved?: true;
	readonly ownerRetirementAttempt?: number;
	readonly taskArtifactOwnerRetirementOutcome?: TaskArtifactOwnerRetirementOutcome;
	readonly taskArtifactOwnerRetirementContinuation?: TaskArtifactOwnerRetirementContinuation;
	readonly taskArtifactOwnerPayloadRetired?: true;
	readonly taskArtifactOwnerNamespaceRetained?: true;
	readonly taskArtifactOwnerRetired?: true;
}

export function managedGcRetirementIdentityRecord(identity: SessionStorageFileIdentity): Record<string, unknown> {
	return {
		dev: identity.dev.toString(),
		ino: identity.ino.toString(),
		nlink: identity.nlink?.toString(),
		size: identity.size,
		mtimeNs: identity.mtimeNs.toString(),
		sha256: identity.sha256,
	};
}

export function sameIdentity(left: SessionStorageFileIdentity, right: SessionStorageFileIdentity): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.nlink === right.nlink &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.sha256 === right.sha256
	);
}

export function managedGcRetirementIdentityValue(value: unknown): SessionStorageFileIdentity {
	if (!isRecord(value)) throw new Error("task_artifact_owner_continuation_corrupt");
	if (
		Object.keys(value).length !== 6 ||
		!["dev", "ino", "nlink", "size", "mtimeNs", "sha256"].every(key => key in value) ||
		typeof value.dev !== "string" ||
		!/^(0|[1-9][0-9]*)$/u.test(value.dev) ||
		typeof value.ino !== "string" ||
		!/^(0|[1-9][0-9]*)$/u.test(value.ino) ||
		typeof value.nlink !== "string" ||
		!/^(0|[1-9][0-9]*)$/u.test(value.nlink) ||
		value.nlink !== "1" ||
		typeof value.size !== "number" ||
		!Number.isSafeInteger(value.size) ||
		value.size < 0 ||
		typeof value.mtimeNs !== "string" ||
		!/^(0|-?[1-9][0-9]*)$/u.test(value.mtimeNs) ||
		typeof value.sha256 !== "string" ||
		!/^[0-9a-f]{64}$/u.test(value.sha256)
	)
		throw new Error("task_artifact_owner_continuation_corrupt");
	return {
		dev: BigInt(value.dev),
		ino: BigInt(value.ino),
		nlink: BigInt(value.nlink),
		size: value.size,
		mtimeNs: BigInt(value.mtimeNs),
		sha256: value.sha256,
	};
}

export const GC_ARTIFACT_QUARANTINE_NAME =
	/^\.gjc-delete-gc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-artifacts$/u;

function parseArtifactPlan(value: unknown): ManagedGcArtifactPlan {
	if (
		!isRecord(value) ||
		Object.keys(value).length !== 2 ||
		typeof value.quarantineName !== "string" ||
		!GC_ARTIFACT_QUARANTINE_NAME.test(value.quarantineName)
	)
		throw new Error("managed_gc_artifact_plan_invalid");
	const { quarantineName, directory } = value;
	if (directory === null) return { quarantineName, directory };
	if (!isRecord(directory) || Object.keys(directory).length !== 6) throw new Error("managed_gc_artifact_plan_invalid");
	const decimal = (key: string, signed = false): string => {
		const field = directory[key];
		if (typeof field !== "string" || !(signed ? /^(?:0|-?[1-9]\d{0,19})$/u : /^(?:0|[1-9]\d{0,19})$/u).test(field))
			throw new Error("managed_gc_artifact_plan_invalid");
		return field;
	};
	return {
		quarantineName,
		directory: {
			dev: decimal("dev"),
			ino: decimal("ino"),
			nlink: decimal("nlink"),
			size: decimal("size"),
			mtimeNs: decimal("mtimeNs", true),
			ctimeNs: decimal("ctimeNs", true),
		},
	};
}

function validateTarget(
	ownerContext: TaskArtifactOwnerStorageContext,
	target: ManagedGcSessionRetirementTarget,
): { locator: TaskArtifactOwnerLocator; identity: SessionStorageFileIdentity } {
	if (
		!target ||
		typeof target.transcriptPath !== "string" ||
		typeof target.sessionId !== "string" ||
		typeof target.cwd !== "string"
	)
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
	assertSessionRoot(ownerContext);
	const relativeTranscript = path.relative(ownerContext.sessionsRoot, target.transcriptPath);
	if (
		target.sessionId.length === 0 ||
		!path.isAbsolute(target.transcriptPath) ||
		path.resolve(target.transcriptPath) !== target.transcriptPath ||
		relativeTranscript === "" ||
		path.isAbsolute(relativeTranscript) ||
		relativeTranscript === ".." ||
		relativeTranscript.startsWith(`..${path.sep}`)
	)
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
	let locator: TaskArtifactOwnerLocator | undefined;
	try {
		locator = parseTaskArtifactOwnerLocator(target.taskArtifactOwnerLocator);
	} catch {
		throw new Error("task_artifact_owner_continuation_authority_mismatch");
	}
	if (!locator) throw new Error("task_artifact_owner_continuation_authority_mismatch");
	let identity: SessionStorageFileIdentity;
	try {
		identity = managedGcRetirementIdentityValue(managedGcRetirementIdentityRecord(target.transcriptIdentity));
	} catch {
		throw new Error("task_artifact_owner_continuation_identity_invalid");
	}
	if (
		identity.nlink !== 1n ||
		identity.size < 0 ||
		!Number.isSafeInteger(identity.size) ||
		!/^[0-9a-f]{64}$/u.test(identity.sha256)
	)
		throw new Error("task_artifact_owner_continuation_identity_invalid");
	return { locator, identity };
}

/**
 * Strictly decode one persisted managed-GC receipt. A decoded `owner_retired` outcome is persisted DTO data only;
 * this pure parser does not verify current filesystem state, payload destruction, or writer quiescence. A future
 * journal reader must perform the live physical-retirement proof for the relevant state before treating it as done.
 */
export interface ManagedGcWindowsVolumeIdentity {
	readonly scopeVolumeGuid: string | undefined;
	readonly transcriptVolumeGuid: string | undefined;
	/**
	 * Controlled legacy-evidence rebind supplied by a caller that has verified
	 * same-volume continuity and live owner-tree lineage.
	 */
	readonly rebindLegacyEvidence?: (
		evidence: TaskArtifactOwnerDeletionEvidence,
		oldDevice: bigint,
		newDevice: bigint,
	) => TaskArtifactOwnerDeletionEvidence | undefined;
}

export function parseManagedGcRetirementReceipt(
	value: unknown,
	scopeDigest: string,
	ownerContext: TaskArtifactOwnerStorageContext,
	target: ManagedGcSessionRetirementTarget,
	platform: NodeJS.Platform = process.platform,
	windowsVolumeIdentity?: ManagedGcWindowsVolumeIdentity,
): ManagedGcSessionRetirementReceipt {
	if (!isRecord(value)) throw new Error("task_artifact_owner_continuation_corrupt");
	const { locator: targetLocator, identity: targetIdentity } = validateTarget(ownerContext, target);
	const record = value;
	const state = record.state;
	const commonKeys = [
		"schemaVersion",
		"state",
		"scope",
		"transcriptPath",
		"sessionId",
		"cwd",
		"transcriptIdentity",
		"taskArtifactOwnerDeletionEvidence",
	];
	const planned = state === "prepared" && record.schemaVersion === 2;
	if (planned) commonKeys.push("artifactPlan");
	const outcomeValue = record.taskArtifactOwnerRetirementOutcome;
	const outcomeKind = isRecord(outcomeValue) ? outcomeValue.kind : undefined;
	const expectedKeys =
		state === "prepared"
			? commonKeys
			: state === "artifacts_removed"
				? [...commonKeys, "artifactsRemoved"]
				: state === "owner_pending"
					? [
							...commonKeys,
							"ownerRetirementAttempt",
							"artifactsRemoved",
							"taskArtifactOwnerRetirementOutcome",
							"taskArtifactOwnerRetirementContinuation",
							...(outcomeKind === "payload_retired"
								? ["taskArtifactOwnerPayloadRetired", "taskArtifactOwnerNamespaceRetained"]
								: []),
						]
					: state === "owner_retired"
						? [
								...commonKeys,
								"artifactsRemoved",
								"taskArtifactOwnerRetired",
								"taskArtifactOwnerRetirementOutcome",
							]
						: undefined;
	if (
		!expectedKeys ||
		Object.keys(record).length !== expectedKeys.length ||
		!expectedKeys.every(key => key in record) ||
		(!planned && record.schemaVersion !== 1) ||
		record.scope !== scopeDigest ||
		record.transcriptPath !== target.transcriptPath ||
		record.sessionId !== target.sessionId ||
		record.cwd !== target.cwd ||
		(state !== "prepared" && record.artifactsRemoved !== true) ||
		(state === "owner_retired" && record.taskArtifactOwnerRetired !== true) ||
		(state === "owner_pending" &&
			(!Number.isSafeInteger(record.ownerRetirementAttempt) || (record.ownerRetirementAttempt as number) < 1))
	)
		throw new Error("task_artifact_owner_continuation_mismatch");
	const parsedIdentity = managedGcRetirementIdentityValue(record.transcriptIdentity);
	const identity: SessionStorageFileIdentity = {
		...parsedIdentity,
		dev: canonicalPersistedDeviceId(parsedIdentity.dev, platform),
	};
	const normalizedTargetIdentity: SessionStorageFileIdentity = {
		...targetIdentity,
		dev: canonicalPersistedDeviceId(targetIdentity.dev, platform),
	};
	const verifiedScopeVolumeGuid =
		windowsVolumeIdentity === undefined
			? undefined
			: windowsVolumeGuidFromCanonicalPath(windowsVolumeIdentity.scopeVolumeGuid ?? "");
	const verifiedTranscriptVolumeGuid =
		windowsVolumeIdentity === undefined
			? undefined
			: windowsVolumeGuidFromCanonicalPath(windowsVolumeIdentity.transcriptVolumeGuid ?? "");
	const windowsVolumeIdentityVerified =
		verifiedScopeVolumeGuid !== undefined && verifiedScopeVolumeGuid === verifiedTranscriptVolumeGuid;
	const reboundWindowsDev =
		platform === "win32" &&
		windowsVolumeIdentityVerified &&
		identity.dev !== normalizedTargetIdentity.dev &&
		sameIdentity({ ...identity, dev: normalizedTargetIdentity.dev }, normalizedTargetIdentity);
	if (!sameIdentity(identity, normalizedTargetIdentity) && !reboundWindowsDev)
		throw new Error("task_artifact_owner_continuation_transcript_replaced");
	let evidence: TaskArtifactOwnerDeletionEvidence;
	try {
		evidence = parseTaskArtifactOwnerDeletionEvidence(record.taskArtifactOwnerDeletionEvidence);
	} catch {
		throw new Error("task_artifact_owner_continuation_evidence_corrupt");
	}
	const persistedEvidence = evidence;
	let evidenceRebound = false;
	if (reboundWindowsDev) {
		if (persistedEvidence.volumeGuid !== undefined) {
			try {
				evidence = rebindTaskArtifactOwnerDeletionEvidence(
					persistedEvidence,
					identity.dev,
					normalizedTargetIdentity.dev,
					platform,
					verifiedScopeVolumeGuid!,
				);
				evidenceRebound = true;
			} catch {
				throw new Error("task_artifact_owner_continuation_evidence_corrupt");
			}
		} else if (windowsVolumeIdentity?.rebindLegacyEvidence) {
			const legacyRebound = windowsVolumeIdentity.rebindLegacyEvidence(
				persistedEvidence,
				identity.dev,
				normalizedTargetIdentity.dev,
			);
			if (!legacyRebound) throw new Error("task_artifact_owner_continuation_evidence_corrupt");
			evidence = legacyRebound;
			evidenceRebound = true;
		}
	}
	if (evidence.sessionId !== target.sessionId || JSON.stringify(evidence.locator) !== JSON.stringify(targetLocator))
		throw new Error("task_artifact_owner_continuation_locator_mismatch");
	const rebindContinuation = (
		continuation: TaskArtifactOwnerRetirementContinuation,
	): TaskArtifactOwnerRetirementContinuation => {
		if (!evidenceRebound) return continuation;
		const rebindDev = (value: string): string => {
			try {
				return canonicalPersistedDeviceId(BigInt(value), platform) ===
					canonicalPersistedDeviceId(identity.dev, platform)
					? canonicalPersistedDeviceId(normalizedTargetIdentity.dev, platform).toString()
					: value;
			} catch {
				return value;
			}
		};
		return {
			...continuation,
			parentIdentity: { ...continuation.parentIdentity, dev: rebindDev(continuation.parentIdentity.dev) },
			retainedTreeSnapshot: {
				...continuation.retainedTreeSnapshot,
				rootDev: rebindDev(continuation.retainedTreeSnapshot.rootDev),
				entries: continuation.retainedTreeSnapshot.entries.map(entry => ({
					...entry,
					dev: rebindDev(entry.dev),
				})),
			},
		};
	};
	const rebindOutcome = (value: TaskArtifactOwnerRetirementOutcome): TaskArtifactOwnerRetirementOutcome => {
		if (!evidenceRebound) return value;
		const reboundOutcome = { ...value, evidence } as TaskArtifactOwnerRetirementOutcome;
		if (value.kind === "completed") return reboundOutcome;
		return {
			...reboundOutcome,
			continuation: rebindContinuation(value.continuation),
		} as TaskArtifactOwnerRetirementOutcome;
	};
	let outcome: TaskArtifactOwnerRetirementOutcome | undefined;
	if (state === "owner_pending" || state === "owner_retired") {
		outcome = rebindOutcome(parseTaskArtifactOwnerRetirementOutcome(ownerContext, persistedEvidence, outcomeValue));
		if (
			(state === "owner_pending" && outcome.kind === "completed") ||
			(state === "owner_retired" && outcome.kind !== "completed")
		)
			throw new Error("task_artifact_owner_continuation_outcome_mismatch");
		if (outcome.kind !== "completed") {
			let receiptContinuation: TaskArtifactOwnerRetirementContinuation;
			try {
				receiptContinuation = parseTaskArtifactOwnerRetirementContinuation(
					ownerContext,
					persistedEvidence,
					record.taskArtifactOwnerRetirementContinuation,
				);
			} catch {
				throw new Error("task_artifact_owner_continuation_outcome_mismatch");
			}
			receiptContinuation = rebindContinuation(receiptContinuation);
			if (JSON.stringify(receiptContinuation) !== JSON.stringify(outcome.continuation))
				throw new Error("task_artifact_owner_continuation_outcome_mismatch");
			if (
				(outcome.kind === "payload_retired" &&
					(record.taskArtifactOwnerPayloadRetired !== true ||
						record.taskArtifactOwnerNamespaceRetained !== true)) ||
				(outcome.kind !== "payload_retired" &&
					("taskArtifactOwnerPayloadRetired" in record || "taskArtifactOwnerNamespaceRetained" in record))
			)
				throw new Error("task_artifact_owner_continuation_outcome_mismatch");
		}
	}
	const artifactPlan = planned ? parseArtifactPlan(record.artifactPlan) : undefined;
	const reboundArtifactPlan = planned
		? reboundWindowsDev
			? rebindManagedGcArtifactPlanDevice(artifactPlan, identity.dev, normalizedTargetIdentity.dev, platform)
			: artifactPlan
		: undefined;
	return {
		state: state as ManagedGcSessionRetirementState,
		...(planned ? { artifactPlan: reboundArtifactPlan } : {}),
		transcriptPath: target.transcriptPath,
		sessionId: target.sessionId,
		cwd: target.cwd,
		transcriptIdentity: reboundWindowsDev ? normalizedTargetIdentity : identity,
		taskArtifactOwnerLocator: evidenceRebound ? evidence.locator : targetLocator,
		taskArtifactOwnerDeletionEvidence: evidence,
		...(state !== "prepared" ? { artifactsRemoved: true as const } : {}),
		...(state === "owner_pending" ? { ownerRetirementAttempt: record.ownerRetirementAttempt as number } : {}),
		...(outcome ? { taskArtifactOwnerRetirementOutcome: outcome } : {}),
		...(outcome && outcome.kind !== "completed"
			? { taskArtifactOwnerRetirementContinuation: outcome.continuation }
			: {}),
		...(outcome?.kind === "payload_retired"
			? { taskArtifactOwnerPayloadRetired: true as const, taskArtifactOwnerNamespaceRetained: true as const }
			: {}),
		...(state === "owner_retired" ? { taskArtifactOwnerRetired: true as const } : {}),
	};
}

/** Check only monotone DTO history; this does not establish physical cleanup or current authority. */
export function continuationExtendsPrevious(
	previous: TaskArtifactOwnerRetirementContinuation,
	next: TaskArtifactOwnerRetirementContinuation,
): boolean {
	const previousTree = previous.retainedTreeSnapshot;
	const nextTree = next.retainedTreeSnapshot;
	if (
		previous.parentIdentity.dev !== next.parentIdentity.dev ||
		previous.parentIdentity.ino !== next.parentIdentity.ino ||
		previousTree.rootDev !== nextTree.rootDev ||
		previousTree.rootIno !== nextTree.rootIno ||
		nextTree.entries.length > previousTree.entries.length
	)
		return false;
	const previousEntries = new Map(previousTree.entries.map(entry => [entry.relativePath, entry]));
	for (const entry of nextTree.entries) {
		const old = previousEntries.get(entry.relativePath);
		if (
			!old ||
			old.kind !== entry.kind ||
			old.dev !== entry.dev ||
			old.ino !== entry.ino ||
			old.nlink !== entry.nlink
		)
			return false;
		if (
			entry.kind === "file" &&
			!(
				(entry.size === old.size && entry.sha256 === old.sha256) ||
				(entry.size === "0" && entry.sha256 === EMPTY_PAYLOAD_SHA256)
			)
		)
			return false;
		if (entry.kind !== "file" && entry.size !== old.size) return false;
	}
	for (const key of [
		"detachedPaths",
		"nativeCodes",
		"retainedSuccessorPaths",
		"retainedPlaceholderPaths",
		"retainedUnknownPaths",
		"windowsErrorCodes",
	] as const) {
		const oldValues = previous[key] ?? [];
		const nextValues = next[key] ?? [];
		if (!oldValues.every(item => nextValues.includes(item))) return false;
	}
	return previous.payloadDurable !== true || next.payloadDurable === true;
}
