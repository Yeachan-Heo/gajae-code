import type {
	SessionNotification,
	SessionUpdate,
	ToolCall,
	ToolCallContent,
	ToolCallLocation,
	ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import { sanitizeText } from "@gajae-code/utils";
import type { AgentSessionEvent } from "../../session/agent-session";

export type { AgentSessionEvent };

import { boundAcpFinalText } from "../../sdk/acp/final-text";
import { resolveToCwd } from "../../tools/path-utils";
import type { TodoStatus } from "../../tools/todo-write";
import { formatAttachCommand } from "../attach-command";
import type {
	AgentWireMappableEventPayload,
	AgentWireTurnStreamCompactMessageUpdateEvent,
} from "../shared/agent-wire/event-contract";

interface MessageProgress {
	textEmitted: boolean;
	thoughtEmitted: boolean;
}

interface AcpEventMapperOptions {
	getMessageId?: (message: unknown) => string | undefined;
	getMessageProgress?: (message: unknown) => MessageProgress | undefined;
	getToolArgs?: (toolCallId: string) => unknown;
	/**
	 * Session cwd. Tool call locations sent to ACP clients must be absolute
	 * (the editor host needs them to open or focus files). When provided,
	 * the mapper resolves raw `path`/`file`/etc. args against this cwd
	 * before emitting `ToolCallLocation` entries.
	 */
	cwd?: string;
	/** ACP host's explicit agent directory so advertised attach commands target the same broker. */
	agentDir?: string;
	/** Phase to expose after compaction ends. Prompt-bound compaction resumes responding; idle maintenance returns idle. */
	compactionEndPhase?: "responding" | "idle";
}

interface ContentArrayContainer {
	content?: unknown;
}

interface DetailsContainer {
	details?: unknown;
}

interface TypedValue {
	type?: unknown;
}

interface TextLikeContent extends TypedValue {
	text?: unknown;
}

interface TerminalIdContainer {
	terminalId?: unknown;
}

interface BinaryLikeContent extends TypedValue {
	data?: unknown;
	mimeType?: unknown;
}

interface PathContainer {
	path?: unknown;
}

interface OldPathContainer {
	oldPath?: unknown;
}

interface NewPathContainer {
	newPath?: unknown;
}

interface CommandContainer {
	command?: unknown;
}

interface PatternContainer {
	pattern?: unknown;
}

interface QueryContainer {
	query?: unknown;
}

interface ErrorMessageContainer {
	errorMessage?: unknown;
}

interface MessageContainer {
	message?: unknown;
}

interface ResourceLinkLikeContent extends TypedValue {
	uri?: unknown;
	name?: unknown;
	title?: unknown;
	description?: unknown;
	mimeType?: unknown;
	size?: unknown;
}

interface BlobResourceLike {
	uri?: unknown;
	blob?: unknown;
	mimeType?: unknown;
}

interface TextResourceLike {
	uri?: unknown;
	text?: unknown;
	mimeType?: unknown;
}

interface EmbeddedResourceLikeContent extends TypedValue {
	resource?: unknown;
}

interface TextMessageLike {
	role?: unknown;
}

const ACP_TEXT_LIMIT = 4_000;

export function mapToolKind(toolName: string): ToolKind {
	switch (toolName) {
		case "read":
			return "read";
		case "write":
		case "edit":
			return "edit";
		case "delete":
			return "delete";
		case "move":
			return "move";
		case "bash":
		case "shell":
		case "exec":
		case "eval":
			return "execute";
		case "search":
		case "find":
		case "ast_grep":
			return "search";
		case "web_search":
			return "fetch";
		case "todo_write":
			return "think";
		default:
			return "other";
	}
}

export function mapAgentWireEventPayloadToAcpSessionUpdates(
	payload: AgentWireMappableEventPayload,
	sessionId: string,
	options: AcpEventMapperOptions = {},
): SessionNotification[] {
	if (payload.event.type === "message_update") {
		return mapAssistantMessageUpdate(payload.event, sessionId, options);
	}
	return mapAgentSessionEventToAcpSessionUpdates(payload.event, sessionId, options);
}

export function mapAgentSessionEventToAcpSessionUpdates(
	event: AgentSessionEvent,
	sessionId: string,
	options: AcpEventMapperOptions = {},
): SessionNotification[] {
	switch (event.type) {
		case "message_update":
			return mapAssistantMessageUpdate(event, sessionId, options);
		case "message_end":
			return mapAssistantMessageEnd(event, sessionId, options);
		case "tool_execution_start": {
			const update = buildToolCallStartUpdate({
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				intent: event.intent,
				cwd: options.cwd,
			});
			const subsession = subsessionToolMeta(sessionId, event.toolName, event.args, undefined, options.agentDir);
			if (subsession) return [toSessionNotification(sessionId, withSubsessionMeta(update, subsession))];
			return [toSessionNotification(sessionId, update)];
		}
		case "tool_execution_update": {
			const content = mergeToolUpdateContent(
				buildToolStartContent(event.toolName, event.args),
				extractToolCallContent(event.partialResult),
			);
			const update: SessionUpdate = {
				sessionUpdate: "tool_call_update",
				toolCallId: event.toolCallId,
				status: "in_progress",
				rawOutput: event.partialResult,
			};
			if (content.length > 0) {
				update.content = content;
			}
			const locations = extractToolLocations(event.args, options.cwd);
			if (locations.length > 0) {
				update.locations = locations;
			}
			const subsession = subsessionToolMeta(
				sessionId,
				event.toolName,
				event.args,
				event.partialResult,
				options.agentDir,
			);
			return [toSessionNotification(sessionId, subsession ? withSubsessionMeta(update, subsession) : update)];
		}
		case "tool_execution_end": {
			const args = getToolExecutionEndArgs(event, options);
			const resultContent = [
				...extractDiffToolCallContent(event.result, options.cwd),
				...extractToolCallContent(event.result),
			];
			const content = mergeToolUpdateContent(buildToolStartContent(event.toolName, args), resultContent);
			const update: SessionUpdate = {
				sessionUpdate: "tool_call_update",
				toolCallId: event.toolCallId,
				status: event.isError ? "failed" : "completed",
				rawOutput: event.result,
			};
			if (event.isError) {
				// Failure is carried by `status`; `kind` stays the tool's real category so
				// clients keep the icon/treatment established by the initial `tool_call`.
				update.title = `Failed: ${buildToolTitle(event.toolName, args, undefined)}`;
			}
			if (content.length > 0) {
				update.content = content;
			}
			const locations = mergeToolLocations(
				extractToolLocations(args, options.cwd),
				extractToolLocationsFromResult(event.result, options.cwd),
			);
			if (locations.length > 0) {
				update.locations = locations;
			}
			const subsession = subsessionToolMeta(sessionId, event.toolName, args, event.result, options.agentDir);
			const notifications = [
				toSessionNotification(sessionId, subsession ? withSubsessionMeta(update, subsession) : update),
			];
			const planUpdate = mapTodoWriteResultToPlanUpdate(event);
			if (planUpdate) {
				notifications.push(toSessionNotification(sessionId, planUpdate));
			}
			return notifications;
		}
		case "todo_reminder": {
			const entries = event.todos.map(todo => ({
				content: todo.content,
				priority: "medium" as const,
				status: mapTodoStatus(todo.status),
				_meta: { gjcTodoStatus: todo.status },
			}));
			return [toSessionNotification(sessionId, { sessionUpdate: "plan", entries })];
		}
		case "todo_auto_clear":
			return [toSessionNotification(sessionId, { sessionUpdate: "plan", entries: [] })];
		case "model_fallback_switched":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcModelFallbackSwitched: true,
						gjcModelFallbackEventId: event.eventId,
						gjcModelFallbackFrom: event.from,
						gjcModelFallbackTo: event.to,
						gjcModelFallbackReason: event.reason,
						gjcModelFallbackRole: event.role,
						gjcModelFallbackScope: event.scope,
						gjcModelFallbackActiveIndex: event.activeIndex,
						gjcModelFallbackChainLength: event.chainLength,
						gjcModelFallbackAttemptsUsed: event.attemptsUsed,
					},
				}),
			];
		// These event types are intentionally not represented as ACP session updates.
		case "agent_start":
		case "agent_end":
		case "turn_start":
		case "turn_end":
		case "message_start":
			return [];
		case "agent_failed":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcPhase: "error",
						running: true,
						gjcRunning: true,
						gjcAgentFailed: true,
						// Bounded sanitized diagnostic so ACP consumers can identify
						// the documented failure cause (exact-head review P2). The
						// payload is the runtime's {code,message} classifier — never
						// raw provider detail.
						gjcAgentFailedCode: event.error.code,
						gjcAgentFailedMessage: event.error.message,
						gjcAgentFailedScope: event.scope,
					},
				}),
			];
		case "auto_compaction_start":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcPhase: "compacting",
						gjcCompactionState: "start",
						gjcCompactionTrigger: event.reason,
						gjcCompactionAction: event.action,
						running: true,
						gjcRunning: true,
					},
				}),
			];
		case "auto_compaction_end": {
			const phase = options.compactionEndPhase ?? "responding";
			const running = phase !== "idle";
			const meta: Record<string, unknown> = {
				gjcPhase: phase,
				gjcCompactionState: "end",
				gjcCompactionAction: event.action,
				gjcCompactionAborted: event.aborted,
				gjcCompactionWillRetry: event.willRetry,
				running,
				gjcRunning: running,
			};
			if (event.skipped !== undefined) {
				meta.gjcCompactionSkipped = event.skipped;
			}
			if (event.errorMessage !== undefined) {
				meta.gjcCompactionErrorMessage = event.errorMessage;
			}
			if (event.continuationSkipReason !== undefined) {
				meta.gjcCompactionContinuationSkipReason = event.continuationSkipReason;
			}
			return [toSessionNotification(sessionId, { sessionUpdate: "session_info_update", _meta: meta })];
		}
		case "auto_retry_start":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcPhase: "retrying",
						gjcRetryState: "waiting",
						gjcRetryAttempt: event.attempt,
						gjcRetryMaxAttempts: event.maxAttempts,
						gjcRetryDelayMs: event.delayMs,
						gjcRetryErrorMessage: event.errorMessage,
						gjcRetryUnbounded: event.unbounded ?? false,
						running: true,
						gjcRunning: true,
					},
				}),
			];
		case "auto_retry_end":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcPhase: event.success ? "responding" : "retry_failed",
						gjcRetryState: event.success ? "succeeded" : "failed",
						gjcRetryAttempt: event.attempt,
						...(event.finalError ? { gjcRetryFinalError: event.finalError } : {}),
						running: true,
						gjcRunning: true,
					},
				}),
			];
		case "ttsr_triggered":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcTtsrTriggered: true,
						gjcTtsrRuleCount: event.rules.length,
					},
				}),
			];
		case "irc_message":
		case "subagent_steer_message":
			return [];
		case "notice":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "agent_thought_chunk",
					content: {
						type: "text",
						text: `[${event.level}${event.source ? `:${event.source}` : ""}] ${event.message}\n`,
					},
				}),
			];
		case "thinking_level_changed":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: { gjcThinkingLevel: event.thinkingLevel ?? "off" },
				}),
			];
		case "model_changed":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: { gjcModel: event.model ?? "unset" },
				}),
			];
		case "goal_updated":
			return [
				toSessionNotification(sessionId, {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcGoalActive: event.goal !== null,
						...(event.goal
							? {
									gjcGoalId: event.goal.id,
									gjcGoalStatus: event.goal.status,
									gjcGoalObjective: event.goal.objective,
								}
							: {}),
						...(event.state ? { gjcGoalModeState: event.state } : {}),
					},
				}),
			];
		default:
			return assertNeverAcp(event);
	}
}

