import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@gajae-code/agent-core";
import { isRecord } from "@gajae-code/utils";
import { inspectSessionSchema } from "../session/internal/bounded-transcript";
import { resumeManagedSpillDeletion } from "../session/internal/managed-session-scope";
import {
	buildSessionContext,
	type FileEntry,
	type ForkPublication,
	migrateSessionEntries,
	RESUME_TRANSCRIPT_MAX_BYTES,
	type RestartSeedProjectionPolicy,
	type SessionEntry,
	SessionManager,
} from "../session/session-manager";
import { type SessionOwnerSurface, sessionOwnerSurface } from "../session/session-ownership";
import {
	FileSessionStorage,
	SessionDeleteVerificationError,
	type SessionStorageFileIdentity,
} from "../session/session-storage";
import type { CreateAgentSessionResult } from "./session";
import { parseStoredSessionEntriesStrict } from "./session-readonly/format";
import { readSessionMetadata } from "./session-readonly/metadata";

function embeddedOwnership(owner: { readonly surface: SessionOwnerSurface } | undefined): {
	surface: SessionOwnerSurface;
} {
	return { surface: owner?.surface ?? sessionOwnerSurface() };
}

/** Read-only previews may traverse unknown entry kinds without displaying their contents. */
export interface EmbeddedTranscriptReadOptions {
	unknownEntries?: "topology";
}

/** A transcript header's identity, without conversation text or session-management state. */
export interface EmbeddedSessionMetadata {
	readonly id: string;
	readonly cwd: string;
	readonly title?: string;
}

/** Read one transcript's header metadata without opening a session or exposing its messages. */
export async function readEmbeddedSessionMetadata(file: string): Promise<EmbeddedSessionMetadata | undefined> {
	const [metadata] = await readSessionMetadata([file]);
	if (!metadata) return undefined;
	return { id: metadata.id, cwd: metadata.cwd, ...(metadata.title === undefined ? {} : { title: metadata.title }) };
}

