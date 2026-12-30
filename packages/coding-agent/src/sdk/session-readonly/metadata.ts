import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import type { Message, TextContent } from "@gajae-code/ai/core";
import { type FilesystemScope, parseFilesystemScope } from "../../session/session-confinement";
import { isSpawnRelationV1, type SpawnRelationV1 } from "../subsession-relation";
import {
	CONFINED_SESSION_VERSION,
	type HeaderPatchRecord,
	isHeaderPatchRecord,
	isSupportedSessionHeader,
	parseStoredSessionEntries,
	type StoredSessionPatchRecord,
} from "./format";
import { FileSessionReader, type SessionStorageReader, type SessionStorageStat } from "./storage";

export interface SessionMetadata {
	path: string;
	id: string;
	/** Working directory where the session was started. Empty string for old sessions. */
	cwd: string;
	title?: string;
	starred: boolean;
	/** Path to the parent session (if this session was forked). */
	parentSessionPath?: string;
	/** Durable hosted-child provenance carried by the child header. */
	spawnProvenance?: SpawnRelationV1;
	/** Present only for sessions launched with --confine. */
	filesystemScope?: FilesystemScope;
	created: Date;
	modified: Date;
	messageCount: number;
	/** True when messageCount was counted from only the bounded list prefix. */
	messageCountIsEstimate?: boolean;
	/** File size in bytes on disk; used for compact list rendering. */
	size: number;
	firstMessage: string;
	allMessagesText: string;
}

/** Native callers retain their own recap enrichment and picker identity association. */
export type SessionMetadataEnricher = (session: SessionMetadata, stats: SessionStorageStat) => Promise<void>;

function extractTextFromContent(content: Message["content"]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map(block => block.text)
		.join(" ");
}

export const SESSION_LIST_PREFIX_BYTES = 4096;
export interface SessionListPrefix {
	content: string;
	/** Bytes read by the direct filesystem path, when known. */
	bytesRead?: number;
}

/**
 * True when a `readSessionListPrefix` result is known to cover the whole transcript: a direct
 * read whose observed byte count reaches the observed file size, or decoded storage text that
 * accounts for the file within the prefix budget (allowing a stripped leading BOM). A short
 * read is not proof of EOF, so an unconfirmed size stays false and trailing patches are scanned.
 */
export function sessionListPrefixCoversFile(
	prefix: SessionListPrefix,
	fileSize: number | undefined,
	maxBytes = SESSION_LIST_PREFIX_BYTES,
): boolean {
	if (fileSize === undefined || fileSize > maxBytes) return false;
	// A direct read reports the exact byte count it observed; a short read is not proof of EOF
	// until that count is at least the observed file size.
	if (prefix.bytesRead !== undefined) return prefix.bytesRead >= fileSize;
	// A UTF-8 decoder may strip a leading BOM (at most 3 bytes); otherwise valid UTF-8
	// re-encodes to the same byte length. Replacement characters only expand it.
	return Buffer.byteLength(prefix.content) >= Math.max(0, fileSize - 3);
}

/** Explicit bound for completing a single oversized session header line. */
export const SESSION_LIST_HEADER_MAX_BYTES = 64 * 1024;

// Reverse-scan chunk for trailing header patches. Sized independently of the
// 4 KiB prefix buffer: the scan walks back to BOF whenever a field stays
// unresolved (#3633), which is the common case because most transcripts carry
// no header_patch at all. A 4 KiB chunk turned that walk into one read syscall
// per 4 KiB of transcript and defeated OS readahead, so listing cost scaled
// with total transcript bytes on every resume.
const SESSION_LIST_TRAILING_PATCH_BYTES = 64 * 1024;
/**
 * Largest transcript a custom store without optional range reads may fully read to recover
 * trailing header metadata. Larger transcripts keep only the bounded list prefix so ACP
 * enumeration never triggers an unbounded full-transcript read or JSONL parse.
 */
export const SESSION_LIST_TRAILING_FALLBACK_MAX_BYTES = 1024 * 1024;
const SESSION_LIST_PARALLEL_THRESHOLD = 64;
const SESSION_LIST_MAX_WORKERS = 16;
/**
 * Whether storage reads the same paths through the filesystem class directly. A host store can
 * extend FileSessionReader for the filesystem backend while overloading its methods for another
 * namespace; method identity keeps those overloads authoritative instead of bypassing them.
 */
