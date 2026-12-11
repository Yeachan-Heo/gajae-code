/**
 * Runtime-built evidence bundle for `/fresh-audit`.
 *
 * The bundle is assembled mechanically from the session transcript and the
 * workspace. It never asks the (possibly anchored) orchestrator model to
 * summarize what happened: assistant prose and every thinking/reasoning block
 * are dropped, and only verbatim user requests, tool-call names/arguments,
 * bounded tool outcomes, the git working-tree state, and referenced
 * non-code artifact paths survive.
 */
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AgentMessage, INTENT_FIELD } from "@gajae-code/agent-core";
import type { ImageContent, TextContent } from "@gajae-code/ai/core";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { canonicalJson } from "../sdk/broker/canonical-json";
import type { SessionEntry } from "../session/session-manager";
import { expandTilde } from "../tools/path-utils";
import * as git from "../utils/git";
import { workspacePhysicalPath } from "./workspace-guard";

export const FRESH_AUDIT_BUNDLE_SCHEMA = "gjc.fresh_audit.evidence.v1";
/** Session custom-entry type recording each persisted audit (never sent to the model). */
export const FRESH_AUDIT_ENTRY_TYPE = "fresh-audit";
/** Custom message that seeds a session restarted from an audit. */
export const FRESH_AUDIT_RESTART_MESSAGE_TYPE = "fresh-audit-restart";

const MAX_USER_REQUEST_CHARS = 16_000;
const MAX_USER_REQUESTS_TOTAL_CHARS = 64_000;
const MAX_TRACE_ENTRIES = 160;
const MAX_TRACE_TOTAL_CHARS = 120_000;
const MAX_ARGUMENT_STRING_CHARS = 600;
const MAX_ARGUMENT_JSON_CHARS = 2_000;
const MAX_RESULT_CHARS = 1_500;
const MAX_COMMAND_CHARS = 2_000;
const MAX_FOCUS_CHARS = 4_000;
const MAX_GIT_STATUS_CHARS = 20_000;
const MAX_GIT_DIFF_CHARS = 60_000;
const MAX_ARTIFACT_PATHS = 40;

/**
 * Extensions treated as non-code / multimodal inputs and outputs (images,
 * media, documents, data exports). Source files are covered by the git diff.
 */
const NON_CODE_EXTENSIONS = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"bmp",
	"tif",
	"tiff",
	"svg",
	"heic",
	"heif",
	"avif",
	"ico",
	"psd",
	"mp3",
	"wav",
	"m4a",
	"aac",
	"flac",
	"ogg",
	"opus",
	"mp4",
	"mov",
	"webm",
	"mkv",
	"avi",
	"m4v",
	"pdf",
	"doc",
	"docx",
	"ppt",
	"pptx",
	"xls",
	"xlsx",
	"odt",
	"ods",
	"odp",
	"rtf",
	"epub",
	"csv",
	"tsv",
	"ipynb",
	"html",
	"htm",
	"md",
	"txt",
	"log",
]);

/** Longest whitespace-delimited token considered as a path when scanning tool output. */
const MAX_PATH_TOKEN_CHARS = 1024;
/**
 * A whole token that is a relative, home, or absolute path ending in a non-code
 * extension: POSIX (`/a/b.png`, `./b.png`, `~/b.png`), Windows drive
 * (`C:\a\b.pdf`, `C:/a/b.pdf`), or UNC (`\\server\share\b.pdf`). A URL never
 * matches: its scheme is longer than one drive letter and `:` is not a segment character.
 */
const PATH_TOKEN_PATTERN =
	/^(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|[\\/])?(?:[A-Za-z0-9_.@+$-]+[\\/])*[A-Za-z0-9_.@+$-]+\.([A-Za-z0-9]+)$/;
/** Punctuation that commonly wraps a path in prose or markdown. */
const TOKEN_WRAPPER_PATTERN = /^[`'"([{<]+|[`'")\]}>.,;:!?]+$/g;

/**
 * An inline image of a user request, persisted as a session artifact holding
 * the base64 payload. `sha256` and `bytes` describe the decoded image bytes.
 */
export interface FreshAuditImageRef {
	artifact: string;
	mimeType: string;
	bytes: number;
	sha256: string;
}

export interface FreshAuditUserRequest {
	/** 1-based ordinal among user requests in the session branch. */
	index: number;
	/** Carried verbatim from the session this one was restarted from. */
	carried?: true;
	text: string;
	/** Characters omitted from the end of an oversized request. */
	truncatedChars?: number;
	/** Inline images attached to the request, in order. */
	images?: FreshAuditImageRef[];
}

/** An inline image found in the transcript, before it is persisted or verified. */
export type FreshAuditPendingImage =
	| { kind: "inline"; data: string; mimeType: string }
	| { kind: "carried"; ref: FreshAuditImageRef }
	| { kind: "malformed" };

/** A user request as read from the transcript; its images are resolved by {@link resolveUserRequestImages}. */
export interface FreshAuditUserRequestDraft extends Omit<FreshAuditUserRequest, "images"> {
	pendingImages?: FreshAuditPendingImage[];
}

/** Session artifact access used to stage or re-read request images. */
export interface FreshAuditImageStore {
	/** Reserve an `artifact://<id>` for a base64 payload. Publication can be deferred until commit. */
	save(data: string): Promise<string>;
	/** Read a persisted base64 image payload; undefined when it does not exist. */
	load(artifact: string): Promise<string | undefined>;
}

export interface FreshAuditToolOutcome {
	isError: boolean;
	text: string;
	truncatedChars?: number;
	images?: number;
	/** Heavy content was spilled out of the transcript after compaction. */
	evicted?: true;
}

export interface FreshAuditToolCallEntry {
	kind: "tool_call";
	tool: string;
	toolCallId: string;
	arguments: unknown;
	argumentsTruncated?: true;
	/** Absent result means the call never produced a recorded outcome. */
	result: FreshAuditToolOutcome | null;
}

export interface FreshAuditUserCommandEntry {
	kind: "user_bash" | "user_python";
	command: string;
	commandTruncatedChars?: number;
	exitCode: number | null;
	output: string;
	truncatedChars?: number;
}

export type FreshAuditTraceEntry = FreshAuditToolCallEntry | FreshAuditUserCommandEntry;

export type FreshAuditWorkspaceState =
	| {
			kind: "git";
			root: string;
			head: string | null;
			status: string;
			statusTruncatedChars?: number;
			diff: string;
			diffTruncatedChars?: number;
	  }
	| { kind: "not_git" }
	| { kind: "git_error"; message: string };

export interface FreshAuditArtifactPath {
	path: string;
	source: "tool_argument" | "tool_result" | "file_mention";
	tool?: string;
	exists?: boolean;
}

export interface FreshAuditSectionHashes {
	userRequests: string;
	trace: string;
	workspace: string;
	artifactPaths: string;
}

/** Payload recorded in the session's `fresh-audit` custom entry. */
export interface FreshAuditEntryData {
	artifact: string;
	bundleHash: string;
	verdict: string;
	createdAt: string;
	sectionHashes: FreshAuditSectionHashes;
	traceTotal: number;
	/** Present when the artifact was copied into a restarted session. */
	copiedFrom?: { sessionId: string; artifact: string };
}

export interface FreshAuditPriorAudit {
	artifact: string;
	bundleHash: string;
	verdict: string;
	createdAt: string;
	delta: {
		evidenceChanged: boolean;
		changedSections: Array<keyof FreshAuditSectionHashes>;
		newTraceEntries: number;
	};
}

export interface FreshAuditEvidenceBundle {
	schema: typeof FRESH_AUDIT_BUNDLE_SCHEMA;
	sessionId: string;
	cwd: string;
	/** Optional user-provided focus hint; never orchestrator framing. */
	userFocus?: string;
	userFocusTruncatedChars?: number;
	userRequests: {
		entries: FreshAuditUserRequest[];
		/**
		 * Middle requests left out for size, here or by the audits a verified seed
		 * came from (the count it carried), so the gap survives restarts.
		 */
		omitted: number;
		/**
		 * Restart seed messages whose provenance could not be verified (its record
		 * was removed, moved, or never written). The requests they carry are not
		 * in `entries`, which may then lack the original goal. Includes the count a
		 * verified seed carried from the audit it restarted from, so the gap
		 * survives later restarts. Absent when zero.
		 */
		unverifiedSeeds?: number;
	};
	trace: { entries: FreshAuditTraceEntry[]; total: number; omitted: number };
	workspace: FreshAuditWorkspaceState;
	artifactPaths: FreshAuditArtifactPath[];
	sectionHashes: FreshAuditSectionHashes;
	priorAudit?: FreshAuditPriorAudit;
}

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * Hash of the evidence sections only. Unlike the bundle hash it excludes
 * session identity, user focus, and prior-audit metadata, so it is equal
 * across retries, models, and sessions that saw the same evidence.
 */
export function evidenceHashFromSections(sectionHashes: FreshAuditSectionHashes): string {
	return sha256Hex(canonicalJson(sectionHashes));
}

/**
 * Deterministic SHA-256 of the canonicalized bundle payload. The bundle is
 * first normalized through JSON so the hash of a freshly built bundle equals
 * the hash of the same bundle reloaded from its persisted artifact.
 */
export function hashEvidenceBundle(bundle: FreshAuditEvidenceBundle): string {
	return sha256Hex(canonicalJson(JSON.parse(JSON.stringify(bundle))));
}

/**
 * A masked secret (see `SecretObfuscator`): bounding never splits one, so a
 * kept placeholder can always be unmasked and a cut one never reaches a model
 * half-masked.
 */
const SECRET_PLACEHOLDER = /#GJC1_[A-Za-z0-9_-]{22}#/g;

/** Move a cut at `at` outside any placeholder: back to its start, or forward past its end. */
function cutOutsidePlaceholder(text: string, at: number, direction: "back" | "forward"): number {
	for (const match of text.matchAll(SECRET_PLACEHOLDER)) {
		const start = match.index;
		const end = start + match[0].length;
		if (start >= at) break;
		if (at < end) return direction === "back" ? start : end;
	}
	return at;
}

/** First `max` characters, never ending inside a masked secret. */
function head(text: string, max: number): string {
	return text.slice(0, cutOutsidePlaceholder(text, max, "back"));
}

function truncateChars(text: string, max: number): { text: string; truncatedChars?: number } {
	if (text.length <= max) return { text };
	const kept = head(text, max);
	return { text: kept, truncatedChars: text.length - kept.length };
}

/** Keep the head and tail of oversized tool output; the end of a result usually carries its outcome. */
function truncateHeadTail(text: string, max: number): { text: string; truncatedChars?: number } {
	if (text.length <= max) return { text };
	const tailChars = Math.floor(max / 3);
	const kept = head(text, max - tailChars);
	const tail = text.slice(cutOutsidePlaceholder(text, text.length - tailChars, "forward"));
	const omitted = text.length - kept.length - tail.length;
	return {
		text: `${kept}\n[… ${omitted} chars omitted …]\n${tail}`,
		truncatedChars: omitted,
	};
}

function boundValue(value: unknown, depth = 0): unknown {
	if (typeof value === "string") {
		if (value.length <= MAX_ARGUMENT_STRING_CHARS) return value;
		const kept = head(value, MAX_ARGUMENT_STRING_CHARS);
		return `${kept}[… ${value.length - kept.length} chars omitted]`;
	}
	if (depth >= 6) return value === null || typeof value !== "object" ? value : "[nested value omitted]";
	if (Array.isArray(value)) return value.map(item => boundValue(item, depth + 1));
	if (value && typeof value === "object") {
		const bounded: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			bounded[key] = boundValue(item, depth + 1);
		}
		return bounded;
	}
	return value;
}

