import { AgentBusyError } from "@gajae-code/agent-core";
import { SessionHeldError } from "../session-owner-holder";
import { SessionOwnershipError } from "../session-ownership";

export class PromptPreflightCancelledError extends Error {
	readonly code = "busy";
	readonly admitted = false as const;
	constructor() {
		super("Prompt preflight was cancelled before execution.");
		this.name = "PromptPreflightCancelledError";
	}
}

export const QUEUED_SUBMISSION_UNCERTAIN_CODE = "delivery_uncertain";

/**
 * A queued submission was refused after enqueue, and its entry could no longer be withdrawn. The
 * caller cannot tell whether it will still be delivered, so it must not be retried as an unsent
 * refusal.
 */
export class QueuedSubmissionUncertainError extends Error {
	readonly code = QUEUED_SUBMISSION_UNCERTAIN_CODE;
	constructor(cause: unknown) {
		super("The session changed after this message was queued. Check the conversation before sending it again.", {
			cause,
		});
		this.name = "QueuedSubmissionUncertainError";
	}
}

export function isQueuedSubmissionUncertainError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	try {
		return (error as { code?: unknown }).code === QUEUED_SUBMISSION_UNCERTAIN_CODE;
	} catch {
		return false;
	}
}

/**
 * A prompt refused at session admission: a transition or handoff owns the session, or admission is
 * busy. Such a refusal leaves nothing recorded. Admission refuses before the turn writes anything,
 * and a prompt refused after it was queued has its entry cancelled before the refusal is thrown.
 * When the entry can no longer be cancelled, the session throws a QueuedSubmissionUncertainError
 * instead, so a submission refused this way can be handed back to its author without being sent
 * twice.
 */
export function isPromptIngressRefusal(error: unknown): boolean {
	return error instanceof AgentBusyError && (error as { code?: unknown }).code === "busy";
}

/**
 * A turn refused before anything was recorded, so its draft can go back to its author: at prompt
 * ingress, or by session ownership (another process holds the session, or gjc could not check),
 * which refuses at turn start, before the turn writes.
 */
export function isUnsentTurnRefusal(error: unknown): boolean {
	return (
		isPromptIngressRefusal(error) ||
		error instanceof PromptPreflightCancelledError ||
		error instanceof SessionHeldError ||
		error instanceof SessionOwnershipError
	);
}
