import { describe, expect, it } from "bun:test";
import {
	mapAgentSessionEventToAcpSessionUpdates,
	mapAgentWireEventPayloadToAcpSessionUpdates,
} from "../../src/modes/acp/acp-event-mapper";
import { AGENT_WIRE_EVENT_TYPES, AGENT_WIRE_PROTOCOL_VERSION } from "../../src/modes/shared/agent-wire/event-contract";
import * as envelope from "../../src/modes/shared/agent-wire/event-envelope";
import {
	AgentWireFrameSequencer,
	agentSessionEventType,
	toAgentWireEventFrame,
	toAgentWireEventPayload,
} from "../../src/modes/shared/agent-wire/event-envelope";
import type { AgentSessionEvent } from "../../src/session/agent-session";
import { EVENT_FIXTURES } from "./fixtures";

describe("canonical agent-wire envelope", () => {
	it("emits the exact pinned event frame shape", () => {
		const seq = new AgentWireFrameSequencer("sess-1");
		const frame = toAgentWireEventFrame(EVENT_FIXTURES.tool_execution_start, seq);
		expect(frame.type).toBe("event");
		expect(frame.protocol_version).toBe(AGENT_WIRE_PROTOCOL_VERSION);
		expect(frame.session_id).toBe("sess-1");
		expect(frame.seq).toBe(1);
		expect(typeof frame.frame_id).toBe("string");
		expect(frame.payload.event_type).toBe("tool_execution_start");
		expect(frame.payload.event).toBe(EVENT_FIXTURES.tool_execution_start);
		expect(Object.keys(frame).sort()).toEqual(
			["frame_id", "payload", "protocol_version", "seq", "session_id", "type"].sort(),
		);
	});

	it("assigns monotonic per-session seq starting at 1 with unique frame ids", () => {
		const seq = new AgentWireFrameSequencer("sess-2");
		const frames = AGENT_WIRE_EVENT_TYPES.map(type => toAgentWireEventFrame(EVENT_FIXTURES[type], seq));
		expect(frames.map(f => f.seq)).toEqual(AGENT_WIRE_EVENT_TYPES.map((_, i) => i + 1));
		expect(seq.lastSeq).toBe(AGENT_WIRE_EVENT_TYPES.length);
		expect(new Set(frames.map(f => f.frame_id)).size).toBe(frames.length);
	});

	it("resolves the wire event-type for every registered variant", () => {
		for (const type of AGENT_WIRE_EVENT_TYPES) {
			expect(agentSessionEventType(EVENT_FIXTURES[type])).toBe(type);
		}
	});

	it("does not retain the removed Bridge* compatibility aliases", () => {
		expect("BridgeFrameSequencer" in envelope).toBe(false);
		expect("toBridgeEventFrame" in envelope).toBe(false);
		expect("toBridgeWorkflowGateFrame" in envelope).toBe(false);
	});

	it("omits duplicate assistantMessageEvent.partial on message_update wire payloads without mutating the source event", () => {
		const accumulated = {
			role: "assistant" as const,
			content: [{ type: "text" as const, text: "x".repeat(4096) }],
			api: "anthropic-messages" as const,
			provider: "anthropic" as const,
			model: "claude-sonnet-4-20250514",
			usage: {
				input: 10,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 30,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop" as const,
			timestamp: 1,
		};
		const variants = [
			{ type: "start" as const, partial: accumulated },
			{ type: "text_start" as const, contentIndex: 0, partial: accumulated },
			{ type: "text_delta" as const, contentIndex: 0, delta: "hello", partial: accumulated },
			{ type: "text_end" as const, contentIndex: 0, content: "hello", partial: accumulated },
			{ type: "thinking_start" as const, contentIndex: 0, partial: accumulated },
			{ type: "thinking_delta" as const, contentIndex: 0, delta: "hmm", partial: accumulated },
			{ type: "thinking_end" as const, contentIndex: 0, content: "hmm", partial: accumulated },
			{ type: "reasoning_summary_start" as const, contentIndex: 0, partial: accumulated },
			{ type: "reasoning_summary_delta" as const, contentIndex: 0, delta: "sum", partial: accumulated },
			{ type: "reasoning_summary_end" as const, contentIndex: 0, content: "sum", partial: accumulated },
			{ type: "toolcall_start" as const, contentIndex: 1, partial: accumulated },
			{ type: "toolcall_delta" as const, contentIndex: 1, delta: '{"a":1}', partial: accumulated },
			{
				type: "toolcall_end" as const,
				contentIndex: 1,
				toolCall: { type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "a.ts" } },
				partial: accumulated,
			},
			{
				type: "error" as const,
				reason: "error" as const,
				error: { ...accumulated, stopReason: "error" as const, errorMessage: "boom" },
				partial: accumulated,
			},
		];

		for (const assistantMessageEvent of variants) {
			const event: AgentSessionEvent = {
				type: "message_update",
				message: { ...accumulated },
				assistantMessageEvent,
			};
			const payload = toAgentWireEventPayload(event);
			expect(payload.event_type).toBe("message_update");
			const wireEvent = payload.event as Extract<AgentSessionEvent, { type: "message_update" }>;
			expect(wireEvent.message).toBe(event.message);
			expect("partial" in wireEvent.assistantMessageEvent).toBe(false);
			// Source event and nested assistantMessageEvent must not be mutated.
			expect("partial" in assistantMessageEvent).toBe(true);
			// All non-partial fields (including error.error / toolcall_end.toolCall) stay intact.
			const { partial: _dropped, ...expectedAssistantEvent } = assistantMessageEvent;
			expect(wireEvent.assistantMessageEvent).toEqual(
				expectedAssistantEvent as typeof wireEvent.assistantMessageEvent,
			);
			// ACP mapping parity holds across every variant.
			expect(mapAgentWireEventPayloadToAcpSessionUpdates(payload, "sess-partial")).toEqual(
				mapAgentSessionEventToAcpSessionUpdates(event, "sess-partial"),
			);
		}

		// Serialized text_delta frame drops the duplicate 4KB partial copy (~50% smaller).
		const deltaEvent: AgentSessionEvent = {
			type: "message_update",
			message: { ...accumulated },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "tail", partial: accumulated },
		};
		const rawBytes = JSON.stringify({ event_type: "message_update", event: deltaEvent }).length;
		const wireBytes = JSON.stringify(toAgentWireEventPayload(deltaEvent)).length;
		expect(wireBytes).toBeLessThan(rawBytes * 0.6);

		// done variants carry no partial and keep assistantMessageEvent.message intact by reference.
		const doneEvent: AgentSessionEvent = {
			type: "message_update",
			message: accumulated,
			assistantMessageEvent: { type: "done", reason: "stop", message: accumulated },
		};
		const donePayload = toAgentWireEventPayload(doneEvent);
		expect(donePayload.event).toBe(doneEvent);

		// Non-message_update events are returned by reference untouched.
		expect(toAgentWireEventPayload(EVENT_FIXTURES.tool_execution_start).event).toBe(
			EVENT_FIXTURES.tool_execution_start,
		);
	});
});
