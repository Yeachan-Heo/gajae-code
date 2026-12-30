import * as fs from "node:fs";
import * as path from "node:path";
import * as util from "node:util";
import { GC_ARTIFACT_QUARANTINE_NAME, type ManagedGcArtifactPlan } from "./managed-gc-retirement-codec";

const namespaceNames = new Set(["artifact-generation", "artifacts-v2", "next-id", "artifact-issuance", "+0.shards"]);
type Refusal =
	| "artifact_namespace_present"
	| "artifact_namespace_check_failed"
	| "artifact_quarantine_unattributed"
	| "artifact_quarantine_retained"
	| "artifact_directory_changed";

function directoryIdentity(root: fs.BigIntStats): ManagedGcArtifactPlan["directory"] {
	if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("artifact_namespace_check_failed");
	return {
		dev: String(root.dev),
		ino: String(root.ino),
		nlink: String(root.nlink),
		size: String(root.size),
		mtimeNs: String(root.mtimeNs),
		ctimeNs: String(root.ctimeNs),
	};
}

export function captureGcArtifactPlan(transcriptPath: string, quarantineName: string): ManagedGcArtifactPlan {
	const root = fs.lstatSync(transcriptPath.slice(0, -".jsonl".length), { bigint: true, throwIfNoEntry: false });
	return { quarantineName, directory: root ? directoryIdentity(root) : null };
}

/** One sibling, one GC pass. A later miss cannot undo evidence from an earlier
 * listing, retirement check or detach snapshot. Never cache permission to delete. */
export class LegacyArtifactGcFence {
	#reason?: Refusal;
	#legacyReplay = false;
	#retirementPending = false;
	#plan?: ManagedGcArtifactPlan;

	/** The per-file sweep must not mutate the identity held by a retirement journal. */
	protectRetirementFiles(): void {
		this.#retirementPending = true;
	}

	get retirementPending(): boolean {
		return this.#retirementPending;
	}

	beginPreparedReplay(plan: ManagedGcArtifactPlan | undefined): void {
		this.protectRetirementFiles();
		this.#legacyReplay = !plan;
		this.#plan = plan;
	}

	checkDirectory(root: fs.BigIntStats): Refusal | undefined {
		if (this.#plan && !util.isDeepStrictEqual(directoryIdentity(root), this.#plan.directory))
			this.#reason ??= "artifact_directory_changed";
		return this.#reason;
	}

	/** Old prepared receipts did not persist the random detach name or payload
	 * identity. No surviving quarantine in this scope can be attributed safely.
	 * Observe names only, never follow, reopen or clean these paths. */
	observeScope(names: readonly string[]): void {
		if (
			this.#legacyReplay &&
			!this.#reason &&
			names.some(name => {
				// Managed delete and disk GC both wrote v1 prepared receipts.
				const base = name.toLowerCase().replace(/\.removing$/u, "");
				return GC_ARTIFACT_QUARANTINE_NAME.test(base) || /^\.gjc-delete-[0-9a-f]{64}-artifacts-\d+$/u.test(base);
			})
		) {
			this.#reason = "artifact_quarantine_unattributed";
		}
	}

	get reason(): Refusal | undefined {
		return this.#reason;
	}

	observe(name: string): void {
		if (namespaceNames.has(name)) this.#reason = "artifact_namespace_present";
	}

	recheck(transcriptPath: string): Refusal | undefined {
		if (this.#reason) return this.#reason;
		const directory = transcriptPath.slice(0, -".jsonl".length);
		try {
			if (this.#plan) {
				const detached = path.join(path.dirname(transcriptPath), this.#plan.quarantineName);
				if (
					fs.lstatSync(detached, { throwIfNoEntry: false }) ||
					fs.lstatSync(`${detached}.removing`, { throwIfNoEntry: false })
				) {
					this.#reason = "artifact_quarantine_retained";
					return this.#reason;
				}
			}
			const root = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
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
			this.checkDirectory(root);
		} catch {
			this.#reason = "artifact_namespace_check_failed";
		}
		return this.#reason;
	}
}
