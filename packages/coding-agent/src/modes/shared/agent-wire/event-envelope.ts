/**
 * Serialize `AgentSessionEvent`s into versioned agent-wire frames.
 *
 * The mapping is intentionally exhaustive: `agentSessionEventType` switches over
 * every variant of the event union and calls `assertNever` in the default arm,
 * so a newly added event variant fails to compile until it is handled here.
 *
 * The canonical sequencer + frame builders live here under `AgentWire*` names;
 * this is the only event-frame surface (the historical `Bridge*` aliases were removed).
 */
import { randomUUID } from "node:crypto";
import type { AgentSessionEvent } from "../../../session/agent-session";
import {
	AGENT_WIRE_PROTOCOL_VERSION,
	type AgentWireCompactAssistantMessageEvent,
	type AgentWireCompactEventFrame,
	type AgentWireCompactMessageUpdatePayload,
	type AgentWireEventFrame,
	type AgentWireEventPayload,
	type AgentWireEventType,
	type AgentWireFrameEnvelope,
	type AgentWireFrameType,
	type AgentWireNonMessageUpdateEventPayload,
	type AgentWireTurnStreamCompactAssistantMessageEvent,
	type AgentWireTurnStreamCompactEventPayload,
	type AgentWireTurnStreamCompactMessageShell,
} from "./event-contract";

export const AGENT_WIRE_COMPACT_MESSAGE_UPDATE_CHECKPOINT_INTERVAL = 32;

