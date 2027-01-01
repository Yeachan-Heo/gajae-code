import * as crypto from "node:crypto";
import { MANAGED_SESSION_READ_RANGE_MAX_BYTES, type ManagedFileIdentity } from "../../sdk/session-readonly/inspection";
import type { SessionStorageStat } from "../../sdk/session-readonly/storage";
import { SAFE_SESSION_ID } from "../session-owner-holder";
import {
	type ArtifactGroupIdentity,
	type ArtifactGroupIntentSlot,
	type ArtifactGroupItem,
	encodeArtifactGroup,
	encodeArtifactGroupIntent,
	inspectArtifactReference,
	inspectArtifactReferenceRecord,
	MAX_ARTIFACT_GROUP_COMMIT_BYTES,
	MAX_ARTIFACT_REFERENCE_BYTES,
	validateArtifactGroupIdentity,
	verifyArtifactMembership,
} from "./artifact-group-record";
import {
	captureHostedArtifactState,
	captureHostedWorkerSlot,
	type HostedArtifactTarget,
	issueHostedWorkerSlot,
	openHostedWorkerReservations,
	type PreparedHostedRange,
	prepareHostedArtifactRange,
} from "./artifact-host-checkpoint";
import { readArtifactSessionReceipt, resumeArtifactSession } from "./artifact-issuance-receipt";
import {
	type ArtifactNamespaceBinding,
	openArtifactNamespace,
	verifyReadOnlyArtifactNamespace,
} from "./artifact-namespace";
import { type ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

/** Offline, retained Linux only. A null slot consumes an ID without publishing a body. */
export interface ArtifactGroupBody {
	readonly tool: string;
	readonly bytes: Uint8Array;
}

export type ArtifactGroupExpectedSlot = ArtifactGroupIntentSlot;

/** Trusted resume expectation: one known transaction plus each slot's present manifest. */
export interface ArtifactGroupExpectation {
	readonly transaction: ArtifactGroupIdentity;
	readonly slots: readonly (ArtifactGroupExpectedSlot | null)[];
}

/**
 * "uncommitted" records only that no commit marker was observed under a verified namespace;
 * it never authorizes deletion, repair, or retry.
 */
export type ArtifactGroupInspection =
	| {
			readonly status: "committed";
			readonly transaction: ArtifactGroupIdentity;
			readonly items: readonly ArtifactGroupItem[];
	  }
	| { readonly status: "uncommitted"; readonly transaction: ArtifactGroupIdentity }
	| { readonly status: "unknown"; readonly transaction: ArtifactGroupIdentity };

interface ArtifactGroupLeafRead {
	readonly bytes: Buffer;
	readonly fingerprint: string;
}

export class ArtifactGroupPublicationError extends Error {
	constructor(
		readonly transaction: ArtifactGroupIdentity,
		readonly visibility: "unpublished" | "unknown",
		cause: unknown,
	) {
		super(`artifact_group_${visibility}`, { cause });
	}
}

function hash(bytes: Uint8Array | string): string {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

function fingerprint(stat: ManagedFileIdentity | SessionStorageStat): string {
	if (stat.nlink !== 1n) throw new Error("artifact_group_identity_changed");
	return hash([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"));
}

/** Six radix-256 directories above a bucket of at most 64 IDs. */
function bucketPath(id: number): string {
	if (!Number.isSafeInteger(id) || id < 0 || Object.is(id, -0)) throw new RangeError("invalid_artifact_id");
	const hex = Math.floor(id / 64)
		.toString(16)
		.padStart(12, "0");
	return `+0.shards/${hex.match(/../g)!.join("/")}`;
}

function readLeafState(
	store: ManagedSessionDescendantStore,
	name: string,
	limit: number,
	expected?: string,
): ArtifactGroupLeafRead | null {
	const descriptor = store.captureArtifactDescriptor(name);
	if (!descriptor) return null;
	const statFingerprint = fingerprint(descriptor);
	if (descriptor.size > limit || (expected && statFingerprint !== expected))
		throw new Error("artifact_group_identity_changed");
	const bytes = Buffer.from(store.readRangeExpectedSync(name, 0, descriptor.size, descriptor).bytes);
	return { bytes, fingerprint: statFingerprint };
}

function readLeaf(store: ManagedSessionDescendantStore, name: string, limit: number, expected?: string): Buffer | null {
	return readLeafState(store, name, limit, expected)?.bytes ?? null;
}

function readOnlyChild(
	parent: ManagedSessionDescendantStore,
	child: ManagedDirectoryRoot,
): ManagedSessionDescendantStore {
	return new ManagedSessionDescendantStore(
		parent.subtreeRootAuthority,
		child.canonicalPath,
		undefined,
		parent.securityPolicy,
		parent.profileAgentDir,
		child,
		"read-only",
	);
}

function checkBucket(payload: ManagedSessionDescendantStore, key: string, bucket: ManagedSessionDescendantStore): void {
	const current = payload.inspectArtifactBucket(key);
	const expected = bucket.subtreeRootAuthority;
	if (current?.dev !== expected.dev || current.ino !== expected.ino) throw new Error("artifact_bucket_changed");
}

function readCommittedArtifactCore(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	id: number,
	verifyNamespace: () => void,
): { item: ArtifactGroupItem; bytes: Uint8Array } | null {
	verifyNamespace();
	const payload = readOnlyChild(parent, binding.payload);
	try {
		const root = payload.inspectArtifactBucket(bucketPath(id));
		if (!root) return null;
		const shard = readOnlyChild(payload, root);
		try {
			const reference = readLeafState(shard, `${id}.ref`, MAX_ARTIFACT_REFERENCE_BYTES);
			if (!reference) return null;
			const group = inspectArtifactReference(reference.bytes, binding.generation, id);
			const anchorRoot = payload.inspectArtifactBucket(bucketPath(group.start));
			if (!anchorRoot) throw new Error("artifact_group_anchor_missing");
			const anchor = readOnlyChild(payload, anchorRoot);
			try {
				const name = `${group.start}.commit`;
				const commit = readLeafState(anchor, name, MAX_ARTIFACT_GROUP_COMMIT_BYTES);
				if (!commit) return null;
				const item = verifyArtifactMembership(reference.bytes, commit.bytes, binding.generation, id);
				const bytes = readLeaf(
					shard,
					`${id}.body`,
					Math.min(item.size, MANAGED_SESSION_READ_RANGE_MAX_BYTES),
					item.identity,
				);
				if (!bytes || bytes.length !== item.size || hash(bytes) !== item.digest)
					throw new Error("artifact_group_body_changed");
				// A byte-identical replacement is still a different publication. Recheck
				// the two bounded records without reading the entire body a second time.
				if (
					!readLeaf(shard, `${id}.ref`, reference.bytes.length, reference.fingerprint)?.equals(reference.bytes) ||
					!readLeaf(anchor, name, commit.bytes.length, commit.fingerprint)?.equals(commit.bytes)
				)
					throw new Error("artifact_group_changed");
				const current = shard.captureArtifactDescriptor(`${id}.body`);
				if (!current || fingerprint(current) !== item.identity) throw new Error("artifact_group_identity_changed");
				return { item, bytes };
			} finally {
				anchor.close();
				checkBucket(payload, bucketPath(group.start), anchor);
			}
		} finally {
			shard.close();
			checkBucket(payload, bucketPath(id), shard);
		}
	} finally {
		payload.close();
		verifyNamespace();
	}
}

/** Exact reads only inspect existing buckets. Never create paths or fall back to legacy files. */
export function readCommittedArtifact(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	id: number,
): { item: ArtifactGroupItem; bytes: Uint8Array } | null {
	return readCommittedArtifactCore(parent, binding, id, () => openArtifactNamespace(parent, binding).close());
}

/**
 * Offline worker read path. The caller holds only a trusted binding and a read-only
 * store opened with binding.owner as the expected identity; never an owner capability.
 */
export function readCommittedArtifactReadOnly(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	id: number,
): { item: ArtifactGroupItem; bytes: Uint8Array } | null {
	return readCommittedArtifactCore(parent, binding, id, () => verifyReadOnlyArtifactNamespace(parent, binding));
}

function inspectArtifactGroupStateVerified(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	transaction: ArtifactGroupIdentity,
	intent: Buffer,
	slots: ArtifactGroupExpectation["slots"],
	verifyNamespace: () => void,
): ArtifactGroupInspection {
	verifyNamespace();
	const payload = readOnlyChild(parent, binding.payload);
	const buckets = new Map<string, ManagedSessionDescendantStore | null>();
	function bucket(id: number) {
		const key = bucketPath(id);
		if (!buckets.has(key)) {
			const root = payload.inspectArtifactBucket(key);
			buckets.set(key, root ? readOnlyChild(payload, root) : null);
		}
		return buckets.get(key) ?? null;
	}
	// Recheck observations in reverse order so that the visibility marker is last.
	// Keep only fingerprints, never the body buffers, through the second pass.
	const observed: { store: ManagedSessionDescendantStore; name: string; identity: string | null }[] = [];
	function observe(id: number, suffix: string, limit: number, expected?: string) {
		const store = bucket(id);
		if (!store) return null;
		const name = `${id}.${suffix}`;
		const leaf = readLeafState(store, name, limit, expected);
		observed.push({ store, name, identity: leaf?.fingerprint ?? null });
		return leaf?.bytes ?? null;
	}
	try {
		const commit = observe(transaction.start, "commit", MAX_ARTIFACT_GROUP_COMMIT_BYTES);
		const journal = observe(transaction.start, "intent", intent.byteLength);
		if (journal ? !journal.equals(intent) : commit) throw new Error("artifact_group_intent_mismatch");

		const items: ArtifactGroupItem[] = [];
		for (const [offset, slot] of slots.entries()) {
			const id = transaction.start + offset;
			if (!slot) {
				// A gap consumes its ID. No body or reference can belong to that slot.
				if (observe(id, "ref", 0) || observe(id, "body", 0)) throw new Error("artifact_group_gap_occupied");
				continue;
			}
			const reference = observe(id, "ref", MAX_ARTIFACT_REFERENCE_BYTES);
			if (!reference && commit) throw new Error("artifact_group_reference_missing");
			let expected: string | undefined;
			if (reference) {
				const { identity, item } = inspectArtifactReferenceRecord(reference, transaction.generation, id);
				if (
					identity.group !== transaction.group ||
					identity.start !== transaction.start ||
					identity.count !== transaction.count ||
					item.tool !== slot.tool ||
					item.size !== slot.size ||
					item.digest !== slot.digest ||
					item.untrusted !== (slot.tool.toLowerCase() === "ssh")
				)
					throw new Error("artifact_group_expected_item_mismatch");

				items.push(item);
				expected = item.identity;
			}
			const body = observe(id, "body", slot.size, expected);
			if (!journal && (reference || body)) throw new Error("artifact_group_intent_missing");
			if (body ? body.byteLength !== slot.size || hash(body) !== slot.digest : reference)
				throw new Error("artifact_group_body_changed");
		}
		// Each reference was canonical and bound to this transaction. Regenerate
		// the exact commit, including all reference digests and every gap.
		if (commit && !commit.equals(encodeArtifactGroup(transaction, items).commit))
			throw new Error("artifact_group_membership_mismatch");
		for (const { store, name, identity } of observed.reverse()) {
			const descriptor = store.captureArtifactDescriptor(name);
			if ((descriptor ? fingerprint(descriptor) : null) !== identity) throw new Error("artifact_group_changed");
		}
		for (const [key, store] of buckets) {
			if (store) checkBucket(payload, key, store);
			else if (payload.inspectArtifactBucket(key)) throw new Error("artifact_bucket_changed");
		}
		verifyNamespace();
		if (commit) return Object.freeze({ status: "committed", transaction, items: Object.freeze(items) });
		return Object.freeze({ status: "uncommitted", transaction });
	} finally {
		for (const store of buckets.values()) store?.close();
		payload.close();
	}
}

/**
 * Non-destructively inspect one known trusted transaction on offline resume. Only the
 * selected transaction range is read: no bucket enumeration, recovery acquisition,
 * deletion, repair, or retry. Confirmed committed requires exact canonical intent,
 * commit membership, reference, size, fingerprint and body digest checks within the
 * 64 MiB body cap. Observed uncommitted means only that no commit marker was observed
 * under a verified namespace; it grants no deletion or retry authority. Any invalid,
 * mismatched, inaccessible, or concurrently changed evidence returns "unknown".
 */
export function inspectArtifactGroupState(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	expectation: ArtifactGroupExpectation,
): ArtifactGroupInspection {
	return inspectArtifactGroupCore(parent, binding, expectation, () => openArtifactNamespace(parent, binding).close());
}

function inspectArtifactGroupCore(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	expectation: ArtifactGroupExpectation,
	verifyNamespace: () => void,
): ArtifactGroupInspection {
	const transaction = validateArtifactGroupIdentity(expectation.transaction);
	if (transaction.generation !== binding.generation) throw new Error("artifact_group_generation_mismatch");
	const { bytes: intent, slots: rawSlots } = encodeArtifactGroupIntent(transaction, expectation.slots);
	let total = 0;
	for (const slot of rawSlots) {
		if (!slot) continue;
		total += slot.size;
		if (total > MANAGED_SESSION_READ_RANGE_MAX_BYTES) throw new RangeError("artifact_group_capacity_exceeded");
	}
	try {
		return inspectArtifactGroupStateVerified(parent, binding, transaction, intent, rawSlots, verifyNamespace);
	} catch {
		return Object.freeze({ status: "unknown", transaction });
	}
}

/**
 * Publish one bounded attempt. A caller that needs crash inspection must persist
 * the frozen expectation independently and synchronously acknowledge it before
 * the first group write. A refused handoff burns the reservation, never retries.
 */
export function publishArtifactGroup(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	slots: readonly (ArtifactGroupBody | null)[],
	retainExpectation?: (expectation: ArtifactGroupExpectation) => boolean,
): ArtifactGroupIdentity {
	return publishPreparedGroup(parent, binding, prepareGroup(slots), crypto.randomUUID(), retainExpectation);
}

/** Trusted owner input, persisted before the writer starts. Never infer a ticket from disk. */
export interface ArtifactAttemptTicket {
	readonly generation: string;
	readonly group: string;
	readonly manifestSha256: string;
	/** Per-attempt secret. Keep in private owner state, never in a transcript, log or journal. */
	readonly journalKey: string;
}

// 4096 slots of at most 64 ASCII tool bytes, 64 digest bytes and bounded numeric fields.
const MAX_ATTEMPT_BYTES = 1024 * 1024;

function manifestDigest(
	generation: string,
	group: string,
	slots: ArtifactGroupExpectation["slots"],
	journalKey: string,
): string {
	return hash(JSON.stringify({ version: 1, generation, group, slots, keyId: hash(journalKey) }));
}

/** Issue once per isolated attempt. This does not allocate IDs or touch the filesystem. */
export function createArtifactAttemptTicket(
	binding: ArtifactNamespaceBinding,
	slots: readonly (ArtifactGroupBody | null)[],
): ArtifactAttemptTicket {
	return issueTicket(binding.generation, prepareGroup(slots).manifest);
}

function issueTicket(generation: string, manifest: PreparedGroup["manifest"]): ArtifactAttemptTicket {
	const group = crypto.randomUUID();
	const journalKey = crypto.randomBytes(32).toString("hex");
	return Object.freeze({
		generation,
		group,
		journalKey,
		manifestSha256: manifestDigest(generation, group, manifest, journalKey),
	});
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function intentAddress(hex: string) {
	const key = `+0.shards/${hex.slice(0, 12).match(/../g)!.join("/")}`;
	return { key, name: `${BigInt(`0x${hex}`)}.intent` };
}

function attemptLocation(binding: ArtifactNamespaceBinding, input: ArtifactAttemptTicket) {
	const { generation, group, manifestSha256, journalKey } = input;
	if (
		generation !== binding.generation ||
		typeof group !== "string" ||
		!UUID.test(group) ||
		typeof journalKey !== "string" ||
		!/^[0-9a-f]{64}$/.test(journalKey) ||
		typeof manifestSha256 !== "string" ||
		!/^[0-9a-f]{64}$/.test(manifestSha256)
	)
		throw new Error("artifact_attempt_ticket_invalid");
	// The isolated owner, not its payload, holds a separate immutable keyspace.
	// Use every UUID bit in the leaf name, not just the bucket prefix.
	return { generation, group, manifestSha256, journalKey, ...intentAddress(group.replaceAll("-", "")) };
}

function encodeAttempt({ transaction, slots }: ArtifactGroupExpectation, journalKey: string): Buffer {
	// The start ID is assigned after ticket issuance. Authenticate the complete
	// reservation so recomputing a public checksum cannot redirect inspection.
	const record = { version: 1, transaction, slots };
	const mac = crypto.createHmac("sha256", Buffer.from(journalKey, "hex")).update(JSON.stringify(record)).digest("hex");
	return Buffer.from(JSON.stringify({ ...record, mac }));
}

/**
 * Offline only. The owner must retain the ticket outside both the payload and journal
 * before invoking this writer. A duplicate can burn IDs but cannot replace the journal.
 * Neither the record nor a failed call grants permission to retry or remove evidence.
 */
export function publishJournaledArtifactGroup(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	ticket: ArtifactAttemptTicket,
	slots: readonly (ArtifactGroupBody | null)[],
): ArtifactGroupIdentity {
	const location = attemptLocation(binding, ticket);
	return publishPreparedAttempt(parent, binding, location, prepareGroup(slots));
}

function publishPreparedAttempt(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	{ generation, group, manifestSha256, journalKey, key, name }: ArtifactAttemptTicket & { key: string; name: string },
	prepared: PreparedGroup,
	verifyTicket?: () => void,
	reservedStart?: number,
): ArtifactGroupIdentity {
	if (
		manifestDigest(generation, group, prepared.manifest, journalKey) !== manifestSha256 ||
		binding.generation !== generation
	)
		throw new Error("artifact_attempt_manifest_changed");
	let journal: ManagedSessionDescendantStore | undefined;
	let proof: ArtifactGroupLeafRead | undefined;
	function verifyAttempt(): void {
		if (!journal || !proof || !readLeaf(journal, name, MAX_ATTEMPT_BYTES, proof.fingerprint)?.equals(proof.bytes))
			throw new Error("artifact_attempt_journal_changed");
		checkBucket(parent, key, journal);
		verifyTicket?.();
	}
	try {
		return publishPreparedGroup(
			parent,
			binding,
			prepared,
			group,
			expectation => {
				const bytes = encodeAttempt(expectation, journalKey);
				if (bytes.length > MAX_ATTEMPT_BYTES) throw new Error("artifact_attempt_capacity_exceeded");
				journal = parent.openArtifactBucketForPublication(key);
				proof = { bytes, fingerprint: fingerprint(journal.publishImmutableArtifact(name, bytes)) };
				verifyAttempt();
				return true;
			},
			verifyAttempt,
			reservedStart,
		);
	} finally {
		journal?.close();
	}
}

/** Inspect only a known ticket. Group visibility does not establish transcript acceptance. */
export function inspectJournaledArtifactGroup(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	ticket: ArtifactAttemptTicket,
): ArtifactGroupInspection | { readonly status: "unknown" } {
	return inspectJournaledArtifactGroupCore(parent, binding, ticket, () =>
		openArtifactNamespace(parent, binding).close(),
	);
}

/** Offline inspection with a trusted issuance binding and a private, independently
 * retained ticket. Never acquire recovery authority, even for nested group checks. */
export function inspectJournaledArtifactGroupReadOnly(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	ticket: ArtifactAttemptTicket,
): ArtifactGroupInspection | { readonly status: "unknown" } {
	return inspectJournaledArtifactGroupCore(parent, binding, ticket, () =>
		verifyReadOnlyArtifactNamespace(parent, binding),
	);
}

function inspectJournaledArtifactGroupCore(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	ticket: ArtifactAttemptTicket,
	verifyNamespace: () => void,
): ArtifactGroupInspection | { readonly status: "unknown" } {
	try {
		const { generation, group, manifestSha256, journalKey, key, name } = attemptLocation(binding, ticket);
		verifyNamespace();
		const root = parent.inspectArtifactBucket(key);
		if (!root) return { status: "unknown" };
		const journal = readOnlyChild(parent, root);
		try {
			const leaf = readLeafState(journal, name, MAX_ATTEMPT_BYTES);
			if (!leaf) return { status: "unknown" };
			const raw = JSON.parse(leaf.bytes.toString("utf8")) as ArtifactGroupExpectation;
			const transaction = validateArtifactGroupIdentity(raw.transaction);
			if (transaction.generation !== generation || transaction.group !== group) return { status: "unknown" };
			const { slots } = encodeArtifactGroupIntent(transaction, raw.slots);
			const expectation = { transaction, slots };
			const canonical = encodeAttempt(expectation, journalKey);
			if (
				canonical.byteLength !== leaf.bytes.byteLength ||
				!crypto.timingSafeEqual(canonical, leaf.bytes) ||
				manifestDigest(generation, group, slots, journalKey) !== manifestSha256
			)
				return { status: "unknown" };
			const result = inspectArtifactGroupCore(parent, binding, expectation, verifyNamespace);
			if (!readLeaf(journal, name, MAX_ATTEMPT_BYTES, leaf.fingerprint)?.equals(leaf.bytes))
				return { status: "unknown" };
			checkBucket(parent, key, journal);
			verifyNamespace();
			return result;
		} finally {
			journal.close();
		}
	} catch {
		return { status: "unknown" };
	}
}

// APT1 is private witness data, never a transcript field. The lookup address
// depends on the logical attempt, not the random group or the manifest. A
// changed input on a second invocation must still collide before reservation.
const TICKET_MAGIC = "APT1";
const GROUP_END = TICKET_MAGIC.length + 36;
const MANIFEST_END = GROUP_END + 32;
const KEY_END = MANIFEST_END + 32;
const TICKET_BYTES = KEY_END + 32;

function privateAttemptScope(sessionId: string, generation: string, attemptId: string, hosted: boolean) {
	if (
		typeof sessionId !== "string" ||
		!SAFE_SESSION_ID.test(sessionId) ||
		typeof generation !== "string" ||
		!UUID.test(generation) ||
		typeof attemptId !== "string" ||
		!UUID.test(attemptId)
	)
		throw new Error("invalid_private_artifact_attempt");
	const domain = hosted ? "artifact-hosted-attempt:v1" : "artifact-private-attempt:v1";
	return hash(JSON.stringify([domain, sessionId, generation, attemptId]));
}

function encodePrivateTicket(scope: string, issuance: string, ticket: ArtifactAttemptTicket): Buffer {
	const body = Buffer.concat([
		Buffer.from(TICKET_MAGIC + ticket.group),
		Buffer.from(ticket.manifestSha256, "hex"),
		Buffer.from(ticket.journalKey, "hex"),
	]);
	// Detect damaged or misplaced evidence. Authenticity and non-rollback are
	// properties of the independently trusted witness, not this checksum.
	const checksum = crypto.createHash("sha256").update(scope).update(issuance).update(body).digest();
	return Buffer.concat([body, checksum]);
}

function issuanceIdentity(witness: ManagedSessionDescendantStore): string {
	const descriptor = witness.captureArtifactDescriptor("artifact-issuance");
	if (!descriptor) throw new Error("artifact_issuance_missing");
	return fingerprint(descriptor);
}

function verifyPrivateTicket(
	witness: ManagedSessionDescendantStore,
	tickets: ManagedSessionDescendantStore,
	bucket: ManagedSessionDescendantStore,
	scope: string,
	issuance: string,
	proof: ArtifactGroupLeafRead,
): void {
	const { key, name } = intentAddress(scope);
	const bytes = readLeaf(bucket, name, TICKET_BYTES, proof.fingerprint);
	if (!bytes?.equals(proof.bytes)) throw new Error("artifact_private_ticket_changed");
	checkBucket(tickets, key, bucket);
	if (issuanceIdentity(witness) !== issuance) throw new Error("artifact_issuance_changed");
}

/** Offline, once per externally retained logical attempt. The ticket link is
 * exclusive. After any error inspect only: never feed a prior ticket to a writer. */
export function publishPrivateArtifactAttempt(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	sessionId: string,
	generation: string,
	attemptId: string,
	slots: readonly (ArtifactGroupBody | null)[],
): ArtifactGroupIdentity {
	return publishPrivateAttempt({ parent, witness, sessionId, generation, attemptId }, slots);
}

export interface HostedArtifactAttemptTarget extends HostedArtifactTarget {
	readonly generation: string;
	readonly attemptId: string;
}

type PrivateAttempt = Pick<
	HostedArtifactAttemptTarget,
	"parent" | "witness" | "sessionId" | "generation" | "attemptId"
>;

/** A hosted attempt keeps its one-shot ticket in the non-rollback slot, not in the paired backup. */
export function publishHostedArtifactAttempt(
	input: HostedArtifactAttemptTarget,
	slots: readonly (ArtifactGroupBody | null)[],
): ArtifactGroupIdentity {
	const target = { ...input };
	return publishPrivateAttempt(target, slots, {
		host: target.host,
		prepare: count => prepareHostedArtifactRange(target, count),
	});
}

/** Single-owner worker channel; any failed publication terminates this lease. */
export function openHostedWorkerPublisher(input: HostedArtifactTarget) {
	const target = { ...input };
	let state = captureHostedArtifactState(target);
	const generation = state.generation;
	if (state.nextId !== 0n) throw new Error("artifact_writer_refused");
	const slot = issueHostedWorkerSlot(target.host, generation);
	state.check();
	const reservations = openHostedWorkerReservations(target);
	let busy = false;
	const hosted = {
		host: target.host,
		prepare: reservations.prepare,
		claim(attemptId: string, count: number) {
			state.check();
			const check = slot.claim(state.nextId, attemptId, count);
			state.check();
			return check;
		},
	};
	return {
		generation,
		publish(attemptId: string, slots: readonly (ArtifactGroupBody | null)[]) {
			if (busy) throw new Error("artifact_writer_busy");
			busy = true;
			try {
				state.check();
				const tx = publishPrivateAttempt({ ...target, generation, attemptId }, slots, hosted);
				if (tx.generation !== generation || BigInt(tx.start) !== state.nextId)
					throw new Error("artifact_host_changed");
				state = captureHostedArtifactState(target);
				if (state.generation !== generation || state.nextId !== BigInt(tx.start) + BigInt(tx.count))
					throw new Error("artifact_host_changed");
				return tx;
			} catch (error) {
				reservations.close();
				throw error;
			} finally {
				busy = false;
			}
		},
		close: reservations.close,
	};
}

function publishPrivateAttempt(
	{ parent, witness, sessionId, generation, attemptId }: PrivateAttempt,
	slots: readonly (ArtifactGroupBody | null)[],
	hosted?: {
		host: ManagedSessionDescendantStore;
		prepare(count: number): PreparedHostedRange;
		claim?(attemptId: string, count: number): () => void;
	},
): ArtifactGroupIdentity {
	const scope = privateAttemptScope(sessionId, generation, attemptId, !!hosted);
	const prepared = prepareGroup(slots);
	const range = hosted?.prepare(prepared.manifest.length);
	if (range && range.generation !== generation) throw new Error("artifact_issuance_changed");
	const tickets = hosted ? hosted.host : witness;
	const issuance = issuanceIdentity(witness);
	const binding = resumeArtifactSession(parent, witness, sessionId);
	if (binding.generation !== generation || issuanceIdentity(witness) !== issuance)
		throw new Error("artifact_issuance_changed");
	parent.assertImmutableArtifactPublicationSupported();
	tickets.assertImmutableArtifactPublicationSupported();
	const ticket = issueTicket(generation, prepared.manifest);
	const bytes = encodePrivateTicket(scope, issuance, ticket);
	const { key, name } = intentAddress(scope);
	// The worker's only outstanding dispatch must be discoverable even if the
	// process dies before linking the ticket or exchanging any counter.
	const checkWork = hosted?.claim?.(attemptId, prepared.manifest.length);
	const bucket = tickets.openArtifactBucketForPublication(key);
	try {
		const proof = { bytes, fingerprint: fingerprint(bucket.publishImmutableArtifact(name, bytes)) };
		const check = () => {
			verifyPrivateTicket(witness, tickets, bucket, scope, issuance, proof);
			checkWork?.();
		};
		check();
		const reserved = range?.reserve();
		const verify = () => {
			check();
			reserved?.check();
		};
		const transaction = publishPreparedAttempt(
			parent,
			binding,
			attemptLocation(binding, ticket),
			prepared,
			verify,
			reserved?.start,
		);
		// The final marker read and closing the journal happen after the write-set checks.
		if (reserved) {
			try {
				verify();
			} catch (error) {
				throw new ArtifactGroupPublicationError(transaction, "unknown", error);
			}
		}
		return transaction;
	} finally {
		bucket.close();
	}
}

/** Read-only offline observation. Missing ticket or journal is ambiguous, even
 * when no IDs appear to have been consumed. Never return the private ticket. */
export function inspectPrivateArtifactAttempt(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	sessionId: string,
	generation: string,
	attemptId: string,
): ArtifactGroupInspection | { readonly status: "unknown" } {
	return (
		inspectPrivateArtifactEvidence(parent, witness, sessionId, generation, attemptId)?.result ?? { status: "unknown" }
	);
}

/** Keep the verified ticket generation for a separate transcript decision. No ticket bytes escape. */
export function inspectPrivateArtifactEvidence(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	sessionId: string,
	generation: string,
	attemptId: string,
) {
	return inspectAttemptEvidence({ parent, witness, sessionId, generation, attemptId });
}

/** Group status only, never a transcript acceptance or a right to republish. */
export function inspectHostedArtifactAttempt(
	input: HostedArtifactAttemptTarget,
): ArtifactGroupInspection | { readonly status: "unknown" } {
	return inspectHostedArtifactEvidence(input)?.result ?? { status: "unknown" };
}

type HostedWriterWork =
	| { readonly status: "unknown" }
	| {
			readonly status: "located";
			readonly attemptId: string;
			readonly start: number;
			readonly count: number;
			readonly inspection: ArtifactGroupInspection | { readonly status: "unknown" };
	  };

/** Read only the latest worker dispatch, not the history of accepted attempts.
 * A located request is never authority to retry, remove evidence or resume writing. */
export function inspectHostedWriterWork(
	input: HostedArtifactTarget & { readonly generation: string },
): HostedWriterWork {
	try {
		const target = { ...input };
		const state = captureHostedArtifactState(target);
		if (state.generation !== target.generation) return { status: "unknown" };
		const { attemptId, start, count, end, check } = captureHostedWorkerSlot(target.host, state.generation);
		if (!UUID.test(attemptId) || (state.nextId !== BigInt(start) && state.nextId !== end))
			return { status: "unknown" };
		// A duplicate UUID can fail at the ticket while its earlier group is
		// still committed. Never attribute that result to a different range.
		let inspection: ArtifactGroupInspection | { readonly status: "unknown" } = { status: "unknown" };
		if (state.nextId === end) {
			const result = inspectHostedArtifactAttempt({ ...target, attemptId });
			if (result.status !== "unknown" && result.transaction.start === start && result.transaction.count === count)
				inspection = result;
		}
		state.check();
		check();
		return { status: "located", attemptId, start, count, inspection };
	} catch {
		return { status: "unknown" };
	}
}

/** Like private evidence, expose only the ticket fingerprint, never its secret. */
export function inspectHostedArtifactEvidence(input: HostedArtifactAttemptTarget) {
	try {
		const target = { ...input };
		const state = captureHostedArtifactState(target);
		if (state.generation !== target.generation) return;
		const evidence = inspectAttemptEvidence(target, target.host);
		if (!evidence || evidence.result.status === "unknown") return;
		const { start, count } = evidence.result.transaction;
		if (BigInt(start) + BigInt(count) > state.nextId) return;
		state.check();
		return evidence;
	} catch {
		return;
	}
}

function inspectAttemptEvidence(
	{ parent, witness, sessionId, generation, attemptId }: PrivateAttempt,
	host?: ManagedSessionDescendantStore,
) {
	try {
		const tickets = host ?? witness;
		const scope = privateAttemptScope(sessionId, generation, attemptId, !!host);
		const issuance = issuanceIdentity(witness);
		const binding = readArtifactSessionReceipt(parent, witness, sessionId);
		if (binding.generation !== generation || issuanceIdentity(witness) !== issuance) return;
		const { key, name } = intentAddress(scope);
		const root = tickets.inspectArtifactBucket(key);
		if (!root) return;
		const bucket = readOnlyChild(tickets, root);
		try {
			const proof = readLeafState(bucket, name, TICKET_BYTES);
			if (!proof || proof.bytes.length !== TICKET_BYTES) return;
			const { bytes } = proof;
			const ticket = {
				generation,
				group: bytes.toString("latin1", TICKET_MAGIC.length, GROUP_END),
				manifestSha256: bytes.toString("hex", GROUP_END, MANIFEST_END),
				journalKey: bytes.toString("hex", MANIFEST_END, KEY_END),
			};
			if (!crypto.timingSafeEqual(encodePrivateTicket(scope, issuance, ticket), bytes)) return;
			const result = inspectJournaledArtifactGroupReadOnly(parent, binding, ticket);
			verifyPrivateTicket(witness, tickets, bucket, scope, issuance, proof);
			verifyReadOnlyArtifactNamespace(parent, binding);
			return {
				result,
				scope,
				issuance,
				ticketFingerprint: proof.fingerprint,
				key,
				root,
				decisionName: name.replace(/\.intent$/, ".commit"),
			};
		} finally {
			bucket.close();
		}
	} catch {
		return;
	}
}

interface PreparedGroup {
	readonly bodies: readonly { offset: number; tool: string; bytes: Buffer; digest: string }[];
	readonly manifest: readonly (ArtifactGroupIntentSlot | null)[];
}

function prepareGroup(slots: readonly (ArtifactGroupBody | null)[]): PreparedGroup {
	const count = slots.length;
	if (!Number.isSafeInteger(count) || count < 1 || count > 4096) throw new RangeError("invalid_artifact_id_count");
	let total = 0;
	const bodies: { offset: number; tool: string; bytes: Buffer; digest: string }[] = [];
	for (let offset = 0; offset < count; offset++) {
		const slot = slots[offset];
		if (slot === null) continue;
		const { tool, bytes } = slot;
		if (typeof tool !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool) || !(bytes instanceof Uint8Array))
			throw new Error("invalid_artifact_group_body");
		total += bytes.byteLength;
		if (total > MANAGED_SESSION_READ_RANGE_MAX_BYTES) throw new RangeError("artifact_group_capacity_exceeded");
		const captured = Buffer.from(bytes);
		bodies.push({ offset, tool, bytes: captured, digest: hash(captured) });
	}
	const manifest: (ArtifactGroupIntentSlot | null)[] = Array.from({ length: count }, () => null);
	for (const body of bodies) {
		manifest[body.offset] = Object.freeze({ tool: body.tool, size: body.bytes.byteLength, digest: body.digest });
	}
	return { bodies, manifest: Object.freeze(manifest) };
}

function publishPreparedGroup(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	{ bodies, manifest }: PreparedGroup,
	group: string,
	retainExpectation?: (expectation: ArtifactGroupExpectation) => boolean,
	verifyAttempt?: () => void,
	reservedStart?: number,
): ArtifactGroupIdentity {
	const count = manifest.length;
	const namespace = openArtifactNamespace(parent, binding);
	try {
		parent.assertImmutableArtifactPublicationSupported();
		const start = reservedStart ?? namespace.reserve(count);
		const transaction = Object.freeze({ generation: binding.generation, group, start, count });
		let committing = false;
		try {
			const { bytes: intent } = encodeArtifactGroupIntent(transaction, manifest);
			if (retainExpectation !== undefined) {
				const expectation = Object.freeze({ transaction, slots: manifest });
				const acknowledged: unknown = retainExpectation(expectation);
				if (acknowledged !== true) {
					// A JavaScript caller can still supply an async function. Observe
					// its failure but never treat a pending response as approval.
					if (acknowledged instanceof Promise) void acknowledged.catch(() => {});
					throw new Error("artifact_group_handoff_unconfirmed");
				}
				openArtifactNamespace(parent, binding).close();
			}
			const payload = parent.retainExistingSubtree("artifacts-v2/payload", binding.payload);
			const shards = new Map<string, ManagedSessionDescendantStore>();
			function shard(id: number): ManagedSessionDescendantStore {
				const key = bucketPath(id);
				let result = shards.get(key);
				if (!result) {
					result = payload.openArtifactBucketForPublication(key);
					shards.set(key, result);
				}
				return result;
			}
			try {
				const anchor = shard(start);
				const journal = anchor.publishImmutableArtifact(`${start}.intent`, intent);
				const members = bodies.map(({ offset, tool, bytes, digest }) => {
					const id = start + offset;
					const published = shard(id).publishImmutableArtifact(`${id}.body`, bytes);
					return {
						id,
						tool,
						size: bytes.length,
						digest,
						identity: fingerprint(published),
						untrusted: tool.toLowerCase() === "ssh",
					};
				});
				const { references, commit } = encodeArtifactGroup(transaction, members);
				const proofs = new Map<number, string>();
				for (const [id, bytes] of references) {
					proofs.set(id, fingerprint(shard(id).publishImmutableArtifact(`${id}.ref`, bytes)));
				}
				function verifyWriteSet(): void {
					for (const item of members) {
						const store = shard(item.id);
						const body = readLeaf(store, `${item.id}.body`, item.size, item.identity);
						const reference = readLeaf(
							store,
							`${item.id}.ref`,
							MAX_ARTIFACT_REFERENCE_BYTES,
							proofs.get(item.id),
						);
						if (
							!body ||
							body.byteLength !== item.size ||
							hash(body) !== item.digest ||
							!reference?.equals(references.get(item.id)!)
						)
							throw new Error("artifact_group_changed");
					}
					// Match restart inspection on both sides of the visibility point. Even
					// an empty file contradicts a reservation with no assigned body.
					const missing = new Set<string>();
					for (const [offset, slot] of manifest.entries()) {
						if (slot) continue;
						const id = start + offset;
						const key = bucketPath(id);
						if (missing.has(key)) continue;
						let store = shards.get(key);
						if (!store) {
							const root = payload.inspectArtifactBucket(key);
							if (!root) {
								missing.add(key);
								continue;
							}
							store = readOnlyChild(payload, root);
							shards.set(key, store);
						}
						if (store.captureArtifactDescriptor(`${id}.ref`) || store.captureArtifactDescriptor(`${id}.body`))
							throw new Error("artifact_group_gap_occupied");
					}
					if (!readLeaf(anchor, `${start}.intent`, intent.length, fingerprint(journal))?.equals(intent))
						throw new Error("artifact_group_intent_changed");
					for (const [key, store] of shards) checkBucket(payload, key, store);
					for (const key of missing)
						if (payload.inspectArtifactBucket(key)) throw new Error("artifact_bucket_changed");
					verifyAttempt?.();
					openArtifactNamespace(parent, binding).close();
				}
				verifyWriteSet();
				committing = true;
				const marker = anchor.publishImmutableArtifact(`${start}.commit`, commit);
				verifyWriteSet();
				if (
					!readLeaf(anchor, `${start}.commit`, MAX_ARTIFACT_GROUP_COMMIT_BYTES, fingerprint(marker))?.equals(
						commit,
					)
				)
					throw new Error("artifact_group_commit_changed");
				return transaction;
			} finally {
				for (const store of shards.values()) store.close();
				payload.close();
			}
		} catch (error) {
			throw new ArtifactGroupPublicationError(transaction, committing ? "unknown" : "unpublished", error);
		}
	} finally {
		namespace.close();
	}
}
