import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	assertDisjointArtifactRoots,
	initializeArtifactIdControl,
	initializeWitnessedArtifactIds,
	inspectArtifactIdControl,
	inspectWitnessedArtifactIds,
	preflightArtifactReservation,
	reserveArtifactIds,
	reserveWitnessedArtifactIds,
} from "./artifact-id-control";
import { type ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

const DIRECTORY = "artifacts-v2";
const ISSUANCE = "artifact-generation";
const ISSUING = ".issuing-artifacts-";

/** An attempt snapshot may cover independently issued subdirectories. */
export function assertNoArtifactIssuance(relativePath: string): void {
	if (process.platform !== "linux") return;
	const name = path.posix.basename(relativePath);
	if (name === ISSUANCE) throw new Error("artifact_namespace_present");
	if (name !== "generation") return;
	const parent = path.posix.basename(path.posix.dirname(relativePath));
	if (parent === DIRECTORY || parent.startsWith(ISSUING)) throw new Error("artifact_namespace_present");
}

/** Denial evidence only. Never infer a lease or a generation from these names. */
function* legacyWriterFences(directory: string): Generator<string> {
	yield path.join(directory, ISSUANCE);
	if (
		!directory.includes(DIRECTORY) &&
		!directory.includes(ISSUING) &&
		!directory.includes("/.staging/") &&
		!directory.endsWith("/writer") &&
		!directory.includes("/writer/")
	)
		return;
	for (let current = directory; current !== path.dirname(current); current = path.dirname(current)) {
		const name = path.basename(current);
		// Before the worker starts, only the enclosing container carries a marker.
		if (name === "writer") yield path.join(path.dirname(current), ISSUANCE);
		// Retirement mutates the attempt's parent, which may have become an
		// independent owner since the attempt was created.
		if (name === ".staging" && current !== directory) {
			yield path.join(current, ISSUANCE);
			yield path.join(path.dirname(current), ISSUANCE);
		}
		if (name !== DIRECTORY && !name.startsWith(ISSUING)) continue;
		yield path.join(path.dirname(current), ISSUANCE);
		yield path.join(current, "generation");
	}
}

/** A path-only manager may name an alias above a not-yet-created subtree.
 * Check the existing ancestor before mkdir; no namespace can exist inside
 * the missing suffix. Managed stores already pin a canonical directory. */
export async function checkLegacyArtifactWriter(
	directory: string,
	managed: boolean,
	names?: readonly string[],
): Promise<void> {
	if (process.platform !== "linux") return;
	const requested = directory;
	let missing = false;
	if (!managed) {
		for (;;) {
			try {
				directory = await fs.promises.realpath(directory);
				break;
			} catch (error) {
				const parent = path.dirname(directory);
				if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === directory) throw error;
				missing = true;
				directory = parent;
			}
		}
	}
	// A missing directory keeps the requested basename. An existing one
	// may be an alias for the namespace root, even for a staged commit.
	if (names) {
		const destination = missing ? requested : directory;
		for (const name of names) assertNoArtifactIssuance(path.join(destination, name));
	}
	for (const marker of legacyWriterFences(directory)) {
		try {
			await fs.promises.lstat(marker);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") continue;
			throw error;
		}
		throw new Error("artifact_namespace_present");
	}
}

/** The synchronous publisher may recreate a missing directory on a warm manager. */
export function checkLegacyArtifactWriterSync(directory: string, managed: boolean): void {
	if (process.platform !== "linux") return;
	if (!managed) {
		for (;;) {
			try {
				directory = fs.realpathSync.native(directory);
				break;
			} catch (error) {
				const parent = path.dirname(directory);
				if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === directory) throw error;
				directory = parent;
			}
		}
	}
	for (const marker of legacyWriterFences(directory)) {
		let exists = false;
		try {
			exists = fs.lstatSync(marker, { throwIfNoEntry: false }) !== undefined;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
		}
		if (exists) throw new Error("artifact_namespace_present");
	}
}

/** Trusted issuance receipt, not a discovery record. Never derive this from a directory listing. */
export interface ArtifactNamespaceBinding {
	readonly owner: ManagedDirectoryRoot;
	readonly generation: string;
	readonly root: ManagedDirectoryRoot;
	readonly payload: ManagedDirectoryRoot;
	readonly control: ManagedDirectoryRoot;
	readonly witness?: ManagedDirectoryRoot;
}

