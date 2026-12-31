import { createHash } from "node:crypto";
import * as path from "node:path";
import {
	captureSessionDerivedSpillJournal,
	resumeSessionDerivedSpillCleanup,
	type SessionDerivedArtifactsAuthorization,
	type SessionDerivedArtifactsCleanupResult,
	type SessionDerivedFileIdentity,
	type SessionDerivedSpillCleanupEvidence,
	type SessionDerivedSpillJournal,
	type SessionDerivedSpillJournalFile,
	type SessionDerivedSpillJournalTargetIdentity,
} from "../session-storage";
import { issueManagedSpillJournalCleanupCapability } from "./managed-spill-capability";
import { isDerivedSessionMemoryFile } from "./session-memory-sidecar";

type TargetShape = {
	readonly path: string;
	readonly sessionId: string;
	readonly identity: SessionDerivedSpillJournalTargetIdentity;
};

function durabilityFailed(): never {
	throw new Error("durability_failed");
}

function parseBigIntString(value: unknown): bigint {
	if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/u.test(value)) durabilityFailed();
	try {
		return BigInt(value);
	} catch {
		durabilityFailed();
	}
}

function parseDeviceBigIntString(value: unknown): bigint {
	if (typeof value !== "string" || !/^-?(?:0|[1-9][0-9]*)$/u.test(value)) durabilityFailed();
	try {
		return BigInt(value);
	} catch {
		durabilityFailed();
	}
}

function parseDigest(value: unknown): string {
	if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) durabilityFailed();
	return value;
}

function exactKeys(value: unknown, keys: readonly string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) durabilityFailed();
	const record = value as Record<string, unknown>;
	const actual = Object.keys(record);
	if (actual.length !== keys.length || !keys.every(key => Object.hasOwn(record, key))) durabilityFailed();
	return record;
}

function sameTranscriptPath(left: string, right: string): boolean {
	const resolvedLeft = path.resolve(left);
	const resolvedRight = path.resolve(right);
	if (resolvedLeft === resolvedRight) return true;
	return process.platform === "win32" && resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
}

function parseSpillIdentity(raw: unknown): SessionDerivedFileIdentity {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) durabilityFailed();
	const record = raw as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!["dev", "ino", "nlink", "size", "mtimeNs", "ctimeNs", "sha256", "birthtimeNs"].includes(key))
			durabilityFailed();
	}
	if (
		!Object.hasOwn(record, "dev") ||
		!Object.hasOwn(record, "ino") ||
		!Object.hasOwn(record, "nlink") ||
		!Object.hasOwn(record, "size") ||
		!Object.hasOwn(record, "mtimeNs") ||
		!Object.hasOwn(record, "ctimeNs") ||
		!Object.hasOwn(record, "sha256")
	)
		durabilityFailed();
	const nlink = parseBigIntString(record.nlink);
	if (nlink !== 1n) durabilityFailed();
	if (typeof record.size !== "number" || !Number.isSafeInteger(record.size) || record.size < 0) durabilityFailed();
	const identity: SessionDerivedFileIdentity = {
		dev: parseDeviceBigIntString(record.dev),
		ino: parseBigIntString(record.ino),
		nlink,
		size: record.size,
		mtimeNs: parseBigIntString(record.mtimeNs),
		ctimeNs: parseBigIntString(record.ctimeNs),
		sha256: parseDigest(record.sha256),
	};
	if (Object.hasOwn(record, "birthtimeNs")) identity.birthtimeNs = parseBigIntString(record.birthtimeNs);
	return identity;
}

function parseTargetIdentity(raw: unknown, target: TargetShape): SessionDerivedSpillJournalTargetIdentity {
	const record = exactKeys(raw, ["canonicalPath", "sessionId", "dev", "ino", "size", "mtimeMs", "mtimeNs", "sha256"]);
	if (
		typeof record.canonicalPath !== "string" ||
		typeof record.sessionId !== "string" ||
		typeof record.size !== "number" ||
		!Number.isSafeInteger(record.size) ||
		record.size < 0 ||
		typeof record.mtimeMs !== "number" ||
		!Number.isFinite(record.mtimeMs) ||
		record.sessionId.length === 0 ||
		record.canonicalPath !== target.identity.canonicalPath ||
		record.sessionId !== target.sessionId ||
		record.sessionId !== target.identity.sessionId ||
		parseDeviceBigIntString(record.dev) !== target.identity.dev ||
		parseBigIntString(record.ino) !== target.identity.ino ||
		record.size !== target.identity.size ||
		record.mtimeMs !== target.identity.mtimeMs ||
		parseBigIntString(record.mtimeNs) !== target.identity.mtimeNs
	)
		durabilityFailed();
	const sha256 = parseDigest(record.sha256);
	if (sha256 !== target.identity.sha256) durabilityFailed();
	return {
		canonicalPath: record.canonicalPath,
		sessionId: record.sessionId,
		dev: target.identity.dev,
		ino: target.identity.ino,
		size: record.size,
		mtimeMs: record.mtimeMs,
		mtimeNs: target.identity.mtimeNs,
		sha256,
	};
}

