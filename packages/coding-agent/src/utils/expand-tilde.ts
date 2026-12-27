import * as os from "node:os";
import * as path from "node:path";

/** Expand a leading `~` to the user's home directory without loading tool or URL registries. */
export function expandTilde(filePath: string, home?: string): string {
	if (filePath.charCodeAt(0) !== 0x7e) return filePath;
	const h = home ?? os.homedir();
	if (filePath === "~") return h;
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return h + filePath.slice(1);
	}
	return path.join(h, filePath.slice(1));
}
