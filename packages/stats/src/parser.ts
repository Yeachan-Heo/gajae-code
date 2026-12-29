import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getPriorityPremiumRequests, type ServiceTier } from "@gajae-code/ai/types";
import { getSessionsDir, isEnoent } from "@gajae-code/utils";
import type {
	AgentRole,
	MessageStats,
	ParsedMessageStats,
	PromptPrefixChange,
	SessionAssistantMessage,
	SessionEntry,
	SessionMessageEntry,
	SessionServiceTierChangeEntry,
	UserMessageLink,
	UserMessageStats,
} from "./types";
import { computeUserMessageMetrics } from "./user-metrics";

/**
 * Extract folder name from session filename.
 * Session files are named like: --work--pi--/timestamp_uuid.jsonl
 * The folder part uses -- as path separator.
 */
function extractFolderFromPath(sessionPath: string): string {
	const sessionsDir = getSessionsDir();
	const rel = path.relative(sessionsDir, sessionPath);
	const projectDir = rel.split(path.sep)[0];
	// Convert --work--pi-- to /work/pi
	return projectDir.replace(/^--/, "/").replace(/--/g, "/");
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonemptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isNonnegativeNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const PROMPT_PREFIX_CHANGES = new Set<PromptPrefixChange>([
	"initial",
	"append",
	"model",
	"tools",
	"system",
	"messages",
	"options",
]);
const MESSAGE_ROLES = new Set(["user", "developer", "assistant", "toolResult"]);

/** Read the persisted prompt-prefix telemetry; unknown or malformed payloads are ignored. */
function extractPromptPrefix(value: unknown): MessageStats["promptPrefix"] {
	if (!isObject(value) || !PROMPT_PREFIX_CHANGES.has(value.change as PromptPrefixChange)) return undefined;
	const change = value.change as PromptPrefixChange;
	const divergedRole =
		change === "messages" && typeof value.divergedRole === "string" && MESSAGE_ROLES.has(value.divergedRole)
			? value.divergedRole
			: null;
	return { change, divergedRole };
}

/**
 * Check if an entry is an assistant message.
 */
function isAssistantMessage(entry: SessionEntry): entry is SessionMessageEntry {
	if (!isObject(entry) || entry.type !== "message") return false;
	const msgEntry = entry as SessionMessageEntry;
	// Legacy sessions (pre-id tracking) recorded message entries without an `id`.
	// They're not linkable and would violate the messages.entry_id NOT NULL
	// constraint, so skip them at the parser boundary.
	if (typeof msgEntry.id !== "string" || msgEntry.id.length === 0) return false;
	return isObject(msgEntry.message) && msgEntry.message.role === "assistant";
}

/**
 * Check if an entry is a user message (non-toolResult).
 */
function isUserMessage(entry: SessionEntry): entry is SessionMessageEntry {
	if (!isObject(entry) || entry.type !== "message") return false;
	const msgEntry = entry as SessionMessageEntry;
	if (typeof msgEntry.id !== "string" || msgEntry.id.length === 0) return false;
	return isObject(msgEntry.message) && msgEntry.message.role === "user";
}

/**
 * Check if an entry is a service-tier change.
 */
function isServiceTierChange(entry: SessionEntry): entry is SessionServiceTierChangeEntry {
	return isObject(entry) && entry.type === "service_tier_change";
}

function inferAgentRoleFromPath(sessionPath: string): AgentRole {
	const relativePath = path.relative(getSessionsDir(), sessionPath);
	const pathDepth = relativePath.split(path.sep).filter(Boolean).length;
	// Root transcripts live directly under a project directory. Task transcripts
	// live in a directory nested beneath their parent transcript, so legacy child
	// sessions without a persisted identity must not be mistaken for `default`.
	return pathDepth <= 2 ? "default" : "unknown";
}

function agentRoleFromSessionEntry(entry: unknown): AgentRole | undefined {
	if (!isObject(entry) || entry.type !== "configured_model_chain") return undefined;
	if (entry.role !== "default" || entry.origin !== "subagent") return undefined;
	if (!isNonemptyString(entry.identity)) return "unknown";
	switch (entry.identity) {
		case "executor":
		case "planner":
		case "architect":
		case "critic":
			return entry.identity;
		default:
			return "other";
	}
}

/**
 * Read the project path recorded in a session header entry. Current session
 * storage writes transcripts under opaque `v2-<digest>` directories, so the
 * header `cwd` is the only reliable folder attribution for them; the legacy
 * double-dash path decoding stays as the fallback for headerless files.
 */
function headerCwdFromEntry(entry: SessionEntry): string | undefined {
	if (!isObject(entry) || entry.type !== "session") return undefined;
	const cwd = (entry as { cwd?: unknown }).cwd;
	return isNonemptyString(cwd) ? cwd : undefined;
}

/**
 * Extract plain text from a user message content payload.
 */
function extractUserText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("");
}

