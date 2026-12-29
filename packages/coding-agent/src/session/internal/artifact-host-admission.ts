import * as path from "node:path";
import * as util from "node:util";
import { type ManagedFileSnapshot, sameIdentity } from "../../sdk/session-readonly/inspection";
import { SAFE_SESSION_ID } from "../session-owner-holder";
import { assertDisjointArtifactRoots, inspectWitnessedArtifactIds } from "./artifact-id-control";
import { readArtifactSessionReceipt } from "./artifact-issuance-receipt";
import { fingerprintArtifactTranscript } from "./artifact-transcript-inventory";
import { type ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

interface ArtifactRestartCandidate {
	readonly sessionId: string;
	readonly parent: ManagedDirectoryRoot;
	readonly witness: ManagedDirectoryRoot;
	readonly transcripts: ManagedDirectoryRoot;
	readonly name: string;
}

/** Independently protected host state, not reconstructed from the candidate tree. */
export interface ArtifactHostCheckpoint extends ArtifactRestartCandidate {
	readonly generation: string;
	readonly nextId: bigint;
	readonly transcript: ManagedFileSnapshot["identity"];
}

function openReadOnly(root: ManagedDirectoryRoot): ManagedSessionDescendantStore {
	if (!path.isAbsolute(root.canonicalPath) || path.resolve(root.canonicalPath) !== root.canonicalPath)
		throw new Error("invalid_artifact_root");
	return new ManagedSessionDescendantStore(
		root,
		root.canonicalPath,
		undefined,
		undefined,
		undefined,
		root,
		"read-only",
	);
}

/**
 * Offline restart inspection for an owner's own final transcript. The host holds
 * exclusive custody through delivery and reads its current, non-rollback record
 * synchronously. Neither outcome authorizes a write, recovery or group access.
 */
export async function inspectManagedArtifactAdmission(
	candidate: ArtifactRestartCandidate,
	lookup: (sessionId: string) => ArtifactHostCheckpoint | undefined,
): Promise<"verified" | "unknown"> {
	try {
		const { sessionId, parent, witness, transcripts, name } = candidate;
		if (process.platform !== "linux" || typeof sessionId !== "string" || !SAFE_SESSION_ID.test(sessionId))
			return "unknown";
		const checkpoint = structuredClone(lookup(sessionId));
		if (
			!checkpoint ||
			checkpoint.sessionId !== sessionId ||
			checkpoint.name !== name ||
			!util.isDeepStrictEqual(checkpoint.parent, parent) ||
			!util.isDeepStrictEqual(checkpoint.witness, witness) ||
			!util.isDeepStrictEqual(checkpoint.transcripts, transcripts)
		)
			return "unknown";

		// Only the host, never a candidate, supplies paths to open.
		const owner = openReadOnly(checkpoint.parent);
		let proof: ManagedSessionDescendantStore | undefined;
		let files: ManagedSessionDescendantStore | undefined;
		try {
			proof = openReadOnly(checkpoint.witness);
			files = openReadOnly(checkpoint.transcripts);
			assertDisjointArtifactRoots(owner, files);
			assertDisjointArtifactRoots(proof, files);
			const actual = await fingerprintArtifactTranscript(files, name, sessionId);
			if (!sameIdentity(actual, checkpoint.transcript) || actual.sha256 !== checkpoint.transcript.sha256)
				return "unknown";
			// Re-read the host after the chunked scan. All remaining operations are synchronous.
			if (!util.isDeepStrictEqual(checkpoint, lookup(sessionId))) return "unknown";
			const receipt = readArtifactSessionReceipt(owner, proof, sessionId);
			if (receipt.generation !== checkpoint.generation) return "unknown";
			const control = openReadOnly(receipt.control);
			try {
				if (inspectWitnessedArtifactIds(control, proof, receipt.generation) !== checkpoint.nextId) return "unknown";
			} finally {
				control.close();
			}
			files.verifyRootSecurity();
			files.readRangeExpectedSync(name, 0, 0, actual);
			return "verified";
		} finally {
			files?.close();
			proof?.close();
			owner.close();
		}
	} catch {
		return "unknown";
	}
}
