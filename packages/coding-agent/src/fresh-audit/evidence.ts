/**
 * Runtime-built evidence bundle for `/fresh-audit`.
 *
 * The bundle is assembled mechanically from the session transcript and
 * workspace, without asking the orchestrator model to summarize them.
 * Assistant prose and every thinking/reasoning block are dropped. Only user
 * requests (including explicit skill invocations), tool calls with bounded
 * outcomes, Git working-tree state, and referenced non-code artifact paths survive.
 */
import { createHash } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AgentMessage, INTENT_FIELD, LEGACY_INTENT_FIELD } from "@gajae-code/agent-core";
import type { ImageContent, TextContent, ToolResultMessage } from "@gajae-code/ai/core";
import { isRecord } from "@gajae-code/utils";
import { projectSafeSpawnEnv } from "@gajae-code/utils/shell-config";
import { canonicalJson } from "../sdk/broker/canonical-json";
import { SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "../session/messages";
import type { CustomMessageEntry, SessionEntry } from "../session/session-manager";
import { hasTruncatedOutput } from "../tools/output-meta";
import { expandTilde } from "../tools/path-utils";
import * as git from "../utils/git";
import { imageReferenceNumbers } from "../utils/pasted-image-path";
import { workspacePhysicalPath } from "./workspace-guard";

export const FRESH_AUDIT_BUNDLE_SCHEMA = "gjc.fresh_audit.evidence.v1";
/** Session custom-entry type recording each persisted audit (never sent to the model). */
export const FRESH_AUDIT_ENTRY_TYPE = "fresh-audit";
/** Reserved custom message type for a restart seed. The label alone confers no provenance. */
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
const MAX_EXCLUDED_SUBMODULES = 40;
const MAX_ARTIFACT_PATHS = 40;

/**
 * Extensions treated as non-code / multimodal inputs and outputs (images,
 * media, documents, data exports).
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
	/** The request came from a verified restart seed rather than the live transcript. */
	carried?: true;
	text: string;
	/** Characters omitted from the end of an oversized request. */
	truncatedChars?: number;
	/** Inline images attached to the request, in order. */
	images?: FreshAuditImageRef[];
}

/** UTF-16 offsets into the masked text. An empty list means only the whole request is a field. */
export type FreshAuditRequestFieldSpans = readonly (readonly [start: number, end: number])[];

/** A user request as read from the transcript; its images are resolved by {@link resolveUserRequestImages}. */
export interface FreshAuditUserRequestDraft extends Omit<FreshAuditUserRequest, "images"> {
	/** Internal restart metadata, not part of the evidence bundle. Absent when boundaries are unknown. */
	fieldSpans?: FreshAuditRequestFieldSpans;
	pendingImages?: (
		| { kind: "inline"; data: string; mimeType: string }
		| { kind: "carried"; ref: FreshAuditImageRef; maskedMimeType?: string }
		| { kind: "malformed" }
	)[];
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
	/** Inserted newline offsets, distinct from newlines inside a single block. */
	blockJoins?: number[];
	/** Positive producer evidence of clipping or pruning, separate from the audit's own bound. */
	outputTruncated?: true;
	truncatedChars?: number;
	images?: number;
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
	/** True only if the execution producer retained its complete output. */
	outputComplete?: boolean;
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
			/** Repository-relative paths whose submodule working-tree changes were not collected. */
			excludedSubmodules?: string[];
			excludedSubmodulesOmitted?: number;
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
	/** Absent from evidence that did not collect the workspace. */
	workspace?: string;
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
	/** Present when the audit artifact was copied into a restarted session. */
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
		/** Middle requests left out for size, including gaps inherited through a verified seed. */
		omitted: number;
		/** Seeds with missing provenance or outside the seed window, including inherited gaps. */
		unverifiedSeeds?: number;
	};
	trace: { entries: FreshAuditTraceEntry[]; total: number; omitted: number };
	/** Absent from evidence that did not collect the workspace. */
	workspace?: FreshAuditWorkspaceState;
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

/**
 * Copy one property of an arbitrary string-keyed object (tool arguments) as an
 * own data property. Plain assignment of `__proto__` would set the prototype
 * and drop the value.
 */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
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
			setOwn(bounded, key, boundValue(item, depth + 1));
		}
		return bounded;
	}
	return value;
}

/**
 * Drop model-authored tracing narration from tool-call arguments while keeping
 * a `intent` value that the tool's own schema declares as domain data. Legacy
 * `_i` narration is always dropped.
 */
function stripIntent(
	args: Record<string, unknown>,
	toolName: string | undefined,
	intentOwnedTools?: ReadonlySet<string>,
): Record<string, unknown> {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const ownsIntent = toolName !== undefined && intentOwnedTools?.has(toolName) === true;
	if ((ownsIntent || !(INTENT_FIELD in args)) && !(LEGACY_INTENT_FIELD in args)) return args;
	const rest: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		if (key === LEGACY_INTENT_FIELD) continue;
		if (!ownsIntent && key === INTENT_FIELD) continue;
		rest[key] = value;
	}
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

export function checkedRedactor<T extends (text: string) => string>(redact: T) {
	// Preserve the Git redactor's withholding flags and bounded matching policy.
	return Object.assign((text: string) => {
		const masked = redact(text);
		assertNestedJsonMasked(masked, redact);
		return masked;
	}, redact);
}

/** Decode for inspection only. A clipped field or an escaped fragment in prose
 * can contain a complete secret without either of its JSON delimiters. */
function assertNestedJsonMasked(text: string, redact: (text: string) => string): void {
	const jsonEscape = /\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/g;
	for (let depth = 0; ; depth++) {
		checkJsonTokens(text, redact);
		if (!text.includes("\\")) return;
		const decoded = text.replace(jsonEscape, sequence => JSON.parse(`"${sequence}"`));
		if (decoded === text) return;
		if (depth >= 8 || redact(decoded) !== decoded) {
			throw new Error("Secret masking could not verify nested JSON in the fresh audit.");
		}
		text = decoded;
	}
}

