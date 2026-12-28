import { isRecord, parseJsonlLenient } from "@gajae-code/utils";

/**
 * Version 5 separates persisted MCP and discovered-built-in selection authority.
 * Version 4 patch records remain readable; older writers must not edit v5 sessions.
 */
export const CURRENT_SESSION_VERSION = 5;

/**
 * Version 6 marks a `--confine` transcript (`filesystemScope: "cwd"`). Readers that only
 * know v5 refuse it instead of resuming it without confinement. Ordinary transcripts stay v5.
 */
export const CONFINED_SESSION_VERSION = 6;

/** The header version a writer records for a transcript with this filesystem scope. */
export function sessionVersionForScope(filesystemScope: unknown): number {
	return filesystemScope === "cwd" ? CONFINED_SESSION_VERSION : CURRENT_SESSION_VERSION;
}

/** True when a header carries exactly the version its scope requires. */
export function isCurrentSessionHeaderVersion(header: { version?: unknown; filesystemScope?: unknown }): boolean {
	return header.version === sessionVersionForScope(header.filesystemScope);
}

export interface MutableSessionHeaderFields {
	/** Auto-generated title from the first message, unless explicitly renamed. */
	title?: string;
	titleSource?: "auto" | "user";
	cwd?: string;
	starred?: boolean;
}

/** Structural fields used by the shared parser, not Native runtime entry types. */
export interface StoredSessionRecord extends MutableSessionHeaderFields {
	type: string;
	id: string;
	version?: number;
	starredPatchVersion?: 1;
	message?: unknown;
	patch?: unknown;
	entryId?: string;
}

/** Append-only replacement for mutable fields on the session header. */
export interface HeaderPatchRecord {
	type: "header_patch";
	patch: Partial<MutableSessionHeaderFields>;
}

/** Append-only replacement for replay metadata on one existing session entry. */
export interface EntryPatchRecord<TMessage = unknown> {
	type: "entry_patch";
	entryId: string;
	patch: { message?: TMessage };
}

export type StoredSessionPatchRecord = HeaderPatchRecord | EntryPatchRecord;

/**
 * True when a directory entry name can be a session transcript. Transcripts are
 * named `<timestamp>_<sessionId>.jsonl`; a dot-prefixed `.jsonl` file is an
 * in-flight staging copy (such as an unpromoted memory-guard restore) and never
 * a session of its own, even when a crash leaves it behind.
 */
export function isSessionTranscriptFileName(name: string): boolean {
	return name.endsWith(".jsonl") && !name.startsWith(".");
}

export function isSupportedSessionVersion(version: unknown): boolean {
	return (
		version === undefined ||
		(typeof version === "number" && Number.isInteger(version) && version <= CONFINED_SESSION_VERSION)
	);
}

/** True when a header is readable: a supported version, and v6 only with the confined scope it marks. */
export function isSupportedSessionHeader(
	header: { version?: unknown; filesystemScope?: unknown } | undefined,
): boolean {
	if (!isSupportedSessionVersion(header?.version)) return false;
	return header?.version !== CONFINED_SESSION_VERSION || isCurrentSessionHeaderVersion(header);
}

export function isHeaderPatchRecord(
	record: StoredSessionRecord | StoredSessionPatchRecord,
): record is HeaderPatchRecord {
	if (
		record.type !== "header_patch" ||
		!isRecord(record.patch) ||
		!Object.keys(record).every(key => key === "type" || key === "patch")
	)
		return false;
	const keys = Object.keys(record.patch);
	if (!keys.every(key => key === "cwd" || key === "title" || key === "titleSource" || key === "starred")) return false;
	const { cwd, title, titleSource, starred } = record.patch;
	return (
		(cwd === undefined || typeof cwd === "string") &&
		(title === undefined || typeof title === "string") &&
		(titleSource === undefined || titleSource === "auto" || titleSource === "user") &&
		(starred === undefined || typeof starred === "boolean")
	);
}

export function applyHeaderPatch(
	header: MutableSessionHeaderFields & { starredPatchVersion?: 1 },
	patch: HeaderPatchRecord["patch"],
): void {
	if (patch.cwd !== undefined) header.cwd = patch.cwd;
	if (patch.title !== undefined) header.title = patch.title;
	if (patch.titleSource !== undefined) header.titleSource = patch.titleSource;
	if (header.starredPatchVersion === 1 && patch.starred !== undefined) header.starred = patch.starred;
}

export function isEntryPatchRecord<TMessage = unknown>(
	record: StoredSessionRecord | HeaderPatchRecord | EntryPatchRecord<TMessage>,
): record is EntryPatchRecord<TMessage> {
	return (
		record.type === "entry_patch" &&
		typeof record.entryId === "string" &&
		isRecord(record.patch) &&
		Object.keys(record).every(key => key === "type" || key === "entryId" || key === "patch") &&
		Object.keys(record.patch).every(key => key === "message") &&
		(record.patch.message === undefined || isRecord(record.patch.message))
	);
}

/** Apply the existing append-only record normalization once for every consumer. */
export function buildStoredSessionEntries<T extends StoredSessionRecord>(
	records: Array<T | StoredSessionPatchRecord>,
): T[] {
	return normalizeStoredSessionEntries(records, false);
}

