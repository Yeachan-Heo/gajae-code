import type { AgentEvent } from "@gajae-code/agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@gajae-code/ai/core";
import type { AgentProgress, SubagentLifecyclePayload, SubagentProgressPayload } from "../task";
import { TASK_SUBAGENT_EVENT_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "../task";
import type { EventBus } from "../utils/event-bus";

export interface ObservableSession {
	id: string;
	kind: "main" | "subagent";
	label: string;
	agent?: string;
	description?: string;
	status: "active" | "paused" | "completed" | "failed" | "aborted";
	sessionFile?: string;
	/** Registration sequence; stable ordering for observer navigation (main is always first). */
	order: number;
	lastUpdate: number;
	/** Latest progress snapshot from the subagent executor */
	progress?: AgentProgress;
	/** One in-flight assistant slot; persistence owns completed messages and their entry ids. */
	liveMessage?: AssistantMessage;
	liveTools?: Map<string, { call: ToolCall; result?: ToolResultMessage }>;
}

const STATUS_MAP: Record<string, ObservableSession["status"]> = {
	started: "active",
	completed: "completed",
	failed: "failed",
	aborted: "aborted",
	paused: "paused",
};

export class SessionObserverRegistry {
	#sessions = new Map<string, ObservableSession>();
	#nextOrder = 0;
	#listeners = new Set<() => void>();
	#eventBusUnsubscribers: Array<() => void> = [];

	/** Add a change listener. Returns unsubscribe function. */
	onChange(cb: () => void): () => void {
		this.#listeners.add(cb);
		return () => this.#listeners.delete(cb);
	}

	#notifyListeners(): void {
		for (const cb of this.#listeners) cb();
	}

	setMainSession(sessionFile?: string): void {
		const existing = this.#sessions.get("main");
		this.#sessions.set("main", {
			id: "main",
			kind: "main",
			label: "Main Session",
			status: "active",
			sessionFile: sessionFile ?? existing?.sessionFile,
			order: existing?.order ?? this.#nextOrder++,
			lastUpdate: Date.now(),
		});
		this.#notifyListeners();
	}

	/**
	 * Sessions in stable registration order with main first, so observer position
	 * and navigation stay fixed while sessions stream updates. Callers that need
	 * recency rank (for example auto-selecting the latest active child) must sort
	 * by `lastUpdate` themselves.
	 */
	getSessions(): ObservableSession[] {
		const sessions = [...this.#sessions.values()];
		sessions.sort((a, b) => {
			if (a.kind === "main") return -1;
			if (b.kind === "main") return 1;
			return a.order - b.order;
		});
		return sessions;
	}

	getActiveSubagentCount(): number {
		let count = 0;
		for (const s of this.#sessions.values()) {
			if (s.kind === "subagent" && s.status === "active") count++;
		}
		return count;
	}

	/** Clear all tracked sessions (e.g. on session switch). Keeps EventBus subscriptions and listeners. */
	resetSessions(): void {
		this.#sessions.clear();
		this.#nextOrder = 0;
		this.#notifyListeners();
	}

	dispose(): void {
		for (const unsub of this.#eventBusUnsubscribers) unsub();
		this.#eventBusUnsubscribers = [];
		this.#sessions.clear();
		this.#nextOrder = 0;
		this.#listeners.clear();
	}

	subscribeToEventBus(eventBus: EventBus): void {
		// Dispose previous EventBus subscriptions if called again
		for (const unsub of this.#eventBusUnsubscribers) unsub();
		this.#eventBusUnsubscribers = [];

		this.#eventBusUnsubscribers.push(
			eventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				const { id, event } = data as { id?: string; event: AgentEvent };
				const session = id ? this.#sessions.get(id) : undefined;
				if (session?.status !== "active") return;
				if (projectLiveEvent(session, event)) this.#notifyListeners();
			}),
		);

		this.#eventBusUnsubscribers.push(
			eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
				const payload = data as SubagentLifecyclePayload;
				const status = STATUS_MAP[payload.status];
				if (!status) return;

				const existing = this.#sessions.get(payload.id);
				if (existing) {
					existing.status = status;
					if (status !== "active") {
						existing.liveMessage = undefined;
						existing.liveTools?.clear();
					}
					existing.lastUpdate = Date.now();
					if (payload.description) existing.description = payload.description;
					if (payload.sessionFile) existing.sessionFile = payload.sessionFile;
				} else {
					this.#sessions.set(payload.id, {
						id: payload.id,
						kind: "subagent",
						label: payload.description ?? `Subagent #${payload.index}`,
						agent: payload.agent,
						description: payload.description,
						status,
						sessionFile: payload.sessionFile,
						order: this.#nextOrder++,
						lastUpdate: Date.now(),
					});
				}
				this.#notifyListeners();
			}),
		);

		this.#eventBusUnsubscribers.push(
			eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
				const payload = data as SubagentProgressPayload;
				const progress = payload.progress;
				const id = progress.id;
				const existing = this.#sessions.get(id);

				if (existing) {
					existing.lastUpdate = Date.now();
					existing.progress = progress;
					if (progress.description) existing.description = progress.description;
					if (payload.sessionFile) existing.sessionFile = payload.sessionFile;
				} else {
					this.#sessions.set(id, {
						id,
						kind: "subagent",
						label: progress.description ?? `Subagent #${payload.index}`,
						agent: payload.agent,
						description: progress.description,
						status: "active",
						sessionFile: payload.sessionFile,
						order: this.#nextOrder++,
						lastUpdate: Date.now(),
						progress,
					});
				}
				this.#notifyListeners();
			}),
		);
	}
}

export function projectLiveEvent(
	session: Pick<ObservableSession, "liveMessage" | "liveTools">,
	event: AgentEvent,
): boolean {
	if ((event.type === "message_start" || event.type === "message_update") && event.message.role === "assistant") {
		session.liveMessage = event.message;
	} else if (event.type === "message_end") {
		if (event.message.role === "assistant") session.liveMessage = undefined;
		if (event.message.role === "toolResult") session.liveTools?.delete(event.message.toolCallId);
	} else if (event.type === "agent_end") {
		session.liveMessage = undefined;
		session.liveTools?.clear();
	} else if (event.type === "tool_execution_start" || event.type === "tool_execution_update") {
		session.liveTools ??= new Map();
		const tools = session.liveTools;
		const tool: { call: ToolCall; result?: ToolResultMessage } = tools.get(event.toolCallId) ?? {
			call: {
				type: "toolCall" as const,
				id: event.toolCallId,
				name: event.toolName,
				arguments: event.args,
			},
		};
		if (event.type === "tool_execution_update") {
			const result = event.partialResult as Pick<ToolResultMessage, "content" | "details"> | undefined;
			if (Array.isArray(result?.content))
				tool.result = {
					role: "toolResult",
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					content: result.content,
					details: result.details,
					isError: false,
					timestamp: 0,
				};
		}
		tools.set(event.toolCallId, tool);
	} else if (event.type === "tool_execution_end") session.liveTools?.delete(event.toolCallId);
	else return false;
	return true;
}