/**
 * Drop the model-authored intent narration (`_i`) that tool calls persist
 * alongside their real arguments; it is assistant prose, not evidence.
 */
function stripIntent(args: unknown): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args) || !(INTENT_FIELD in args)) return args;
	const { [INTENT_FIELD]: _intent, ...rest } = args as Record<string, unknown>;
	return rest;
}

function boundArguments(args: unknown): { arguments: unknown; argumentsTruncated?: true } {
	const bounded = boundValue(args ?? {});
	const serialized = canonicalJson(bounded);
	const changed = serialized !== canonicalJson(args ?? {});
	if (serialized.length <= MAX_ARGUMENT_JSON_CHARS) {
		return changed ? { arguments: bounded, argumentsTruncated: true } : { arguments: bounded };
	}
	const kept = head(serialized, MAX_ARGUMENT_JSON_CHARS);
	return {
		arguments: `${kept}[… ${serialized.length - kept.length} chars omitted]`,
		argumentsTruncated: true,
	};
}

function splitContent(content: string | (TextContent | ImageContent)[]): { text: string; images: ImageContent[] } {
	if (typeof content === "string") return { text: content, images: [] };
	const images: ImageContent[] = [];
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "image") images.push(block);
	}
	return { text: parts.join("\n"), images };
}

interface MessageEntryView {
	message: AgentMessage;
	evicted: boolean;
}

/** Masks configured secrets in session text; see {@link redactSessionEntries}. */
export type FreshAuditRedactor = (text: string) => string;

/**
 * Copy of `value` with `redact` applied to every string. Image payloads and
 * image references are binary references, not text, and stay as they are.
 */
export function redactStrings<T>(value: T, redact: FreshAuditRedactor): T {
	if (typeof value === "string") return redact(value) as T;
	if (Array.isArray(value)) return value.map(item => redactStrings(item, redact)) as T;
	if (!value || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	if ((record.type === "image" && typeof record.data === "string") || isImageRef(value)) return value;
	const copy: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(record)) copy[key] = redactStrings(item, redact);
	return copy as T;
}

/**
 * Mask configured secrets in every session entry before anything is
 * extracted. Redaction has to happen on the raw text: once the evidence is
 * truncated or JSON-encoded, a secret cut at a boundary or containing `"`,
 * `\`, or a newline no longer matches the obfuscator's literal values.
 * `fresh-audit` entries hold only hashes and references and stay untouched.
 */
export function redactSessionEntries(entries: readonly SessionEntry[], redact: FreshAuditRedactor): SessionEntry[] {
	return entries.map(entry =>
		entry.type === "custom" && entry.customType === FRESH_AUDIT_ENTRY_TYPE ? entry : redactStrings(entry, redact),
	);
}

function messageEntries(entries: readonly SessionEntry[]): MessageEntryView[] {
	const views: MessageEntryView[] = [];
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		views.push({ message: entry.message, evicted: entry.evictedContent !== undefined });
	}
	return views;
}

function isImageRef(value: unknown): value is FreshAuditImageRef {
	if (!value || typeof value !== "object") return false;
	const { artifact, mimeType, bytes, sha256 } = value as Record<string, unknown>;
	return (
		typeof artifact === "string" &&
		/^artifact:\/\/\d+$/.test(artifact) &&
		typeof mimeType === "string" &&
		typeof bytes === "number" &&
		Number.isSafeInteger(bytes) &&
		bytes >= 0 &&
		typeof sha256 === "string" &&
		/^[0-9a-f]{64}$/.test(sha256)
	);
}

/** Verbatim requests a restart seed carried over, read from its runtime-written details. */
function carriedRequests(
	details: unknown,
): Array<{ text: string; images: FreshAuditPendingImage[]; truncatedChars?: number }> {
	const requests = (details as { userRequests?: unknown } | undefined)?.userRequests;
	if (!Array.isArray(requests)) return [];
	return requests.flatMap(request => {
		if (!request || typeof request !== "object") return [];
		const { text, images, truncatedChars } = request as Record<string, unknown>;
		if (typeof text !== "string") return [];
		// A reference that does not parse stays visible as malformed instead of silently dropping the image.
		const pending: FreshAuditPendingImage[] =
			images === undefined
				? []
				: Array.isArray(images)
					? images.map(ref =>
							isImageRef(ref) ? { kind: "carried" as const, ref } : { kind: "malformed" as const },
						)
					: [{ kind: "malformed" }];
		return [
			{
				text,
				images: pending,
				...(typeof truncatedChars === "number" ? { truncatedChars } : {}),
			},
		];
	});
}

/**
 * Extract verbatim, non-synthetic user requests. Developer, custom (including
 * handoff documents), compaction, and branch summaries are model- or
 * system-authored and never count as user requests. The one exception is a
 * restart seed, whose runtime-written details carry the original verbatim
 * requests of the session it replaced. `recordedSeeds` holds the ids of the
 * entries whose seed provenance was verified (`recordedRestartSeeds`); any
 * other message of the seed type is an ordinary custom message.
 */