function usesFilesystemDirectReads(storage: SessionStorageReader): boolean {
	return (
		storage instanceof FileSessionReader &&
		storage.readTextPrefix === FileSessionReader.prototype.readTextPrefix &&
		storage.statSync === FileSessionReader.prototype.statSync
	);
}

const sessionListPrefixDecoder = new TextDecoder("utf-8", { fatal: false });
const regularFileReadFlags =
	nodeFs.constants.O_RDONLY | (process.platform === "win32" ? 0 : nodeFs.constants.O_NONBLOCK);

/**
 * Open one read-only descriptor without blocking on a FIFO, then validate the opened object
 * itself. Checking the descriptor instead of a separate path stat keeps a path swapped to a
 * non-regular file from blocking before the check runs.
 */
async function openReadableRegularFile(file: string): Promise<{ handle: fs.FileHandle; size: number }> {
	const handle = await fs.open(file, regularFileReadFlags);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
		return { handle, size: stat.size };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

export async function readSessionListPrefix(
	file: string,
	storage: SessionStorageReader,
	buffer: Buffer,
): Promise<SessionListPrefix> {
	if (!usesFilesystemDirectReads(storage)) {
		return { content: await storage.readTextPrefix(file, buffer.byteLength) };
	}

	const { handle } = await openReadableRegularFile(file);
	try {
		let offset = 0;
		while (offset < buffer.byteLength) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.byteLength - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		return {
			content: sessionListPrefixDecoder.decode(buffer.subarray(0, offset)),
			bytesRead: offset,
		};
	} finally {
		await handle.close();
	}
}

/**
 * Read only the bounded header of a transcript for retained-child reconciliation.
 * Roster resolution needs id, cwd, and spawn provenance; it does not need recaps,
 * title/starred patches, or message summaries, so this never walks the transcript.
 */
async function readRetainedSessionMetadataFromFile(
	file: string,
	storage: SessionStorageReader,
): Promise<SessionMetadata | undefined> {
	try {
		let text = await storage.readTextPrefix(file, SESSION_LIST_PREFIX_BYTES);
		let newline = text.indexOf("\n");
		if (newline === -1 && Buffer.byteLength(text, "utf8") >= SESSION_LIST_PREFIX_BYTES) {
			text = await storage.readTextPrefix(file, SESSION_LIST_HEADER_MAX_BYTES);
			newline = text.indexOf("\n");
			if (newline === -1 && Buffer.byteLength(text, "utf8") >= SESSION_LIST_HEADER_MAX_BYTES) return undefined;
		}
		const line = newline === -1 ? text : text.slice(0, newline);
		if (!line) return undefined;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return undefined;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const header = parsed as Record<string, unknown>;
		if (header.type !== "session" || typeof header.id !== "string" || !isSupportedSessionHeader(header))
			return undefined;
		const stats = storage.statSync(file);
		if (!stats.isFile) return undefined;
		const timestamp = typeof header.timestamp === "string" ? new Date(header.timestamp) : undefined;
		const created = timestamp && !Number.isNaN(timestamp.getTime()) ? timestamp : stats.mtime;
		const spawnProvenance = isSpawnRelationV1(header.spawnProvenance) ? header.spawnProvenance : undefined;
		return {
			path: file,
			id: header.id as string,
			cwd: typeof header.cwd === "string" ? header.cwd : "",
			title: typeof header.title === "string" ? header.title : undefined,
			starred: header.starred === true,
			...(spawnProvenance === undefined ? {} : { spawnProvenance }),
			created,
			modified: stats.mtime,
			messageCount: 0,
			messageCountIsEstimate: true,
			size: stats.size,
			firstMessage: "",
			allMessagesText: "",
		};
	} catch {
		return undefined;
	}
}

/** Inspect header-only retained transcript candidates without reading transcript bodies. */
export async function readRetainedSessionMetadata(
	files: readonly string[],
	storage: SessionStorageReader = new FileSessionReader(),
): Promise<SessionMetadata[]> {
	const workerCount = getSessionListWorkerCount(files.length);
	const worker = async (startIndex: number): Promise<SessionMetadata[]> => {
		const sessions: SessionMetadata[] = [];
		for (let i = startIndex; i < files.length; i += workerCount) {
			const session = await readRetainedSessionMetadataFromFile(files[i]!, storage);
			if (session) sessions.push(session);
		}
		return sessions;
	};
	const sessions =
		workerCount === 1
			? await worker(0)
			: (await Promise.all(Array.from({ length: workerCount }, (_, index) => worker(index)))).flat();
	sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
	return sessions;
}

async function scanSessionListTrailingPatches(
	size: number,
	includeStarred: boolean,
	readChunk: (start: number, length: number) => Promise<Uint8Array>,
): Promise<HeaderPatchRecord["patch"][]> {
	const latest: HeaderPatchRecord["patch"] = {};
	let position = size;
	// Reverse-scan from EOF in fixed chunks. Stop once every requested mutable list field
	// resolves so recent patches stay cheap. Continue past the historical 16 KiB
	// window when a field is still missing so a buried but canonically valid
	// header_patch remains listable without a full sequential JSONL parse (#3633).
	// Chunks that cannot contain a header_patch marker skip JSON parsing.
	//
	// The scan owns its buffer instead of borrowing the caller's 4 KiB prefix.
	// A transcript with no header_patch at all — the common case — cannot be
	// recognized as such without reaching BOF, so the chunk size sets how many
	// read syscalls a resume costs per transcript byte.
	let trailingFragment = Buffer.alloc(0);
	const chunkSize = Math.min(size, SESSION_LIST_TRAILING_PATCH_BYTES);
	const headerPatchMarker = Buffer.from("header_patch");
	while (
		position > 0 &&
		(latest.cwd === undefined || latest.title === undefined || (includeStarred && latest.starred === undefined))
	) {
		const start = Math.max(0, position - chunkSize);
		const length = position - start;
		const raw = await readChunk(start, length);
		const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
		// The carried fragment directly follows `chunk` in the file and never holds a
		// newline, so the first newline of chunk + fragment is always the chunk's own.
		const firstNewline = start > 0 ? chunk.indexOf(0x0a) : -1;
		if (start > 0 && firstNewline === -1) {
			trailingFragment = Buffer.concat([chunk, trailingFragment]);
			position = start;
			continue;
		}
		// Test chunk + fragment for the marker without joining them: most chunks hold
		// none, and joining every chunk made the walk copy each transcript once more.
		// The seam check catches a marker split between the chunk and the fragment.
		// As before, a marker in the discarded partial first line also opens the gate.
		if (adjacentBytesInclude(chunk, trailingFragment, headerPatchMarker)) {
			const complete = Buffer.concat([chunk.subarray(firstNewline + 1), trailingFragment]);
			const lines = complete.toString("utf8").split("\n");
			for (let index = lines.length - 1; index >= 0; index--) {
				const line = lines[index];
				if (!line?.includes("header_patch")) continue;
				try {
					const record = JSON.parse(line) as StoredSessionPatchRecord;
					if (!isHeaderPatchRecord(record)) continue;
					if (latest.cwd === undefined && typeof record.patch.cwd === "string") latest.cwd = record.patch.cwd;
					if (latest.title === undefined && typeof record.patch.title === "string")
						latest.title = record.patch.title;
					if (includeStarred && latest.starred === undefined && typeof record.patch.starred === "boolean")
						latest.starred = record.patch.starred;
				} catch {
					// Ignore malformed or partial records exactly as the canonical loader does.
				}
			}
		}
		// Copy the partial first line out: `buffer` is overwritten by the next read.
		if (start > 0) trailingFragment = Buffer.from(chunk.subarray(0, firstNewline));
		position = start;
	}
	return latest.cwd === undefined && latest.title === undefined && latest.starred === undefined ? [] : [latest];
}

export async function readSessionListTrailingPatches(
	file: string,
	storage: SessionStorageReader,
	includeStarred: boolean,
): Promise<HeaderPatchRecord["patch"][]> {
	if (!usesFilesystemDirectReads(storage)) {
		const size = storage.statSync(file).size;
		if (size <= SESSION_LIST_PREFIX_BYTES) return [];
		const readRangeSync = storage.readRangeSync?.bind(storage);
		const readRange = storage.readRange?.bind(storage);
		if (!readRangeSync && !readRange) {
			// Preserve header_patch parsing for valid stores that expose no optional
			// bounded range reads, but never read a large transcript in full during
			// enumeration: oversized transcripts omit tail-derived metadata.
			if (size > SESSION_LIST_TRAILING_FALLBACK_MAX_BYTES) return [];
			const content = await storage.readText(file);
			const entries = parseStoredSessionEntries(content);
			const header = entries[0] as SessionListHeader | undefined;
			return header?.type === "session"
				? [
						{
							cwd: header.cwd,
							title: header.title,
							...(includeStarred ? { starred: header.starred } : {}),
						},
					]
				: [];
		}
		return await scanSessionListTrailingPatches(size, includeStarred, async (start, length) => {
			if (readRangeSync) {
				try {
					return readRangeSync(file, start, length).bytes;
				} catch {
					if (!readRange) throw new Error("range_read_failed");
				}
			}
			return (await readRange!(file, start, length)).bytes;
		});
	}

	const { handle, size } = await openReadableRegularFile(file);
	try {
		if (size <= SESSION_LIST_PREFIX_BYTES) return [];
		const chunkSize = Math.min(size, SESSION_LIST_TRAILING_PATCH_BYTES);
		const buffer = Buffer.allocUnsafe(chunkSize);
		return await scanSessionListTrailingPatches(size, includeStarred, async (start, length) => {
			const { bytesRead } = await handle.read(buffer, 0, length, start);
			return buffer.subarray(0, bytesRead);
		});
	} finally {
		await handle.close();
	}
}

/** Whether `needle` occurs in `head` followed directly by `tail`, without concatenating them. */
function adjacentBytesInclude(head: Buffer, tail: Buffer, needle: Buffer): boolean {
	if (head.includes(needle) || tail.includes(needle)) return true;
	const overlap = needle.length - 1;
	const seam = Buffer.concat([head.subarray(Math.max(0, head.length - overlap)), tail.subarray(0, overlap)]);
	return seam.includes(needle);
}

export function applySessionListHeaderPatch(header: SessionListHeader, patch: HeaderPatchRecord["patch"]): void {
	if (typeof patch.cwd === "string") header.cwd = patch.cwd;
	if (typeof patch.title === "string") header.title = patch.title;
	if (typeof patch.starred === "boolean") header.starred = patch.starred;
}

function decodeJsonStringFragment(value: string): string {
	const safeValue = value.endsWith("\\") ? value.slice(0, -1) : value;
	try {
		return JSON.parse(`"${safeValue}"`) as string;
	} catch {
		return safeValue
			.replace(/\\n/g, "\n")
			.replace(/\\r/g, "\r")
			.replace(/\\t/g, "\t")
			.replace(/\\"/g, '"')
			.replace(/\\\\/g, "\\");
	}
}

/**
 * The string value of the first `name` property at or after `startIndex`. A value the source
 * cuts off before its closing quote is returned as the fragment present, unless
 * `requireClosed`, which returns `undefined` for it instead.
 */
function extractStringProperty(
	source: string,
	name: string,
	startIndex = 0,
	requireClosed = false,
): string | undefined {
	const propertyIndex = source.indexOf(`"${name}"`, startIndex);
	if (propertyIndex === -1) return undefined;
	const colonIndex = source.indexOf(":", propertyIndex + name.length + 2);
	if (colonIndex === -1) return undefined;
	let valueIndex = colonIndex + 1;
	while (valueIndex < source.length) {
		const char = source.charCodeAt(valueIndex);
		if (char !== 32 && char !== 9 && char !== 10 && char !== 13) break;
		valueIndex++;
	}
	if (source.charCodeAt(valueIndex) !== 34) return undefined;
	const valueStart = valueIndex + 1;
	let escaped = false;
	for (let i = valueStart; i < source.length; i++) {
		const char = source.charCodeAt(i);
		if (escaped) {
			escaped = false;
			continue;
		}
		if (char === 92) {
			escaped = true;
			continue;
		}
		if (char === 34) return decodeJsonStringFragment(source.slice(valueStart, i));
	}
	return requireClosed ? undefined : decodeJsonStringFragment(source.slice(valueStart));
}

/**
 * The header line in full, parsed, when the list prefix cut it off and it ends within
 * {@link SESSION_LIST_HEADER_MAX_BYTES}; otherwise `undefined`.
 */
async function readCompleteHeaderLine(
	file: string,
	storage: SessionStorageReader,
): Promise<{ readonly line: string; readonly header: Record<string, unknown> } | undefined> {
	const { content: text } = await readSessionListPrefix(file, storage, Buffer.alloc(SESSION_LIST_HEADER_MAX_BYTES));
	const end = text.indexOf("\n");
	if (end === -1) return undefined;
	const line = text.slice(0, end);
	try {
		const parsed: unknown = JSON.parse(line);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? { line, header: parsed as Record<string, unknown> }
			: undefined;
	} catch {
		return undefined;
	}
}

function extractTopLevelPrimitiveProperty(source: string, name: string): string | undefined {
	let depth = 0;
	let latest: string | undefined;
	for (let index = 0; index < source.length; index++) {
		const char = source.charCodeAt(index);
		if (char === 0x7b || char === 0x5b) {
			depth++;
			continue;
		}
		if (char === 0x7d || char === 0x5d) {
			depth--;
			continue;
		}
		if (char !== 0x22) continue;
		const keyStart = index;
		let escaped = false;
		for (index++; index < source.length; index++) {
			const stringChar = source.charCodeAt(index);
			if (escaped) {
				escaped = false;
				continue;
			}
			if (stringChar === 0x5c) {
				escaped = true;
				continue;
			}
			if (stringChar === 0x22) break;
		}
		if (index >= source.length || depth !== 1) continue;
		let key: unknown;
		try {
			key = JSON.parse(source.slice(keyStart, index + 1));
		} catch {
			continue;
		}
		if (key !== name) continue;
		let valueStart = index + 1;
		while (valueStart < source.length && /\s/.test(source[valueStart]!)) valueStart++;
		if (source.charCodeAt(valueStart) !== 0x3a) continue;
		valueStart++;
		while (valueStart < source.length && /\s/.test(source[valueStart]!)) valueStart++;
		let valueEnd = valueStart;
		while (
			valueEnd < source.length &&
			source[valueEnd] !== "," &&
			source[valueEnd] !== "}" &&
			!/\s/.test(source[valueEnd]!)
		)
			valueEnd++;
		latest = source.slice(valueStart, valueEnd);
		index = valueEnd - 1;
	}
	return latest;
}

function extractTopLevelIntegerProperty(source: string, name: string): number | undefined {
	const token = extractTopLevelPrimitiveProperty(source, name);
	if (token === undefined || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) return undefined;
	const value = Number(token);
	return Number.isSafeInteger(value) ? value : undefined;
}

function extractTopLevelBooleanProperty(source: string, name: string): boolean | undefined {
	const token = extractTopLevelPrimitiveProperty(source, name);
	if (token === "true") return true;
	if (token === "false") return false;
	return undefined;
}

function countMessageMarkers(content: string): number {
	let count = 0;
	let index = 0;
	while (index < content.length) {
		const typeIndex = content.indexOf('"type"', index);
		if (typeIndex === -1) break;
		const colonIndex = content.indexOf(":", typeIndex + 6);
		if (colonIndex === -1) break;
		const type = extractStringProperty(content, "type", typeIndex);
		if (type === "message") count++;
		index = colonIndex + 1;
	}
	return count;
}

function extractFirstUserMessageFromPrefix(content: string): string | undefined {
	const roleIndex = content.indexOf('"role"');
	if (roleIndex === -1) return undefined;
	let index = roleIndex;
	while (index !== -1) {
		const role = extractStringProperty(content, "role", index);
		if (role === "user")
			return extractStringProperty(content, "content", index) ?? extractStringProperty(content, "text", index);
		index = content.indexOf('"role"', index + 6);
	}
	return undefined;
}

export interface SessionListHeader {
	type: "session";
	id: string;
	version?: number;
	cwd?: string;
	title?: string;
	starredPatchVersion?: 1;
	starred?: boolean;
	parentSession?: string;
	spawnProvenance?: SpawnRelationV1;
	timestamp?: string;
	filesystemScope?: FilesystemScope;
}

function parseSessionListHeader(
	content: string,
	entries: Array<Record<string, unknown>>,
	boundedHeaderPrefix?: string,
): SessionListHeader | undefined {
	const firstLineEnd = content.indexOf("\n");
	const firstLine = firstLineEnd === -1 ? content : content.slice(0, firstLineEnd);
	// An oversized header is re-read in full for cwd/title/scope, but capabilities
	// stay fail-closed: only the bounded prefix can prove them, so a capability
	// buried past it must not authorize trailing star patches.
	const capabilitySource = boundedHeaderPrefix ?? firstLine;
	const fromBoundedPrefix = boundedHeaderPrefix !== undefined;
	const inlineStarred = extractTopLevelBooleanProperty(capabilitySource, "starred");
	const starredPatchVersion =
		extractTopLevelIntegerProperty(capabilitySource, "starredPatchVersion") === 1 ? 1 : undefined;
	const parsedHeader = entries[0];
	if (parsedHeader?.type === "session" && typeof parsedHeader.id === "string") {
		return {
			type: "session",
			id: parsedHeader.id,
			version: typeof parsedHeader.version === "number" ? parsedHeader.version : undefined,
			cwd: typeof parsedHeader.cwd === "string" ? parsedHeader.cwd : undefined,
			title: typeof parsedHeader.title === "string" ? parsedHeader.title : undefined,
			starredPatchVersion: !fromBoundedPrefix && parsedHeader.starredPatchVersion === 1 ? 1 : starredPatchVersion,
			starred:
				!fromBoundedPrefix && typeof parsedHeader.starred === "boolean" ? parsedHeader.starred : inlineStarred,
			parentSession: typeof parsedHeader.parentSession === "string" ? parsedHeader.parentSession : undefined,
			...(isSpawnRelationV1(parsedHeader.spawnProvenance) ? { spawnProvenance: parsedHeader.spawnProvenance } : {}),
			timestamp: typeof parsedHeader.timestamp === "string" ? parsedHeader.timestamp : undefined,
			filesystemScope: parseFilesystemScope(parsedHeader.filesystemScope),
		};
	}
	if (extractStringProperty(firstLine, "type") !== "session") return undefined;
	const id = extractStringProperty(firstLine, "id");
	if (!id) return undefined;
	const version = extractTopLevelIntegerProperty(firstLine, "version");
	return {
		type: "session",
		id,
		version,
		// A cwd the cut-off line does not close is a fragment of the path, not a path: a root
		// check against it would compare the wrong directory.
		cwd: extractStringProperty(firstLine, "cwd", 0, firstLineEnd === -1),
		title: extractStringProperty(firstLine, "title"),
		starred: inlineStarred,
		starredPatchVersion,
		parentSession: extractStringProperty(firstLine, "parentSession"),
		timestamp: extractStringProperty(firstLine, "timestamp"),
		filesystemScope: truncatedHeaderScope(version, extractStringProperty(firstLine, "filesystemScope"), firstLineEnd),
	};
}

/**
 * Scope of a header line cut off by the bounded list prefix. Only a confined transcript is
 * written as v6, and `version` precedes `cwd` in every header, so a long cwd can push
 * `filesystemScope` past the prefix of a v6 header; that header still lists as confined,
 * never as an ordinary session. A complete v6 line without the scope stays unscoped, so
 * the version check rejects it.
 */
function truncatedHeaderScope(version: unknown, scope: unknown, firstLineEnd: number): FilesystemScope | undefined {
	const parsed = parseFilesystemScope(scope);
	if (parsed || firstLineEnd !== -1) return parsed;
	return version === CONFINED_SESSION_VERSION ? "cwd" : undefined;
}

function getSessionListWorkerCount(fileCount: number): number {
	if (fileCount <= SESSION_LIST_PARALLEL_THRESHOLD) return 1;
	return Math.min(
		SESSION_LIST_MAX_WORKERS,
		os.availableParallelism(),
		Math.ceil(fileCount / SESSION_LIST_PARALLEL_THRESHOLD),
	);
}

async function collectSessionFromFile(
	file: string,
	storage: SessionStorageReader,
	buffer: Buffer,
	enrich?: SessionMetadataEnricher,
	throwOnReadError = false,
): Promise<SessionMetadata | undefined> {
	try {
		const prefix = await readSessionListPrefix(file, storage, buffer);
		const content = prefix.content;
		const entries = parseStoredSessionEntries(content).map(entry => entry as unknown as Record<string, unknown>);
		// A header line longer than the prefix is read in full, so its cwd and scope are the
		// recorded ones rather than what the prefix cut off.
		const completeHeader =
			content.indexOf("\n") === -1 && content.length > 0 ? await readCompleteHeaderLine(file, storage) : undefined;
		const header = completeHeader
			? parseSessionListHeader(completeHeader.line, [completeHeader.header], content)
			: parseSessionListHeader(content, entries);
		if (!header) return undefined;
		const stats = storage.statSync(file);
		if (header.starredPatchVersion !== 1) header.starred = undefined;
		if (
			!sessionListPrefixCoversFile(prefix, stats.size) &&
			typeof header.version === "number" &&
			header.version >= 4 &&
			header.version <= CONFINED_SESSION_VERSION
		) {
			for (const patch of await readSessionListTrailingPatches(file, storage, header.starredPatchVersion === 1))
				applySessionListHeaderPatch(header, patch);
		}
		let parsedMessageCount = 0;
		let firstMessage = "";
		const allMessages: string[] = [];
		let shortSummary: string | undefined;
		for (let i = 1; i < entries.length; i++) {
			const entry = entries[i] as { type?: string; message?: Message; shortSummary?: string };
			if (entry.type === "compaction" && typeof entry.shortSummary === "string") shortSummary = entry.shortSummary;
			if (entry.type === "message" && entry.message) {
				parsedMessageCount++;
				if (entry.message.role === "user" || entry.message.role === "assistant") {
					const textContent = extractTextFromContent(entry.message.content);
					if (textContent) {
						allMessages.push(textContent);
						if (!firstMessage && entry.message.role === "user") firstMessage = textContent;
					}
				}
			}
		}
		firstMessage ||= extractFirstUserMessageFromPrefix(content) ?? "";
		const messageCount = Math.max(parsedMessageCount, countMessageMarkers(content));
		const session: SessionMetadata = {
			path: file,
			id: header.id,
			cwd: header.cwd ?? "",
			title: header.title ?? shortSummary,
			starred: header.starred === true,
			parentSessionPath: header.parentSession,
			...(header.filesystemScope ? { filesystemScope: header.filesystemScope } : {}),
			...(header.spawnProvenance === undefined ? {} : { spawnProvenance: header.spawnProvenance }),
			created: new Date(header.timestamp ?? ""),
			modified: stats.mtime,
			messageCount,
			messageCountIsEstimate: stats.size > SESSION_LIST_PREFIX_BYTES,
			size: stats.size,
			firstMessage: firstMessage || "(no messages)",
			allMessagesText: allMessages.length > 0 ? allMessages.join(" ") : firstMessage,
		};
		if (enrich) await enrich(session, stats);
		return session;
	} catch (error) {
		if (throwOnReadError) throw error;
		return undefined;
	}
}

async function collectSessionsFromFileStride(
	files: readonly string[],
	storage: SessionStorageReader,
	startIndex: number,
	stride: number,
	enrich?: SessionMetadataEnricher,
	throwOnReadError = false,
): Promise<SessionMetadata[]> {
	const sessions: SessionMetadata[] = [];
	const buffer = Buffer.allocUnsafe(SESSION_LIST_PREFIX_BYTES);
	for (let i = startIndex; i < files.length; i += stride) {
		const session = await collectSessionFromFile(files[i], storage, buffer, enrich, throwOnReadError);
		if (session) sessions.push(session);
	}
	return sessions;
}

/**
 * Inspect already-selected transcript paths without persistence, repair, locking, or native manager construction.
 * With `throwOnReadError`, a storage read error rejects instead of omitting that transcript, so security
 * preflights can fail closed instead of treating an unreadable header as unconfined.
 */
export async function readSessionMetadata(
	files: readonly string[],
	storage: SessionStorageReader = new FileSessionReader(),
	enrich?: SessionMetadataEnricher,
	options: { throwOnReadError?: boolean } = {},
): Promise<SessionMetadata[]> {
	const workerCount = getSessionListWorkerCount(files.length);
	const throwOnReadError = options.throwOnReadError === true;
	const sessions =
		workerCount === 1
			? await collectSessionsFromFileStride(files, storage, 0, 1, enrich, throwOnReadError)
			: (
					await Promise.all(
						Array.from({ length: workerCount }, (_, workerIndex) =>
							collectSessionsFromFileStride(files, storage, workerIndex, workerCount, enrich, throwOnReadError),
						),
					)
				).flat();
	sessions.sort((a, b) => b.modified.getTime() - a.modified.getTime());
	return sessions;
}
