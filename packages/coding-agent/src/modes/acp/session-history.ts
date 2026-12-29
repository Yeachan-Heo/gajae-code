/**
 * ACP `session/list` is the saved-conversation-history surface (issue #7565).
 *
 * The broker index only retains sessions whose last event is inside its retention
 * window (`DEFAULT_SESSION_RETENTION_MAX_AGE_MS`), so the ACP layer merges the index
 * rows with the readonly managed-transcript scan that `session/load` and
 * `session/resume` already resolve through (`session.list` + `resolveSessionId`).
 * Only transcripts that lookup would resolve are listed, so every row stays openable.
 *
 * Pagination serves one immutable snapshot per traversal: the first page pays for the
 * index read and the transcript scan, every continuation page is a slice of that
 * snapshot plus bounded metadata reads for the rows it returns.
 */
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { SessionInfo } from "@agentclientprotocol/sdk/unstable";
import { AcpSdkAdapterError } from "../../sdk/acp";
import { resolveRecentSessionScopes } from "../../sdk/lifecycle/recent-sessions";
import {
	type ListManagedSessionCandidatesResult,
	listManagedSessionCandidates,
	type ManagedSessionScope,
	resolveManagedSessionScope,
} from "../../sdk/session-directory";
import { readSessionMetadata } from "../../sdk/session-readonly/metadata";
import { identityFor } from "../../sdk/session-readonly/scope";
import type { SessionStorageStat } from "../../sdk/session-readonly/storage";
import { loadHostSessionStorage, readHostSessionStorageIdentity } from "../../session/host-session-storage";
import { isConfinedScope } from "../../session/session-confinement";
import type { SessionStorage } from "../../session/session-storage";

export const ACP_SESSION_PAGE_SIZE = 50;
export const ACP_SESSION_LIST_CURSOR_TTL_MS = 15 * 60 * 1_000;
/** Concurrent traversals retained per ACP connection; the oldest is evicted first. */
export const ACP_SESSION_LIST_MAX_SNAPSHOTS = 16;
const ACP_SESSION_TITLE_MAX_CHARS = 120;

/** A broker index row narrowed to what the history listing needs. */
export interface AcpIndexedSessionRow {
	sessionId: string;
	cwd: string;
	title?: string;
	/** Latest activity known for the indexed session, epoch ms. */
	activityMs?: number;
	/** Retained terminal index row, which only a saved transcript can make openable. */
	terminal?: boolean;
}

/** A saved transcript that the ACP load/resume lookup resolves to exactly one file. */
export interface AcpSavedTranscriptRow {
	sessionId: string;
	cwd: string;
	path: string;
	mtimeMs: number;
}

export interface AcpSessionHistoryRow {
	sessionId: string;
	cwd: string;
	title?: string;
	activityMs?: number;
	transcriptPath?: string;
}

/**
 * Keep only candidates the broker's `resolveSessionId` lookup accepts: exactly one owned
 * file for the id, no invalid candidate claiming the id, and a complete file identity.
 */
function resolvableTranscripts(
	listed: Extract<ListManagedSessionCandidatesResult, { kind: "complete" }>,
	cwd: string,
): { rows: AcpSavedTranscriptRow[]; confinedSessionIds: Set<string> } {
	const invalidIds = new Set(listed.invalid.flatMap(candidate => candidate.sessionId ?? []));
	const counts = new Map<string, number>();
	for (const candidate of listed.owned) counts.set(candidate.sessionId, (counts.get(candidate.sessionId) ?? 0) + 1);
	const rows: AcpSavedTranscriptRow[] = [];
	const confinedSessionIds = new Set<string>();
	for (const candidate of listed.owned) {
		if (
			counts.get(candidate.sessionId) !== 1 ||
			invalidIds.has(candidate.sessionId) ||
			candidate.identity.nlink === undefined ||
			candidate.identity.ctimeNs === undefined
		)
			continue;
		// A confined transcript cannot be opened by a lifecycle host; hide both the
		// transcript row and any matching broker index row before metadata projection.
		if (isConfinedScope(candidate)) {
			confinedSessionIds.add(candidate.sessionId);
			continue;
		}
		rows.push({
			sessionId: candidate.sessionId,
			cwd,
			path: candidate.path,
			mtimeMs: candidate.identity.mtimeMs,
		});
	}
	return { rows, confinedSessionIds };
}

