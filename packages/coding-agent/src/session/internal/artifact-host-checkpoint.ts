import * as crypto from "node:crypto";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isSessionTranscriptFileName } from "../../sdk/session-readonly/format";
import { type ManagedFileSnapshot, sameIdentity } from "../../sdk/session-readonly/inspection";
import { SAFE_SESSION_ID } from "../session-owner-holder";
import { assertDisjointArtifactRoots, assertEmptyControl, inspectWitnessedArtifactIds } from "./artifact-id-control";
import { issueArtifactSession, readArtifactSessionReceipt, resumeArtifactSession } from "./artifact-issuance-receipt";
import { type ArtifactNamespace, type ArtifactNamespaceBinding, openArtifactNamespace } from "./artifact-namespace";
import { ManagedSessionDescendantStore, managedDirectoryRoot } from "./managed-session-storage";

const CHECKPOINT = "artifact-checkpoint";
const BINDING = "artifact-binding";
const CONTROL_BYTES = 44;
const MAX_BINDING_BYTES = 128 * 1024;
const MAX_HEADER_BYTES = 64 * 1024;

/** Four independently issued private roots. The host is a non-rollback, single-session slot. */
export interface HostedArtifactTarget {
	readonly host: ManagedSessionDescendantStore;
	readonly parent: ManagedSessionDescendantStore;
	readonly witness: ManagedSessionDescendantStore;
	readonly transcripts: ManagedSessionDescendantStore;
	readonly sessionId: string;
	readonly name: string;
}

function captureTarget({
	host,
	parent,
	witness,
	transcripts,
	sessionId,
	name,
}: HostedArtifactTarget): HostedArtifactTarget {
	if (
		process.platform !== "linux" ||
		typeof sessionId !== "string" ||
		!SAFE_SESSION_ID.test(sessionId) ||
		typeof name !== "string" ||
		!name.isWellFormed() ||
		!isSessionTranscriptFileName(name) ||
		/[\\/:\0]/.test(name) ||
		Buffer.byteLength(name) > 255
	)
		throw new Error("invalid_artifact_host_target");
	const stores = [host, parent, witness, transcripts];
	for (const [index, store] of stores.entries()) {
		store.verifyRootSecurity();
		for (let i = 0; i < index; i++) assertDisjointArtifactRoots(store, stores[i]);
	}
	return { host, parent, witness, transcripts, sessionId, name };
}

function readPrivate(store: ManagedSessionDescendantStore, name: string, limit: number): ManagedFileSnapshot {
	const descriptor = store.captureArtifactDescriptor(name);
	if (descriptor?.nlink !== 1n || descriptor.size <= 0 || descriptor.size > limit)
		throw new Error("artifact_host_evidence_missing");
	const { bytes: view } = store.readRangeExpectedSync(name, 0, descriptor.size, descriptor);
	const bytes = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
	const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
	return { bytes, identity: { ...descriptor, nlink: 1n, sha256 } };
}

function fingerprint({ dev, ino, size, mtimeNs, ctimeNs, sha256 }: ManagedFileSnapshot["identity"]) {
	return [String(dev), String(ino), size, String(mtimeNs), String(ctimeNs), sha256];
}

// Serialize only trusted inputs. Never parse paths or restore capabilities from a disk record.
function bindingBytes(target: HostedArtifactTarget, generation: string, transcript: ManagedFileSnapshot): Buffer {
	const { host, parent, witness, transcripts, sessionId, name } = target;
	const roots = [host, parent, witness, transcripts].map(store => {
		const { canonicalPath, dev, ino } = store.subtreeRootAuthority;
		return [canonicalPath, String(dev), String(ino)];
	});
	const receipt = readPrivate(witness, "artifact-issuance", 1024);
	const bytes = Buffer.from(
		JSON.stringify([
			"artifact-host:v1",
			roots,
			sessionId,
			name,
			generation,
			fingerprint(receipt.identity),
			fingerprint(transcript.identity),
		]),
	);
	if (bytes.length > MAX_BINDING_BYTES) throw new Error("artifact_host_binding_too_large");
	return bytes;
}