// A cloned receipt can verify reads, never acquire a writable witness. The
// caller owns the lifetime of the separately retained witness capability.
const writers = new WeakMap<ArtifactNamespaceBinding, ManagedSessionDescendantStore>();

function generationMarker(generation: string, witnessed: boolean): string {
	return witnessed ? `W3:${generation}` : generation;
}

function openControl(root: ManagedDirectoryRoot, access: "read-only" | "read-write"): ManagedSessionDescendantStore {
	return new ManagedSessionDescendantStore(root, root.canonicalPath, undefined, undefined, undefined, root, access);
}

export interface ArtifactNamespace {
	reserve(count: number): number;
	close(): void;
}

function inspectDirectory(
	parent: ManagedSessionDescendantStore,
	name: string,
	expected: ManagedDirectoryRoot,
): ManagedSessionDescendantStore {
	const directory = path.join(parent.dir, name);
	if (expected.canonicalPath !== directory) throw new Error("artifact_namespace_mismatch");
	return new ManagedSessionDescendantStore(
		parent.subtreeRootAuthority,
		directory,
		undefined,
		parent.securityPolicy,
		parent.profileAgentDir,
		expected,
		"read-only",
	);
}

function checkMarker(store: ManagedSessionDescendantStore, name: string, marker: string): void {
	const descriptor = store.captureArtifactDescriptor(name);
	const size = marker.length;
	if (
		descriptor?.size !== size ||
		!Buffer.from(store.readRangeExpectedSync(name, 0, size, descriptor).bytes).equals(Buffer.from(marker))
	)
		throw new Error("artifact_namespace_mismatch");
}

function sameDirectoryRoot(left: ManagedDirectoryRoot, right: ManagedDirectoryRoot): boolean {
	return left.dev === right.dev && left.ino === right.ino && left.canonicalPath === right.canonicalPath;
}

interface OpenedArtifactNamespace {
	readonly parent: ManagedSessionDescendantStore;
	readonly binding: ArtifactNamespaceBinding;
	readonly root: ManagedSessionDescendantStore;
	readonly control: ManagedSessionDescendantStore;
	readonly proof: ManagedSessionDescendantStore | undefined;
	readonly data: ManagedSessionDescendantStore;
	readonly check: (includeControl?: boolean) => void;
}

/** Shared markers, generation and counter checks. Never opens writable authority. */
function inspectArtifactNamespaceLayout(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
): OpenedArtifactNamespace {
	const owner = parent.subtreeRootAuthority;
	if (!sameDirectoryRoot(binding.owner, owner)) throw new Error("artifact_namespace_mismatch");
	const { generation, witness } = binding;
	if (typeof generation !== "string" || generation.length !== 36) throw new Error("artifact_namespace_mismatch");
	const marker = generationMarker(generation, witness !== undefined);
	const root = inspectDirectory(parent, DIRECTORY, binding.root);
	const data = inspectDirectory(root, "payload", binding.payload);
	let control: ManagedSessionDescendantStore | undefined;
	let proof: ManagedSessionDescendantStore | undefined;
	const check = (includeControl = true): void => {
		if (!sameDirectoryRoot(binding.owner, parent.subtreeRootAuthority))
			throw new Error("artifact_namespace_mismatch");
		checkMarker(parent, ISSUANCE, marker);
		checkMarker(root, "generation", marker);
		data.verifyRootSecurity();
		if (includeControl && control) {
			control.verifyRootSecurity();
			if (proof) inspectWitnessedArtifactIds(control, proof, generation);
			else inspectArtifactIdControl(control, generation);
		}
	};
	check();
	const opened = inspectDirectory(root, "control", binding.control);
	if (witness !== undefined) {
		proof = openControl(witness, "read-only");
		assertDisjointArtifactRoots(parent, proof);
	} else inspectArtifactIdControl(opened, generation);
	control = opened;
	check();
	return { parent, binding, root, control: opened, proof, data, check };
}

function openValidatedArtifactNamespace(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
): OpenedArtifactNamespace {
	parent.assertArtifactNamespaceOwner();
	// Opening writable Linux authority may reap old recovery files. First prove
	// both markers and directory identities using only read-only capabilities.
	const state = inspectArtifactNamespaceLayout(parent, binding);
	const writer = writers.get(binding);
	writer?.assertArtifactNamespaceOwner();
	const check = (includeControl = true): void => {
		parent.assertArtifactNamespaceOwner();
		writer?.assertArtifactNamespaceOwner();
		state.check(includeControl);
	};
	parent.assertArtifactNamespaceOwner();
	return { ...state, check };
}

