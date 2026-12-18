import type { Message } from "@gajae-code/ai";
import type { AgentMessage } from "./types";

export function defaultConvertToLlm(messages: AgentMessage[]): Message[] {
	return messages.filter((m): m is Message => m.role === "user" || m.role === "assistant" || m.role === "toolResult");
}
