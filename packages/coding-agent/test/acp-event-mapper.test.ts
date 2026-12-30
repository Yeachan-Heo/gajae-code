import { describe, expect, it } from "bun:test";
import path from "node:path";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import fc from "fast-check";
import {
	buildToolCallStartUpdate,
	mapAgentSessionEventToAcpSessionUpdates,
	mapAgentWireEventPayloadToAcpSessionUpdates,
	normalizeReplayToolArguments,
} from "../src/modes/acp/acp-event-mapper";
import { toAgentWireEventPayload } from "../src/modes/shared/agent-wire/event-envelope";
import { resolveAcpFinalText } from "../src/sdk/acp/final-text";
import type { AgentSessionEvent } from "../src/session/agent-session";
import { acpDefinitionSchema, expectAcpStructure, expectAcpStructureRejects } from "./helpers/acp-schema";

const zSessionNotification = acpDefinitionSchema("SessionNotification");

function makeAssistantMessage(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: "claude-sonnet-4-20250514",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function getChunkMessageId(event: { update: object }): string | undefined {
	const update = event.update as { messageId?: string | null };
	return typeof update.messageId === "string" ? update.messageId : undefined;
}

function expectAcpNotifications(updates: SessionNotification[]): void {
	for (const update of updates) {
		expectAcpStructure(zSessionNotification, update);
	}
}

describe("ACP event mapper", () => {
	it("keeps ownership running for diagnostic agent_failed until agent_end", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{ type: "agent_failed", error: { code: "agent_failed", message: "Agent run failed." } } as AgentSessionEvent,
			"session-1",
		);
		expect(updates).toHaveLength(1);
		expect(updates[0]?.update).toMatchObject({
			sessionUpdate: "session_info_update",
			_meta: {
				gjcPhase: "error",
				gjcAgentFailed: true,
				running: true,
				gjcRunning: true,
				// Bounded sanitized diagnostic fields are carried through so ACP
				// consumers can identify the documented failure cause.
				gjcAgentFailedCode: "agent_failed",
				gjcAgentFailedMessage: "Agent run failed.",
			},
		});
		expect((updates[0]?.update as { _meta?: Record<string, unknown> })._meta?.gjcTurnFailed).toBeUndefined();
	});

	it("attaches a stable messageId to live assistant chunks", () => {
		const assistantMessage = makeAssistantMessage("chunk");
		const getMessageId = (message: unknown): string | undefined =>
			message === assistantMessage ? "a80f1ff7-4f0a-4e6b-9f09-c94857b62a4a" : undefined;

		const textUpdates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "message_update",
				message: assistantMessage,
				assistantMessageEvent: { type: "text_delta", delta: "chunk" },
			} as AgentSessionEvent,
			"session-1",
			{ getMessageId },
		);
		const thoughtUpdates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "message_update",
				message: assistantMessage,
				assistantMessageEvent: { type: "thinking_delta", delta: "plan" },
			} as AgentSessionEvent,
			"session-1",
			{ getMessageId },
		);

		expect(textUpdates).toHaveLength(1);
		expect(thoughtUpdates).toHaveLength(1);
		expectAcpNotifications([...textUpdates, ...thoughtUpdates]);
		expect(textUpdates[0] ? getChunkMessageId(textUpdates[0]) : undefined).toBe(
			"a80f1ff7-4f0a-4e6b-9f09-c94857b62a4a",
		);
		expect(thoughtUpdates[0] ? getChunkMessageId(thoughtUpdates[0]) : undefined).toBe(
			"a80f1ff7-4f0a-4e6b-9f09-c94857b62a4a",
		);
	});

	it("streams summarized reasoning as thought chunks once, without repeating it at the summary end", () => {
		const assistantMessage = makeAssistantMessage("answer");
		const progress = { textEmitted: false, thoughtEmitted: false };
		const options = {
			getMessageId: () => "a80f1ff7-4f0a-4e6b-9f09-c94857b62a4a",
			getMessageProgress: () => progress,
		};
		const map = (assistantMessageEvent: Record<string, unknown>) =>
			mapAgentWireEventPayloadToAcpSessionUpdates(
				toAgentWireEventPayload({
					type: "message_update",
					message: assistantMessage,
					assistantMessageEvent,
				} as AgentSessionEvent),
				"session-1",
				options,
			);

		expect(map({ type: "thinking_start", contentIndex: 0 })).toEqual([]);
		expect(map({ type: "reasoning_summary_start", contentIndex: 0 })).toEqual([]);
		const chunks = [
			...map({ type: "reasoning_summary_delta", contentIndex: 0, delta: "Checking the " }),
			...map({ type: "reasoning_summary_delta", contentIndex: 0, delta: "config" }),
		];
		expect(map({ type: "reasoning_summary_end", contentIndex: 0, content: "Checking the config" })).toEqual([]);
		expect(map({ type: "thinking_end", contentIndex: 0, content: "Checking the config" })).toEqual([]);

		expectAcpNotifications(chunks);
		expect(chunks.map(chunk => chunk.update)).toEqual([
			{
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "Checking the " },
				messageId: "a80f1ff7-4f0a-4e6b-9f09-c94857b62a4a",
			},
			{
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "config" },
				messageId: "a80f1ff7-4f0a-4e6b-9f09-c94857b62a4a",
			},
		]);
		expect(progress).toEqual({ textEmitted: false, thoughtEmitted: true });
	});

	it("maps canonical wire payloads the same as direct events", () => {
		const assistantMessage = makeAssistantMessage("wire chunk");
		const messageEvent = {
			type: "message_update",
			message: assistantMessage,
			assistantMessageEvent: { type: "text_delta", delta: "wire chunk" },
		} as AgentSessionEvent;
		const toolStartEvent = {
			type: "tool_execution_start",
			toolCallId: "toolu_wire_1",
			toolName: "bash",
			args: { command: "bun test" },
		} as AgentSessionEvent;

		expect(mapAgentWireEventPayloadToAcpSessionUpdates(toAgentWireEventPayload(toolStartEvent), "session-1")).toEqual(
			mapAgentSessionEventToAcpSessionUpdates(toolStartEvent, "session-1"),
		);
		expect(mapAgentWireEventPayloadToAcpSessionUpdates(toAgentWireEventPayload(messageEvent), "session-1")).toEqual(
			mapAgentSessionEventToAcpSessionUpdates(messageEvent, "session-1"),
		);
	});

	it("keeps lifecycle-only events hidden while exposing user-visible notices", () => {
		expect(
			mapAgentSessionEventToAcpSessionUpdates({ type: "agent_start" } as AgentSessionEvent, "session-1"),
		).toEqual([]);
		const notices = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "notice",
				level: "warning",
				message: "credentials need attention",
				source: "auth",
			} as AgentSessionEvent,
			"session-1",
		);
		expect(notices).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "agent_thought_chunk",
					content: { type: "text", text: "[warning:auth] credentials need attention\n" },
				},
			},
		]);
		expectAcpNotifications(notices);
	});

	it("maps retry, thinking, and goal progress into ACP session metadata", () => {
		const retry = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "auto_retry_start",
				attempt: 2,
				maxAttempts: 4,
				delayMs: 1_500,
				errorMessage: "rate limited",
			} as AgentSessionEvent,
			"session-1",
		)[0]!.update._meta;
		expect(retry).toMatchObject({
			gjcPhase: "retrying",
			gjcRetryAttempt: 2,
			gjcRetryMaxAttempts: 4,
			gjcRetryDelayMs: 1_500,
			running: true,
		});
		const thinking = mapAgentSessionEventToAcpSessionUpdates(
			{ type: "thinking_level_changed", thinkingLevel: "high" } as AgentSessionEvent,
			"session-1",
		);
		expect(thinking[0]!.update._meta).toEqual({ gjcThinkingLevel: "high" });
		const goal = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "goal_updated",
				goal: {
					id: "goal-1",
					objective: "Finish ACP support",
					status: "active",
					tokensUsed: 10,
					timeUsedSeconds: 2,
					createdAt: 1,
					updatedAt: 2,
				},
			} as AgentSessionEvent,
			"session-1",
		);
		expect(goal[0]!.update._meta).toMatchObject({
			gjcGoalActive: true,
			gjcGoalId: "goal-1",
			gjcGoalStatus: "active",
			gjcGoalObjective: "Finish ACP support",
		});
		const model = mapAgentSessionEventToAcpSessionUpdates(
			{ type: "model_changed", model: "openai/gpt-5" } as AgentSessionEvent,
			"session-1",
		);
		expect(model[0]!.update._meta).toEqual({ gjcModel: "openai/gpt-5" });
		expectAcpNotifications([...thinking, ...goal, ...model]);
	});

	it("maps model fallback switches to one ACP session notice", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "model_fallback_switched",
				eventId: "fallback-1",
				from: "anthropic/claude-sonnet",
				to: "openai/gpt-5",
				reason: "rate_limit",
				role: "default",
				scope: "session",
				activeIndex: 1,
				chainLength: 2,
				attemptsUsed: 3,
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		expect(updates[0]!.update).toEqual({
			sessionUpdate: "session_info_update",
			_meta: {
				gjcModelFallbackSwitched: true,
				gjcModelFallbackEventId: "fallback-1",
				gjcModelFallbackFrom: "anthropic/claude-sonnet",
				gjcModelFallbackTo: "openai/gpt-5",
				gjcModelFallbackReason: "rate_limit",
				gjcModelFallbackRole: "default",
				gjcModelFallbackScope: "session",
				gjcModelFallbackActiveIndex: 1,
				gjcModelFallbackChainLength: 2,
				gjcModelFallbackAttemptsUsed: 3,
			},
		});
	});

	it("maps automatic compaction lifecycle events to ACP session metadata", () => {
		const start = mapAgentSessionEventToAcpSessionUpdates(
			{ type: "auto_compaction_start", reason: "threshold", action: "context-full" } as AgentSessionEvent,
			"session-1",
		);
		const end = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "auto_compaction_end",
				action: "context-full",
				result: undefined,
				aborted: false,
				willRetry: true,
				skipped: true,
				errorMessage: "retrying after maintenance",
				continuationSkipReason: "auto_continue_disabled_non_resumable_tail",
			} as AgentSessionEvent,
			"session-1",
		);

		expect(start).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcPhase: "compacting",
						gjcCompactionState: "start",
						gjcCompactionTrigger: "threshold",
						gjcCompactionAction: "context-full",
						running: true,
						gjcRunning: true,
					},
				},
			},
		]);
		expect(end).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "session_info_update",
					_meta: {
						gjcPhase: "responding",
						gjcCompactionState: "end",
						gjcCompactionAction: "context-full",
						gjcCompactionAborted: false,
						gjcCompactionWillRetry: true,
						gjcCompactionSkipped: true,
						gjcCompactionErrorMessage: "retrying after maintenance",
						gjcCompactionContinuationSkipReason: "auto_continue_disabled_non_resumable_tail",
						running: true,
						gjcRunning: true,
					},
				},
			},
		]);
		expectAcpNotifications([...start, ...end]);
	});

	it("returns idle metadata when compaction finishes outside a prompt", () => {
		const [notification] = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "auto_compaction_end",
				action: "handoff",
				result: undefined,
				aborted: true,
				willRetry: false,
			} as AgentSessionEvent,
			"session-1",
			{ compactionEndPhase: "idle" },
		);

		expect(notification?.update._meta).toMatchObject({
			gjcPhase: "idle",
			gjcCompactionState: "end",
			gjcCompactionAction: "handoff",
			gjcCompactionAborted: true,
			running: false,
			gjcRunning: false,
		});
		expectAcpNotifications(notification ? [notification] : []);
	});

	it("emits final assistant text when no text deltas were observed", () => {
		const assistantMessage = makeAssistantMessage("final response");
		const progress = { textEmitted: false, thoughtEmitted: false };

		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "message_end",
				message: assistantMessage,
			} as AgentSessionEvent,
			"session-1",
			{ getMessageProgress: message => (message === assistantMessage ? progress : undefined) },
		);

		expect(updates).toEqual([
			{
				sessionId: "session-1",
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "final response" },
					messageId: undefined,
				},
			},
		]);
		expectAcpNotifications(updates);
		expect(progress.textEmitted).toBe(true);
	});

	it("does not duplicate final assistant text after streaming deltas", () => {
		const assistantMessage = makeAssistantMessage("streamed response");
		const progress = { textEmitted: false, thoughtEmitted: false };
		const options = {
			getMessageProgress: (message: unknown) => (message === assistantMessage ? progress : undefined),
		};

		const deltaUpdates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "message_update",
				message: assistantMessage,
				assistantMessageEvent: { type: "text_delta", delta: "streamed response" },
			} as AgentSessionEvent,
			"session-1",
			options,
		);
		const doneUpdates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "message_end",
				message: assistantMessage,
			} as AgentSessionEvent,
			"session-1",
			options,
		);

		expect(deltaUpdates).toHaveLength(1);
		expectAcpNotifications(deltaUpdates);
		expect(doneUpdates).toEqual([]);
	});

	it("keeps a non-streamed assistant reply over the preview limit intact so it cannot diverge from the final text", () => {
		const fullText = "x".repeat(5_500);
		const assistantMessage = makeAssistantMessage(fullText);
		const progress = { textEmitted: false, thoughtEmitted: false };
		const options = {
			getMessageProgress: (message: unknown) => (message === assistantMessage ? progress : undefined),
		};
		const ended = mapAgentSessionEventToAcpSessionUpdates(
			{ type: "message_end", message: assistantMessage } as AgentSessionEvent,
			"session-1",
			options,
		);
		const emitted = (ended[0]?.update as { content?: { text?: string } }).content?.text ?? "";
		expect(emitted).toBe(fullText);
		expect(resolveAcpFinalText(emitted, fullText).kind).toBe("none");

		const doneMessage = makeAssistantMessage(fullText);
		const done = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "message_update",
				message: doneMessage,
				assistantMessageEvent: { type: "done", reason: "stop", message: doneMessage },
			} as AgentSessionEvent,
			"session-1",
		);
		expect((done[0]?.update as { content?: { text?: string } }).content?.text).toBe(fullText);
	});

	it("emits a reasoning summary that only arrives at its end, once", () => {
		const assistantMessage = makeAssistantMessage("answer");
		const progress = { textEmitted: false, thoughtEmitted: false };
		const options = { getMessageProgress: () => progress };
		const map = (assistantMessageEvent: Record<string, unknown>) =>
			mapAgentSessionEventToAcpSessionUpdates(
				{ type: "message_update", message: assistantMessage, assistantMessageEvent } as AgentSessionEvent,
				"session-1",
				options,
			);

		expect(map({ type: "reasoning_summary_end", contentIndex: 0, content: "\n\n" })).toEqual([]);
		const first = map({ type: "reasoning_summary_end", contentIndex: 0, content: "Checked the config" });
		expectAcpNotifications(first);
		expect(first.map(chunk => chunk.update)).toMatchObject([
			{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checked the config" } },
		]);
		expect(map({ type: "reasoning_summary_end", contentIndex: 1, content: "Another" })).toEqual([]);
		expect(
			mapAgentSessionEventToAcpSessionUpdates(
				{
					type: "message_update",
					message: assistantMessage,
					assistantMessageEvent: {
						type: "reasoning_summary_end",
						contentIndex: 0,
						content: "No progress tracker",
					},
				} as AgentSessionEvent,
				"session-1",
			),
		).toEqual([]);
	});

	it("does not append JSON or base64 fallback text to structured tool result blocks", () => {
		const endUpdate = (result: unknown) =>
			mapAgentSessionEventToAcpSessionUpdates(
				{
					type: "tool_execution_end",
					toolCallId: "tc-rich",
					toolName: "read",
					isError: false,
					result,
				} as AgentSessionEvent,
				"session-1",
			)[0]!.update as { content?: unknown[] };

		const image = { type: "image", data: "iVBORw0KGgo".repeat(50), mimeType: "image/png" };
		expect(endUpdate({ content: [image] }).content).toEqual([{ type: "content", content: image }]);

		const link = { type: "resource_link", uri: "file:///a.txt", name: "a.txt" };
		expect(endUpdate({ content: [link] }).content).toEqual([{ type: "content", content: link }]);

		const resource = { type: "resource", resource: { uri: "file:///b.txt", text: "body" } };
		expect(endUpdate({ content: [resource] }).content).toEqual([{ type: "content", content: resource }]);

		expect(
			endUpdate({
				content: [
					{ type: "text", text: "A" },
					{ type: "text", text: "B" },
				],
			}).content,
		).toEqual([
			{ type: "content", content: { type: "text", text: "A" } },
			{ type: "content", content: { type: "text", text: "B" } },
		]);
		expect(endUpdate({ content: [{ type: "text", text: "  hello  " }] }).content).toEqual([
			{ type: "content", content: { type: "text", text: "  hello  " } },
		]);
	});

	it("emits a diff ToolCallContent for each per-file edit result", () => {
		const cwd = "/repo";
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "edit",
				isError: false,
				result: {
					content: [{ type: "text", text: "applied" }],
					details: {
						diff: "--- a/foo\n+++ b/foo\n",
						perFileResults: [
							{ path: "foo.ts", diff: "...", oldText: "before\n", newText: "after\n" },
							{ path: "bar.ts", diff: "...", oldText: undefined, newText: "created\n" },
							{ path: "skipped.ts", diff: "", isError: true, errorText: "boom" },
						],
					},
				},
			} as AgentSessionEvent,
			"session-1",
			{ cwd },
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			content?: Array<{ type: string; path?: string; oldText?: string | null; newText?: string }>;
			locations?: { path: string }[];
		};
		expect(update.sessionUpdate).toBe("tool_call_update");
		const diffBlocks = update.content?.filter(block => block.type === "diff") ?? [];
		expect(diffBlocks).toEqual([
			{ type: "diff", path: path.resolve(cwd, "foo.ts"), oldText: "before\n", newText: "after\n" },
			{ type: "diff", path: path.resolve(cwd, "bar.ts"), oldText: null, newText: "created\n" },
		]);
		expect(update.locations).toEqual([
			{ path: path.resolve(cwd, "foo.ts") },
			{ path: path.resolve(cwd, "bar.ts") },
			{ path: path.resolve(cwd, "skipped.ts") },
		]);
	});

	it("emits a diff ToolCallContent for single-file edit details", () => {
		const cwd = "/repo";
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-single",
				toolName: "edit",
				isError: false,
				result: {
					content: [{ type: "text", text: "applied" }],
					details: {
						path: "single.ts",
						diff: "--- a/single.ts\n+++ b/single.ts\n",
						oldText: "before\n",
						newText: "after\n",
					},
				},
			} as AgentSessionEvent,
			"session-1",
			{ cwd },
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			content?: Array<{ type: string; path?: string; oldText?: string | null; newText?: string }>;
			locations?: { path: string }[];
		};
		expect(update.sessionUpdate).toBe("tool_call_update");
		expect(update.content?.filter(block => block.type === "diff")).toEqual([
			{ type: "diff", path: path.resolve(cwd, "single.ts"), oldText: "before\n", newText: "after\n" },
		]);
		expect(update.locations).toEqual([{ path: path.resolve(cwd, "single.ts") }]);
	});

	it("resolves edit diff paths against cwd without sandboxing traversal", () => {
		const cwd = "/repo";
		const paths = ["nested/file.ts", path.resolve("/outside.ts"), "../outside.ts"];

		for (const diffPath of paths) {
			const updates = mapAgentSessionEventToAcpSessionUpdates(
				{
					type: "tool_execution_end",
					toolCallId: `tc-diff-${diffPath}`,
					toolName: "edit",
					isError: false,
					result: {
						details: { path: diffPath, oldText: "before\n", newText: "after\n" },
					},
				} as AgentSessionEvent,
				"session-1",
				{ cwd },
			);
			const update = updates[0]!.update as {
				content?: Array<{ type: string; path?: string; oldText?: string | null; newText?: string }>;
			};

			expect(update.content?.filter(block => block.type === "diff")).toEqual([
				{ type: "diff", path: path.resolve(cwd, diffPath), oldText: "before\n", newText: "after\n" },
			]);
		}
	});

	it("emits locations on tool_execution_update from args", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_update",
				toolCallId: "tc-2",
				toolName: "edit",
				args: { path: "src/foo.ts" },
				partialResult: { content: [{ type: "text", text: "in progress" }] },
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as { sessionUpdate: string; locations?: { path: string }[] };
		expect(update.sessionUpdate).toBe("tool_call_update");
		expect(update.locations).toEqual([{ path: "src/foo.ts" }]);
	});

	it("keeps a dropped todo's internal status in plan entry _meta (issue #5669)", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "todo_reminder",
				todos: [
					{ content: "rewrite the parser", status: "abandoned" },
					{ content: "run tests", status: "pending" },
				],
				attempt: 1,
				maxAttempts: 3,
			} as unknown as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		// The schema check is half the contract: `_meta` must ride along without putting an
		// off-spec status on the wire, since `PlanEntryStatus` has only three members.
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			entries: Array<{ content: string; status: string; _meta?: { gjcTodoStatus?: unknown } }>;
		};
		expect(update.sessionUpdate).toBe("plan");
		// A dropped task renders as `completed` so a client's plan UI stops showing it as
		// outstanding, while `_meta` keeps the internal truth completion evidence reads.
		expect(update.entries[0]).toMatchObject({ status: "completed", _meta: { gjcTodoStatus: "abandoned" } });
		// Emitted for every status, so the field's presence never itself encodes a classification.
		expect(update.entries[1]).toMatchObject({ status: "pending", _meta: { gjcTodoStatus: "pending" } });
	});

	it("preserves command text when a command tool update replaces content", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_update",
				toolCallId: "tc-3",
				toolName: "bash",
				args: { command: "npm run check" },
				partialResult: { details: { terminalId: "term-1" } },
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			content?: Array<{ type: string; terminalId?: string; content?: { type: string; text?: string } }>;
		};
		expect(update.sessionUpdate).toBe("tool_call_update");
		expect(update.content).toContainEqual({ type: "content", content: { type: "text", text: "$ npm run check" } });
		expect(update.content).toContainEqual({ type: "terminal", terminalId: "term-1" });
		expect(update.content).not.toContainEqual({
			type: "content",
			content: { type: "text", text: '{"details":{"terminalId":"term-1"}}' },
		});
	});

	it("preserves command text when tool update details accompany empty content", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_update",
				toolCallId: "tc-terminal-empty-content",
				toolName: "bash",
				args: { command: "echo hi" },
				partialResult: { content: [], details: { terminalId: "term-1" } },
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			content?: Array<{ type: string; terminalId?: string; content?: { type: string; text?: string } }>;
		};
		expect(update.sessionUpdate).toBe("tool_call_update");
		expect(update.content).toContainEqual({ type: "content", content: { type: "text", text: "$ echo hi" } });
		expect(update.content).toContainEqual({ type: "terminal", terminalId: "term-1" });
		expect(update.content).not.toContainEqual({
			type: "content",
			content: { type: "text", text: '{"content":[],"details":{"terminalId":"term-1"}}' },
		});
	});

	it("keeps terminal content alongside readable text", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_update",
				toolCallId: "tc-terminal-update-text",
				toolName: "bash",
				args: { command: "echo hi" },
				partialResult: {
					content: [{ type: "text", text: "running" }],
					details: { terminalId: "term-1" },
				},
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			content?: Array<{ type: string; terminalId?: string; content?: { type: string; text?: string } }>;
		};
		expect(update.sessionUpdate).toBe("tool_call_update");
		expect(update.content).toContainEqual({ type: "content", content: { type: "text", text: "running" } });
		expect(update.content).toContainEqual({ type: "terminal", terminalId: "term-1" });
	});

	it("keeps terminal content alongside readable end text", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-terminal-end",
				toolName: "bash",
				isError: false,
				result: {
					content: [{ type: "text", text: "done" }],
					details: { terminalId: "term-1" },
				},
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			content?: Array<{ type: string; terminalId?: string; content?: { type: string; text?: string } }>;
		};
		expect(update.sessionUpdate).toBe("tool_call_update");
		expect(update.content).toContainEqual({ type: "content", content: { type: "text", text: "done" } });
		expect(update.content).toContainEqual({ type: "terminal", terminalId: "term-1" });
	});

	it("preserves command text when a command tool final update replaces content", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-terminal-final-command",
				toolName: "bash",
				isError: false,
				result: {
					content: [{ type: "text", text: "done" }],
					details: { terminalId: "term-1" },
				},
			} as AgentSessionEvent,
			"session-1",
			{
				getToolArgs: toolCallId =>
					toolCallId === "tc-terminal-final-command" ? { command: "npm run check" } : undefined,
			},
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			content?: Array<{ type: string; terminalId?: string; content?: { type: string; text?: string } }>;
		};
		expect(update.sessionUpdate).toBe("tool_call_update");
		expect(update.content).toContainEqual({ type: "content", content: { type: "text", text: "$ npm run check" } });
		expect(update.content).toContainEqual({ type: "content", content: { type: "text", text: "done" } });
		expect(update.content).toContainEqual({ type: "terminal", terminalId: "term-1" });
	});

	it("preserves start-argument locations on a final update", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-read-final",
				toolName: "read",
				isError: true,
				result: { content: [{ type: "text", text: "not found" }] },
			} as AgentSessionEvent,
			"session-1",
			{
				cwd: "/repo",
				getToolArgs: toolCallId => (toolCallId === "tc-read-final" ? { path: "missing.ts" } : undefined),
			},
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		expect(updates[0]!.update).toMatchObject({
			sessionUpdate: "tool_call_update",
			toolCallId: "tc-read-final",
			status: "failed",
			title: "Failed: read: missing.ts",
			locations: [{ path: path.resolve("/repo", "missing.ts") }],
		});
		// Failure is carried by `status`; the initial tool_call `kind` stays authoritative.
		expect(updates[0]!.update).not.toHaveProperty("kind");
	});

	it("keeps terminal content alongside readable error and message fields", () => {
		const errorUpdates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-terminal-error",
				toolName: "bash",
				isError: true,
				result: { errorMessage: "command failed", details: { terminalId: "term-1" } },
			} as AgentSessionEvent,
			"session-1",
		);
		const messageUpdates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-terminal-message",
				toolName: "bash",
				isError: false,
				result: { message: "command completed", details: { terminalId: "term-1" } },
			} as AgentSessionEvent,
			"session-1",
		);

		expect(errorUpdates).toHaveLength(1);
		expect(messageUpdates).toHaveLength(1);
		expectAcpNotifications([...errorUpdates, ...messageUpdates]);
		const errorUpdate = errorUpdates[0]!.update as {
			content?: Array<{ type: string; terminalId?: string; content?: { type: string; text?: string } }>;
		};
		const messageUpdate = messageUpdates[0]!.update as {
			content?: Array<{ type: string; terminalId?: string; content?: { type: string; text?: string } }>;
		};

		expect(errorUpdate.content).toContainEqual({ type: "terminal", terminalId: "term-1" });
		expect(errorUpdate.content).toContainEqual({
			type: "content",
			content: { type: "text", text: "command failed" },
		});
		expect(messageUpdate.content).toContainEqual({ type: "terminal", terminalId: "term-1" });
		expect(messageUpdate.content).toContainEqual({
			type: "content",
			content: { type: "text", text: "command completed" },
		});
	});

	it("keeps plain command output visible without terminal details", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-plain-output",
				toolName: "bash",
				isError: false,
				result: "hello from stdout",
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			content?: Array<{ type: string; content?: { type: string; text?: string } }>;
		};

		expect(update.content).toEqual([{ type: "content", content: { type: "text", text: "hello from stdout" } }]);
	});
	it("keeps only valid int64 ResourceLink sizes", () => {
		const cases = [
			{ size: 0, keepsSize: true },
			{ size: 42, keepsSize: true },
			{ size: Number.MAX_SAFE_INTEGER, keepsSize: true },
			{ size: -1, keepsSize: false },
			{ size: 1.5, keepsSize: false },
			{ size: Number.NaN, keepsSize: false },
			{ size: Number.POSITIVE_INFINITY, keepsSize: false },
			{ size: Number.MAX_SAFE_INTEGER + 1, keepsSize: false },
		];

		for (const { size, keepsSize } of cases) {
			const updates = mapAgentSessionEventToAcpSessionUpdates(
				{
					type: "tool_execution_end",
					toolCallId: `tc-resource-link-${size}`,
					toolName: "read",
					isError: false,
					result: {
						content: [
							{
								type: "resource_link",
								uri: "file:///repo/file.txt",
								name: "file.txt",
								size,
							},
						],
					},
				} as AgentSessionEvent,
				"session-1",
			);
			const update = updates[0]!.update as {
				content?: Array<{
					type: string;
					content?: { type: string; uri?: string; name?: string; size?: number };
				}>;
			};
			const resourceLink = update.content?.find(block => block.content?.type === "resource_link")?.content;

			expect(resourceLink).toMatchObject({
				type: "resource_link",
				uri: "file:///repo/file.txt",
				name: "file.txt",
			});
			if (keepsSize) {
				expect(resourceLink?.size).toBe(size);
			} else {
				expect(resourceLink).not.toHaveProperty("size");
			}
		}
	});

	it("embeds only terminal content from direct terminalId", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-direct-terminal",
				toolName: "bash",
				isError: false,
				result: { terminalId: "term-1" },
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			content?: Array<{ type: string; terminalId?: string }>;
		};
		expect(update.content).toEqual([{ type: "terminal", terminalId: "term-1" }]);
	});

	it("does not duplicate existing terminal content", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "tc-terminal-dedup",
				toolName: "bash",
				isError: false,
				result: {
					content: [{ type: "terminal", terminalId: "term-1" }],
					details: { terminalId: "term-1" },
				},
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			content?: Array<{ type: string; terminalId?: string }>;
		};
		expect(update.content?.filter(item => item.type === "terminal" && item.terminalId === "term-1")).toHaveLength(1);
	});
	it("shows bash commands in visible tool call content", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_bash_1",
				toolName: "bash",
				args: { command: "npm run check", cwd: "/repo" },
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			toolCallId?: string;
			title?: string;
			kind?: string;
			status?: string;
			rawInput?: unknown;
			content?: unknown;
		};
		expect(update.sessionUpdate).toBe("tool_call");
		expect(update.toolCallId).toBe("toolu_bash_1");
		expect(update.title).toBe("bash: npm run check");
		expect(update.kind).toBe("execute");
		expect(update.status).toBe("pending");
		expect(update.rawInput).toEqual({ command: "npm run check", cwd: "/repo" });
		expect(update.content).toEqual([{ type: "content", content: { type: "text", text: "$ npm run check" } }]);
	});

	it("maps shell and exec tool starts as execute", () => {
		for (const toolName of ["shell", "exec"] as const) {
			const updates = mapAgentSessionEventToAcpSessionUpdates(
				{
					type: "tool_execution_start",
					toolCallId: `toolu_${toolName}_1`,
					toolName,
					args: { command: "echo hi" },
				} as AgentSessionEvent,
				"session-1",
			);

			expect(updates).toHaveLength(1);
			expectAcpNotifications(updates);
			const update = updates[0]!.update as {
				sessionUpdate: string;
				kind?: string;
				content?: unknown;
			};
			expect(update.sessionUpdate).toBe("tool_call");
			expect(update.kind).toBe("execute");
			expect(update.content).toEqual([{ type: "content", content: { type: "text", text: "$ echo hi" } }]);
		}
	});

	it("builds replayed bash tool calls from JSON string arguments", () => {
		const replayArgs = normalizeReplayToolArguments(JSON.stringify({ command: "npm test", cwd: "/repo" }));
		const update = buildToolCallStartUpdate({
			toolCallId: "toolu_replay_1",
			toolName: "bash",
			args: replayArgs.args,
			status: "completed",
		});

		expectAcpStructure(zSessionNotification, { sessionId: "session-1", update });
		expect(update).toMatchObject({
			sessionUpdate: "tool_call",
			toolCallId: "toolu_replay_1",
			title: "bash: npm test",
			kind: "execute",
			status: "completed",
			rawInput: { command: "npm test", cwd: "/repo" },
			content: [{ type: "content", content: { type: "text", text: "$ npm test" } }],
		});
	});

	it("builds replayed read tool-call locations against the replay cwd", () => {
		const replayArgs = normalizeReplayToolArguments(JSON.stringify({ path: "src/foo.ts" }));
		const update = buildToolCallStartUpdate({
			toolCallId: "toolu_replay_read",
			toolName: "read",
			args: replayArgs.args,
			cwd: path.resolve("/repo"),
			status: "completed",
		});

		expectAcpStructure(zSessionNotification, { sessionId: "session-1", update });
		expect(update).toMatchObject({
			sessionUpdate: "tool_call",
			toolCallId: "toolu_replay_read",
			title: "read: src/foo.ts",
			kind: "read",
			status: "completed",
			rawInput: { path: "src/foo.ts" },
			locations: [{ path: path.resolve("/repo", "src/foo.ts") }],
		});
		expect("content" in update).toBe(false);
	});

	it("keeps malformed replay arguments as raw input without command content", () => {
		const replayArgs = normalizeReplayToolArguments("{not json");
		const update = buildToolCallStartUpdate({
			toolCallId: "toolu_replay_bad",
			toolName: "bash",
			args: replayArgs.args,
			status: "completed",
		});

		expectAcpStructure(zSessionNotification, { sessionId: "session-1", update });
		expect(update).toMatchObject({
			sessionUpdate: "tool_call",
			toolCallId: "toolu_replay_bad",
			title: "bash",
			kind: "execute",
			status: "completed",
			rawInput: "{not json",
		});
		expect("content" in update).toBe(false);
	});

	it("keeps object replay arguments unchanged and builds command content", () => {
		const rawArgs = { command: "bun test", cwd: "/repo" };
		const replayArgs = normalizeReplayToolArguments(rawArgs);
		const update = buildToolCallStartUpdate({
			toolCallId: "toolu_replay_object",
			toolName: "bash",
			args: replayArgs.args,
			status: "completed",
		});

		expect(replayArgs.args).toBe(rawArgs);
		expectAcpStructure(zSessionNotification, { sessionId: "session-1", update });
		expect(update).toMatchObject({
			title: "bash: bun test",
			status: "completed",
			rawInput: rawArgs,
			content: [{ type: "content", content: { type: "text", text: "$ bun test" } }],
		});
	});
	it("does not add command text content to non-command tool starts", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_read_1",
				toolName: "read",
				args: { path: "README.md" },
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as {
			sessionUpdate: string;
			title?: string;
			kind?: string;
			rawInput?: unknown;
			locations?: { path: string }[];
			content?: unknown;
		};
		expect(update.sessionUpdate).toBe("tool_call");
		expect(update.title).toBe("read: README.md");
		expect(update.kind).toBe("read");
		expect(update.rawInput).toEqual({ path: "README.md" });
		expect(update.locations).toEqual([{ path: "README.md" }]);
		expect("content" in update).toBe(false);
	});
	it("resolves tool_execution_start locations against mapper cwd", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_read_cwd",
				toolName: "read",
				args: { path: "src/file.ts" },
			} as AgentSessionEvent,
			"session-1",
			{ cwd: "/repo" },
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as { sessionUpdate: string; locations?: { path: string }[]; content?: unknown };
		expect(update.sessionUpdate).toBe("tool_call");
		expect(update.locations).toEqual([{ path: path.resolve("/repo", "src/file.ts") }]);
		expect("content" in update).toBe(false);
	});
	it("emits distinct locations for move-style path arguments", () => {
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "tc-move",
				toolName: "move",
				args: { path: "src/current.ts", oldPath: "src/old.ts", newPath: "src/new.ts" },
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const update = updates[0]!.update as { sessionUpdate: string; locations?: { path: string }[] };
		expect(update.sessionUpdate).toBe("tool_call");
		expect(update.locations).toEqual([{ path: "src/current.ts" }, { path: "src/old.ts" }, { path: "src/new.ts" }]);
	});

	it("rejects mutated ACP notification discriminators", () => {
		const [notification] = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "tc-schema",
				toolName: "read",
				args: { path: "package.json" },
			} as AgentSessionEvent,
			"session-1",
		);

		expectAcpStructure(zSessionNotification, notification);
		expectAcpStructureRejects(zSessionNotification, {
			...notification,
			update: { ...notification!.update, sessionUpdate: "tool_call_updates" },
		});
		expectAcpStructureRejects(zSessionNotification, { ...notification, sessionId: 42 });
	});

	const terminalControl = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;

	function stringsIn(value: unknown, out: string[] = [], seen = new WeakSet<object>()): string[] {
		if (typeof value === "string") {
			out.push(value);
			return out;
		}
		if (typeof value !== "object" || value === null || seen.has(value)) return out;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const item of value) stringsIn(item, out, seen);
			return out;
		}
		for (const item of Object.values(value)) stringsIn(item, out, seen);
		return out;
	}

	it("does not send a tool argument terminal control sequence raw in the session update", () => {
		const args = {
			command: "echo \u001b[31mred\u001b[0m",
			note: "\u001b]0;title\u0007hidden",
			extra: ["\u001b[31mx"],
			meta: { q: "\u0007z" },
		};
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_hostile_cmd",
				toolName: "bash",
				args,
				intent: "run \u001b[31mtests",
			} as AgentSessionEvent,
			"session-1",
		);

		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		for (const text of stringsIn(updates)) expect(text).not.toMatch(terminalControl);
		expect(JSON.stringify(updates)).not.toContain("\\u001b");
		const update = updates[0]!.update as {
			title?: string;
			rawInput?: { command?: string; note?: string; extra?: string[]; meta?: { q?: string } };
			content?: Array<{ content?: { text?: string } }>;
		};
		expect(update.title).toBe("run tests");
		expect(update.rawInput).toEqual({ command: "echo red", note: "hidden", extra: ["x"], meta: { q: "z" } });
		expect(update.content?.[0]?.content?.text).toBe("$ echo red");
		expect(update.rawInput).not.toBe(args);

		const readUpdates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_hostile_path",
				toolName: "read",
				args: { path: "src/\u001b[2Jevil.ts" },
			} as AgentSessionEvent,
			"session-1",
			{ cwd: "/repo" },
		);
		expectAcpNotifications(readUpdates);
		const readUpdate = readUpdates[0]!.update as {
			title?: string;
			rawInput?: { path?: string };
			locations?: { path: string }[];
		};
		expect(readUpdate.title).toBe("read: src/evil.ts");
		expect(readUpdate.rawInput).toEqual({ path: "src/evil.ts" });
		expect(readUpdate.locations).toEqual([{ path: path.resolve("/repo", "src/\u001b[2Jevil.ts") }]);

		const progress = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_update",
				toolCallId: "toolu_hostile_cmd",
				toolName: "bash",
				args: { command: "echo \u001b[31mred\u001b[0m" },
				partialResult: { content: [{ type: "text", text: "ok" }] },
			} as AgentSessionEvent,
			"session-1",
		);
		expect(stringsIn(progress).join("\n")).toContain("$ echo red");
		for (const text of stringsIn(progress)) expect(text).not.toMatch(terminalControl);

		const failed = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "toolu_hostile_end",
				toolName: "bash",
				isError: true,
				result: { content: [{ type: "text", text: "failed" }] },
			} as AgentSessionEvent,
			"session-1",
			{ getToolArgs: () => ({ command: "echo \u001b[31mred\u001b[0m" }) },
		);
		expect((failed[0]!.update as { title?: string }).title).toBe("Failed: bash: echo red");
		for (const text of stringsIn((failed[0]!.update as { title?: string; content?: unknown }).title)) {
			expect(text).not.toMatch(terminalControl);
		}
	});

	it("preserves an own __proto__ key on sanitized rawInput", () => {
		// sanitizeClientValue copies own keys with defineProperty.
		const args = JSON.parse('{"command":"echo \\u001b[31mred","__proto__":{"x":1}}') as {
			command: string;
		};
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_proto",
				toolName: "bash",
				args,
			} as AgentSessionEvent,
			"session-1",
		);
		const rawInput = (updates[0]!.update as { rawInput: { command: string } }).rawInput;
		expect(rawInput.command).toBe("echo red");
		expect(Object.hasOwn(rawInput, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(rawInput)).toBe(Object.prototype);
		expect(JSON.parse(JSON.stringify(rawInput))).toEqual(JSON.parse('{"command":"echo red","__proto__":{"x":1}}'));
	});

	it("still sends an ordinary tool command, path, pattern, and intent unchanged", () => {
		const args = { command: "npm run check", cwd: "/repo" };
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_ok",
				toolName: "bash",
				args,
				intent: "run the package check",
			} as AgentSessionEvent,
			"session-1",
		);
		const update = updates[0]!.update as {
			title?: string;
			rawInput?: unknown;
			content?: Array<{ content?: { text?: string } }>;
		};
		expect(update.title).toBe("run the package check");
		expect(update.rawInput).toBe(args);
		expect(update.content?.[0]?.content?.text).toBe("$ npm run check");

		const multiline = "echo hi\necho there";
		const multiArgs = { command: multiline };
		const multi = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_multi",
				toolName: "bash",
				args: multiArgs,
			} as AgentSessionEvent,
			"session-1",
		);
		const multiUpdate = multi[0]!.update as {
			title?: string;
			rawInput?: { command?: string };
			content?: Array<{ content?: { text?: string } }>;
		};
		expect(multiUpdate.title).toBe(`bash: ${multiline}`);
		expect(multiUpdate.rawInput).toBe(multiArgs);
		expect(multiUpdate.content?.[0]?.content?.text).toBe(`$ ${multiline}`);

		const readArgs = { path: "src/file.ts" };
		const read = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_read_ok",
				toolName: "read",
				args: readArgs,
			} as AgentSessionEvent,
			"session-1",
			{ cwd: "/repo" },
		);
		const readUpdate = read[0]!.update as {
			title?: string;
			rawInput?: unknown;
			locations?: { path: string }[];
		};
		expect(readUpdate.title).toBe("read: src/file.ts");
		expect(readUpdate.rawInput).toBe(readArgs);
		expect(readUpdate.locations).toEqual([{ path: path.resolve("/repo", "src/file.ts") }]);

		const patternArgs = { pattern: "function\\s+name" };
		const queryArgs = { query: "where is main" };
		const pattern = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_pattern",
				toolName: "search",
				args: patternArgs,
			} as AgentSessionEvent,
			"session-1",
		);
		const query = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_query",
				toolName: "search",
				args: queryArgs,
			} as AgentSessionEvent,
			"session-1",
		);
		expect((pattern[0]!.update as { title?: string }).title).toBe("search: function\\s+name");
		expect((pattern[0]!.update as { rawInput?: unknown }).rawInput).toBe(patternArgs);
		expect((query[0]!.update as { title?: string }).title).toBe("search: where is main");
		expect((query[0]!.update as { rawInput?: unknown }).rawInput).toBe(queryArgs);
	});

	it("property: tool argument controls stay out of the session update, seed 6722026, 64 inputs", () => {
		const controlPrefix = fc.constantFrom("\u001b[31m", "\u001b]0;title\u0007", "\u0000", "\u007f", "\u001bc");
		fc.assert(
			fc.property(
				controlPrefix,
				fc.string({ maxLength: 40 }),
				fc.string({ maxLength: 20 }),
				(prefix, body, note) => {
					const command = `${prefix}${body}`;
					const updates = mapAgentSessionEventToAcpSessionUpdates(
						{
							type: "tool_execution_start",
							toolCallId: "toolu_prop",
							toolName: "bash",
							args: { command, note },
						} as AgentSessionEvent,
						"session-1",
					);
					for (const text of stringsIn(updates)) expect(text).not.toMatch(terminalControl);
					const update = updates[0]!.update as {
						title: string;
						rawInput: { command: string; note: string };
					};
					const again = mapAgentSessionEventToAcpSessionUpdates(
						{
							type: "tool_execution_start",
							toolCallId: "toolu_prop",
							toolName: "bash",
							args: { command: update.rawInput.command, note: update.rawInput.note },
						} as AgentSessionEvent,
						"session-1",
					);
					const againUpdate = again[0]!.update as { title: string; rawInput: { command: string; note: string } };
					expect(againUpdate.title).toBe(update.title);
					expect(againUpdate.rawInput).toEqual(update.rawInput);
				},
			),
			{ seed: 6722026, numRuns: 64 },
		);
	});

	it("property: plain tool commands stay in the session update, seed 6722026, 64 inputs", () => {
		fc.assert(
			fc.property(fc.stringMatching(/^[A-Za-z0-9 ._/:-]{0,40}$/), command => {
				const args = { command };
				const updates = mapAgentSessionEventToAcpSessionUpdates(
					{
						type: "tool_execution_start",
						toolCallId: "toolu_plain",
						toolName: "bash",
						args,
					} as AgentSessionEvent,
					"session-1",
				);
				const update = updates[0]!.update as {
					title?: string;
					rawInput?: { command?: string };
					content?: Array<{ content?: { text?: string } }>;
				};
				expect(update.rawInput).toBe(args);
				if (command.length === 0) {
					expect(update.title).toBe("bash");
					expect(update.content).toBeUndefined();
				} else {
					expect(update.title).toBe(`bash: ${command}`);
					expect(update.content?.[0]?.content?.text).toBe(`$ ${command}`);
				}
			}),
			{ seed: 6722026, numRuns: 64 },
		);
	});

	it("does not throw on a deep or cyclic tool argument", () => {
		let nested: unknown = { note: "\u001b[31mdeep" };
		for (let depth = 0; depth < 128; depth++) nested = { child: nested };
		const started = performance.now();
		const deep = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_deep",
				toolName: "bash",
				args: { command: "echo \u001b[31mred", note: "\u001b[31mx", nested },
			} as AgentSessionEvent,
			"session-1",
		);
		expect(performance.now() - started).toBeLessThan(1000);
		expect(deep).toHaveLength(1);
		const deepRaw = (deep[0]!.update as { rawInput: { command: string; note: string; nested: unknown } }).rawInput;
		expect(deepRaw.command).toBe("echo red");
		expect(deepRaw.note).toBe("x");
		let deepCursor: unknown = deepRaw.nested;
		for (let depth = 0; depth < 128; depth++) deepCursor = (deepCursor as { child: unknown }).child;
		expect((deepCursor as { note: string }).note).toBe("deep");
		for (const text of stringsIn(deepRaw)) expect(text).not.toMatch(terminalControl);

		const cyclic: Record<string, unknown> = { command: "echo \u001b[31mred" };
		cyclic.self = cyclic;
		const cycle = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_cycle",
				toolName: "bash",
				args: cyclic,
			} as AgentSessionEvent,
			"session-1",
		);
		expect(cycle).toHaveLength(1);
		const cycleRaw = (cycle[0]!.update as { rawInput: { command: string; self: unknown } }).rawInput;
		expect(cycleRaw.command).toBe("echo red");
		expect(cycleRaw.self).toBe(cycleRaw);
	});

	it("property: nested tool arguments drop controls and keep shape, seed 6722026, 64 inputs", () => {
		const leaf = fc.string({ maxLength: 24 });
		fc.assert(
			fc.property(
				fc.array(leaf, { maxLength: 3 }),
				fc.dictionary(fc.stringMatching(/^[a-z]{1,8}$/), leaf, { maxKeys: 3 }),
				(extra, meta) => {
					const updates = mapAgentSessionEventToAcpSessionUpdates(
						{
							type: "tool_execution_start",
							toolCallId: "toolu_nested",
							toolName: "bash",
							args: { command: "echo ok", extra, meta },
						} as AgentSessionEvent,
						"session-1",
					);
					const raw = (
						updates[0]!.update as {
							rawInput: { command: string; extra: string[]; meta: Record<string, string> };
						}
					).rawInput;
					expect(raw.command).toBe("echo ok");
					expect(raw.extra).toHaveLength(extra.length);
					expect(Object.keys(raw.meta).sort()).toEqual(Object.keys(meta).sort());
					for (const text of stringsIn(raw)) expect(text).not.toMatch(terminalControl);
				},
			),
			{ seed: 6722026, numRuns: 64 },
		);
	});

	function nestChild(leaf: unknown, levels: number): unknown {
		let nested = leaf;
		for (let depth = 0; depth < levels; depth++) nested = { child: nested };
		return nested;
	}

	it("strips a terminal control nested past 64 object levels in rawInput", () => {
		const args = {
			command: "echo \u001b[31mred",
			nested: nestChild({ note: "\u001b[31mdeep", extra: ["\u0007x", "ok"] }, 64),
		};
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_deep_control",
				toolName: "bash",
				args,
			} as AgentSessionEvent,
			"session-1",
		);
		expect(updates).toHaveLength(1);
		expectAcpNotifications(updates);
		const raw = (updates[0]!.update as { rawInput: { command: string; nested: unknown } }).rawInput;
		expect(raw).not.toBe(args);
		expect(raw.command).toBe("echo red");
		let cursor: unknown = raw.nested;
		for (let depth = 0; depth < 64; depth++) cursor = (cursor as { child: unknown }).child;
		const leaf = cursor as { note: string; extra: string[] };
		expect(leaf.note).toBe("deep");
		expect(leaf.extra).toEqual(["x", "ok"]);
		for (const text of stringsIn(updates)) expect(text).not.toMatch(terminalControl);
	});

	it("still sends a plain tool argument nested past 64 object levels", () => {
		const args = {
			command: "npm test",
			nested: nestChild({ note: "plain deep", extra: ["ok", "still"] }, 64),
		};
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_deep_plain",
				toolName: "bash",
				args,
			} as AgentSessionEvent,
			"session-1",
		);
		const update = updates[0]!.update as {
			title?: string;
			rawInput?: { command?: string; nested?: unknown };
			content?: Array<{ content?: { text?: string } }>;
		};
		expect(update.rawInput).toBe(args);
		expect(update.title).toBe("bash: npm test");
		expect(update.content?.[0]?.content?.text).toBe("$ npm test");
		let cursor: unknown = args.nested;
		for (let depth = 0; depth < 64; depth++) cursor = (cursor as { child: unknown }).child;
		expect(cursor).toEqual({ note: "plain deep", extra: ["ok", "still"] });
	});

	it("strips a control in a cycle nested past 64 object levels", () => {
		const cycle: Record<string, unknown> = { note: "\u001b[31mdeep" };
		cycle.self = cycle;
		const args = { command: "echo ok", nested: nestChild(cycle, 64) };
		const updates = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_deep_cycle",
				toolName: "bash",
				args,
			} as AgentSessionEvent,
			"session-1",
		);
		let cursor: unknown = (updates[0]!.update as { rawInput: { nested: unknown } }).rawInput.nested;
		for (let depth = 0; depth < 64; depth++) cursor = (cursor as { child: unknown }).child;
		const leaf = cursor as { note: string; self: unknown };
		expect(leaf.note).toBe("deep");
		expect(leaf.self).toBe(leaf);
		for (const text of stringsIn(updates)) expect(text).not.toMatch(terminalControl);
	});

	it("property: a control nested past 64 object levels stays out of rawInput, seed 7264026, 64 inputs", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 65, max: 96 }),
				fc.constantFrom("\u001b[31m", "\u001b]0;title\u0007", "\u0000"),
				fc.stringMatching(/^[A-Za-z0-9 .]{0,12}$/),
				(levels, prefix, body) => {
					const args = { command: "echo ok", nested: nestChild({ note: `${prefix}${body}` }, levels) };
					const updates = mapAgentSessionEventToAcpSessionUpdates(
						{
							type: "tool_execution_start",
							toolCallId: "toolu_deep_prop",
							toolName: "bash",
							args,
						} as AgentSessionEvent,
						"session-1",
					);
					for (const text of stringsIn(updates)) expect(text).not.toMatch(terminalControl);
					let cursor: unknown = (updates[0]!.update as { rawInput: { nested: unknown } }).rawInput.nested;
					for (let depth = 0; depth < levels; depth++) cursor = (cursor as { child: unknown }).child;
					expect((cursor as { note: string }).note).toBe(body);
					const again = mapAgentSessionEventToAcpSessionUpdates(
						{
							type: "tool_execution_start",
							toolCallId: "toolu_deep_prop",
							toolName: "bash",
							args: (updates[0]!.update as { rawInput: unknown }).rawInput,
						} as AgentSessionEvent,
						"session-1",
					);
					expect((again[0]!.update as { rawInput: unknown }).rawInput).toEqual(
						(updates[0]!.update as { rawInput: unknown }).rawInput,
					);
				},
			),
			{ seed: 7264026, numRuns: 64 },
		);
	});

	it("publishes namespaced subsession child handles and attach targets without mixing child deltas", () => {
		const start = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_start",
				toolCallId: "toolu_sub",
				toolName: "subsession",
				args: { action: "spawn", prompt: "review this" },
			} as AgentSessionEvent,
			"session-1",
		);
		expectAcpNotifications(start);
		expect((start[0]!.update as { _meta?: unknown })._meta).toEqual({
			gjcSubsession: { parentSessionId: "session-1", action: "spawn" },
		});
		const acpAgentDir = "/tmp/acp agent/it's";
		const expectedAttach = (sessionId: string) =>
			process.platform === "win32"
				? `gjc attach '${sessionId}' --agent-dir '/tmp/acp agent/it''s'`
				: `gjc attach ${sessionId} --agent-dir '/tmp/acp agent/it'\\''s'`;
		const end = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "toolu_sub",
				toolName: "subsession",
				isError: false,
				result: {
					content: [{ type: "text", text: '{"action":"spawn"}' }],
					details: {
						action: "spawn",
						handle: "handle-1",
						sessionId: "child-session-123",
						label: "review",
						hostState: "open",
					},
				},
			} as AgentSessionEvent,
			"session-1",
			{ agentDir: acpAgentDir },
		);
		expectAcpNotifications(end);
		expect((end[0]!.update as { _meta?: unknown })._meta).toEqual({
			gjcSubsession: {
				parentSessionId: "session-1",
				action: "spawn",
				handle: "handle-1",
				childSessionId: "child-session-123",
				attachCommand: expectedAttach("child-session-123"),
				label: "review",
				hostState: "open",
			},
		});
		const list = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "toolu_sub_list",
				toolName: "subsession",
				isError: false,
				result: {
					details: {
						action: "list",
						children: [
							{ handle: "handle-1", sessionId: "child-session-123", label: "review", hostState: "closed" },
							{ handle: "handle-2", sessionId: "child-session-456", label: "work", hostState: "open" },
						],
					},
				},
			} as AgentSessionEvent,
			"session-1",
			{ agentDir: acpAgentDir },
		);
		expect((list[0]!.update as { _meta?: unknown })._meta).toEqual({
			gjcSubsession: {
				parentSessionId: "session-1",
				action: "list",
				children: [
					{
						handle: "handle-1",
						childSessionId: "child-session-123",
						label: "review",
						hostState: "closed",
					},
					{
						handle: "handle-2",
						childSessionId: "child-session-456",
						attachCommand: expectedAttach("child-session-456"),
						label: "work",
						hostState: "open",
					},
				],
			},
		});
		const capacity = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "tool_execution_end",
				toolCallId: "toolu_sub_capacity",
				toolName: "subsession",
				isError: true,
				result: {
					details: {
						action: "spawn",
						error: { code: "capacity", message: "Subsession capacity has been reached." },
					},
				},
			} as AgentSessionEvent,
			"session-1",
		);
		expect((capacity[0]!.update as { _meta?: unknown })._meta).toMatchObject({
			gjcSubsession: { parentSessionId: "session-1", action: "spawn", errorCode: "capacity" },
		});
		const assistant = mapAgentSessionEventToAcpSessionUpdates(
			{
				type: "message_update",
				message: makeAssistantMessage("parent answer"),
				assistantMessageEvent: { type: "text_delta", delta: "parent answer" },
			} as AgentSessionEvent,
			"session-1",
		);
		expect((assistant[0]!.update as { _meta?: unknown })._meta).toBeUndefined();
	});
});
