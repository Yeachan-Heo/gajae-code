import type { Dir } from "node:fs";

/** Lookup preserves the spelling of the ID; only allocation interprets it as a number. */
export function artifactFileId(file: string): string | undefined {
	return file.endsWith(".meta.json") ? undefined : /^(\d+)\./.exec(file)?.[1];
}

/** A match in any earlier authorized root also makes the next match ambiguous. */
export async function findArtifactFilename(
	directory: Dir,
	id: string,
	authorizedRoots?: { alreadyFound: boolean },
): Promise<string | undefined> {
	let filename: string | undefined;
	for await (const { name } of directory) {
		if (artifactFileId(name) !== id) continue;
		if (filename || authorizedRoots?.alreadyFound) {
			throw new Error(`artifact://${id} ambiguous id${authorizedRoots ? " in authorized artifacts" : ""}`);
		}
		filename = name;
	}
	return filename;
}
