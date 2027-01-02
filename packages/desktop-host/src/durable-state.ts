import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export class StatePublishedError extends Error {
	constructor(cause: unknown) {
		super("State published but directory sync failed; crash durability is unknown", { cause });
	}
}

/** Sync the new bytes before publication and the renamed entry before acknowledging the write. */
export async function writeDesktopState(
	directory: string,
	name: "catalog" | "deliveries" | "connections",
	content: string,
): Promise<void> {
	const temporary = path.join(directory, `${name}.${crypto.randomUUID()}.tmp`);
	const file = await fs.open(temporary, "wx", 0o600);
	try {
		try {
			await file.writeFile(content);
			await file.sync();
		} finally {
			await file.close();
		}
		await fs.rename(temporary, path.join(directory, `${name}.json`));
	} catch (error) {
		await fs.rm(temporary, { force: true });
		throw error;
	}
	// Bun/Node cannot sync directory entries on Windows. The file itself was still synced.
	if (process.platform === "win32") return;
	try {
		const parent = await fs.open(directory, "r");
		try {
			await parent.sync();
		} finally {
			await parent.close();
		}
	} catch (error) {
		if (name === "catalog") throw new StatePublishedError(error);
		throw error;
	}
}
