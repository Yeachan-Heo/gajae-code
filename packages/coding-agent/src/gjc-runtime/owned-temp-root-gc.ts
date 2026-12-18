/**
 * GC adapters for per-process temp roots named `<prefix><owner pid>[.<scope>]-<random>`
 * (see `owned-temp-root.ts`).
 *
 * A root is removable only when its owner pid probes dead (ESRCH) and, on Linux, the root
 * carries the collector's own owner scope (same kernel boot and PID namespace): a pid from
 * another host or container sharing the temp dir is not probeable from here. Linux roots from
 * another scope, without a scope part, or seen by a collector that cannot read its own scope
 * are kept. Other platforms have no host identity: SDK snapshot and Python runner roots are kept
 * there, and only shell snapshot roots are still probed by pid (see {@link PID_ONLY_OFF_LINUX}).
 */

import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@gajae-code/utils";
import type { GcCollectResult, GcContext, GcPruneOutcome, GcRecord, GcStoreAdapter } from "./gc-runtime";
import { gcPidStatusLabel } from "./gc-runtime";
import {
	currentOwnerScope,
	OWNED_TEMP_ROOT_PREFIXES,
	type OwnedTempRootKind,
	parseOwnedTempRootOwner,
	resolveTempRoot,
} from "./owned-temp-root";

/**
 * Kinds still reclaimed by pid alone off Linux, where roots carry no host identity. Shell
 * snapshot roots kept that pre-existing behavior; SDK snapshot and Python runner roots fail
 * closed there, because a same-UID host sharing the temp directory can own a live one whose
 * pid simply does not exist on the collector's host.
 */
const PID_ONLY_OFF_LINUX: ReadonlySet<OwnedTempRootKind> = new Set(["shell_snapshots"]);

/** Bound the scan so a pathological temp directory cannot stall `gjc gc`. */
const MAX_ENTRIES = 50_000;

/** Pre-mirror-root fixed directory that held legacy pi extension copies (`<tmp>/gjc-legacy-pi-file`). */
const LEGACY_PI_BASE_MIRROR_DIR = "gjc-legacy-pi-file";