/**
 * Build user-message stats from an entry. Returns null for empty/synthetic content.
 */
function extractUserStats(sessionFile: string, folder: string, entry: SessionMessageEntry): UserMessageStats | null {
	const msg = entry.message as { role: "user"; content?: unknown; synthetic?: boolean };
	if (msg.role !== "user" || msg.synthetic) return null;
	const text = extractUserText(msg.content);
	if (!text.trim()) return null;
	const metrics = computeUserMessageMetrics(text);
	const ts = Date.parse(entry.timestamp);
	return {
		sessionFile,
		entryId: entry.id,
		folder,
		timestamp: Number.isFinite(ts) ? ts : 0,
		model: null,
		provider: null,
		chars: metrics.chars,
		words: metrics.words,
		yelling: metrics.yelling,
		profanity: metrics.profanity,
		anguish: metrics.anguish,
		negation: metrics.negation,
		repetition: metrics.repetition,
		blame: metrics.blame,
	};
}

/**
 * Extract stats from an assistant message entry.
 */
function extractStats(
	sessionFile: string,
	folder: string,
	entry: SessionMessageEntry,
	currentServiceTier: ServiceTier | undefined,
	agentRole: AgentRole,
): ParsedMessageStats | null {
	const msg = entry.message as SessionAssistantMessage;
	if (msg?.role !== "assistant") return null;
	// Incomplete historical metadata cannot be safely attributed or counted.
	// Skip malformed rows, as with legacy entries lacking an ID; do not invent usage.
	if (!isNonemptyString(msg.model) || !isNonemptyString(msg.provider) || !isNonemptyString(msg.api)) return null;
	if (!isNonnegativeNumber(msg.timestamp) || !isObject(msg.usage)) return null;
	if (
		!isNonnegativeNumber(msg.usage.input) ||
		!isNonnegativeNumber(msg.usage.output) ||
		!isNonnegativeNumber(msg.usage.cacheRead) ||
		!isNonnegativeNumber(msg.usage.cacheWrite) ||
		!isNonnegativeNumber(msg.usage.totalTokens)
	)
		return null;

	// Backfill: when the session recorded `priority` as the active service tier
	// at this point but the AI usage payload was captured before priority
	// requests were folded into `premiumRequests`, derive the count here so the
	// "Premium Reqs" stat aggregates priority traffic on re-sync. Trust any
	// non-zero value already in `usage.premiumRequests` (Copilot multipliers or
	// the new AI code path) and only synthesise when the field is missing/zero.
	const recorded = isNonnegativeNumber(msg.usage.premiumRequests) ? msg.usage.premiumRequests : 0;
	const derived = recorded > 0 ? recorded : getPriorityPremiumRequests(currentServiceTier, msg.provider);
	const usage = { ...msg.usage, premiumRequests: derived };

	return {
		sessionFile,
		entryId: entry.id,
		folder,
		agent: agentRole,
		model: msg.model,
		provider: msg.provider,
		api: msg.api,
		timestamp: msg.timestamp,
		duration: isNonnegativeNumber(msg.duration) ? msg.duration : null,
		ttft: isNonnegativeNumber(msg.ttft) ? msg.ttft : null,
		// Historical session entries may omit stopReason. Keep the stats schema
		// non-nullable while preserving those requests instead of aborting sync.
		stopReason: isNonemptyString(msg.stopReason) ? msg.stopReason : "unknown",
		errorMessage: typeof msg.errorMessage === "string" ? msg.errorMessage : null,
		usage,
		promptPrefix: extractPromptPrefix(msg.promptPrefix),
	};
}