export function extractUserRequests(
	entries: readonly SessionEntry[],
	recordedSeeds: ReadonlySet<string>,
): ExtractedUserRequests {
	const all = extractEveryUserRequest(entries, recordedSeeds);
	let unverified = 0;
	let inheritedOmitted = 0;
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== FRESH_AUDIT_RESTART_MESSAGE_TYPE) continue;
		if (!recordedSeeds.has(entry.id)) {
			unverified++;
			continue;
		}
		// A verified seed carries the gaps of the audit it came from.
		const details = entry.details as { unverifiedSeeds?: unknown; omittedRequests?: unknown } | undefined;
		unverified += carriedCount(details?.unverifiedSeeds);
		inheritedOmitted += carriedCount(details?.omittedRequests);
	}
	const flagged = unverified > 0 ? { unverifiedSeeds: unverified } : {};
	let total = all.reduce((sum, request) => sum + request.text.length, 0);
	if (total <= MAX_USER_REQUESTS_TOTAL_CHARS) return { entries: all, omitted: inheritedOmitted, ...flagged };
	// Keep the original request and the most recent ones; drop from the middle.
	const kept = [...all];
	let omitted = inheritedOmitted;
	while (total > MAX_USER_REQUESTS_TOTAL_CHARS && kept.length > 2) {
		const [removed] = kept.splice(1, 1);
		total -= removed.text.length;
		omitted++;
	}
	return { entries: kept, omitted, ...flagged };
}

/** A count a verified seed carries; anything but a positive safe integer counts as none. */
function carriedCount(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export interface ExtractedUserRequests {
	entries: FreshAuditUserRequestDraft[];
	omitted: number;
	/** See `FreshAuditEvidenceBundle.userRequests.unverifiedSeeds`. */
	unverifiedSeeds?: number;
}

/**
 * Every request {@link extractUserRequests} would consider, each bounded, with
 * its stable `index`, before any middle request is omitted for size.
 */
export function extractEveryUserRequest(
	entries: readonly SessionEntry[],
	recordedSeeds: ReadonlySet<string>,
): FreshAuditUserRequestDraft[] {
	const all: FreshAuditUserRequestDraft[] = [];
	// A restart writes its seed before the new session's first turn, and extensions cannot send
	// this type; a recorded seed after a conversation message or after another seed was not
	// delivered by its restart and carries nothing. Other custom messages (an extension's notice
	// when the new session starts) may precede it.
	let seedAllowed = true;
	for (const entry of entries) {
		// Custom messages persist as `custom_message` entries, not message entries.
		if (entry.type === "custom_message") {
			if (entry.customType !== FRESH_AUDIT_RESTART_MESSAGE_TYPE || !recordedSeeds.has(entry.id)) continue;
			const isSeed = seedAllowed;
			seedAllowed = false;
			if (!isSeed) continue;
			for (const request of carriedRequests(entry.details)) {
				const bounded = truncateChars(request.text, MAX_USER_REQUEST_CHARS);
				const truncatedChars = (request.truncatedChars ?? 0) + (bounded.truncatedChars ?? 0);
				all.push({
					index: all.length + 1,
					carried: true,
					text: bounded.text,
					...(truncatedChars > 0 ? { truncatedChars } : {}),
					...(request.images.length > 0 ? { pendingImages: request.images } : {}),
				});
			}
			continue;
		}
		if (entry.type !== "message") continue;
		seedAllowed = false;
		const message = entry.message;
		if (message.role !== "user" || message.synthetic) continue;
		const { text, images } = splitContent(message.content);
		if (!text.trim() && images.length === 0) continue;
		const bounded = truncateChars(text, MAX_USER_REQUEST_CHARS);
		all.push({
			index: all.length + 1,
			text: bounded.text,
			...(bounded.truncatedChars ? { truncatedChars: bounded.truncatedChars } : {}),
			...(images.length > 0
				? {
						pendingImages: images.map(image => ({
							kind: "inline" as const,
							data: image.data,
							mimeType: image.mimeType,
						})),
					}
				: {}),
		});
	}
	return all;
}

/**
 * Build the observable execution trace: tool calls (name + bounded arguments)
 * paired with bounded outcomes, plus user-run `!`/`$` commands. Assistant text
 * and thinking blocks are never read.
 */
export function extractTrace(entries: readonly SessionEntry[]): FreshAuditEvidenceBundle["trace"] {
	const views = messageEntries(entries);
	const results = new Map<string, FreshAuditToolOutcome>();
	for (const { message, evicted } of views) {
		if (message.role !== "toolResult") continue;
		const { text, images } = splitContent(message.content);
		const bounded = truncateHeadTail(text, MAX_RESULT_CHARS);
		results.set(message.toolCallId, {
			isError: message.isError,
			text: bounded.text,
			...(bounded.truncatedChars ? { truncatedChars: bounded.truncatedChars } : {}),
			...(images.length > 0 ? { images: images.length } : {}),
			...(evicted ? { evicted: true as const } : {}),
		});
	}

	const all: FreshAuditTraceEntry[] = [];
	for (const { message } of views) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				all.push({
					kind: "tool_call",
					tool: block.name,
					toolCallId: block.id,
					...boundArguments(stripIntent(block.arguments)),
					result: results.get(block.id) ?? null,
				});
			}
		} else if (message.role === "bashExecution" || message.role === "pythonExecution") {
			// `!!` / `$$` commands are kept out of every model's context; the critic is no exception.
			if (message.excludeFromContext) continue;
			const bounded = truncateHeadTail(message.output, MAX_RESULT_CHARS);
			const command = truncateHeadTail(
				message.role === "bashExecution" ? message.command : message.code,
				MAX_COMMAND_CHARS,
			);
			all.push({
				kind: message.role === "bashExecution" ? "user_bash" : "user_python",
				command: command.text,
				...(command.truncatedChars ? { commandTruncatedChars: command.truncatedChars } : {}),
				exitCode: message.exitCode ?? null,
				output: bounded.text,
				...(bounded.truncatedChars ? { truncatedChars: bounded.truncatedChars } : {}),
			});
		}
	}

	// Keep the most recent entries within both the count and size budgets.
	const kept: FreshAuditTraceEntry[] = [];
	let size = 0;
	for (let index = all.length - 1; index >= 0 && kept.length < MAX_TRACE_ENTRIES; index--) {
		const entrySize = canonicalJson(all[index]).length;
		if (size + entrySize > MAX_TRACE_TOTAL_CHARS) break;
		kept.push(all[index]);
		size += entrySize;
	}
	kept.reverse();
	return { entries: kept, total: all.length, omitted: all.length - kept.length };
}

function nonCodeExtension(candidate: string): boolean {
	const ext = path.extname(candidate).slice(1).toLowerCase();
	return ext.length > 0 && NON_CODE_EXTENSIONS.has(ext);
}

/**
 * Whole whitespace-delimited tokens that look like non-code paths. Tokens are
 * length-capped and matched with an anchored linear pattern, so arbitrarily
 * large tool output cannot trigger regex backtracking; URLs never match
 * because `:` is not a path character here.
 */
function pathTokens(text: string): string[] {
	const tokens: string[] = [];
	for (const raw of text.split(/\s+/)) {
		if (raw.length === 0 || raw.length > MAX_PATH_TOKEN_CHARS) continue;
		const token = raw.replace(TOKEN_WRAPPER_PATTERN, "");
		const match = PATH_TOKEN_PATTERN.exec(token);
		if (match && NON_CODE_EXTENSIONS.has(match[1].toLowerCase())) tokens.push(token);
	}
	return tokens;
}

function looksLikePath(value: string): boolean {
	return (
		value.length > 0 && value.length <= 1024 && !/[\r\n\t]/.test(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)
	);
}

function collectArgumentPaths(value: unknown, sink: (candidate: string) => void, depth = 0): void {
	if (depth > 4) return;
	if (typeof value === "string") {
		if (looksLikePath(value) && nonCodeExtension(value)) sink(value);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectArgumentPaths(item, sink, depth + 1);
		return;
	}
	if (value && typeof value === "object") {
		for (const item of Object.values(value as Record<string, unknown>)) collectArgumentPaths(item, sink, depth + 1);
	}
}

/**
 * Collect recently referenced non-code / multimodal paths, newest first, from
 * tool arguments, tool results, and user `@file` mentions. Arguments are read
 * unbounded (paths can sit inside large payloads); results are scanned as text.
 */
