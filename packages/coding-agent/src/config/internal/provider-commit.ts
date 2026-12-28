import * as fs from "node:fs";
import * as path from "node:path";

// The pending name follows the staged inode across the atomic rename. Two queued
// commits cannot clear one another's fence, even if their timestamps coincide.
function pendingPath(file: string): string {
	const stat = fs.statSync(file, { bigint: true });
	return path.join(path.dirname(file), `.gjc-provider-reload-${stat.dev}-${stat.ino}-${stat.size}-${stat.mtimeNs}`);
}

/** Called synchronously inside the existing provider commit fence, before rename. */
export function markProviderReloadPending(stagedFile: string): () => void {
	const marker = pendingPath(stagedFile);
	// Empty, private and exclusive. Never overwrite or recursively remove a sibling.
	fs.mkdirSync(marker, { mode: 0o700 });
	return () => fs.rmdirSync(marker);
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
