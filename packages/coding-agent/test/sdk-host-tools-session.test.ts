import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import type { Model } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { EditTool } from "@gajae-code/coding-agent/edit";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";
import { normalizeHostToolDefinitions } from "../src/sdk/host";

let tempDir: TempDir;
let authStorage: AuthStorage | undefined;
let modelRegistry: ModelRegistry;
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

function buildSession(model: Model, extraTools: AgentTool[] = []): AgentSession {
	const readTool = makeTool("read");
	const bashTool = makeTool("bash");
	const tools = [readTool, bashTool, ...extraTools];
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		streamFn: () => new AssistantMessageEventStream(),
	});
	return new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
}

beforeEach(async () => {
	tempDir = TempDir.createSync("@gjc-sdk-host-tools-");
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	session = buildSession(model);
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

	test("deactivates an automatically active host tool replaced by a hidden definition", async () => {
		await session.refreshHostTools([makeHostTool("host_board")]);
		expect(session.getActiveToolNames()).toContain("host_board");
		const replacement = makeHostTool("host_board", { hidden: true });
		await session.refreshHostTools([replacement]);
		expect(session.getAllToolNames()).toContain("host_board");
		expect(session.getActiveToolNames()).not.toContain("host_board");
		expect(session.getAllToolNames()).toContain("host_board");
	});

	test("serializes overlapping host tool refreshes in call order", async () => {
		const first = makeHostTool("host_first");
		const second = makeHostTool("host_second");
		await session.refreshHostTools([first]);
		await Promise.all([session.refreshHostTools([]), session.refreshHostTools([second])]);
		expect(session.getActiveToolNames()).toContain("host_second");
		expect(session.getActiveToolNames()).not.toContain("host_first");
	});

	test("rejects mixed-case host tool names before installation", async () => {
		await expect(session.refreshHostTools([makeHostTool("hostBoard")])).rejects.toMatchObject({
			code: "invalid_input",
		});
		expect(session.getAllToolNames()).not.toContain("hostBoard");
		expect(session.getAllToolNames()).not.toContain("hostboard");
		expect(() =>
			normalizeHostToolDefinitions([
				{ name: "hostBoard", description: "Mixed case host tool", parameters: { type: "object" } },
			]),
		).toThrow("lowercase");
	});

	test("rejects host tool names reserved by the active model provider", async () => {
		const opencodeModel = getBundledModel("opencode-go", "muse-spark-1.3-contributor");
		if (!opencodeModel) throw new Error("Expected opencode-go muse-spark-1.3-contributor model to exist");
		expect(opencodeModel.api).toBe("openai-responses");
		const providerSession = buildSession(opencodeModel);
		try {
			await expect(providerSession.refreshHostTools([makeHostTool("web_search")])).rejects.toMatchObject({
				code: "invalid_input",
			});
			expect(providerSession.getAllToolNames()).not.toContain("web_search");
			await providerSession.refreshHostTools([makeHostTool("host_board")]);
			expect(providerSession.getActiveToolNames()).toContain("host_board");
		} finally {
			await providerSession.dispose();
		}
	});

	test("rejects host tool names colliding with model-facing custom wire aliases", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const editTool = new EditTool(
			{
				cwd: tempDir.path(),
				enableLsp: false,
				settings: Settings.isolated({}),
			} as never,
			"apply_patch",
		);
		expect(editTool.customWireName).toBe("apply_patch");
		const editSession = buildSession(model, [editTool as unknown as AgentTool]);
		try {
			expect(editSession.getActiveToolNames()).toContain("edit");
			await expect(editSession.refreshHostTools([makeHostTool("apply_patch")])).rejects.toMatchObject({
				code: "invalid_input",
			});
			expect(editSession.getAllToolNames()).not.toContain("apply_patch");
		} finally {
			await editSession.dispose();
		}
	});
});