export function extractArtifactPaths(entries: readonly SessionEntry[]): FreshAuditArtifactPath[] {
	const found: FreshAuditArtifactPath[] = [];
	const seen = new Set<string>();
	const add = (candidate: string, source: FreshAuditArtifactPath["source"], tool?: string) => {
		const trimmed = candidate.trim();
		if (!trimmed || seen.has(trimmed) || found.length >= MAX_ARTIFACT_PATHS) return;
		seen.add(trimmed);
		found.push({ path: trimmed, source, ...(tool ? { tool } : {}) });
	};
	const toolNames = new Map<string, string>();
	const views = messageEntries(entries);
	for (const { message } of views) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) if (block.type === "toolCall") toolNames.set(block.id, block.name);
	}
	for (let index = views.length - 1; index >= 0 && found.length < MAX_ARTIFACT_PATHS; index--) {
		const { message } = views[index];
		if (message.role === "assistant") {
			for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex--) {
				const block = message.content[blockIndex];
				if (block.type !== "toolCall") continue;
				collectArgumentPaths(stripIntent(block.arguments), candidate =>
					add(candidate, "tool_argument", block.name),
				);
			}
		} else if (message.role === "toolResult") {
			const { text } = splitContent(message.content);
			for (const candidate of pathTokens(text)) {
				add(candidate, "tool_result", toolNames.get(message.toolCallId) ?? message.toolName);
			}
		} else if (message.role === "fileMention") {
			for (const file of message.files) if (nonCodeExtension(file.path)) add(file.path, "file_mention");
		}
	}
	return found;
}

/**
 * Absolute path of a referenced artifact, with `~`, `~/`, and `~\\` home
 * prefixes expanded the way the file tools expand them.
 */
export function resolveUserPath(
	candidate: string,
	cwd: string,
	home = os.homedir(),
	pathApi: typeof path.posix = path,
): string {
	return pathApi.resolve(cwd, expandTilde(candidate, home));
}

/**
 * UNC and device paths (`\\host\share`, `//host/share`, `\\?\`): on Windows a
 * stat opens a network connection to a host named by session text.
 */
function isNetworkPath(candidate: string): boolean {
	return /^[\\/]{2}/.test(candidate);
}

/**
 * Annotate each path inside the audited workspace with whether it currently
 * exists. The path is resolved one component at a time with `lstat`, following
 * a link only while it stays inside the workspace, so nothing outside it is
 * touched: a path outside the workspace, or one that leaves it through a link
 * (to another local directory, a UNC or device path, or another drive), is left
 * unchecked (`exists` absent), and the critic learns nothing about it.
 *
 * `originals`, for paths taken from masked session text, maps each masked
 * path to the original path it came from (`null` when several mask to it):
 * existence is checked on the original, under the same confinement, and a
 * path with no single original is left unchecked. Only `paths` are returned.
 */
export async function annotateArtifactPathExistence(
	paths: readonly FreshAuditArtifactPath[],
	cwd: string,
	originals?: ReadonlyMap<string, string | null>,
): Promise<FreshAuditArtifactPath[]> {
	return Promise.all(
		paths.map(async entry => {
			const target = originals ? originals.get(entry.path) : entry.path;
			if (target == null || isNetworkPath(target) || isNetworkPath(entry.path)) return { ...entry };
			let physical: string | undefined;
			try {
				physical = workspacePhysicalPath(resolveUserPath(target, cwd), cwd);
			} catch {
				physical = undefined;
			}
			if (physical === undefined) return { ...entry };
			// Every component is resolved; `lstat` reads only the final entry.
			const exists = await fs.lstat(physical).then(
				() => true,
				() => false,
			);
			return { ...entry, exists };
		}),
	);
}

/**
 * Artifact paths of the unmasked `entries`, keyed by the path masking turns
 * each into (`null` when several originals mask to the same path). Used only
 * to check existence; none of it is emitted.
 */
export function unmaskedArtifactPaths(
	entries: readonly SessionEntry[],
	redact: FreshAuditRedactor,
): Map<string, string | null> {
	const originals = new Map<string, string | null>();
	for (const { path: original } of extractArtifactPaths(entries)) {
		const masked = redact(original);
		originals.set(masked, originals.has(masked) && originals.get(masked) !== original ? null : original);
	}
	return originals;
}

const MAX_GIT_METADATA_LINK_HOPS = 40;

/**
 * Git metadata the audit does not read a working tree through: it leads to a
 * UNC or device path, or it redirects git to another file or working tree.
 */
class UnsafeGitMetadataError extends Error {}

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

const PATH_SEPARATORS = process.platform === "win32" ? /[\\/]+/ : /\/+/;

function refuseNetwork(what: string): UnsafeGitMetadataError {
	return new UnsafeGitMetadataError(
		`${what} leads to a network or device path or another drive; the working tree was not read`,
	);
}

/**
 * Whether `target` is a UNC or device path, or an absolute path on another
 * drive than `volume` (the workspace's filesystem root). A Windows drive
 * letter may be mapped to a network share, and even an `lstat` there is
 * network I/O, so metadata and environment paths must stay on the
 * workspace's own drive. On POSIX every absolute path shares the root `/`.
 */
export function leavesWorkspaceVolume(target: string, volume: string, pathApi: typeof path.posix = path): boolean {
	if (isNetworkPath(target)) return true;
	// Git takes a drive-relative `Z:foo` (or `Z:`) as absolute on that drive; so does this check.
	const drive = pathApi.sep === "\\" ? /^[A-Za-z]:/.exec(target)?.[0] : undefined;
	if (drive === undefined && !pathApi.isAbsolute(target)) return false;
	const driveOf = (root: string) => root.replace(/[\\/]+$/, "").toLowerCase();
	return (drive ?? driveOf(pathApi.parse(target).root)).toLowerCase() !== driveOf(pathApi.parse(volume).root);
}

function refuseRedirect(what: string): UnsafeGitMetadataError {
	return new UnsafeGitMetadataError(`${what}; the working tree was not read`);
}

/**
 * Where `target` (absolute) resolves, following each symlink one component at
 * a time with `lstat` and `readlink`, as the kernel does: a `..` (in `target`
 * or in a link's contents) climbs from where the components before it led,
 * never lexically. A nonexistent tail is kept. Throws
 * {@link UnsafeGitMetadataError} before touching a target that leaves the
 * workspace's `volume` ({@link leavesWorkspaceVolume}).
 */
async function localGitPath(volume: string, target: string, what: string): Promise<string> {
	if (leavesWorkspaceVolume(target, volume)) throw refuseNetwork(what);
	const parsed = path.parse(target);
	let current = parsed.root;
	let components = target.slice(parsed.root.length).split(PATH_SEPARATORS).filter(Boolean);
	let hops = 0;
	while (components.length > 0) {
		const component = components.shift() as string;
		if (component === ".") continue;
		if (component === "..") {
			current = path.dirname(current);
			continue;
		}
		const next = path.join(current, component);
		let stats: Awaited<ReturnType<typeof fs.lstat>>;
		try {
			stats = await fs.lstat(next);
		} catch (error) {
			if (isMissing(error)) {
				// What lies past a missing directory cannot be followed; a `..` there would be climbed lexically.
				if (components.includes("..")) throw refuseRedirect(`${what} climbs out of a missing directory`);
				return path.join(next, ...components);
			}
			throw error;
		}
		if (!stats.isSymbolicLink()) {
			current = next;
			continue;
		}
		if (++hops > MAX_GIT_METADATA_LINK_HOPS) throw new Error(`${what} has too many levels of symbolic links`);
		const link = await fs.readlink(next);
		if (leavesWorkspaceVolume(link, volume)) throw refuseNetwork(what);
		// The link's own components, `..` included, are followed in place; a relative link starts from `current`.
		// (A rooted Windows link without a drive, `\\x`, was refused above as off the workspace's drive.)
		const linkRoot = path.parse(link).root;
		if (linkRoot !== "") {
			// A drive-relative `C:x` names that drive's current directory, which this check cannot know.
			if (!path.isAbsolute(link)) throw refuseRedirect(`${what} goes through a drive-relative link`);
			// One spelling of the root (`C:/` and `C:\\` are the same), so physical paths compare equal.
			current = path.resolve(linkRoot);
		}
		components = [...link.slice(linkRoot.length).split(PATH_SEPARATORS).filter(Boolean), ...components];
	}
	return current;
}

