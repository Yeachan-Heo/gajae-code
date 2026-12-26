import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@gajae-code/agent-core";
import { type AssistantMessage, getBundledModel, z } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const task of cleanup.splice(0).reverse()) await task();
});

function toolStub(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `Stub ${name} tool`,
		parameters: z.object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	};
}

async function createSession(
	tools: AgentTool[],
	options: {
		registryTools?: AgentTool[];
		trustedToolIdentities?: boolean;
		initialCompactions?: number;
		restoreMessages?: boolean;
		captureRequests?: AgentMessage[][];
	} = {},
) {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-compaction-reminder-"));
	const authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
	cleanup.push(async () => {
		await authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});
	const sessionManager = SessionManager.inMemory("/cwd");
	const userEntryId = sessionManager.appendMessage({
		role: "user",
		content: "inspect the repository",
		timestamp: 1,
	});
	const assistantMessage = {
		role: "assistant" as const,
		content: [{ type: "text" as const, text: "working" }],
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "test-model",
		stopReason: "stop" as const,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 2,
	};
	sessionManager.appendMessage(assistantMessage);
	for (let ordinal = 1; ordinal <= (options.initialCompactions ?? 0); ordinal++) {
		sessionManager.appendCompaction(`summary ${ordinal}`, `short ${ordinal}`, userEntryId, 100);
	}

	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const response: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["test"],
			tools,
		},
		convertToLlm,
		streamFn: (_selectedModel, context) => {
			options.captureRequests?.push([...context.messages]);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: response });
				stream.push({ type: "done", reason: response.stopReason as never, message: response });
			});
			return stream;
		},
	});
	const toolRegistry = new Map<string, AgentTool>();
	const builtinToolIdentities = new Set<object>();
	for (const tool of [...tools, ...(options.registryTools ?? [])]) {
		toolRegistry.set(tool.name, tool);
		if (options.trustedToolIdentities !== false) builtinToolIdentities.add(tool);
	}
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		toolRegistry,
		builtinToolIdentities,
	});
	cleanup.push(async () => {
		await session.dispose();
		await session.modelRegistry.dispose();
	});
	if (options.restoreMessages) {
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	}

	const compact = async (ordinal: number) => {
		const compactionEntryId = sessionManager.appendCompaction(
			`summary ${ordinal}`,
			`short ${ordinal}`,
			userEntryId,
			100,
		);
		await session.applyCompactionPostAppendForTests(compactionEntryId, userEntryId, false);
	};

	return { session, sessionManager, compact };
}

function reminderMessages(session: AgentSession) {
	return session.agent.state.messages.filter(
		message => message.role === "custom" && message.customType === "read-only-compaction-reminder",
	);
}

describe("read-only compaction reminder", () => {
	it("adds a return-now reminder from the second compaction onward", async () => {
		const { session, compact } = await createSession([]);

		await compact(1);
		expect(reminderMessages(session)).toHaveLength(0);

		await compact(2);
		const reminders = reminderMessages(session);
		expect(reminders).toHaveLength(1);
		const text = JSON.stringify(reminders[0]);
		expect(text).toContain("compacted 2 times");
		expect(text).toContain("return the result now and list what remains unchecked");

		await compact(3);
		const afterThird = reminderMessages(session).at(-1);
		expect(JSON.stringify(afterThird)).toContain("compacted 3 times");
	});

	it("does not add the reminder when a file mutation tool is active", async () => {
		const { session, compact } = await createSession([toolStub("write")]);

		await compact(1);
		await compact(2);

		expect(reminderMessages(session)).toHaveLength(0);
	});

	it("does not add the reminder when a non-file mutation tool such as bash is active", async () => {
		const { session, compact } = await createSession([toolStub("bash")]);

		await compact(1);
		await compact(2);

		expect(reminderMessages(session)).toHaveLength(0);
	});

	it("treats an unrecognized custom tool as mutation-capable", async () => {
		const { session, compact } = await createSession([toolStub("mcp__filesystem__delete")]);

		await compact(1);
		await compact(2);

		expect(reminderMessages(session)).toHaveLength(0);
	});

	it("adds the reminder when only read-only observation tools are active", async () => {
		const { session, compact } = await createSession([toolStub("read"), toolStub("search"), toolStub("find")]);

		await compact(1);
		await compact(2);

		expect(reminderMessages(session)).toHaveLength(1);
	});

	it("does not add the reminder when search_tool_bm25 could activate mutation-capable tools", async () => {
		const { session, compact } = await createSession([toolStub("read"), toolStub("search_tool_bm25")]);

		await compact(1);
		await compact(2);

		expect(reminderMessages(session)).toHaveLength(0);
	});

	it("does not add the reminder when an untrusted tool shadows an allowlisted built-in name", async () => {
		const { session, compact } = await createSession([toolStub("read")], { trustedToolIdentities: false });

		await compact(1);
		await compact(2);

		expect(reminderMessages(session)).toHaveLength(0);
	});

	it("removes the reminder when the session gains a mutation-capable tool", async () => {
		const read = toolStub("read");
		const write = toolStub("write");
		const { session, compact } = await createSession([read], { registryTools: [read, write] });

		await compact(1);
		await compact(2);
		expect(reminderMessages(session)).toHaveLength(1);

		await session.setActiveToolsByName(["write"]);

		expect(reminderMessages(session)).toHaveLength(0);
	});

	it("restores the reminder before the first model request after session reopen", async () => {
		const requests: AgentMessage[][] = [];
		const { session, sessionManager } = await createSession([toolStub("read")], {
			initialCompactions: 2,
			restoreMessages: true,
			captureRequests: requests,
		});

		expect(reminderMessages(session)).toHaveLength(0);

		await session.agent.prompt("continue");
		await session.agent.waitForIdle();

		const reminders = reminderMessages(session);
		expect(reminders).toHaveLength(1);
		expect(JSON.stringify(reminders[0])).toContain("compacted 2 times");
		const requestText = JSON.stringify(requests[0]);
		expect(requestText).toContain("compacted 2 times");
		expect(requestText).toContain("return the result now and list what remains unchecked");
		const durableReminderEntries = sessionManager
			.getActivePathEntriesCanonical()
			.filter(entry => entry.type === "custom_message" && entry.customType === "read-only-compaction-reminder");
		expect(durableReminderEntries).toHaveLength(0);
	});

	it("does not restore the reminder after session reopen for a mutation-capable tool set", async () => {
		const requests: AgentMessage[][] = [];
		const { session } = await createSession([toolStub("write")], {
			initialCompactions: 2,
			restoreMessages: true,
			captureRequests: requests,
		});

		await session.agent.prompt("continue");
		await session.agent.waitForIdle();

		expect(reminderMessages(session)).toHaveLength(0);
		expect(JSON.stringify(requests[0])).not.toContain("return the result now and list what remains unchecked");
	});

	it("keeps the reminder out of durable history and filters restored copies", async () => {
		const { session, sessionManager, compact } = await createSession([toolStub("read")]);

		await compact(1);
		await compact(2);
		expect(reminderMessages(session)).toHaveLength(1);
		const durableReminderEntries = sessionManager
			.getActivePathEntriesCanonical()
			.filter(entry => entry.type === "custom_message" && entry.customType === "read-only-compaction-reminder");
		expect(durableReminderEntries).toHaveLength(0);

		sessionManager.appendCustomMessageEntry("read-only-compaction-reminder", "stale reminder", false);
		const restoredContext = session.buildDisplaySessionContext();
		expect(
			restoredContext.messages.some(
				message => message.role === "custom" && message.customType === "read-only-compaction-reminder",
			),
		).toBe(false);
	});
});
