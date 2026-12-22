import * as crypto from "node:crypto";
import type * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sessionUltragoalDir } from "./session-layout";

export function humanCancellationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "human-cancellation.json");
}

const INLINE_CANCELLATION_PREFIX = "inline-cancellation-";

export function inlineGoalCancellationPath(cwd: string, sessionId: string, goalId: string): string {
	const key = crypto.createHash("sha256").update(goalId).digest("hex");
	return path.join(sessionUltragoalDir(cwd, sessionId), `${INLINE_CANCELLATION_PREFIX}${key}.json`);
}

export function inlineGoalCancellationMarker(publicationPending: boolean): { held: true; publicationPending?: true } {
	return publicationPending ? { held: true, publicationPending: true } : { held: true };
}

export type HumanCancellationMarker =
	| { held: true; goalId: string }
	| { held: true; scope: "run" };

/**
 * The shared run-level fence records the inline goal active at confirmation time.
 * A stop confirmed without a captured goal writes an explicit run-only fence so
 * later ordinary goals are not mistaken for the cancelled goal.
 */
export function humanCancellationMarker(goalId?: string): HumanCancellationMarker {
	return goalId ? { held: true, goalId } : { held: true, scope: "run" };
}

/** Read the identity carried by an existing shared fence without following symlinks. */
export async function readHumanCancellationGoalId(cwd: string, sessionId: string): Promise<string | undefined> {
	const file = humanCancellationPath(cwd, sessionId);
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile()) return undefined;
		const parsed = (await Bun.file(file).json()) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const goalId = (parsed as Record<string, unknown>).goalId;
		return typeof goalId === "string" && goalId.length > 0 ? goalId : undefined;
	} catch {
		return undefined;
	}
}

/**
 * User-provenance goals may bypass the Ultragoal run hold so fresh ordinary
 * goals remain admissible after a stop. The shared fence can still identify
 * the interrupted user goal. Never follow symlinks; malformed markers fail closed.
 */
export async function humanCancellationHoldsGoal(cwd: string, sessionId: string, goalId: string): Promise<boolean> {
	const file = humanCancellationPath(cwd, sessionId);
	let stat: fsSync.Stats;
	try {
		stat = await fs.lstat(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		return true;
	}
	if (!stat.isFile()) return true;
	let parsed: unknown;
	try {
		parsed = await Bun.file(file).json();
	} catch {
		return true;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return true;
	const record = parsed as Record<string, unknown>;
	if (record.held !== true) return true;
	const keys = Object.keys(record);
	if (Object.hasOwn(record, "goalId")) {
		// A goal-bearing fence must name one valid identity and nothing else.
		if (keys.some(key => key !== "held" && key !== "goalId")) return true;
		const markerGoalId = record.goalId;
		if (typeof markerGoalId !== "string" || markerGoalId.length === 0) return true;
		return markerGoalId === goalId;
	}
	// Only the explicit run-only fence excludes ordinary goals; a missing or
	// malformed identity remains fail-closed.
	if (record.scope === "run" && keys.length === 2 && keys.every(key => key === "held" || key === "scope"))
		return false;
	return true;
}

/**
 * A marker written before publication-generation replacement stays pending
 * until that replacement commits. First-plan admission fails closed while any
 * pending marker remains, so a failed generation write cannot let a stale
 * creator publish past an interrupted stop.
 */
export async function hasPendingInlineGoalCancellation(cwd: string, sessionId: string): Promise<boolean> {
	const dir = sessionUltragoalDir(cwd, sessionId);
	let entries: { name: string; isFile(): boolean }[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		// Unreadable state cannot establish that a partial stop is safe to admit.
		return true;
	}
	for (const entry of entries) {
		if (!entry.name.startsWith(INLINE_CANCELLATION_PREFIX) || !entry.name.endsWith(".json")) continue;
		if (!entry.isFile()) return true;
		try {
			const parsed = (await Bun.file(path.join(dir, entry.name)).json()) as unknown;
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				!Array.isArray(parsed) &&
				(parsed as Record<string, unknown>).publicationPending === true
			) {
				return true;
			}
		} catch {
			// A malformed marker cannot prove the stop publication committed.
			return true;
		}
	}
	return false;
}

/** Project files can veto continuation but never authenticate an operator. Don't follow or parse them. */
export async function isUltragoalRunHeld(cwd: string, sessionId: string): Promise<boolean> {
	return cancellationEvidenceExists(humanCancellationPath(cwd, sessionId));
}

export async function inlineGoalCancellationEvidenceExists(
	cwd: string,
	sessionId: string,
	goalId: string,
): Promise<boolean> {
	return cancellationEvidenceExists(inlineGoalCancellationPath(cwd, sessionId, goalId));
}

export async function cancellationEvidenceExists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		// An unreadable state directory cannot establish that it is safe to continue.
		return true;
	}
}