/** Kind of what `target` resolves to after {@link localGitPath}; undefined when it does not exist. */
async function localGitEntry(
	volume: string,
	target: string,
	what: string,
): Promise<{ path: string; kind: "file" | "directory" | "other" } | undefined> {
	const resolved = await localGitPath(volume, target, what);
	try {
		const stats = await fs.lstat(resolved);
		return { path: resolved, kind: stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other" };
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

/** Contents of a metadata file, read only once its own path is local and it is a regular file. */
async function readGitMetadataFile(volume: string, file: string, what: string): Promise<string | undefined> {
	const entry = await localGitEntry(volume, file, what);
	return entry?.kind === "file" ? fs.readFile(entry.path, "utf8") : undefined;
}

/**
 * A path stored in git metadata (`gitdir:`, `commondir`, alternates,
 * `core.worktree`), spelled exactly as git reads it, resolved against `base`
 * and checked. Like git's `realpath`, a `..` climbs from where a link led,
 * not from the link's name. Git keeps leading and trailing spaces in such a
 * path, while the repository resolver trims them, so the two would open
 * different paths: a value with either is refused.
 */
async function localStoredPath(volume: string, stored: string, base: string, what: string): Promise<string> {
	if (stored !== stored.trim()) throw refuseRedirect(`${what} starts or ends with whitespace`);
	if (leavesWorkspaceVolume(stored, volume)) throw refuseNetwork(what);
	return localGitPath(volume, path.isAbsolute(stored) ? stored : `${base}${path.sep}${stored}`, what);
}

/**
 * Refuse when the repository resolver, which joins a stored path onto
 * `logical` without following links first, would read another directory than
 * `physical`, the one git reads and this check walked.
 */
async function assertResolverReadsSameDir(
	volume: string,
	logical: string,
	physical: string,
	what: string,
): Promise<void> {
	if ((await localGitPath(volume, logical, what)) !== physical) {
		throw refuseRedirect(`${what} names another directory for the repository resolver than for git`);
	}
}

/** Git metadata entries checked for one `.git` before refusing (a link may lead into a huge tree). */
const MAX_GIT_METADATA_ENTRIES = 250_000;

/** Directories already walked by {@link assertMetadataTreeStaysLocal}, and how many entries may still be checked. */
interface MetadataWalk {
	visited: Set<string>;
	left: number;
	signal?: AbortSignal;
}

function newMetadataWalk(visited: Set<string>, signal?: AbortSignal): MetadataWalk {
	return { visited, left: MAX_GIT_METADATA_ENTRIES, signal };
}

/** Entries of `dir`, or undefined when it is gone; a directory that cannot be listed is refused with `what`. */
async function listDirectory(dir: string, what: string): Promise<Dirent[] | undefined> {
	try {
		return await fs.readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (isMissing(error)) return undefined;
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM") throw refuseRedirect(`${dir} cannot be listed, so ${what}`);
		throw error;
	}
}

/** Whether `entry` (in `dir`) is a symbolic link, a directory, or neither; undefined when it is gone. */
async function entryKind(dir: string, entry: Dirent): Promise<"link" | "directory" | "other" | undefined> {
	if (entry.isSymbolicLink()) return "link";
	if (entry.isDirectory()) return "directory";
	if (entry.isFile()) return "other";
	// The directory listing did not say what this is.
	try {
		const stats = await fs.lstat(path.join(dir, entry.name));
		return stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "directory" : "other";
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

/**
 * Check every entry below `dir`, a git metadata directory already found
 * local: each symbolic link must stay on the workspace's `volume`
 * ({@link localGitPath}), and a linked directory is walked the same way. Git
 * and the repository resolver open loose refs, packs, loose objects, and
 * state files at any depth below a git dir, so a link anywhere there could
 * lead them to a share.
 */
async function assertMetadataTreeStaysLocal(volume: string, dir: string, walk: MetadataWalk): Promise<void> {
	if (walk.visited.has(dir)) return;
	walk.visited.add(dir);
	walk.signal?.throwIfAborted();
	const entries = await listDirectory(dir, "the links below it cannot be checked");
	for (const entry of entries ?? []) {
		if (--walk.left < 0) {
			throw refuseRedirect(`the git metadata holds more than ${MAX_GIT_METADATA_ENTRIES} entries to check`);
		}
		const named = path.join(dir, entry.name);
		const kind = await entryKind(dir, entry);
		if (kind === "directory") {
			await assertMetadataTreeStaysLocal(volume, named, walk);
		} else if (kind === "link") {
			const target = await localGitEntry(volume, named, named);
			if (target?.kind === "directory") await assertMetadataTreeStaysLocal(volume, target.path, walk);
		}
	}
}

/**
 * Check the loose ref that `HEAD` names, where the repository resolver reads
 * it: below the git dir and the common dir, with no check of the ref name, so
 * `ref: ../x` would reach past the metadata walked by
 * {@link assertMetadataTreeStaysLocal}. A name git would refuse (not under
 * `refs/`, or with an empty, `.`, or `..` component or a backslash) is
 * refused; what is left only descends, so it stays inside the walked
 * directories however the resolver spells them.
 */
async function assertHeadRefStaysLocal(volume: string, gitDir: string, lookupDirs: string[]): Promise<void> {
	const headFile = path.join(gitDir, "HEAD");
	const head = (await readGitMetadataFile(volume, headFile, headFile))?.trim();
	if (!head?.startsWith("ref:")) return;
	const ref = head.slice("ref:".length).trim();
	const parts = ref.split("/");
	if (parts[0] !== "refs" || ref.includes("\\") || parts.some(part => part === "" || part === "." || part === "..")) {
		// The name stays out of the message: it may hold a secret, which an escaped spelling would hide from masking.
		throw refuseRedirect(`${headFile} names a ref git would refuse`);
	}
	for (const dir of lookupDirs) {
		await localGitPath(volume, path.join(dir, ref), `the ref ${ref} named by ${headFile}`);
	}
}

/** Git follows `info/alternates` of each alternate object store this deep. */
const MAX_ALTERNATE_DEPTH = 5;

/**
 * Check the object alternates of `objects` (already local), and theirs, as
 * deep as git follows them. Like git, a store already seen is skipped, so a
 * cycle or a repeated line costs one visit.
 */
async function assertLocalAlternates(
	volume: string,
	objects: string,
	gitDir: string,
	walk: MetadataWalk,
	depth: number,
	visited: Set<string> = new Set([objects]),
): Promise<void> {
	if (depth > MAX_ALTERNATE_DEPTH) return;
	const alternatesFile = path.join(objects, "info", "alternates");
	const alternates = await readGitMetadataFile(volume, alternatesFile, alternatesFile);
	for (const line of alternates?.split("\n") ?? []) {
		if (line === "" || line.startsWith("#")) continue;
		// Git C-unquotes a quoted line; refuse it rather than reimplement the unquoting.
		if (line.startsWith('"')) throw refuseNetwork(`a quoted object alternate of ${gitDir}`);
		const alternate = await localStoredPath(volume, line, objects, `an object alternate of ${gitDir}`);
		if (visited.has(alternate)) continue;
		visited.add(alternate);
		if ((await localGitEntry(volume, alternate, alternate))?.kind === "directory") {
			// Git opens its packs and loose objects as it does the repository's own.
			await assertMetadataTreeStaysLocal(volume, alternate, walk);
			await assertLocalAlternates(volume, alternate, gitDir, walk, depth + 1, visited);
		}
	}
}

/** Where the metadata being checked sends git. */
interface GitDirContext {
	/** The workspace's filesystem root; see {@link leavesWorkspaceVolume}. */
	volume: string;
	/**
	 * The working tree git reads: the directory that holds the `.git` name,
	 * link-resolved. Undefined where git takes no `core.worktree` from the
	 * config: a git dir with a `commondir`, and that common dir.
	 */
	worktree?: string;
	/** Each spelling of a git directory that a relative `core.worktree` may be resolved against. */
	bases: string[];
	/** Shared by every git dir one audit checks. */
	walk: MetadataWalk;
}

/**
 * Refuse a repository config file that redirects git: any `include` or
 * `includeIf` (git would read another file, possibly on a share), a
 * `core.worktree` on a UNC or device path or another drive or, where git
 * takes it, naming anything but {@link GitDirContext.worktree}, or a
 * `core.attributesFile` or `core.excludesFile` on a UNC or device path or
 * another drive. Git parses the file without following its includes.
 * Order files are refused from the effective config before running status or
 * diff, including values from outside this file.
 */
async function assertConfigStaysLocal(file: string, context: GitDirContext, signal?: AbortSignal): Promise<void> {
	const entry = await localGitEntry(context.volume, file, file);
	if (!entry) return;
	if (entry.kind !== "file") throw refuseRedirect(`${file} is not a regular file`);
	for (const [key, value] of await git.config.entriesOfFile(entry.path, signal)) {
		if (key.startsWith("include.") || key.startsWith("includeif.")) {
			// The key stays out of the message: git lowercases it, so a secret in it would slip past masking.
			throw refuseRedirect(`${file} includes another config file`);
		}
		if (key === "core.worktree") {
			if (value === undefined) throw refuseRedirect(`${file} sets core.worktree without a path`);
			for (const base of context.bases) {
				const target = await localStoredPath(context.volume, value, base, `core.worktree in ${file}`);
				if (context.worktree !== undefined && target !== context.worktree) {
					throw refuseRedirect(`core.worktree in ${file} moves the working tree away from ${context.worktree}`);
				}
			}
		}
		if (
			(key === "core.attributesfile" || key === "core.excludesfile") &&
			value &&
			(leavesWorkspaceVolume(value, context.volume) || leavesWorkspaceVolume(value.trim(), context.volume))
		) {
			throw refuseNetwork(`${key} in ${file}`);
		}
	}
}

/** Metadata files git reads for status and diff that must be regular files in place, not links. */
const IN_PLACE_GIT_FILES = [["info", "exclude"], ["info", "attributes"], ["info", "grafts"], ["shallow"]] as const;

/**
 * Check one metadata directory: every link below it
 * ({@link assertMetadataTreeStaysLocal}), the loose ref its `HEAD` names, its
 * config files, the {@link IN_PLACE_GIT_FILES}, `commondir`, and alternates.
 */
async function assertLocalGitDir(
	gitDir: string,
	context: GitDirContext,
	followCommonDir: boolean,
	signal?: AbortSignal,
): Promise<void> {
	// Git touches a split index's shared base even on reads with optional locking disabled.
	const entries = await listDirectory(gitDir, "a split index cannot be ruled out");
	if (entries?.some(entry => entry.name.toLowerCase().startsWith("sharedindex."))) {
		throw refuseRedirect(`${gitDir} holds a split index base`);
	}
	await assertMetadataTreeStaysLocal(context.volume, gitDir, context.walk);
	for (const parts of IN_PLACE_GIT_FILES) {
		const named = path.join(gitDir, ...parts);
		const entry = await localGitEntry(context.volume, named, named);
		if (entry && (entry.path !== named || entry.kind !== "file")) {
			throw refuseRedirect(`${named} is a link or not a regular file`);
		}
	}
	let commonDir: string | undefined;
	if (followCommonDir) {
		const commonFile = path.join(gitDir, "commondir");
		const common = await readGitMetadataFile(context.volume, commonFile, commonFile);
		// Git ignores an empty file and strips only the trailing line breaks of any other.
		if (common) {
			const stored = common.replace(/[\r\n]+$/, "");
			const what = `the commondir of ${gitDir}`;
			commonDir = await localStoredPath(context.volume, stored, gitDir, what);
			for (const base of context.bases) {
				await assertResolverReadsSameDir(context.volume, path.resolve(base, stored), commonDir, what);
			}
		}
	}
	await assertHeadRefStaysLocal(context.volume, gitDir, commonDir === undefined ? [gitDir] : [gitDir, commonDir]);
	const scope: GitDirContext = {
		walk: context.walk,
		volume: context.volume,
		// Git takes `core.worktree` only from a git dir without a `commondir`.
		worktree: commonDir === undefined ? context.worktree : undefined,
		bases: [...new Set([...context.bases, gitDir])],
	};
	for (const name of ["config", "config.worktree"]) {
		await assertConfigStaysLocal(path.join(gitDir, name), scope, signal);
	}
	const objects = await localGitPath(context.volume, path.join(gitDir, "objects"), path.join(gitDir, "objects"));
	await assertLocalAlternates(context.volume, objects, gitDir, context.walk, 0);
	if (commonDir !== undefined) await assertLocalGitDir(commonDir, scope, false, signal);
}

/** Variables that point git at another repository, working tree, index, or object store than discovery finds. */
const GIT_REDIRECTING_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_GRAFT_FILE",
	"GIT_SHALLOW_FILE",
] as const;

/**
 * Refuse an environment that redirects git ({@link GIT_REDIRECTING_ENV}), or
 * a `GIT_CEILING_DIRECTORIES` entry that leaves the workspace's `volume` or
 * links off it (discovery resolves each entry). Trace destinations are
 * disabled by the audit's git commands.
 */
async function assertGitEnvironmentStaysLocal(volume: string): Promise<void> {
	const redirecting = new Set<string>(GIT_REDIRECTING_ENV);
	for (const [rawName, value] of Object.entries(projectSafeSpawnEnv())) {
		if (!value) continue;
		// Windows environment names are case-insensitive.
		const name = rawName.toUpperCase();
		if (redirecting.has(name)) throw refuseRedirect(`the environment variable ${name} redirects git`);
		if (name !== "GIT_CEILING_DIRECTORIES") continue;
		for (const target of value.split(path.delimiter)) {
			if (leavesWorkspaceVolume(target, volume)) throw refuseNetwork(`the environment variable ${name}`);
			if (path.isAbsolute(target)) await localGitPath(volume, target, `the environment variable ${name}`);
		}
	}
}

/**
 * Every path a `.git` file can be read as naming: the repository resolver's
 * reading, and git's own (everything after `gitdir: ` up to trailing line
 * breaks), which accepts content the resolver skips.
 */
function gitDirPointers(content: string): string[] {
	const pointers = new Set<string>();
	const resolved = git.parseGitDirPointer(content);
	if (resolved !== null) pointers.add(resolved);
	if (content.startsWith("gitdir: ")) pointers.add(content.slice("gitdir: ".length).replace(/[\r\n]+$/, ""));
	return [...pointers];
}

/**
 * Check the `.git` in `dir`, if any: the `.git` itself (a symlink, or a
 * `gitdir:` file read both as the resolver and as git read it, and the git
 * dir each reading names, which must be the same directory), and the git dir
 * it leads to ({@link assertLocalGitDir}). `proven` holds metadata
 * directories already walked by an earlier check; each `.git` gets its own
 * entry budget.
 */
async function assertDotGitStaysLocal(
	dir: string,
	volume: string,
	proven: Set<string>,
	signal?: AbortSignal,
): Promise<void> {
	const candidate = path.join(dir, ".git");
	const entry = await localGitEntry(volume, candidate, candidate);
	if (entry === undefined || entry.kind === "other") return;
	const worktree = await localGitPath(volume, dir, dir);
	const walk = newMetadataWalk(proven, signal);
	if (entry.kind === "directory") {
		await assertLocalGitDir(entry.path, { volume, worktree, bases: [candidate], walk }, true, signal);
		return;
	}
	for (const pointer of gitDirPointers(await fs.readFile(entry.path, "utf8"))) {
		// A relative pointer is relative to the directory that holds the `.git` name, not to a link target.
		const what = `the gitdir named by ${candidate}`;
		const gitDir = await localStoredPath(volume, pointer, dir, what);
		if ((await localGitEntry(volume, gitDir, gitDir))?.kind === "directory") {
			const named = path.resolve(dir, pointer);
			await assertResolverReadsSameDir(volume, named, gitDir, what);
			await assertLocalGitDir(gitDir, { volume, worktree, bases: [named], walk }, true, signal);
		}
	}
}

/**
 * Refuse a workspace whose git metadata leads to a UNC or device path or to
 * another drive than the workspace's ({@link leavesWorkspaceVolume}), or
 * redirects git, before anything resolves the repository or runs git, both of
 * which follow it. An environment that redirects git, or names a ceiling
 * directory off the workspace's drive, is refused
 * ({@link assertGitEnvironmentStaysLocal}).
 * Every `.git` from `cwd` up to the filesystem root is checked
 * ({@link assertDotGitStaysLocal}), since repository discovery moves past one
 * that does not resolve.
 */
export async function assertLocalGitMetadata(cwd: string, signal?: AbortSignal): Promise<void> {
	let dir = path.resolve(cwd);
	const volume = path.parse(dir).root;
	await assertGitEnvironmentStaysLocal(volume);
	const proven = new Set<string>();
	for (;;) {
		await assertDotGitStaysLocal(dir, volume, proven, signal);
		const parent = path.dirname(dir);
		if (parent === dir) return;
		dir = parent;
	}
}

/**
 * Whether `<dir>/.git` exists for git: a `.git` that cannot be reached
 * (`dir` cannot be searched) is no nested repository to git either.
 */
async function gitCanReachDotGit(dir: string): Promise<boolean> {
	try {
		await fs.lstat(path.join(dir, ".git"));
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (isMissing(error) || code === "EACCES" || code === "EPERM") return false;
		throw error;
	}
}

/** Whether git walks into a link to a directory in the working tree: Git for Windows does for a junction. */
function gitWalksDirectoryLinks(): boolean {
	return process.platform === "win32";
}

/** Working tree entries walked for nested repositories before refusing. */
const MAX_WORKTREE_ENTRIES = 2_000_000;

/**
 * Check the `.git` of every directory below `root`, the working tree, as
 * {@link assertLocalGitMetadata} checks the repository's own
 * ({@link assertDotGitStaysLocal}). `git status` probes each untracked
 * directory for a nested repository, opening its `.git` and the git dir that
 * names, and status and diff resolve the `HEAD` of each submodule. On
 * POSIX a link in the working tree is not followed, as git does not follow
 * it. Git for Windows walks into a directory junction as into a directory,
 * and Node cannot tell a junction from a directory symlink, so on Windows
 * every link to a directory is checked ({@link localGitEntry}) and walked
 * under the name git uses, each target once. An ignored directory is walked
 * too: that costs time, but cannot miss one git probes.
 */
export async function assertNestedGitStaysLocal(root: string, signal?: AbortSignal): Promise<void> {
	const top = path.resolve(root);
	const volume = path.parse(top).root;
	const proven = new Set<string>();
	const stack = [top];
	// Link targets already walked (and the top), so a junction cycle ends.
	const linkedDirs = new Set([await localGitPath(volume, top, top)]);
	let left = MAX_WORKTREE_ENTRIES;
	while (stack.length > 0) {
		signal?.throwIfAborted();
		const dir = stack.pop() as string;
		// Opened by path, as git opens it: a case-insensitive volume finds `.GIT` too.
		if (dir !== top && (await gitCanReachDotGit(dir))) await assertDotGitStaysLocal(dir, volume, proven, signal);
		let entries: Dirent[] | undefined;
		try {
			entries = await listDirectory(dir, "a nested repository below it cannot be checked");
		} catch (error) {
			// Git cannot list it either; its own `.git` was checked above.
			if (!(error instanceof UnsafeGitMetadataError) || dir === top) throw error;
			continue;
		}
		for (const entry of entries ?? []) {
			if (--left < 0)
				throw refuseRedirect(`the working tree holds more than ${MAX_WORKTREE_ENTRIES} entries to check`);
			if (entry.name === ".git") continue;
			const named = path.join(dir, entry.name);
			const kind = await entryKind(dir, entry);
			if (kind === "directory") {
				stack.push(named);
			} else if (kind === "link" && gitWalksDirectoryLinks()) {
				const target = await localGitEntry(volume, named, named);
				if (target?.kind === "directory" && !linkedDirs.has(target.path)) {
					linkedDirs.add(target.path);
					stack.push(named);
				}
			}
		}
	}
}

/** Line that replaces the body of a hunk withheld by {@link redactUnifiedDiff}. */
export const WITHHELD_HUNK_LINE = "[hunk body withheld: it holds a configured secret that spans lines]";

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * Mask configured secrets in a unified diff (read with `--no-color`). Each
 * line's `+`, `-`, or ` ` marker interrupts a secret that spans lines, so a
 * literal match over the diff text misses it. Every hunk's old side (context
 * and removed lines) and new side (context and added lines) are rebuilt
 * without markers, with a line break before and after; a side whose masking
 * differs from masking its lines one by one holds a secret across lines (or
 * ending in a line break), and that hunk's body is withheld (its header is
 * kept). A hunk whose body does not parse is withheld too. Everything else is
 * masked line by line.
 */
export function redactUnifiedDiff(diff: string, redact: FreshAuditRedactor): string {
	const lines = diff.split("\n");
	const out: string[] = [];
	const spansLines = (side: string[]) =>
		redact(`\n${side.join("\n")}\n`) !== `\n${side.map(line => redact(line)).join("\n")}\n`;
	let index = 0;
	while (index < lines.length) {
		const line = lines[index++];
		out.push(line);
		const header = HUNK_HEADER.exec(line);
		if (!header) continue;
		let oldLeft = header[1] === undefined ? 1 : Number(header[1]);
		let newLeft = header[2] === undefined ? 1 : Number(header[2]);
		const start = index;
		const oldSide: string[] = [];
		const newSide: string[] = [];
		while (index < lines.length && (oldLeft > 0 || newLeft > 0 || lines[index].startsWith("\\"))) {
			const body = lines[index];
			// `diff.suppressBlankEmpty` prints an empty context line without its space.
			const marker = body === "" ? " " : body[0];
			const text = body.slice(1);
			if (marker === " ") {
				oldSide.push(text);
				newSide.push(text);
				oldLeft--;
				newLeft--;
			} else if (marker === "-") {
				oldSide.push(text);
				oldLeft--;
			} else if (marker === "+") {
				newSide.push(text);
				newLeft--;
			} else if (marker !== "\\") {
				break;
			}
			index++;
		}
		const parsed = oldLeft === 0 && newLeft === 0;
		if (!parsed || spansLines(oldSide) || spansLines(newSide)) out.push(WITHHELD_HUNK_LINE);
		else out.push(...lines.slice(start, index));
	}
	return out.map(line => redact(line)).join("\n");
}

/**
 * Capture the git working tree (status + diff against HEAD, including staged
 * changes). Outside a repository this degrades to `not_git` instead of failing.
 * The evidence commands do not update the index, run configured helpers, or
 * lazily fetch objects. `redact` masks secrets before truncation.
 */
export async function collectWorkspaceState(
	cwd: string,
	signal?: AbortSignal,
	redact: FreshAuditRedactor = text => text,
): Promise<FreshAuditWorkspaceState> {
	try {
		await assertLocalGitMetadata(cwd, signal);
	} catch (error) {
		return { kind: "git_error", message: redact(error instanceof Error ? error.message : String(error)) };
	}
	let root: string | null;
	try {
		// Do not run Git discovery on a directory whose .git entry did not resolve.
		root = (await git.repo.resolve(cwd))?.repoRoot ?? null;
	} catch {
		root = null;
	}
	if (!root) return { kind: "not_git" };
	try {
		await assertNestedGitStaysLocal(root, signal);
		const inert = { inertWorktreeRead: true, signal } as const;
		const status = truncateChars(
			redact(
				await git.status(cwd, {
					...inert,
					porcelainV1: true,
					untrackedFiles: "all",
				}),
			),
			MAX_GIT_STATUS_CHARS,
		);
		const head = await git.head.sha(cwd, signal, { noTrace: true });
		// Without a HEAD commit there is nothing to diff against; report staged and unstaged changes.
		const diffText = head
			? await git.diff(cwd, { ...inert, base: "HEAD" })
			: `${await git.diff(cwd, { ...inert, cached: true })}${await git.diff(cwd, inert)}`;
		const diff = truncateChars(redactUnifiedDiff(diffText, redact), MAX_GIT_DIFF_CHARS);
		return {
			kind: "git",
			root: redact(root),
			head,
			status: status.text,
			...(status.truncatedChars ? { statusTruncatedChars: status.truncatedChars } : {}),
			diff: diff.text,
			...(diff.truncatedChars ? { diffTruncatedChars: diff.truncatedChars } : {}),
		};
	} catch (error) {
		return { kind: "git_error", message: redact(error instanceof Error ? error.message : String(error)) };
	}
}

/** Latest `fresh-audit` custom entry on the current branch, if any. */
export function findPriorAuditEntry(entries: readonly SessionEntry[]): FreshAuditEntryData | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry.type !== "custom" || entry.customType !== FRESH_AUDIT_ENTRY_TYPE) continue;
		const data = entry.data as Partial<FreshAuditEntryData> | undefined;
		if (
			data &&
			typeof data.artifact === "string" &&
			typeof data.bundleHash === "string" &&
			typeof data.verdict === "string" &&
			typeof data.createdAt === "string" &&
			data.sectionHashes &&
			typeof data.traceTotal === "number"
		) {
			return data as FreshAuditEntryData;
		}
	}
	return undefined;
}