function assertNeverAcp(event: never): SessionNotification[] {
	void (event as AgentSessionEvent);
	return [];
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function safeSubsessionString(value: unknown, limit = 256): string | undefined {
	if (typeof value !== "string") return undefined;
	const sanitized = sanitizeText(value).trim();
	if (!sanitized) return undefined;
	return sanitized.length > limit ? sanitized.slice(0, limit) : sanitized;
}

function subsessionTargetRecord(record: Record<string, unknown>, agentDir?: string): Record<string, unknown> {
	const childSessionId = safeSubsessionString(record.sessionId);
	const handle = safeSubsessionString(record.handle);
	const label = safeSubsessionString(record.label);
	const hostState = safeSubsessionString(record.hostState, 64);
	return {
		...(handle ? { handle } : {}),
		...(childSessionId ? { childSessionId } : {}),
		...(childSessionId && hostState === "open" && agentDir
			? { attachCommand: formatAttachCommand(childSessionId, agentDir) }
			: {}),
		...(label ? { label } : {}),
		...(hostState ? { hostState } : {}),
	};
}

function subsessionToolMeta(
	parentSessionId: string,
	toolName: string,
	args: unknown,
	result: unknown,
	agentDir?: string,
): Record<string, unknown> | undefined {
	if (toolName !== "subsession") return undefined;
	const input = asPlainRecord(args);
	const resultRecord = asPlainRecord(result);
	const output = asPlainRecord(resultRecord?.details) ?? resultRecord;
	const action = safeSubsessionString(output?.action, 32) ?? safeSubsessionString(input?.action, 32);
	const meta: Record<string, unknown> = { parentSessionId };
	if (action) meta.action = action;
	const target = output ? subsessionTargetRecord(output, agentDir) : {};
	Object.assign(meta, target);
	if (!meta.handle) {
		const handle = safeSubsessionString(input?.handle) ?? safeSubsessionString(output?.handle);
		if (handle) meta.handle = handle;
	}
	const children = Array.isArray(output?.children) ? output.children : undefined;
	if (children) {
		const boundedChildren = children
			.slice(0, 100)
			.map(asPlainRecord)
			.filter((child): child is Record<string, unknown> => child !== undefined)
			.map(child => subsessionTargetRecord(child, agentDir))
			.filter(child => Object.keys(child).length > 0);
		if (boundedChildren.length > 0) meta.children = boundedChildren;
	}
	const error = asPlainRecord(output?.error);
	if (error) {
		const code = safeSubsessionString(error.code, 64);
		if (code) meta.errorCode = code;
	}
	return Object.keys(meta).length > 1 ? meta : undefined;
}

function withSubsessionMeta(update: SessionUpdate, subsession: Record<string, unknown>): SessionUpdate {
	const existing = (update as SessionUpdate & { _meta?: Record<string, unknown> })._meta;
	return { ...update, _meta: { ...(existing ?? {}), gjcSubsession: subsession } };
}

function mapAssistantMessageUpdate(
	event: Extract<AgentSessionEvent, { type: "message_update" }> | AgentWireTurnStreamCompactMessageUpdateEvent,
	sessionId: string,
	options: AcpEventMapperOptions,
): SessionNotification[] {
	if (!isAssistantMessage(event.message)) {
		return [];
	}

	let sessionUpdate: "agent_message_chunk" | "agent_thought_chunk";
	let text: string;
	const progress = options.getMessageProgress?.(event.message);
	switch (event.assistantMessageEvent.type) {
		case "text_delta":
			sessionUpdate = "agent_message_chunk";
			text = event.assistantMessageEvent.delta;
			if (text.length > 0 && progress) {
				progress.textEmitted = true;
			}
			break;
		// Providers that stream summarized reasoning (Anthropic summarized thinking,
		// OpenAI Responses and Codex reasoning summaries) emit it as
		// `reasoning_summary_delta` instead of `thinking_delta`.
		case "thinking_delta":
		case "reasoning_summary_delta":
			sessionUpdate = "agent_thought_chunk";
			text = event.assistantMessageEvent.delta;
			if (text.length > 0 && progress) {
				progress.thoughtEmitted = true;
			}
			break;
		// A summary that only arrives at its end (no deltas) would otherwise never reach the client.
		case "reasoning_summary_end": {
			if (!progress || progress.thoughtEmitted) {
				return [];
			}
			const summary = event.assistantMessageEvent.content;
			if (typeof summary !== "string" || summary.trim().length === 0) {
				return [];
			}
			sessionUpdate = "agent_thought_chunk";
			text = summary;
			progress.thoughtEmitted = true;
			break;
		}
		case "done":
			if (progress?.textEmitted) {
				return [];
			}
			sessionUpdate = "agent_message_chunk";
			text = extractAssistantMessageText(event.assistantMessageEvent.message);
			if (text.length > 0 && progress) {
				progress.textEmitted = true;
			}
			break;
		case "error":
			sessionUpdate = "agent_message_chunk";
			text = event.assistantMessageEvent.error.errorMessage ?? "Unknown error";
			break;
		default:
			return [];
	}
	if (text.length === 0) {
		return [];
	}

	const messageId = options.getMessageId?.(event.message);
	return [
		toSessionNotification(sessionId, {
			sessionUpdate,
			content: { type: "text", text },
			messageId,
		}),
	];
}

function mapAssistantMessageEnd(
	event: Extract<AgentSessionEvent, { type: "message_end" }>,
	sessionId: string,
	options: AcpEventMapperOptions,
): SessionNotification[] {
	if (!isAssistantMessage(event.message)) {
		return [];
	}
	const progress = options.getMessageProgress?.(event.message);
	if (!progress || progress.textEmitted) {
		return [];
	}
	const text = extractAssistantMessageText(event.message);
	if (text.length === 0) {
		return [];
	}
	progress.textEmitted = true;
	const messageId = options.getMessageId?.(event.message);
	return [
		toSessionNotification(sessionId, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
			messageId,
		}),
	];
}

