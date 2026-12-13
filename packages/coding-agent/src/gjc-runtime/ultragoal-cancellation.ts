import { lstatSync } from "node:fs";
import * as path from "node:path";
import { sessionUltragoalDir } from "./session-layout";

export function humanCancellationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "human-cancellation.json");
}

/** Project files can veto continuation but never authenticate an operator. Don't follow or parse them. */
export function isUltragoalRunHeld(cwd: string, sessionId: string): boolean {
	return cancellationEvidenceExists(humanCancellationPath(cwd, sessionId));
}

export function cancellationEvidenceExists(file: string): boolean {
	try {
		return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
	} catch {
		// An unreadable state directory cannot establish that it is safe to continue.
		return true;
	}
}
