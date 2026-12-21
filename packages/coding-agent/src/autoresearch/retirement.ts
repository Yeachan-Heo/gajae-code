import * as fs from "node:fs/promises";
import * as path from "node:path";
import { appendJsonlIdempotent, removeFileAudited, writeTextAtomic } from "../gjc-runtime/state-writer";

export const AUTORESEARCH_MISSION_ARTIFACTS = [
	"mission.json",
	"ledger.jsonl",
	"runs.jsonl",
	"experiment.json",
] as const;
export const AUTORESEARCH_RUNS_SUBDIR = "runs";
export const AUTORESEARCH_RETIREMENT_MARKER = ".retirement.json";

export interface AutoresearchArtifactPaths {
	dir: string;
	missionPath: string;
	ledgerPath: string;
	retiredRoot: string;
}

export interface AutoresearchRetirementMarker {
	version: 1;
	slug: string;
	retiredTo: string;
	missionId?: string;
	transactionId?: string;
}

export interface AutoresearchRetirementRecovery {
	recovered: boolean;
	retiredTo?: string;
}

function isEnoent(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT"
	);
}

function retirementMarkerPath(paths: AutoresearchArtifactPaths): string {
	return path.join(paths.dir, AUTORESEARCH_RETIREMENT_MARKER);
}

function assertRetiredLocation(paths: AutoresearchArtifactPaths, retiredTo: string): string {
	const root = path.resolve(paths.retiredRoot);
	const target = path.resolve(retiredTo);
	const relative = path.relative(root, target);
	const parentComponent = relative === ".." || relative.startsWith(`..${path.sep}`);
	if (relative === "" || parentComponent || path.isAbsolute(relative)) {
		throw new Error(`autoresearch retirement target is outside the retired root: ${retiredTo}`);
	}
	return target;
}

async function readRetirementMarker(
	paths: AutoresearchArtifactPaths,
): Promise<AutoresearchRetirementMarker | undefined> {
	let value: unknown;
	try {
		value = await Bun.file(retirementMarkerPath(paths)).json();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("autoresearch retirement marker must contain a JSON object");
	}
	const record = value as Record<string, unknown>;
	const missionId = typeof record.missionId === "string" ? record.missionId.trim() : undefined;
	const transactionId = typeof record.transactionId === "string" ? record.transactionId.trim() : undefined;
	if (
		record.version !== 1 ||
		typeof record.slug !== "string" ||
		record.slug.trim() === "" ||
		typeof record.retiredTo !== "string" ||
		record.retiredTo.trim() === "" ||
		(record.missionId !== undefined && !missionId) ||
		(record.transactionId !== undefined && !transactionId)
	) {
		throw new Error("autoresearch retirement marker is malformed");
	}
	return {
		version: 1,
		slug: record.slug,
		retiredTo: assertRetiredLocation(paths, record.retiredTo),
		...(missionId ? { missionId } : {}),
		...(transactionId ? { transactionId } : {}),
	};
}

async function writeRetirementMarker(
	paths: AutoresearchArtifactPaths,
	marker: AutoresearchRetirementMarker,
	cwd: string,
): Promise<void> {
	await writeTextAtomic(retirementMarkerPath(paths), `${JSON.stringify(marker, null, 2)}\n`, { cwd });
}

async function clearRetirementMarker(paths: AutoresearchArtifactPaths, cwd: string): Promise<void> {
	await removeFileAudited(retirementMarkerPath(paths), { cwd });
}

