import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as piNatives from "@gajae-code/natives";
import {
	identity,
	type ManagedFileSnapshot,
	sameIdentity,
	validateNativeSecurityResult,
} from "../../sdk/session-readonly/inspection";
import type { ManagedSessionDescendantStore } from "./managed-session-storage";

const LEAF = "next-id";
const EXHAUSTED = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
const MAGIC = "AID1";
const GENERATION_MAGIC = "AID2";
const GENERATION_DOMAIN = "artifact-id-control:generation:v1\0";
const PAYLOAD_BYTES = MAGIC.length + 8;
const RECORD_BYTES = PAYLOAD_BYTES + 32;

function assertGeneration(generation: string | undefined): void {
	if (
		generation !== undefined &&
		(typeof generation !== "string" ||
			!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation))
	) {
		throw new RangeError("invalid_artifact_id_generation");
	}
}

interface WitnessContext {
	readonly magic: "AID3" | "AIW3";
	readonly binding: string;
}

// Fixed-width unsigned big-endian next ID. AID1 is the unchanged standalone format.
// AID2 domain-binds the issued generation UUID into the digest, so a valid record
// from another generation or the standalone format does not decode. The digest
// detects damage, not a replay of an older backup from the same generation.
function encode(nextId: bigint, context?: string | WitnessContext): Buffer {
	const record = Buffer.alloc(RECORD_BYTES);
	record.write(context === undefined ? MAGIC : typeof context === "string" ? GENERATION_MAGIC : context.magic);
	record.writeBigUInt64BE(nextId, MAGIC.length);
	const digest = crypto.createHash("sha256");
	if (typeof context === "string") digest.update(GENERATION_DOMAIN).update(context).update("\0");
	else if (context) digest.update("artifact-id-control:witness:v1\0").update(context.binding).update("\0");
	digest.update(record.subarray(0, PAYLOAD_BYTES)).digest().copy(record, PAYLOAD_BYTES);
	return record;
}

function decode(bytes: Uint8Array, context?: string | WitnessContext): bigint {
	if (bytes.byteLength !== RECORD_BYTES) throw new Error("artifact_id_control_corrupt");
	const nextId = Buffer.from(bytes).readBigUInt64BE(MAGIC.length);
	if (nextId > EXHAUSTED || !encode(nextId, context).equals(bytes)) throw new Error("artifact_id_control_corrupt");
	return nextId;
}

/** Offline provisioning only. The caller must prove freshness; an emptied old store is not fresh. */
export function initializeArtifactIdControl(
	store: ManagedSessionDescendantStore,
	nextId: bigint,
	generation?: string,
): void {
	if (typeof nextId !== "bigint" || nextId < 0n || nextId > EXHAUSTED) throw new RangeError("invalid_artifact_id");
	assertGeneration(generation);
	assertEmptyControl(store);
	store.publishNoReplaceSync(LEAF, encode(nextId, generation), "artifact-id-control");
}

/** A nonempty directory vetoes issuance. An empty one does not establish freshness. */
export function assertEmptyControl(store: ManagedSessionDescendantStore): void {
	store.assertArtifactCounterSupported();
	checkEmptyArtifactDirectory(store);
}

/** Read-only veto before the first writable open. Never establishes freshness or ownership. */
export function checkEmptyArtifactDirectory(store: ManagedSessionDescendantStore): void {
	store.assertBound();
	const directory = fs.opendirSync(store.dir);
	try {
		if (directory.readSync()) throw new Error("artifact_id_control_not_empty");
	} finally {
		directory.closeSync();
	}
	store.assertBound();
}

function readCounter(
	store: ManagedSessionDescendantStore,
	context?: string | WitnessContext,
): { current: ManagedFileSnapshot; start: bigint } {
	store.verifyRootSecurity();
	const current = store.readExpectedBounded(LEAF, RECORD_BYTES);
	if (!current) throw new Error("artifact_id_control_missing");
	const file = path.join(store.dir, LEAF);
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd, { bigint: true });
		if (!stat.isFile() || stat.nlink !== 1n || !sameIdentity(identity(stat), current.identity)) {
			throw new Error("artifact_id_control_changed");
		}
		const security = validateNativeSecurityResult(
			piNatives.verifyOwnerOnlyFdSecurity(file, "file", fd),
			"verify",
			"file",
		);
		if (!security.ok) throw new Error(security.code ?? "artifact_id_control_insecure");
	} finally {
		fs.closeSync(fd);
	}
	return { current, start: decode(current.bytes, context) };
}

/** Verify an established counter without consuming a reservation or reseeding it. */
export function inspectArtifactIdControl(store: ManagedSessionDescendantStore, generation?: string): bigint {
	assertGeneration(generation);
	return readCounter(store, generation).start;
}

function assertArtifactReservationCount(count: number): void {
	if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError("invalid_artifact_id_count");
}

