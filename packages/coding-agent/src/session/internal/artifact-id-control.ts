import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { verifyOwnerOnlyFdSecurity } from "@gajae-code/natives";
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

// Fixed-width unsigned big-endian next ID. AID1 is the unchanged standalone format.
// AID2 domain-binds the issued generation UUID into the digest, so a valid record
// from another generation or the standalone format does not decode. The digest
// detects damage, not a replay of an older backup from the same generation.
function encode(nextId: bigint, generation?: string): Buffer {
	const record = Buffer.alloc(RECORD_BYTES);
	record.write(generation === undefined ? MAGIC : GENERATION_MAGIC);
	record.writeBigUInt64BE(nextId, MAGIC.length);
	const digest = crypto.createHash("sha256");
	if (generation !== undefined) digest.update(GENERATION_DOMAIN).update(generation).update("\0");
	digest.update(record.subarray(0, PAYLOAD_BYTES)).digest().copy(record, PAYLOAD_BYTES);
	return record;
}

function decode(bytes: Uint8Array, generation?: string): bigint {
	if (bytes.byteLength !== RECORD_BYTES) throw new Error("artifact_id_control_corrupt");
	const nextId = Buffer.from(bytes).readBigUInt64BE(MAGIC.length);
	if (nextId > EXHAUSTED || !encode(nextId, generation).equals(bytes)) throw new Error("artifact_id_control_corrupt");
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
	store.assertArtifactCounterSupported();
	const directory = fs.opendirSync(store.dir);
	try {
		if (directory.readSync()) throw new Error("artifact_id_control_not_empty");
	} finally {
		directory.closeSync();
	}
	store.publishNoReplaceSync(LEAF, encode(nextId, generation), "artifact-id-control");
}

function readCounter(
	store: ManagedSessionDescendantStore,
	generation?: string,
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
		const security = validateNativeSecurityResult(verifyOwnerOnlyFdSecurity(file, "file", fd), "verify", "file");
		if (!security.ok) throw new Error(security.code ?? "artifact_id_control_insecure");
	} finally {
		fs.closeSync(fd);
	}
	return { current, start: decode(current.bytes, generation) };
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