function toSessionNotification(sessionId: string, update: SessionUpdate): SessionNotification {
	return { sessionId, update };
}

/**
 * ACP's `PlanEntryStatus` has only three members, so an `abandoned` todo has to be projected as
 * one of them and `completed` is the one that stops a client's plan UI from showing a dropped task
 * as outstanding work. That projection is lossy, so every plan entry also carries the internal
 * status as `_meta.gjcTodoStatus` for readers that need the truth rather than the rendering
 * (issue #5669).
 */
const todoStatusMap: Record<TodoStatus, "pending" | "in_progress" | "completed"> = {
	pending: "pending",
	in_progress: "in_progress",
	completed: "completed",
	abandoned: "completed",
};

function mapTodoStatus(status: TodoStatus): "pending" | "in_progress" | "completed" {
	return todoStatusMap[status];
}

function mapTodoWriteResultToPlanUpdate(
	event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>,
): SessionUpdate | undefined {
	if (event.toolName !== "todo_write" || event.isError) {
		return undefined;
	}
	const phases = extractTodoWritePhases(event.result);
	if (!Array.isArray(phases)) {
		return undefined;
	}
	return {
		sessionUpdate: "plan",
		entries: extractTodoEntries(phases).map(todo => ({
			content: todo.content,
			priority: "medium" as const,
			status: mapTodoStatus(todo.status),
			_meta: { gjcTodoStatus: todo.status },
		})),
	};
}

