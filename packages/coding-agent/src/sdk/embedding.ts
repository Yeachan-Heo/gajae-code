import * as fs from "node:fs/promises";
import type { AgentMessage } from "@gajae-code/agent-core";
import {
	buildSessionContext,
	type FileEntry,
	migrateSessionEntries,
	parseSessionEntries,
	RESUME_TRANSCRIPT_MAX_BYTES,
	type SessionEntry,
	type SessionManager,
} from "../session/session-manager";
import type { CreateAgentSessionResult } from "./session";

/** Where a transcript stands on disk relative to one open session's copy of it. */
export interface EmbeddedTranscriptTail {
	/** Newest committed entry: where any surface that opens the transcript now lands. Null when empty. */
	committed: string | null;
	/**
	 * Newest committed entry this session holds. It equals `committed` until another process
	 * appends; after that it names this session's last known position in the file.
	 */
	held: string | null;
}

/** File identity a full tail read was taken against. */
interface TranscriptStamp {
	file: string;
	sessionId: string;
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}
/** The last full read per open session; a later check reuses it while the file's stamp is unchanged. */
const transcriptTails = new WeakMap<SessionManager, { stamp: TranscriptStamp; tail: EmbeddedTranscriptTail }>();

async function stampTranscript(file: string, sessionId: string): Promise<TranscriptStamp | undefined> {
	try {
		const stat = await fs.stat(file, { bigint: true });
		if (!stat.isFile()) return undefined;
		const { dev, ino, size, mtimeNs, ctimeNs } = stat;
		return { file, sessionId, dev, ino, size, mtimeNs, ctimeNs };
	} catch {
		return undefined;
	}
}