// Retained AtomicControl exchange requires equal-sized predecessors of at most 44 bytes.
function activeRecord(binding: ManagedFileSnapshot, nextId: bigint): Buffer {
	const bytes = Buffer.alloc(CONTROL_BYTES);
	bytes.write("AHC1");
	bytes.writeBigUInt64BE(nextId, 4);
	crypto
		.createHash("sha256")
		.update(bytes.subarray(0, 12))
		.update(JSON.stringify(fingerprint(binding.identity)))
		.digest()
		.copy(bytes, 12);
	return bytes;
}

function verifyTarget(target: HostedArtifactTarget, count?: number) {
	const { host, parent, witness, transcripts, sessionId, name } = target;
	const current = readPrivate(host, CHECKPOINT, CONTROL_BYTES);
	const binding = readPrivate(host, BINDING, MAX_BINDING_BYTES);
	const { bytes } = current;
	if (bytes.length !== CONTROL_BYTES) throw new Error("artifact_host_invalid");
	const nextId = bytes.readBigUInt64BE(4);
	if (!activeRecord(binding, nextId).equals(bytes)) throw new Error("artifact_host_invalid");
	const receipt = readArtifactSessionReceipt(parent, witness, sessionId);
	const transcript = readPrivate(transcripts, name, MAX_HEADER_BYTES);
	if (!bindingBytes(target, receipt.generation, transcript).equals(binding.bytes))
		throw new Error("artifact_host_binding_changed");
	const root = receipt.control;
	const control = new ManagedSessionDescendantStore(
		root,
		root.canonicalPath,
		undefined,
		undefined,
		undefined,
		root,
		"read-only",
	);
	try {
		if (inspectWitnessedArtifactIds(control, witness, receipt.generation, count) !== nextId)
			throw new Error("artifact_host_counter_mismatch");
	} finally {
		control.close();
	}
	if (!sameIdentity(current.identity, readPrivate(host, CHECKPOINT, CONTROL_BYTES).identity))
		throw new Error("artifact_host_changed");
	return { current, binding, nextId, generation: receipt.generation };
}

/** Validate metadata and disjoint roots without opening a writable recovery domain. */
export function captureHostedArtifactCreation(
	input: HostedArtifactTarget,
	cwd: string,
	filesystemScope?: "cwd",
): HostedArtifactTarget {
	const target = captureTarget(input);
	if (
		typeof cwd !== "string" ||
		!path.isAbsolute(cwd) ||
		!cwd.isWellFormed() ||
		cwd.includes("\0") ||
		Buffer.byteLength(cwd) >= 4096 ||
		(filesystemScope !== undefined && filesystemScope !== "cwd")
	)
		throw new Error("invalid_artifact_host_header");
	return target;
}

/** Offline only. All roots must be fresh, not just empty. Never retry an uncertain issue. */
export async function createHostedArtifactSession(
	input: HostedArtifactTarget,
	cwd: string,
	filesystemScope?: "cwd",
): Promise<void> {
	const target = captureHostedArtifactCreation(input, cwd, filesystemScope);
	const { host, parent, witness, transcripts, sessionId, name } = target;
	for (const store of [host, parent, witness, transcripts]) {
		store.assertArtifactNamespaceOwner();
		assertEmptyControl(store);
	}
	const claim = Buffer.concat([Buffer.from("AHP1"), crypto.randomBytes(CONTROL_BYTES - 4)]);
	host.publishNoReplaceSync(CHECKPOINT, claim, "artifact-id-control");
	const pending = readPrivate(host, CHECKPOINT, CONTROL_BYTES);
	if (!claim.equals(pending.bytes)) throw new Error("artifact_host_changed");
	const { generation } = await issueArtifactSession(parent, witness, sessionId);
	// Old readers must reject even the first visible header. No append or ordinary resume yet.
	const header = {
		type: "session",
		version: 7,
		id: sessionId,
		cwd,
		filesystemScope,
		timestamp: new Date().toISOString(),
		artifactGeneration: generation,
	};
	const bytes = Buffer.from(`${JSON.stringify(header)}\n`);
	transcripts.publishNoReplaceSync(name, bytes, "artifact-id-control");
	const transcript = readPrivate(transcripts, name, MAX_HEADER_BYTES);
	if (!bytes.equals(transcript.bytes)) throw new Error("artifact_host_transcript_changed");
	const metadata = bindingBytes(target, generation, transcript);
	host.publishNoReplaceSync(BINDING, metadata, "artifact-id-control");
	const binding = readPrivate(host, BINDING, MAX_BINDING_BYTES);
	if (!metadata.equals(binding.bytes)) throw new Error("artifact_host_binding_changed");
	host.replaceExpected(CHECKPOINT, activeRecord(binding, 0n), pending, "artifact-id-control");
	if (verifyTarget(target).nextId !== 0n) throw new Error("artifact_host_changed");
}