/** Decoded byte length and SHA-256 of a base64 image payload. */
function describeImagePayload(data: string): { bytes: number; sha256: string } {
	const decoded = Buffer.from(data, "base64");
	return { bytes: decoded.byteLength, sha256: createHash("sha256").update(decoded).digest("hex") };
}

/** Whether a base64 payload is exactly the image `ref` describes. */
export function verifyImagePayload(ref: FreshAuditImageRef, data: string): boolean {
	const payload = describeImagePayload(data);
	return payload.sha256 === ref.sha256 && payload.bytes === ref.bytes;
}

/**
 * Persist the inline images of the extracted requests as session artifacts
 * and verify the ones a restart seed carried. Returns the bundle's request
 * section plus the image payloads, in reference order and deduplicated by
 * content, for the critic to see directly. An image that cannot be persisted
 * or verified fails the audit instead of being dropped. An inline image that
 * one of `knownImages` (a prior audit's refs) still stores verbatim reuses
 * that artifact instead of saving another copy.
 */
export async function resolveUserRequestImages(
	extracted: Readonly<ExtractedUserRequests>,
	store: FreshAuditImageStore,
	knownImages: readonly FreshAuditImageRef[] = [],
): Promise<{ userRequests: FreshAuditEvidenceBundle["userRequests"]; attachments: ImageContent[] }> {
	const attachments: ImageContent[] = [];
	const bySha = new Map<string, FreshAuditImageRef>();
	const storedCopy = async (mimeType: string, payload: { bytes: number; sha256: string }, data: string) => {
		for (const known of knownImages) {
			if (known.sha256 !== payload.sha256 || known.bytes !== payload.bytes || known.mimeType !== mimeType) continue;
			if ((await store.load(known.artifact)) === data) return known;
		}
		return undefined;
	};
	const entries: FreshAuditUserRequest[] = [];
	for (const draft of extracted.entries) {
		const { pendingImages, ...request } = draft;
		const images: FreshAuditImageRef[] = [];
		for (const [position, pending] of (pendingImages ?? []).entries()) {
			const label = `Image ${position + 1} of user request ${draft.index}`;
			let ref: FreshAuditImageRef;
			let data: string;
			if (pending.kind === "malformed") {
				throw new Error(`${label} has a malformed carried image reference; the restart seed is corrupt.`);
			}
			if (pending.kind === "inline") {
				data = pending.data;
				const payload = describeImagePayload(data);
				ref = bySha.get(payload.sha256) ??
					(await storedCopy(pending.mimeType, payload, data)) ?? {
						artifact: await store.save(data),
						mimeType: pending.mimeType,
						...payload,
					};
			} else {
				ref = pending.ref;
				const loaded = await store.load(ref.artifact);
				if (loaded === undefined) {
					throw new Error(`${label} (${ref.artifact}) is missing from this session's artifacts.`);
				}
				if (!verifyImagePayload(ref, loaded)) {
					throw new Error(`${label} (${ref.artifact}) does not match its recorded sha256.`);
				}
				data = loaded;
			}
			if (!bySha.has(ref.sha256)) {
				bySha.set(ref.sha256, ref);
				attachments.push({ type: "image", data, mimeType: ref.mimeType });
			}
			images.push(ref);
		}
		entries.push({ ...request, ...(images.length > 0 ? { images } : {}) });
	}
	const unverified = extracted.unverifiedSeeds ? { unverifiedSeeds: extracted.unverifiedSeeds } : {};
	return { userRequests: { entries, omitted: extracted.omitted, ...unverified }, attachments };
}

