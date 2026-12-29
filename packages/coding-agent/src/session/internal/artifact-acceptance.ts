import * as crypto from "node:crypto";
import { type ManagedFileSnapshot, sameIdentity } from "../../sdk/session-readonly/inspection";
import {
	type ArtifactGroupIdentity,
	type ArtifactGroupItem,
	validateArtifactGroupIdentity,
} from "./artifact-group-record";
import {
	type HostedArtifactAttemptTarget,
	inspectHostedArtifactEvidence,
	inspectPrivateArtifactEvidence,
} from "./artifact-group-store";
import { captureHostedArtifactState } from "./artifact-host-checkpoint";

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

/** An independently authorized final child transcript. Never the owner's v7 issue header. */
export interface HostedArtifactAcceptanceTarget {
	readonly owner: HostedArtifactAttemptTarget;
	readonly transcripts: ManagedSessionDescendantStore;
	readonly name: string;
	readonly transcriptId: string;
}

type Identity = ManagedFileSnapshot["identity"];
type Acceptance = { status: "accepted"; transaction: ArtifactGroupIdentity } | { status: "unknown" };

type DecisionTarget = Pick<ArtifactAcceptanceTarget, "transcripts" | "name" | "transcriptId"> & {
	readonly store: ManagedSessionDescendantStore;
} & (
		| { readonly kind: "private"; readonly owner: ArtifactAcceptanceTarget }
		| { readonly kind: "hosted"; readonly owner: HostedArtifactAttemptTarget; readonly check: () => void }
	);

function privateTarget(input: ArtifactAcceptanceTarget): DecisionTarget {
	const owner = { ...input };
	const { transcripts, name, transcriptId, witness } = owner;
	return { kind: "private", store: witness, owner, transcripts, name, transcriptId };
}

function hostedTarget(input: HostedArtifactAcceptanceTarget, signal: AbortSignal): DecisionTarget {
	signal.throwIfAborted();
	const owner = { ...input.owner };
	const { transcripts, name, transcriptId } = input;
	if (transcriptId === owner.sessionId) throw new Error("artifact_child_transcript_required");
	const state = captureHostedArtifactState(owner);
	if (owner.generation !== state.generation) throw new Error("artifact_issuance_changed");
	for (const root of [owner.host, owner.parent, owner.witness, owner.transcripts])
		assertDisjointArtifactRoots(root, transcripts);
	const check = () => {
		signal.throwIfAborted();
		state.check();
		signal.throwIfAborted();
	};
	return { kind: "hosted", store: owner.host, owner, transcripts, name, transcriptId, check };
}

function decision(target: DecisionTarget, identity: Identity) {
	const { store, transcripts, name, transcriptId } = target;
	const { parent, witness, sessionId, generation, attemptId } = target.owner;
	if (target.kind === "hosted") target.check();
	else {
		assertDisjointArtifactRoots(parent, transcripts);
		assertDisjointArtifactRoots(witness, transcripts);
	}
	const evidence =
		target.kind === "hosted"
			? inspectHostedArtifactEvidence(target.owner)
			: inspectPrivateArtifactEvidence(parent, witness, sessionId, generation, attemptId);
	if (evidence?.result.status !== "committed") throw new Error("artifact_attempt_unverified");
	const { transaction } = evidence.result;
	const { scope, issuance, ticketFingerprint, key, root, decisionName } = evidence;
	const directory = transcripts.subtreeRootAuthority;
	const digest = crypto
		.createHash("sha256")
		.update(
			JSON.stringify([
				target.kind === "hosted" ? "artifact-hosted-child-acceptance:v1" : "artifact-acceptance:v1",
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
		const observed = store.inspectArtifactBucket(key);
		if (observed?.dev !== root.dev || observed.ino !== root.ino) throw new Error("artifact_bucket_changed");
		if (target.kind === "hosted") target.check();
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
	const target = privateTarget(input);
	const group = validateArtifactGroupIdentity(transaction);
	const final = { ...expected };
	const identity = await finalIdentity(target);
	recordDecision(target, group, final, identity);
}

/** Only after irrevocable child approval. Revocation stops delivery, not a link already made. */
export async function recordHostedArtifactAcceptance(
	input: HostedArtifactAcceptanceTarget,
	transaction: ArtifactGroupIdentity,
	expected: Identity,
	signal: AbortSignal,
): Promise<void> {
	const target = hostedTarget(input, signal);
	const group = validateArtifactGroupIdentity(transaction);
	const final = { ...expected };
	const identity = await finalIdentity(target, signal);
	signal.throwIfAborted();
	recordDecision(target, group, final, identity);
	signal.throwIfAborted();
}

function finalIdentity(target: DecisionTarget, signal?: AbortSignal): Promise<Identity> {
	const { store, transcripts, name, transcriptId } = target;
	store.assertArtifactNamespaceOwner();
	store.assertImmutableArtifactPublicationSupported();
	return fingerprintArtifactTranscript(transcripts, name, transcriptId, signal);
}

function recordDecision(target: DecisionTarget, group: ArtifactGroupIdentity, final: Identity, identity: Identity) {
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
	const bucket = target.store.openArtifactBucketForPublication(proof.key);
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
export async function inspectPrivateArtifactAcceptance(input: ArtifactAcceptanceTarget): Promise<Acceptance> {
	const group = await inspectAcceptedArtifactGroup(input);
	return group ? { status: "accepted", transaction: group.transaction } : { status: "unknown" };
}

interface AcceptedGroup {
	readonly transaction: ArtifactGroupIdentity;
	readonly items: readonly ArtifactGroupItem[];
}

/** Verified members for a separately approved offline reader. Not permission to search. */
export async function inspectAcceptedArtifactGroup(input: ArtifactAcceptanceTarget): Promise<AcceptedGroup | null> {
	try {
		const target = privateTarget(input);
		const identity = await fingerprintArtifactTranscript(target.transcripts, target.name, target.transcriptId);
		return inspectDecision(target, identity);
	} catch {
		return null;
	}
}

/** Read-only observation under a current grant. No decision can reactivate a revoked grant. */
export async function inspectHostedArtifactAcceptance(
	input: HostedArtifactAcceptanceTarget,
	signal: AbortSignal,
): Promise<Acceptance> {
	const group = await inspectAcceptedHostedArtifactGroup(input, signal);
	return group && !signal.aborted ? { status: "accepted", transaction: group.transaction } : { status: "unknown" };
}

/** A hosted reader needs its own grant; never fall back to the witness-only decision. */
export async function inspectAcceptedHostedArtifactGroup(
	input: HostedArtifactAcceptanceTarget,
	signal: AbortSignal,
): Promise<AcceptedGroup | null> {
	try {
		const target = hostedTarget(input, signal);
		const identity = await fingerprintArtifactTranscript(
			target.transcripts,
			target.name,
			target.transcriptId,
			signal,
		);
		const group = inspectDecision(target, identity);
		signal.throwIfAborted();
		return group;
	} catch {
		return null;
	}
}

function inspectDecision(target: DecisionTarget, identity: Identity): AcceptedGroup | null {
	const { store } = target;
	const proof = decision(target, identity);
	const bucket = new ManagedSessionDescendantStore(
		store.subtreeRootAuthority,
		proof.root.canonicalPath,
		undefined,
		store.securityPolicy,
		store.profileAgentDir,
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
}
