import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, Model, Tool, ToolCall, ToolResultMessage } from "@gajae-code/ai";
import { convertMessages, detectCompat } from "@gajae-code/ai/providers/openai-completions";
import { repairAssistantMessageIntentPseudoToolCalls } from "@gajae-code/ai/utils/intent-pseudo-call";
import { SessionManager, type SessionMessageEntry } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";

const model: Model<"openai-completions"> = {
	id: "deepseek-v4.1-flash-1214",
	name: "DeepSeek",
	api: "openai-completions",
	provider: "deepseek",
	baseUrl: "https://example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
};

const tools: Tool[] = [
	{
		name: "job",
		description: "Manage background jobs",
		parameters: {
			type: "object",
			properties: {
				intent: { type: "string" },
				action: { type: "string", enum: ["poll", "wait"] },
				id: { type: "string" },
			},
			required: ["action", "id"],
			additionalProperties: false,
		},
	},
];

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const strictToolNameSchema = z
	.string()
	.refine(name => name.trim().length > 0, "function.name must be a non-empty string");
const strictChatCompletionsSchema = z.object({
	messages: z.array(
		z
			.object({
				role: z.string(),
				content: z.union([z.string(), z.array(z.unknown())]).nullish(),
				tool_calls: z
					.array(
						z.object({
							id: z.string().min(1),
							type: z.literal("function"),
							function: z.object({
								name: strictToolNameSchema,
								arguments: z.string(),
							}),
						}),
					)
					.optional(),
				tool_call_id: z.string().min(1).optional(),
			})
			.loose(),
	),
});

function assertStrictChatCompletionsRequest(messages: unknown[]): void {
	const parsed = strictChatCompletionsSchema.parse({ messages });
	const priorCallIds = new Set<string>();
	for (const message of parsed.messages) {
		if (message.role === "assistant") {
			for (const call of message.tool_calls ?? []) priorCallIds.add(call.id);
		} else if (message.role === "tool") {
			expect(message.tool_call_id).toBeDefined();
			expect(priorCallIds.has(message.tool_call_id ?? "")).toBe(true);
		}
	}
}

function reloadedMessages(session: SessionManager): Message[] {
	return session
		.getEntries()
		.filter((entry): entry is SessionMessageEntry => entry.type === "message")
		.map(entry => entry.message as Message);
}

function makeAssistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason: "toolUse",
		timestamp: 2,
	};
}

function makeToolResult(toolCallId: string, toolName: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: true,
		timestamp: 3,
	};
}

describe("session replay with unresolved intent pseudo-calls", () => {
	it("persists a non-empty pseudo-tool name and serializes a strict-valid next request", async () => {
		using tempDir = TempDir.createSync("@pi-session-intent-pseudo-call-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());

		const assistant = makeAssistant([{ type: "toolCall", id: "call_intent", name: "intent", arguments: {} }]);
		repairAssistantMessageIntentPseudoToolCalls(assistant, tools);
		expect((assistant.content[0] as ToolCall).name).toBe("intent");

		session.appendMessage({ role: "user", content: "first prompt", timestamp: 1 });
		session.appendMessage(assistant);
		session.appendMessage(makeToolResult("call_intent", "intent", "Tool name missing"));
		session.appendMessage({ role: "user", content: "next prompt", timestamp: 4 });
		await session.flush();

		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("expected session file");
		const reopened = await SessionManager.open(sessionFile);
		try {
			const messages = reloadedMessages(reopened);
			const persisted = messages.find((message): message is AssistantMessage => message.role === "assistant");
			if (!persisted) throw new Error("expected persisted assistant message");
			expect((persisted.content[0] as ToolCall).name).toBe("intent");

			const params = convertMessages(model, { messages }, detectCompat(model));
			assertStrictChatCompletionsRequest(params);
			const serializedAssistant = params.find(message => message.role === "assistant");
			if (serializedAssistant?.role !== "assistant") throw new Error("expected serialized assistant message");
			const serializedCall = serializedAssistant.tool_calls?.[0];
			if (serializedCall?.type !== "function") throw new Error("expected function tool call");
			expect(serializedCall.function.name).toBe("intent");
		} finally {
			await reopened.close();
			await session.close();
		}
	});

	it("heals a reloaded legacy session containing an empty-name tool call and paired result", async () => {
		using tempDir = TempDir.createSync("@pi-session-intent-pseudo-call-legacy-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());

		session.appendMessage({ role: "user", content: "first prompt", timestamp: 1 });
		session.appendMessage(makeAssistant([{ type: "toolCall", id: "call_poison", name: "", arguments: {} }]));
		session.appendMessage(makeToolResult("call_poison", "", "Tool name missing"));
		session.appendMessage({ role: "user", content: "next prompt", timestamp: 4 });
		await session.flush();

		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("expected session file");
		const reopened = await SessionManager.open(sessionFile);
		try {
			const messages = reloadedMessages(reopened);
			const params = convertMessages(model, { messages }, detectCompat(model));
			assertStrictChatCompletionsRequest(params);
			expect(
				params.some(
					message =>
						message.role === "assistant" &&
						message.tool_calls?.some(call => call.type === "function" && call.function.name.trim().length === 0),
				),
			).toBe(false);
			expect(params.some(message => message.role === "tool")).toBe(false);
			expect(
				params.some(
					message =>
						message.role === "user" && typeof message.content === "string" && message.content === "next prompt",
				),
			).toBe(true);
		} finally {
			await reopened.close();
			await session.close();
		}
	});
});