function recordObject(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function messageIdOf(message: unknown): string | null {
	const id = recordObject(message)?.id;
	return typeof id === "string" ? id : null;
}

function contentIndexOf(assistantMessageEvent: unknown): number | null {
	const contentIndex = recordObject(assistantMessageEvent)?.contentIndex;
	return typeof contentIndex === "number" && Number.isInteger(contentIndex) ? contentIndex : null;
}

function snapshotMessage<T>(message: T): T {
	return structuredClone(message);
}

function assertNever(value: never): never {
	throw new Error(`Unhandled AgentSessionEvent variant: ${JSON.stringify(value)}`);
}

/**
 * Resolve the stable wire event-type for an `AgentSessionEvent`.
 *
 * Exhaustive over the union; adding a variant without a case is a type error.
 */
export function agentSessionEventType(event: AgentSessionEvent): AgentWireEventType {
	switch (event.type) {
		case "agent_start":
		case "agent_failed":
		case "agent_end":
		case "turn_start":
		case "turn_end":
		case "message_start":
		case "message_update":
		case "message_end":
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_execution_end":
		case "auto_compaction_start":
		case "auto_compaction_end":
		case "auto_retry_start":
		case "auto_retry_end":
		case "ttsr_triggered":
		case "todo_reminder":
		case "todo_auto_clear":
		case "irc_message":
		case "subagent_steer_message":
		case "notice":
		case "model_fallback_switched":
		case "thinking_level_changed":
		case "goal_updated":
			return event.type;
		default:
			return assertNever(event);
	}
}

/**
 * Per-session monotonic frame builder. One instance per active session; `seq`
 * starts at 1 and increments per frame so clients can order and resume.
 */
export class AgentWireFrameSequencer {
	readonly #sessionId: string;
	#seq = 0;

	constructor(sessionId: string) {
		this.#sessionId = sessionId;
	}

	/** The session id stamped onto every frame this sequencer produces. */
	get sessionId(): string {
		return this.#sessionId;
	}

	/** The seq assigned to the most recently produced frame (0 before any). */
	get lastSeq(): number {
		return this.#seq;
	}

	/** Build the next envelope of the given type with a fresh seq + frame id. */
	next<TType extends AgentWireFrameType, TPayload>(
		type: TType,
		payload: TPayload,
		correlationId?: string,
	): AgentWireFrameEnvelope<TType, TPayload> {
		this.#seq += 1;
		const frame: AgentWireFrameEnvelope<TType, TPayload> = {
			protocol_version: AGENT_WIRE_PROTOCOL_VERSION,
			session_id: this.#sessionId,
			seq: this.#seq,
			frame_id: randomUUID(),
			type,
			payload,
		};
		if (correlationId !== undefined) {
			frame.correlation_id = correlationId;
		}
		return frame;
	}
}

/** Serialize a single `AgentSessionEvent` into a canonical `event` wire frame. */
export function toAgentWireEventFrame(
	event: AgentSessionEvent,
	sequencer: AgentWireFrameSequencer,
): AgentWireEventFrame {
	return sequencer.next("event", {
		event_type: agentSessionEventType(event),
		event,
	});
}

/** Build the rich event payload (renderer-facing) for an `AgentSessionEvent`. */
export function toAgentWireEventPayload(event: AgentSessionEvent): AgentWireEventPayload {
	return { event_type: agentSessionEventType(event), event };
}

function compactMessageShell(
	message: Extract<AgentSessionEvent, { type: "message_update" }>["message"],
): AgentWireTurnStreamCompactMessageShell | null | undefined {
	const record = recordObject(message);
	if (!record) return message === null ? null : undefined;
	const shell: AgentWireTurnStreamCompactMessageShell = { content: [] };
	if ("role" in record) shell.role = record.role;
	if (typeof record.id === "string") shell.id = record.id;
	if (typeof record.messageId === "string") shell.messageId = record.messageId;
	if (typeof record.timestamp === "number") shell.timestamp = record.timestamp;
	return shell;
}

function compactAssistantMessageEvent(
	assistantMessageEvent: Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"],
): AgentWireTurnStreamCompactAssistantMessageEvent {
	const record = recordObject(assistantMessageEvent);
	if (!record || !Object.hasOwn(record, "partial")) return assistantMessageEvent;
	const { partial: _partial, ...withoutPartial } = record;
	return withoutPartial as AgentWireTurnStreamCompactAssistantMessageEvent;
}

/**
 * Build a compact streaming event payload for opt-in `turn_stream_compact_v1` connections.
 *
 * Only `message_update` changes shape: `event.message` becomes a minimal shell
 * (`{ content: [], role?, id?, messageId?, timestamp? }`) and duplicate
 * `assistantMessageEvent.partial` snapshots are omitted. Terminal `done.message`,
 * `error.error`, `reasoning_summary_end.content`, and all other events (including
 * `message_end` and `tool_execution_*`) remain intact without mutating the source event.
 */
export function toCompactTurnStreamEventPayload(event: AgentSessionEvent): AgentWireTurnStreamCompactEventPayload {
	if (event.type !== "message_update") {
		return {
			event_type: agentSessionEventType(event) as Exclude<AgentWireEventType, "message_update">,
			event,
		} satisfies AgentWireNonMessageUpdateEventPayload;
	}
	return {
		event_type: "message_update",
		event: {
			type: "message_update",
			message: compactMessageShell(event.message),
			assistantMessageEvent: compactAssistantMessageEvent(event.assistantMessageEvent),
		},
	};
}
export function sanitizeAssistantMessageEventForCompact(
	assistantMessageEvent: Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"],
): AgentWireCompactAssistantMessageEvent {
	const {
		partial: _partial,
		message: _message,
		error: _error,
		...deltaOnly
	} = assistantMessageEvent as Record<string, unknown>;
	return deltaOnly as AgentWireCompactAssistantMessageEvent;
}

export interface AgentWireCompactMessageUpdateOptions {
	checkpointInterval?: number;
}

/**
 * Stateful compact event serializer for opt-in wire clients (e.g. the SDK).
 *
 * Only `message_update` changes shape: it carries the immutable provider delta
 * plus message/content identifiers, with periodic full-message checkpoints that
 * are cloned synchronously before the caller returns to the event loop. All other
 * event variants remain canonical full event frames so downstream consumers and
 * terminal `message_end` reconstruction are unchanged.
 */
export class AgentWireCompactEventEncoder {
	readonly #sequencer: AgentWireFrameSequencer;
	readonly #checkpointInterval: number;
	#messageUpdateCount = 0;

	constructor(sequencer: AgentWireFrameSequencer, options: AgentWireCompactMessageUpdateOptions = {}) {
		this.#sequencer = sequencer;
		this.#checkpointInterval = options.checkpointInterval ?? AGENT_WIRE_COMPACT_MESSAGE_UPDATE_CHECKPOINT_INTERVAL;
	}

	frame(event: AgentSessionEvent): AgentWireCompactEventFrame {
		if (event.type !== "message_update") return toAgentWireEventFrame(event, this.#sequencer);
		this.#messageUpdateCount += 1;
		const payload: AgentWireCompactMessageUpdatePayload = {
			event_type: "message_update",
			compact: true,
			message_id: messageIdOf(event.message),
			content_index: contentIndexOf(event.assistantMessageEvent),
			assistantMessageEvent: sanitizeAssistantMessageEventForCompact(event.assistantMessageEvent),
		};
		if (this.#checkpointInterval > 0 && this.#messageUpdateCount % this.#checkpointInterval === 0) {
			payload.checkpoint_message = snapshotMessage(event.message);
			payload.checkpoint_reason = "periodic";
		}
		return this.#sequencer.next("event", payload);
	}
}

export function toAgentWireCompactEventFrame(
	event: AgentSessionEvent,
	encoder: AgentWireCompactEventEncoder,
): AgentWireCompactEventFrame {
	return encoder.frame(event);
}

/**
 * Serialize a `workflow_gate` event into a sequenced wire frame (#321). The
 * gate_id is stamped as the correlation id so the answer (posted to the
 * ui-responses endpoint) can be matched, and the monotonic `seq` gives replay
 * while `frame_id` + gate_id give idempotency.
 */
export function toAgentWireWorkflowGateFrame(
	gate: import("./workflow-gate-types").WorkflowGate,
	sequencer: AgentWireFrameSequencer,
): AgentWireFrameEnvelope<"workflow_gate", import("./workflow-gate-types").WorkflowGate> {
	return sequencer.next("workflow_gate", gate, gate.gate_id);
}
