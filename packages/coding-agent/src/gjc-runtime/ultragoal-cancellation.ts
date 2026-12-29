import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resolveEquivalentPath } from "@gajae-code/utils";
import { signHostEvidenceEnvelope, verifyHostEvidenceStatus } from "../config/machine-identity";
import { sessionUltragoalDir } from "./session-layout";

export function humanCancellationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "human-cancellation.json");
}

export function publicationGenerationPath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "publication-generation.json");
}

export function stoppedHistoryFencePath(cwd: string, sessionId: string): string {
	return path.join(sessionUltragoalDir(cwd, sessionId), "stopped-history.json");
}

const INLINE_CANCELLATION_PREFIX = "inline-cancellation-";

export function inlineGoalCancellationPath(cwd: string, sessionId: string, goalId: string): string {
	const key = crypto.createHash("sha256").update(goalId).digest("hex");
	return path.join(sessionUltragoalDir(cwd, sessionId), `${INLINE_CANCELLATION_PREFIX}${key}.json`);
}

export type HumanCancellationMarker = { held: true; goalId: string } | { held: true; scope: "run" };
export type SignedHumanCancellationMarker = HumanCancellationMarker & {
	hostAuth: string;
	hostAuthKeyId: string;
};
export type InlineGoalCancellationMarker = { held: true; publicationPending?: true; eventId?: string };
export type SignedInlineGoalCancellationMarker = InlineGoalCancellationMarker & {
	hostAuth: string;
	hostAuthKeyId: string;
};
export type PublicationGenerationMarker = {
	generation: string;
	retirePendingEventIds: string[];
	hostAuth: string;
	hostAuthKeyId: string;
};
export type StoppedHistoryState = "stopped" | "resumed";
export type StoppedHistoryMarker = { state: StoppedHistoryState };
export type SignedStoppedHistoryMarker = StoppedHistoryMarker & {
	hostAuth: string;
	hostAuthKeyId: string;
};

const HUMAN_CANCELLATION_DOMAIN = "ultragoal-human-cancellation";
const INLINE_CANCELLATION_DOMAIN = "ultragoal-inline-cancellation";
const PUBLICATION_GENERATION_DOMAIN = "ultragoal-publication-generation";
const STOPPED_HISTORY_DOMAIN = "ultragoal-stopped-history";

/**
 * The shared run-level fence records the inline goal active at confirmation time.
 * A stop confirmed without a captured goal writes an explicit run-only fence so
 * later ordinary goals are not mistaken for the cancelled goal.
 */
function humanMarkerShape(goalId?: string): HumanCancellationMarker {
	return goalId ? { held: true, goalId } : { held: true, scope: "run" };
}

/**
 * Sign and verify every marker with one canonical cwd identity so a session
 * reopened through an equivalent workspace alias (symlink, macOS `/private`)
 * still authenticates the fence written under the other spelling.
 */
function markerCwdIdentity(cwd: string): string {
	return resolveEquivalentPath(cwd);
}

function humanMarkerPayload(cwd: string, sessionId: string, marker: HumanCancellationMarker): string {
	return JSON.stringify([
		"human-cancellation",
		markerCwdIdentity(cwd),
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
		markerCwdIdentity(cwd),
		sessionId,
		path.basename(file),
		marker.publicationPending === true,
		marker.eventId ?? null,
	]);
}

function publicationMarkerPayload(
	cwd: string,
	sessionId: string,
	generation: string,
	retirePendingEventIds: readonly string[],
): string {
	return JSON.stringify([
		"publication-generation",
		markerCwdIdentity(cwd),
		sessionId,
		generation,
		retirePendingEventIds,
	]);
}

function stoppedHistoryMarkerPayload(cwd: string, sessionId: string, marker: StoppedHistoryMarker): string {
	return JSON.stringify(["stopped-history", markerCwdIdentity(cwd), sessionId, marker.state]);
}

export async function createHumanCancellationMarker(
	cwd: string,
	sessionId: string,
	goalId?: string,
): Promise<SignedHumanCancellationMarker> {
	const marker = humanMarkerShape(goalId);
	const envelope = await signHostEvidenceEnvelope(
		HUMAN_CANCELLATION_DOMAIN,
		humanMarkerPayload(cwd, sessionId, marker),
	);
	return { ...marker, ...envelope };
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
	const envelope = await signHostEvidenceEnvelope(
		INLINE_CANCELLATION_DOMAIN,
		inlineMarkerPayload(cwd, sessionId, file, marker),
	);
	return { ...marker, ...envelope };
}

export async function createPublicationGenerationMarker(
	cwd: string,
	sessionId: string,
	eventId: string,
	retirePendingEventIds: readonly string[] = [],
): Promise<PublicationGenerationMarker> {
	if (!eventId) throw new Error("Publication generation requires an event id.");
	const retire = [...new Set(retirePendingEventIds)].filter(id => id !== eventId).sort();
	const envelope = await signHostEvidenceEnvelope(
		PUBLICATION_GENERATION_DOMAIN,
		publicationMarkerPayload(cwd, sessionId, eventId, retire),
	);
	return { generation: eventId, retirePendingEventIds: retire, ...envelope };
}