function extractTodoWritePhases(result: unknown): unknown {
	if (typeof result !== "object" || result === null || !("details" in result)) {
		return undefined;
	}
	const details = (result as { details?: unknown }).details;
	if (typeof details !== "object" || details === null || !("phases" in details)) {
		return undefined;
	}
	return (details as { phases?: unknown }).phases;
}

function extractTodoEntries(phases: unknown[]): Array<{ content: string; status: TodoStatus }> {
	const entries: Array<{ content: string; status: TodoStatus }> = [];
	for (const phase of phases) {
		if (typeof phase !== "object" || phase === null || !("tasks" in phase)) {
			continue;
		}
		const tasks = (phase as { tasks?: unknown }).tasks;
		if (!Array.isArray(tasks)) {
			continue;
		}
		for (const task of tasks) {
			if (typeof task !== "object" || task === null || !("content" in task)) {
				continue;
			}
			const content = (task as { content?: unknown }).content;
			if (typeof content !== "string" || content.length === 0) {
				continue;
			}
			const status = (task as { status?: TodoStatus }).status;
			entries.push({ content, status: isTodoStatus(status) ? status : "pending" });
		}
	}
	return entries;
}

function isTodoStatus(status: unknown): status is TodoStatus {
	return status === "pending" || status === "in_progress" || status === "completed" || status === "abandoned";
}