function ownedByCurrentUser(stat: Stats): boolean {
	return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

type Classified = Pick<GcRecord, "status" | "stale" | "reason" | "pid" | "pid_status">;

/** `null` when the root no longer exists. */
async function classify(
	kind: OwnedTempRootKind,
	dir: string,
	ctx: GcContext,
	platform: NodeJS.Platform = process.platform,
): Promise<Classified | null> {
	let stat: Stats;
	try {
		stat = await fs.lstat(dir);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	if (!stat.isDirectory()) {
		return { status: "not_directory", stale: false, reason: "Not a real directory (symlink or file)" };
	}
	if (!ownedByCurrentUser(stat)) {
		return { status: "foreign_owner", stale: false, reason: "Owned by another user" };
	}
	const owner = parseOwnedTempRootOwner(kind, path.basename(dir));
	if (owner === undefined) {
		return {
			status: "unowned",
			stale: false,
			pid_status: "none",
			reason: "Created before temp roots recorded their owner; no owner to prove dead",
		};
	}

	if (platform === "linux") {
		const collectorScope = currentOwnerScope();
		if (collectorScope === undefined) {
			return {
				status: "unowned",
				stale: false,
				pid_status: "none",
				reason: "Cannot determine this host's owner scope; keeping the root",
			};
		}
		if (owner.scope === undefined) {
			return {
				status: "unowned",
				stale: false,
				pid_status: "none",
				reason: "Created before temp roots recorded their host and PID namespace; no owner scope to verify",
			};
		}
		if (owner.scope !== collectorScope) {
			return {
				status: "foreign_scope",
				stale: false,
				pid_status: "none",
				reason: "Owned by a process on another host or in another PID namespace",
			};
		}
	} else if (!PID_ONLY_OFF_LINUX.has(kind)) {
		return {
			status: "unowned",
			stale: false,
			pid_status: "none",
			reason: "No host identity on this platform; another host sharing the temp directory may own it",
		};
	}

	const probe = ctx.probe(owner.pid);
	const pidStatus = gcPidStatusLabel(probe);
	if (probe.status === "dead") {
		return { status: "dead", stale: true, pid: owner.pid, pid_status: pidStatus, reason: "Owner process is gone" };
	}
	return {
		status: pidStatus,
		stale: false,
		pid: owner.pid,
		pid_status: pidStatus,
		reason: "Owner process may still use it",
	};
}

/** Classify the fixed pre-upgrade mirror directory without following links or claiming foreign trees. */
async function classifyLegacyPiBaseMirror(dir: string): Promise<Classified | null> {
	let stat: Stats;
	try {
		stat = await fs.lstat(dir);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		return { status: "not_directory", stale: false, reason: "Not a real directory (symlink or file)" };
	}
	if (!ownedByCurrentUser(stat)) {
		return { status: "foreign_owner", stale: false, reason: "Owned by another user" };
	}
	return {
		status: "legacy_base",
		stale: false,
		pid_status: "none",
		reason:
			"Pre-mirror-root legacy extension mirror directory; report-only because an older process may still use it",
	};
}

/** `platform` selects the temp-root precedence; it defaults to the host and is injectable for tests. */
export function createOwnedTempRootGcAdapter(
	kind: OwnedTempRootKind,
	platform: NodeJS.Platform = process.platform,
): GcStoreAdapter {
	const prefix = OWNED_TEMP_ROOT_PREFIXES[kind];
	return {
		store: kind,
		async collect(ctx: GcContext): Promise<GcCollectResult> {
			const records: GcRecord[] = [];
			const result: GcCollectResult = { records, errors: [] };
			const root = resolveTempRoot(ctx.env, platform);

			let names: string[];
			try {
				names = (await fs.readdir(root)).filter(name => name.startsWith(prefix));
			} catch (error) {
				if (!isEnoent(error)) result.errors.push({ store: kind, scope: root, message: String(error) });
				return result;
			}
			if (names.length > MAX_ENTRIES) {
				result.warnings = [{ store: kind, scope: root, message: `Scan truncated at ${MAX_ENTRIES} entries` }];
			}

			for (const name of names.slice(0, MAX_ENTRIES)) {
				const dir = path.join(root, name);
				try {
					const classified = await classify(kind, dir, ctx, platform);
					if (!classified) continue;
					records.push({
						store: kind,
						id: name,
						path: dir,
						...classified,
						removable: classified.stale,
						action: classified.stale ? "would_remove" : "none",
					});
				} catch (error) {
					result.errors.push({ store: kind, scope: dir, message: String(error) });
				}
			}
			if (kind === "legacy_pi_mirrors") {
				const legacyDir = path.join(root, LEGACY_PI_BASE_MIRROR_DIR);
				try {
					const classified = await classifyLegacyPiBaseMirror(legacyDir);
					if (classified) {
						records.push({
							store: kind,
							id: LEGACY_PI_BASE_MIRROR_DIR,
							path: legacyDir,
							...classified,
							removable: classified.stale,
							action: classified.stale ? "would_remove" : "none",
						});
					}
				} catch (error) {
					result.errors.push({ store: kind, scope: legacyDir, message: String(error) });
				}
			}
			return result;
		},
		async prune(record: GcRecord, ctx: GcContext): Promise<GcPruneOutcome> {
			const dir = record.path;
			if (!dir) return { removed: false, error: "Missing temp root path" };

			if (kind === "legacy_pi_mirrors" && record.id === LEGACY_PI_BASE_MIRROR_DIR) {
				const legacyDir = path.join(resolveTempRoot(ctx.env, platform), LEGACY_PI_BASE_MIRROR_DIR);
				let classified: Classified | null;
				try {
					classified = await classifyLegacyPiBaseMirror(legacyDir);
				} catch (error) {
					return { removed: false, error: String(error) };
				}
				if (!classified) return { removed: false, skipped: "Legacy mirror disappeared" };
				if (!classified.stale) {
					return {
						removed: false,
						skipped: "Legacy mirror is report-only; remove it manually after older processes exit",
					};
				}
				try {
					// lstat re-validated above; recursive rm unlinks symlink children without traversing them.
					await fs.rm(legacyDir, { recursive: true, force: true });
					return { removed: true };
				} catch (error) {
					return { removed: false, error: String(error) };
				}
			}

			// Re-validate immediately before removing: the pid may have been reused,
			// or the path replaced, between collect and prune.
			let classified: Classified | null;
			try {
				classified = await classify(kind, dir, ctx, platform);
			} catch (error) {
				return { removed: false, error: String(error) };
			}
			if (!classified) return { removed: false, skipped: "Temp root disappeared" };
			if (!classified.stale) {
				return { removed: false, skipped: `Temp root no longer eligible (${classified.status})` };
			}

			try {
				await fs.rm(dir, { recursive: true, force: true });
				return { removed: true };
			} catch (error) {
				return { removed: false, error: String(error) };
			}
		},
	};
}