function parseJournalFile(raw: unknown, target: TargetShape): SessionDerivedSpillJournalFile {
	const record = exactKeys(raw, ["name", "path", "identity", "plannedQuarantinePath"]);
	const directory = path.dirname(target.path);
	const caseInsensitive = process.platform === "win32";
	if (
		typeof record.name !== "string" ||
		typeof record.path !== "string" ||
		typeof record.plannedQuarantinePath !== "string" ||
		record.path !== path.resolve(record.path) ||
		path.dirname(record.path) !== directory ||
		!spillPrefixMatches(record.path, `${target.path}.spill.`, caseInsensitive) ||
		!isDerivedSessionMemoryFile(record.path, target.path, { caseInsensitive }) ||
		record.name !== path.basename(record.path)
	)
		durabilityFailed();
	const planned = record.plannedQuarantinePath;
	if (
		planned !== path.resolve(planned) ||
		path.dirname(planned) !== directory ||
		!path.basename(planned).startsWith(".gjc-delete-spill-") ||
		planned === record.path
	)
		durabilityFailed();
	return Object.freeze({
		name: record.name,
		path: record.path,
		identity: parseSpillIdentity(record.identity),
		plannedQuarantinePath: planned,
	});
}

function spillPrefixMatches(candidate: string, prefix: string, caseInsensitive: boolean): boolean {
	return caseInsensitive ? candidate.toLowerCase().startsWith(prefix.toLowerCase()) : candidate.startsWith(prefix);
}

/** Parse and re-bind a tombstone spill journal against its retired target. */
export function parseManagedSpillJournal(raw: unknown, target: TargetShape): SessionDerivedSpillJournal {
	const record = exactKeys(raw, ["schemaVersion", "transcriptPath", "targetIdentity", "parentIdentity", "spillFiles"]);
	if (record.schemaVersion !== 1) durabilityFailed();
	if (
		typeof record.transcriptPath !== "string" ||
		record.transcriptPath !== path.resolve(target.path) ||
		!sameTranscriptPath(record.transcriptPath, target.path)
	)
		durabilityFailed();
	const targetIdentity = parseTargetIdentity(record.targetIdentity, target);
	const parent = exactKeys(record.parentIdentity, ["dev", "ino"]);
	const parentIdentity = { dev: parseDeviceBigIntString(parent.dev), ino: parseBigIntString(parent.ino) };
	if (!Array.isArray(record.spillFiles) || record.spillFiles.length === 0) durabilityFailed();
	const spillFiles: SessionDerivedSpillJournalFile[] = [];
	const reserved = new Set<string>([path.resolve(target.path), path.resolve(target.path).slice(0, -6)]);
	const register = (pathname: string): void => {
		if (reserved.has(pathname)) durabilityFailed();
		reserved.add(pathname);
	};
	for (const rawFile of record.spillFiles) {
		const spill = parseJournalFile(rawFile, target);
		register(spill.path);
		register(spill.plannedQuarantinePath);
		register(`${spill.plannedQuarantinePath}.recovery`);
		register(`${spill.plannedQuarantinePath}.placeholder`);
		spillFiles.push(spill);
	}
	return Object.freeze({
		schemaVersion: 1,
		transcriptPath: record.transcriptPath,
		targetIdentity,
		parentIdentity,
		spillFiles: Object.freeze(spillFiles),
	});
}

function parseEvidencePath(value: unknown, targetPath: string, prefix: ".gjc-delete-spill-" | ".gjc-"): string {
	if (typeof value !== "string") durabilityFailed();
	const resolved = path.resolve(value);
	if (
		value !== resolved ||
		path.dirname(value) !== path.dirname(targetPath) ||
		!path.basename(value).startsWith(prefix)
	)
		durabilityFailed();
	return value;
}

