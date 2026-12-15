import type { AgentMessage } from "@gajae-code/agent-core";
import { isProviderResolvedToolCall } from "@gajae-code/ai/utils/block-symbols";
import type { AgentSession } from "../session/agent-session";
import {
	captureFreshAuditTransitionIdentity,
	type FreshAuditTransitionIdentity,
	matchesFreshAuditTransitionIdentity,
} from "./seed-transition";

// Only a live, explicit TUI choice can pin a review. Transcript rows and SDK
// custom messages cannot opt in by claiming the same message type.
interface Review {
	identity: FreshAuditTransitionIdentity;
	generation: number;
	branchGeneration: number;
	entryId?: string;
	stopped: () => boolean;
	customType: string;
	content: string;
}
const pending = new WeakMap<AgentSession, Review>();
export const auditShareAppended = Symbol("audit-share-appended");

/** Rebind only the already admitted selection, synchronously with minting its new root. */
export function bindAuditTurn(session: AgentSession): void {
	const review = pending.get(session);
	if (review) review.generation = session.transcriptPromptGeneration;
}

export async function continueWithAudit(
	session: AgentSession,
	customType: string,
	markdown: string,
	stopped: () => boolean,
): Promise<void> {
	const review: Review = {
		identity: captureFreshAuditTransitionIdentity(session.sessionManager),
		generation: session.transcriptPromptGeneration,
		branchGeneration: session.sessionManager.getBranchGeneration(),
		customType,
		content: markdown,
		stopped,
	};
	if (pending.has(session)) throw new Error("An audit review is already in progress.");
	pending.set(session, review);
	try {
		await session.sendCustomMessage(
			{ customType, content: markdown, display: true, attribution: "user" },
			{
				deliverAs: "nextTurn",
				[auditShareAppended]: id => {
					if (id && session.sessionManager.getLeafId() === id) review.entryId = id;
				},
			},
		);
		await session.sessionManager.flush();
		if (session.isStreaming || !pendingAuditForCompaction(session))
			throw new Error("The shared audit is no longer the current turn.");
		await session.continuePersistedHistory();
	} finally {
		pending.delete(session);
	}
}

export function isPendingAudit(session: AgentSession, message: AgentMessage): boolean {
	const review = pending.get(session);
	return (
		!!review &&
		message.role === "custom" &&
		message.customType === review.customType &&
		message.content === review.content &&
		message.attribution === "user"
	);
}

/** Reuse the selected message, never replay the command or append a second transcript entry. */
export function pendingAuditForCompaction(session: AgentSession): AgentMessage | undefined {
	const review = pending.get(session);
	if (
		!review?.entryId ||
		review.stopped() ||
		session.transcriptPromptGeneration !== review.generation ||
		!matchesFreshAuditTransitionIdentity(session.sessionManager, review.identity) ||
		// The receipt was the leaf at append. Only appending descendants preserves this generation.
		session.sessionManager.getBranchGeneration() !== review.branchGeneration
	)
		return;
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		// Match the agent loop: a local tool call ends a model step, not the reply.
		if (
			message.role === "assistant" &&
			message.stopReason !== "error" &&
			message.stopReason !== "aborted" &&
			!message.content.some(block => block.type === "toolCall" && !isProviderResolvedToolCall(block))
		)
			return;
		if (isPendingAudit(session, message)) return message;
		if (message.role === "user") return;
	}
}
