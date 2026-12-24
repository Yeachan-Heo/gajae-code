import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { getBundledModel, z } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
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

async function createSession(tools: AgentTool[]) {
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

	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["test"],
			tools,
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
	});
	cleanup.push(async () => {
		await session.dispose();
		await session.modelRegistry.dispose();
	});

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
	return session
		.buildDisplaySessionContext()
		.messages.filter(message => message.role === "custom" && message.customType === "read-only-compaction-reminder");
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
});
