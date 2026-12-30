import { createHash } from "node:crypto";
import * as fsSync from "node:fs";
import * as path from "node:path";
import {
	FileSessionStorage,
	SessionDeleteVerificationError,
	type SessionStorage,
	type VerifiedSessionDeleteResult,
	type VerifiedSessionDeleteTarget,
} from "../../src/session/session-storage";

/**
 * A host store that keeps every transcript under a vault directory instead of the managed
 * sessions directory, so no transcript exists at the path the session manager reports and the
 * filesystem inventory cannot find it. It is shared by processes through the two env vars.
 */
export function createSessionStorage(): SessionStorage {
	const vaultEnv = () => {
		const logicalRoot = process.env.GJC_TEST_VAULT_LOGICAL_ROOT;
		const vault = process.env.SESSION_STORE_ROOT ?? process.env.GJC_TEST_VAULT_DIR;
		if (!logicalRoot || !vault) throw new Error("vault env is not set");
		return { logicalRoot, vault };
	};
	vaultEnv();
	const inner = new FileSessionStorage();
	const toPhysical = (value: string) => {
		const { logicalRoot, vault } = vaultEnv();
		const relative = path.relative(logicalRoot, value);
		return relative.startsWith("..") || path.isAbsolute(relative) ? value : path.join(vault, relative);
	};
	const toLogical = (value: string) => {
		const { logicalRoot, vault } = vaultEnv();
		const relative = path.relative(vault, value);
		return relative.startsWith("..") || path.isAbsolute(relative) ? value : path.join(logicalRoot, relative);
	};
	const mapTarget = (target: VerifiedSessionDeleteTarget): VerifiedSessionDeleteTarget => ({
		...target,
		sessionsRoot: toPhysical(target.sessionsRoot),
		transcriptPath: toPhysical(target.transcriptPath),
		...(target.plannedArtifactsPath ? { plannedArtifactsPath: toPhysical(target.plannedArtifactsPath) } : {}),
		...(target.plannedTranscriptPath ? { plannedTranscriptPath: toPhysical(target.plannedTranscriptPath) } : {}),
		...(target.detachedArtifactsPath ? { detachedArtifactsPath: toPhysical(target.detachedArtifactsPath) } : {}),
		...(target.detachedTranscriptPath ? { detachedTranscriptPath: toPhysical(target.detachedTranscriptPath) } : {}),
		...(target.retainedArtifactsSuccessorPath
			? { retainedArtifactsSuccessorPath: toPhysical(target.retainedArtifactsSuccessorPath) }
			: {}),
		...(target.retainedArtifactsPlaceholderPath
			? { retainedArtifactsPlaceholderPath: toPhysical(target.retainedArtifactsPlaceholderPath) }
			: {}),
		...(target.retainedArtifactsUnknownPath
			? { retainedArtifactsUnknownPath: toPhysical(target.retainedArtifactsUnknownPath) }
			: {}),
		...(target.retainedTranscriptSuccessorPath
			? { retainedTranscriptSuccessorPath: toPhysical(target.retainedTranscriptSuccessorPath) }
			: {}),
		...(target.retainedTranscriptPlaceholderPath
			? { retainedTranscriptPlaceholderPath: toPhysical(target.retainedTranscriptPlaceholderPath) }
			: {}),
		...(target.retainedTranscriptUnknownPath
			? { retainedTranscriptUnknownPath: toPhysical(target.retainedTranscriptUnknownPath) }
			: {}),
	});
	const mapResult = (result: VerifiedSessionDeleteResult): VerifiedSessionDeleteResult => {
		if (result.kind !== "cleanup_pending") return result;
		if (result.phase === "artifacts")
			return {
				...result,
				detachedArtifactsPath: toLogical(result.detachedArtifactsPath),
				...(result.retainedSuccessorPath ? { retainedSuccessorPath: toLogical(result.retainedSuccessorPath) } : {}),
				...(result.retainedPlaceholderPath
					? { retainedPlaceholderPath: toLogical(result.retainedPlaceholderPath) }
					: {}),
				...(result.retainedUnknownPath ? { retainedUnknownPath: toLogical(result.retainedUnknownPath) } : {}),
			};
		if (result.phase === "transcript")
			return {
				...result,
				...(result.detachedTranscriptPath
					? { detachedTranscriptPath: toLogical(result.detachedTranscriptPath) }
					: {}),
				...(result.retainedSuccessorPath ? { retainedSuccessorPath: toLogical(result.retainedSuccessorPath) } : {}),
				...(result.retainedPlaceholderPath
					? { retainedPlaceholderPath: toLogical(result.retainedPlaceholderPath) }
					: {}),
				...(result.retainedUnknownPath ? { retainedUnknownPath: toLogical(result.retainedUnknownPath) } : {}),
			};
		return result;
	};
	const verifiedDelete = async (target: VerifiedSessionDeleteTarget): Promise<VerifiedSessionDeleteResult> => {
		if (process.env.GJC_TEST_VAULT_ONE_CALL_DELETE === "1") {
			const mapped = mapTarget(target);
			if (fsSync.existsSync(mapped.transcriptPath)) {
				await inner.deleteSessionWithArtifacts(mapped.transcriptPath);
				return { kind: "deleted" };
			}
		}
		const detachCrashMarker = process.env.GJC_TEST_VAULT_FAIL_AFTER_ARTIFACT_DETACH_MARKER;
		if (detachCrashMarker && fsSync.existsSync(detachCrashMarker)) {
			fsSync.rmSync(detachCrashMarker, { force: true });
			const mapped = mapTarget(target);
			const artifactsDir = mapped.transcriptPath.slice(0, -6);
			if (!mapped.plannedArtifactsPath || !fsSync.existsSync(artifactsDir))
				throw new Error("simulated detach crash needs a planned path and artifact directory");
			fsSync.renameSync(artifactsDir, mapped.plannedArtifactsPath);
			throw new SessionDeleteVerificationError("artifacts", "simulated crash after artifact detach");
		}
		const faultMarker = process.env.GJC_TEST_VAULT_FAIL_DELETE_MARKER;
		if (faultMarker && fsSync.existsSync(faultMarker)) {
			fsSync.rmSync(faultMarker, { force: true });
			const snapshot = inner.readSnapshotSync(toPhysical(target.transcriptPath));
			return {
				kind: "cleanup_pending",
				phase: "transcript",
				error: new Error("simulated transient host-store cleanup"),
				transcriptIdentity: {
					dev: snapshot.stat.dev,
					ino: snapshot.stat.ino,
					nlink: snapshot.stat.nlink ?? 1n,
					size: snapshot.stat.size,
					mtimeNs: snapshot.stat.mtimeNs,
					sha256: createHash("sha256").update(snapshot.bytes).digest("hex"),
				},
			};
		}
		return mapResult(await inner.deleteSessionVerified(mapTarget(target)));
	};
	return new Proxy(inner, {
		get(target, property) {
			if (property === "deleteSessionVerified") {
				if (process.env.GJC_TEST_VAULT_NO_VERIFIED_DELETE === "1") return undefined;
				return verifiedDelete;
			}
			if (property === "readSnapshotSync" && process.env.GJC_TEST_VAULT_DENY_READ_SNAPSHOT === "1")
				return () => {
					throw new Error("full transcript snapshot read denied");
				};
			if (
				(property === "readTextPrefix" || property === "statSync") &&
				process.env.GJC_TEST_VAULT_DENY_METADATA_READ === "1"
			)
				return () => {
					throw new Error("host store metadata read denied");
				};
			if (
				(property === "readRangeSync" || property === "readRange") &&
				process.env.GJC_TEST_VAULT_NO_RANGE_READ === "1"
			)
				return undefined;
			const member = Reflect.get(target, property, target) as unknown;
			if (typeof member !== "function") return member;
			return (...args: unknown[]) => {
				if (
					property === "readSnapshotSync" &&
					process.env.GJC_TEST_VAULT_DENY_TAIL_SNAPSHOT === "1" &&
					new Error().stack?.includes("readRetainedTranscriptTail")
				)
					throw new Error("full transcript snapshot read denied in retained tail");
				const mapped = args.map((arg, index) =>
					typeof arg === "string" && (index === 0 || /rename|copy|link|move/i.test(String(property)))
						? toPhysical(arg)
						: arg,
				);
				const result = (member as (...a: unknown[]) => unknown).apply(target, mapped);
				if (property === "statSync" && process.env.GJC_TEST_VAULT_GROW_AFTER_STAT_SYNC === String(args[0])) {
					try {
						fsSync.truncateSync(String(mapped[0]), 128 * 1024 * 1024 + 1);
					} catch {
						// Best-effort race simulation for the broker admission test.
					}
				}
				return property === "listFilesSync" && Array.isArray(result)
					? result.map(entry => toLogical(String(entry)))
					: result;
			};
		},
	}) as SessionStorage;
}
