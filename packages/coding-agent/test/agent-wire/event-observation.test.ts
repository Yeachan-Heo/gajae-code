import { describe, expect, it } from "bun:test";
import { AGENT_WIRE_EVENT_TYPES } from "../../src/modes/shared/agent-wire/event-contract";
import {
	observeAgentSessionEvent,
	observeAgentWireFrame,
	toAgentWireEventPayload,
} from "../../src/modes/shared/agent-wire/event-observation";
import { EVENT_FIXTURES, RAW_SECRET } from "./fixtures";

describe("agent-wire event observation", () => {
	it("has exactly one fixture per registered event type", () => {
		const fixtureTypes = Object.keys(EVENT_FIXTURES).sort();
		const registryTypes = [...AGENT_WIRE_EVENT_TYPES].sort();
		expect(fixtureTypes).toEqual(registryTypes);
	});

	it("observes every event type and stamps the eventType", () => {
		for (const type of AGENT_WIRE_EVENT_TYPES) {
			const event = EVENT_FIXTURES[type];
			const observation = observeAgentSessionEvent(event);
			if (!observation) throw new Error(`expected observation for ${type}`);
			expect(observation.eventType).toBe(type);
			expect(typeof observation.kind).toBe("string");
			expect(["info", "warn", "critical"]).toContain(observation.severity);
		}
	});

	it("never leaks raw content into bounded owner evidence", () => {
		for (const type of AGENT_WIRE_EVENT_TYPES) {
			const observation = observeAgentSessionEvent(EVENT_FIXTURES[type]);
			const serialized = JSON.stringify(observation?.evidence ?? {});
			expect(serialized).not.toContain(RAW_SECRET);
		}
	});

	it("marks lifecycle and tool boundary events as semantic (never coalesced)", () => {
		const semanticTypes = [
			"agent_start",
			"turn_start",
			"tool_execution_start",
			"tool_execution_end",
			"agent_end",
		] as const;
		for (const type of semanticTypes) {
			expect(observeAgentSessionEvent(EVENT_FIXTURES[type])?.semantic).toBe(true);
		}
	});

	it("coalesces high-frequency message/tool-update activity", () => {
		expect(observeAgentSessionEvent(EVENT_FIXTURES.message_update)?.coalesceKey).toBe("message:m1");
		expect(observeAgentSessionEvent(EVENT_FIXTURES.tool_execution_update)?.coalesceKey).toBe("tool:t1");
	});

	it("flags test-runner tool calls with the test-running signal", () => {
		const event = {
			type: "tool_execution_start" as const,
			toolCallId: "t9",
			toolName: "bash",
			args: { command: "bun test" },
		};
		expect(observeAgentSessionEvent(event as never)?.signal).toBe("test-running");
	});

	describe("non-event wire frames", () => {
		it("ignores ready and successful response frames", () => {
			expect(observeAgentWireFrame({ type: "ready" })).toBeNull();
			expect(observeAgentWireFrame({ type: "response", command: "prompt", success: true })).toBeNull();
		});

		it("observes failed responses with a bounded code", () => {
			const observation = observeAgentWireFrame({
				type: "response",
				command: "prompt",
				id: "r1",
				success: false,
				error: { code: "scope_denied" },
			});
			expect(observation?.signal).toBe("error");
			expect(observation?.evidence.code).toBe("scope_denied");
		});

		it("delegates event frames to the canonical event observer", () => {
			const frame = { type: "event", payload: toAgentWireEventPayload(EVENT_FIXTURES.tool_execution_start) };
			const observation = observeAgentWireFrame(frame as Record<string, unknown>);
			expect(observation?.eventType).toBe("tool_execution_start");
			expect(observation?.signal).toBe("tool-call");
		});

		it("preserves admitted:false on failed agent_end outcome frames", () => {
			const observation = observeAgentWireFrame({
				type: "event",
				payload: toAgentWireEventPayload({
					type: "agent_end",
					sessionId: "session-1",
					commandId: "cmd-1",
					turnId: "turn-1",
					outcome: { kind: "failed", admitted: false },
				} as never),
			});
			expect(observation?.evidence).toMatchObject({ outcomeKind: "failed", outcomeAdmitted: false });
		});

		it("observes extension, host-tool, host-uri, and workflow-gate frames", () => {
			expect(observeAgentWireFrame({ type: "extension_ui_request", id: "u1", method: "confirm" })?.kind).toBe(
				"rpc_extension_request",
			);
			expect(observeAgentWireFrame({ type: "host_tool_call", id: "h1", toolName: "echo" })?.signal).toBe(
				"tool-call",
			);
			expect(
				observeAgentWireFrame({ type: "host_uri_request", id: "u2", operation: "read", scheme: "db" })?.evidence
					.scheme,
			).toBe("db");
			const gate = observeAgentWireFrame({ type: "workflow_gate", gate_id: "g1", kind: "approval", stage: "pre" });
			expect(gate?.semantic).toBe(true);
			expect(gate?.evidence.gate_id).toBe("g1");
		});

		it("never leaks raw content from extension errors", () => {
			const observation = observeAgentWireFrame({
				type: "extension_error",
				extensionPath: "/x",
				event: "session_start",
				error: `${RAW_SECRET}`.repeat(50),
			});
			const code = String(observation?.evidence.code ?? "");
			expect(code.length).toBeLessThanOrEqual(200);
		});
	});

	describe("malformed and adversarial inputs", () => {
		const SECRET_MARKERS = [
			"RAW_SECRET_MUST_NOT_LEAK",
			"sk-live-redteam-secret",
			"BEGIN_ADVERSARIAL_PAYLOAD",
			"assistant-private-answer",
		] as const;
		const LONG_SECRET = `${SECRET_MARKERS.join("::")}::${"x".repeat(1_000)}`;

		function assertBoundedAndRedacted(observation: unknown): void {
			const evidence = ((observation as { evidence?: Record<string, unknown> } | null)?.evidence ?? {}) as Record<
				string,
				unknown
			>;
			const serialized = JSON.stringify(evidence);
			for (const marker of SECRET_MARKERS) {
				expect(serialized).not.toContain(marker);
			}
			for (const [key, value] of Object.entries(evidence)) {
				if (key === "code" || key === "message") {
					expect(typeof value === "string" ? value.length : 0).toBeLessThanOrEqual(200);
				}
			}
		}

		it("handles malformed or partial known events without throwing and returns bounded observations or null", () => {
			const malformedEvents: Record<string, unknown>[] = [
				{ type: "message_start" },
				{
					type: "message_update",
					message: null,
					assistantMessageEvent: { type: "text_delta", delta: LONG_SECRET },
				},
				{ type: "message_end", message: "wrong-type" },
				{ type: "tool_execution_start", toolName: 42, args: null },
				{ type: "tool_execution_update", partialResult: { status: "running", output: LONG_SECRET } },
				{ type: "tool_execution_end", toolCallId: null, toolName: {}, result: LONG_SECRET, isError: "yes" },
				{ type: "auto_retry_start", attempt: "first", errorMessage: LONG_SECRET },
				{ type: "auto_retry_end", success: "true", attempt: null },
				{ type: "ttsr_triggered", rules: null },
				{ type: "notice", level: 17, message: LONG_SECRET, source: { raw: LONG_SECRET } },
				{ type: "goal_updated", goal: LONG_SECRET },
				{ type: "irc_message", message: { text: LONG_SECRET } },
				{ type: "not_a_registered_event", payload: LONG_SECRET },
			];

			for (const malformed of malformedEvents) {
				const observation = observeAgentSessionEvent(malformed as never);
				if (observation !== null) {
					expect(typeof observation.kind).toBe("string");
					expect(typeof observation.evidence).toBe("object");
				}
				assertBoundedAndRedacted(observation);
			}
		});

		it("redacts adversarial payloads from args, results, message deltas, notices, goals, and IRC", () => {
			const adversarialEvents: Record<string, unknown>[] = [
				{
					type: "message_update",
					message: { id: "m-red", role: "assistant", content: [{ type: "text", text: LONG_SECRET }] },
					assistantMessageEvent: { type: "text_delta", delta: LONG_SECRET },
				},
				{
					type: "tool_execution_start",
					toolCallId: "t-red-start",
					toolName: "bash",
					args: { command: `echo ${LONG_SECRET}`, nested: { secret: LONG_SECRET } },
				},
				{
					type: "tool_execution_update",
					toolCallId: "t-red-update",
					toolName: "bash",
					args: { command: `bun test ${LONG_SECRET}` },
					partialResult: { status: "running", output: LONG_SECRET, content: [{ text: LONG_SECRET }] },
				},
				{
					type: "tool_execution_end",
					toolCallId: "t-red-end",
					toolName: "bash",
					result: { status: "failed", output: LONG_SECRET, answer: LONG_SECRET },
					isError: false,
				},
				{ type: "notice", level: "error", message: LONG_SECRET, source: LONG_SECRET },
				{ type: "goal_updated", goal: { objective: LONG_SECRET, answer: LONG_SECRET } },
				{ type: "irc_message", message: { from: "peer", text: LONG_SECRET } },
			];

			for (const value of adversarialEvents) {
				const observation = observeAgentSessionEvent(value as never);
				expect(observation).not.toBeNull();
				assertBoundedAndRedacted(observation);
			}
		});

		it("returns null for malformed outbound wire frames and bounds failed object/string response errors", () => {
			for (const frame of [
				{},
				{ type: null },
				{ type: 123, payload: LONG_SECRET },
				{ type: "unknown_frame", payload: LONG_SECRET },
				{ type: "event" },
				{ type: "event", payload: null },
				{ type: "event", payload: { event: null } },
				{ type: "event", payload: { event: LONG_SECRET } },
				{ type: "ready", payload: LONG_SECRET },
			]) {
				expect(observeAgentWireFrame(frame as Record<string, unknown>)).toBeNull();
			}

			for (const error of [{ code: `scope_denied_${LONG_SECRET}`, message: LONG_SECRET }, LONG_SECRET]) {
				const observation = observeAgentWireFrame({
					type: "response",
					command: `prompt ${LONG_SECRET}`,
					id: "r-err",
					success: false,
					error,
				});
				expect(observation?.signal).toBe("error");
				assertBoundedAndRedacted(observation);
			}
		});
	});
});