function isCompleteJsonDocument(text: string): boolean {
	if (!/^\s*["[{]/.test(text)) return false;
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

// Check individual strings as well as the enclosing text for anchored rules.
function checkJsonTokens(text: string, redact: (text: string) => string): void {
	if (!text.includes('"')) return;
	const structured = isCompleteJsonDocument(text);
	let budget = 16 * text.length;
	for (let start = text.indexOf('"'); start >= 0; start = text.indexOf('"', start + 1)) {
		let end = start + 1;
		while (end < text.length && text[end] !== '"') {
			if (--budget < 0) throw new Error("Secret masking cannot verify overlapping JSON strings.");
			end += text[end] === "\\" ? 2 : 1;
		}
		if (end >= text.length) break;
		const token = text.slice(start, end + 1);
		let decoded: string;
		try {
			decoded = JSON.parse(token);
		} catch {
			continue; // Ordinary quoted prose need not be valid JSON.
		}
		if (redact(decoded) !== decoded) {
			throw new Error("Secret masking could not verify nested JSON in the fresh audit.");
		}
		// A complete encoded document retains its boundaries inside a prose
		// wrapper. Its interior is inspected on the next decode pass.
		if (structured) start = end;
		// In prose the gap between two quoted fields could itself parse as a
		// document. Its closing quote must remain a possible opening delimiter.
		else if (isCompleteJsonDocument(decoded)) start = end - 1;
	}
}

function requestFieldSpans(parts: readonly string[], offset: number): FreshAuditRequestFieldSpans {
	return parts.map(part => {
		const start = offset;
		const end = start + part.length;
		offset = end + 1;
		return [start, end] as const;
	});
}

function splitContent(
	content: string | (TextContent | ImageContent)[],
	redact?: FreshAuditRedactor,
	includeFieldSpans = false,
): { text: string; images: ImageContent[]; fieldSpans?: FreshAuditRequestFieldSpans } {
	if (typeof content === "string") {
		return { text: redact ? redact(content) : content, images: [], ...(includeFieldSpans ? { fieldSpans: [] } : {}) };
	}
	const images: ImageContent[] = [];
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") parts.push(redact ? redact(block.text) : block.text);
		else if (block.type === "image") images.push(block);
	}
	const text = parts.join("\n");
	if (parts.length > 1 && redact && redact(text) !== text) {
		throw new Error("Secret masking cannot preserve the original text block boundaries.");
	}
	return {
		text,
		images,
		...(includeFieldSpans ? { fieldSpans: parts.length > 1 ? requestFieldSpans(parts, 0) : [] } : {}),
	};
}

/** Masks configured secrets in session text; see {@link redactSessionEntries}. */
export type FreshAuditRedactor = ((text: string) => string) & {
	readonly withholdDiff?: boolean;
	readonly withholdWorkspace?: boolean;
};

/**
 * Copy of `value` with `redact` applied to every string, property names
 * included: tool arguments are arbitrary string-keyed objects. Two names that
 * mask to the same text keep both values under numbered names. With
 * `keepBinary`, an exact image block keeps its binary fields;
 * model-written values (tool call arguments, critic output) have no
 * images, so there an image-shaped object is text like any other.
 */
export function redactStrings<T>(value: T, redact: FreshAuditRedactor, keepBinary = true): T {
	if (typeof value === "string") return redact(value) as T;
	if (Array.isArray(value)) return value.map(item => redactStrings(item, redact, keepBinary)) as T;
	if (!value || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	const exactImage =
		record.type === "image" && typeof record.data === "string" && hasOnlyKeys(record, IMAGE_BLOCK_KEYS);
	if (keepBinary && exactImage) {
		return (typeof record.mimeType === "string" ? { ...record, mimeType: redact(record.mimeType) } : value) as T;
	}
	const copy: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(record)) {
		const masked = redact(key);
		let name = masked;
		for (let n = 2; Object.hasOwn(copy, name); n++) name = `${masked}#${n}`;
		const modelWritten = record.type === "toolCall" && key === "arguments";
		setOwn(copy, name, redactStrings(item, redact, keepBinary && !modelWritten));
	}
	return copy as T;
}

/**
 * Mask fields used by trace and artifact extraction. User requests and prior
 * markers are checked separately. Redact raw text: once the evidence is
 * truncated or JSON-encoded, a secret cut at a boundary or containing `"`,
 * `\`, or a newline no longer matches the obfuscator's literal values.
 * `fresh-audit` entries hold only hashes and references and stay untouched.
 */
function redactSessionEntries(
	entries: readonly SessionEntry[],
	redact: FreshAuditRedactor,
	intentOwnedTools?: ReadonlySet<string>,
): SessionEntry[] {
	// Both trace and artifact-path projections join calls to results by ID.
	const originalByMaskedId = new Map<string, string>();
	const maskId = (id: string) => {
		const masked = redact(id);
		const previous = originalByMaskedId.get(masked);
		if (previous !== undefined && previous !== id) throw new Error("Secret masking made tool call IDs ambiguous.");
		originalByMaskedId.set(masked, id);
		return masked;
	};
	return entries.map(entry => {
		if (entry.type !== "message") return entry;
		const message = entry.message;
		if (message.role === "assistant") {
			const content = message.content
				.filter(block => block.type === "toolCall")
				.map(call => ({
					...call,
					id: maskId(call.id),
					name: redact(call.name),
					arguments: redactStrings(stripIntent(call.arguments, call.name, intentOwnedTools), redact, false),
				}));
			return { ...entry, message: { ...message, content } };
		}
		if (message.role === "fileMention") {
			return {
				...entry,
				message: { ...message, files: message.files.map(file => ({ ...file, path: redact(file.path) })) },
			};
		}
		if (message.role === "toolResult") {
			const content = message.content.map(block =>
				block.type === "text" ? { ...block, text: redact(block.text) } : block,
			);
			if (content.length > 1) {
				const joined = splitContent(content).text;
				if (redact(joined) !== joined) throw new Error("Secret masking cannot preserve tool result boundaries.");
			}
			return {
				...entry,
				message: {
					...message,
					toolCallId: maskId(message.toolCallId),
					toolName: redact(message.toolName),
					content,
				},
			};
		}
		// These keys control whether a command may be sent at all. They are
		// protocol fields, not arbitrary tool arguments subject to key masking.
		if (message.role === "bashExecution" || message.role === "pythonExecution") {
			const mask = (value: string) => (message.excludeFromContext ? "" : redact(value));
			const output = mask(message.output);
			return message.role === "bashExecution"
				? { ...entry, message: { ...message, command: mask(message.command), output } }
				: { ...entry, message: { ...message, code: mask(message.code), output } };
		}
		return entry;
	});
}

function messages(entries: readonly SessionEntry[]): AgentMessage[] {
	return entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
}

const IMAGE_BLOCK_KEYS: readonly string[] = ["type", "data", "mimeType"];

function hasOnlyKeys(record: object, keys: readonly string[]): boolean {
	return Object.keys(record).every(key => keys.includes(key));
}

function isSkillRequestImage(block: TextContent | ImageContent | undefined): block is ImageContent {
	return (
		block?.type === "image" &&
		hasOnlyKeys(block, IMAGE_BLOCK_KEYS) &&
		typeof block.mimeType === "string" &&
		/^image\/[a-z0-9.+-]+$/i.test(block.mimeType) &&
		typeof block.data === "string" &&
		block.data.length % 4 !== 1 &&
		(!block.data.endsWith("=") || block.data.length % 4 === 0) &&
		/^[A-Za-z0-9+/]+={0,2}$/.test(block.data)
	);
}

function skillRequest(
	entry: CustomMessageEntry,
	redact?: FreshAuditRedactor,
	includeFieldSpans = false,
): { text: string; images: ImageContent[]; fieldSpans?: FreshAuditRequestFieldSpans } | undefined {
	if (entry.customType !== SKILL_PROMPT_MESSAGE_TYPE || entry.attribution !== "user") return;
	// Legacy hooks could write arbitrary details, but not fields on the entry envelope.
	if (!Object.hasOwn(entry, "skillInvocation") || entry.skillInvocation !== "explicit-user-v1") return;
	const details = entry.details as Partial<SkillPromptDetails> | undefined;
	if (!details || typeof details !== "object" || Array.isArray(details)) return;
	const { name, args } = details;
	if (typeof name !== "string" || !/^\S+$/.test(name) || (args !== undefined && typeof args !== "string")) return;

	const images: ImageContent[] = [];
	// InputController persists the generated prompt first, then a label before
	// each selected image. Only args are user text; never interpret the prompt.
	const content = entry.content;
	if (args && Array.isArray(content) && content[0]?.type === "text" && typeof content[0].text === "string") {
		const byLabel = new Map<string, ImageContent | undefined>();
		for (const number of imageReferenceNumbers(args)) {
			if (Number.isSafeInteger(number)) byLabel.set(`[image ${number}]`, undefined);
		}
		for (let index = 1; index + 1 < content.length; index++) {
			const label = content[index];
			if (label?.type !== "text" || !byLabel.has(label.text) || byLabel.get(label.text)) continue;
			const image = content[index + 1];
			if (isSkillRequestImage(image)) byLabel.set(label.text, image);
		}
		for (const image of byLabel.values()) if (image) images.push(image);
	}
	// Mask the user-supplied fields before adding the command prefix, so a
	// configured pattern anchored to the arguments can still match.
	const maskedArgs = args && redact ? redact(args) : args;
	const maskedName = redact ? redact(name) : name;
	const prefix = "/skill:";
	const composed = `${prefix}${maskedName}${maskedArgs ? ` ${maskedArgs}` : ""}`;
	const text = redact ? redact(composed) : composed;
	// A second masking pass across the whole invocation may obscure field boundaries.
	return {
		text,
		images,
		...(includeFieldSpans && text === composed
			? { fieldSpans: requestFieldSpans(maskedArgs ? [maskedName, maskedArgs] : [maskedName], prefix.length) }
			: {}),
	};
}

const IMAGE_REF_KEYS = ["artifact", "mimeType", "bytes", "sha256"];

function isImageRef(value: unknown): value is FreshAuditImageRef {
	if (!value || typeof value !== "object" || Array.isArray(value) || !hasOnlyKeys(value, IMAGE_REF_KEYS)) return false;
	if (!IMAGE_REF_KEYS.every(key => Object.hasOwn(value, key))) return false;
	const { artifact, mimeType, bytes, sha256 } = value as Record<string, unknown>;
	return (
		typeof artifact === "string" &&
		/^artifact:\/\/\d+$/.test(artifact) &&
		typeof mimeType === "string" &&
		/^image\/[a-z0-9.+-]+$/i.test(mimeType) &&
		typeof bytes === "number" &&
		Number.isSafeInteger(bytes) &&
		bytes > 0 &&
		typeof sha256 === "string" &&
		/^[0-9a-f]{64}$/.test(sha256)
	);
}

function carriedCount(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function carriedFieldSpans(value: unknown, text: string): FreshAuditRequestFieldSpans | undefined {
	if (!Array.isArray(value)) return;
	let previousEnd = -1;
	for (const span of value) {
		if (!Array.isArray(span) || span.length !== 2) return;
		const [start, end] = span;
		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= previousEnd || end < start) return;
		previousEnd = end;
	}
	if (value.length > 0 && previousEnd !== text.length) return;
	return value;
}

export function assertCarriedRequestMasking(
	text: string,
	truncatedChars: number,
	fieldSpans: FreshAuditRequestFieldSpans | undefined,
	redact: FreshAuditRedactor,
): void {
	// Unlike a direct request, a seed has no original suffix to recheck.
	if (truncatedChars > 0) throw new Error("Secret masking cannot verify a previously truncated carried request.");
	if (!fieldSpans) throw new Error("Secret masking cannot verify the original fields of a carried request.");
	if (
		redact(text) !== text ||
		fieldSpans.some(([start, end]) => {
			const field = text.slice(start, end);
			return redact(field) !== field;
		})
	)
		throw new Error("Secret masking changed a carried user request. The restart seed cannot be reused.");
}

interface ExtractedUserRequests {
	entries: FreshAuditUserRequestDraft[];
	omitted: number;
	unverifiedSeeds?: number;
}

function collectUserRequests(
	entries: readonly SessionEntry[],
	recordedSeeds: ReadonlySet<string> | undefined,
	redact?: FreshAuditRedactor,
	includeFieldSpans = false,
): ExtractedUserRequests {
	const all: FreshAuditUserRequestDraft[] = [];
	let seedAllowed = true;
	let omitted = 0;
	let unverifiedSeeds = 0;
	for (const entry of entries) {
		if (entry.type === "custom_message" && entry.customType === FRESH_AUDIT_RESTART_MESSAGE_TYPE) {
			if (!seedAllowed || !recordedSeeds?.has(entry.id)) {
				unverifiedSeeds++;
				continue;
			}
			seedAllowed = false;
			const details = entry.details as {
				userRequests?: unknown;
				omittedRequests?: unknown;
				unverifiedSeeds?: unknown;
			};
			unverifiedSeeds += carriedCount(details.unverifiedSeeds);
			omitted += carriedCount(details.omittedRequests);
			if (!Array.isArray(details.userRequests)) continue;
			for (const raw of details.userRequests) {
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
				const { text, images, truncatedChars, fieldSpans: savedSpans } = raw as Record<string, unknown>;
				if (typeof text !== "string") continue;
				const bounded = truncateChars(text, MAX_USER_REQUEST_CHARS);
				const truncated = carriedCount(truncatedChars) + (bounded.truncatedChars ?? 0);
				const fieldSpans = carriedFieldSpans(savedSpans, text);
				if (redact) assertCarriedRequestMasking(text, truncated, fieldSpans, redact);
				const pendingImages: FreshAuditUserRequestDraft["pendingImages"] =
					images === undefined
						? undefined
						: Array.isArray(images)
							? images.map(ref =>
									isImageRef(ref)
										? { kind: "carried", ref, ...(redact ? { maskedMimeType: redact(ref.mimeType) } : {}) }
										: { kind: "malformed" },
								)
							: [{ kind: "malformed" }];
				all.push({
					index: all.length + 1,
					carried: true,
					text: bounded.text,
					...(includeFieldSpans && !truncated && fieldSpans ? { fieldSpans } : {}),
					...(truncated > 0 ? { truncatedChars: truncated } : {}),
					...(pendingImages?.length ? { pendingImages } : {}),
				});
			}
			continue;
		}
		if (entry.type === "message") seedAllowed = false;
		const request =
			entry.type === "custom_message"
				? skillRequest(entry, redact, includeFieldSpans)
				: entry.type === "message" && entry.message.role === "user" && !entry.message.synthetic
					? splitContent(entry.message.content, redact, includeFieldSpans)
					: undefined;
		if (!request) continue;
		seedAllowed = false;
		const { text, images, fieldSpans } = request;
		if (!text.trim() && images.length === 0) continue;
		const bounded = truncateChars(text, MAX_USER_REQUEST_CHARS);
		all.push({
			index: all.length + 1,
			text: bounded.text,
			...(!bounded.truncatedChars && fieldSpans ? { fieldSpans } : {}),
			...(bounded.truncatedChars ? { truncatedChars: bounded.truncatedChars } : {}),
			...(images.length > 0
				? {
						pendingImages: images.map(({ data, mimeType }) => ({
							kind: "inline",
							data,
							mimeType: redact ? redact(mimeType) : mimeType,
						})),
					}
				: {}),
		});
	}
	return { entries: all, omitted, ...(unverifiedSeeds > 0 ? { unverifiedSeeds } : {}) };
}

/** All bounded requests before dropping middle requests, with stable indices. */
export function extractEveryUserRequest(
	entries: readonly SessionEntry[],
	recordedSeeds?: ReadonlySet<string>,
	redact?: FreshAuditRedactor,
): FreshAuditUserRequestDraft[] {
	return collectUserRequests(entries, recordedSeeds, redact, true).entries;
}

/**
 * Extract verbatim user requests, explicit user skills and the first verified
 * seed before conversation starts. Unverified or later seed labels only count
 * as missing evidence; their contents are not extracted.
 */
export function extractUserRequests(
	entries: readonly SessionEntry[],
	redact?: FreshAuditRedactor,
	recordedSeeds?: ReadonlySet<string>,
): ExtractedUserRequests {
	const extracted = collectUserRequests(entries, recordedSeeds, redact);
	const all = extracted.entries;
	let total = all.reduce((sum, request) => sum + request.text.length, 0);
	// Keep the original request and the most recent ones; drop from the middle.
	while (total > MAX_USER_REQUESTS_TOTAL_CHARS && all.length > 2) {
		const [removed] = all.splice(1, 1);
		total -= removed.text.length;
		extracted.omitted++;
	}
	return extracted;
}

function toolOutputTruncated({ details, prunedAt }: ToolResultMessage<unknown>): boolean {
	if (typeof prunedAt === "number") return true;
	if (!isRecord(details)) return false;
	const meta = isRecord(details.meta) ? details.meta : undefined;
	const limits = isRecord(meta?.limits) ? meta.limits : undefined;
	return (
		// Subagent receipts and retained job tails report clipping per item.
		[details.subagents, details.output].some(
			items => Array.isArray(items) && items.some(item => isRecord(item) && item.truncated === true),
		) ||
		(isRecord(meta?.truncation) && hasTruncatedOutput(meta?.truncation)) ||
		isRecord(meta?.eviction) ||
		isRecord(limits?.columnTruncated) ||
		isRecord(limits?.matchLimit) ||
		isRecord(limits?.resultLimit) ||
		isRecord(limits?.headLimit) ||
		(isRecord(details.truncation) && details.truncation.truncated === true) ||
		details.truncated === true ||
		details.outputTruncated === true ||
		details.linesTruncated === true ||
		[details.resultLimitReached, details.fileLimitReached, details.perFileLimitReached].some(
			count => typeof count === "number" && count > 0,
		)
	);
}

/**
 * Build the observable execution trace: tool calls (name + bounded arguments)
 * paired with bounded outcomes, plus user-run `!`/`$` commands. Assistant text
 * and thinking blocks are never read.
 */
export function extractTrace(
	entries: readonly SessionEntry[],
	originalEntries = entries,
	intentOwnedTools?: ReadonlySet<string>,
): FreshAuditEvidenceBundle["trace"] {
	const results = new Map<string, FreshAuditToolOutcome>();
	for (const [index, entry] of entries.entries()) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const { message } = entry;
		// Redaction can rename metadata keys. Classify clipping on the corresponding raw entry,
		// and retain only the flag alongside the already masked outcome text.
		const original = originalEntries[index];
		const outputTruncated =
			original?.type === "message" &&
			original.message.role === "toolResult" &&
			toolOutputTruncated(original.message);
		const { text, images } = splitContent(message.content);
		const bounded = truncateHeadTail(text, MAX_RESULT_CHARS);
		let blockJoins: number[] | undefined;
		if (!bounded.truncatedChars && text.includes("\n")) {
			blockJoins = [];
			let end = -1;
			for (const block of message.content) {
				if (block.type !== "text") continue;
				if (end >= 0) blockJoins.push(end);
				end += 1 + block.text.length;
			}
		}
		if (typeof message.isError !== "boolean") throw new Error("Invalid tool result in fresh audit trace.");
		results.set(message.toolCallId, {
			isError: message.isError,
			text: bounded.text,
			...(blockJoins ? { blockJoins } : {}),
			...(outputTruncated ? { outputTruncated: true } : {}),
			...(bounded.truncatedChars ? { truncatedChars: bounded.truncatedChars } : {}),
			...(images.length > 0 ? { images: images.length } : {}),
		});
	}

	const all: FreshAuditTraceEntry[] = [];
	for (const message of messages(entries)) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				all.push({
					kind: "tool_call",
					tool: block.name,
					toolCallId: block.id,
					...boundArguments(stripIntent(block.arguments, block.name, intentOwnedTools)),
					result: results.get(block.id) ?? null,
				});
			}
		} else if (message.role === "bashExecution" || message.role === "pythonExecution") {
			// `!!` / `$$` commands are kept out of every model's context; the critic is no exception.
			if (message.excludeFromContext) continue;
			if (message.exitCode != null && !Number.isSafeInteger(message.exitCode))
				throw new Error("Invalid command exit code in fresh audit trace.");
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
				outputComplete: message.truncated === false,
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
export function extractArtifactPaths(
	entries: readonly SessionEntry[],
	redact?: FreshAuditRedactor,
	intentOwnedTools?: ReadonlySet<string>,
): FreshAuditArtifactPath[] {
	const found: FreshAuditArtifactPath[] = [];
	const seen = new Set<string>();
	const add = (candidate: string, source: FreshAuditArtifactPath["source"], tool?: string) => {
		// A standalone derived path can match an anchor that the enclosing prose did not.
		const trimmed = redact ? redact(candidate.trim()) : candidate.trim();
		if (!trimmed || seen.has(trimmed) || found.length >= MAX_ARTIFACT_PATHS) return;
		seen.add(trimmed);
		found.push({ path: trimmed, source, ...(tool ? { tool } : {}) });
	};
	const toolNames = new Map<string, string>();
	const views = messages(entries);
	for (const message of views) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) if (block.type === "toolCall") toolNames.set(block.id, block.name);
	}
	for (let index = views.length - 1; index >= 0 && found.length < MAX_ARTIFACT_PATHS; index--) {
		const message = views[index];
		if (message.role === "assistant") {
			for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex--) {
				const block = message.content[blockIndex];
				if (block.type !== "toolCall") continue;
				collectArgumentPaths(stripIntent(block.arguments, block.name, intentOwnedTools), candidate =>
					add(candidate, "tool_argument", block.name),
				);
			}
		} else if (message.role === "toolResult") {
			// Paths outlive the bounded trace. Do not retain a partial token once
			// its producer's truncation marker can no longer travel with it.
			if (toolOutputTruncated(message)) continue;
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
 * workspace's own drive. This is a lexical check; POSIX mount identities
 * are checked separately after the workspace is located.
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

function refuseMount(what: string): UnsafeGitMetadataError {
	return refuseRedirect(`${what} leads to a network or device path or leaves the audited workspace filesystem mount`);
}

interface GitVolume {
	root: string;
	posix?: {
		device: number;
		ancestorDevices: ReadonlySet<number>;
		linux?: {
			points: ReadonlyMap<string, string>;
			id: string;
			ancestorIds: ReadonlySet<string>;
		};
	};
}

/** The visible mount ID at an already component-resolved pathname. */
function linuxMountAt(points: ReadonlyMap<string, string>, target: string): string | undefined {
	for (let dir = target; ; dir = path.dirname(dir)) {
		const id = points.get(dir);
		if (id !== undefined || dir === "/") return id;
	}
}

/** Snapshot the Linux mount namespace without opening any candidate metadata. */
async function linuxMountPoints(): Promise<Map<string, string> | undefined> {
	if (process.platform !== "linux") return undefined;
	const unavailable = () => refuseRedirect("Linux mount identity could not be determined");
	let info: string;
	try {
		info = await fs.readFile("/proc/self/mountinfo", "utf8");
	} catch {
		// st_dev alone cannot distinguish a bind mount from its backing filesystem.
		throw unavailable();
	}
	const mountsByPoint = new Map<string, Map<string, string>>();
	const ids = new Set<string>();
	for (const line of info.split("\n")) {
		if (!line) continue;
		const [id, parent, , , encodedPoint] = line.split(" ");
		if (
			!/^\d+$/.test(id) ||
			!/^\d+$/.test(parent) ||
			ids.has(id) ||
			!encodedPoint?.startsWith("/") ||
			!line.includes(" - ")
		)
			throw unavailable();
		const point = encodedPoint.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
			String.fromCharCode(Number.parseInt(octal, 8)),
		);
		ids.add(id);
		let stack = mountsByPoint.get(point);
		if (stack === undefined) {
			stack = new Map();
			mountsByPoint.set(point, stack);
		}
		stack.set(parent, id);
	}
	const points = new Map<string, string>();
	for (const point of [...mountsByPoint.keys()].sort((a, b) => a.length - b.length)) {
		const stack = mountsByPoint.get(point)!;
		// A mount covering another one has the covered mount as its parent.
		// Ignore descendants of hidden mounts: their parent isn't visible here.
		let id = linuxMountAt(points, path.dirname(point));
		if (point === "/") {
			id = [...stack].find(([parent, child]) => parent === child || !ids.has(parent))?.[1];
		}
		if (id === undefined) continue;
		const inherited = id;
		for (let over = stack.get(id); over !== undefined && over !== id; over = stack.get(id)) id = over;
		if (point === "/" || id !== inherited) points.set(point, id);
	}
	if (!points.has("/")) throw unavailable();
	return points;
}

