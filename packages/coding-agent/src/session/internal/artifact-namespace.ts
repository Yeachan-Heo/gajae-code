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

/** Reopen only the bound generation. No ensureDirectory, counter repair, or legacy fallback. */
export function openArtifactNamespace(
	parent: ManagedSessionDescendantStore,
	binding: ArtifactNamespaceBinding,
): ArtifactNamespace {
	parent.assertArtifactNamespaceOwner();
	const owner = parent.subtreeRootAuthority;
	if (
		binding.owner.dev !== owner.dev ||
		binding.owner.ino !== owner.ino ||
		binding.owner.canonicalPath !== owner.canonicalPath
	)
		throw new Error("artifact_namespace_mismatch");
	// Opening writable Linux authority may reap old recovery files. First prove
	// both markers and directory identities using only read-only capabilities.
	const { generation } = binding;
	const root = inspectDirectory(parent, DIRECTORY, binding.root);
	const data = inspectDirectory(root, "payload", binding.payload);
	function check(): void {
		checkMarker(parent, ISSUANCE, generation);
		checkMarker(root, "generation", generation);
		data.verifyRootSecurity();
	}
	check();
	const control = inspectDirectory(root, "control", binding.control);
	inspectArtifactIdControl(control, generation);
	check();
	let counter: ManagedSessionDescendantStore | undefined;
	let closed = false;
	return Object.freeze({
		reserve(count: number): number {
			if (closed) throw new Error("artifact_namespace_closed");
			check();
			if (!counter) {
				// A stale handle may have been idle since open. Check its current counter
				// before admitting recovery; reserve revalidates it under retained authority.
				preflightArtifactReservation(control, count, generation);
				counter = parent.retainExistingSubtree(`${DIRECTORY}/control`, control.subtreeRootAuthority);
			}
			const start = reserveArtifactIds(counter, count, generation);
			check();
			return start;
		},
		close(): void {
			closed = true;
			counter?.close();
		},
	});
}