function normalizeStoredSessionEntries<T extends StoredSessionRecord>(
	records: Array<T | StoredSessionPatchRecord>,
	strictPatches: boolean,
): T[] {
	const rawHeader = records.find((record): record is T => record.type === "session");
	if (!isSupportedSessionHeader(rawHeader)) {
		throw new Error(`Unsupported session version: ${String(rawHeader?.version)}`);
	}
	const entries: T[] = [];
	const entriesById = new Map<string, T>();
	let header: T | undefined;
	for (const record of records) {
		if (record.type === "header_patch") {
			if (header?.version !== undefined && header.version >= 4 && isHeaderPatchRecord(record)) {
				applyHeaderPatch(header, record.patch);
			} else if (strictPatches) {
				throw new Error("Invalid session header patch.");
			}
			continue;
		}
		if (record.type === "entry_patch") {
			if (header?.version !== undefined && header.version >= 4 && isEntryPatchRecord(record)) {
				const entry = entriesById.get(record.entryId);
				if (strictPatches && (!record.entryId.trim() || entry?.type !== "message")) {
					throw new Error("Session entry patch must target an earlier message.");
				}
				if (entry?.type === "message" && record.patch.message) entry.message = record.patch.message;
			} else if (strictPatches) {
				throw new Error("Invalid session entry patch.");
			}
			continue;
		}
		// Both patch variants were consumed above; remaining records retain the caller's entry type.
		entries.push(record as T);
		if (record.type === "session") header ??= record;
		else entriesById.set((record as T).id, record as T);
	}
	return entries;
}

export function parseStoredSessionEntries<T extends StoredSessionRecord = StoredSessionRecord>(content: string): T[] {
	const records = parseJsonlLenient<T | StoredSessionPatchRecord>(content);
	return buildStoredSessionEntries(records);
}

/**
 * Strict parsing bounds for a transcript within the byte cap. Newline-only content can otherwise
 * turn one bounded read into millions of split entries; empty lines and records are counted while
 * scanning and rejected before the next line or record is retained.
 */
export const STRICT_SESSION_MAX_EMPTY_LINES = 64 * 1024;
export const STRICT_SESSION_MAX_RECORDS = 256 * 1024;
export const STRICT_SESSION_MAX_RECORD_SLOTS = 64 * 1024;
export const STRICT_SESSION_MAX_DEPTH = 128;
const STRICT_SESSION_MAX_TOTAL_SLOTS = 4 * 1024 * 1024;

/**
 * Charge each container for its first element or member (even when empty), then each comma
 * for the next. This bounds nested values before JSON.parse, including duplicate keys. Keep
 * a transcript budget too: parsed records are retained together until normalization.
 * Only scan structure outside strings; JSON.parse remains responsible for syntax validation.
 */
function chargeRecordStructure(line: string, remaining: number): number {
	let slots = 0;
	let depth = 0;
	let quoted = false;
	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (quoted) {
			if (char === "\\") i++;
			else if (char === '"') quoted = false;
		} else if (char === '"') {
			quoted = true;
		} else if (char === "}" || char === "]") {
			depth--;
		} else if (char === "{" || char === "[" || char === ",") {
			if (char !== "," && ++depth > STRICT_SESSION_MAX_DEPTH) {
				throw new RangeError("Session record exceeds the maximum JSON depth.");
			}
			if (++slots > STRICT_SESSION_MAX_RECORD_SLOTS || slots > remaining) {
				throw new RangeError("Session transcript exceeds the JSON structure budget.");
			}
		}
	}
	return remaining - slots;
}

/**
 * Parse a complete JSONL string line by line, refusing any non-empty line that is not valid JSON
 * and rejecting excessive empty-line or record counts, then apply the same append-only record
 * normalization as {@link parseStoredSessionEntries} but reject malformed or out-of-order patches.
 * A torn or corrupt line must not silently truncate the transcript or leave stale content.
 */
export function parseStoredSessionEntriesStrict<T extends StoredSessionRecord = StoredSessionRecord>(
	content: string,
): T[] {
	const records: Array<T | StoredSessionPatchRecord> = [];
	let remainingSlots = STRICT_SESSION_MAX_TOTAL_SLOTS;
	let emptyLines = 0;
	let lineStart = 0;
	while (lineStart < content.length) {
		const newline = content.indexOf("\n", lineStart);
		const lineEnd = newline === -1 ? content.length : newline;
		const hasCarriageReturn = newline !== -1 && lineEnd > lineStart && content[lineEnd - 1] === "\r";
		const end = hasCarriageReturn ? lineEnd - 1 : lineEnd;
		if (end === lineStart) {
			if (++emptyLines > STRICT_SESSION_MAX_EMPTY_LINES) {
				throw new RangeError("Session transcript exceeds the maximum number of empty lines.");
			}
		} else {
			if (records.length >= STRICT_SESSION_MAX_RECORDS) {
				throw new RangeError("Session transcript exceeds the maximum number of records.");
			}
			const line = content.slice(lineStart, end);
			remainingSlots = chargeRecordStructure(line, remainingSlots);
			records.push(JSON.parse(line) as T | StoredSessionPatchRecord);
		}
		if (newline === -1) break;
		lineStart = newline + 1;
	}
	return normalizeStoredSessionEntries(records, true);
}