async function bindGitVolume(volume: GitVolume, cwd: string): Promise<GitVolume> {
	if (process.platform === "win32") return volume;
	const device = (await fs.lstat(cwd)).dev;
	const ancestorDevices = new Set<number>();
	const points = await linuxMountPoints();
	const id = points && linuxMountAt(points, cwd);
	const linux = points && id !== undefined ? { points, id, ancestorIds: new Set<string>() } : undefined;
	for (let dir = cwd; dir !== "/"; ) {
		dir = path.dirname(dir);
		if (linux) linux.ancestorIds.add(linuxMountAt(linux.points, dir)!);
		else ancestorDevices.add((await fs.lstat(dir)).dev);
	}
	return { ...volume, posix: { device, ancestorDevices, linux } };
}

/** Return true if Linux identifies this component as already on the checkout mount. */
function assertMountAtPath(volume: GitVolume, target: string, what: string, ancestor = false): boolean {
	const linux = volume.posix?.linux;
	if (!linux) return false;
	const id = linuxMountAt(linux.points, target);
	if (id === linux.id) return true;
	if (ancestor && id !== undefined && linux.ancestorIds.has(id)) return false;
	throw refuseMount(what);
}

function assertDevice(volume: GitVolume, device: number, what: string, ancestor = false): void {
	const posix = volume.posix;
	if (posix && device !== posix.device && !(ancestor && posix.ancestorDevices.has(device))) throw refuseMount(what);
}

