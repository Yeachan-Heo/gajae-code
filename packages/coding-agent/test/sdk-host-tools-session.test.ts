import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";

let tempDir: TempDir;
let authStorage: AuthStorage | undefined;
let session: AgentSession;

function makeTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} fixture`,
		parameters: z.object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: name }] }),
	};
}

function makeHostTool(name: string, options: { hidden?: boolean } = {}): AgentTool {
	return {
		name,
		label: name,
		description: `${name} host fixture`,
		parameters: z.object({ value: z.string() }),
		hidden: options.hidden,
		execute: async (_toolCallId, params) => ({
			content: [{ type: "text" as const, text: String((params as { value?: unknown }).value ?? "") }],
		}),
	};
}

beforeEach(async () => {
	tempDir = TempDir.createSync("@gjc-sdk-host-tools-");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const readTool = makeTool("read");
	const bashTool = makeTool("bash");
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools: [readTool, bashTool],
			messages: [],
		},
		convertToLlm,
		streamFn: () => new AssistantMessageEventStream(),
	});
	session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
		toolRegistry: new Map([
			[readTool.name, readTool],
			[bashTool.name, bashTool],
		]),
	});
});

afterEach(async () => {
	await session.dispose();
	authStorage?.close();
	authStorage = undefined;
	tempDir.removeSync();
});

describe("AgentSession SDK host tool refresh", () => {
	test("installs replacements and removes host tools from the active set", async () => {
		const first = makeHostTool("host_board");
		await session.refreshHostTools([first]);
		expect(session.getAllToolNames()).toContain("host_board");
		expect(session.getActiveToolNames()).toContain("host_board");
		const installed = session.getToolByName("host_board");
		expect(installed).toBeDefined();
		expect(await installed!.execute("call-1", { value: "hello" })).toEqual({
			content: [{ type: "text", text: "hello" }],
		});

		const replacement = makeHostTool("host_tests");
		await session.refreshHostTools([replacement]);
		expect(session.getAllToolNames()).not.toContain("host_board");
		expect(session.getActiveToolNames()).not.toContain("host_board");
		expect(session.getActiveToolNames()).toContain("host_tests");

		await session.refreshHostTools([]);
		expect(session.getAllToolNames()).not.toContain("host_tests");
		expect(session.getActiveToolNames()).not.toContain("host_tests");
		expect(session.getActiveToolNames()).toEqual(["read", "bash"]);
	});

	test("keeps hidden host tools registered but inactive and rejects collisions", async () => {
		await session.refreshHostTools([makeHostTool("host_hidden", { hidden: true })]);
		expect(session.getAllToolNames()).toContain("host_hidden");
		expect(session.getActiveToolNames()).not.toContain("host_hidden");

		await expect(session.refreshHostTools([makeHostTool("read")])).rejects.toMatchObject({
			code: "invalid_input",
		});
		await expect(session.refreshHostTools([makeHostTool("ask")])).rejects.toMatchObject({
			code: "invalid_input",
		});
		await expect(
			session.refreshHostTools([makeHostTool("duplicate"), makeHostTool("duplicate")]),
		).rejects.toMatchObject({ code: "invalid_input" });
	});
});