async function reserveRetiredDir(paths: AutoresearchArtifactPaths, slug: string): Promise<string> {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	await fs.mkdir(paths.retiredRoot, { recursive: true });
	const base = path.join(paths.retiredRoot, `${slug}.${stamp}`);
	for (let attempt = 1; ; attempt += 1) {
		const retiredTo = attempt === 1 ? base : `${base}-${attempt}`;
		try {
			await fs.mkdir(retiredTo);
			return retiredTo;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

async function moveIfPresent(from: string, to: string): Promise<void> {
	try {
		await fs.rename(from, to);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

async function moveMissionArtifacts(paths: AutoresearchArtifactPaths, retiredTo: string): Promise<void> {
	for (const name of AUTORESEARCH_MISSION_ARTIFACTS) {
		await moveIfPresent(path.join(paths.dir, name), path.join(retiredTo, name));
	}
	await moveIfPresent(path.join(paths.dir, AUTORESEARCH_RUNS_SUBDIR), path.join(retiredTo, AUTORESEARCH_RUNS_SUBDIR));
}

/**
 * Move every durable mission artifact aside into a uniquely-reserved directory.
 *
 * The transaction marker is written before the first rename and removed only
 * after the last one, so an interrupted retirement can be completed by any
 * later entry point before it reads or writes the working set.
 */
export async function retireAutoresearchMissionArtifacts(
	paths: AutoresearchArtifactPaths,
	slug: string,
	options: { cwd: string; missionId?: string; beforeMove?: (transaction: { transactionId: string }) => Promise<void> },
): Promise<string> {
	const transactionId = crypto.randomUUID();
	const retiredTo = await reserveRetiredDir(paths, slug);
	await writeRetirementMarker(
		paths,
		{ version: 1, slug, retiredTo, transactionId, ...(options.missionId ? { missionId: options.missionId } : {}) },
		options.cwd,
	);
	await options.beforeMove?.({ transactionId });
	await moveMissionArtifacts(paths, retiredTo);
	await clearRetirementMarker(paths, options.cwd);
	return retiredTo;
}

interface PendingMissionRecovery {
	slug: string;
	missionId?: string;
	createdAt?: string;
	updatedAt?: string;
}

async function readPendingMissionRecovery(
	paths: AutoresearchArtifactPaths,
): Promise<PendingMissionRecovery | undefined> {
	let value: unknown;
	try {
		value = await Bun.file(paths.missionPath).json();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	if (typeof record.slug !== "string" || record.slug.trim() === "") return undefined;
	return {
		slug: record.slug.trim(),
		...(typeof record.missionId === "string" && record.missionId.trim() !== ""
			? { missionId: record.missionId.trim() }
			: {}),
		...(typeof record.createdAt === "string" && record.createdAt.trim() !== ""
			? { createdAt: record.createdAt }
			: {}),
		...(typeof record.updatedAt === "string" && record.updatedAt.trim() !== ""
			? { updatedAt: record.updatedAt }
			: {}),
	};
}

type LegacyClearIntent = "none" | "clear" | "ambiguous";

async function readLegacyClearIntent(
	paths: AutoresearchArtifactPaths,
	mission: PendingMissionRecovery,
): Promise<LegacyClearIntent> {
	let raw: string;
	try {
		raw = await Bun.file(paths.ledgerPath).text();
	} catch (error) {
		if (isEnoent(error)) return "none";
		throw error;
	}
	const lines = raw
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => line.length > 0);
	if (lines.length === 0) return "none";
	let value: unknown;
	try {
		value = JSON.parse(lines[lines.length - 1]!);
	} catch {
		return "none";
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return "none";
	const event = value as Record<string, unknown>;
	if (event.event !== "mission_cleared" || event.slug !== mission.slug) return "none";
	if (mission.missionId !== undefined && event.missionId !== undefined && event.missionId !== mission.missionId)
		return "none";
	const eventTime = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : Number.NaN;
	const missionCreatedAt = mission.createdAt ? Date.parse(mission.createdAt) : Number.NaN;
	if (Number.isFinite(eventTime) && Number.isFinite(missionCreatedAt) && eventTime < missionCreatedAt) return "none";
	const missionUpdatedAt = mission.updatedAt ? Date.parse(mission.updatedAt) : Number.NaN;
	if (!Number.isFinite(eventTime) || !Number.isFinite(missionUpdatedAt)) return "ambiguous";
	// A rewrite after the recorded clear is a live mission, not retirable debris.
	if (missionUpdatedAt > eventTime) return "none";
	// Equal timestamps cannot distinguish the original mission from a same-ms rewrite.
	if (missionUpdatedAt === eventTime) return "ambiguous";
	return "clear";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function missionClearedEventMatches(
	value: unknown,
	slug: string,
	missionId: string | undefined,
	transactionId: string | undefined,
): boolean {
	if (!isRecord(value) || value.event !== "mission_cleared" || value.slug !== slug) return false;
	if (transactionId !== undefined) return value.transactionId === transactionId;
	const existingMissionId =
		typeof value.missionId === "string" && value.missionId.trim() !== "" ? value.missionId.trim() : undefined;
	return missionId === undefined ? existingMissionId === undefined : existingMissionId === missionId;
}

async function readMissionIdForSlug(targetPath: string, slug: string): Promise<string | undefined> {
	let value: unknown;
	try {
		value = await Bun.file(targetPath).json();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	if (!isRecord(value) || value.slug !== slug) return undefined;
	return typeof value.missionId === "string" && value.missionId.trim() !== "" ? value.missionId.trim() : undefined;
}

async function ledgerHasMissionClearedEvent(
	ledgerPath: string,
	slug: string,
	missionId: string | undefined,
	transactionId: string | undefined,
): Promise<boolean> {
	let raw: string;
	try {
		raw = await Bun.file(ledgerPath).text();
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			if (missionClearedEventMatches(JSON.parse(line), slug, missionId, transactionId)) return true;
		} catch {
			// A corrupt append cannot establish the clear event.
		}
	}
	return false;
}

async function ensureMissionClearedRecorded(
	paths: AutoresearchArtifactPaths,
	marker: AutoresearchRetirementMarker,
	cwd: string,
): Promise<void> {
	const missionId = marker.missionId
		? marker.missionId
		: ((await readMissionIdForSlug(paths.missionPath, marker.slug)) ??
			(await readMissionIdForSlug(path.join(marker.retiredTo, "mission.json"), marker.slug)));
	const retiredLedgerPath = path.join(marker.retiredTo, "ledger.jsonl");
	const ledgerPath = (await pathExists(paths.ledgerPath))
		? paths.ledgerPath
		: (await pathExists(retiredLedgerPath))
			? retiredLedgerPath
			: paths.ledgerPath;
	const entry = {
		eventId: crypto.randomUUID(),
		event: "mission_cleared",
		timestamp: new Date().toISOString(),
		slug: marker.slug,
		...(missionId ? { missionId } : {}),
		...(marker.transactionId ? { transactionId: marker.transactionId } : {}),
	};
	await appendJsonlIdempotent(ledgerPath, entry, {
		cwd,
		equals: (_candidate, existing) =>
			missionClearedEventMatches(existing, marker.slug, missionId, marker.transactionId),
	});
	if (!(await ledgerHasMissionClearedEvent(ledgerPath, marker.slug, missionId, marker.transactionId))) {
		throw new Error(
			`autoresearch retirement could not ensure mission_cleared for ${marker.slug} in the outgoing ledger`,
		);
	}
}

/** Finish an interrupted retirement transaction, if one is recorded or a base-era clear ledger intent remains. */
export async function recoverInterruptedAutoresearchRetirement(
	paths: AutoresearchArtifactPaths,
	options: { cwd: string; allowAmbiguousLegacyClear?: boolean },
): Promise<AutoresearchRetirementRecovery> {
	const marker = await readRetirementMarker(paths);
	if (!marker) {
		const mission = await readPendingMissionRecovery(paths);
		if (!mission) return { recovered: false };
		const intent = await readLegacyClearIntent(paths, mission);
		if (intent === "none") return { recovered: false };
		if (intent === "ambiguous" && options.allowAmbiguousLegacyClear !== true) {
			throw new Error(
				`autoresearch mission "${mission.slug}" has an ambiguous base-era clear record that may belong to an earlier retired generation. ` +
					"Run `gjc autoresearch clear` to retire the live mission explicitly.",
			);
		}
		const retiredTo = await retireAutoresearchMissionArtifacts(paths, mission.slug, {
			...options,
			...(mission.missionId ? { missionId: mission.missionId } : {}),
		});
		return { recovered: true, retiredTo };
	}
	await ensureMissionClearedRecorded(paths, marker, options.cwd);
	await fs.mkdir(marker.retiredTo, { recursive: true });
	await moveMissionArtifacts(paths, marker.retiredTo);
	await clearRetirementMarker(paths, options.cwd);
	return { recovered: true, retiredTo: marker.retiredTo };
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.stat(target);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/**
 * Detect leftovers from a pre-marker interrupted retirement: the mission is
 * gone while its ledger/runs/config remain in the live directory.
 */
export async function hasLegacyOrphanedAutoresearchArtifacts(paths: AutoresearchArtifactPaths): Promise<boolean> {
	if (await pathExists(paths.missionPath)) return false;
	if (!(await hasAutoresearchMissionArtifacts(paths))) return false;
	if (await pathExists(paths.ledgerPath)) return true;
	try {
		const retired = await fs.readdir(paths.retiredRoot);
		return retired.length > 0;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** True when any mission artifact remains in the live working directory. */
export async function hasAutoresearchMissionArtifacts(paths: AutoresearchArtifactPaths): Promise<boolean> {
	for (const name of AUTORESEARCH_MISSION_ARTIFACTS) {
		try {
			await fs.stat(path.join(paths.dir, name));
			return true;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	try {
		await fs.stat(path.join(paths.dir, AUTORESEARCH_RUNS_SUBDIR));
		return true;
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	return false;
}
