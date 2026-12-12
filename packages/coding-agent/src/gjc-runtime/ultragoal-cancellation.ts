import * as path from "node:path";
import { sessionUltragoalDir } from "./session-layout";

export interface UltragoalHumanCancellation {
	at: string;
	source: "human";
}

export function humanCancellationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "human-cancellation.json");
}

export async function readHumanCancellation(
	cwd: string,
	sessionId: string,
): Promise<UltragoalHumanCancellation | undefined> {
	let value: unknown;
	try {
		value = await Bun.file(humanCancellationPath(cwd, sessionId)).json();
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
	if (
		typeof value !== "object" ||
		value === null ||
		!("at" in value) ||
		typeof value.at !== "string" ||
		!Number.isFinite(Date.parse(value.at)) ||
		!("source" in value) ||
		value.source !== "human"
	)
		throw new Error("Invalid Ultragoal human cancellation record; refusing to reactivate the run.");
	return { at: value.at, source: "human" };
}

/** Native-free canonical tombstone check shared by state, bridge and host admission. */
export async function isUltragoalRunCancelled(cwd: string, sessionId: string): Promise<boolean> {
	return (await readHumanCancellation(cwd, sessionId)) !== undefined;
}
