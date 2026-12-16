import type { AgentMessage } from "@gajae-code/agent-core";
import { isProviderResolvedToolCall } from "@gajae-code/ai/utils/block-symbols";
import type { SessionEntry } from "../session/session-manager";

// A report is context, never a resume request. The trusted user instruction,
// prompt generation and admission callback are deliberately not serialized.
export interface CompactedAudit {
	entryId: string;
	markdown: string;
}

export const RECOVERED_AUDIT_CONTEXT = "fresh-audit-context";

// Consume the original details identity at append. An SDK caller copying
// the custom type or serialized details cannot tag its own share.
const selectedShares = new WeakSet<object>();
export function selectedAuditDetails(): Record<string, never> {
	const details = {};
	selectedShares.add(details);
	return details;
}

export function consumeSelectedAudit(details: unknown): boolean {
	return typeof details === "object" && details !== null && selectedShares.delete(details);
}

export function isAssistantReplyCompleteForStorage(message: AgentMessage): boolean {
	// Match the agent loop: a local tool call or a length cutoff leaves the reply unfinished.
	return (
		message.role === "assistant" &&
		message.stopReason !== "error" &&
		message.stopReason !== "aborted" &&
		message.stopReason !== "length" &&
		Array.isArray(message.content) &&
		!message.content.some(block => block?.type === "toolCall" && !isProviderResolvedToolCall(block))
	);
}

/** A new user root, including a user-attributed custom message, closes a prior audit. */
export function isAuditBoundaryMessage(message: AgentMessage): boolean {
	if (message.role === "user") return true;
	return message.role === "custom" && message.attribution === "user";
}

export function endsAuditReply(
	message: AgentMessage,
	recordedComplete: boolean | undefined,
	laterToolResultIds: ReadonlySet<string>,
): boolean {
	if (message.role === "user") return true;
	if (
		message.role !== "assistant" ||
		message.stopReason === "error" ||
		message.stopReason === "aborted" ||
		message.stopReason === "length" ||
		!Array.isArray(message.content)
	)
		return false;
	if (recordedComplete === true) return true;
	if (recordedComplete === false) return false;
	const toolCalls = message.content.filter(block => block?.type === "toolCall");
	if (toolCalls.length === 0) return true;
	if (toolCalls.every(block => isProviderResolvedToolCall(block))) return true;
	// Markerless tool-call entries come from older v5 writers or JSON-round-tripped
	// provider-resolved calls. This fallback is a recovery heuristic for legacy
	// records, not a guaranteed ownership classification: a local call reported
	// with stopReason stop that crashed before its toolResult is treated terminal.
	if (message.stopReason === "toolUse") return false;
	return !message.content.some(
		block => block?.type === "toolCall" && !isProviderResolvedToolCall(block) && laterToolResultIds.has(block.id),
	);
}

/** A resumed tool loop may reach its first cut after the live choice is gone. */
export function auditForNextCut(entries: readonly SessionEntry[]): CompactedAudit | undefined {
	const laterToolResultIds = new Set<string>();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			if (entry.message.role === "toolResult") {
				laterToolResultIds.add(entry.message.toolCallId);
				continue;
			}
			if (endsAuditReply(entry.message, entry.assistantReplyComplete, laterToolResultIds)) return;
			continue;
		}
		if (entry.type === "compaction") return readCheckpoint(entry.preserveData?.freshAuditContext);
		if (entry.type !== "custom_message") continue;
		if (entry.freshAuditShare !== "framed-v1") {
			if (entry.attribution === "user") return;
			continue;
		}
		// The original row already holds the report. Do not copy the trusted
		// continuation directive, or store a second copy of the report there.
		const open = "<untrusted-content>\n";
		const close = "\n</untrusted-content>";
		if (typeof entry.content !== "string" || !entry.content.endsWith(close)) return;
		const start = entry.content.indexOf(open);
		if (start < 0) return;
		const markdown = entry.content.slice(start + open.length, -close.length);
		return markdown ? { entryId: entry.id, markdown } : undefined;
	}
}

function readCheckpoint(value: unknown): CompactedAudit | undefined {
	if (
		!value ||
		typeof value !== "object" ||
		!("entryId" in value) ||
		typeof value.entryId !== "string" ||
		!value.entryId ||
		!("markdown" in value) ||
		typeof value.markdown !== "string" ||
		!value.markdown
	)
		return;
	return { entryId: value.entryId, markdown: value.markdown };
}

/** Only the latest compaction on this branch can supply a still-open report. */
export function compactedAudit(entries: readonly SessionEntry[], index: number): CompactedAudit | undefined {
	const cut = entries[index];
	if (cut?.type !== "compaction") return;
	const context = readCheckpoint(cut.preserveData?.freshAuditContext);
	if (!context) return;
	const remainingResults = new Map<string, number>();
	for (let i = index + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const id = entry.message.toolCallId;
		remainingResults.set(id, (remainingResults.get(id) ?? 0) + 1);
	}
	const laterToolResultIds = new Set(remainingResults.keys());
	for (let i = index + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type === "message" && entry.message.role === "toolResult") {
			const id = entry.message.toolCallId;
			const count = (remainingResults.get(id) ?? 1) - 1;
			if (count <= 0) {
				remainingResults.delete(id);
				laterToolResultIds.delete(id);
			} else {
				remainingResults.set(id, count);
			}
			continue;
		}
		if (entry.type === "custom_message") {
			if (entry.freshAuditShare === "framed-v1") return;
			if (entry.attribution === "user") return;
		}
		if (entry.type === "message" && endsAuditReply(entry.message, entry.assistantReplyComplete, laterToolResultIds))
			return;
	}
	return context;
}
