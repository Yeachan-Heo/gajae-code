import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getLocalRootsDir, isEnoent } from "@gajae-code/utils";
import { withFileLock } from "../config/file-lock";
import type { GcCollectResult, GcContext, GcError, GcRecord, GcStoreAdapter } from "../gjc-runtime/gc-runtime";
import { managedLocalRootUseLockPath } from "./local-protocol";

/**
 * GC for `local://` session roots.
 *
 * `resolveLocalRoot` gives every session its own persistent agent-state
 * `local/<session-id>` directory, and the first `local://` resolution seeds it
 * with a migration marker. Marker-only roots are collectible after the grace
 * period; roots with user data are preserved for session reuse.
 *
 * Only marker-only directories are eligible, and only after a grace period.
 * That keeps the rule provably safe without needing a session-liveness oracle:
 * a directory holding real content is never touched, and a session that just
 * started is still inside its grace window.
 */

const LEGACY_MIGRATION_MARKER = ".gjc-local-legacy-migrated-v1";

/** Directories younger than this are left alone so a live session is never raced. */
const GRACE_MS = 24 * 60 * 60 * 1000;

/** Bound the scan so a pathological directory cannot stall `gjc gc`. */
const MAX_ENTRIES = 20_000;

/** A root is prunable only when the marker is the single thing inside it. */
async function classify(
	dir: string,
	now: number,
): Promise<{ status: string; stale: boolean; reason: string; identity?: { dev: number; ino: number } } | null> {
	let dirStat: Awaited<ReturnType<typeof fs.lstat>>;
	try {
		dirStat = await fs.lstat(dir);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
	if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
		return { status: "not_directory", stale: false, reason: "Not a real directory (symlink or file)" };
	}

	let entries: string[];
	try {
		entries = await fs.readdir(dir);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}

	const extra = entries.filter(name => name !== LEGACY_MIGRATION_MARKER);
	if (extra.length > 0)
		return {
			status: "in_use",
			stale: false,
			reason: `Holds ${extra.length} entr${extra.length === 1 ? "y" : "ies"} beyond the marker`,
			identity: { dev: dirStat.dev, ino: dirStat.ino },
		};

	const stat = await fs.stat(dir);
	if (now - stat.mtimeMs < GRACE_MS)
		return {
			status: "recent",
			stale: false,
			reason: "Inside the grace window",
			identity: { dev: dirStat.dev, ino: dirStat.ino },
		};
	return {
		status: "marker_only",
		stale: true,
		reason: "Only the migration marker, past the grace window",
		identity: { dev: dirStat.dev, ino: dirStat.ino },
	};
}

export const localRootsGcAdapter: GcStoreAdapter = {
	store: "local_roots",
	async collect(ctx: GcContext): Promise<GcCollectResult> {
		const records: GcRecord[] = [];
		const errors: GcError[] = [];
		const parent = getLocalRootsDir(ctx.agentDir);
		const now = Date.now();

		let dirents: string[];
		try {
			dirents = await fs.readdir(parent);
		} catch (error) {
			if (isEnoent(error)) return { records, errors };
			errors.push({ store: "local_roots", scope: parent, message: (error as Error).message });
			return { records, errors };
		}

		for (const name of dirents.slice(0, MAX_ENTRIES)) {
			if (name.startsWith(".gjc-local-migration-")) continue;
			const dir = path.join(parent, name);
			try {
				const classified = await classify(dir, now);
				if (!classified) continue;
				records.push({
					store: "local_roots",
					id: name,
					path: dir,
					status: classified.status,
					stale: classified.stale,
					removable: classified.stale,
					action: classified.stale ? "would_remove" : "none",
					reason: classified.reason,
				});
			} catch (error) {
				errors.push({ store: "local_roots", scope: dir, message: (error as Error).message });
			}
		}

		if (dirents.length > MAX_ENTRIES) {
			errors.push({
				store: "local_roots",
				scope: parent,
				message: `Scan truncated at ${MAX_ENTRIES} entries`,
			});
		}

		return { records, errors };
	},
	async prune(record: GcRecord) {
		const dir = record.path;
		if (!dir) return { removed: false, error: "Missing local root path" };

		const parent = path.dirname(dir);
		try {
			await fs.lstat(parent);
		} catch (error) {
			if (isEnoent(error)) return { removed: false, skipped: "Local root disappeared" };
			return { removed: false, error: (error as Error).message };
		}

		try {
			return await withFileLock(managedLocalRootUseLockPath(dir), async () => {
				// Re-validate immediately before removing: the session may have written a
				// file between collect and prune, and writers hold this same lock through
				// their publication.
				let classified: Awaited<ReturnType<typeof classify>>;
				try {
					classified = await classify(dir, Date.now());
				} catch (error) {
					return { removed: false, error: (error as Error).message };
				}
				if (!classified) return { removed: false, skipped: "Local root disappeared" };
				if (!classified.stale)
					return { removed: false, skipped: `Local root no longer eligible (${classified.status})` };

				try {
					// Never recursively delete a persistent root: a writer can publish after
					// classification. rmdir atomically refuses any root containing a file
					// (including an atomic writer's staging file), closing that loss window.
					// Re-verify the candidate is still the same real directory immediately
					// before removing its marker so a swapped symlink cannot reach outside.
					const current = await fs.lstat(dir);
					if (!current.isDirectory() || current.isSymbolicLink()) {
						return { removed: false, skipped: "Local root is not a real directory" };
					}
					if (
						classified.identity &&
						(current.dev !== classified.identity.dev || current.ino !== classified.identity.ino)
					) {
						return { removed: false, skipped: "Local root changed during pruning" };
					}
					const marker = path.join(dir, LEGACY_MIGRATION_MARKER);
					try {
						const markerStat = await fs.lstat(marker);
						if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
							return { removed: false, skipped: "Local root marker is not a regular file" };
						}
						await fs.unlink(marker);
					} catch (error) {
						if (!isEnoent(error)) throw error;
					}
					await fs.rmdir(dir);
					return { removed: true };
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY")
						return { removed: false, skipped: "Local root became nonempty during pruning" };
					return { removed: false, error: (error as Error).message };
				}
			});
		} catch (error) {
			return { removed: false, error: (error as Error).message };
		}
	},
};