/** With read-only handles, this never opens a writable recovery domain. Not a writer lease. */
export async function inspectHostedArtifactSession(input: HostedArtifactTarget): Promise<"verified" | "unknown"> {
	try {
		verifyTarget(captureTarget(input));
		return "verified";
	} catch {
		return "unknown";
	}
}

function pin(target: HostedArtifactTarget, current: ManagedFileSnapshot, binding: ManagedFileSnapshot) {
	return (): void => {
		const after = verifyTarget(target);
		if (
			!sameIdentity(current.identity, after.current.identity) ||
			!sameIdentity(binding.identity, after.binding.identity)
		)
			throw new Error("artifact_host_changed");
	};
}

/** Pin one host generation across a synchronous group operation. No write authority escapes. */
export function captureHostedArtifactState(input: HostedArtifactTarget) {
	const target = captureTarget(input);
	const { current, binding, nextId, generation } = verifyTarget(target);
	return { generation, nextId, check: pin(target, current, binding) };
}

// The single-flight worker keeps just its latest dispatch in the private host.
// AWP1 | exclusive end (8) | attempt UUID (16) | count (1) | checksum (15).
// This fits the 44-byte AtomicControl limit. The checksum detects damage or a
// misplaced record, not rollback. Only the external host provides custody.
const WORK = "artifact-work";
const WORK_PREFIX = 29;

function workRecord(generation: string, end: bigint, attemptId: string, count: number): Buffer {
	const bytes = Buffer.alloc(CONTROL_BYTES);
	bytes.write("AWP1");
	bytes.writeBigUInt64BE(end, 4);
	bytes.write(attemptId.replaceAll("-", ""), 12, 16, "hex");
	bytes[28] = count;
	crypto
		.createHash("sha256")
		.update(generation)
		.update(bytes.subarray(0, WORK_PREFIX))
		.digest()
		.copy(bytes, WORK_PREFIX);
	return bytes;
}

function pinWork(host: ManagedSessionDescendantStore, snapshot: ManagedFileSnapshot): void {
	const current = readPrivate(host, WORK, CONTROL_BYTES);
	if (!sameIdentity(snapshot.identity, current.identity) || !snapshot.bytes.equals(current.bytes))
		throw new Error("artifact_work_changed");
}

/** Only for a freshly issued worker. Never reset the slot to open an old session. */
export function issueHostedWorkerSlot(host: ManagedSessionDescendantStore, generation: string) {
	host.assertArtifactNamespaceOwner();
	const initial = workRecord(generation, 0n, "", 0);
	host.publishNoReplaceSync(WORK, initial, "artifact-id-control");
	let prior = readPrivate(host, WORK, CONTROL_BYTES);
	if (!initial.equals(prior.bytes)) throw new Error("artifact_work_changed");
	return {
		claim(start: bigint, attemptId: string, count: number) {
			if (
				prior.bytes.readBigUInt64BE(4) !== start ||
				!Number.isSafeInteger(count) ||
				count < 1 ||
				count > 64 ||
				!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(attemptId)
			)
				throw new Error("invalid_artifact_work");
			const next = workRecord(generation, start + BigInt(count), attemptId, count);
			host.replaceExpected(WORK, next, prior, "witnessed-reservation");
			const current = readPrivate(host, WORK, CONTROL_BYTES);
			if (!next.equals(current.bytes)) throw new Error("artifact_work_changed");
			prior = current;
			return () => pinWork(host, current);
		},
	};
}

