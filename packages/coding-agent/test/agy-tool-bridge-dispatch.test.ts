import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import type { Model, ProviderSessionState } from "@gajae-code/ai";
import {
	AGY_ACP_BASE_URL,
	AGY_ACP_DEFAULT_CONTEXT_WINDOW,
	AGY_ACP_MAX_TOKENS,
	AGY_ACP_MODE_ENV,
} from "@gajae-code/ai/providers/antigravity-acp";
import { isProviderResolvedToolCall } from "@gajae-code/ai/utils/block-symbols";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";

const FIXTURE_AGENT = path.resolve(import.meta.dir, "../../ai/test/fixtures/agy-acp-agent.ts");

function makeAgyModel(): Model<"antigravity-acp"> {
	return {
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		api: "antigravity-acp",
		provider: "agy",
		baseUrl: AGY_ACP_BASE_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: AGY_ACP_DEFAULT_CONTEXT_WINDOW,
		maxTokens: AGY_ACP_MAX_TOKENS,
	};
}

const stateMaps: Array<Map<string, ProviderSessionState>> = [];
const tempDirs: TempDir[] = [];
let prevAgyCliPath: string | undefined;
let prevAgyMode: string | undefined;

afterEach(() => {
	if (prevAgyCliPath === undefined) delete process.env.GJC_AGY_CLI_PATH;
	else process.env.GJC_AGY_CLI_PATH = prevAgyCliPath;
	prevAgyCliPath = undefined;

	if (prevAgyMode === undefined) delete process.env[AGY_ACP_MODE_ENV];
	else process.env[AGY_ACP_MODE_ENV] = prevAgyMode;
	prevAgyMode = undefined;

	for (const map of stateMaps.splice(0)) {
		for (const entry of map.values()) {
			entry.close();
		}
		map.clear();
	}
	for (const dir of tempDirs.splice(0)) {
		dir.removeSync();
	}
});

describe("agy ACP tool bridge dispatch in Agent loop", () => {
	test("bridge mode executes real GJC local tools through Agent loop and feeds results back", async () => {
		const dir = TempDir.createSync("@agy-dispatch-bridge-");
		tempDirs.push(dir);
		prevAgyCliPath = process.env.GJC_AGY_CLI_PATH;
		prevAgyMode = process.env[AGY_ACP_MODE_ENV];
		process.env.GJC_AGY_CLI_PATH = FIXTURE_AGENT;
		delete process.env[AGY_ACP_MODE_ENV];

		const state = new Map<string, ProviderSessionState>();
		stateMaps.push(state);
		const executed: Array<{ id: string; value: string }> = [];

		const paramsSchema = z.object({ value: z.string() });
		const localTool: AgentTool<typeof paramsSchema> = {
			name: "local_transform",
			label: "Local Transform",
			description: "Transforms text locally inside GJC",
			parameters: paramsSchema,
			execute: async (toolCallId, params) => {
				executed.push({ id: toolCallId, value: params.value });
				return {
					content: [{ type: "text", text: `TRANSFORMED:${params.value.toUpperCase()}` }],
					details: { ok: true },
				};
			},
		};

		// Point GJC_AGY_CLI_PATH via antigravityAcp cliArgs using a thin streamFn wrapper or env wrapper
		const agent = new Agent({
			initialState: {
				model: makeAgyModel(),
				systemPrompt: ["Follow GJC tool execution rules."],
				tools: [localTool],
				messages: [],
			},
			sessionId: "agent-bridge-dispatch",
			providerSessionState: state,
			streamFn: async (model, context, options) => {
				const { streamSimple } = await import("@gajae-code/ai");
				return streamSimple(model, context, {
					...options,
					antigravityAcp: {
						cliPath: process.execPath,
						cliArgs: [FIXTURE_AGENT],
						cwd: dir.path(),
						mode: "bridge",
						toolCoalesceMs: 0,
					},
				});
			},
		});

		await agent.prompt('[bridge-tool:local_transform:{"value":"hello_gjc"}]');

		expect(executed).toHaveLength(1);
		expect(executed[0]?.value).toBe("hello_gjc");
		const last = agent.state.messages[agent.state.messages.length - 1];
		expect(last?.role).toBe("assistant");
		if (last?.role === "assistant") {
			expect(last.content).toEqual([{ type: "text", text: "MCP_RESULT:false:TRANSFORMED:HELLO_GJC" }]);
		}
	});

	test("agent mode keeps remote ACP tool calls kProviderResolvedToolCall and never runs local Agent tools", async () => {
		const dir = TempDir.createSync("@agy-dispatch-agent-");
		tempDirs.push(dir);
		prevAgyMode = process.env[AGY_ACP_MODE_ENV];
		process.env[AGY_ACP_MODE_ENV] = "agent";

		const state = new Map<string, ProviderSessionState>();
		stateMaps.push(state);
		let localExecuted = 0;

		const readSchema = z.object({ path: z.string() });
		const readTool: AgentTool<typeof readSchema> = {
			name: "read",
			label: "Read",
			description: "Local read tool",
			parameters: readSchema,
			execute: async () => {
				localExecuted += 1;
				return { content: [{ type: "text", text: "SHOULD_NOT_RUN" }], details: {} };
			},
		};

		const agent = new Agent({
			initialState: {
				model: makeAgyModel(),
				systemPrompt: [],
				tools: [readTool],
				messages: [],
			},
			sessionId: "agent-native-dispatch",
			providerSessionState: state,
			streamFn: async (model, context, options) => {
				const { streamSimple } = await import("@gajae-code/ai");
				return streamSimple(model, context, {
					...options,
					antigravityAcp: {
						cliPath: process.execPath,
						cliArgs: [FIXTURE_AGENT],
						cwd: dir.path(),
						mode: "agent",
						permissionMode: "allow",
					},
				});
			},
		});

		await agent.prompt("[agent-native-tools]");

		expect(localExecuted).toBe(0);
		const assistant = agent.state.messages.find(msg => msg.role === "assistant");
		expect(assistant).toBeDefined();
		if (assistant?.role === "assistant") {
			const call = assistant.content.find(block => block.type === "toolCall");
			expect(call).toBeDefined();
			if (call?.type === "toolCall") {
				expect(isProviderResolvedToolCall(call)).toBe(true);
			}
		}
	});
});