function reservationEnd(start: bigint, count: number): bigint {
	const end = start + BigInt(count);
	if (end > EXHAUSTED) throw new RangeError("artifact_id_exhausted");
	return end;
}

/** Reject an already-impossible first request before opening a writable recovery domain. */
export function preflightArtifactReservation(
	store: ManagedSessionDescendantStore,
	count: number,
	generation: string,
): void {
	assertArtifactReservationCount(count);
	reservationEnd(inspectArtifactIdControl(store, generation), count);
}

/** Reserve [start, start + count) in an established, dedicated control store. Never repair or retry. */
export function reserveArtifactIds(store: ManagedSessionDescendantStore, count: number, generation?: string): number {
	assertArtifactReservationCount(count);
	assertGeneration(generation);
	store.prepareArtifactCounterRead(RECORD_BYTES);
	const { current, start } = readCounter(store, generation);
	const nextId = reservationEnd(start, count);
	store.replaceExpected(LEAF, encode(nextId, generation), current, "artifact-id-control");
	return Number(start);
}

// Reject obvious aliases and nesting; only the issuer can establish that the
// witness is outside the backup domain.
export function assertDisjointArtifactRoots(
	local: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
): void {
	const a = local.subtreeRootAuthority;
	const b = witness.subtreeRootAuthority;
	if (
		(a.dev === b.dev && a.ino === b.ino) ||
		a.canonicalPath === b.canonicalPath ||
		a.canonicalPath === path.parse(a.canonicalPath).root ||
		b.canonicalPath === path.parse(b.canonicalPath).root ||
		a.canonicalPath.startsWith(`${b.canonicalPath}/`) ||
		b.canonicalPath.startsWith(`${a.canonicalPath}/`)
	)
		throw new Error("artifact_id_witness_overlap");
}

function witnessContexts(
	local: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	generation: string,
): { local: WitnessContext; witness: WitnessContext } {
	if (generation === undefined) throw new RangeError("invalid_artifact_id_generation");
	assertGeneration(generation);
	assertDisjointArtifactRoots(local, witness);
	const a = local.subtreeRootAuthority;
	const b = witness.subtreeRootAuthority;
	const binding = [generation, a.dev, a.ino, b.dev, b.ino].join(":");
	return { local: { magic: "AID3", binding }, witness: { magic: "AIW3", binding } };
}

/**
 * Offline only. Requires a fresh generation and two exclusively issued empty
 * controls. Never reinitialize a restored pair. An interrupted initialization
 * leaves evidence to quarantine, not permission to seed either side again.
 */
export function initializeWitnessedArtifactIds(
	local: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	generation: string,
): void {
	local.assertArtifactNamespaceOwner();
	witness.assertArtifactNamespaceOwner();
	const contexts = witnessContexts(local, witness, generation);
	assertEmptyControl(local);
	assertEmptyControl(witness);
	witness.publishNoReplaceSync(LEAF, encode(0n, contexts.witness), "artifact-id-control");
	local.publishNoReplaceSync(LEAF, encode(0n, contexts.local), "artifact-id-control");
}

function readWitnessedPair(
	local: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	generation: string,
) {
	const contexts = witnessContexts(local, witness, generation);
	const { current, start } = readCounter(local, contexts.local);
	const proof = readCounter(witness, contexts.witness);
	if (proof.start !== start) throw new Error("artifact_id_witness_mismatch");
	return { contexts, current, start, proof };
}

/** Read-only verification for namespace open, worker reads and reservation admission. */
export function inspectWitnessedArtifactIds(
	local: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	generation: string,
	count?: number,
): bigint {
	const { start } = readWitnessedPair(local, witness, generation);
	if (count !== undefined) {
		assertArtifactReservationCount(count);
		reservationEnd(start, count);
	}
	return start;
}

/**
 * Reserve against an independently retained, non-rollback witness. A local
 * backup alone cannot replay a returned ID. Restoring both controls together
 * defeats this guarantee. Never infer freshness or repair a disagreement.
 */
export function reserveWitnessedArtifactIds(
	local: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	generation: string,
	count: number,
): number {
	assertArtifactReservationCount(count);
	local.assertArtifactNamespaceOwner();
	witness.assertArtifactNamespaceOwner();
	const { contexts, current, start, proof } = readWitnessedPair(local, witness, generation);
	const end = reservationEnd(start, count);
	// Both CAS operations must use the original snapshots. A concurrent loser
	// cannot follow the winner to a new offset or undo an uncertain exchange.
	witness.replaceExpected(LEAF, encode(end, contexts.witness), proof.current, "witnessed-reservation");
	local.replaceExpected(LEAF, encode(end, contexts.local), current, "witnessed-reservation");
	witness.verifyRootSecurity();
	local.verifyRootSecurity();
	return Number(start);
}
