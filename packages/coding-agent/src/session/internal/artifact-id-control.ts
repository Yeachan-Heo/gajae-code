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
const PAYLOAD_BYTES = MAGIC.length + 8;
const RECORD_BYTES = PAYLOAD_BYTES + 32;

// Fixed-width unsigned big-endian next ID. The digest detects damage, not rollback or forgery.
function encode(nextId: bigint): Buffer {
	const record = Buffer.alloc(RECORD_BYTES);
	record.write(MAGIC);
	record.writeBigUInt64BE(nextId, MAGIC.length);
	crypto.createHash("sha256").update(record.subarray(0, PAYLOAD_BYTES)).digest().copy(record, PAYLOAD_BYTES);
	return record;
}

function decode(bytes: Uint8Array): bigint {
	if (bytes.byteLength !== RECORD_BYTES) throw new Error("artifact_id_control_corrupt");
	const nextId = Buffer.from(bytes).readBigUInt64BE(MAGIC.length);
	if (nextId > EXHAUSTED || !encode(nextId).equals(bytes)) throw new Error("artifact_id_control_corrupt");
	return nextId;
}

/** Offline provisioning only. The caller must prove freshness; an emptied old store is not fresh. */
export function initializeArtifactIdControl(store: ManagedSessionDescendantStore, nextId: bigint): void {
	if (typeof nextId !== "bigint" || nextId < 0n || nextId > EXHAUSTED) throw new RangeError("invalid_artifact_id");
	store.assertArtifactCounterSupported();
	const directory = fs.opendirSync(store.dir);
	try {
		if (directory.readSync()) throw new Error("artifact_id_control_not_empty");
	} finally {
		directory.closeSync();
	}
	store.publishNoReplaceSync(LEAF, encode(nextId), "artifact-id-control");
}

function readCounter(store: ManagedSessionDescendantStore): { current: ManagedFileSnapshot; start: bigint } {
	store.prepareArtifactCounterRead(RECORD_BYTES);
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
	return { current, start: decode(current.bytes) };
}

/** Verify an established counter without consuming a reservation or reseeding it. */
export function inspectArtifactIdControl(store: ManagedSessionDescendantStore): bigint {
	return readCounter(store).start;
}

/** Reserve [start, start + count) in an established, dedicated control store. Never repair or retry. */
export function reserveArtifactIds(store: ManagedSessionDescendantStore, count: number): number {
	if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError("invalid_artifact_id_count");
	const { current, start } = readCounter(store);
	const nextId = start + BigInt(count);
	if (nextId > EXHAUSTED) throw new RangeError("artifact_id_exhausted");
	store.replaceExpected(LEAF, encode(nextId), current, "artifact-id-control");
	return Number(start);
}
