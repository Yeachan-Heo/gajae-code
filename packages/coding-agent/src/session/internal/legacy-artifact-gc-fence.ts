import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as util from "node:util";
import { MANAGED_ARTIFACT_MAX_FILES } from "../../sdk/session-readonly/inspection";
import { GC_ARTIFACT_QUARANTINE_NAME, type ManagedGcArtifactPlan } from "./managed-gc-retirement-codec";

/** Unreadable or changing evidence can only withhold a collection. */
export function matchesRetirementPrefix(
	file: string,
	prefix: { size: number; sha256: string },
	dev: bigint,
	ino: bigint,
): boolean {
	try {
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const stat = fs.fstatSync(fd, { bigint: true });
			if (!stat.isFile() || stat.dev !== dev || stat.ino !== ino) return true;
			if (stat.size < BigInt(prefix.size)) return false;
			const hash = crypto.createHash("sha256");
			const buffer = Buffer.allocUnsafe(Math.min(65536, prefix.size));
			for (let offset = 0; offset < prefix.size; ) {
				const length = fs.readSync(fd, buffer, 0, Math.min(prefix.size - offset, buffer.length), offset);
				if (!length) return true;
				hash.update(buffer.subarray(0, length));
				offset += length;
			}
			const after = fs.lstatSync(file, { bigint: true });
			return (
				after.dev !== dev ||
				after.ino !== ino ||
				after.ctimeNs !== stat.ctimeNs ||
				hash.digest("hex") === prefix.sha256
			);
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return true;
	}
}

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

/** A missing planned root is not proof of deletion. Only walk for outstanding
 * reservations, never follow links, and refuse an incomplete inventory. */
export function inspectDisplacedGcTrees(
	sessionsRoot: string,
	reservations?: ReadonlyMap<string, string>,
	observe?: (source: string, location: string) => void,
): void {
	if (reservations?.size === 0) return;
	const preflight = !reservations;
	const pending = [sessionsRoot];
	// Reserve room for the preparing receipt and transient lock before detach.
	let remaining = MANAGED_ARTIFACT_MAX_FILES - (preflight ? 8 : 0);
	while (pending.length) {
		const current = pending.pop()!;
		const before = fs.lstatSync(current, { bigint: true });
		if (!before.isDirectory()) throw new Error("artifact_directory_changed");
		const directory = fs.opendirSync(current);
		try {
			for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
				if (--remaining < 0) throw new Error("managed_gc_journal_capacity_exceeded");
				if (!entry.isDirectory()) continue;
				const child = path.join(current, entry.name);
				const stat = fs.lstatSync(child, { bigint: true });
				if (!stat.isDirectory()) throw new Error("artifact_directory_changed");
				const source = reservations?.get(`${stat.dev}:${stat.ino}`);
				const location = path.relative(sessionsRoot, child);
				if (source && `${location}.jsonl` !== source) observe?.(source, location);
				pending.push(child);
			}
		} finally {
			directory.closeSync();
		}
		const after = fs.lstatSync(current, { bigint: true });
		if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs)
			throw new Error("artifact_directory_changed");
	}
}

/** One sibling, one GC pass. A later miss cannot undo evidence from an earlier
 * listing, retirement check or detach snapshot. Never cache permission to delete. */
export class LegacyArtifactGcFence {
	#reason?: Refusal;
	#replaying = false;
	#retirementPending = false;
	#reserved = false;
	#reservations?: ReadonlyMap<string, string>;
	#source?: string;
	#initialRoot?: string | null;

	bindInitialRoot(root: string): void {
		const stat = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
		this.#initialRoot = stat ? `${stat.dev}:${stat.ino}` : null;
	}

	bindReservations(index: ReadonlyMap<string, string>, source: string): void {
		this.#reservations = index;
		this.#source = source;
	}

	observeIdentity(dev: string, ino: string, nested = false): void {
		const source = this.#reservations?.get(`${dev}:${ino}`);
		if (source && (nested || source !== this.#source)) {
			this.reserveSibling();
			this.#reason ??= "artifact_directory_changed";
		}
	}

	reserveSibling(): void {
		this.#reserved = true;
		this.protectRetirementFiles();
	}

	get reserved(): boolean {
		return this.#reserved;
	}
	#plan?: ManagedGcArtifactPlan;
	/** Installed only after complete authenticated discovery of a missing workspace. */
	verifyHistoricalAbsence?: () => void;

	/** The per-file sweep must not mutate the identity held by a retirement journal. */
	protectRetirementFiles(): void {
		this.#retirementPending = true;
	}

	get retirementPending(): boolean {
		return this.#retirementPending;
	}

	beginPreparedReplay(plan: ManagedGcArtifactPlan | undefined): void {
		this.protectRetirementFiles();
		this.#replaying = true;
		this.#plan = plan;
	}

	checkDirectory(root: fs.BigIntStats): Refusal | undefined {
		if (this.#initialRoot !== undefined && this.#initialRoot !== `${root.dev}:${root.ino}` && !this.#replaying) {
			this.reserveSibling();
			this.#reason ??= "artifact_directory_changed";
		}
		this.observeIdentity(String(root.dev), String(root.ino));
		if (this.#plan && !util.isDeepStrictEqual(directoryIdentity(root), this.#plan.directory))
			this.#reason ??= "artifact_directory_changed";
		return this.#reason;
	}

	/** v1 omitted the random GC detach name. Managed deletion can take over
	 * either version and uses its own attempt names. Observe, never follow. */
	observeScope(names: readonly string[], transcriptPath?: string): void {
		if (!this.#replaying || this.#reason) return;
		for (const name of names) {
			const base = name.toLowerCase().replace(/\.removing$/u, "");
			const managed = /^\.gjc-delete-[0-9a-f]{64}-artifacts-\d+$/u.test(base);
			const planned = this.#plan?.directory;
			if (!managed && planned && transcriptPath && name !== path.basename(transcriptPath, ".jsonl")) {
				const other = fs.lstatSync(path.join(path.dirname(transcriptPath), name), {
					bigint: true,
					throwIfNoEntry: false,
				});
				if (other?.isDirectory() && String(other.dev) === planned.dev && String(other.ino) === planned.ino) {
					this.#reason = "artifact_quarantine_retained";
					return;
				}
			}
			if (base === this.#plan?.quarantineName) {
				this.#reason = "artifact_quarantine_retained";
				return;
			}
			if ((!this.#plan && GC_ARTIFACT_QUARANTINE_NAME.test(base)) || managed) {
				this.#reason = "artifact_quarantine_unattributed";
				return;
			}
		}
	}

	get reason(): Refusal | undefined {
		return this.#reason;
	}

	observe(name: string): void {
		if (namespaceNames.has(name)) this.#reason = "artifact_namespace_present";
	}

	/** Once the artifact phase finishes, even a marker-free sibling is unexpected. */
	recheckRemoved(transcriptPath: string): Refusal | undefined {
		return this.recheck(transcriptPath, true);
	}

	recheck(transcriptPath: string, requireAbsent = false): Refusal | undefined {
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
			if (requireAbsent) this.#reason ??= "artifact_directory_changed";
		} catch {
			this.#reason = "artifact_namespace_check_failed";
		}
		return this.#reason;
	}
}