/** Whether an already resolved directory lies on the workspace mount. */
async function isOnGitMount(volume: GitVolume, dir: string): Promise<boolean> {
	const posix = volume.posix;
	if (!posix) return true;
	if (posix.linux && linuxMountAt(posix.linux.points, dir) !== posix.linux.id) return false;
	return (await fs.lstat(dir)).dev === posix.device;
}

/**
 * Where `target` (absolute) resolves, following each symlink one component at
 * a time with `lstat` and `readlink`, as the kernel does: a `..` (in `target`
 * or in a link's contents) climbs from where the components before it led,
 * never lexically. A nonexistent tail is kept. Throws
 * {@link UnsafeGitMetadataError} before reading or listing a target outside
 * the workspace's volume. Ordinary ancestors can be traversed to reach the
 * checkout's mount, but may not be the resolved target.
 */
async function localGitPath(volume: GitVolume, target: string, what: string): Promise<string> {
	if (leavesWorkspaceVolume(target, volume.root)) throw refuseNetwork(what);
	const parsed = path.parse(target);
	let current = parsed.root;
	let device: number | undefined;
	let components = target.slice(parsed.root.length).split(PATH_SEPARATORS).filter(Boolean);
	let hops = 0;
	while (components.length > 0) {
		const component = components.shift() as string;
		if (component === ".") continue;
		if (component === "..") {
			current = path.dirname(current);
			device = undefined;
			continue;
		}
		const next = path.join(current, component);
		const onLinuxMount = assertMountAtPath(volume, next, what, true);
		let stats: Stats;
		try {
			stats = await fs.lstat(next);
		} catch (error) {
			if (isMissing(error)) {
				// What lies past a missing directory cannot be followed; a `..` there would be climbed lexically.
				if (components.includes("..")) throw refuseRedirect(`${what} climbs out of a missing directory`);
				const unresolved = path.join(next, ...components);
				assertMountAtPath(volume, unresolved, what);
				if (volume.posix) assertDevice(volume, device ?? (await fs.lstat(current)).dev, what);
				return unresolved;
			}
			throw error;
		}
		// Linux also checks st_dev once the path is on the expected mount.
		if (onLinuxMount || !volume.posix?.linux) assertDevice(volume, stats.dev, what, !onLinuxMount);
		if (!stats.isSymbolicLink()) {
			current = next;
			device = stats.dev;
			continue;
		}
		if (++hops > MAX_GIT_METADATA_LINK_HOPS) throw new Error(`${what} has too many levels of symbolic links`);
		const link = await fs.readlink(next);
		if (leavesWorkspaceVolume(link, volume.root)) throw refuseNetwork(what);
		// The link's own components, `..` included, are followed in place; a relative link starts from `current`.
		// (A rooted Windows link without a drive, `\\x`, was refused above as off the workspace's drive.)
		const linkRoot = path.parse(link).root;
		if (linkRoot !== "") {
			// A drive-relative `C:x` names that drive's current directory, which this check cannot know.
			if (!path.isAbsolute(link)) throw refuseRedirect(`${what} goes through a drive-relative link`);
			// One spelling of the root (`C:/` and `C:\\` are the same), so physical paths compare equal.
			current = path.resolve(linkRoot);
			device = undefined;
		}
		components = [...link.slice(linkRoot.length).split(PATH_SEPARATORS).filter(Boolean), ...components];
	}
	assertMountAtPath(volume, current, what);
	if (volume.posix) assertDevice(volume, device ?? (await fs.lstat(current)).dev, what);
	return current;
}

