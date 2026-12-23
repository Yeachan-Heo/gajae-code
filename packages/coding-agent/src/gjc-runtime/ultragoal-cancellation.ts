import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { signHostEvidence, verifyHostEvidence } from "../config/machine-identity";
import { sessionUltragoalDir } from "./session-layout";

export function humanCancellationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "human-cancellation.json");
}

export function publicationGenerationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "publication-generation.json");
}

const INLINE_CANCELLATION_PREFIX = "inline-cancellation-";

export function inlineGoalCancellationPath(cwd: string, sessionId: string, goalId: string): string {
	const key = crypto.createHash("sha256").update(goalId).digest("hex");
	return path.join(sessionUltragoalDir(cwd, sessionId), `${INLINE_CANCELLATION_PREFIX}${key}.json`);
}

export type HumanCancellationMarker = { held: true; goalId: string } | { held: true; scope: "run" };
export type SignedHumanCancellationMarker = HumanCancellationMarker & { hostAuth: string };
export type InlineGoalCancellationMarker = { held: true; publicationPending?: true; eventId?: string };
export type SignedInlineGoalCancellationMarker = InlineGoalCancellationMarker & { hostAuth: string };
export type PublicationGenerationMarker = { generation: string; hostAuth: string };

const HUMAN_CANCELLATION_DOMAIN = "ultragoal-human-cancellation";
const INLINE_CANCELLATION_DOMAIN = "ultragoal-inline-cancellation";
const PUBLICATION_GENERATION_DOMAIN = "ultragoal-publication-generation";

/**
 * The shared run-level fence records the inline goal active at confirmation time.
 * A stop confirmed without a captured goal writes an explicit run-only fence so
 * later ordinary goals are not mistaken for the cancelled goal.
 */
function humanMarkerShape(goalId?: string): HumanCancellationMarker {
	return goalId ? { held: true, goalId } : { held: true, scope: "run" };
}

function humanMarkerPayload(cwd: string, sessionId: string, marker: HumanCancellationMarker): string {
	return JSON.stringify([
		"human-cancellation",
		path.resolve(cwd),
		sessionId,
		"goalId" in marker ? marker.goalId : null,
		"scope" in marker ? marker.scope : null,
	]);
}

function inlineMarkerPayload(
	cwd: string,
	sessionId: string,
	file: string,
	marker: InlineGoalCancellationMarker,
): string {
	return JSON.stringify([
		"inline-cancellation",
		path.resolve(cwd),
		sessionId,
		path.basename(file),
		marker.publicationPending === true,
		marker.eventId ?? null,
	]);
}

function publicationMarkerPayload(cwd: string, sessionId: string, generation: string): string {
	return JSON.stringify(["publication-generation", path.resolve(cwd), sessionId, generation]);
}

export async function createHumanCancellationMarker(
	cwd: string,
	sessionId: string,
	goalId?: string,
): Promise<SignedHumanCancellationMarker> {
	const marker = humanMarkerShape(goalId);
	const hostAuth = await signHostEvidence(HUMAN_CANCELLATION_DOMAIN, humanMarkerPayload(cwd, sessionId, marker));
	return { ...marker, hostAuth };
}

type InlineMarkerOptions = { publicationPending?: boolean; eventId?: string };

function inlineMarkerShape(options: InlineMarkerOptions): InlineGoalCancellationMarker {
	if (options.publicationPending) {
		if (!options.eventId) throw new Error("Pending inline cancellation marker requires a publication event id.");
		return { held: true, publicationPending: true, eventId: options.eventId };
	}
	return { held: true };
}

export async function createInlineGoalCancellationMarker(
	cwd: string,
	sessionId: string,
	goalId: string,
	options: InlineMarkerOptions = {},
): Promise<SignedInlineGoalCancellationMarker> {
	return createInlineGoalCancellationMarkerAtFile(
		cwd,
		sessionId,
		inlineGoalCancellationPath(cwd, sessionId, goalId),
		options,
	);
}

