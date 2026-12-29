import * as crypto from "node:crypto";
import { type ManagedFileSnapshot, sameIdentity } from "../../sdk/session-readonly/inspection";
import {
	type ArtifactGroupIdentity,
	type ArtifactGroupItem,
	validateArtifactGroupIdentity,
} from "./artifact-group-record";
import { inspectPrivateArtifactEvidence } from "./artifact-group-store";
import { assertDisjointArtifactRoots } from "./artifact-id-control";
import { captureInventoryTranscript, fingerprintArtifactTranscript } from "./artifact-transcript-inventory";
import { ManagedSessionDescendantStore } from "./managed-session-storage";

/** Trusted offline mapping. A nested transcript need not own its parent's artifacts. */
export interface ArtifactAcceptanceTarget {
	readonly parent: ManagedSessionDescendantStore;
	readonly witness: ManagedSessionDescendantStore;
	readonly sessionId: string;
	readonly generation: string;
	readonly attemptId: string;
	readonly transcripts: ManagedSessionDescendantStore;
	readonly name: string;
	readonly transcriptId: string;
}

type Identity = ManagedFileSnapshot["identity"];

function decision(target: ArtifactAcceptanceTarget, identity: Identity) {
	const { parent, witness, sessionId, generation, attemptId, transcripts, name, transcriptId } = target;
	assertDisjointArtifactRoots(parent, transcripts);
	assertDisjointArtifactRoots(witness, transcripts);
	const evidence = inspectPrivateArtifactEvidence(parent, witness, sessionId, generation, attemptId);
	if (evidence?.result.status !== "committed") throw new Error("artifact_attempt_unverified");
	const { transaction } = evidence.result;
	const { scope, issuance, ticketFingerprint, key, root, decisionName } = evidence;
	const directory = transcripts.subtreeRootAuthority;
	const digest = crypto
		.createHash("sha256")
		.update(
			JSON.stringify([
				"artifact-acceptance:v1",
				scope,
				issuance,
				ticketFingerprint,
				transaction.generation,
				transaction.group,
				transaction.start,
				transaction.count,
				directory.canonicalPath,
				String(directory.dev),
				String(directory.ino),
				name,
				transcriptId,
				String(identity.dev),
				String(identity.ino),
				identity.size,
				String(identity.mtimeNs),
				String(identity.ctimeNs),
				identity.sha256,
			]),
		)
		.digest();
	const bytes = Buffer.concat([Buffer.from("AAC1"), digest]);
	const check = () => {
		captureInventoryTranscript(transcripts, name, transcriptId);
		transcripts.readRangeExpectedSync(name, 0, 0, identity);
		const observed = witness.inspectArtifactBucket(key);
		if (observed?.dev !== root.dev || observed.ino !== root.ino) throw new Error("artifact_bucket_changed");
	};
	check();
	return { key, root, decisionName, bytes, transaction, items: evidence.result.items, check };
}

/**
 * Offline, exclusive owner only, after irrevocable acceptance of this exact
 * transcript and mapping (including any deferred append). Never infer acceptance
 * from transcript mentions. On any error inspect only: the link may have landed.
 */
export async function recordPrivateArtifactAcceptance(
	input: ArtifactAcceptanceTarget,
	transaction: ArtifactGroupIdentity,
	expected: Identity,
): Promise<void> {
	const target = { ...input };
	const group = validateArtifactGroupIdentity(transaction);
	const final = { ...expected };
	const { witness, transcripts, name, transcriptId } = target;
	witness.assertArtifactNamespaceOwner();
	witness.assertImmutableArtifactPublicationSupported();
	const identity = await fingerprintArtifactTranscript(transcripts, name, transcriptId);
	if (!sameIdentity(identity, final) || identity.sha256 !== final.sha256)
		throw new Error("artifact_transcript_changed");
	const proof = decision(target, identity);
	const observed = proof.transaction;
	if (
		group.generation !== observed.generation ||
		group.group !== observed.group ||
		group.start !== observed.start ||
		group.count !== observed.count
	)
		throw new Error("artifact_acceptance_group_mismatch");
	const bucket = witness.openArtifactBucketForPublication(proof.key);
	try {
		proof.check();
		const published = bucket.publishImmutableArtifact(proof.decisionName, proof.bytes);
		const current = bucket.readRangeExpectedSync(proof.decisionName, 0, proof.bytes.length, published);
		if (!proof.bytes.equals(current.bytes) || !decision(target, identity).bytes.equals(proof.bytes))
			throw new Error("artifact_acceptance_changed");
		bucket.readRangeExpectedSync(proof.decisionName, 0, 0, published);
		proof.check();
	} finally {
		bucket.close();
	}
}

/** Only a matching private decision, committed group and unchanged final file
 * count. Unknown never grants permission to retry, withdraw, publish or clean up. */
export async function inspectPrivateArtifactAcceptance(
	input: ArtifactAcceptanceTarget,
): Promise<{ status: "accepted"; transaction: ArtifactGroupIdentity } | { status: "unknown" }> {
	const group = await inspectAcceptedArtifactGroup(input);
	return group ? { status: "accepted", transaction: group.transaction } : { status: "unknown" };
}

/** Verified members for a separately approved offline reader. Not permission to search. */
export async function inspectAcceptedArtifactGroup(input: ArtifactAcceptanceTarget): Promise<{
	readonly transaction: ArtifactGroupIdentity;
	readonly items: readonly ArtifactGroupItem[];
} | null> {
	try {
		const target = { ...input };
		const { witness, transcripts, name, transcriptId } = target;
		const identity = await fingerprintArtifactTranscript(transcripts, name, transcriptId);
		const proof = decision(target, identity);
		const bucket = new ManagedSessionDescendantStore(
			witness.subtreeRootAuthority,
			proof.root.canonicalPath,
			undefined,
			witness.securityPolicy,
			witness.profileAgentDir,
			proof.root,
			"read-only",
		);
		try {
			const file = bucket.captureArtifactDescriptor(proof.decisionName);
			if (file?.nlink !== 1n || file.size !== proof.bytes.length) return null;
			const { bytes } = bucket.readRangeExpectedSync(proof.decisionName, 0, file.size, file);
			if (!proof.bytes.equals(bytes)) return null;
			const after = decision(target, identity);
			if (!after.bytes.equals(proof.bytes)) return null;
			bucket.readRangeExpectedSync(proof.decisionName, 0, 0, file);
			proof.check();
			return { transaction: proof.transaction, items: after.items };
		} finally {
			bucket.close();
		}
	} catch {
		return null;
	}
}
