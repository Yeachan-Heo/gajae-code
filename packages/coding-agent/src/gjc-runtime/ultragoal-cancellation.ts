import * as path from "node:path";
import { sessionUltragoalDir } from "./session-layout";

export interface UltragoalHumanCancellation {
	at: string;
	source: "human";
}

export function parseHumanCancellation(value: unknown): UltragoalHumanCancellation {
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
	let plan: unknown;
	try {
		plan = await Bun.file(path.join(sessionUltragoalDir(cwd, sessionId), "goals.json")).json();
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return false;
		throw error;
	}
	if (typeof plan !== "object" || plan === null)
		throw new Error("Invalid Ultragoal plan; refusing to reactivate the run.");
	if (!("humanCancelled" in plan)) return false;
	parseHumanCancellation(plan.humanCancelled);
	return true;
}
