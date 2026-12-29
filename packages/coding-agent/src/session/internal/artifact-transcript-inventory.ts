import * as crypto from "node:crypto";
import * as timers from "node:timers/promises";
import { isRecord } from "@gajae-code/utils";
import {
	isCurrentSessionHeaderVersion,
	isEntryPatchRecord,
	isHeaderPatchRecord,
	isSessionTranscriptFileName,
	type StoredSessionRecord,
} from "../../sdk/session-readonly/format";
import type { ManagedFileSnapshot } from "../../sdk/session-readonly/inspection";
import { parseFilesystemScope } from "../session-confinement";
import type { FileEntry } from "../session-manager";
import { createBoundedLineChunkConsumer, decodeBoundedJsonLine, hasStrictSessionSchema } from "./bounded-transcript";
import type { ManagedSessionDescendantStore } from "./managed-session-storage";

const CHUNK_BYTES = 64 * 1024;
const REFERENCE_KEYS = new Set(["artifactId", "artifactIds", "artifactRef", "artifactRefs"]);

export interface ArtifactTranscriptInventory {
	recordCount: number;
	/** Mentions, including repeated references. Not a count of allocated IDs. */
	mentionCount: number;
	highestMentionedId: number | null;
}

function observeId(value: string | number, inventory: ArtifactTranscriptInventory): void {
	const id = Number(value);
	if (!Number.isSafeInteger(id) || id < 0) throw new Error("invalid_artifact_id");
	inventory.mentionCount++;
	inventory.highestMentionedId = Math.max(inventory.highestMentionedId ?? -1, id);
}

function observeReferences(value: unknown, inventory: ArtifactTranscriptInventory, depth = 0, reference = false): void {
	if (depth > 128) throw new Error("artifact_transcript_depth_exceeded");
	if (Array.isArray(value)) {
		for (const child of value) observeReferences(child, inventory, depth + 1, reference);
	} else if (isRecord(value)) {
		for (const key of Object.keys(value))
			observeReferences(value[key], inventory, depth + 1, REFERENCE_KEYS.has(key));
	} else if (typeof value === "string") {
		if (reference && /^\d+$/.test(value)) observeId(value, inventory);
		// Include text-only output receipts, without treating their contents as authority.
		for (const match of value.matchAll(/\bartifact:\/\/(\d+)\b/gi)) observeId(match[1], inventory);
	} else if (reference && typeof value === "number") {
		observeId(value, inventory);
	}
}

function validRecord(record: Record<string, unknown>, first: boolean, sessionId: string): boolean {
	if (first) {
		return (
			record.type === "session" &&
			record.id === sessionId &&
			(record.filesystemScope === undefined || parseFilesystemScope(record.filesystemScope) !== undefined) &&
			isCurrentSessionHeaderVersion(record) &&
			hasStrictSessionSchema([record as unknown as FileEntry])
		);
	}
	if (record.type === "session") return false;
	if (record.type === "header_patch") return isHeaderPatchRecord(record as unknown as StoredSessionRecord);
	if (record.type === "entry_patch") return isEntryPatchRecord(record as unknown as StoredSessionRecord);
	return hasStrictSessionSchema([record as unknown as FileEntry]);
}

export function captureInventoryTranscript(store: ManagedSessionDescendantStore, name: string, sessionId: string) {
	if (
		typeof sessionId !== "string" ||
		!sessionId ||
		typeof name !== "string" ||
		!name.isWellFormed() ||
		!isSessionTranscriptFileName(name) ||
		/[\\/:\0]/.test(name)
	)
		throw new Error("invalid_artifact_transcript");
	const descriptor = store.captureArtifactDescriptor(name);
	if (descriptor?.nlink !== 1n || !Number.isSafeInteger(descriptor.size) || descriptor.size <= 0)
		throw new Error("invalid_artifact_transcript");
	return descriptor;
}

/**
 * Offline, with writers and GC stopped. Inspect raw records (including inactive branches
 * and superseded patches) in one authorized current-format managed transcript. Mentions
 * can come from untrusted prose. Neither their presence nor their absence proves issuance,
 * historical completeness, patch applicability, or a safe seed for a new counter.
 */
export async function inventoryArtifactTranscript(
	store: ManagedSessionDescendantStore,
	name: string,
	sessionId: string,
	signal?: AbortSignal,
): Promise<ArtifactTranscriptInventory> {
	const inventory: ArtifactTranscriptInventory = { recordCount: 0, mentionCount: 0, highestMentionedId: null };
	await scanTranscript(store, name, sessionId, { inventory, signal });
	return inventory;
}

/** Hash the exact validated records, not a second open or re-serialized JSON. */
export async function fingerprintArtifactTranscript(
	store: ManagedSessionDescendantStore,
	name: string,
	sessionId: string,
): Promise<ManagedFileSnapshot["identity"]> {
	const hash = crypto.createHash("sha256");
	const { dev, ino, size, mtimeNs, ctimeNs } = await scanTranscript(store, name, sessionId, { hash });
	return { dev, ino, nlink: 1n, size, mtimeNs, ctimeNs, sha256: hash.digest("hex") };
}

async function scanTranscript(
	store: ManagedSessionDescendantStore,
	name: string,
	sessionId: string,
	options: { inventory: ArtifactTranscriptInventory; signal?: AbortSignal } | { hash: crypto.Hash },
) {
	const signal = "inventory" in options ? options.signal : undefined;
	signal?.throwIfAborted();
	const descriptor = captureInventoryTranscript(store, name, sessionId);
	const consumer = createBoundedLineChunkConsumer((start, line) => {
		let record: unknown;
		try {
			record = JSON.parse(decodeBoundedJsonLine(line));
		} catch {
			throw new Error("invalid_artifact_transcript");
		}
		if (!isRecord(record) || !validRecord(record, start === 0, sessionId))
			throw new Error("invalid_artifact_transcript");
		if ("inventory" in options) {
			observeReferences(record, options.inventory);
			options.inventory.recordCount++;
		}
		return undefined;
	});
	for (let offset = 0; offset < descriptor.size; offset += CHUNK_BYTES) {
		if (offset > 0) {
			await timers.setImmediate();
			signal?.throwIfAborted();
			store.verifyRootSecurity();
		}
		const length = Math.min(CHUNK_BYTES, descriptor.size - offset);
		const { bytes } = store.readRangeExpectedSync(name, offset, length, descriptor);
		if (bytes.byteLength !== length) throw new Error("artifact_transcript_short_read");
		if ("hash" in options) options.hash.update(bytes);
		const failure = consumer.consume(Buffer.from(bytes.buffer, bytes.byteOffset, length), offset);
		if (failure) throw new Error(`artifact_transcript_${failure}`);
	}
	const failure = consumer.finish();
	if (failure) throw new Error(`artifact_transcript_${failure}`);
	// Recheck owner/ACL as well as the exact generation, including for a one-chunk file.
	if (!store.captureArtifactDescriptor(name)) throw new Error("artifact_transcript_missing");
	store.readRangeExpectedSync(name, 0, 0, descriptor);
	signal?.throwIfAborted();
	return descriptor;
}
