import * as crypto from "node:crypto";
import * as path from "node:path";
import { SAFE_SESSION_ID } from "../session-owner-holder";
import { assertDisjointArtifactRoots, assertEmptyControl } from "./artifact-id-control";
import {
	type ArtifactNamespaceBinding,
	authorizeWitnessedArtifactNamespace,
	createWitnessedArtifactNamespace,
	verifyReadOnlyArtifactNamespace,
} from "./artifact-namespace";
import type { ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

const RECEIPT = "artifact-issuance";
const MAGIC = "AIR1";
const HEADER_BYTES = MAGIC.length + 36;
const IDENTITY_BYTES = 16;
const BODY_BYTES = HEADER_BYTES + 3 * IDENTITY_BYTES;
const RECORD_BYTES = BODY_BYTES + 32;

// The issuer, not the record, authenticates the session and both private roots.
// No filesystem path is ever taken from the record. Its digest detects damage
// and accidental rebinding, not malicious replacement by the issuer itself.
function context(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	sessionId: string,
): string {
	if (process.platform !== "linux") throw new Error("artifact_issuance_requires_linux");
	if (typeof sessionId !== "string" || !SAFE_SESSION_ID.test(sessionId))
		throw new Error("invalid_artifact_session_id");
	assertDisjointArtifactRoots(parent, witness);
	const owner = parent.subtreeRootAuthority;
	const proof = witness.subtreeRootAuthority;
	return JSON.stringify([
		sessionId,
		owner.canonicalPath,
		String(owner.dev),
		String(owner.ino),
		proof.canonicalPath,
		String(proof.dev),
		String(proof.ino),
	]);
}

function digest(scope: string, body: Uint8Array): Buffer {
	return crypto.createHash("sha256").update("artifact-issuance:v1\0").update(scope).update("\0").update(body).digest();
}

function encode(scope: string, binding: ArtifactNamespaceBinding): Buffer {
	const body = Buffer.alloc(BODY_BYTES);
	body.write(MAGIC + binding.generation);
	let offset = HEADER_BYTES;
	for (const dir of [binding.root, binding.payload, binding.control]) {
		offset = body.writeBigUInt64BE(dir.dev, offset);
		offset = body.writeBigUInt64BE(dir.ino, offset);
	}
	return Buffer.concat([body, digest(scope, body)]);
}

function decode(
	scope: string,
	bytes: Buffer,
	owner: ManagedDirectoryRoot,
	witness: ManagedDirectoryRoot,
): ArtifactNamespaceBinding {
	const body = bytes.subarray(0, BODY_BYTES);
	if (
		bytes.length !== RECORD_BYTES ||
		body.toString("latin1", 0, MAGIC.length) !== MAGIC ||
		!digest(scope, body).equals(bytes.subarray(BODY_BYTES))
	)
		throw new Error("artifact_issuance_invalid");
	const generation = body.toString("latin1", MAGIC.length, HEADER_BYTES);
	const directory = (canonicalPath: string, index: number): ManagedDirectoryRoot => {
		const offset = HEADER_BYTES + index * IDENTITY_BYTES;
		return Object.freeze({ canonicalPath, dev: body.readBigUInt64BE(offset), ino: body.readBigUInt64BE(offset + 8) });
	};
	const root = directory(path.join(owner.canonicalPath, "artifacts-v2"), 0);
	return Object.freeze({
		owner,
		witness,
		generation,
		root,
		payload: directory(path.join(root.canonicalPath, "payload"), 1),
		control: directory(path.join(root.canonicalPath, "control"), 2),
	});
}

function load(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	scope: string,
	access: "read" | "resume",
	published?: Buffer,
): ArtifactNamespaceBinding {
	const descriptor = witness.captureArtifactDescriptor(RECEIPT);
	if (!descriptor) throw new Error("artifact_issuance_missing");
	if (descriptor.size !== RECORD_BYTES) throw new Error("artifact_issuance_invalid");
	const read = () => Buffer.from(witness.readRangeExpectedSync(RECEIPT, 0, RECORD_BYTES, descriptor).bytes);
	const bytes = read();
	if (published && !published.equals(bytes)) throw new Error("artifact_issuance_changed");
	const receipt = decode(scope, bytes, parent.subtreeRootAuthority, witness.subtreeRootAuthority);
	let result = receipt;
	if (access === "resume") result = authorizeWitnessedArtifactNamespace(parent, receipt, witness);
	else verifyReadOnlyArtifactNamespace(parent, receipt);
	// Recheck the original inode, not just equivalent contents, after inspecting
	// both markers, both counters and every directory in the issued layout.
	witness.verifyRootSecurity();
	if (!read().equals(bytes)) throw new Error("artifact_issuance_changed");
	return result;
}

/** Offline only. Requires independently trusted, exclusively issued, fresh roots.
 * The witness must be protected from rollback and inaccessible to legacy writers.
 * Do not retry failed issuance: inspect for a completed receipt or quarantine. */
export async function issueArtifactSession(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	sessionId: string,
): Promise<ArtifactNamespaceBinding> {
	const scope = context(parent, witness, sessionId);
	parent.assertArtifactNamespaceOwner();
	witness.assertArtifactNamespaceOwner();
	assertEmptyControl(parent);
	assertEmptyControl(witness);
	const binding = await createWitnessedArtifactNamespace(parent, witness);
	const bytes = encode(scope, binding);
	parent.assertArtifactNamespaceOwner();
	witness.assertArtifactNamespaceOwner();
	witness.publishNoReplaceSync(RECEIPT, bytes, "artifact-id-control");
	return load(parent, witness, scope, "resume", bytes);
}

/** Inspect with existing read-only capabilities. No allocation or recovery open. */
export function readArtifactSessionReceipt(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	sessionId: string,
): ArtifactNamespaceBinding {
	return load(parent, witness, context(parent, witness, sessionId), "read");
}

/** Re-authorize at admission only. The caller keeps both trusted owners open. */
export function resumeArtifactSession(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
	sessionId: string,
): ArtifactNamespaceBinding {
	return load(parent, witness, context(parent, witness, sessionId), "resume");
}