/**
 * Offline worker verification only. The caller supplies a read-only store whose
 * expected identity is binding.owner; no writable or recovery capability is opened.
 */
export function verifyReadOnlyArtifactNamespace(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
): void {
	const state = inspectArtifactNamespaceLayout(parent, binding);
	state.proof?.close();
	state.control.close();
	state.data.close();
	state.root.close();
}

/**
 * Offline only. The caller owns a new, isolated session parent, outside the old writer and GC trees.
 * A missing directory is not evidence of a fresh session. Never use this for resume, import or fork.
 * Only publish the receipt with the owning session after this operation succeeds.
 */
export async function createArtifactNamespace(
	parent: ManagedSessionDescendantStore,
): Promise<ArtifactNamespaceBinding> {
	return issueNamespace(parent);
}

/** Offline only. Requires a newly issued parent and an independent, non-rollback witness. */
export async function createWitnessedArtifactNamespace(
	parent: ManagedSessionDescendantStore,
	witness: ManagedSessionDescendantStore,
): Promise<ArtifactNamespaceBinding> {
	parent.assertArtifactNamespaceOwner();
	witness.assertArtifactNamespaceOwner();
	assertDisjointArtifactRoots(parent, witness);
	return issueNamespace(parent, witness);
}

/** Rebind a trusted, privately retained issuance receipt. Never reconstruct it from a listing. */
export function authorizeWitnessedArtifactNamespace(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
	witness: ManagedSessionDescendantStore,
): ArtifactNamespaceBinding {
	const receipt = structuredClone(binding);
	witness.assertArtifactNamespaceOwner();
	if (!receipt.witness || !sameDirectoryRoot(receipt.witness, witness.subtreeRootAuthority))
		throw new Error("artifact_namespace_mismatch");
	for (const root of [receipt.owner, receipt.root, receipt.payload, receipt.control, receipt.witness])
		Object.freeze(root);
	Object.freeze(receipt);
	openArtifactNamespace(parent, receipt).close();
	writers.set(receipt, witness);
	return receipt;
}

async function issueNamespace(
	parent: ManagedSessionDescendantStore,
	witness?: ManagedSessionDescendantStore,
): Promise<ArtifactNamespaceBinding> {
	parent.assertArtifactNamespaceOwner();
	const target = path.join(parent.dir, DIRECTORY);
	if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("artifact_namespace_exists");
	// Reject a surviving fence before writable recovery or publish staging. The
	// no-replace publish below still arbitrates concurrent first issuers.
	if (fs.lstatSync(path.join(parent.dir, ISSUANCE), { throwIfNoEntry: false }))
		throw new Error("destination_conflict");
	// Fence a second creation even if the whole child is lost. A crash after this
	// point leaves an incomplete owner, never a license to start again at zero.
	const generation = randomUUID();
	const marker = generationMarker(generation, witness !== undefined);
	parent.publishNoReplaceSync(ISSUANCE, Buffer.from(marker), "artifact-id-control");
	const temporary = `.issuing-artifacts-${randomUUID()}`;
	const root = parent.deriveSubtree(temporary);
	try {
		if (root.captureTree("").entries.some(entry => entry.relativePath !== ""))
			throw new Error("artifact_namespace_not_fresh");
		const payload = root.ensureDirectory("payload");
		const counter = witness
			? openControl(root.ensureDirectory("control"), "read-write")
			: root.deriveSubtree("control");
		const control = counter.subtreeRootAuthority;
		try {
			if (witness) initializeWitnessedArtifactIds(counter, witness, generation);
			else initializeArtifactIdControl(counter, 0n, generation);
		} finally {
			counter.close();
		}
		root.publishNoReplaceSync("generation", Buffer.from(marker), "artifact-id-control");
		const snapshot = root.fsyncTree();
		const allowed = new Set(["", "control", "control/next-id", "payload", "generation"]);
		if (snapshot.entries.some(entry => !allowed.delete(entry.relativePath)) || allowed.size !== 0)
			throw new Error("artifact_namespace_not_fresh");
		const binding = Object.freeze({
			owner: parent.subtreeRootAuthority,
			generation,
			root: Object.freeze({ ...root.subtreeRootAuthority, canonicalPath: target }),
			payload: Object.freeze({ ...payload, canonicalPath: path.join(target, "payload") }),
			control: Object.freeze({ ...control, canonicalPath: path.join(target, "control") }),
			...(witness && { witness: witness.subtreeRootAuthority }),
		});
		checkMarker(parent, ISSUANCE, marker);
		await parent.moveTreeAtomicNoReplaceAsync(temporary, DIRECTORY, snapshot);
		if (witness) return authorizeWitnessedArtifactNamespace(parent, binding, witness);
		openArtifactNamespace(parent, binding).close();
		return binding;
	} finally {
		root.close();
	}
}