function parseCompletedSpill(
	raw: unknown,
	journal: SessionDerivedSpillJournal,
): { spillPath: string; plannedQuarantinePath: string } {
	const record = exactKeys(raw, ["spillPath", "plannedQuarantinePath"]);
	if (typeof record.spillPath !== "string" || typeof record.plannedQuarantinePath !== "string") durabilityFailed();
	const matched = journal.spillFiles.find(
		spill => spill.path === record.spillPath && spill.plannedQuarantinePath === record.plannedQuarantinePath,
	);
	if (!matched) durabilityFailed();
	return { spillPath: matched.path, plannedQuarantinePath: matched.plannedQuarantinePath };
}

/** Parse and cross-check durable spill cleanup evidence against the tombstone journal. */
export function parseManagedSpillCleanupEvidence(
	raw: unknown,
	journal: SessionDerivedSpillJournal,
): SessionDerivedSpillCleanupEvidence | undefined {
	if (raw === undefined) return undefined;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) durabilityFailed();
	const record = raw as Record<string, unknown>;
	const allowed = [
		"spillPath",
		"plannedQuarantinePath",
		"detachedPath",
		"retainedSuccessorPath",
		"retainedPlaceholderPath",
		"retainedUnknownPath",
		"completedSpills",
		"payloadDurable",
	];
	if (Object.keys(record).some(key => !allowed.includes(key))) durabilityFailed();
	let active: SessionDerivedSpillJournalFile | undefined;
	if (record.spillPath !== undefined) {
		if (typeof record.spillPath !== "string") durabilityFailed();
		active = journal.spillFiles.find(spill => spill.path === record.spillPath);
		if (!active) durabilityFailed();
	}
	if (record.plannedQuarantinePath !== undefined) {
		if (typeof record.plannedQuarantinePath !== "string") durabilityFailed();
		const matched = journal.spillFiles.find(spill => spill.plannedQuarantinePath === record.plannedQuarantinePath);
		if (!matched || (active !== undefined && matched !== active)) durabilityFailed();
		active = matched;
	}
	const candidateFor = (value: string): SessionDerivedSpillJournalFile | undefined =>
		journal.spillFiles.find(
			spill =>
				value === spill.path ||
				value === spill.plannedQuarantinePath ||
				value === `${spill.plannedQuarantinePath}.recovery` ||
				value === `${spill.plannedQuarantinePath}.placeholder`,
		);
	const detachedPath =
		record.detachedPath === undefined
			? undefined
			: parseEvidencePath(record.detachedPath, journal.transcriptPath, ".gjc-delete-spill-");
	if (detachedPath !== undefined) {
		const owner = candidateFor(detachedPath);
		if (!owner || (active !== undefined && owner !== active)) durabilityFailed();
	}
	const completedSpills =
		record.completedSpills === undefined
			? undefined
			: (() => {
					if (!Array.isArray(record.completedSpills)) durabilityFailed();
					const seen = new Set<string>();
					return record.completedSpills.map(rawReceipt => {
						const receipt = parseCompletedSpill(rawReceipt, journal);
						if (seen.has(receipt.spillPath)) durabilityFailed();
						seen.add(receipt.spillPath);
						return receipt;
					});
				})();
	if (record.payloadDurable !== undefined && record.payloadDurable !== true) durabilityFailed();
	const retainedSuccessorPath =
		record.retainedSuccessorPath === undefined
			? undefined
			: parseEvidencePath(record.retainedSuccessorPath, journal.transcriptPath, ".gjc-");
	const retainedPlaceholderPath =
		record.retainedPlaceholderPath === undefined
			? undefined
			: parseEvidencePath(record.retainedPlaceholderPath, journal.transcriptPath, ".gjc-");
	// A failed native exchange can leave an unverified successor at the
	// original name. It blocks replay, never authorizes deleting that successor.
	const retainedUnknownPath =
		record.retainedUnknownPath === undefined
			? undefined
			: active && record.retainedUnknownPath === active.path
				? active.path
				: parseEvidencePath(record.retainedUnknownPath, journal.transcriptPath, ".gjc-");
	return {
		...(record.spillPath !== undefined ? { spillPath: record.spillPath } : {}),
		...(record.plannedQuarantinePath !== undefined ? { plannedQuarantinePath: record.plannedQuarantinePath } : {}),
		...(detachedPath !== undefined ? { detachedPath } : {}),
		...(retainedSuccessorPath !== undefined ? { retainedSuccessorPath } : {}),
		...(retainedPlaceholderPath !== undefined ? { retainedPlaceholderPath } : {}),
		...(retainedUnknownPath !== undefined ? { retainedUnknownPath } : {}),
		...(completedSpills !== undefined && completedSpills.length > 0 ? { completedSpills } : {}),
		...(record.payloadDurable === true ? { payloadDurable: true as const } : {}),
	};
}

