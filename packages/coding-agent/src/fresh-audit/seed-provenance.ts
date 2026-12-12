/**
 * Provenance of restart seeds. A restart writes a record of its seed into the
 * replaced session's workflow state directory before it sends the seed, and a
 * `fresh-audit-restart` custom message counts as a seed only when such a record
 * names its `seedId` and the digest of its details. Any other message of that
 * type (one an older extension persisted, or a copy with edited details) stays
 * an ordinary custom message: it carries no requests and commits no cleanup.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sessionStateDir } from "../gjc-runtime/session-layout";
import { writeJsonAtomic } from "../gjc-runtime/state-writer";
import { canonicalJson } from "../sdk/broker/canonical-json";
import type { SessionEntry } from "../session/session-manager";
import { FRESH_AUDIT_RESTART_MESSAGE_TYPE } from "./evidence";

const SEED_DIR = "fresh-audit-restart-seeds";
const SEED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The fields of a seed's details that its provenance record binds. */
export interface RestartSeedIdentity {
	seedId: string;
	sourceSessionId: string;
	sourceArtifact: string;
}

interface RestartSeedProvenance {
	version: 1;
	kind: "fresh_audit_restart_seed";
	seedId: string;
	sourceSessionId: string;
	sourceArtifact: string;
	successorSessionId: string;
	/** SHA-256 of the canonical JSON of the seed's details, as persisted. */
	detailsSha256: string;
	createdAt: string;
}

export function newRestartSeedId(): string {
	return randomUUID();
}

/** Digest of seed details in the form a transcript persists them (JSON, undefined fields dropped). */
export function restartSeedDigest(details: unknown): string {
	return createHash("sha256")
		.update(canonicalJson(JSON.parse(JSON.stringify(details))))
		.digest("hex");
}

function provenancePath(cwd: string, sourceSessionId: string, seedId: string): string {
	return path.join(sessionStateDir(path.resolve(cwd), sourceSessionId), SEED_DIR, `${seedId}.json`);
}

/** Record `details` as a seed this restart wrote; call before the seed is sent. */
export async function recordRestartSeedProvenance(
	cwd: string,
	details: RestartSeedIdentity,
	successorSessionId: string,
): Promise<void> {
	if (!SEED_ID.test(details.seedId)) throw new Error(`invalid restart seed id: ${details.seedId}`);
	const record: RestartSeedProvenance = {
		version: 1,
		kind: "fresh_audit_restart_seed",
		seedId: details.seedId,
		sourceSessionId: details.sourceSessionId,
		sourceArtifact: details.sourceArtifact,
		successorSessionId,
		detailsSha256: restartSeedDigest(details),
		createdAt: new Date().toISOString(),
	};
	await writeJsonAtomic(provenancePath(cwd, details.sourceSessionId, details.seedId), record, {
		cwd,
		audit: { category: "state", verb: "write", owner: "gjc-runtime", sessionId: details.sourceSessionId },
	});
}

/**
 * Read a provenance record without following a link anywhere below the
 * project directory. The transcript names the source session and seed, so a
 * link planted on that path must not lead the read to another file.
 */
async function readProvenanceRecord(cwd: string, sourceSessionId: string, seedId: string): Promise<unknown> {
	const base = path.resolve(cwd);
	const file = provenancePath(cwd, sourceSessionId, seedId);
	const parts = path.relative(base, file).split(path.sep);
	if (parts.includes("..") || path.isAbsolute(parts[0] ?? "")) throw new Error("provenance path leaves the project");
	let current = base;
	for (const [index, part] of parts.entries()) {
		current = path.join(current, part);
		const stat = await fs.lstat(current);
		if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
			throw new Error(`provenance path is a link or not a plain entry: ${current}`);
		}
	}
	const handle = await fs.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
	try {
		if (!(await handle.stat()).isFile()) throw new Error(`provenance record is not a regular file: ${file}`);
		return JSON.parse(await handle.readFile("utf8")) as unknown;
	} finally {
		await handle.close();
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `details` are exactly those of a seed a restart recorded. Unreadable provenance is not trusted. */
export async function isRecordedRestartSeed(cwd: string, details: unknown): Promise<boolean> {
	if (!isRecord(details)) return false;
	const { seedId, sourceSessionId, sourceArtifact } = details;
	if (typeof seedId !== "string" || !SEED_ID.test(seedId)) return false;
	if (typeof sourceSessionId !== "string" || typeof sourceArtifact !== "string") return false;
	try {
		const record = await readProvenanceRecord(cwd, sourceSessionId, seedId);
		return (
			isRecord(record) &&
			record.version === 1 &&
			record.kind === "fresh_audit_restart_seed" &&
			record.seedId === seedId &&
			record.sourceSessionId === sourceSessionId &&
			record.sourceArtifact === sourceArtifact &&
			record.detailsSha256 === restartSeedDigest(details)
		);
	} catch {
		return false;
	}
}

/** Ids with recorded provenance before redaction; request extraction checks their transcript order separately. */
export async function recordedRestartSeeds(cwd: string, entries: readonly SessionEntry[]): Promise<Set<string>> {
	const trusted = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== FRESH_AUDIT_RESTART_MESSAGE_TYPE) continue;
		if (await isRecordedRestartSeed(cwd, entry.details)) trusted.add(entry.id);
	}
	return trusted;
}