/** Decode the last request under an independently verified host generation. */
export function captureHostedWorkerSlot(host: ManagedSessionDescendantStore, generation: string) {
	const snapshot = readPrivate(host, WORK, CONTROL_BYTES);
	const { bytes } = snapshot;
	if (bytes.length !== CONTROL_BYTES) throw new Error("invalid_artifact_work");
	const end = bytes.readBigUInt64BE(4);
	const count = bytes[28];
	const hex = bytes.toString("hex", 12, 28);
	const attemptId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	if (
		!count ||
		count > 64 ||
		end < BigInt(count) ||
		end > BigInt(Number.MAX_SAFE_INTEGER) + 1n ||
		!workRecord(generation, end, attemptId, count).equals(bytes)
	)
		throw new Error("invalid_artifact_work");
	return { attemptId, start: Number(end - BigInt(count)), count, end, check: () => pinWork(host, snapshot) };
}

/** Exclusive offline custody. Advance the host first; a torn reservation must stay fenced. */
export async function reserveHostedArtifactIds(input: HostedArtifactTarget, count: number): Promise<number> {
	return prepareHostedArtifactRange(input, count).reserve().start;
}

/** Capture before ticket publication. Never follow a competing exchange to another range. */
export function prepareHostedArtifactRange(input: HostedArtifactTarget, count: number) {
	return prepareRange(input, count);
}

interface WorkerReservation {
	readonly receipt: ArtifactNamespaceBinding;
	readonly namespace: ArtifactNamespace;
	closed: boolean;
	recovery?: ManagedSessionDescendantStore;
}

/** For the dedicated writer only. Retain one direct counter owner, never a counter value. */
export function openHostedWorkerReservations(input: HostedArtifactTarget) {
	const target = captureTarget(input);
	const receipt = resumeArtifactSession(target.parent, target.witness, target.sessionId);
	const worker: WorkerReservation = {
		receipt,
		namespace: openArtifactNamespace(target.parent, receipt),
		closed: false,
	};
	return {
		prepare(count: number) {
			return prepareRange(target, count, worker);
		},
		close() {
			if (worker.closed) return;
			worker.closed = true;
			try {
				worker.namespace.close();
			} finally {
				worker.recovery?.close();
			}
		},
	};
}

// After the first exchange, pin the local sidecar's name and identity before
// returning to the worker loop. No writable open, sweep or repair on this path.
function pinRecovery({ control }: ArtifactNamespaceBinding): ManagedSessionDescendantStore {
	const directory = path.join(control.canonicalPath, ".gjc-recovery");
	const root = managedDirectoryRoot(directory);
	return new ManagedSessionDescendantStore(control, directory, undefined, undefined, undefined, root, "read-only");
}

export interface PreparedHostedRange {
	readonly generation: string;
	reserve(): { start: number; check(): void };
}

function checkWorker(worker: WorkerReservation): void {
	if (worker.closed) throw new Error("artifact_writer_closed");
	worker.recovery?.verifyRootSecurity();
}

function prepareRange(input: HostedArtifactTarget, count: number, worker?: WorkerReservation): PreparedHostedRange {
	if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError("invalid_artifact_id_count");
	const target = captureTarget(input);
	const { host, parent, witness, sessionId } = target;
	host.assertArtifactNamespaceOwner();
	const { current, binding, nextId, generation } = verifyTarget(target, count);
	if (worker) checkWorker(worker);
	const check = pin(target, current, binding);
	return {
		generation,
		reserve() {
			const receipt = resumeArtifactSession(parent, witness, sessionId);
			if (receipt.generation !== generation) throw new Error("artifact_host_changed");
			if (worker && !isDeepStrictEqual(worker.receipt, receipt)) throw new Error("artifact_host_changed");
			const namespace = worker?.namespace ?? openArtifactNamespace(parent, receipt);
			try {
				const end = nextId + BigInt(count);
				check();
				if (worker) checkWorker(worker);
				host.replaceExpected(CHECKPOINT, activeRecord(binding, end), current, "witnessed-reservation");
				const start = namespace.reserve(count);
				if (worker) {
					worker.recovery ??= pinRecovery(receipt);
					worker.recovery.verifyRootSecurity();
				}
				const after = verifyTarget(target);
				if (
					BigInt(start) !== nextId ||
					after.nextId !== end ||
					!sameIdentity(binding.identity, after.binding.identity)
				)
					throw new Error("artifact_host_changed");
				return { start, check: pin(target, after.current, binding) };
			} finally {
				if (!worker) namespace.close();
			}
		},
	};
}