const LF = 0x0a;

function parseSessionEntriesLenient(bytes: Uint8Array): { entries: SessionEntry[]; read: number } {
	const entries: SessionEntry[] = [];
	let cursor = 0;

	while (cursor < bytes.length) {
		const { values, error, read, done } = Bun.JSONL.parseChunk(bytes, cursor, bytes.length);
		if (values.length > 0) {
			entries.push(...(values as SessionEntry[]));
		}

		if (error) {
			const nextNewline = bytes.indexOf(LF, Math.max(read, cursor));
			if (nextNewline === -1) break;
			cursor = nextNewline + 1;
			continue;
		}

		if (read <= cursor) break;
		cursor = read;
		if (done) break;
	}

	return { entries, read: cursor };
}

function scanSessionMetadata(
	bytes: Uint8Array,
	initialAgentRole: AgentRole,
): { serviceTier: ServiceTier | undefined; agentRole: AgentRole; headerCwd: string | undefined } {
	let cursor = 0;
	let currentServiceTier: ServiceTier | undefined;
	let currentAgentRole = initialAgentRole;
	let headerCwd: string | undefined;

	while (cursor < bytes.length) {
		const { values, error, read, done } = Bun.JSONL.parseChunk(bytes, cursor, bytes.length);
		for (const value of values as SessionEntry[]) {
			if (isServiceTierChange(value)) currentServiceTier = value.serviceTier ?? undefined;
			const agentRole = agentRoleFromSessionEntry(value);
			if (agentRole !== undefined) currentAgentRole = agentRole;
			if (headerCwd === undefined) headerCwd = headerCwdFromEntry(value);
		}

		if (error) {
			const nextNewline = bytes.indexOf(LF, Math.max(read, cursor));
			if (nextNewline === -1) break;
			cursor = nextNewline + 1;
			continue;
		}

		if (read <= cursor) break;
		cursor = read;
		if (done) break;
	}

	return { serviceTier: currentServiceTier, agentRole: currentAgentRole, headerCwd };
}
/**
 * Parse a session file and extract all assistant message stats.
 * Uses incremental reading with offset tracking.
 *
 * Service-tier and agent-role carry-over are session-scoped state. Incremental
 * syncs that resume after either metadata entry would otherwise lose the
 * context needed to attribute priority requests and assistant usage. When
 * `fromOffset > 0`, scan the prefix for the current values before parsing the
 * unprocessed tail. The scan keeps only current metadata and does not
 * materialize prefix entries, preserving offset-based memory behavior for
 * large sessions.
 */
