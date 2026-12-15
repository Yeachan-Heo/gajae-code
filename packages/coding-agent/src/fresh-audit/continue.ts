import type { AgentMessage } from "@gajae-code/agent-core";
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
	entryId?: string;
	stopped: () => boolean;
	customType: string;
	content: string;
}
const pending = new WeakMap<AgentSession, Review>();

export async function continueWithAudit(
	session: AgentSession,
	customType: string,
	markdown: string,
	stopped: () => boolean,
): Promise<void> {
	const review: Review = {
		identity: captureFreshAuditTransitionIdentity(session.sessionManager),
		generation: session.transcriptPromptGeneration,
		customType,
		content: markdown,
		stopped,
	};
	if (pending.has(session)) throw new Error("An audit review is already in progress.");
	pending.set(session, review);
	try {
		await session.sendCustomMessage(
			{ customType, content: markdown, display: true, attribution: "user" },
			{ deliverAs: "nextTurn" },
		);
		await session.sessionManager.flush();
		const share = session.sessionManager
			.getBranch()
			.findLast(
				entry => entry.type === "custom_message" && entry.customType === customType && entry.content === markdown,
			);
		review.entryId = share?.id;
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
		!session.sessionManager.getBranch().some(entry => entry.id === review.entryId)
	)
		return;
	const messages = session.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") return;
		if (isPendingAudit(session, message)) return message;
		if (message.role === "user") return;
	}
}