/**
 * Request section as hashed for `sectionHashes`: image artifact ids are
 * per-session storage locations, so only the image content identity counts.
 */
function userRequestsHashView(userRequests: FreshAuditEvidenceBundle["userRequests"]): unknown {
	return {
		omitted: userRequests.omitted,
		...(userRequests.unverifiedSeeds ? { unverifiedSeeds: userRequests.unverifiedSeeds } : {}),
		entries: userRequests.entries.map(request =>
			request.images
				? {
						...request,
						images: request.images.map(({ mimeType, bytes, sha256 }) => ({ mimeType, bytes, sha256 })),
					}
				: request,
		),
	};
}

export interface BuildEvidenceBundleInput {
	sessionId: string;
	cwd: string;
	entries: readonly SessionEntry[];
	/** Request section with image references resolved by {@link resolveUserRequestImages}. */
	userRequests: FreshAuditEvidenceBundle["userRequests"];
	workspace: FreshAuditWorkspaceState;
	artifactPaths: FreshAuditArtifactPath[];
	userFocus?: string;
}

/**
 * Hash input for a section: masked secrets count as one stable token, so the
 * audit delta does not report a change only because a later process masked
 * the same secret with a different placeholder.
 */
function sectionHashInput(value: unknown): string {
	return canonicalJson(value).replace(SECRET_PLACEHOLDER, "#GJC1_secret#");
}

