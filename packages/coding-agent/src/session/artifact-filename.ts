import type { Dir } from "node:fs";

/** Direct names that rule out legacy GC. Their presence never grants namespace authority. */
export const ARTIFACT_NAMESPACE_FENCES = Object.freeze([
	"artifact-generation",
	"artifacts-v2",
	"next-id",
	"artifact-issuance",
	"+0.shards",
]);

/** Lookup preserves the spelling of the ID; only allocation interprets it as a number. */
export function artifactFileId(file: string): string | undefined {
	return file.endsWith(".meta.json") ? undefined : /^(\d+)\./.exec(file)?.[1];
}

/** Allocation accepts legacy spellings; offline inventory additionally checks canonical spelling. */
export function observedArtifactId(file: string): number {
	const match = artifactFileId(file) ?? /^\.artifact-id-(\d+)$/.exec(file)?.[1];
	if (!match) return -1;
	const id = Number(match);
	if (!Number.isSafeInteger(id)) throw new Error("artifact_id_out_of_range");
	return id;
}

/** A match in any earlier authorized root also makes the next match ambiguous. */
export async function findArtifactFilename(
	directory: Dir | readonly string[],
	id: string,
	authorizedRoots?: { alreadyFound: boolean },
): Promise<string | undefined> {
	let filename: string | undefined;
	for await (const entry of directory) {
		const name = typeof entry === "string" ? entry : entry.name;
		if (artifactFileId(name) !== id) continue;
		if (filename || authorizedRoots?.alreadyFound) {
			throw new Error(`artifact://${id} ambiguous id${authorizedRoots ? " in authorized artifacts" : ""}`);
		}
		filename = name;
	}
	return filename;
}
