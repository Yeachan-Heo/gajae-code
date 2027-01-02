import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as util from "node:util";
import { canonicalDeviceId, canonicalFileId, MANAGED_ARTIFACT_MAX_FILES } from "../../sdk/session-readonly/inspection";
import { GC_ARTIFACT_QUARANTINE_NAME, type ManagedGcArtifactPlan } from "./managed-gc-retirement-codec";

/** Shared across discovery, retirement and per-file sweep. Unverifiable
 * aliases can only withhold collection, never authorize a deletion. */
export class RetirementPrefixBudget {
	#remaining = 256 * 1024 * 1024;
	#checks = MANAGED_ARTIFACT_MAX_FILES;
	readonly #cache = new Map<string, boolean>();
	matches(file: string, prefix: { size: number; sha256: string }, dev: bigint, ino: bigint): boolean {
		if (this.#checks-- <= 0 || prefix.size > 64 * 1024 * 1024) return true;
		try {
			const stat = fs.lstatSync(file, { bigint: true });
			if (!stat.isFile() || stat.dev !== dev || stat.ino !== ino) return true;
			const key = `${dev}:${ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}:${prefix.size}:${prefix.sha256}`;
			const cached = this.#cache.get(key);
			if (cached !== undefined) return cached;
			if (prefix.size > this.#remaining) return true;
			this.#remaining -= prefix.size;
			const matched = matchesRetirementPrefix(file, prefix, dev, ino, stat.ctimeNs);
			this.#cache.set(key, matched);
			return matched;
		} catch {
			return true;
		}
	}
}

function matchesRetirementPrefix(
	file: string,
	prefix: { size: number; sha256: string },
	dev: bigint,
	ino: bigint,
	ctimeNs: bigint,
): boolean {
	try {
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const stat = fs.fstatSync(fd, { bigint: true });
			if (!stat.isFile() || stat.dev !== dev || stat.ino !== ino || stat.ctimeNs !== ctimeNs) return true;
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

export function isArtifactSweepResidue(name: string): boolean {
	return (
		name.startsWith(".gjc-artifact-sweep-") ||
		name.startsWith(".gjc-sweep-empty-") ||
		name.startsWith(".gjc-exact-unlink-placeholder-")
	);
}

type Refusal =
	| "artifact_namespace_present"
	| "artifact_namespace_check_failed"
	| "artifact_quarantine_unattributed"
	| "artifact_quarantine_retained"
	| "artifact_directory_changed";

// A reservation can only withhold deletion. On Windows a volume serial
// can change, so a file ID collision across volumes must also withhold.
// Positive removal authority always requires the full directory identity.
export function gcReservationKey(dev: string | bigint, ino: string | bigint): string {
	return `${process.platform === "win32" ? "win" : canonicalDeviceId(BigInt(dev))}:${canonicalFileId(BigInt(ino))}`;
}
function directoryIdentity(root: fs.BigIntStats): NonNullable<ManagedGcArtifactPlan["directory"]> {
	if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("artifact_namespace_check_failed");
	return {
		dev: String(canonicalDeviceId(root.dev)),
		ino: String(canonicalFileId(root.ino)),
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
	const checked = new Map<string, fs.BigIntStats>();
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
				const source = reservations?.get(gcReservationKey(stat.dev, stat.ino));
				const location = path.relative(sessionsRoot, child);
				if (source && `${location}.jsonl` !== source) observe?.(source, location);
				pending.push(child);
			}
		} finally {
			directory.closeSync();
		}
		checked.set(current, before);
	}
	// A cross-directory rename may have entered an already visited subtree.
	for (const [current, before] of checked) {
		const after = fs.lstatSync(current, { bigint: true });
		if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs)
			throw new Error("artifact_directory_changed");
	}
}

/** One sibling, one GC pass. A later miss cannot undo evidence from an earlier
 * listing, retirement check or detach snapshot. Never cache permission to delete. */
export class LegacyArtifactGcFence {
	#reason?: Refusal;
	#removed?: { transcript: string; directory: NonNullable<ManagedGcArtifactPlan["directory"]> };
	#capacity?: { checked: boolean; failure?: Error };

