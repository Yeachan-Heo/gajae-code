import { AgentBusyError } from "@gajae-code/agent-core";

/** Preserve the refusal reason even if maintenance ends before the caller handles it. */
export class AutoCompactionBusyError extends AgentBusyError {
	readonly code = "busy";
}
