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

function buildSession(
	model: Model,
	extraTools: AgentTool[] = [],
	options: {
		agentDir?: string;
		sessionManager?: SessionManager;
		rebuildSystemPrompt?: (toolNames: string[], tools: Map<string, AgentTool>) => Promise<{ systemPrompt: string[] }>;
	} = {},
): AgentSession {
	const readTool = makeTool("read");
	const bashTool = makeTool("bash");
	const tools = [readTool, bashTool, ...extraTools];
	const sessionManager = options.sessionManager ?? SessionManager.inMemory(tempDir.path());
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools,
			messages: options.sessionManager ? sessionManager.buildSessionContext().messages : [],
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
		...(options.agentDir ? { agentDir: options.agentDir } : {}),
		...(options.rebuildSystemPrompt ? { rebuildSystemPrompt: options.rebuildSystemPrompt } : {}),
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

	test("rejects host tool names incompatible with OpenAI function-name limits", async () => {
		for (const name of ["host.tool", "host tool", "host/tool", "a".repeat(65)]) {
			await expect(session.refreshHostTools([makeHostTool(name)])).rejects.toMatchObject({
				code: "invalid_input",
			});
			expect(session.getAllToolNames()).not.toContain(name);
			expect(() =>
				normalizeHostToolDefinitions([
					{ name, description: "Invalid host tool name", parameters: { type: "object" } },
				]),
			).toThrow();
		}
		const longest = "a".repeat(64);
		await session.refreshHostTools([makeHostTool(longest)]);
		expect(session.getActiveToolNames()).toContain(longest);
		await session.refreshHostTools([]);
	});

	test("rejects Codex wire aliases as host tool names on Codex sessions", async () => {
		const codexModel = getBundledModel("openai-codex", "gpt-5.2-codex");
		if (!codexModel) throw new Error("Expected openai-codex gpt-5.2-codex model to exist");
		expect(codexModel.api).toBe("openai-codex-responses");
		const codexSession = buildSession(codexModel);
		try {
			for (const name of ["browser_tool", "computer_tool"]) {
				await expect(codexSession.refreshHostTools([makeHostTool(name)])).rejects.toMatchObject({
					code: "invalid_input",
				});
				expect(codexSession.getAllToolNames()).not.toContain(name);
			}
			await codexSession.refreshHostTools([makeHostTool("host_board")]);
			expect(codexSession.getActiveToolNames()).toContain("host_board");
		} finally {
			await codexSession.dispose();
		}
		const collisionSession = buildSession(codexModel, [makeTool("browser")]);
		try {
			await expect(collisionSession.refreshHostTools([makeHostTool("browser_tool")])).rejects.toMatchObject({
				code: "invalid_input",
			});
			await expect(collisionSession.refreshHostTools([makeHostTool("browser")])).rejects.toMatchObject({
				code: "invalid_input",
			});
		} finally {
			await collisionSession.dispose();
		}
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

	test("fences a pending host tool install across session branching", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const userEntryId = sessionManager.appendMessage({
			role: "user",
			content: "start",
			timestamp: Date.now(),
		});
		const rebuildGate = Promise.withResolvers<void>();
		const rebuildStarted = Promise.withResolvers<void>();
		let rebuildCalls = 0;
		const branchSession = buildSession(model, [], {
			agentDir: path.join(tempDir.path(), "agent"),
			sessionManager,
			rebuildSystemPrompt: async toolNames => {
				rebuildCalls += 1;
				if (rebuildCalls === 1) {
					rebuildStarted.resolve();
					await rebuildGate.promise;
				}
				return { systemPrompt: [`tools:${toolNames.join(",")}`] };
			},
		});
		try {
			const refresh = branchSession.refreshHostTools([makeHostTool("host_old")]);
			const refreshResult = refresh.then(
				() => undefined,
				error => error,
			);
			await rebuildStarted.promise;
			const branched = await branchSession.branch(userEntryId);
			expect(branched.cancelled).toBe(false);
			rebuildGate.resolve();
			const error = await refreshResult;
			expect(error).toMatchObject({ code: "resource_gone" });
			expect(branchSession.getAllToolNames()).not.toContain("host_old");
			expect(branchSession.getActiveToolNames()).not.toContain("host_old");
			await branchSession.refreshHostTools([makeHostTool("host_new")]);
			expect(branchSession.getActiveToolNames()).toContain("host_new");
		} finally {
			rebuildGate.resolve();
			await branchSession.dispose();
		}
	});

	test("rejects a host tool refresh fenced out by a retired runtime", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const rebuildGate = Promise.withResolvers<void>();
		const rebuildStarted = Promise.withResolvers<void>();
		let rebuildCalls = 0;
		let runtimeCurrent = true;
		const fencedSession = buildSession(model, [], {
			rebuildSystemPrompt: async toolNames => {
				rebuildCalls += 1;
				if (rebuildCalls === 1) {
					rebuildStarted.resolve();
					await rebuildGate.promise;
				}
				return { systemPrompt: [`tools:${toolNames.join(",")}`] };
			},
		});
		try {
			const refresh = fencedSession.refreshHostTools([makeHostTool("host_board")], {
				isCurrent: () => runtimeCurrent,
			});
			const refreshResult = refresh.then(
				() => undefined,
				error => error,
			);
			await rebuildStarted.promise;
			runtimeCurrent = false;
			rebuildGate.resolve();
			await expect(refreshResult).resolves.toMatchObject({ code: "resource_gone" });
			expect(fencedSession.getAllToolNames()).not.toContain("host_board");
			expect(fencedSession.getActiveToolNames()).not.toContain("host_board");
		} finally {
			rebuildGate.resolve();
			await fencedSession.dispose();
		}
	});

	test("retries host tool activation after an MCP catalog update during prompt rebuild", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const rebuildGate = Promise.withResolvers<void>();
		const rebuildStarted = Promise.withResolvers<void>();
		let rebuildCalls = 0;
		const raceSession = buildSession(model, [], {
			rebuildSystemPrompt: async toolNames => {
				rebuildCalls += 1;
				if (rebuildCalls === 1) {
					rebuildStarted.resolve();
					await rebuildGate.promise;
				}
				return { systemPrompt: [`tools:${toolNames.join(",")}`] };
			},
		});
		try {
			const refresh = raceSession.refreshHostTools([makeHostTool("host_board")]);
			const refreshResult = refresh.then(
				() => undefined,
				error => error,
			);
			await rebuildStarted.promise;
			await raceSession.refreshMCPTools([], { persistMCPSelection: false });
			let settled = false;
			void refreshResult.then(() => {
				settled = true;
			});
			await Bun.sleep(0);
			expect(settled).toBe(false);
			rebuildGate.resolve();
			await expect(refreshResult).resolves.toBeUndefined();
			expect(raceSession.getAllToolNames()).toContain("host_board");
			expect(raceSession.getActiveToolNames()).toContain("host_board");
		} finally {
			rebuildGate.resolve();
			await raceSession.dispose();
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

	test("preserves an explicit active-tool selection made while host tools are refreshing", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const rebuildGate = Promise.withResolvers<void>();
		const rebuildStarted = Promise.withResolvers<void>();
		let rebuildCalls = 0;
		const explicitSession = buildSession(model, [], {
			rebuildSystemPrompt: async toolNames => {
				rebuildCalls += 1;
				if (rebuildCalls === 1) {
					rebuildStarted.resolve();
					await rebuildGate.promise;
				}
				return { systemPrompt: [`tools:${toolNames.join(",")}`] };
			},
		});
		try {
			const refresh = explicitSession.refreshHostTools([makeHostTool("host_board")]);
			const refreshResult = refresh.then(
				() => undefined,
				error => error,
			);
			await rebuildStarted.promise;
			await explicitSession.setActiveToolsByName(["read"], { persistMCPSelection: false });
			expect(explicitSession.getActiveToolNames()).toEqual(["read"]);
			rebuildGate.resolve();
			await expect(refreshResult).resolves.toBeUndefined();
			expect(explicitSession.getActiveToolNames()).toEqual(["read", "host_board"]);
			expect(explicitSession.getActiveToolNames()).not.toContain("bash");
		} finally {
			rebuildGate.resolve();
			await explicitSession.dispose();
		}
	});
});
