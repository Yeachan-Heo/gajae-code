import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import {
	canonicalDeviceId,
	canonicalFileId,
	MANAGED_ARTIFACT_MAX_FILE_BYTES,
} from "../../sdk/session-readonly/inspection";
import {
	FileSessionReader,
	SESSION_RANGE_READ_MAX_BYTES,
	type SessionStorageStat,
} from "../../sdk/session-readonly/storage";
import { findArtifactFilename } from "../artifact-filename";
import {
	assertManagedDirectoryRoot,
	type ManagedDirectoryRoot,
	type ManagedSessionReadLease,
} from "./managed-session-storage";

/** Explicit directories only. Managed sessions must supply their own owner/ACL-checked reader. */
export function bindArtifactRoot(directory: string): ManagedDirectoryRoot | null {
	const canonicalPath = path.resolve(directory);
	const stat = fs.lstatSync(canonicalPath, { bigint: true, throwIfNoEntry: false });
	if (!stat) return null;
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("unsafe_artifacts");
	return { canonicalPath, dev: canonicalDeviceId(stat.dev), ino: canonicalFileId(stat.ino) };
}

function sameGeneration(actual: SessionStorageStat, expected: SessionStorageStat): boolean {
	return (
		actual.isFile &&
		actual.nlink === 1n &&
		actual.dev === expected.dev &&
		actual.ino === expected.ino &&
		actual.size === expected.size &&
		actual.mtimeNs === expected.mtimeNs &&
		actual.ctimeNs === expected.ctimeNs
	);
}

export interface ExplicitArtifactRead extends ManagedSessionReadLease {
	readonly filename: string;
	readonly size: number;
}

/** FileSessionReader opens no-follow, validates the fd against the name and closes it on every read. */
export function openVerifiedArtifact(root: ManagedDirectoryRoot, filename: string): ExplicitArtifactRead {
	if (!filename || filename === "." || filename === ".." || /[\\/]/.test(filename))
		throw new Error("unsafe_artifacts");
	const reader = new FileSessionReader();
	const file = path.join(root.canonicalPath, filename);
	assertManagedDirectoryRoot(root);
	const expected = reader.readRangeSync(file, 0, 0).stat;
	assertManagedDirectoryRoot(root);
	if (expected.nlink !== 1n || !Number.isSafeInteger(expected.size) || expected.size < 0)
		throw new Error("source_changed");
	let closed = false;
	function chunk(start: number, length: number): Uint8Array {
		assertManagedDirectoryRoot(root);
		const snapshot = reader.readRangeSync(file, start, length);
		assertManagedDirectoryRoot(root);
		if (!sameGeneration(snapshot.stat, expected)) throw new Error("source_changed");
		if (snapshot.bytes.byteLength !== length) throw new Error("range_not_present");
		return snapshot.bytes;
	}
	return {
		filename,
		size: expected.size,
		readRange(start, length) {
			if (closed) throw new Error("closed");
			if (
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(length) ||
				start < 0 ||
				length < 0 ||
				start + length > expected.size
			)
				throw new Error("range_not_present");
			if (length > MANAGED_ARTIFACT_MAX_FILE_BYTES) throw new Error("artifact_capacity_exceeded");
			if (length <= SESSION_RANGE_READ_MAX_BYTES) return chunk(start, length);
			const result = Buffer.allocUnsafe(length);
			for (let offset = 0; offset < length; offset += SESSION_RANGE_READ_MAX_BYTES) {
				result.set(chunk(start + offset, Math.min(SESSION_RANGE_READ_MAX_BYTES, length - offset)), offset);
			}
			return result;
		},
		close() {
			if (closed) return;
			closed = true;
			chunk(0, 0);
		},
	};
}

export async function openVerifiedArtifactById(directory: string, id: string): Promise<ExplicitArtifactRead | null> {
	if (typeof id !== "string" || !/^\d+$/.test(id)) return null;
	const root = bindArtifactRoot(directory);
	if (!root) return null;
	const filename = await findArtifactFilename(await fsp.opendir(root.canonicalPath), id);
	assertManagedDirectoryRoot(root);
	return filename ? openVerifiedArtifact(root, filename) : null;
}
