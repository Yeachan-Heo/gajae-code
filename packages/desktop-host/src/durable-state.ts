import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** Sync the new bytes before publication and the renamed entry before acknowledging the write. */
export async function writeDesktopState(
	directory: string,
	name: "catalog" | "deliveries",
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
	const parent = await fs.open(directory, "r");
	try {
		await parent.sync();
	} finally {
		await parent.close();
	}
}