function sameStamp(left: TranscriptStamp, right: TranscriptStamp): boolean {
	return (
		left.file === right.file &&
		left.sessionId === right.sessionId &&
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

/**
 * A write in the same timestamp tick as a read can leave every stat field unchanged. A read
 * only vouches for later stamps once it began clearly after the file last changed: 10 ms on
 * filesystems with sub-millisecond timestamps, 2 s on coarse ones (whole-millisecond values).
 * This compares the filesystem's timestamps with this process's wall clock, so a lagging
 * filesystem clock makes the cache best-effort rather than a strict freshness guarantee.
 */
function readAfterSettled(stamp: TranscriptStamp, readStartedNs: bigint): boolean {
	const fine = stamp.ctimeNs % 1_000_000n !== 0n || stamp.mtimeNs % 1_000_000n !== 0n;
	const changed = stamp.ctimeNs > stamp.mtimeNs ? stamp.ctimeNs : stamp.mtimeNs;
	return readStartedNs - changed > (fine ? 10_000_000n : 2_000_000_000n);
}

/**
 * Read the committed transcript without touching the session's cursor, entries or writer state.
 * Undefined when nothing readable is published for this session: absent, unsupported, larger
 * than the eager-read cap, a v1 transcript (whose persisted entries have no stable ids), or a
 * different transcript identity at its path.
 *
 * A repeat check stats the file first and reuses the previous answer while the file's device,
 * inode, size, modification and change times are all unchanged and that answer held the tail.
 * This is a best-effort optimization: a write in the same filesystem timestamp tick as the
 * read, or a filesystem clock that lags this process, can leave every stat field equal, so a
 * repeat check may keep the previous tail until a later stat change. Normal appends and
 * rewrites, including a same-size rewrite that restores the modification time, change the
 * change time and are read again within the cap.
 */
export async function readEmbeddedTranscriptTail(
	session: Pick<CreateAgentSessionResult["session"], "sessionManager">,
): Promise<EmbeddedTranscriptTail | undefined> {
	const manager = session.sessionManager;
	const file = manager.getSessionFile();
	const before = file ? await stampTranscript(file, manager.getSessionId()) : undefined;
	if (before && before.size > BigInt(RESUME_TRANSCRIPT_MAX_BYTES)) {
		transcriptTails.delete(manager);
		return undefined;
	}
	const cached = transcriptTails.get(manager);
	if (
		cached &&
		before &&
		sameStamp(cached.stamp, before) &&
		cached.tail.committed === cached.tail.held &&
		(cached.tail.held === null || manager.lastHeldEntryId([cached.tail.held]) !== null)
	)
		return { ...cached.tail };
	transcriptTails.delete(manager);
	const readStartedNs = BigInt(Date.now()) * 1_000_000n;
	const read = await manager.captureCommittedSnapshot();
	if (read.kind !== "snapshot" || read.snapshot.sessionId !== manager.getSessionId()) return undefined;
	if (read.snapshot.size > RESUME_TRANSCRIPT_MAX_BYTES) return undefined;
	if (read.snapshot.headerVersion === undefined || read.snapshot.headerVersion < 2) return undefined;
	const { entryIds } = read.snapshot;
	const held = manager.lastHeldEntryId(entryIds);
	const tail: EmbeddedTranscriptTail = { committed: entryIds.at(-1) ?? null, held };
	// Remember the read only when nothing changed the file while it ran.
	const after =
		before && read.snapshot.sessionFile === before.file
			? await stampTranscript(before.file, before.sessionId)
			: undefined;
	if (
		before &&
		after &&
		sameStamp(before, after) &&
		after.size === BigInt(read.snapshot.size) &&
		readAfterSettled(after, readStartedNs)
	)
		transcriptTails.set(manager, { stamp: after, tail: { ...tail } });
	return tail;
}

/** The conversation a transcript shows, read without opening a writer. */
export interface EmbeddedTranscriptHistory {
	/** Transcript identity from its header. */
	sessionId: string;
	/** Newest entry: where any surface that opens the transcript lands. Null when empty. */
	tail: string | null;
	/** The entry the messages lead to. */
	leafId: string | null;
	/** That branch's conversation, as an opened session would show it. */
	messages: AgentMessage[];
}

/**
 * Read a transcript's conversation for display without opening a session, taking a writer or
 * migrating the file. `leaf` selects a saved position: it is shown when `whenTail` is still the
 * newest entry, otherwise the newest entry is, exactly as reopening the transcript after another
 * surface appended would land. Without a recorded `whenTail` the position is shown unless it is a
 * strict ancestor of the newest entry (`isEmbeddedAncestor`), which means something was appended
 * after it. An unknown target also falls back to the newest entry. Undefined when the file is
 * absent, larger than a resumable transcript, a v1 transcript (its entry ids are not stable),
 * malformed (such as a message entry without a message), or not a readable transcript.
 * The size cap is enforced on one opened descriptor rather than on a separate path stat.
 * Message bodies are returned as stored, without hydrating blob references.
 */
export async function readEmbeddedTranscriptHistory(
	file: string,
	leaf?: { entryId: string | null; whenTail?: string | null },
): Promise<EmbeddedTranscriptHistory | undefined> {
	try {
		const bytes = await readTranscriptBytes(file);
		if (!bytes) return undefined;
		const entries = parseSessionEntries(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
		return projectHistory(entries, leaf);
	} catch {
		return undefined;
	}
}

async function readTranscriptBytes(file: string): Promise<Uint8Array | undefined> {
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(file, "r");
		const before = await handle.stat();
		if (!before.isFile() || before.size > RESUME_TRANSCRIPT_MAX_BYTES) return undefined;
		const bytes = Buffer.allocUnsafe(before.size);
		let offset = 0;
		while (offset < bytes.length) {
			const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
			if (bytesRead === 0) return undefined;
			offset += bytesRead;
		}
		const after = await handle.stat();
		if (after.size !== before.size) return undefined;
		return bytes;
	} catch {
		return undefined;
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
}

function projectHistory(
	entries: FileEntry[],
	leaf?: { entryId: string | null; whenTail?: string | null },
): EmbeddedTranscriptHistory | undefined {
	const header = entries[0];
	if (header?.type !== "session" || typeof header.id !== "string") return undefined;
	// v1 transcripts have no stable entry ids: migration would mint fresh ids on every read.
	if (header.version === undefined || header.version < 2) return undefined;
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message: unknown = entry.message;
		if (typeof message !== "object" || message === null || typeof (message as { role?: unknown }).role !== "string")
			return undefined;
	}
	// Migration only shapes this in-memory copy; the file is never rewritten here.
	migrateSessionEntries(entries);
	const sessionEntries = entries.filter(
		(entry): entry is SessionEntry => entry.type !== "session" && typeof entry.id === "string",
	);
	const tail = sessionEntries.at(-1)?.id ?? null;
	const target = leaf?.entryId;
	const parents = new Map(sessionEntries.map(entry => [entry.id, entry.parentId]));
	const restore =
		leaf !== undefined &&
		(target === null || sessionEntries.some(entry => entry.id === target)) &&
		(leaf.whenTail === undefined
			? !isEmbeddedAncestor(entryId => parents.get(entryId), target ?? null, tail)
			: leaf.whenTail === tail);
	const leafId = restore ? (target ?? null) : tail;
	return {
		sessionId: header.id,
		tail,
		leafId,
		messages: buildSessionContext(sessionEntries, leafId, undefined, header.id).messages,
	};
}

/**
 * Whether `entryId` lies on the path from the root to `tail` without being `tail` itself; the
 * empty root (`null`) is an ancestor of every entry. `parentOf` answers an entry's parent id
 * (`undefined` for an unknown entry). A view saved before tails were recorded whose position is
 * a strict ancestor of today's tail was at what was then the end of the transcript, so what
 * follows it was appended later; a position on another branch was a deliberate choice.
 */
export function isEmbeddedAncestor(
	parentOf: (entryId: string) => string | null | undefined,
	entryId: string | null,
	tail: string | null,
): boolean {
	if (tail === null || entryId === tail) return false;
	if (entryId === null) return true;
	const seen = new Set<string>();
	for (let current = parentOf(tail); current; current = parentOf(current)) {
		if (current === entryId) return true;
		if (seen.has(current)) return false;
		seen.add(current);
	}
	return false;
}

/**
 * True once the store refused this session's write because another process changed the
 * transcript after this session read it. The refusal lasts for the session's lifetime: reopen
 * the transcript to continue.
 */
export function isEmbeddedAppendRefused(session: Pick<CreateAgentSessionResult["session"], "sessionManager">): boolean {
	return session.sessionManager.getAppendIdentityMismatch() !== undefined;
}