	shareCapacity(state: { checked: boolean; failure?: Error }): void {
		this.#capacity = state;
	}

	preflight(sessionsRoot: string): void {
		this.#capacity ??= { checked: false };
		const state = this.#capacity;
		if (state.failure) throw state.failure;
		if (state.checked) return;
		try {
			inspectDisplacedGcTrees(sessionsRoot);
			state.checked = true;
		} catch (error) {
			state.failure = error instanceof Error ? error : new Error("artifact_namespace_check_failed");
			throw state.failure;
		}
	}

	/** Only a successful native exact removal can prove absence without a replay scan. */
	recordRemoval(transcript: string, root: fs.BigIntStats): void {
		const directory = directoryIdentity(root);
		if (
			(this.#plan?.directory && util.isDeepStrictEqual(directory, this.#plan.directory)) ||
			(!this.#plan &&
				this.#initialRoot !== undefined &&
				this.#initialRoot !== null &&
				this.#initialRoot === `${directory.dev}:${directory.ino}`)
		)
			this.#removed = { transcript, directory };
	}

	removedPlan(transcript: string, directory: ManagedGcArtifactPlan["directory"]): boolean {
		return this.#removed?.transcript === transcript && util.isDeepStrictEqual(this.#removed.directory, directory);
	}
	#replaying = false;
	#artifactsRemoved = false;
	#retirementPending = false;
	#reserved = false;
	#reservations?: ReadonlyMap<string, string>;
	#source?: string;
	#initialRoot?: string | null;
	#rootChange?: bigint;

	sweepGeneration(directory: string): bigint {
		return fs.lstatSync(path.dirname(directory), { bigint: true }).ctimeNs;
	}

	refreshAfterSweep(directory: string, generation: bigint): void {
		try {
			const current = fs.lstatSync(directory, { bigint: true });
			// Unlink changes the sibling itself, never its parent. A round trip
			// through another scope changes both even when dev:ino is unchanged.
			if (
				this.#initialRoot === `${canonicalDeviceId(current.dev)}:${canonicalFileId(current.ino)}` &&
				generation === this.sweepGeneration(directory)
			)
				this.#rootChange = current.ctimeNs;
			else this.reserveSibling();
		} catch {
			this.reserveSibling();
		}
	}
	#children?: Map<string, { path: string; ctimeNs: bigint }>;

	pinDescendant(child: string, stat: fs.BigIntStats): void {
		this.#children ??= new Map();
		const children = this.#children;
		if (!stat.isDirectory() || children.size >= MANAGED_ARTIFACT_MAX_FILES) this.reserveSibling();
		else
			children.set(`${canonicalDeviceId(stat.dev)}:${canonicalFileId(stat.ino)}`, {
				path: child,
				ctimeNs: stat.ctimeNs,
			});
	}

	observeNestedDirectory(
		root: string,
		entry: { relativePath: string; dev: string; ino: string; ctimeNs: string },
	): void {
		this.observeIdentity(entry.dev, entry.ino, true);
		if (this.#initialRoot === undefined) return;
		const initial = this.#children?.get(`${entry.dev}:${entry.ino}`);
		if (
			!initial ||
			initial.path !== path.join(root, entry.relativePath) ||
			initial.ctimeNs.toString() !== entry.ctimeNs
		) {
			this.reserveSibling();
			this.#reason ??= "artifact_directory_changed";
		}
	}

	verifyDescendants(): void {
		if (!this.#children) return;
		for (const [identity, child] of this.#children) {
			try {
				const stat = fs.lstatSync(child.path, { bigint: true });
				if (
					stat.isDirectory() &&
					`${canonicalDeviceId(stat.dev)}:${canonicalFileId(stat.ino)}` === identity &&
					stat.ctimeNs === child.ctimeNs
				)
					continue;
			} catch {
				/* A missing subtree cannot authorize recursive deletion. */
			}
			this.reserveSibling();
			return;
		}
	}

	#transcript?: fs.Stats;
	bindTranscript(stat: fs.Stats): void {
		this.#transcript = stat;
	}
	verifyTranscript(pathname: string): void {
		const initial = this.#transcript;
		if (!initial) return;
		try {
			const current = fs.lstatSync(pathname);
			if (
				current.isFile() &&
				current.dev === initial.dev &&
				current.ino === initial.ino &&
				current.size === initial.size &&
				current.mtimeMs === initial.mtimeMs &&
				current.ctimeMs === initial.ctimeMs
			)
				return;
		} catch {
			/* Unverifiable discovery evidence cannot authorize removal. */
		}
		this.reserveSibling();
	}

	capturePlan(transcript: string, quarantineName: string): ManagedGcArtifactPlan {
		const plan = captureGcArtifactPlan(transcript, quarantineName);
		const root = plan.directory;
		if (
			this.#initialRoot !== undefined &&
			(this.#initialRoot !== (root ? `${root.dev}:${root.ino}` : null) ||
				this.#rootChange?.toString() !== root?.ctimeNs)
		) {
			this.reserveSibling();
			throw new Error("artifact_directory_changed");
		}
		return plan;
	}

	bindInitialRoot(root: string): void {
		const stat = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
		this.#initialRoot = stat ? `${canonicalDeviceId(stat.dev)}:${canonicalFileId(stat.ino)}` : null;
		this.#rootChange = stat?.ctimeNs;
	}

	bindReservations(index: ReadonlyMap<string, string>, source: string): void {
		this.#reservations = index;
		this.#source = source;
	}

	observeIdentity(dev: string, ino: string, nested = false): void {
		const source = this.#reservations?.get(gcReservationKey(dev, ino));
		if (
			(source && (nested || source !== this.#source)) ||
			(nested && this.#initialRoot !== undefined && !this.#children?.has(`${dev}:${ino}`))
		) {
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

	beginPreparedReplay(plan: ManagedGcArtifactPlan | undefined, artifactsRemoved = false): void {
		this.protectRetirementFiles();
		this.#replaying = true;
		this.#plan = plan;
		this.#artifactsRemoved = artifactsRemoved;
	}

	checkDirectory(root: fs.BigIntStats): Refusal | undefined {
		if (
			this.#initialRoot !== undefined &&
			(this.#initialRoot !== `${canonicalDeviceId(root.dev)}:${canonicalFileId(root.ino)}` ||
				(this.#rootChange !== root.ctimeNs && this.#reason !== "artifact_namespace_present")) &&
			!this.#plan
		) {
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
			// Once this invocation proved exact removal, a new directory can reuse
			// its inode. The reserved quarantine name still blocks independently.
			if (
				!managed &&
				planned &&
				transcriptPath &&
				!this.#artifactsRemoved &&
				!this.removedPlan(transcriptPath, planned) &&
				name !== path.basename(transcriptPath, ".jsonl")
			) {
				const other = fs.lstatSync(path.join(path.dirname(transcriptPath), name), {
					bigint: true,
					throwIfNoEntry: false,
				});
				if (
					other?.isDirectory() &&
					gcReservationKey(other.dev, other.ino) === gcReservationKey(planned.dev, planned.ino)
				) {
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
		if (isArtifactNamespaceMarker(name)) this.#reason = "artifact_namespace_present";
		if (isArtifactSweepResidue(name)) this.#reason ??= "artifact_quarantine_retained";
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
			if (!root) {
				if (this.#initialRoot !== undefined && this.#initialRoot !== null) {
					const planned = this.#plan?.directory;
					const removed = this.#removed;
					const proven = planned
						? this.removedPlan(transcriptPath, planned)
						: removed?.transcript === transcriptPath &&
							`${removed.directory.dev}:${removed.directory.ino}` === this.#initialRoot;
					if (!proven) {
						this.#reason ??= "artifact_directory_changed";
						return this.#reason;
					}
				}
				return undefined;
			}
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
