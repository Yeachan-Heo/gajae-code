import { expect, test } from "bun:test";
import { mapAgentSessionEventToAcpSessionUpdates } from "../../src/modes/acp/acp-event-mapper";
import type { AgentSessionEvent } from "../../src/session/agent-session";

test("late provider agent_failed emits an explicit turn_failed diagnostic update", () => {
	const updates = mapAgentSessionEventToAcpSessionUpdates(
		{
			type: "agent_failed",
			error: { code: "provider_unavailable", message: "Prompt submission failed." },
		} as AgentSessionEvent,
		"session-1",
	);
	expect(updates).toHaveLength(1);
	expect(updates[0]?.update).toMatchObject({
		sessionUpdate: "session_info_update",
		_meta: {
			gjcPhase: "error",
			gjcTurnFailed: true,
			gjcAgentFailed: true,
			gjcAgentFailedCode: "provider_unavailable",
			gjcAgentFailedMessage: "Prompt submission failed.",
		},
	});
});
