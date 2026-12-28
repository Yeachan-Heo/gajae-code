import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { initializeArtifactIdControl, inspectArtifactIdControl, reserveArtifactIds } from "./artifact-id-control";
import { type ManagedDirectoryRoot, ManagedSessionDescendantStore } from "./managed-session-storage";

const DIRECTORY = "artifacts-v2";
const ISSUANCE = "artifact-generation";

/** Trusted issuance receipt, not a discovery record. Never derive this from a directory listing. */
export interface ArtifactNamespaceBinding {
	readonly owner: ManagedDirectoryRoot;
	readonly generation: string;
	readonly backend: "retained" | "path";
	readonly root: ManagedDirectoryRoot;
	readonly payload: ManagedDirectoryRoot;
	readonly control: ManagedDirectoryRoot;
}

export interface ArtifactNamespace {
	readonly payload: ManagedSessionDescendantStore;
	reserve(count: number): number;
	close(): void;
}

function openExisting(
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
	);
}

function childIdentity(parent: ManagedSessionDescendantStore, name: string): ManagedDirectoryRoot {
	const { dev, ino } = parent.captureDirectoryIdentity(name);
	return Object.freeze({ canonicalPath: path.join(parent.dir, name), dev: BigInt(dev), ino: BigInt(ino) });
}

/**
 * Offline only. The caller owns a new, isolated session parent, outside the old writer and GC trees.
 * A missing directory is not evidence of a fresh session. Never use this for resume, import or fork.
 * Only publish the receipt with the owning session after this operation succeeds.
 */
export async function createArtifactNamespace(
	parent: ManagedSessionDescendantStore,
): Promise<ArtifactNamespaceBinding> {
	parent.assertArtifactCounterSupported();
	const target = path.join(parent.dir, DIRECTORY);
	if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("artifact_namespace_exists");
	// Fence a second creation even if the whole child is lost. A crash after this
	// point leaves an incomplete owner, never a license to start again at zero.
	const generation = randomUUID();
	parent.publishNoReplaceSync(ISSUANCE, Buffer.from(generation));
	const temporary = path.basename(fs.mkdtempSync(path.join(parent.dir, ".issuing-artifacts-")));
	const root = openExisting(parent, temporary, childIdentity(parent, temporary));
	try {
		for (const name of ["control", "payload"]) {
			root.verifyRootSecurity();
			fs.mkdirSync(path.join(root.dir, name), { mode: 0o700 });
		}
		const control = childIdentity(root, "control");
		const payload = childIdentity(root, "payload");
		const counter = openExisting(root, "control", control);
		let backend: ArtifactNamespaceBinding["backend"];
		try {
			backend = counter.assertArtifactCounterSupported();
			initializeArtifactIdControl(counter, 0n);
		} finally {
			counter.close();
		}
		root.publishNoReplaceSync("generation", Buffer.from(generation));
		// The retained child omits its private recovery directory. The parent sees
		// it and must authorize the move against its own complete, stable snapshot.
		const snapshot = parent.captureTree(temporary);
		const synced = root.fsyncTree();
		if (!isDeepStrictEqual(snapshot, parent.captureTree(temporary))) throw new Error("artifact_namespace_changed");
		const allowed = new Set(["", "control", "control/next-id", "payload", "generation"]);
		if (synced.entries.some(entry => !allowed.delete(entry.relativePath)) || allowed.size !== 0)
			throw new Error("artifact_namespace_not_fresh");
		const binding = Object.freeze({
			owner: parent.subtreeRootAuthority,
			generation,
			backend,
			root: Object.freeze({ ...root.subtreeRootAuthority, canonicalPath: target }),
			payload: Object.freeze({ ...payload, canonicalPath: path.join(target, "payload") }),
			control: Object.freeze({ ...control, canonicalPath: path.join(target, "control") }),
		});
		// Never withdraw an uncertain publication by name. No incomplete tree can be adopted on reopen.
		await parent.moveTreeAtomicNoReplaceAsync(temporary, DIRECTORY, snapshot);
		const issued = openArtifactNamespace(parent, binding);
		issued.close();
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
	parent.assertArtifactCounterSupported();
	const owner = parent.subtreeRootAuthority;
	if (
		binding.owner.dev !== owner.dev ||
		binding.owner.ino !== owner.ino ||
		binding.owner.canonicalPath !== owner.canonicalPath
	)
		throw new Error("artifact_namespace_mismatch");
	const root = openExisting(parent, DIRECTORY, binding.root);
	const owned = [root];
	let closed = false;
	function close(): void {
		if (closed) return;
		closed = true;
		for (const store of owned.reverse()) store.close();
	}
	try {
		const counter = openExisting(root, "control", binding.control);
		owned.push(counter);
		if (counter.assertArtifactCounterSupported() !== binding.backend)
			throw new Error("artifact_namespace_backend_changed");
		const data = openExisting(root, "payload", binding.payload);
		owned.push(data);
		function check(): void {
			if (closed) throw new Error("artifact_namespace_closed");
			parent.verifyRootSecurity();
			root.verifyRootSecurity();
			data.verifyRootSecurity();
			counter.verifyRootSecurity();
			if (
				parent.readExpectedBounded(ISSUANCE, 36)?.bytes.toString() !== binding.generation ||
				root.readExpectedBounded("generation", 36)?.bytes.toString() !== binding.generation
			)
				throw new Error("artifact_namespace_mismatch");
		}
		check();
		inspectArtifactIdControl(counter);
		return Object.freeze({
			payload: data,
			reserve(count: number): number {
				check();
				const start = reserveArtifactIds(counter, count);
				check();
				return start;
			},
			close,
		});
	} catch (error) {
		close();
		throw error;
	}
}