async function scanScope(
	scope: ManagedSessionScope,
	cwd: string,
): Promise<{ rows: AcpSavedTranscriptRow[]; confinedSessionIds: Set<string> }> {
	const listed = await listManagedSessionCandidates({ scope });
	if (listed.kind !== "complete")
		throw new AcpSdkAdapterError("unavailable", `Saved ACP sessions could not be listed: ${listed.message}`);
	return resolvableTranscripts(listed, cwd);
}

const HOST_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ACP_HOST_TRANSCRIPT_HEADER_MAX_BYTES = 64 * 1024;

async function loadAcpHostSessionStorage(
	agentDir: string | undefined,
	brokerVerifiedModule?: string,
	brokerVerifiedIdentity?: string,
): Promise<SessionStorage | undefined> {
	if (brokerVerifiedModule !== undefined && agentDir === undefined)
		throw new AcpSdkAdapterError(
			"unavailable",
			"Saved ACP sessions could not be listed: the broker's host session store cannot be verified without an agent directory.",
		);
	const loading = loadHostSessionStorage(undefined, {
		...(brokerVerifiedModule !== undefined ? { brokerVerifiedModule } : {}),
		failOnRejected: true,
	});
	if (!loading) return undefined;
	let storage: SessionStorage;
	try {
		storage = await loading;
	} catch (error) {
		throw new AcpSdkAdapterError(
			"unavailable",
			`Saved ACP sessions could not be listed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (brokerVerifiedModule !== undefined) {
		const observed = readHostSessionStorageIdentity(storage, agentDir!);
		if (brokerVerifiedIdentity === undefined || observed === undefined || observed !== brokerVerifiedIdentity)
			throw new AcpSdkAdapterError(
				"unavailable",
				"Saved ACP sessions could not be listed: this process does not resolve the broker's effective host session store.",
			);
	}
	return storage;
}

/** Bounded header read; full transcript snapshots are never used for enumeration. */
async function readHostTranscriptHeader(
	storage: SessionStorage,
	file: string,
): Promise<{ header: { type?: unknown; id?: unknown; cwd?: unknown }; stat: SessionStorageStat } | undefined> {
	let stat: SessionStorageStat;
	try {
		stat = storage.statSync(file);
	} catch {
		return undefined;
	}
	if (!stat.isFile || stat.size <= 0) return undefined;
	let bytes: Uint8Array | undefined;
	let observedStat = stat;
	if (typeof storage.readRangeSync === "function") {
		try {
			const length = Math.min(stat.size, ACP_HOST_TRANSCRIPT_HEADER_MAX_BYTES);
			const range = storage.readRangeSync(file, 0, length);
			bytes = range.bytes;
			observedStat = range.stat;
		} catch {
			bytes = undefined;
		}
	}
	if (!bytes) {
		try {
			const prefix = await storage.readTextPrefix(file, ACP_HOST_TRANSCRIPT_HEADER_MAX_BYTES);
			bytes = Buffer.from(prefix, "utf8");
		} catch {
			return undefined;
		}
	}
	const newline = bytes.indexOf(0x0a);
	if (newline < 0 || !observedStat.isFile) return undefined;
	const lineBytes = bytes.subarray(0, newline);
	if (lineBytes.byteLength > ACP_HOST_TRANSCRIPT_HEADER_MAX_BYTES) return undefined;
	let header: { type?: unknown; id?: unknown; cwd?: unknown };
	try {
		header = JSON.parse(Buffer.from(lineBytes).toString("utf8"));
	} catch {
		return undefined;
	}
	return { header, stat: observedStat };
}

function hostWorkspaceIdentity(cwd: string) {
	try {
		const identity = identityFor(cwd);
		return identity.ok ? identity : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Saved transcripts the configured host store holds. Each row is admitted by the same
 * header workspace/session-id checks as the broker's exact lookup, and ids that would
 * be ambiguous within a workspace are omitted. No plaintext managed file is consulted.
 */
async function listHostStoredTranscripts(
	input: {
		agentDir: string;
		cwd?: string;
		canonicalCwd?: string;
	},
	storage: SessionStorage,
): Promise<AcpSavedTranscriptRow[]> {
	const root = path.resolve(input.agentDir, "sessions");
	const requestedIdentity = input.cwd === undefined ? undefined : hostWorkspaceIdentity(input.cwd);
	if (input.cwd !== undefined && requestedIdentity === undefined) return [];
	let files: string[];
	try {
		files = storage.listFilesSync(root, "*.jsonl");
	} catch (error) {
		throw new AcpSdkAdapterError(
			"unavailable",
			`Saved ACP sessions could not be listed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const candidates: Array<{
		row: AcpSavedTranscriptRow;
		workspaceKey: string;
		sessionId: string;
	}> = [];
	for (const file of files) {
		const resolvedFile = path.resolve(file);
		const relative = path.relative(root, resolvedFile);
		if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative) || !resolvedFile.endsWith(".jsonl"))
			continue;
		const parsed = await readHostTranscriptHeader(storage, resolvedFile);
		if (!parsed) continue;
		const { header } = parsed;
		if (
			header.type !== "session" ||
			typeof header.id !== "string" ||
			!HOST_SESSION_ID.test(header.id) ||
			typeof header.cwd !== "string"
		)
			continue;
		const workspace = hostWorkspaceIdentity(header.cwd);
		if (!workspace) continue;
		if (
			requestedIdentity &&
			(workspace.platform !== requestedIdentity.platform ||
				workspace.canonicalPath !== requestedIdentity.canonicalPath)
		)
			continue;
		candidates.push({
			row: {
				sessionId: header.id,
				cwd: requestedIdentity ? (input.canonicalCwd ?? requestedIdentity.canonicalPath) : workspace.canonicalPath,
				path: resolvedFile,
				mtimeMs: parsed.stat.mtimeMs,
			},
			workspaceKey: `${workspace.platform}\0${workspace.canonicalPath}`,
			sessionId: header.id,
		});
	}
	const counts = new Map<string, number>();
	for (const candidate of candidates) {
		const key = `${candidate.workspaceKey}\0${candidate.sessionId}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return candidates
		.filter(candidate => counts.get(`${candidate.workspaceKey}\0${candidate.sessionId}`) === 1)
		.map(candidate => candidate.row);
}

/**
 * List openable saved transcripts. With a cwd, only that workspace's managed scope is
 * read and rows carry `canonicalCwd`; a cwd with no resolvable scope has no openable
 * transcripts. Without a cwd, every validated workspace scope under the agent's
 * session root is read and rows carry the scope's canonical workspace path.
 */
export interface AcpSavedTranscriptListing {
	transcripts: AcpSavedTranscriptRow[];
	/** Confined managed transcripts, whose listing rows and index rows must stay hidden. */
	confinedSessionIds: Set<string>;
	/** The configured host store is authoritative over managed plaintext transcripts. */
	hostStored: boolean;
}

export async function listAcpSavedTranscripts(input: {
	agentDir: string;
	cwd?: string;
	canonicalCwd?: string;
	/** Broker-verified module the connected broker published; trusted across dotenv rejection. */
	brokerVerifiedModule?: string;
	/** Effective-store identity the broker published for that module. */
	brokerVerifiedIdentity?: string;
}): Promise<AcpSavedTranscriptListing> {
	const hostStorage = await loadAcpHostSessionStorage(
		input.agentDir,
		input.brokerVerifiedModule,
		input.brokerVerifiedIdentity,
	);
	// A configured host store is authoritative: managed plaintext files are not candidates.
	if (hostStorage)
		return {
			transcripts: await listHostStoredTranscripts(input, hostStorage),
			confinedSessionIds: new Set(),
			hostStored: true,
		};
	if (input.cwd !== undefined) {
		const resolved = await resolveManagedSessionScope({ cwd: input.cwd, agentDir: input.agentDir });
		if (resolved.kind !== "resolved") return { transcripts: [], confinedSessionIds: new Set(), hostStored: false };
		const scanned = await scanScope(resolved.scope, input.canonicalCwd ?? resolved.scope.canonicalCwd);
		return { transcripts: scanned.rows, confinedSessionIds: scanned.confinedSessionIds, hostStored: false };
	}
	const scopes = await resolveRecentSessionScopes({ agentDir: input.agentDir, allWorkspaces: true });
	if (scopes.kind !== "complete")
		throw new AcpSdkAdapterError("unavailable", `Saved ACP sessions could not be listed: ${scopes.message}`);
	const transcripts: AcpSavedTranscriptRow[] = [];
	const confinedSessionIds = new Set<string>();
	for (const scope of scopes.scopes) {
		const scanned = await scanScope(scope, scope.canonicalCwd);
		transcripts.push(...scanned.rows);
		for (const sessionId of scanned.confinedSessionIds) confinedSessionIds.add(sessionId);
	}
	return { transcripts, confinedSessionIds, hostStored: false };
}

function compareHistoryRows(left: AcpSessionHistoryRow, right: AcpSessionHistoryRow): number {
	if (left.activityMs !== right.activityMs) {
		if (left.activityMs === undefined) return 1;
		if (right.activityMs === undefined) return -1;
		return right.activityMs - left.activityMs;
	}
	return left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0;
}

function maxActivity(left: number | undefined, right: number | undefined): number | undefined {
	if (left === undefined) return right;
	if (right === undefined) return left;
	return Math.max(left, right);
}

/**
 * Merge index rows and saved transcripts into one row per session id, ordered by last
 * activity (newest first; ties and rows without activity by session id).
 *
 * `indexedIds` names every id the broker index holds, including rows filtered out by
 * cwd: the index is the authority for a session's workspace, so a transcript whose id
 * the index places elsewhere is not re-listed under another cwd.
 */
export function mergeAcpSessionHistory(
	indexed: readonly AcpIndexedSessionRow[],
	indexedIds: ReadonlySet<string>,
	transcripts: readonly AcpSavedTranscriptRow[],
	options: { hostStored?: boolean } = {},
): AcpSessionHistoryRow[] {
	const rows = new Map<string, AcpSessionHistoryRow>();
	const transcriptsById = new Map<string, AcpSavedTranscriptRow[]>();
	for (const transcript of transcripts) {
		const group = transcriptsById.get(transcript.sessionId);
		if (group) group.push(transcript);
		else transcriptsById.set(transcript.sessionId, [transcript]);
	}
	const omittedTerminalIds = new Set<string>();
	for (const row of indexed) {
		if (rows.has(row.sessionId)) continue;
		if (
			options.hostStored &&
			row.terminal &&
			!transcriptsById.get(row.sessionId)?.some(transcript => transcript.cwd === row.cwd)
		) {
			// The configured host store is authoritative for saved transcripts, so a retained
			// terminal index row the store cannot resolve would advertise an unopenable session.
			omittedTerminalIds.add(row.sessionId);
			continue;
		}
		rows.set(row.sessionId, {
			sessionId: row.sessionId,
			cwd: row.cwd,
			...(row.title ? { title: row.title } : {}),
			...(row.activityMs === undefined ? {} : { activityMs: row.activityMs }),
		});
	}
	for (const [sessionId, group] of transcriptsById) {
		const indexedRow = rows.get(sessionId);
		// An indexed session keeps its own workspace; only that scope's transcript joins it.
		const candidates = indexedRow ? group.filter(transcript => transcript.cwd === indexedRow.cwd) : group;
		if (!indexedRow && indexedIds.has(sessionId) && !omittedTerminalIds.has(sessionId)) continue;
		// The same id saved under two workspaces lists the most recent copy.
		const newest = candidates.reduce<AcpSavedTranscriptRow | undefined>(
			(best, transcript) => (best === undefined || transcript.mtimeMs > best.mtimeMs ? transcript : best),
			undefined,
		);
		if (!newest) continue;
		if (indexedRow) {
			indexedRow.transcriptPath = newest.path;
			indexedRow.activityMs = maxActivity(indexedRow.activityMs, newest.mtimeMs);
			continue;
		}
		rows.set(sessionId, {
			sessionId,
			cwd: newest.cwd,
			activityMs: newest.mtimeMs,
			transcriptPath: newest.path,
		});
	}
	return [...rows.values()].sort(compareHistoryRows);
}

function oneLineTitle(text: string): string | undefined {
	const line = text.replace(/\s+/gu, " ").trim();
	if (!line) return undefined;
	const chars = [...line];
	return chars.length > ACP_SESSION_TITLE_MAX_CHARS
		? `${chars.slice(0, ACP_SESSION_TITLE_MAX_CHARS - 1).join("")}…`
		: line;
}

/**
 * Render one page of rows as ACP `SessionInfo`. Live metadata published by this
 * connection names a row first, then the index title, then the transcript title or
 * first user message, then the session id. `updatedAt` is the snapshot activity the
 * rows were ordered by.
 */
export async function acpSessionInfos(
	rows: readonly AcpSessionHistoryRow[],
	liveMetadata: ReadonlyMap<string, { title?: string }>,
	options: {
		agentDir?: string;
		brokerVerifiedModule?: string;
		brokerVerifiedIdentity?: string;
	} = {},
): Promise<SessionInfo[]> {
	const unnamed = rows.filter(row => !liveMetadata.get(row.sessionId)?.title && !row.title && row.transcriptPath);
	const transcriptTitles = new Map<string, string>();
	if (unnamed.length > 0) {
		const hostStorage = await loadAcpHostSessionStorage(
			options.agentDir,
			options.brokerVerifiedModule,
			options.brokerVerifiedIdentity,
		);
		for (const info of await readSessionMetadata(
			unnamed.map(row => row.transcriptPath!),
			hostStorage,
		)) {
			const title =
				(info.title ? oneLineTitle(info.title) : undefined) ??
				(info.messageCount > 0 ? oneLineTitle(info.firstMessage) : undefined);
			if (title) transcriptTitles.set(info.path, title);
		}
	}
	return rows.map(row => ({
		sessionId: row.sessionId,
		cwd: row.cwd,
		title:
			liveMetadata.get(row.sessionId)?.title ||
			row.title ||
			(row.transcriptPath ? transcriptTitles.get(row.transcriptPath) : undefined) ||
			row.sessionId,
		...(row.activityMs === undefined ? {} : { updatedAt: new Date(row.activityMs).toISOString() }),
	}));
}

interface AcpSessionListSnapshot {
	cwd: string | undefined;
	rows: readonly AcpSessionHistoryRow[];
	hostSessionStorageModule?: string;
	hostSessionStorageIdentity?: string;
	expiresAt: number;
}

export interface AcpSessionListPage {
	rows: readonly AcpSessionHistoryRow[];
	nextCursor?: string;
	hostSessionStorageModule?: string;
	hostSessionStorageIdentity?: string;
}

/**
 * Opaque `session/list` cursors over immutable per-traversal snapshots. A cursor is
 * `<snapshot>.<offset>`, so a retried page request returns the same rows. Rows never
 * move between pages of one traversal; a new traversal starts without a cursor.
 */
export class AcpSessionListCursors {
	readonly #snapshots = new Map<string, AcpSessionListSnapshot>();
	readonly #now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	start(
		cwd: string | undefined,
		rows: readonly AcpSessionHistoryRow[],
		hostSessionStorageModule?: string,
		hostSessionStorageIdentity?: string,
	): AcpSessionListPage {
		if (rows.length <= ACP_SESSION_PAGE_SIZE)
			return {
				rows,
				...(hostSessionStorageModule ? { hostSessionStorageModule } : {}),
				...(hostSessionStorageIdentity ? { hostSessionStorageIdentity } : {}),
			};
		this.#prune();
		const token = randomUUID();
		const snapshot: AcpSessionListSnapshot = {
			cwd,
			rows,
			...(hostSessionStorageModule ? { hostSessionStorageModule } : {}),
			...(hostSessionStorageIdentity ? { hostSessionStorageIdentity } : {}),
			expiresAt: this.#now() + ACP_SESSION_LIST_CURSOR_TTL_MS,
		};
		this.#snapshots.set(token, snapshot);
		while (this.#snapshots.size > ACP_SESSION_LIST_MAX_SNAPSHOTS) {
			const oldest = this.#snapshots.keys().next().value;
			if (oldest === undefined) break;
			this.#snapshots.delete(oldest);
		}
		return this.#page(token, snapshot, 0);
	}

	resume(cursor: string, cwd: string | undefined): AcpSessionListPage {
		const match = /^([0-9a-f-]{36})\.(\d{1,9})$/u.exec(cursor);
		const snapshot = match ? this.#snapshots.get(match[1]) : undefined;
		if (!match || !snapshot || snapshot.expiresAt <= this.#now()) {
			if (match) this.#snapshots.delete(match[1]);
			throw new AcpSdkAdapterError(
				"invalid_input",
				`Invalid or expired ACP session cursor: ${cursor}. Restart session/list without a cursor.`,
			);
		}
		if (snapshot.cwd !== cwd)
			throw new AcpSdkAdapterError("invalid_input", "ACP session cursor was issued for a different cwd.");
		const offset = Number(match[2]);
		if (offset <= 0 || offset >= snapshot.rows.length)
			throw new AcpSdkAdapterError("invalid_input", `Invalid ACP session cursor: ${cursor}`);
		return this.#page(match[1], snapshot, offset);
	}

	clear(): void {
		this.#snapshots.clear();
	}

	#page(token: string, snapshot: AcpSessionListSnapshot, offset: number): AcpSessionListPage {
		const end = offset + ACP_SESSION_PAGE_SIZE;
		return {
			rows: snapshot.rows.slice(offset, end),
			...(end < snapshot.rows.length ? { nextCursor: `${token}.${end}` } : {}),
			...(snapshot.hostSessionStorageModule ? { hostSessionStorageModule: snapshot.hostSessionStorageModule } : {}),
			...(snapshot.hostSessionStorageIdentity
				? { hostSessionStorageIdentity: snapshot.hostSessionStorageIdentity }
				: {}),
		};
	}

	#prune(): void {
		const now = this.#now();
		for (const [token, snapshot] of this.#snapshots) if (snapshot.expiresAt <= now) this.#snapshots.delete(token);
	}
}