/** Shallow copies stay recursive. Deeper rawInput values use one iterative pass. */
const CLIENT_VALUE_MAX_DEPTH = 64;

function isClientContainer(value: object): boolean {
	if (Array.isArray(value)) return true;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Strip terminal controls from tool-argument text copied into a session update. */
function sanitizeClientValue(value: unknown): unknown {
	return sanitizeClientValueWalk(value, new WeakMap(), 0);
}

function sanitizeClientValueWalk(value: unknown, seen: WeakMap<object, unknown>, depth: number): unknown {
	if (typeof value === "string") {
		const clean = sanitizeText(value);
		return clean === value ? value : clean;
	}
	if (typeof value !== "object" || value === null) return value;
	if (depth >= CLIENT_VALUE_MAX_DEPTH) return sanitizeClientTail(value, seen);
	const existing = seen.get(value);
	if (existing !== undefined) return existing;
	if (Array.isArray(value)) {
		const next: unknown[] = [];
		seen.set(value, next);
		let changed = false;
		for (const item of value) {
			const clean = sanitizeClientValueWalk(item, seen, depth + 1);
			if (clean !== item) changed = true;
			next.push(clean);
		}
		if (!changed) seen.set(value, value);
		return changed ? next : value;
	}
	if (!isClientContainer(value)) return value;
	const next = Object.create(Object.getPrototypeOf(value)) as Record<string, unknown>;
	seen.set(value, next);
	let changed = false;
	for (const key of Object.keys(value)) {
		const current = (value as Record<string, unknown>)[key];
		const clean = sanitizeClientValueWalk(current, seen, depth + 1);
		if (clean !== current) changed = true;
		Object.defineProperty(next, key, { value: clean, enumerable: true, writable: true, configurable: true });
	}
	if (!changed) seen.set(value, value);
	return changed ? next : value;
}

type ClientTailFrame = {
	source: object;
	keys: readonly string[] | null;
	index: number;
	box: object;
	changed: boolean;
	holdKey?: string | number;
};

/** Iterative copy of one nested rawInput value. Each container is entered once. Keys are copied as-is. */
function sanitizeClientTail(root: object, seen: WeakMap<object, unknown>): unknown {
	const cached = seen.get(root);
	if (cached !== undefined) return cached;
	if (!isClientContainer(root)) return root;

	const open = (node: object): ClientTailFrame => {
		const box = Array.isArray(node) ? [] : Object.create(Object.getPrototypeOf(node));
		seen.set(node, box);
		return {
			source: node,
			keys: Array.isArray(node) ? null : Object.keys(node),
			index: 0,
			box,
			changed: false,
		};
	};
	const put = (frame: ClientTailFrame, key: string | number, child: unknown, dirty: boolean): void => {
		if (Array.isArray(frame.box)) (frame.box as unknown[]).push(child);
		else {
			Object.defineProperty(frame.box, String(key), {
				value: child,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		if (dirty) frame.changed = true;
	};

	const stack = [open(root)];
	let finished: unknown = stack[0]!.box;
	while (stack.length > 0) {
		const frame = stack[stack.length - 1]!;
		const length = frame.keys === null ? (frame.source as unknown[]).length : frame.keys.length;
		if (frame.index >= length) {
			finished = frame.changed ? frame.box : frame.source;
			if (!frame.changed) seen.set(frame.source, frame.source);
			stack.pop();
			const parent = stack[stack.length - 1];
			if (parent && parent.holdKey !== undefined) {
				put(parent, parent.holdKey, finished, finished !== frame.source);
				parent.holdKey = undefined;
			}
			continue;
		}
		const key = frame.keys === null ? frame.index : frame.keys[frame.index]!;
		const child =
			frame.keys === null
				? (frame.source as unknown[])[frame.index]
				: (frame.source as Record<string, unknown>)[key];
		frame.index += 1;
		if (typeof child === "string") {
			const clean = sanitizeText(child);
			put(frame, key, clean, clean !== child);
			continue;
		}
		if (typeof child === "object" && child !== null) {
			const found = seen.get(child);
			if (found !== undefined) {
				put(frame, key, found, found !== child);
				continue;
			}
			if (isClientContainer(child)) {
				frame.holdKey = key;
				stack.push(open(child));
				continue;
			}
		}
		put(frame, key, child, false);
	}
	return finished;
}

export function buildToolCallStartUpdate(input: {
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent?: string;
	cwd?: string;
	status?: "pending" | "completed";
}): SessionUpdate {
	const update: ToolCall & { sessionUpdate: "tool_call" } = {
		sessionUpdate: "tool_call",
		toolCallId: input.toolCallId,
		title: buildToolTitle(input.toolName, input.args, input.intent),
		kind: mapToolKind(input.toolName),
		status: input.status ?? "pending",
		rawInput: sanitizeClientValue(input.args),
	};
	const content = buildToolStartContent(input.toolName, input.args);
	if (content.length > 0) {
		update.content = content;
	}
	const locations = extractToolLocations(input.args, input.cwd);
	if (locations.length > 0) {
		update.locations = locations;
	}
	return update;
}

export function normalizeReplayToolArguments(value: unknown): { args: unknown } {
	if (typeof value !== "string") {
		return { args: value ?? {} };
	}
	try {
		const parsed: unknown = JSON.parse(value);
		return { args: parsed };
	} catch {
		return { args: value };
	}
}

function getToolExecutionEndArgs(
	event: Extract<AgentSessionEvent, { type: "tool_execution_end" }>,
	options: AcpEventMapperOptions,
): unknown {
	if ("args" in event) {
		return (event as { args?: unknown }).args;
	}
	return options.getToolArgs?.(event.toolCallId);
}

function buildToolStartContent(toolName: string, args: unknown): ToolCallContent[] {
	if (!isCommandToolName(toolName)) {
		return [];
	}
	const command = extractStringProperty<CommandContainer>(args, "command");
	if (!command) return [];
	const safeCommand = sanitizeText(command);
	return safeCommand.length > 0 ? [textToolCallContent(`$ ${safeCommand}`)] : [];
}

function mergeToolUpdateContent(startContent: ToolCallContent[], resultContent: ToolCallContent[]): ToolCallContent[] {
	if (startContent.length === 0) {
		return resultContent;
	}
	const merged = [...startContent];
	for (const item of resultContent) {
		if (
			item.type === "content" &&
			item.content.type === "text" &&
			hasEquivalentTextContent(merged, item.content.text)
		) {
			continue;
		}
		merged.push(item);
	}
	return merged;
}

function mergeToolLocations(...groups: ToolCallLocation[][]): ToolCallLocation[] {
	const locations: ToolCallLocation[] = [];
	const seen = new Set<string>();
	for (const group of groups) {
		for (const location of group) {
			if (seen.has(location.path)) continue;
			seen.add(location.path);
			locations.push(location);
		}
	}
	return locations;
}

function isCommandToolName(toolName: string): boolean {
	return toolName === "bash" || toolName === "shell" || toolName === "exec";
}

function buildToolTitle(toolName: string, args: unknown, intent: string | undefined): string {
	const trimmedIntent = intent?.trim();
	if (trimmedIntent) {
		const safeIntent = sanitizeText(trimmedIntent).trim();
		if (safeIntent.length > 0) return safeIntent;
	}

	const subject =
		extractStringProperty<PathContainer>(args, "path") ??
		extractStringProperty<CommandContainer>(args, "command") ??
		extractStringProperty<PatternContainer>(args, "pattern") ??
		extractStringProperty<QueryContainer>(args, "query");
	if (subject) {
		const safeSubject = sanitizeText(subject);
		if (safeSubject.length > 0) return sanitizeText(`${toolName}: ${safeSubject}`);
	}

	return sanitizeText(toolName);
}

/**
 * Resolve a single raw path against cwd for an ACP location. When `cwd` is
 * omitted we pass the value through unchanged (callers without session
 * context, e.g. some legacy entry points and tests); the ACP-side caller
 * always supplies cwd so notifications carry absolute paths.
 */
function toAcpLocationPath(value: string, cwd?: string): string {
	if (!cwd) return value;
	try {
		return resolveToCwd(value, cwd);
	} catch {
		return value;
	}
}

function extractToolLocations(args: unknown, cwd?: string): ToolCallLocation[] {
	const locations: ToolCallLocation[] = [];
	const seen = new Set<string>();
	const pushPath = (raw: string | undefined) => {
		if (!raw) return;
		const path = toAcpLocationPath(raw, cwd);
		if (seen.has(path)) return;
		seen.add(path);
		locations.push({ path });
	};

	pushPath(extractStringProperty<PathContainer>(args, "path"));
	pushPath(extractStringProperty<OldPathContainer>(args, "oldPath"));
	pushPath(extractStringProperty<NewPathContainer>(args, "newPath"));

	return locations;
}

/** Pull locations from a tool result's details (e.g. EditToolDetails.perFileResults[].path). */
function extractToolLocationsFromResult(result: unknown, cwd?: string): ToolCallLocation[] {
	if (typeof result !== "object" || result === null) return [];
	const details = (result as { details?: unknown }).details;
	if (typeof details !== "object" || details === null) return [];
	const direct = extractToolLocations(details, cwd);
	const perFile = (details as { perFileResults?: unknown }).perFileResults;
	if (!Array.isArray(perFile)) {
		return direct;
	}
	const seen = new Set(direct.map(loc => loc.path));
	const locations = [...direct];
	for (const entry of perFile) {
		const raw = extractStringProperty<PathContainer>(entry, "path");
		if (!raw) continue;
		const path = toAcpLocationPath(raw, cwd);
		if (seen.has(path)) continue;
		seen.add(path);
		locations.push({ path });
	}
	return locations;
}

/** Emit a `diff` ToolCallContent for each per-file edit result that carries oldText/newText. */
function extractDiffToolCallContent(result: unknown, cwd?: string): ToolCallContent[] {
	if (typeof result !== "object" || result === null) return [];
	const details = (result as { details?: unknown }).details;
	if (typeof details !== "object" || details === null) return [];
	const blocks: ToolCallContent[] = [];
	const perFile = (details as { perFileResults?: unknown }).perFileResults;
	const entries: unknown[] = Array.isArray(perFile) ? perFile : [details];
	for (const entry of entries) {
		const block = buildDiffContent(entry, cwd);
		if (block) blocks.push(block);
	}
	return blocks;
}

function buildDiffContent(entry: unknown, cwd?: string): ToolCallContent | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const candidate = entry as { path?: unknown; oldText?: unknown; newText?: unknown; isError?: unknown };
	if (candidate.isError === true) return undefined;
	const path = typeof candidate.path === "string" && candidate.path.length > 0 ? candidate.path : undefined;
	if (!path) return undefined;
	const oldText = typeof candidate.oldText === "string" ? candidate.oldText : undefined;
	const newText = typeof candidate.newText === "string" ? candidate.newText : undefined;
	if (oldText === undefined && newText === undefined) return undefined;
	return {
		type: "diff",
		// `Diff.path` is specified as an absolute path, same as ToolCallLocation.
		path: toAcpLocationPath(path, cwd),
		oldText: oldText ?? null,
		newText: newText ?? "",
	};
}

function extractTerminalId(value: unknown): string | undefined {
	const direct = extractStringProperty<TerminalIdContainer>(value, "terminalId");
	if (direct) return direct;
	if (typeof value !== "object" || value === null) return undefined;
	const details = (value as DetailsContainer).details;
	return extractStringProperty<TerminalIdContainer>(details, "terminalId");
}

function terminalToolCallContent(terminalId: string): ToolCallContent {
	return { type: "terminal", terminalId };
}

function extractToolCallContent(value: unknown): ToolCallContent[] {
	const richContent = extractStructuredToolCallContent(value);
	const terminalId = extractTerminalId(value);
	const content =
		terminalId && !hasTerminalContent(richContent, terminalId)
			? [...richContent, terminalToolCallContent(terminalId)]
			: richContent;
	// Structured blocks already carry the result; the JSON/text fallback would only duplicate them
	// (or dump base64 image data as text).
	if (richContent.length > 0) {
		return content;
	}
	const fallbackText = extractReadableText(value);
	if (!fallbackText) {
		return content;
	}
	if (hasEquivalentTextContent(content, fallbackText)) {
		return content;
	}
	return [...content, textToolCallContent(fallbackText)];
}

function extractStructuredToolCallContent(value: unknown): ToolCallContent[] {
	const blocks = getContentBlocks(value);
	if (!blocks) {
		return [];
	}

	const content: ToolCallContent[] = [];
	for (const block of blocks) {
		const toolCallContent = toToolCallContent(block);
		if (toolCallContent) {
			content.push(toolCallContent);
		}
	}
	return content;
}

function getContentBlocks(value: unknown): unknown[] | undefined {
	if (Array.isArray(value)) {
		return value;
	}
	if (typeof value !== "object" || value === null || !("content" in value)) {
		return undefined;
	}
	const content = (value as ContentArrayContainer).content;
	return Array.isArray(content) ? content : undefined;
}

function toToolCallContent(value: unknown): ToolCallContent | undefined {
	const type = getContentType(value);
	if (!type) {
		return undefined;
	}

	switch (type) {
		case "text": {
			const text = extractStructuredText(value);
			return text ? textToolCallContent(text) : undefined;
		}
		case "image":
		case "audio": {
			const data = extractStringProperty<BinaryLikeContent>(value, "data");
			const mimeType = extractStringProperty<BinaryLikeContent>(value, "mimeType");
			if (!data || !mimeType) {
				return undefined;
			}
			return {
				type: "content",
				content: {
					type,
					data,
					mimeType,
				},
			};
		}
		case "resource_link": {
			const uri = extractStringProperty<ResourceLinkLikeContent>(value, "uri");
			const name = extractStringProperty<ResourceLinkLikeContent>(value, "name");
			if (!uri || !name) {
				return undefined;
			}
			const resourceLinkContent: {
				type: "resource_link";
				uri: string;
				name: string;
				title?: string;
				description?: string;
				mimeType?: string;
				size?: number;
			} = {
				type: "resource_link",
				uri,
				name,
			};
			const title = extractStringProperty<ResourceLinkLikeContent>(value, "title");
			if (title) {
				resourceLinkContent.title = title;
			}
			const description = extractStringProperty<ResourceLinkLikeContent>(value, "description");
			if (description) {
				resourceLinkContent.description = description;
			}
			const mimeType = extractStringProperty<ResourceLinkLikeContent>(value, "mimeType");
			if (mimeType) {
				resourceLinkContent.mimeType = mimeType;
			}
			const size = extractNumberProperty<ResourceLinkLikeContent>(value, "size");
			// `ResourceLink.size` is a byte count typed as int64; drop fractional, negative,
			// or non-representable values rather than emitting a block clients must reject.
			if (size !== undefined && Number.isSafeInteger(size) && size >= 0) {
				resourceLinkContent.size = size;
			}
			return {
				type: "content",
				content: resourceLinkContent,
			};
		}
		case "resource": {
			const resource = extractEmbeddedResource(value);
			return resource
				? {
						type: "content",
						content: {
							type: "resource",
							resource,
						},
					}
				: undefined;
		}
		default:
			return undefined;
	}
}

function extractEmbeddedResource(
	value: unknown,
): { uri: string; text: string; mimeType?: string } | { uri: string; blob: string; mimeType?: string } | undefined {
	if (typeof value !== "object" || value === null || !("resource" in value)) {
		return undefined;
	}

	const resource = (value as EmbeddedResourceLikeContent).resource;
	if (typeof resource !== "object" || resource === null) {
		return undefined;
	}

	const uri = extractStringProperty<TextResourceLike>(resource, "uri");
	if (!uri) {
		return undefined;
	}

	const text = extractStringProperty<TextResourceLike>(resource, "text");
	if (text) {
		const mimeType = extractStringProperty<TextResourceLike>(resource, "mimeType");
		return mimeType ? { uri, text, mimeType } : { uri, text };
	}

	const blob = extractStringProperty<BlobResourceLike>(resource, "blob");
	if (!blob) {
		return undefined;
	}
	const mimeType = extractStringProperty<BlobResourceLike>(resource, "mimeType");
	return mimeType ? { uri, blob, mimeType } : { uri, blob };
}

function textToolCallContent(text: string): ToolCallContent {
	return {
		type: "content",
		content: {
			type: "text",
			text,
		},
	};
}

function hasEquivalentTextContent(content: ToolCallContent[], text: string): boolean {
	return content.some(item => item.type === "content" && item.content.type === "text" && item.content.text === text);
}

function hasTerminalContent(content: ToolCallContent[], terminalId: string): boolean {
	return content.some(item => item.type === "terminal" && item.terminalId === terminalId);
}

function extractReadableText(value: unknown): string | undefined {
	if (typeof value === "string") {
		return normalizeText(value);
	}
	if (value instanceof Error) {
		return normalizeText(value.message);
	}
	if (typeof value !== "object" || value === null) {
		return undefined;
	}

	const directText =
		extractStringProperty<TextLikeContent>(value, "text") ??
		extractStringProperty<ErrorMessageContainer>(value, "errorMessage") ??
		extractStringProperty<MessageContainer>(value, "message");
	if (directText) {
		return normalizeText(directText);
	}

	const contentBlocks = getContentBlocks(value);
	if (contentBlocks) {
		const text = contentBlocks
			.map(block => extractStructuredText(block))
			.filter((chunk): chunk is string => typeof chunk === "string" && chunk.length > 0)
			.join("\n");
		if (text.length > 0) {
			return normalizeText(text);
		}
	}
	if (isTerminalOnlyDetails(value)) {
		return undefined;
	}
	const serialized = safeJsonStringify(value);
	return normalizeText(serialized);
}

function isTerminalOnlyDetails(value: unknown): boolean {
	if (typeof value !== "object" || value === null) {
		return false;
	}
	if (extractTerminalId(value) === undefined) {
		return false;
	}
	const content = (value as ContentArrayContainer).content;
	return content === undefined || (Array.isArray(content) && content.length === 0);
}

function extractAssistantMessageText(value: unknown): string {
	if (typeof value !== "object" || value === null || !("content" in value)) {
		return "";
	}
	const content = (value as ContentArrayContainer).content;
	if (!Array.isArray(content)) {
		return "";
	}
	// Assistant text is not a tool preview: bound it like the final text so a non-streamed reply
	// is not cut at the preview limit (which would also make it diverge from the final text).
	const joined = content
		.map(block => extractStringProperty<TextLikeContent>(block, "text"))
		.filter((chunk): chunk is string => typeof chunk === "string" && chunk.length > 0)
		.join("\n");
	return boundAcpFinalText(joined).text;
}

function extractStructuredText(value: unknown): string | undefined {
	const text = extractStringProperty<TextLikeContent>(value, "text");
	if (!text) {
		return undefined;
	}
	return limitText(text);
}

function getContentType(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || !("type" in value)) {
		return undefined;
	}
	const type = (value as TypedValue).type;
	return typeof type === "string" ? type : undefined;
}

function extractStringProperty<T extends object>(value: unknown, key: keyof T): string | undefined {
	if (typeof value !== "object" || value === null || !(key in value)) {
		return undefined;
	}
	const property = (value as T)[key];
	return typeof property === "string" && property.length > 0 ? property : undefined;
}

function extractNumberProperty<T extends object>(value: unknown, key: keyof T): number | undefined {
	if (typeof value !== "object" || value === null || !(key in value)) {
		return undefined;
	}
	const property = (value as T)[key];
	return typeof property === "number" && Number.isFinite(property) ? property : undefined;
}

function isAssistantMessage(value: unknown): boolean {
	return (
		typeof value === "object" && value !== null && "role" in value && (value as TextMessageLike).role === "assistant"
	);
}

function normalizeText(text: string | undefined): string | undefined {
	if (!text) {
		return undefined;
	}
	const normalized = text.trim();
	return normalized.length > 0 ? limitText(normalized) : undefined;
}

function limitText(text: string): string {
	return text.length > ACP_TEXT_LIMIT ? `${text.slice(0, ACP_TEXT_LIMIT - 1)}…` : text;
}

function safeJsonStringify(value: unknown): string | undefined {
	try {
		return JSON.stringify(value);
	} catch {
		return undefined;
	}
}