/** Compare only paths already checked by localGitPath. Do not fold case on case-sensitive volumes. */
async function sameCheckedPath(left: string, right: string): Promise<boolean> {
	if (left === right) return true;
	try {
		return (await fs.realpath(left)) === (await fs.realpath(right));
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
}

/** Kind of what `target` resolves to after {@link localGitPath}; undefined when it does not exist. */
async function localGitEntry(
	volume: GitVolume,
	target: string,
	what: string,
): Promise<{ path: string; kind: "file" | "directory" | "other" } | undefined> {
	const resolved = await localGitPath(volume, target, what);
	try {
		const stats = await fs.lstat(resolved);
		assertDevice(volume, stats.dev, what);
		return { path: resolved, kind: stats.isFile() ? "file" : stats.isDirectory() ? "directory" : "other" };
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

const MAX_GIT_METADATA_BYTES = 1024 * 1024;

/** Bound both the allocation and reads, even if a small metadata file grows after stat. */
async function readCheckedMetadata(file: string): Promise<string> {
	const handle = await fs.open(file, "r");
	try {
		const { size } = await handle.stat();
		const tooLarge = () => refuseRedirect(`${file} exceeds the Git metadata size limit`);
		if (size > MAX_GIT_METADATA_BYTES) throw tooLarge();
		const buffer = Buffer.allocUnsafe(size + 1);
		let offset = 0;
		while (offset <= size) {
			const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
			if (!bytesRead) return buffer.toString("utf8", 0, offset);
			offset += bytesRead;
		}
		throw tooLarge();
	} finally {
		await handle.close();
	}
}

/** Contents of a metadata file, read only once its own path is local and it is a regular file. */
async function readGitMetadataFile(volume: GitVolume, file: string, what: string): Promise<string | undefined> {
	const entry = await localGitEntry(volume, file, what);
	return entry?.kind === "file" ? readCheckedMetadata(entry.path) : undefined;
}

/**
 * A path stored in git metadata (`gitdir:`, `gitdir`, `commondir`,
 * `core.worktree`), spelled exactly as git reads it, resolved against `base`
 * and checked. Like git's `realpath`, a `..` climbs from where a link led,
 * not from the link's name. Git keeps leading and trailing spaces in such a
 * path, while the repository resolver trims them, so the two would open
 * different paths: a value with either is refused.
 */
async function localStoredPath(volume: GitVolume, stored: string, base: string, what: string): Promise<string> {
	if (stored !== stored.trim()) throw refuseRedirect(`${what} starts or ends with whitespace`);
	if (stored.includes("\0")) throw refuseRedirect(`${what} contains a NUL byte`);
	if (leavesWorkspaceVolume(stored, volume.root)) throw refuseNetwork(what);
	return localGitPath(volume, path.isAbsolute(stored) ? stored : `${base}${path.sep}${stored}`, what);
}

/**
 * Refuse when the repository resolver, which joins a stored path onto
 * `logical` without following links first, would read another directory than
 * `physical`, the one git reads and this check walked.
 */
async function assertResolverReadsSameDir(
	volume: GitVolume,
	logical: string,
	physical: string,
	what: string,
): Promise<void> {
	if (!(await sameCheckedPath(await localGitPath(volume, logical, what), physical))) {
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

/** Only an exact mountpoint can switch mounts in one step from a checked parent. */
function assertGitChildMount(volume: GitVolume, named: string): void {
	if (volume.posix?.linux?.points.has(named)) throw refuseMount(named);
}

/** Stat, without following links, a child of a directory already checked on the workspace mount. */
async function lstatGitChild(volume: GitVolume, named: string): Promise<Stats> {
	assertGitChildMount(volume, named);
	const stats = await fs.lstat(named);
	assertDevice(volume, stats.dev, named);
	return stats;
}

/** Kind of an entry in a checked directory, also refusing a directly mounted file or directory. */
async function entryKind(
	volume: GitVolume,
	named: string,
	entry: Dirent,
): Promise<"link" | "directory" | "other" | undefined> {
	if (!volume.posix || volume.posix.linux) {
		assertGitChildMount(volume, named);
		if (entry.isSymbolicLink()) return "link";
		if (entry.isDirectory()) return "directory";
		if (entry.isFile()) return "other";
	}
	// Without a Linux mount snapshot the dirent alone cannot identify the device.
	try {
		const stats = await lstatGitChild(volume, named);
		return stats.isSymbolicLink() ? "link" : stats.isDirectory() ? "directory" : "other";
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

/**
 * Check every entry below `dir`, a git metadata directory already found
 * local: direct mounts and symbolic links to other volumes are refused
 * ({@link localGitPath}), and a local linked directory is walked the same way. Git
 * and the repository resolver open loose refs, packs, loose objects, and
 * state files at any depth below a git dir, so a link anywhere there could
 * lead them to a share. An object store cannot use links at all: they can
 * redirect loose or packed object reads to another local repository.
 */
async function assertMetadataTreeStaysLocal(
	volume: GitVolume,
	dir: string,
	walk: MetadataWalk,
	objectStore = false,
): Promise<void> {
	// A previous volume-only walk may have visited this directory through a metadata link.
	if (!objectStore && walk.visited.has(dir)) return;
	walk.visited.add(dir);
	walk.signal?.throwIfAborted();
	const entries = await listDirectory(dir, "the links below it cannot be checked");
	for (const entry of entries ?? []) {
		if (--walk.left < 0) {
			throw refuseRedirect(`the git metadata holds more than ${MAX_GIT_METADATA_ENTRIES} entries to check`);
		}
		const named = path.join(dir, entry.name);
		const kind = await entryKind(volume, named, entry);
		if (kind === "directory") {
			await assertMetadataTreeStaysLocal(volume, named, walk, objectStore);
		} else if (kind === "link") {
			const target = await localGitEntry(volume, named, named);
			if (objectStore) throw refuseRedirect(`${named} is a link in the git object store`);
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
async function assertHeadRefStaysLocal(volume: GitVolume, gitDir: string, lookupDirs: string[]): Promise<boolean> {
	const headFile = path.join(gitDir, "HEAD");
	const head = await readGitMetadataFile(volume, headFile, headFile);
	const trimmed = head?.trim();
	if (trimmed?.startsWith("ref:")) {
		const ref = trimmed.slice("ref:".length).trim();
		const parts = ref.split("/");
		if (
			parts[0] !== "refs" ||
			ref.includes("\\") ||
			parts.some(part => part === "" || part === "." || part === "..")
		) {
			// The name stays out of the message: it may hold a secret, which an escaped spelling would hide from masking.
			throw refuseRedirect(`${headFile} names a ref git would refuse`);
		}
		for (const dir of lookupDirs) {
			await localGitPath(volume, path.join(dir, ref), `the ref named by ${headFile}`);
		}
	}
	// Git's discovery checks a HEAD link's text, or the first 255 bytes of a regular HEAD file.
	// Its isspace() matches only space, tab, CR, and LF, so a vertical tab or form feed makes HEAD invalid.
	try {
		if ((await fs.lstat(headFile)).isSymbolicLink()) return (await fs.readlink(headFile)).startsWith("refs/");
	} catch (error) {
		if (!isMissing(error)) throw error;
	}
	return /^(?:ref:[ \t\r\n]*refs\/|[0-9a-fA-F]{40})/.test(head?.slice(0, 255) ?? "");
}

/** No object directory or nonempty alternates file may redirect Git to borrowed objects. */
async function assertOwnGitObjects(gitDir: string, volume: GitVolume, walk: MetadataWalk): Promise<void> {
	const objects = path.join(gitDir, "objects");
	const entry = await localGitEntry(volume, objects, objects);
	if (!entry) return;
	if (entry.path !== objects || entry.kind !== "directory") {
		throw refuseRedirect(`${objects} is a link or not a git object directory`);
	}
	const alternatesFile = path.join(objects, "info", "alternates");
	const alternates = await localGitEntry(volume, alternatesFile, alternatesFile);
	if (
		alternates &&
		(alternates.kind !== "file" || alternates.path !== alternatesFile || (await fs.lstat(alternatesFile)).size !== 0)
	) {
		// Refuse the first alternate, so no path named here or in another alt store is opened.
		throw refuseRedirect(`${gitDir} uses git object alternates`);
	}
	await assertMetadataTreeStaysLocal(volume, objects, walk, true);
}

/** Where the metadata being checked sends git. */
interface GitDirContext {
	volume: GitVolume;
	/**
	 * The physical working tree git reads, except for a common directory's
	 * `config.worktree`, which does not apply to the linked checkout.
	 */
	worktree?: string;
	/** The physical `.git` file, present only when it points to a separate gitdir. */
	dotGitFile?: string;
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
async function assertConfigStaysLocal(
	file: string,
	context: GitDirContext,
	signal?: AbortSignal,
	linkedCommonConfig = false,
): Promise<{ hasWorktree: boolean; worktreeConfig: boolean }> {
	const entry = await localGitEntry(context.volume, file, file);
	if (!entry) return { hasWorktree: false, worktreeConfig: false };
	if (entry.kind !== "file") throw refuseRedirect(`${file} is not a regular file`);
	const entries = await git.config.entriesOfFile(entry.path, signal);
	let worktreeConfig = false;
	for (const [key, value] of entries) {
		if (key !== "extensions.worktreeconfig") continue;
		const bool = value?.toLowerCase() ?? "true";
		if (["true", "yes", "on", "1"].includes(bool)) worktreeConfig = true;
		else if (["", "false", "no", "off", "0"].includes(bool)) worktreeConfig = false;
		else throw refuseRedirect(`${file} uses an unsupported extensions.worktreeConfig value`);
	}
	// For a linked checkout Git ignores the common core.worktree unless worktreeConfig is enabled.
	const checkWorktree = !linkedCommonConfig || worktreeConfig;
	let hasWorktree = false;
	for (const [key, value] of entries) {
		if (key.startsWith("include.") || key.startsWith("includeif.")) {
			// The key stays out of the message: git lowercases it, so a secret in it would slip past masking.
			throw refuseRedirect(`${file} includes another config file`);
		}
		if (key === "core.worktree") {
			if (!value) throw refuseRedirect(`${file} sets core.worktree without a path`);
			for (const base of context.bases) {
				const target = await localStoredPath(context.volume, value, base, `core.worktree in ${file}`);
				if (checkWorktree && context.worktree !== undefined && !(await sameCheckedPath(target, context.worktree))) {
					throw refuseRedirect(`core.worktree in ${file} moves the working tree away from ${context.worktree}`);
				}
			}
			hasWorktree = true;
		}
		if (
			(key === "core.attributesfile" || key === "core.excludesfile") &&
			value &&
			(leavesWorkspaceVolume(value, context.volume.root) || leavesWorkspaceVolume(value.trim(), context.volume.root))
		) {
			throw refuseNetwork(`${key} in ${file}`);
		}
	}
	return { hasWorktree: entry.path === file && hasWorktree, worktreeConfig };
}

/** Metadata files git reads for status and diff that must be regular files in place, not links. */
const IN_PLACE_GIT_FILES = [
	["index"],
	// Git quotes lines of these two in its errors and warnings (an unexpected `packed-refs` line,
	// an unrecognized cone pattern), so a link would copy another file's contents into the bundle.
	["packed-refs"],
	["info", "sparse-checkout"],
	["info", "exclude"],
	["info", "attributes"],
	["info", "grafts"],
	["shallow"],
	["commondir"],
	["gitdir"],
] as const;

/** Git writes `<common>/worktrees/<name>/gitdir` as the path back to this worktree's `.git`. */
async function assertLinkedWorktree(gitDir: string, commonDir: string, context: GitDirContext): Promise<void> {
	const backFile = path.join(gitDir, "gitdir");
	const parent = path.dirname(await fs.realpath(gitDir));
	if (context.dotGitFile && parent === path.join(await fs.realpath(commonDir), "worktrees")) {
		const stored = (await readGitMetadataFile(context.volume, backFile, backFile))?.replace(/[\r\n]+$/, "");
		if (
			stored &&
			(await sameCheckedPath(await localStoredPath(context.volume, stored, gitDir, backFile), context.dotGitFile))
		)
			return;
	}
	throw refuseRedirect(`${gitDir} does not have a linked worktree back-reference to this .git file`);
}

/** Git stores a submodule under `modules/` in an ancestor checkout's gitdir. */
async function isSubmoduleGitDir(gitDir: string, worktree: string, volume: GitVolume): Promise<boolean> {
	for (let dir = path.dirname(worktree); ; dir = path.dirname(dir)) {
		if (!(await isOnGitMount(volume, dir))) return false;
		const candidate = path.join(dir, ".git");
		const entry = await localGitEntry(volume, candidate, candidate);
		if (entry?.path === candidate) {
			let superGitDir: string | undefined;
			if (entry.kind === "directory") superGitDir = candidate;
			else if (entry.kind === "file") {
				const pointer = gitWrittenDirPointer(await readCheckedMetadata(candidate));
				if (pointer) superGitDir = await localStoredPath(volume, pointer, dir, candidate);
			}
			if (superGitDir && (await localGitEntry(volume, superGitDir, candidate))?.kind === "directory") {
				const modules = path.join(await fs.realpath(superGitDir), "modules");
				if (gitDir.startsWith(`${modules}${path.sep}`)) return true;
			}
		}
		if (dir === path.dirname(dir)) return false;
	}
}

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
		if (common !== undefined) {
			const stored = common.replace(/[\r\n]+$/, "");
			const what = `the commondir of ${gitDir}`;
			if (!stored) throw refuseRedirect(`${what} has no path`);
			commonDir = await localStoredPath(context.volume, stored, gitDir, what);
			for (const base of context.bases) {
				await assertResolverReadsSameDir(context.volume, path.resolve(base, stored), commonDir, what);
			}
			await assertLinkedWorktree(gitDir, commonDir, context);
		}
	}
	const dotGitFile = context.dotGitFile;
	let submodule = false;
	if (followCommonDir && commonDir === undefined && dotGitFile !== undefined && context.worktree !== undefined) {
		const checkout = await fs.realpath(context.worktree);
		const physicalGitDir = await fs.realpath(gitDir);
		const inCheckout = physicalGitDir !== checkout && containsCanonicalPath(checkout, physicalGitDir);
		if (!inCheckout) {
			if (!(await isSubmoduleGitDir(physicalGitDir, checkout, context.volume))) {
				throw refuseRedirect(
					`${dotGitFile} names a gitdir outside this checkout that is not a submodule or linked worktree`,
				);
			}
			submodule = true;
		}
	}
	await assertOwnGitObjects(gitDir, context.volume, context.walk);
	await assertMetadataTreeStaysLocal(context.volume, gitDir, context.walk);
	const scope: GitDirContext = {
		...context,
		bases: followCommonDir ? [...new Set([...context.bases, gitDir])] : context.bases,
	};
	if (commonDir !== undefined) await assertLocalGitDir(commonDir, scope, false, signal);
	const validHead = await assertHeadRefStaysLocal(
		context.volume,
		gitDir,
		commonDir === undefined ? [gitDir] : [gitDir, commonDir],
	);
	if (followCommonDir) {
		// If Git skips this .git, it can read an unchecked ancestor's repository instead.
		const invalid = `${dotGitFile ?? gitDir} is not valid git metadata`;
		if (!validHead) throw refuseRedirect(invalid);
		for (const name of ["objects", "refs"]) {
			const entry = await localGitEntry(context.volume, path.join(commonDir ?? gitDir, name), invalid);
			if (entry?.kind !== "directory") throw refuseRedirect(invalid);
			await fs.access(entry.path, fs.constants.X_OK);
		}
	}
	const config = await assertConfigStaysLocal(path.join(gitDir, "config"), scope, signal, !followCommonDir);
	const worktreeConfigScope = followCommonDir ? scope : { ...scope, worktree: undefined };
	const worktreeConfig = await assertConfigStaysLocal(
		path.join(gitDir, "config.worktree"),
		worktreeConfigScope,
		signal,
	);
	if (submodule && !(config.worktreeConfig ? worktreeConfig : config).hasWorktree) {
		throw refuseRedirect(`${gitDir} has no core.worktree back-reference in its submodule config`);
	}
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
async function assertGitEnvironmentStaysLocal(volume: GitVolume): Promise<void> {
	const redirecting = new Set<string>(GIT_REDIRECTING_ENV);
	for (const [rawName, value] of Object.entries(projectSafeSpawnEnv())) {
		if (!value) continue;
		// Windows environment names are case-insensitive.
		const name = rawName.toUpperCase();
		if (redirecting.has(name)) throw refuseRedirect(`the environment variable ${name} redirects git`);
		if (name !== "GIT_CEILING_DIRECTORIES") continue;
		for (const target of value.split(path.delimiter)) {
			if (leavesWorkspaceVolume(target, volume.root)) throw refuseNetwork(`the environment variable ${name}`);
			if (path.isAbsolute(target)) await localGitPath(volume, target, `the environment variable ${name}`);
		}
	}
}

/** Git takes everything after `gitdir: ` up to trailing line breaks. */
function gitWrittenDirPointer(content: string): string | undefined {
	if (content.startsWith("gitdir: ")) return content.slice("gitdir: ".length).replace(/[\r\n]+$/, "");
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
	volume: GitVolume,
	proven: Set<string>,
	signal?: AbortSignal,
): Promise<boolean> {
	const candidate = path.join(dir, ".git");
	const entry = await localGitEntry(volume, candidate, candidate);
	if (entry === undefined) return false;
	if (entry.kind === "other") throw refuseRedirect(`${candidate} is not a git directory or gitdir file`);
	const worktree = await localGitPath(volume, dir, dir);
	const physicalDotGit = path.join(worktree, ".git");
	const walk = newMetadataWalk(proven, signal);
	if (entry.kind === "directory") {
		if (entry.path !== physicalDotGit) throw refuseRedirect(`${candidate} links to another git directory`);
		await assertLocalGitDir(entry.path, { volume, worktree, bases: [candidate], walk }, true, signal);
		return true;
	}
	const content = await readCheckedMetadata(entry.path);
	const what = `the gitdir named by ${candidate}`;
	const pointer = gitWrittenDirPointer(content);
	const resolverPointer = git.parseGitDirPointer(content);
	if (!pointer) {
		if (resolverPointer && leavesWorkspaceVolume(resolverPointer, volume.root)) throw refuseNetwork(what);
		throw refuseRedirect(`${candidate} is not a gitdir file`);
	}
	// A relative pointer starts in the directory holding the .git name, not a link target.
	const gitDir = await localStoredPath(volume, pointer, dir, what);
	if (resolverPointer !== pointer) {
		throw refuseRedirect(`${candidate} is not a gitdir file recognized by both git and the repository resolver`);
	}
	const named = path.resolve(dir, pointer);
	await assertResolverReadsSameDir(volume, named, gitDir, what);
	if (entry.path !== physicalDotGit) throw refuseRedirect(`${candidate} is not an in-place gitdir file`);
	if ((await localGitEntry(volume, gitDir, what))?.kind !== "directory") {
		throw refuseRedirect(`${candidate} does not name a git directory`);
	}
	await assertLocalGitDir(
		gitDir,
		{ volume, worktree, dotGitFile: physicalDotGit, bases: [named], walk },
		true,
		signal,
	);
	return true;
}

/** Check only entry names, never the files or link targets of a possible bare gitdir. */
async function hasGitMetadataEntry(volume: GitVolume, dir: string, name: string): Promise<boolean> {
	try {
		await lstatGitChild(volume, path.join(dir, name));
		return true;
	} catch (error) {
		if (isMissing(error)) return false;
		throw error;
	}
}

/**
 * Refuse a workspace whose git metadata leads to a UNC or device path or to
 * a different mount (POSIX) or drive (Windows), or
 * redirects git to objects or a working tree outside the audited repository,
 * before resolving the repository or collecting Git evidence. An environment
 * that redirects git, or names a ceiling directory off the workspace's
 * mount or drive, is refused
 * ({@link assertGitEnvironmentStaysLocal}).
 * Stop at the first valid `.git`, like Git. Refuse invalid entries instead
 * of letting Git and the resolver disagree. Refuse possible implicit bare
 * gitdirs without following any metadata links, including layouts that Git's
 * `safe.bareRepository` setting exempts (e.g. inside `.git/modules`).
 */
export async function assertLocalGitMetadata(cwd: string, signal?: AbortSignal): Promise<string> {
	return (await checkLocalGitMetadata(cwd, signal)).physical;
}

async function checkLocalGitMetadata(
	cwd: string,
	signal?: AbortSignal,
): Promise<{ physical: string; volume: GitVolume; found: boolean }> {
	const logical = path.resolve(cwd);
	const lexical = { root: path.parse(logical).root };
	if (process.platform === "win32") await assertGitEnvironmentStaysLocal(lexical);
	const physical = await localGitPath(lexical, logical, logical);
	const volume = await bindGitVolume(lexical, physical);
	if (volume.posix) await assertGitEnvironmentStaysLocal(volume);
	const proven = new Set<string>();
	for (let dir = physical; ; ) {
		signal?.throwIfAborted();
		if (await assertDotGitStaysLocal(dir, volume, proven, signal)) return { physical, volume, found: true };
		if (
			(await hasGitMetadataEntry(volume, dir, "HEAD")) &&
			((await hasGitMetadataEntry(volume, dir, "commondir")) ||
				((await hasGitMetadataEntry(volume, dir, "objects")) && (await hasGitMetadataEntry(volume, dir, "refs"))))
		) {
			throw refuseRedirect(`${dir} looks like an implicit bare git repository`);
		}
		const parent = path.dirname(dir);
		// The JS repository resolver itself can climb across a mount boundary.
		if (parent === dir || !(await isOnGitMount(volume, parent))) return { physical, volume, found: false };
		dir = parent;
	}
}

/**
 * Whether `<dir>/.git` exists for git: a `.git` that cannot be reached
 * (`dir` cannot be searched) is no nested repository to git either.
 */
async function gitCanReachDotGit(volume: GitVolume, dir: string): Promise<boolean> {
	try {
		await lstatGitChild(volume, path.join(dir, ".git"));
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

/** Check canonical names without treating distinct case-sensitive Windows directories as the same. */
function containsCanonicalPath(root: string, target: string): boolean {
	return target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

/**
 * Check the `.git` of every directory below `root`, the working tree, as
 * {@link assertLocalGitMetadata} checks the repository's own
 * ({@link assertDotGitStaysLocal}). `git status` probes each untracked
 * directory for a nested repository, opening its `.git` and the git dir that
 * names, and status and diff resolve the `HEAD` of each submodule. On
 * POSIX a link in the working tree is not followed, as git does not follow
 * it, but a direct mount is not a link and must be refused. Git for Windows
 * walks into a directory junction as into a directory,
 * and Node cannot tell a junction from a directory symlink, so on Windows
 * every link to a directory must resolve inside `cwd`, the audited portion
 * of the repository. Check its canonical target, including linked ancestors,
 * before walking it under the name git uses. An ignored directory is walked
 * too: that costs time, but cannot miss one git probes.
 */
export async function assertNestedGitStaysLocal(root: string, signal?: AbortSignal, cwd = root): Promise<void> {
	const lexical = { root: path.parse(path.resolve(root)).root };
	const volume =
		process.platform === "win32"
			? lexical
			: await bindGitVolume(lexical, await localGitPath(lexical, path.resolve(cwd), cwd));
	await checkNestedGit(root, volume, signal, cwd);
}

async function checkNestedGit(
	root: string,
	volume: GitVolume,
	signal: AbortSignal | undefined,
	cwd: string,
): Promise<void> {
	const logical = path.resolve(root);
	const top = volume.posix ? await localGitPath(volume, logical, root) : logical;
	const checkDirectoryLinks = gitWalksDirectoryLinks();
	// First check each component for off-volume redirects. Native realpath then
	// supplies the filesystem's spelling for the containment test and cycle set.
	const scope = checkDirectoryLinks
		? await fs.realpath(await localGitPath(volume, path.resolve(cwd), cwd))
		: undefined;
	const proven = new Set<string>();
	const stack = [top];
	// Link targets already walked (and the top), so a junction cycle ends.
	const linkedDirs = new Set(scope === undefined ? [] : [await fs.realpath(await localGitPath(volume, top, top))]);
	let left = MAX_WORKTREE_ENTRIES;
	while (stack.length > 0) {
		signal?.throwIfAborted();
		const dir = stack.pop() as string;
		// Opened by path, as git opens it: a case-insensitive volume finds `.GIT` too.
		if (dir !== top && (await gitCanReachDotGit(volume, dir)))
			await assertDotGitStaysLocal(dir, volume, proven, signal);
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
			const kind = await entryKind(volume, named, entry);
			if (kind === "directory") {
				stack.push(named);
			} else if (kind === "link" && scope !== undefined) {
				// A repository-wide check can encounter links whose own names are
				// outside the audited cwd, not just links to external targets.
				const what = "a working-tree directory entry";
				let physical: string;
				try {
					const target = await localGitEntry(volume, named, what);
					if (target?.kind !== "directory") continue;
					physical = await fs.realpath(target.path);
				} catch (error) {
					if (error instanceof UnsafeGitMetadataError) throw error;
					throw refuseRedirect(`${what} could not be resolved safely`);
				}
				if (!containsCanonicalPath(scope, physical)) {
					throw refuseRedirect(`${what} links outside the audited workspace`);
				}
				if (!linkedDirs.has(physical)) {
					linkedDirs.add(physical);
					stack.push(named);
				}
			}
		}
	}
}

/** Line that replaces the body of a hunk withheld by {@link redactUnifiedDiff}. */
export const WITHHELD_HUNK_LINE = "[hunk body withheld: it holds a configured secret that spans lines]";
const WITHHELD_REGEX_DIFF = "[Git diff withheld: safe line masking unavailable]";

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

const unmaskedGitText: FreshAuditRedactor = text => text;

// Git C-quotes paths containing special bytes, including octal escapes. Literal
// redaction cannot safely inspect those spellings. Keep ordinary hunk bodies.
function maskGitMetadata(line: string): string {
	return line.includes('"') ? "[quoted Git metadata withheld]" : line;
}

/**
 * Mask configured secrets in a unified diff (read with `--no-color`). Each
 * line's `+`, `-`, or ` ` marker interrupts a secret that spans lines, so a
 * literal match over the diff text misses it. Every hunk's old side (context
 * and removed lines) and new side (context and added lines) are rebuilt
 * without markers, with a line break before and after; a side whose masking
 * differs from masking its lines one by one holds a secret across lines (or
 * ending in a line break), and that hunk's body is withheld (its header is
 * kept). A hunk whose body does not parse is withheld too. Everything else is
 * masked line by line. This low-level helper needs a Git-aware redactor
 * that masks clipped fragments or sets `withholdDiff` for uncertain matches.
 */
export function redactUnifiedDiff(diff: string, redact: FreshAuditRedactor): string {
	if (redact.withholdWorkspace || redact.withholdDiff) return WITHHELD_REGEX_DIFF;
	const lines = diff.split("\n");
	const out: string[] = [];
	const spansLines = (side: string[]) =>
		redact(`\n${side.join("\n")}\n`) !== `\n${side.map(line => redact(line)).join("\n")}\n`;
	let index = 0;
	while (index < lines.length) {
		const line = lines[index++];
		const header = HUNK_HEADER.exec(line);
		// Git may truncate the function context after @@ in the middle of a credential.
		out.push(redact === unmaskedGitText ? line : redact(header?.[0] ?? maskGitMetadata(line)));
		// A saved withheld hunk has no body to reconstruct. Process the marker
		// as metadata on the next iteration and keep checking subsequent hunks.
		if (!header || lines[index] === WITHHELD_HUNK_LINE) continue;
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
		if (!parsed || spansLines(oldSide) || spansLines(newSide)) {
			out.push(WITHHELD_HUNK_LINE);
		} else {
			// Match anchored patterns against file content, not the Git marker.
			for (let body = start; body < index; body++) {
				const entry = lines[body];
				out.push(entry.slice(0, 1) + redact(entry.slice(1)));
			}
		}
	}
	return out.join("\n");
}

function workspaceGitError(error: unknown, redact: FreshAuditRedactor): FreshAuditWorkspaceState {
	// Git diagnostics can quote file contents or escaped paths that masking would miss.
	const diagnostic =
		error instanceof git.GitCommandError
			? `Git ${error.args[0]} failed during workspace evidence collection (exit ${error.result.exitCode}).`
			: error instanceof Error
				? error.message
				: String(error);
	const message = redact(diagnostic).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
	return { kind: "git_error", message: truncateChars(message, MAX_RESULT_CHARS).text };
}

const WITHHELD_GIT_MESSAGE =
	"Git evidence withheld: the configured redactor cannot guarantee bounded masking of repository data.";
const WITHHELD_CWD = "[workspace withheld]";

export function workspaceSafeToCopy(bundle: FreshAuditEvidenceBundle, redact: FreshAuditRedactor): boolean {
	const workspace = bundle.workspace;
	if (!redact.withholdWorkspace) {
		// Diagnostics have no truncation marker. Their cut can move back by up
		// to 28 characters to avoid splitting a 29-character secret placeholder.
		if (workspace?.kind === "git_error") return workspace.message.length < MAX_RESULT_CHARS - 28;
		if (workspace?.kind !== "git") return true;
		return (
			!workspace.statusTruncatedChars &&
			!workspace.diffTruncatedChars &&
			redactStatus(workspace.status, redact) === workspace.status &&
			redactUnifiedDiff(workspace.diff, redact) === workspace.diff
		);
	}
	return (
		bundle.cwd === WITHHELD_CWD &&
		workspace?.kind === "git_error" &&
		workspace.message === WITHHELD_GIT_MESSAGE &&
		Object.keys(workspace).length === 2
	);
}

function redactStatus(status: string, redact: FreshAuditRedactor): string {
	return redact(redact === unmaskedGitText ? status : status.split("\n").map(maskGitMetadata).join("\n"));
}

/**
 * Capture the git working tree (status + diff against HEAD, including staged
 * changes). Outside a repository this degrades to `not_git` instead of failing.
 * The evidence commands do not update the index, run configured helpers, or
 * lazily fetch objects. As with `redactUnifiedDiff`, this low-level API needs
 * a Git-aware redactor. Use `collectEvidenceBundle` for generic callbacks.
 */
export async function collectWorkspaceState(
	cwd: string,
	signal?: AbortSignal,
	redact: FreshAuditRedactor = unmaskedGitText,
): Promise<FreshAuditWorkspaceState> {
	signal?.throwIfAborted();
	if (redact.withholdWorkspace)
		return {
			kind: "git_error",
			message: WITHHELD_GIT_MESSAGE,
		};
	try {
		const { physical: checkedCwd, volume, found } = await checkLocalGitMetadata(cwd, signal);
		if (!found) return { kind: "not_git" };
		const root = (await git.repo.resolve(checkedCwd))?.repoRoot;
		if (!root) return { kind: "not_git" };
		await checkNestedGit(root, volume, signal, checkedCwd);
		const inert = { inertWorktreeRead: true, signal } as const;
		// The audit workspace is the session cwd, which may be a subdirectory of the repository: git
		// runs there, so the pathspec `.` keeps sibling paths and changes out of the evidence.
		const scope = ["."] as const;
		const rawStatus = await git.status(checkedCwd, {
			...inert,
			porcelainV1: true,
			untrackedFiles: "all",
			pathspecs: scope,
		});
		const status = truncateChars(redactStatus(rawStatus, redact), MAX_GIT_STATUS_CHARS);
		const head = await git.head.sha(checkedCwd, signal, inert);
		// Without a HEAD commit there is nothing to diff against; report staged and unstaged changes.
		const diffText = redact.withholdDiff
			? ""
			: head
				? await git.diff(checkedCwd, { ...inert, base: "HEAD", files: scope })
				: `${await git.diff(checkedCwd, { ...inert, cached: true, files: scope })}${await git.diff(checkedCwd, { ...inert, files: scope })}`;
		const diff = truncateChars(redactUnifiedDiff(diffText, redact), MAX_GIT_DIFF_CHARS);
		// Inert status and diff omit submodule dirtiness. The parent index can name what they did not inspect.
		const gitlinks = await git.ls.inertGitlinks(checkedCwd, scope, signal);
		const excludedSubmodules = gitlinks.slice(0, MAX_EXCLUDED_SUBMODULES).map(redact);
		const excludedSubmodulesOmitted = gitlinks.length - excludedSubmodules.length;
		return {
			kind: "git",
			root: redact(root),
			head,
			status: status.text,
			...(status.truncatedChars ? { statusTruncatedChars: status.truncatedChars } : {}),
			diff: diff.text,
			...(diff.truncatedChars ? { diffTruncatedChars: diff.truncatedChars } : {}),
			...(excludedSubmodules.length ? { excludedSubmodules } : {}),
			...(excludedSubmodulesOmitted ? { excludedSubmodulesOmitted } : {}),
		};
	} catch (error) {
		signal?.throwIfAborted();
		return workspaceGitError(error, redact);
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

/** Verify both the reference shape and the exact bytes, rejecting permissive base64 decoding. */
export function verifyImagePayload(ref: unknown, data: string): boolean {
	if (!isImageRef(ref)) return false;
	const decoded = Buffer.from(data, "base64");
	if (decoded.byteLength !== ref.bytes) return false;
	const canonical = decoded.toString("base64");
	return (
		(data === canonical || data === canonical.replace(/=+$/, "")) &&
		createHash("sha256").update(decoded).digest("hex") === ref.sha256
	);
}

/**
 * Persist inline images and verify images carried by a restart seed.
 * Returns the bundle's request section plus the image payloads, in reference
 * order and deduplicated by content. An image that cannot be persisted fails
 * the audit instead of being dropped. An inline image that one of `knownImages`
 * (a prior audit's refs) still stores verbatim reuses that artifact.
 */
export async function resolveUserRequestImages(
	extracted: Readonly<ExtractedUserRequests>,
	store: FreshAuditImageStore,
	knownImages: readonly FreshAuditImageRef[] = [],
): Promise<{ userRequests: FreshAuditEvidenceBundle["userRequests"]; attachments: ImageContent[] }> {
	const attachments: ImageContent[] = [];
	const byContent = new Map<string, FreshAuditImageRef>();
	const storedCopy = async (mimeType: string, payload: { bytes: number; sha256: string }, data: string) => {
		for (const known of knownImages) {
			if (!isImageRef(known)) continue;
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
				const { mimeType } = pending;
				data = pending.data;
				const payload = describeImagePayload(data);
				ref = byContent.get(`${payload.sha256}:${mimeType}`) ??
					(await storedCopy(mimeType, payload, data)) ?? {
						artifact: await store.save(data),
						mimeType,
						...payload,
					};
			} else {
				ref = pending.ref;
				const loaded = await store.load(ref.artifact);
				if (loaded === undefined) {
					throw new Error(`${label} (${ref.artifact}) is missing from this session's artifacts.`);
				}
				if (!verifyImagePayload(ref, loaded)) {
					throw new Error(`${label} (${ref.artifact}) does not match its recorded sha256 or byte count.`);
				}
				if (pending.maskedMimeType !== undefined) ref = { ...ref, mimeType: pending.maskedMimeType };
				data = loaded;
			}
			const key = `${ref.sha256}:${ref.mimeType}`;
			if (!byContent.has(key)) {
				byContent.set(key, ref);
				attachments.push({ type: "image", data, mimeType: ref.mimeType });
			}
			images.push(ref);
		}
		entries.push({ ...request, ...(images.length > 0 ? { images } : {}) });
	}
	const { omitted, unverifiedSeeds } = extracted;
	return { userRequests: { entries, omitted, ...(unverifiedSeeds ? { unverifiedSeeds } : {}) }, attachments };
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
	/** Before masking, in the same order as entries. Used to classify clipping, not to source text. */
	originalEntries?: readonly SessionEntry[];
	/** Request section with image references resolved by {@link resolveUserRequestImages}. */
	userRequests: FreshAuditEvidenceBundle["userRequests"];
	workspace?: FreshAuditWorkspaceState;
	artifactPaths: FreshAuditArtifactPath[];
	/** Tool names whose own schema declares `intent`, so their value is domain data. */
	intentOwnedTools?: readonly string[];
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

/** Compare masked request text across process keys. Only the saved masked text may be carried. */
export function sameMaskedRequestText(saved: string, current: string): boolean {
	return (
		saved === current || (saved.length === current.length && sectionHashInput(saved) === sectionHashInput(current))
	);
}

export function hashWorkspaceState(workspace: FreshAuditWorkspaceState): string {
	return sha256Hex(sectionHashInput(workspace));
}

/** Assemble the bundle from already-collected inputs. Pure and deterministic. */
export function buildEvidenceBundle(input: BuildEvidenceBundleInput): {
	bundle: FreshAuditEvidenceBundle;
	bundleHash: string;
	evidenceHash: string;
} {
	const userRequests = input.userRequests;
	const intentOwnedTools = input.intentOwnedTools ? new Set(input.intentOwnedTools) : undefined;
	const trace = extractTrace(input.entries, input.originalEntries, intentOwnedTools);
	const workspace = input.workspace;
	const sectionHashes: FreshAuditSectionHashes = {
		userRequests: sha256Hex(sectionHashInput(userRequestsHashView(userRequests))),
		trace: sha256Hex(sectionHashInput(trace)),
		...(workspace === undefined ? {} : { workspace: hashWorkspaceState(workspace) }),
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
		...(workspace === undefined ? {} : { workspace }),
		artifactPaths: input.artifactPaths,
		sectionHashes,
		...(priorAudit ? { priorAudit } : {}),
	};
	return { bundle, bundleHash: hashEvidenceBundle(bundle), evidenceHash: evidenceHashFromSections(sectionHashes) };
}

/**
 * Collect workspace evidence, check referenced artifact paths, resolve request images, and build the bundle for
 * a session branch. `attachments` are the request images for the critic.
 */
export async function collectEvidenceBundle(options: {
	sessionId: string;
	cwd: string;
	entries: readonly SessionEntry[];
	images: FreshAuditImageStore;
	/** Image refs of a prior audit, reused when their artifact still holds the same payload. */
	knownImages?: readonly FreshAuditImageRef[];
	/** Entry identities resolved from runtime provenance before masking. */
	recordedSeeds?: ReadonlySet<string>;
	/** Tool names whose own schema declares `intent`, so their value is domain data. */
	intentOwnedTools?: readonly string[];
	userFocus?: string;
	/** Masks configured secrets in session text, the workspace state, and the focus before bounding. */
	redact?: FreshAuditRedactor;
	/** Masks repository data including the recorded cwd. With only `redact`, all Git evidence is omitted. */
	redactGit?: FreshAuditRedactor;
	signal?: AbortSignal;
}): Promise<{
	bundle: FreshAuditEvidenceBundle;
	bundleHash: string;
	evidenceHash: string;
	attachments: ImageContent[];
}> {
	const { redact } = options;
	// Prior markers are not rewritten: doing so could invalidate the artifact
	// reference. Check each field reused in the assignment before trusting it.
	const prior = redact && findPriorAuditEntry(options.entries);
	if (redact && prior) {
		for (const field of [prior.artifact, prior.bundleHash, prior.createdAt, prior.verdict]) {
			if (redact(field) !== field) throw new Error("Secret masking cannot verify prior audit metadata.");
		}
	}
	const gitRedactor =
		options.redactGit ?? (redact && Object.assign((text: string) => redact(text), { withholdWorkspace: true }));
	// Default obfuscation learns matches as literals. Resolve standalone
	// path anchors before masking the prose that supplied those paths.
	const originals = redact ? unmaskedArtifactPaths(options.entries, redact) : undefined;
	const intentOwnedTools = options.intentOwnedTools ? new Set(options.intentOwnedTools) : undefined;
	const entries = redact ? redactSessionEntries(options.entries, redact, intentOwnedTools) : options.entries;
	const [workspace, artifactPaths] = await Promise.all([
		collectWorkspaceState(options.cwd, options.signal, gitRedactor),
		// Paths are taken from the masked text; existence is checked on the paths they were masked from.
		annotateArtifactPathExistence(extractArtifactPaths(entries, redact, intentOwnedTools), options.cwd, originals),
	]);
	options.signal?.throwIfAborted();
	const { userRequests, attachments } = await resolveUserRequestImages(
		// Select by original labels and provenance, so a masked image reference
		// cannot lose its attachment and bypass the critic's masking refusal.
		extractUserRequests(options.entries, redact, options.recordedSeeds),
		options.images,
		options.knownImages,
	);
	let userFocus = options.userFocus;
	if (userFocus !== undefined && redact) {
		userFocus = redact(userFocus);
		const trimmed = userFocus.trim();
		if (trimmed !== userFocus) userFocus = redact(trimmed);
	}
	return {
		...buildEvidenceBundle({
			sessionId: options.sessionId,
			// Only the recorded copy is masked; the audit itself runs in the real workspace.
			cwd: options.redactGit?.withholdWorkspace
				? WITHHELD_CWD
				: ((options.redactGit ?? redact)?.(options.cwd) ?? options.cwd),
			entries,
			originalEntries: options.entries,
			userRequests,
			workspace,
			artifactPaths,
			intentOwnedTools: options.intentOwnedTools,
			userFocus,
		}),
		attachments,
	};
}