/** Where a transcript stands on disk relative to one open session's copy of it. */
export interface EmbeddedTranscriptTail {
	/** Newest committed entry: where any surface that opens the transcript now lands. Null when empty. */
	committed: string | null;
	/**
	 * Newest committed entry this session holds. It equals `committed` until another process
	 * appends; after that it names this session's last known position in the file.
	 */
	held: string | null;
	/** An unsupported entry was observed. Matching tail IDs do not imply the writer can resume. */
	unknownEntries?: true;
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

interface BoundedTranscriptRead {
	bytes: Uint8Array;
	dev: bigint;
	ino: bigint;
	size: number;
	mtimeNs: bigint;
	ctimeNs: bigint;
}

function isValidTranscriptId(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function validatedSessionEntries(entries: FileEntry[]): SessionEntry[] | undefined {
	const seenIds = new Set<string>();
	const sessionEntries: SessionEntry[] = [];
	for (let index = 1; index < entries.length; index++) {
		const entry = entries[index];
		if (entry.type === "session" || !isValidTranscriptId(entry.id) || seenIds.has(entry.id)) return undefined;
		seenIds.add(entry.id);
		sessionEntries.push(entry);
	}
	return sessionEntries;
}

/**
 * Read a transcript from one nonblocking descriptor, bounded before allocation and during reads.
 * A FIFO, device, oversized file, or file that changes while it is read yields undefined.
 */
async function readBoundedTranscript(file: string): Promise<BoundedTranscriptRead | undefined> {
	let handle: fs.FileHandle | undefined;
	try {
		const flags = fsConstants.O_RDONLY | (process.platform === "win32" ? 0 : (fsConstants.O_NONBLOCK ?? 0));
		handle = await fs.open(file, flags);
		const before = await handle.stat({ bigint: true });
		if (!before.isFile() || before.size > BigInt(RESUME_TRANSCRIPT_MAX_BYTES)) return undefined;
		const size = Number(before.size);
		const bytes = Buffer.allocUnsafe(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
			if (bytesRead === 0) return undefined;
			offset += bytesRead;
		}
		const after = await handle.stat({ bigint: true });
		if (
			after.dev !== before.dev ||
			after.ino !== before.ino ||
			after.size !== before.size ||
			after.mtimeNs !== before.mtimeNs ||
			after.ctimeNs !== before.ctimeNs
		)
			return undefined;
		return { bytes, dev: before.dev, ino: before.ino, size, mtimeNs: before.mtimeNs, ctimeNs: before.ctimeNs };
	} catch {
		return undefined;
	} finally {
		if (handle) await handle.close().catch(() => {});
	}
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
	options?: EmbeddedTranscriptReadOptions,
): Promise<EmbeddedTranscriptTail | undefined> {
	const manager = session.sessionManager;
	const file = manager.getSessionFile();
	const sessionId = manager.getSessionId();
	const generation = manager.getSessionIdentityGeneration();
	const current = () =>
		session.sessionManager === manager &&
		manager.getSessionIdentityGeneration() === generation &&
		manager.getSessionId() === sessionId &&
		manager.getSessionFile() === file;
	const before = file ? await stampTranscript(file, sessionId) : undefined;
	if (!current()) return undefined;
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
	if (!file) return undefined;
	const readStartedNs = BigInt(Date.now()) * 1_000_000n;
	const read = await readBoundedTranscript(file);
	if (!read || !current()) return undefined;
	let entries: FileEntry[];
	try {
		entries = parseStoredSessionEntriesStrict<FileEntry>(
			new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
		);
	} catch {
		return undefined;
	}
	const header = entries[0];
	if (header?.type !== "session" || !isValidTranscriptId(header.id) || header.id !== sessionId) return undefined;
	if (header.version === undefined || header.version < 2) return undefined;
	const schema = inspectSessionSchema(entries);
	if (!schema || (schema === "unknown" && options?.unknownEntries !== "topology")) return undefined;
	const sessionEntries = validatedSessionEntries(entries);
	if (!sessionEntries) return undefined;
	const entryIds = sessionEntries.map(entry => entry.id);
	const held = manager.lastHeldEntryId(entryIds);
	const tail: EmbeddedTranscriptTail = { committed: entryIds.at(-1) ?? null, held };
	// Never serve a topology-only result to a subsequent strict reader.
	if (schema === "unknown") return { ...tail, unknownEntries: true };
	const after: TranscriptStamp = {
		file,
		sessionId,
		dev: read.dev,
		ino: read.ino,
		size: BigInt(read.size),
		mtimeNs: read.mtimeNs,
		ctimeNs: read.ctimeNs,
	};
	if (readAfterSettled(after, readStartedNs)) transcriptTails.set(manager, { stamp: after, tail: { ...tail } });
	return tail;
}

export type { RestartSeedProjectionPolicy } from "../session/session-manager";

/** The conversation a transcript shows, read without opening a writer. */
export interface EmbeddedTranscriptHistory {
	/** Transcript identity from its header. */
	sessionId: string;
	/** Newest entry: where any surface that opens the transcript lands. Null when empty. */
	tail: string | null;
	/** The entry the messages lead to. */
	leafId: string | null;
	/** The transcript contains unrecognized entry kinds whose payloads were not projected. */
	unknownEntries?: true;
	/** Present only when the selected conversation omitted a reserved restart seed, verified or not. */
	restartSeedOmitted?: true;
	/** That branch's conversation, excluding restart seeds not verified under the supplied policy. */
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
 * Message bodies are returned as stored, without hydrating blob references. Fresh-audit restart
 * seeds require an explicit trusted absolute agentDir and mask (undefined when disabled).
 * Seeds failing receipt or masking checks are omitted.
 */
export async function readEmbeddedTranscriptHistory(
	file: string,
	leaf?: { entryId: string | null; whenTail?: string | null },
	restartSeedPolicy?: RestartSeedProjectionPolicy,
	options?: EmbeddedTranscriptReadOptions,
): Promise<EmbeddedTranscriptHistory | undefined> {
	try {
		const read = await readBoundedTranscript(file);
		if (!read) return undefined;
		const entries = parseStoredSessionEntriesStrict<FileEntry>(
			new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
		);
		return projectHistory(entries, leaf, restartSeedPolicy, options);
	} catch {
		return undefined;
	}
}

function isTextBlock(block: Record<string, unknown>): boolean {
	return block.type === "text" && typeof block.text === "string";
}

function isImageBlock(block: Record<string, unknown>): boolean {
	return block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string";
}

function isUserBlocks(value: unknown): boolean {
	return Array.isArray(value) && value.every(block => isRecord(block) && (isTextBlock(block) || isImageBlock(block)));
}

function isUserContent(value: unknown): boolean {
	return typeof value === "string" || isUserBlocks(value);
}

function isAssistantBlock(value: unknown): boolean {
	if (!isRecord(value)) return false;
	switch (value.type) {
		case "text":
			return isTextBlock(value);
		case "thinking":
			return typeof value.thinking === "string";
		case "redactedThinking":
			return typeof value.data === "string";
		case "toolCall":
			return typeof value.id === "string" && typeof value.name === "string" && isRecord(value.arguments);
		default:
			return false;
	}
}

function hasUsageBuckets(value: unknown): value is Record<string, unknown> {
	return isRecord(value) && ["input", "output", "cacheRead", "cacheWrite"].every(key => Number.isFinite(value[key]));
}

function isValidTranscriptMessage(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (typeof value.role !== "string" || !Number.isFinite(value.timestamp)) return false;
	switch (value.role) {
		case "user":
		case "developer":
			return isUserContent(value.content);
		case "assistant":
			return (
				typeof value.api === "string" &&
				typeof value.provider === "string" &&
				typeof value.model === "string" &&
				typeof value.stopReason === "string" &&
				["stop", "length", "toolUse", "error", "aborted"].includes(value.stopReason) &&
				hasUsageBuckets(value.usage) &&
				Number.isFinite(value.usage.totalTokens) &&
				hasUsageBuckets(value.usage.cost) &&
				Number.isFinite(value.usage.cost.total) &&
				Array.isArray(value.content) &&
				value.content.every(isAssistantBlock)
			);
		case "toolResult":
			return (
				typeof value.toolCallId === "string" &&
				typeof value.toolName === "string" &&
				typeof value.isError === "boolean" &&
				isUserBlocks(value.content)
			);
		case "custom":
		case "hookMessage":
			return (
				typeof value.customType === "string" && typeof value.display === "boolean" && isUserContent(value.content)
			);
		case "bashExecution":
		case "pythonExecution":
			return (
				typeof (value.role === "bashExecution" ? value.command : value.code) === "string" &&
				typeof value.output === "string" &&
				(value.exitCode === undefined || typeof value.exitCode === "number") &&
				typeof value.cancelled === "boolean" &&
				typeof value.truncated === "boolean"
			);
		case "branchSummary":
			return typeof value.summary === "string" && typeof value.fromId === "string";
		case "compactionSummary":
			return typeof value.summary === "string" && typeof value.tokensBefore === "number";
		case "fileMention":
			return (
				Array.isArray(value.files) &&
				value.files.every(
					file => isRecord(file) && typeof file.path === "string" && typeof file.content === "string",
				)
			);
		default:
			// Apps may extend AgentMessage with custom roles through declaration merging.
			return true;
	}
}

function projectHistory(
	entries: FileEntry[],
	leaf?: { entryId: string | null; whenTail?: string | null },
	restartSeedPolicy?: RestartSeedProjectionPolicy,
	options?: EmbeddedTranscriptReadOptions,
): EmbeddedTranscriptHistory | undefined {
	const header = entries[0];
	if (header?.type !== "session" || !isValidTranscriptId(header.id)) return undefined;
	// v1 transcripts have no stable entry ids: migration would mint fresh ids on every read.
	if (header.version === undefined || header.version < 2) return undefined;
	for (const entry of entries) {
		if (entry.type === "message" && !isValidTranscriptMessage(entry.message)) return undefined;
		if (entry.type === "custom_message" && !isUserContent(entry.content)) return undefined;
	}
	const sessionEntries = validatedSessionEntries(entries);
	if (!sessionEntries) return undefined;
	// Migration only shapes this in-memory copy; the file is never rewritten here.
	migrateSessionEntries(entries);
	const schema = inspectSessionSchema(entries);
	if (!schema || (schema === "unknown" && options?.unknownEntries !== "topology")) return undefined;
	const tail = sessionEntries.at(-1)?.id ?? null;
	const target = leaf?.entryId;
	const parents = new Map(sessionEntries.map(entry => [entry.id, entry.parentId]));
	const restore =
		leaf !== undefined &&
		(target === null || (target !== undefined && parents.has(target))) &&
		(leaf.whenTail === undefined
			? !isEmbeddedAncestor(entryId => parents.get(entryId), target ?? null, tail)
			: leaf.whenTail === tail);
	const leafId = restore ? (target ?? null) : tail;
	// The shared projector tolerates truncated branches. A preview must reach a real
	// root; with unique IDs, more hops than entries proves a cycle.
	let current = leafId;
	for (let remaining = parents.size; current !== null; remaining--) {
		const parent = parents.get(current);
		if (remaining === 0 || parent === undefined) return undefined;
		current = parent;
	}
	const context = buildSessionContext(sessionEntries, leafId, undefined, header.id, undefined, restartSeedPolicy);
	return {
		sessionId: header.id,
		tail,
		leafId,
		messages: context.messages,
		...(schema === "unknown" ? { unknownEntries: true as const } : {}),
		...(context.restartSeedOmitted ? { restartSeedOmitted: true as const } : {}),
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
	const { sessionManager } = session;
	return sessionManager.getAppendIdentityMismatch() !== undefined && !sessionManager.hasUncertainTranscriptWrite();
}

/**
 * True once a write failed in a way that may still have taken effect. Reopen the transcript and
 * reconcile before retrying. A preparation failure can disable later writes without ever
 * reaching the store. Neither that nor an append identity refusal implies a possible write.
 */
export function isEmbeddedWriteUncertain(
	session: Pick<CreateAgentSessionResult["session"], "sessionManager">,
): boolean {
	return session.sessionManager.hasUncertainTranscriptWrite();
}

/** Roll back an unpublished fork only after releasing its writer and undoing its catalog entry. */
export async function deleteEmbeddedFork(
	publication: ForkPublication,
	owner: { readonly surface: SessionOwnerSurface },
): Promise<void> {
	const { file, sessionId, identity } = publication;
	if (!sessionId || !identity)
		throw new SessionDeleteVerificationError("identity", "Missing fork publication evidence");
	const ownership = embeddedOwnership(owner);
	if (publication.managed) {
		if (await resumeManagedSpillDeletion(file, sessionId, identity)) return;
		return SessionManager.deleteManagedCandidate(file, ownership, sessionId, { ...identity });
	}
	return SessionManager.deleteExplicitCandidate(file, ownership, sessionId, { ...identity });
}

async function embeddedTranscriptPresent(file: string, expectedSessionId: string): Promise<boolean> {
	if (!file.endsWith(".jsonl"))
		throw new SessionDeleteVerificationError("containment", "Transcript path is not a .jsonl file");
	if (!expectedSessionId) throw new SessionDeleteVerificationError("identity", "Expected session id is required");
	// A dangling link is an occupied name, not authority to clean siblings.
	try {
		if (!(await fs.lstat(file)).isFile())
			throw new SessionDeleteVerificationError("identity", "Transcript is not a regular file");
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return false;
	}
}

async function finishMissingManagedDeletion(file: string, expectedSessionId: string): Promise<void> {
	if (!(await resumeManagedSpillDeletion(file, expectedSessionId)))
		new FileSessionStorage().assertMissingManagedSessionEmpty(file);
}

/** Resume recorded cleanup or verify absence. Never start deletion of a live transcript, even with the same ID. */
export async function resumeMissingManagedSessionDeletion(file: string, expectedSessionId: string): Promise<void> {
	if (await embeddedTranscriptPresent(file, expectedSessionId))
		throw new SessionDeleteVerificationError("identity", "Managed transcript path is occupied");
	await finishMissingManagedDeletion(file, expectedSessionId);
}

/**
 * Resume only a recorded private explicit-delete plan, or verify that no derived
 * payload remains. Never start deletion of a live transcript, even with the same
 * ID, and never capture or seal a new retirement generation.
 */
export async function resumeMissingExplicitSessionDeletion(
	file: string,
	expectedSessionId: string,
	owner?: { readonly surface: SessionOwnerSurface },
): Promise<void> {
	if (await embeddedTranscriptPresent(file, expectedSessionId))
		throw new SessionDeleteVerificationError("identity", "Explicit transcript path is occupied");
	await SessionManager.resumeMissingExplicitSessionDeletion(file, embeddedOwnership(owner), expectedSessionId);
}

/**
 * The embedding must first release its writer and remove the durable catalog reference. The
 * deletion uses the configured ownership policy. Only enforce mode rejects a competing
 * holder; observe and off modes are not exclusive.
 */
export async function deleteEmbeddedSession(
	file: string,
	options: {
		managed?: true;
		owner?: { readonly surface: SessionOwnerSurface };
		/** Refuse to unlink unless the transcript header still names this SDK session id. */
		expectedSessionId: string;
		/** Bind deletion to the exact transcript observed when the host authorized removal. */
		expectedIdentity?: Readonly<SessionStorageFileIdentity>;
	},
): Promise<void> {
	const expectedSessionId = options?.expectedSessionId;
	const expectedIdentity = options?.expectedIdentity === undefined ? undefined : { ...options.expectedIdentity };
	const managed = options?.managed;
	const ownership = embeddedOwnership(options?.owner);
	const present = await embeddedTranscriptPresent(file, expectedSessionId);
	if (expectedIdentity && !present)
		throw new SessionDeleteVerificationError("identity", "Expected transcript is absent");
	if (!managed) return SessionManager.deleteExplicitCandidate(file, ownership, expectedSessionId, expectedIdentity);
	if (!present) return finishMissingManagedDeletion(file, expectedSessionId);
	if (await resumeManagedSpillDeletion(file, expectedSessionId, expectedIdentity)) return;
	await SessionManager.deleteManagedCandidate(file, ownership, expectedSessionId, expectedIdentity);
}
