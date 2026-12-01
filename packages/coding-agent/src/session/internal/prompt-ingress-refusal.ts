import { AgentBusyError } from "@gajae-code/agent-core";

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
