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

export function endsAuditReply(message: AgentMessage, recordedComplete = false): boolean {
	// Match the agent loop: a local tool call ends a model step, not the reply.
	return (
		message.role === "user" ||
		(message.role === "assistant" &&
			message.stopReason !== "error" &&
			message.stopReason !== "aborted" &&
			Array.isArray(message.content) &&
			(recordedComplete ||
				!message.content.some(block => block?.type === "toolCall" && !isProviderResolvedToolCall(block))))
	);
}

/** Only the latest compaction on this branch can supply a still-open report. */
export function compactedAudit(entries: readonly SessionEntry[], index: number): CompactedAudit | undefined {
	const cut = entries[index];
	if (cut?.type !== "compaction") return;
	const value = cut.preserveData?.freshAuditContext;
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
	for (let i = index + 1; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type === "message" && endsAuditReply(entry.message, entry.assistantReplyComplete === true)) return;
	}
	return { entryId: value.entryId, markdown: value.markdown };
}
