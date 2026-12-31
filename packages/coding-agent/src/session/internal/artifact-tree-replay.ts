import { createHash } from "node:crypto";
import type { NativeDirectoryTreeSnapshot } from "@gajae-code/natives";

type ManagedArtifactTreeEntry = NativeDirectoryTreeSnapshot["entries"][number];

function artifactTreeQuarantineName(entry: ManagedArtifactTreeEntry): string {
	const material = Buffer.concat([
		Buffer.from(entry.relativePath),
		Buffer.from([0]),
		Buffer.from(entry.quarantineDev ?? entry.dev),
		Buffer.from([0]),
		Buffer.from(entry.ino),
	]);
	return `.pi-tree-detached-${createHash("sha256").update(material).digest("hex")}`;
}

function artifactTreeReplayPathCompatible(
	observedPath: string,
	expectedPath: string,
	expectedByPath: ReadonlyMap<string, ManagedArtifactTreeEntry>,
): boolean {
	if (expectedPath === "") return observedPath === "";
	const observedParts = observedPath.split("/");
	const expectedParts = expectedPath.split("/");
	if (observedParts.length !== expectedParts.length) return false;
	for (let index = 0; index < expectedParts.length; index += 1) {
		const logicalPath = expectedParts.slice(0, index + 1).join("/");
		const logicalEntry = expectedByPath.get(logicalPath);
		if (!logicalEntry) return false;
		const observedPart = observedParts[index];
		if (observedPart !== expectedParts[index] && observedPart !== artifactTreeQuarantineName(logicalEntry))
			return false;
	}
	return true;
}

export function artifactTreeReplayCompatible(
	observed: NativeDirectoryTreeSnapshot,
	expected: NativeDirectoryTreeSnapshot,
): boolean {
	if (observed.rootDev !== expected.rootDev || observed.rootIno !== expected.rootIno) return false;
	const emptyDigest = createHash("sha256").update("").digest("hex");
	const expectedByIdentity = new Map(
		expected.entries.map(entry => [JSON.stringify([entry.kind, entry.dev, entry.ino]), entry] as const),
	);
	const expectedByPath = new Map(expected.entries.map(entry => [entry.relativePath, entry] as const));
	const seen = new Set<string>();
	let rootObserved = false;
	const compatible = observed.entries.every(entry => {
		const key = JSON.stringify([entry.kind, entry.dev, entry.ino]);
		if (seen.has(key)) return false;
		seen.add(key);
		const original = expectedByIdentity.get(key);
		if (!original || !artifactTreeReplayPathCompatible(entry.relativePath, original.relativePath, expectedByPath))
			return false;
		if (entry.relativePath === "" && entry.kind === "directory") rootObserved = true;
		if (entry.kind === "directory") return true;
		return (
			(entry.size === original.size && entry.mtimeNs === original.mtimeNs && entry.sha256 === original.sha256) ||
			(entry.size === "0" && entry.sha256 === emptyDigest)
		);
	});
	return compatible && rootObserved;
}

/**
 * True when a retained artifact namespace holds no payload: every entry is a
 * directory or a zero-length file. Native POSIX exact tree removal scrubs file
 * payloads but keeps the authorized namespace, so this is its completion proof.
 */
export function artifactTreePayloadAbsent(snapshot: NativeDirectoryTreeSnapshot): boolean {
	const emptyDigest = createHash("sha256").update("").digest("hex");
	return snapshot.entries.every(
		entry =>
			entry.kind === "directory" || (entry.kind === "file" && entry.size === "0" && entry.sha256 === emptyDigest),
	);
}
