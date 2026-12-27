import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { verifyOwnerOnlyFdSecurity } from "@gajae-code/natives";
import { identity, sameIdentity, validateNativeSecurityResult } from "../../sdk/session-readonly/inspection";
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

function verifyStore(store: ManagedSessionDescendantStore): void {
	store.verifyRootSecurity();
	// Only the POSIX path-backed exact replacement locks the predecessor through exchange.
	// Production Linux stores always retain authority and are unsupported here:
	// their replacement may release the lock before a fallback rename. Linux
	// exercises the POSIX path implementation only through the test seam.
	const retained = store.retainAuthority();
	retained?.close();
	if (retained || (process.platform !== "darwin" && process.platform !== "linux")) {
		throw new Error("artifact_id_control_atomic_replace_unavailable");
	}
}

/** Offline provisioning only. The caller must prove freshness; an emptied old store is not fresh. */
export function initializeArtifactIdControl(store: ManagedSessionDescendantStore, nextId: bigint): void {
	if (typeof nextId !== "bigint" || nextId < 0n || nextId > EXHAUSTED) throw new RangeError("invalid_artifact_id");
	verifyStore(store);
	const directory = fs.opendirSync(store.dir);
	try {
		if (directory.readSync()) throw new Error("artifact_id_control_not_empty");
	} finally {
		directory.closeSync();
	}
	store.publishNoReplaceSync(LEAF, encode(nextId));
}

/** Reserve [start, start + count) in an established, dedicated control store. Never repair or retry. */
export function reserveArtifactIds(store: ManagedSessionDescendantStore, count: number): number {
	if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError("invalid_artifact_id_count");
	verifyStore(store);
	store.recoverArtifactCounterAlias(RECORD_BYTES);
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
	const start = decode(current.bytes);
	const nextId = start + BigInt(count);
	if (nextId > EXHAUSTED) throw new RangeError("artifact_id_exhausted");
	store.replaceExpected(LEAF, encode(nextId), current, "artifact-id-control");
	return Number(start);
}
