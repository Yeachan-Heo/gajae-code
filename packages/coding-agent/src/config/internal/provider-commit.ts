import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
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

/** Exact marker path for the config file's current generation, when it exists. */
export function providerReloadMarker(file: string | undefined): string | undefined {
	if (!file) return undefined;
	const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	if (!stat?.isFile()) return undefined;
	const marker = pendingPath(file, stat);
	return fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false }) ? marker : undefined;
}

/** Retire the marker of a superseded config generation under the existing config lock.
 * Current-generation markers, active reloads, other paths' markers, and non-empty evidence stay. */
export async function retireProviderReloadMarker(file: string, marker: string | undefined): Promise<boolean> {
	if (!marker) return false;
	const resolvedFile = path.resolve(file);
	const resolvedMarker = path.resolve(marker);
	if (path.dirname(resolvedMarker) !== path.dirname(resolvedFile)) return false;
	if (!/^\.gjc-provider-reload--?\d+--?\d+--?\d+--?\d+$/.test(path.basename(resolvedMarker))) return false;
	if (active.has(path.basename(resolvedMarker))) return false;
	const current = await fsPromises.stat(resolvedFile, { bigint: true, throwIfNoEntry: false });
	if (!current?.isFile()) return false;
	if (path.resolve(pendingPath(resolvedFile, current)) === resolvedMarker) return false;
	const directory = path.dirname(resolvedFile);
	for (const name of await fsPromises.readdir(directory)) {
		if (name === path.basename(resolvedFile) || (!name.endsWith(".yml") && !name.endsWith(".yaml"))) continue;
		const sibling = path.join(directory, name);
		const siblingStat = await fsPromises.stat(sibling, { bigint: true, throwIfNoEntry: false });
		if (siblingStat?.isFile() && path.resolve(pendingPath(sibling, siblingStat)) === resolvedMarker) return false;
	}
	if (active.has(path.basename(resolvedMarker))) return false;
	const evidence = await fsPromises.lstat(resolvedMarker, { bigint: true, throwIfNoEntry: false });
	if (!evidence?.isDirectory()) return false;
	let contents: string[];
	try {
		contents = await fsPromises.readdir(resolvedMarker);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	if (contents.length > 0 || active.has(path.basename(resolvedMarker))) return false;
	try {
		await fsPromises.rmdir(resolvedMarker);
	} catch (error) {
		// A concurrent publisher of this same generation may have retired it first.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return true;
}

/** Identify the file even after an external writer has already retired its marker. */
export function providerConfigGeneration(file: string | undefined): string | undefined {
	if (!file) return undefined;
	const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	return stat && `${pendingPath(file, stat)}:${stat.ctimeNs}`;
}

/** Bind the queued offline publication to the config and marker seen before discovery. */
export function pendingProviderGeneration(file: string): string | undefined {
	const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	if (!stat?.isFile()) return undefined;
	const marker = pendingPath(file, stat);
	const evidence = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
	return evidence?.isDirectory()
		? `${marker}:${stat.ctimeNs}:${evidence.dev}:${evidence.ino}:${evidence.ctimeNs}`
		: undefined;
}

/** Take a non-waiting turn under the writer's lock before reading an interrupted generation.
 * Never hold the config lock across catalog discovery. Recheck both objects at publication. */
export async function prepareProviderReloadRecovery(
	file: string,
): Promise<((complete: boolean, retire?: boolean) => (() => boolean) | undefined) | undefined> {
	const before = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
	if (!before?.isFile()) return undefined;
	const marker = pendingPath(file, before);
	const evidence = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
	if (!evidence?.isDirectory() || active.has(path.basename(marker))) return undefined;
	const unchanged = (retired = false) => {
		const current = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
		const pending = fs.lstatSync(marker, { bigint: true, throwIfNoEntry: false });
		return (
			!active.has(path.basename(marker)) &&
			current?.ctimeNs === before.ctimeNs &&
			pendingPath(file, current) === marker &&
			(retired
				? !pending
				: pending?.dev === evidence.dev && pending.ino === evidence.ino && pending.ctimeNs === evidence.ctimeNs)
		);
	};
	try {
		return await withFileLock(
			path.resolve(file),
			async () => {
				if (!unchanged()) return undefined;
				return (complete: boolean, retire = true) => {
					// Incomplete discovery cannot vouch for this scope or retire the file-wide marker.
					if (!complete || !unchanged()) return undefined;
					// A complete scope can report recovery for itself, but only an
					// authorized cross-scope publication may remove the file-wide marker.
					if (retire) removeMarker(marker);
					return () => unchanged(retire);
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