export async function createStoppedHistoryMarker(
	cwd: string,
	sessionId: string,
	state: StoppedHistoryState = "stopped",
): Promise<SignedStoppedHistoryMarker> {
	const marker: StoppedHistoryMarker = { state };
	const envelope = await signHostEvidenceEnvelope(
		STOPPED_HISTORY_DOMAIN,
		stoppedHistoryMarkerPayload(cwd, sessionId, marker),
	);
	return { ...marker, ...envelope };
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

type MarkerVerification<T> =
	| { state: "absent" }
	| { state: "trusted"; marker: T }
	| { state: "unverifiable"; marker: T };

const HOST_AUTH_PATTERN = /^[0-9a-f]{64}$/;
const HOST_AUTH_KEY_ID_PATTERN = /^[0-9a-f]{32}$/;

async function verifyMarkerEvidence<T>(
	domain: string,
	payload: string,
	hostAuth: unknown,
	keyId: unknown,
	marker: T,
): Promise<MarkerVerification<T>> {
	if (typeof hostAuth !== "string" || !HOST_AUTH_PATTERN.test(hostAuth)) return { state: "absent" };
	if (keyId !== undefined && (typeof keyId !== "string" || !HOST_AUTH_KEY_ID_PATTERN.test(keyId))) {
		return { state: "absent" };
	}
	const verification = await verifyHostEvidenceStatus(domain, payload, hostAuth, keyId);
	if (verification === "valid") return { state: "trusted", marker };
	if (verification === "unverifiable") return { state: "unverifiable", marker };
	return { state: "absent" };
}

async function readAuthenticatedHumanMarker(
	cwd: string,
	sessionId: string,
): Promise<MarkerVerification<HumanCancellationMarker>> {
	const raw = await readRegularJsonFile(humanCancellationPath(cwd, sessionId));
	if (!isRecord(raw) || raw.held !== true) return { state: "absent" };
	const hostAuth = raw.hostAuth;
	if (typeof hostAuth !== "string") return { state: "absent" };
	const keyId = Object.hasOwn(raw, "hostAuthKeyId") ? raw.hostAuthKeyId : undefined;
	const keys = Object.keys(raw);
	let marker: HumanCancellationMarker;
	if (Object.hasOwn(raw, "goalId")) {
		if (keys.some(key => key !== "held" && key !== "goalId" && key !== "hostAuth" && key !== "hostAuthKeyId"))
			return { state: "absent" };
		if (typeof raw.goalId !== "string" || raw.goalId.length === 0) return { state: "absent" };
		marker = { held: true, goalId: raw.goalId };
	} else if (raw.scope === "run") {
		if (keys.some(key => key !== "held" && key !== "scope" && key !== "hostAuth" && key !== "hostAuthKeyId"))
			return { state: "absent" };
		marker = { held: true, scope: "run" };
	} else {
		return { state: "absent" };
	}
	return await verifyMarkerEvidence(
		HUMAN_CANCELLATION_DOMAIN,
		humanMarkerPayload(cwd, sessionId, marker),
		hostAuth,
		keyId,
		marker,
	);
}

async function readAuthenticatedInlineMarker(
	cwd: string,
	sessionId: string,
	file: string,
): Promise<MarkerVerification<InlineGoalCancellationMarker>> {
	const raw = await readRegularJsonFile(file);
	if (!isRecord(raw) || raw.held !== true) return { state: "absent" };
	const hostAuth = raw.hostAuth;
	if (typeof hostAuth !== "string") return { state: "absent" };
	const keyId = Object.hasOwn(raw, "hostAuthKeyId") ? raw.hostAuthKeyId : undefined;
	const keys = Object.keys(raw);
	if (
		keys.some(
			key =>
				key !== "held" &&
				key !== "publicationPending" &&
				key !== "eventId" &&
				key !== "hostAuth" &&
				key !== "hostAuthKeyId",
		)
	)
		return { state: "absent" };
	const publicationPending = Object.hasOwn(raw, "publicationPending") ? raw.publicationPending : undefined;
	if (publicationPending !== undefined && publicationPending !== true) return { state: "absent" };
	const eventId = Object.hasOwn(raw, "eventId") ? raw.eventId : undefined;
	if (eventId !== undefined && (typeof eventId !== "string" || eventId.length === 0)) return { state: "absent" };
	if (publicationPending === true && eventId === undefined) return { state: "absent" };
	if (publicationPending !== true && eventId !== undefined) return { state: "absent" };
	const marker: InlineGoalCancellationMarker = publicationPending
		? { held: true, publicationPending: true, eventId: eventId as string }
		: { held: true };
	return await verifyMarkerEvidence(
		INLINE_CANCELLATION_DOMAIN,
		inlineMarkerPayload(cwd, sessionId, file, marker),
		hostAuth,
		keyId,
		marker,
	);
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
		const result = await readAuthenticatedInlineMarker(cwd, sessionId, file);
		if (result.state === "trusted") entries.push({ file, marker: result.marker });
	}
	return { entries, unreadable: false };
}