/** Assemble the bundle from already-collected inputs. Pure and deterministic. */
export function buildEvidenceBundle(input: BuildEvidenceBundleInput): {
	bundle: FreshAuditEvidenceBundle;
	bundleHash: string;
	evidenceHash: string;
} {
	const userRequests = input.userRequests;
	const trace = extractTrace(input.entries);
	const sectionHashes: FreshAuditSectionHashes = {
		userRequests: sha256Hex(sectionHashInput(userRequestsHashView(userRequests))),
		trace: sha256Hex(sectionHashInput(trace)),
		workspace: sha256Hex(sectionHashInput(input.workspace)),
		artifactPaths: sha256Hex(sectionHashInput(input.artifactPaths)),
	};
	const prior = findPriorAuditEntry(input.entries);
	let priorAudit: FreshAuditPriorAudit | undefined;
	if (prior) {
		const changedSections = (Object.keys(sectionHashes) as Array<keyof FreshAuditSectionHashes>).filter(
			key => prior.sectionHashes[key] !== sectionHashes[key],
		);
		priorAudit = {
			artifact: prior.artifact,
			bundleHash: prior.bundleHash,
			verdict: prior.verdict,
			createdAt: prior.createdAt,
			delta: {
				evidenceChanged: changedSections.length > 0,
				changedSections,
				newTraceEntries: Math.max(0, trace.total - prior.traceTotal),
			},
		};
	}
	const trimmedFocus = input.userFocus?.trim();
	const focus = trimmedFocus ? truncateChars(trimmedFocus, MAX_FOCUS_CHARS) : undefined;
	const bundle: FreshAuditEvidenceBundle = {
		schema: FRESH_AUDIT_BUNDLE_SCHEMA,
		sessionId: input.sessionId,
		cwd: input.cwd,
		...(focus ? { userFocus: focus.text } : {}),
		...(focus?.truncatedChars ? { userFocusTruncatedChars: focus.truncatedChars } : {}),
		userRequests,
		trace,
		workspace: input.workspace,
		artifactPaths: input.artifactPaths,
		sectionHashes,
		...(priorAudit ? { priorAudit } : {}),
	};
	return { bundle, bundleHash: hashEvidenceBundle(bundle), evidenceHash: evidenceHashFromSections(sectionHashes) };
}

/**
 * Collect workspace inputs, resolve request image references, and build the bundle for
 * a session branch. `attachments` are the request images for the critic.
 */
export async function collectEvidenceBundle(options: {
	sessionId: string;
	cwd: string;
	entries: readonly SessionEntry[];
	images: FreshAuditImageStore;
	/** Image refs of a prior audit, reused when their artifact still holds the same payload. */
	knownImages?: readonly FreshAuditImageRef[];
	userFocus?: string;
	/** Ids of the `entries` that are recorded restart seeds (`recordedRestartSeeds`). */
	recordedSeeds: ReadonlySet<string>;
	/** Masks configured secrets in session text, the workspace state, and the focus before anything is bounded or encoded. */
	redact?: FreshAuditRedactor;
	signal?: AbortSignal;
}): Promise<{
	bundle: FreshAuditEvidenceBundle;
	bundleHash: string;
	evidenceHash: string;
	attachments: ImageContent[];
}> {
	const { redact } = options;
	const entries = redact ? redactSessionEntries(options.entries, redact) : options.entries;
	const [workspace, artifactPaths] = await Promise.all([
		collectWorkspaceState(options.cwd, options.signal, redact),
		// Paths are taken from the masked text; existence is checked on the paths they were masked from.
		annotateArtifactPathExistence(
			extractArtifactPaths(entries),
			options.cwd,
			redact ? unmaskedArtifactPaths(options.entries, redact) : undefined,
		),
	]);
	options.signal?.throwIfAborted();
	const { userRequests, attachments } = await resolveUserRequestImages(
		extractUserRequests(entries, options.recordedSeeds),
		options.images,
		options.knownImages,
	);
	return {
		...buildEvidenceBundle({
			sessionId: options.sessionId,
			// Only the recorded copy is masked; the audit itself runs in the real workspace.
			cwd: redact ? redact(options.cwd) : options.cwd,
			entries,
			userRequests,
			workspace,
			artifactPaths,
			userFocus: options.userFocus === undefined || !redact ? options.userFocus : redact(options.userFocus),
		}),
		attachments,
	};
}