interface NamespaceReservation {
	assertValid(): void;
	reserve(count: number): number;
	close(): void;
}

function createNamespaceReservation(state: OpenedArtifactNamespace): NamespaceReservation {
	const { generation } = state.binding;
	const writer = writers.get(state.binding);
	let counter: ManagedSessionDescendantStore | undefined;
	let closed = false;
	const assertValid = (): void => {
		if (closed) throw new Error("artifact_namespace_closed");
		state.check();
	};
	const close = (): void => {
		if (closed) return;
		closed = true;
		counter?.close();
	};
	const reserve = (count: number): number => {
		if (closed) throw new Error("artifact_namespace_closed");
		// Keep invalid-count rejection ahead of control recovery and inspection,
		// matching the counter primitive's validation order.
		state.check(false);
		if (!Number.isSafeInteger(count) || count <= 0) throw new RangeError("invalid_artifact_id_count");
		state.check(true);
		if (state.proof && !writer) throw new Error("artifact_namespace_witness_required");
		if (!counter) {
			// A stale handle may have been idle since open. Check its current counter
			// before admitting recovery; reserve revalidates it under retained authority.
			if (state.proof) inspectWitnessedArtifactIds(state.control, state.proof, generation, count);
			else preflightArtifactReservation(state.control, count, generation);
			const retained = state.proof
				? openControl(state.control.subtreeRootAuthority, "read-write")
				: state.parent.retainArtifactNamespaceCounter(state.control.subtreeRootAuthority);
			try {
				if (!sameDirectoryRoot(retained.subtreeRootAuthority, state.binding.control))
					throw new Error("artifact_namespace_mismatch");
				retained.verifyRootSecurity();
				assertValid();
			} catch (error) {
				retained.close();
				throw error;
			}
			counter = retained;
		}
		const start = writer
			? reserveWitnessedArtifactIds(counter, writer, generation, count)
			: reserveArtifactIds(counter, count, generation);
		assertValid();
		return start;
	};
	return { assertValid, reserve, close };
}

/** Internal lease for the ArtifactManager namespace factory; the factory keeps the payload store private. */
export interface ArtifactNamespaceManagerLease {
	readonly payload: ManagedSessionDescendantStore;
	assertValid(): void;
	reserve(count: number): number;
	close(): void;
}

/** Offline only. The ArtifactManager static factory is the sole consumer of this lease. */
export function openArtifactNamespaceManagerLease(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
): ArtifactNamespaceManagerLease {
	const state = openValidatedArtifactNamespace(parent, binding);
	if (state.proof && !writers.has(binding)) throw new Error("artifact_namespace_witness_required");
	const reservation = createNamespaceReservation(state);
	let payload: ManagedSessionDescendantStore | undefined;
	let closed = false;
	const close = (): void => {
		if (closed) return;
		closed = true;
		try {
			reservation.close();
		} finally {
			payload?.close();
		}
	};
	try {
		const retainedPayload = state.parent.retainExistingSubtree(
			`${DIRECTORY}/payload`,
			state.data.subtreeRootAuthority,
		);
		try {
			if (!sameDirectoryRoot(retainedPayload.subtreeRootAuthority, binding.payload))
				throw new Error("artifact_namespace_mismatch");
			retainedPayload.verifyRootSecurity();
		} catch (error) {
			retainedPayload.close();
			throw error;
		}
		payload = retainedPayload;
		reservation.assertValid();
		return {
			payload: retainedPayload,
			assertValid: reservation.assertValid,
			reserve: reservation.reserve,
			close,
		};
	} catch (error) {
		close();
		throw error;
	}
}

/** Reopen only the bound generation. No ensureDirectory, counter repair, or legacy fallback. */
export function openArtifactNamespace(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
): ArtifactNamespace {
	const reservation = createNamespaceReservation(openValidatedArtifactNamespace(parent, binding));
	return Object.freeze({
		reserve: (count: number): number => reservation.reserve(count),
		close: () => reservation.close(),
	});
}
