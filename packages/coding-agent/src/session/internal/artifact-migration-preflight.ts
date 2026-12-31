import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalDeviceId, canonicalFileId } from "../../sdk/session-readonly/inspection";
import { type ArtifactIdInventory, inspectLegacyReceiptScope, inventoryArtifactIds } from "./artifact-id-inventory";
import {
	type ArtifactTranscriptInventory,
	captureInventoryTranscript,
	inventoryArtifactTranscript,
} from "./artifact-transcript-inventory";
import { ManagedSessionDescendantStore } from "./managed-session-storage";

interface LegacyArtifactEvidence {
	readonly transcript: ArtifactTranscriptInventory;
	/** Absence is distinct from an existing empty directory. */
	readonly artifacts: ArtifactIdInventory | null;
	readonly allocation: "historical_bound_unproven";
}

/**
 * Offline, under exclusive custody of the authorized session with writers and GC
 * stopped. Neither surviving names nor transcript mentions can prove that GC
 * never removed a higher ID. Never seed a counter from this report.
 */
export async function inspectLegacyArtifactMigration(
	store: ManagedSessionDescendantStore,
	name: string,
	sessionId: string,
	signal?: AbortSignal,
): Promise<LegacyArtifactEvidence> {
	signal?.throwIfAborted();
	// Validate the direct child before deriving its sibling. Pin both before
	// either inventory yields; never accept a separately supplied payload path.
	const descriptor = captureInventoryTranscript(store, name, sessionId);
	const canonicalPath = path.join(store.dir, name.slice(0, -".jsonl".length));
	const initial = fs.lstatSync(canonicalPath, { bigint: true, throwIfNoEntry: false });
	let payload: ManagedSessionDescendantStore | undefined;
	if (initial) {
		const dev = canonicalDeviceId(initial.dev);
		if (!initial.isDirectory() || initial.isSymbolicLink() || dev !== store.subtreeRootAuthority.dev)
			throw new Error("unsafe_artifacts");
		payload = new ManagedSessionDescendantStore(
			store.subtreeRootAuthority,
			canonicalPath,
			undefined,
			store.securityPolicy,
			store.profileAgentDir,
			{ canonicalPath, dev, ino: canonicalFileId(initial.ino) },
			"read-only",
		);
	}
	try {
		const recheckScope = await inspectLegacyReceiptScope(store, signal);
		recheckScope();
		const transcript = await inventoryArtifactTranscript(store, name, sessionId, signal);
		const artifacts = payload ? await inventoryArtifactIds(payload, signal) : null;
		// The transcript may have been replaced during the directory walk, or
		// the directory changed while the transcript was being read.
		captureInventoryTranscript(store, name, sessionId);
		store.readRangeExpectedSync(name, 0, 0, descriptor);
		payload?.verifyRootSecurity();
		const after = fs.lstatSync(canonicalPath, { bigint: true, throwIfNoEntry: false });
		if (
			initial?.dev !== after?.dev ||
			initial?.ino !== after?.ino ||
			initial?.mtimeNs !== after?.mtimeNs ||
			initial?.ctimeNs !== after?.ctimeNs
		)
			throw new Error("artifact_inventory_changed");
		recheckScope();
		return { transcript, artifacts, allocation: "historical_bound_unproven" };
	} finally {
		payload?.close();
	}
}