/** Read the identity carried by an authenticated shared fence without following symlinks. */
export async function readHumanCancellationGoalId(cwd: string, sessionId: string): Promise<string | undefined> {
	const result = await readAuthenticatedHumanMarker(cwd, sessionId);
	if (result.state !== "trusted") return undefined;
	return "goalId" in result.marker ? result.marker.goalId : undefined;
}

/**
 * User-provenance goals may bypass the Ultragoal run hold so fresh ordinary
 * goals remain admissible after a stop. Unauthenticated or unverifiable
 * workspace markers never hold.
 */
export async function humanCancellationHoldsGoal(cwd: string, sessionId: string, goalId: string): Promise<boolean> {
	const result = await readAuthenticatedHumanMarker(cwd, sessionId);
	if (result.state !== "trusted") return false;
	return "goalId" in result.marker ? result.marker.goalId === goalId : false;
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

export async function readPublicationGeneration(
	cwd: string,
	sessionId: string,
): Promise<{ generation: string; retirePendingEventIds: string[] } | undefined> {
	const raw = await readRegularJsonFile(publicationGenerationPath(cwd, sessionId));
	if (!isRecord(raw)) return undefined;
	const keys = Object.keys(raw);
	if (
		keys.some(
			key =>
				key !== "generation" && key !== "retirePendingEventIds" && key !== "hostAuth" && key !== "hostAuthKeyId",
		)
	)
		return undefined;
	const generation = raw.generation;
	const retirePendingEventIds = raw.retirePendingEventIds;
	const hostAuth = raw.hostAuth;
	const keyId = Object.hasOwn(raw, "hostAuthKeyId") ? raw.hostAuthKeyId : undefined;
	if (typeof generation !== "string" || generation.length === 0 || typeof hostAuth !== "string") return undefined;
	if (
		!Array.isArray(retirePendingEventIds) ||
		retirePendingEventIds.some(eventId => typeof eventId !== "string" || eventId.length === 0)
	)
		return undefined;
	if (
		(await verifyHostEvidenceStatus(
			PUBLICATION_GENERATION_DOMAIN,
			publicationMarkerPayload(cwd, sessionId, generation, retirePendingEventIds),
			hostAuth,
			keyId,
		)) !== "valid"
	) {
		return undefined;
	}
	return { generation, retirePendingEventIds: [...retirePendingEventIds] };
}

async function readAuthenticatedStoppedHistoryFence(
	cwd: string,
	sessionId: string,
): Promise<MarkerVerification<StoppedHistoryMarker>> {
	const raw = await readRegularJsonFile(stoppedHistoryFencePath(cwd, sessionId));
	if (!isRecord(raw)) return { state: "absent" };
	const keys = Object.keys(raw);
	if (keys.some(key => key !== "state" && key !== "hostAuth" && key !== "hostAuthKeyId")) return { state: "absent" };
	if (raw.state !== "stopped" && raw.state !== "resumed") return { state: "absent" };
	const hostAuth = raw.hostAuth;
	if (typeof hostAuth !== "string") return { state: "absent" };
	const keyId = Object.hasOwn(raw, "hostAuthKeyId") ? raw.hostAuthKeyId : undefined;
	const marker: StoppedHistoryMarker = { state: raw.state };
	return verifyMarkerEvidence(
		STOPPED_HISTORY_DOMAIN,
		stoppedHistoryMarkerPayload(cwd, sessionId, marker),
		hostAuth,
		keyId,
		marker,
	);
}

/** Persistent distinction between a stopped transcript tail and work admitted after the stop. */
export async function readStoppedHistoryState(cwd: string, sessionId: string): Promise<StoppedHistoryState | "absent"> {
	const verification = await readAuthenticatedStoppedHistoryFence(cwd, sessionId);
	return verification.state === "trusted" ? verification.marker.state : "absent";
}

/** A stopped-history fence keeps a fresh host from resuming the stopped transcript tail. */
export async function stoppedHistoryFenceExists(cwd: string, sessionId: string): Promise<boolean> {
	return (await readStoppedHistoryState(cwd, sessionId)) === "stopped";
}

/** Project files can veto continuation only when they carry authenticated host evidence. */
export async function isUltragoalRunHeld(cwd: string, sessionId: string): Promise<boolean> {
	return (await readAuthenticatedHumanMarker(cwd, sessionId)).state === "trusted";
}

export async function inlineGoalCancellationEvidenceExists(
	cwd: string,
	sessionId: string,
	goalId: string,
): Promise<boolean> {
	const file = inlineGoalCancellationPath(cwd, sessionId, goalId);
	return (await readAuthenticatedInlineMarker(cwd, sessionId, file)).state === "trusted";
}

/**
 * A committed goal-scoped inline stop remains authoritative session-level recovery
 * evidence when the stopped-history fence is missing, even after the goal is cleared.
 */
export async function committedInlineGoalCancellationExists(cwd: string, sessionId: string): Promise<boolean> {
	const { entries, unreadable } = await scanAuthenticatedInlineMarkers(cwd, sessionId);
	if (unreadable) return true;
	return entries.some(entry => entry.marker.publicationPending !== true);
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
