import { expect, test } from "bun:test";
import { mapAgentSessionEventToAcpSessionUpdates } from "../../src/modes/acp/acp-event-mapper";
import type { AgentSessionEvent } from "../../src/session/agent-session";

test("late provider agent_failed emits a diagnostic update without claiming turn failure", () => {
	const updates = mapAgentSessionEventToAcpSessionUpdates(
		{
			type: "agent_failed",
			error: { code: "provider_unavailable", message: "Prompt submission failed." },
		} as AgentSessionEvent,
		"session-1",
	);
	expect(updates).toHaveLength(1);
	const update = updates[0]?.update as { sessionUpdate: string; _meta?: Record<string, unknown> };
	expect(update).toMatchObject({
		sessionUpdate: "session_info_update",
		_meta: {
			gjcPhase: "error",
			gjcAgentFailed: true,
			gjcAgentFailedCode: "provider_unavailable",
			gjcAgentFailedMessage: "Prompt submission failed.",
		},
	});
	expect(update._meta?.gjcTurnFailed).toBeUndefined();
});