export interface ParseSessionResult {
	stats: ParsedMessageStats[];
	userStats: UserMessageStats[];
	userLinks: UserMessageLink[];
	newOffset: number;
}
export async function parseSessionFile(sessionPath: string, fromOffset = 0): Promise<ParseSessionResult> {
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(sessionPath).bytes();
	} catch (err) {
		if (isEnoent(err)) return { stats: [], userStats: [], userLinks: [], newOffset: fromOffset };
		throw err;
	}

	const pathFolder = extractFolderFromPath(sessionPath);
	const stats: ParsedMessageStats[] = [];
	const userStats: UserMessageStats[] = [];
	const userLinks: UserMessageLink[] = [];
	const userByEntryId = new Map<string, UserMessageStats>();
	const start = Math.max(0, Math.min(fromOffset, bytes.length));
	const initialAgentRole = inferAgentRoleFromPath(sessionPath);
	const unprocessed = bytes.subarray(start);
	const { entries, read } = parseSessionEntriesLenient(unprocessed);
	let currentServiceTier: ServiceTier | undefined;
	let currentAgentRole = initialAgentRole;
	let headerCwd: string | undefined;
	if (start > 0) {
		const metadata = scanSessionMetadata(bytes.subarray(0, start), initialAgentRole);
		currentServiceTier = metadata.serviceTier;
		currentAgentRole = metadata.agentRole;
		headerCwd = metadata.headerCwd;
	}
	for (const entry of entries) {
		const entryCwd = headerCwdFromEntry(entry);
		if (entryCwd !== undefined) {
			headerCwd = entryCwd;
			continue;
		}
		// Prefer the header-recorded project path; only headerless legacy files
		// fall back to decoding the (legacy) directory name.
		const folder = headerCwd ?? pathFolder;
		if (isServiceTierChange(entry)) {
			currentServiceTier = entry.serviceTier ?? undefined;
			continue;
		}
		const agentRole = agentRoleFromSessionEntry(entry);
		if (agentRole !== undefined) {
			currentAgentRole = agentRole;
			continue;
		}
		if (isUserMessage(entry)) {
			const userMsg = extractUserStats(sessionPath, folder, entry);
			if (userMsg) {
				userStats.push(userMsg);
				userByEntryId.set(entry.id, userMsg);
			}
			continue;
		}
		if (isAssistantMessage(entry)) {
			const msgStats = extractStats(sessionPath, folder, entry, currentServiceTier, currentAgentRole);
			if (msgStats) stats.push(msgStats);
			// Link assistant's responding model back to the user message it answered.
			const parentId = (entry as SessionMessageEntry).parentId;
			if (isNonemptyString(parentId)) {
				const msg = entry.message as SessionAssistantMessage;
				if (isNonemptyString(msg.model) && isNonemptyString(msg.provider)) {
					// Emit unconditionally. The aggregator's UPDATE is guarded by
					// `model IS NULL` so this is idempotent: a no-op for already
					// linked rows, a fix-up for fresh inserts (which start NULL
					// because the user row is recorded before its reply lands) and
					// for cross-pass orphans whose parent was committed by an
					// earlier incremental sync.
					userLinks.push({
						sessionFile: sessionPath,
						entryId: parentId,
						model: msg.model,
						provider: msg.provider,
					});
				}
			}
		}
	}

	return { stats, userStats, userLinks, newOffset: start + read };
}

/**
 * List all session directories (folders).
 */
export async function listSessionFolders(): Promise<string[]> {
	try {
		const sessionsDir = getSessionsDir();
		const entries = await fs.readdir(sessionsDir, { withFileTypes: true });
		return entries.filter(e => e.isDirectory()).map(e => path.join(sessionsDir, e.name));
	} catch {
		return [];
	}
}

/**
 * List all session files in a folder.
 */
export async function listSessionFiles(folderPath: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(folderPath, { recursive: true, withFileTypes: true });
		return entries.filter(e => e.isFile() && e.name.endsWith(".jsonl")).map(e => path.join(e.parentPath, e.name));
	} catch {
		return [];
	}
}

/**
 * List all session files across all folders.
 */
export async function listAllSessionFiles(): Promise<string[]> {
	const folders = await listSessionFolders();
	const allFiles: string[] = [];

	for (const folder of folders) {
		const files = await listSessionFiles(folder);
		allFiles.push(...files);
	}

	return allFiles;
}

/**
 * Find a specific entry in a session file.
 */
export async function getSessionEntry(sessionPath: string, entryId: string): Promise<SessionEntry | null> {
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(sessionPath).bytes();
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}

	const { entries } = parseSessionEntriesLenient(bytes);
	for (const entry of entries) {
		if (isObject(entry) && "id" in entry && entry.id === entryId) {
			return entry;
		}
	}
	return null;
}
