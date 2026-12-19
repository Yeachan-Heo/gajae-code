import { AgentBusyError } from "@gajae-code/agent-core";
import { SessionHeldError } from "../session-owner-holder";
import { SessionOwnershipError } from "../session-ownership";

export class PromptPreflightCancelledError extends Error {
	readonly code = "busy";
	constructor() {
		super("Prompt preflight was cancelled before execution.");
		this.name = "PromptPreflightCancelledError";
	}
}

/**
 * A prompt refused at session admission: a transition or handoff owns the session, or admission is
 * busy. Such a refusal leaves nothing recorded. Admission refuses before the turn writes anything,
 * and a prompt refused after it was queued has its entry cancelled before the refusal is thrown.
 * When the entry can no longer be cancelled, the session throws an ordinary error instead, so a
 * submission refused this way can be handed back to its author without being sent twice.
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
