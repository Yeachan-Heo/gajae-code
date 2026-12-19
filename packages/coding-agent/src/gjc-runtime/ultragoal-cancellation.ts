import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as path from "node:path";
import { sessionUltragoalDir } from "./session-layout";

export function humanCancellationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "human-cancellation.json");
}

export function inlineGoalCancellationPath(cwd: string, sessionId: string, goalId: string): string {
	const key = crypto.createHash("sha256").update(goalId).digest("hex");
	return path.join(sessionUltragoalDir(cwd, sessionId), `inline-cancellation-${key}.json`);
}

/** Project files can veto continuation but never authenticate an operator. Don't follow or parse them. */
export function isUltragoalRunHeld(cwd: string, sessionId: string): boolean {
	return cancellationEvidenceExists(humanCancellationPath(cwd, sessionId));
}

export function inlineGoalCancellationEvidenceExists(cwd: string, sessionId: string, goalId: string): boolean {
	return cancellationEvidenceExists(inlineGoalCancellationPath(cwd, sessionId, goalId));
}

export function cancellationEvidenceExists(file: string): boolean {
	try {
		return fsSync.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
	} catch {
		// An unreadable state directory cannot establish that it is safe to continue.
		return true;
	}
}
