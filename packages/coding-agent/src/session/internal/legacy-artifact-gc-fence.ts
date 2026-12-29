import * as fs from "node:fs";
import * as path from "node:path";

const namespaceNames = new Set([
	"artifact-generation",
	"artifacts-v2",
	"next-id",
	"artifact-issuance",
	"+0.shards",
	"artifact-checkpoint",
	"artifact-binding",
	"artifact-work",
]);

/** Denial evidence for legacy GC and migration, never proof of a valid namespace. */
export function isArtifactNamespaceMarker(name: string): boolean {
	return namespaceNames.has(name);
}

type Refusal = "artifact_namespace_present" | "artifact_namespace_check_failed";

/** One sibling, one GC pass. A later miss cannot undo evidence from an earlier
 * listing, retirement check or detach snapshot. Never cache permission to delete. */
export class LegacyArtifactGcFence {
	#reason?: Refusal;

	get reason(): Refusal | undefined {
		return this.#reason;
	}

	observe(name: string): void {
		if (isArtifactNamespaceMarker(name)) this.#reason = "artifact_namespace_present";
	}

	recheck(transcriptPath: string): Refusal | undefined {
		if (this.#reason) return this.#reason;
		const directory = transcriptPath.slice(0, -".jsonl".length);
		try {
			const root = fs.lstatSync(directory, { throwIfNoEntry: false });
			if (!root) return undefined;
			if (!root.isDirectory() || root.isSymbolicLink()) {
				this.#reason = "artifact_namespace_check_failed";
				return this.#reason;
			}
			// A dangling link or incomplete issuance is enough. Never open a marker.
			for (const name of namespaceNames) {
				if (fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false })) {
					this.#reason = "artifact_namespace_present";
					break;
				}
			}
		} catch {
			this.#reason = "artifact_namespace_check_failed";
		}
		return this.#reason;
	}
}
