import {
	captureTranscriptArtifactApproval,
	type TranscriptDeleteIdentity,
} from "../session/internal/managed-session-scope";
import { type DeleteSessionTranscriptResult, SessionManager } from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";
import { SessionDeleteVerificationError } from "../session/session-storage";
import { inspectManagedFileNoFollow } from "./session-readonly/inspection";

export type { SessionStorageFileIdentity } from "../session/session-storage";
export type { TranscriptDeleteIdentity };

/** Capture at the point of user intent, never again on replay. Does not grant deletion authority. */
export function captureTranscriptDeleteIdentity(file: string): TranscriptDeleteIdentity {
	const { identity } = inspectManagedFileNoFollow(file, 0);
	if (!identity.sha256 || identity.nlink !== 1n)
		throw new SessionDeleteVerificationError("identity", "Expected a single-link transcript with a digest");
	return {
		dev: identity.dev,
		ino: identity.ino,
		nlink: identity.nlink,
		size: identity.size,
		mtimeNs: identity.mtimeNs,
		sha256: identity.sha256,
		artifacts: captureTranscriptArtifactApproval(file),
	};
}

export type {
	DeleteSessionTranscriptCleanupPhase,
	DeleteSessionTranscriptResult,
} from "../session/session-manager";

export interface DeleteSessionTranscriptOptions {
	/** Session id the caller authorized independently of the transcript header. */
	readonly expectedSessionId: string;
	/** Transcript and artifact tree (or absence) captured together at request time. */
	readonly expectedIdentity: TranscriptDeleteIdentity;
	/** This contract deletes only a managed transcript through its tombstone authority. */
	readonly managed: true;
	/** Claim surface for refusing a session another process holds. */
	readonly owner?: { readonly surface: SessionOwnerSurface };
}

/**
 * Delete a managed transcript only while it still matches the caller's expected
 * session id and exact file identity. This single-transcript approval does not authorize
 * paired migrations, prior retirements or separate task artifact owners. Those cases
 * are refused. Absent paths return `absent` without mutation.
 */
export async function deleteSessionTranscript(
	file: string,
	options: DeleteSessionTranscriptOptions,
): Promise<DeleteSessionTranscriptResult> {
	const ownership = { surface: options.owner?.surface ?? sessionOwnerSurface() };
	return SessionManager.deleteTranscriptVerified(
		file,
		{
			sessionId: options.expectedSessionId,
			identity: options.expectedIdentity,
			managed: options.managed,
		},
		ownership,
	);
}
