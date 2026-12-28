import * as fs from "node:fs";
import * as path from "node:path";
import { isFileLockAcquireTimeout, withFileLock } from "../file-lock";

// The pending name follows the staged inode across the atomic rename. Two queued
// commits cannot clear one another's fence, even if their timestamps coincide.
function pendingPath(file: string, stat = fs.statSync(file, { bigint: true })): string {
	return path.join(path.dirname(file), `.gjc-provider-reload-${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeNs}`);
}

// The config lock covers the write and credential transition across processes.
// Also protect this process's queued catalog reload after the write lock is released.
// The basename encodes the file generation and is invariant under parent aliases.
const active = new Set<string>();

function removeMarker(marker: string): void {
	try {
		fs.rmdirSync(marker);
	} catch (error) {
		// A concurrent publisher of this same generation may have retired it first.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

/** Called synchronously inside the existing provider commit fence, before rename. */
export function markProviderReloadPending(stagedFile: string): { publish(): void; settled(): void } {
	const marker = pendingPath(stagedFile);
	fs.mkdirSync(marker, { mode: 0o700 });
	active.add(path.basename(marker));
	return {
		publish: () => removeMarker(marker),
		settled: () => {
			active.delete(path.basename(marker));
		},
	};
}

/** A restarted reader has no in-memory catalog generation for the interrupted write. */
export function providerReloadPending(file: string | undefined): boolean {
	if (!file) return false;
	try {
		fs.lstatSync(pendingPath(file));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** A recovered catalog may authorize fallback only while its input file is still current. */
export function captureProviderConfigGeneration(file: string): () => boolean {
	const before = fs.statSync(file, { bigint: true });
	return () => {
		const current = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
		return (
			current?.ctimeNs === before.ctimeNs &&
			pendingPath(file, current) === pendingPath(file, before) &&
			!providerReloadPending(file)
		);
	};
}

/** Take a non-waiting turn under the writer's lock before reading an interrupted generation.
 * Never hold the config lock across catalog discovery. Recheck both objects at publication. */
export async function prepareProviderReloadRecovery(file: string): Promise<(() => boolean) | undefined> {
	const before = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	if (!before?.isFile()) return undefined;
	const marker = pendingPath(file, before);
	const evidence = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
	if (!evidence?.isDirectory() || active.has(path.basename(marker))) return undefined;
	const unchanged = () => {
		const current = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
		const pending = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
		return (
			!active.has(path.basename(marker)) &&
			current?.ctimeNs === before.ctimeNs &&
			pendingPath(file, current) === marker &&
			pending?.dev === evidence.dev &&
			pending.ino === evidence.ino &&
			pending.ctimeNs === evidence.ctimeNs
		);
	};
	try {
		return await withFileLock(
			path.resolve(file),
			async () => {
				if (!unchanged()) return undefined;
				return () => {
					if (!unchanged()) return false;
					removeMarker(marker);
					return true;
				};
			},
			{ retries: 1 },
		);
	} catch (error) {
		if (
			isFileLockAcquireTimeout(error) ||
			["EACCES", "EROFS", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")
		)
			return undefined;
		throw error;
	}
}