export async function createInlineGoalCancellationMarkerAtFile(
	cwd: string,
	sessionId: string,
	file: string,
	options: InlineMarkerOptions = {},
): Promise<SignedInlineGoalCancellationMarker> {
	const marker = inlineMarkerShape(options);
	const hostAuth = await signHostEvidence(
		INLINE_CANCELLATION_DOMAIN,
		inlineMarkerPayload(cwd, sessionId, file, marker),
	);
	return { ...marker, hostAuth };
}

export async function createPublicationGenerationMarker(
	cwd: string,
	sessionId: string,
	eventId: string,
): Promise<PublicationGenerationMarker> {
	if (!eventId) throw new Error("Publication generation requires an event id.");
	const hostAuth = await signHostEvidence(
		PUBLICATION_GENERATION_DOMAIN,
		publicationMarkerPayload(cwd, sessionId, eventId),
	);
	return { generation: eventId, hostAuth };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readRegularJsonFile(file: string): Promise<unknown | undefined> {
	try {
		const stat = await fs.lstat(file);
		if (!stat.isFile()) return undefined;
		return (await Bun.file(file).json()) as unknown;
	} catch {
		return undefined;
	}
}

async function readAuthenticatedHumanMarker(
	cwd: string,
	sessionId: string,
): Promise<HumanCancellationMarker | undefined> {
	const raw = await readRegularJsonFile(humanCancellationPath(cwd, sessionId));
	if (!isRecord(raw) || raw.held !== true) return undefined;
	const hostAuth = raw.hostAuth;
	if (typeof hostAuth !== "string") return undefined;
	const keys = Object.keys(raw);
	let marker: HumanCancellationMarker;
	if (Object.hasOwn(raw, "goalId")) {
		if (keys.some(key => key !== "held" && key !== "goalId" && key !== "hostAuth")) return undefined;
		if (typeof raw.goalId !== "string" || raw.goalId.length === 0) return undefined;
		marker = { held: true, goalId: raw.goalId };
	} else if (raw.scope === "run") {
		if (keys.some(key => key !== "held" && key !== "scope" && key !== "hostAuth")) return undefined;
		marker = { held: true, scope: "run" };
	} else {
		return undefined;
	}
	if (!(await verifyHostEvidence(HUMAN_CANCELLATION_DOMAIN, humanMarkerPayload(cwd, sessionId, marker), hostAuth))) {
		return undefined;
	}
	return marker;
}

async function readAuthenticatedInlineMarker(
	cwd: string,
	sessionId: string,
	file: string,
): Promise<InlineGoalCancellationMarker | undefined> {
	const raw = await readRegularJsonFile(file);
	if (!isRecord(raw) || raw.held !== true) return undefined;
	const hostAuth = raw.hostAuth;
	if (typeof hostAuth !== "string") return undefined;
	const keys = Object.keys(raw);
	if (keys.some(key => key !== "held" && key !== "publicationPending" && key !== "eventId" && key !== "hostAuth"))
		return undefined;
	const publicationPending = Object.hasOwn(raw, "publicationPending") ? raw.publicationPending : undefined;
	if (publicationPending !== undefined && publicationPending !== true) return undefined;
	const eventId = Object.hasOwn(raw, "eventId") ? raw.eventId : undefined;
	if (eventId !== undefined && (typeof eventId !== "string" || eventId.length === 0)) return undefined;
	if (publicationPending === true && eventId === undefined) return undefined;
	if (publicationPending !== true && eventId !== undefined) return undefined;
	const marker: InlineGoalCancellationMarker = publicationPending
		? { held: true, publicationPending: true, eventId: eventId as string }
		: { held: true };
	if (
		!(await verifyHostEvidence(
			INLINE_CANCELLATION_DOMAIN,
			inlineMarkerPayload(cwd, sessionId, file, marker),
			hostAuth,
		))
	) {
		return undefined;
	}
	return marker;
}

async function scanAuthenticatedInlineMarkers(
	cwd: string,
	sessionId: string,
): Promise<{ entries: Array<{ file: string; marker: InlineGoalCancellationMarker }>; unreadable: boolean }> {
	const dir = sessionUltragoalDir(cwd, sessionId);
	let dirents: { name: string; isFile(): boolean }[];
	try {
		dirents = await fs.readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { entries: [], unreadable: false };
		// Unreadable state cannot establish that it is safe to continue.
		return { entries: [], unreadable: true };
	}
	const entries: Array<{ file: string; marker: InlineGoalCancellationMarker }> = [];
	for (const entry of dirents) {
		if (!entry.name.startsWith(INLINE_CANCELLATION_PREFIX) || !entry.name.endsWith(".json")) continue;
		if (!entry.isFile()) continue;
		const file = path.join(dir, entry.name);
		const marker = await readAuthenticatedInlineMarker(cwd, sessionId, file);
		if (marker) entries.push({ file, marker });
	}
	return { entries, unreadable: false };
}

/** Read the identity carried by an authenticated shared fence without following symlinks. */
export async function readHumanCancellationGoalId(cwd: string, sessionId: string): Promise<string | undefined> {
	const marker = await readAuthenticatedHumanMarker(cwd, sessionId);
	return marker && "goalId" in marker ? marker.goalId : undefined;
}

/**
 * User-provenance goals may bypass the Ultragoal run hold so fresh ordinary
 * goals remain admissible after a stop. The shared fence can still identify
 * the interrupted user goal. Unauthenticated workspace markers never hold.
 */
export async function humanCancellationHoldsGoal(cwd: string, sessionId: string, goalId: string): Promise<boolean> {
	const marker = await readAuthenticatedHumanMarker(cwd, sessionId);
	if (!marker) return false;
	return "goalId" in marker ? marker.goalId === goalId : false;
}

/**
 * A marker written before publication-generation replacement stays pending
 * until that replacement commits. First-plan admission fails closed while any
 * authenticated pending marker remains, so a failed generation write cannot
 * let a stale creator publish past an interrupted stop.
 */
export async function hasPendingInlineGoalCancellation(cwd: string, sessionId: string): Promise<boolean> {
	const { entries, unreadable } = await scanAuthenticatedInlineMarkers(cwd, sessionId);
	if (unreadable) return true;
	return entries.some(entry => entry.marker.publicationPending === true);
}

export async function listPendingInlineGoalCancellations(
	cwd: string,
	sessionId: string,
): Promise<Array<{ file: string; eventId: string }>> {
	const { entries } = await scanAuthenticatedInlineMarkers(cwd, sessionId);
	const pending: Array<{ file: string; eventId: string }> = [];
	for (const entry of entries) {
		if (entry.marker.publicationPending === true && entry.marker.eventId) {
			pending.push({ file: entry.file, eventId: entry.marker.eventId });
		}
	}
	return pending;
}

export async function readPublicationGeneration(cwd: string, sessionId: string): Promise<string | undefined> {
	const raw = await readRegularJsonFile(publicationGenerationPath(cwd, sessionId));
	if (!isRecord(raw)) return undefined;
	const keys = Object.keys(raw);
	if (keys.some(key => key !== "generation" && key !== "hostAuth")) return undefined;
	const generation = raw.generation;
	const hostAuth = raw.hostAuth;
	if (typeof generation !== "string" || generation.length === 0 || typeof hostAuth !== "string") return undefined;
	if (
		!(await verifyHostEvidence(
			PUBLICATION_GENERATION_DOMAIN,
			publicationMarkerPayload(cwd, sessionId, generation),
			hostAuth,
		))
	) {
		return undefined;
	}
	return generation;
}

/** Project files can veto continuation only when they carry authenticated host evidence. */
export async function isUltragoalRunHeld(cwd: string, sessionId: string): Promise<boolean> {
	return (await readAuthenticatedHumanMarker(cwd, sessionId)) !== undefined;
}

export async function inlineGoalCancellationEvidenceExists(
	cwd: string,
	sessionId: string,
	goalId: string,
): Promise<boolean> {
	const file = inlineGoalCancellationPath(cwd, sessionId, goalId);
	return (await readAuthenticatedInlineMarker(cwd, sessionId, file)) !== undefined;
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
