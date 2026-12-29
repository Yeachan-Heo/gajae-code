import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	initializeArtifactIdControl,
	inspectArtifactIdControl,
	preflightArtifactReservation,
	reserveArtifactIds,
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
	if (!directory.includes(DIRECTORY) && !directory.includes(ISSUING) && !directory.includes("/.staging/")) return;
	for (let current = directory; current !== path.dirname(current); current = path.dirname(current)) {
		const name = path.basename(current);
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
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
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
		if (fs.lstatSync(marker, { throwIfNoEntry: false })) throw new Error("artifact_namespace_present");
	}
}

/** Trusted issuance receipt, not a discovery record. Never derive this from a directory listing. */
export interface ArtifactNamespaceBinding {
	readonly owner: ManagedDirectoryRoot;
	readonly generation: string;
	readonly root: ManagedDirectoryRoot;
	readonly payload: ManagedDirectoryRoot;
	readonly control: ManagedDirectoryRoot;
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

function checkMarker(store: ManagedSessionDescendantStore, name: string, generation: string): void {
	const descriptor = store.captureArtifactDescriptor(name);
	if (
		descriptor?.size !== 36 ||
		!Buffer.from(store.readRangeExpectedSync(name, 0, 36, descriptor).bytes).equals(Buffer.from(generation))
	)
		throw new Error("artifact_namespace_mismatch");
}

function sameDirectoryRoot(left: ManagedDirectoryRoot, right: ManagedDirectoryRoot): boolean {
	return left.dev === right.dev && left.ino === right.ino && left.canonicalPath === right.canonicalPath;
}

interface OpenedArtifactNamespace {
	readonly parent: ManagedSessionDescendantStore;
	readonly binding: ArtifactNamespaceBinding;
	readonly control: ManagedSessionDescendantStore;
	readonly data: ManagedSessionDescendantStore;
	readonly check: (includeControl?: boolean) => void;
}

function openValidatedArtifactNamespace(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
): OpenedArtifactNamespace {
	parent.assertArtifactNamespaceOwner();
	const owner = parent.subtreeRootAuthority;
	if (!sameDirectoryRoot(binding.owner, owner)) throw new Error("artifact_namespace_mismatch");
	// Opening writable Linux authority may reap old recovery files. First prove
	// both markers and directory identities using only read-only capabilities.
	const { generation } = binding;
	const root = inspectDirectory(parent, DIRECTORY, binding.root);
	const data = inspectDirectory(root, "payload", binding.payload);
	let control: ManagedSessionDescendantStore | undefined;
	const check = (includeControl = true): void => {
		parent.assertArtifactNamespaceOwner();
		if (!sameDirectoryRoot(binding.owner, parent.subtreeRootAuthority))
			throw new Error("artifact_namespace_mismatch");
		checkMarker(parent, ISSUANCE, generation);
		checkMarker(root, "generation", generation);
		data.verifyRootSecurity();
		if (includeControl && control) {
			control.verifyRootSecurity();
			inspectArtifactIdControl(control, generation);
		}
	};
	check();
	const opened = inspectDirectory(root, "control", binding.control);
	inspectArtifactIdControl(opened, generation);
	control = opened;
	check();
	return { parent, binding, control: opened, data, check };
}

/**
 * Offline only. The caller owns a new, isolated session parent, outside the old writer and GC trees.
 * A missing directory is not evidence of a fresh session. Never use this for resume, import or fork.
 * Only publish the receipt with the owning session after this operation succeeds.
 */
export async function createArtifactNamespace(
	parent: ManagedSessionDescendantStore,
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
	parent.publishNoReplaceSync(ISSUANCE, Buffer.from(generation), "artifact-id-control");
	const temporary = `.issuing-artifacts-${randomUUID()}`;
	const root = parent.deriveSubtree(temporary);
	try {
		if (root.captureTree("").entries.some(entry => entry.relativePath !== ""))
			throw new Error("artifact_namespace_not_fresh");
		const payload = root.ensureDirectory("payload");
		const counter = root.deriveSubtree("control");
		const control = counter.subtreeRootAuthority;
		try {
			initializeArtifactIdControl(counter, 0n, generation);
		} finally {
			counter.close();
		}
		root.publishNoReplaceSync("generation", Buffer.from(generation), "artifact-id-control");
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
		});
		checkMarker(parent, ISSUANCE, generation);
		await parent.moveTreeAtomicNoReplaceAsync(temporary, DIRECTORY, snapshot);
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
		if (!counter) {
			// A stale handle may have been idle since open. Check its current counter
			// before admitting recovery; reserve revalidates it under retained authority.
			preflightArtifactReservation(state.control, count, generation);
			const retained = state.parent.retainArtifactNamespaceCounter(state.control.subtreeRootAuthority);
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
		const start = reserveArtifactIds(counter, count, generation);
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