/** Deterministic digest binding a completed receipt to the exact tombstone spill journal. */
export function managedSpillJournalDigest(journal: SessionDerivedSpillJournal): string {
	const record = {
		schemaVersion: journal.schemaVersion,
		transcriptPath: journal.transcriptPath,
		targetIdentity: {
			canonicalPath: journal.targetIdentity.canonicalPath,
			sessionId: journal.targetIdentity.sessionId,
			dev: journal.targetIdentity.dev.toString(),
			ino: journal.targetIdentity.ino.toString(),
			size: journal.targetIdentity.size,
			mtimeMs: journal.targetIdentity.mtimeMs,
			mtimeNs: journal.targetIdentity.mtimeNs.toString(),
			sha256: journal.targetIdentity.sha256,
		},
		parentIdentity: {
			dev: journal.parentIdentity.dev.toString(),
			ino: journal.parentIdentity.ino.toString(),
		},
		spillFiles: journal.spillFiles.map(spill => ({
			name: spill.name,
			path: spill.path,
			plannedQuarantinePath: spill.plannedQuarantinePath,
			identity: {
				dev: spill.identity.dev.toString(),
				ino: spill.identity.ino.toString(),
				nlink: (spill.identity.nlink ?? 1n).toString(),
				size: spill.identity.size,
				mtimeNs: spill.identity.mtimeNs.toString(),
				ctimeNs: spill.identity.ctimeNs.toString(),
				...(spill.identity.birthtimeNs !== undefined ? { birthtimeNs: spill.identity.birthtimeNs.toString() } : {}),
				sha256: spill.identity.sha256,
			},
		})),
	};
	return createHash("sha256").update(JSON.stringify(record), "utf8").digest("hex");
}

/** Bind an already-issued capture to the target identity before initial retirement. */
export function bindManagedSpillJournal(
	authorization: SessionDerivedArtifactsAuthorization,
	target: TargetShape,
): SessionDerivedSpillJournal | undefined {
	return captureSessionDerivedSpillJournal(authorization, target);
}

/** Resume spill cleanup from a journaled tombstone authorization. */
export async function cleanupManagedSpillJournal(
	targetPath: string,
	journal: SessionDerivedSpillJournal,
	priorEvidence?: SessionDerivedSpillCleanupEvidence,
): Promise<SessionDerivedArtifactsCleanupResult> {
	const resolved = path.resolve(targetPath);
	if (journal.transcriptPath !== resolved) throw new Error("durability_failed");
	const capability = issueManagedSpillJournalCleanupCapability(resolved, journal);
	return resumeSessionDerivedSpillCleanup(capability, priorEvidence);
}

/** Project a pending cleanup result into serializable pending-receipt evidence. */
export function managedSpillCleanupEvidence(
	result: Extract<SessionDerivedArtifactsCleanupResult, { kind: "pending" }>,
): SessionDerivedSpillCleanupEvidence {
	return {
		...(result.spillPath !== undefined ? { spillPath: result.spillPath } : {}),
		...(result.plannedQuarantinePath !== undefined ? { plannedQuarantinePath: result.plannedQuarantinePath } : {}),
		...(result.detachedPath !== undefined ? { detachedPath: result.detachedPath } : {}),
		...(result.retainedSuccessorPath !== undefined ? { retainedSuccessorPath: result.retainedSuccessorPath } : {}),
		...(result.retainedPlaceholderPath !== undefined
			? { retainedPlaceholderPath: result.retainedPlaceholderPath }
			: {}),
		...(result.retainedUnknownPath !== undefined ? { retainedUnknownPath: result.retainedUnknownPath } : {}),
		...(result.completedSpills && result.completedSpills.length > 0
			? {
					completedSpills: result.completedSpills.map(receipt => ({
						spillPath: receipt.spillPath,
						plannedQuarantinePath: receipt.plannedQuarantinePath,
					})),
				}
			: {}),
		...(result.payloadDurable === true ? { payloadDurable: true as const } : {}),
	};
}
