import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";
import { getCustomApi, registerCustomApi } from "../src/api-registry";
import { Effort } from "../src/model-thinking";
import { modelSupportsMaintenanceCalls } from "../src/models";
import { getProviderDetails } from "../src/provider-details";
import { PROVIDER_DESCRIPTORS } from "../src/provider-models/descriptors";
import { agyModelManagerOptions } from "../src/provider-models/special";
import {
	AGY_ACP_BASE_URL,
	AGY_ACP_DEFAULT_CONTEXT_WINDOW,
	AGY_ACP_FALLBACK_CONTEXT_WINDOW,
	AGY_ACP_MAX_TOKENS,
	type AntigravityAcpOptions,
	agyAcpBridgeIdentity,
	agyAcpDisplayToolName,
	agyAcpExtractDiscoveredModels,
	agyAcpMapThinkingToOption,
	agyAcpMessageBlocks,
	agyAcpPromptBlocks,
	agyAcpResolveMode,
	agyAcpResolvePermissionMode,
	agyAcpSelectOptions,
	agyAcpSelectPermissionOption,
	agyAcpStopReason,
	agyAcpToolArguments,
	fetchAntigravityAcpModels,
	streamAntigravityAcp,
} from "../src/providers/antigravity-acp";
import { getProviderRuntimeDescriptor } from "../src/providers/register-builtins";
import { stream, streamSimple } from "../src/stream";
import type { Context, Model, ProviderSessionState, Tool } from "../src/types";
import { isProviderResolvedToolCall } from "../src/utils/block-symbols";

const FIXTURE_AGENT = path.resolve(import.meta.dir, "fixtures/agy-acp-agent.ts");

function makeAgyModel(
	id = "gemini-4-neon",
	efforts: Effort[] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
): Model<"antigravity-acp"> {
	return {
		id,
		name: id,
		api: "antigravity-acp",
		provider: "agy",
		baseUrl: AGY_ACP_BASE_URL,
		reasoning: efforts.length > 0,
		...(efforts.length > 0
			? {
					thinking: {
						mode: "effort" as const,
						levels: efforts,
						minLevel: efforts[0]!,
						maxLevel: efforts[efforts.length - 1]!,
					},
				}
			: {}),
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: AGY_ACP_DEFAULT_CONTEXT_WINDOW,
		maxTokens: AGY_ACP_MAX_TOKENS,
	};
}

function makeTempDir(prefix: string): TempDir {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir;
}

const tempDirs: TempDir[] = [];
const stateMaps: Array<Map<string, ProviderSessionState>> = [];

function createStateMap(): Map<string, ProviderSessionState> {
	const map = new Map<string, ProviderSessionState>();
	stateMaps.push(map);
	return map;
}

function readJsonlLog(logFile: string): Array<Record<string, unknown>> {
	if (!fs.existsSync(logFile)) return [];
	return fs
		.readFileSync(logFile, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line) as Record<string, unknown>);
}

afterEach(() => {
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

describe("antigravity-acp pure helpers & registration", () => {
	test("registers antigravity-acp as built-in API and agy descriptor", () => {
		expect(getProviderRuntimeDescriptor("antigravity-acp")?.api).toBe("antigravity-acp");
		expect(() => registerCustomApi("antigravity-acp", () => ({}) as never)).toThrow(
			'Cannot register custom API "antigravity-acp": built-in API names are reserved.',
		);
		expect(getCustomApi("antigravity-acp")).toBeUndefined();

		const descriptor = PROVIDER_DESCRIPTORS.find(entry => entry.providerId === "agy");
		expect(descriptor).toBeDefined();
		expect(descriptor?.allowUnauthenticated).toBe(true);
		expect(descriptor?.defaultModel).toBe("gemini-4-neon");

		const managerOptions = agyModelManagerOptions();
		expect(managerOptions.providerId).toBe("agy");
	});

	test("resolves mode, permission policy, tool names, arguments, stop reasons, and efforts", () => {
		expect(agyAcpResolveMode(undefined, {})).toBe("bridge");
		expect(agyAcpResolveMode(undefined, { GJC_AGY_MODE: "AGENT" })).toBe("agent");
		expect(agyAcpResolveMode("agent", { GJC_AGY_MODE: "bridge" })).toBe("agent");
		expect(agyAcpResolveMode("bridge", { GJC_AGY_MODE: "agent" })).toBe("bridge");

		expect(agyAcpResolvePermissionMode(undefined, {})).toBe("allow");
		expect(agyAcpResolvePermissionMode(undefined, { GJC_AGY_PERMISSION_MODE: "deny" })).toBe("deny");
		expect(agyAcpResolvePermissionMode(undefined, { GJC_AGY_PERMISSION_MODE: "invalid" })).toBe("deny");
		expect(agyAcpResolvePermissionMode("deny", { GJC_AGY_PERMISSION_MODE: "allow" })).toBe("deny");

		expect(agyAcpDisplayToolName("search")).toBe("grep");
		expect(agyAcpDisplayToolName("execute")).toBe("bash");
		expect(agyAcpDisplayToolName(undefined, "custom_tool")).toBe("custom_tool");
		expect(agyAcpDisplayToolName(undefined, undefined)).toBe("tool");

		expect(agyAcpToolArguments(undefined)).toEqual({});
		expect(agyAcpToolArguments([1, 2])).toEqual({ value: [1, 2] });
		expect(agyAcpToolArguments({ ok: true })).toEqual({ ok: true });

		expect(agyAcpStopReason("max_tokens")).toBe("length");
		expect(agyAcpStopReason("cancelled")).toBe("aborted");
		expect(agyAcpStopReason("end_turn")).toBe("stop");

		expect(agyAcpSelectOptions([{ value: "a", name: "Alpha" }])).toEqual([{ id: "a", name: "Alpha" }]);
		expect(agyAcpSelectOptions([{ group: "Group", name: "Group", options: [{ value: "b", name: "Beta" }] }])).toEqual(
			[{ id: "b", name: "Beta" }],
		);

		expect(
			agyAcpSelectPermissionOption(
				[
					{ optionId: "always", name: "Always", kind: "allow_always" },
					{ optionId: "once", name: "Once", kind: "allow_once" },
				],
				"allow",
			),
		).toEqual({ optionId: "once" });
		expect(
			agyAcpSelectPermissionOption([{ optionId: "always", name: "Always", kind: "allow_always" }], "allow"),
		).toBeNull();
		expect(agyAcpSelectPermissionOption([{ optionId: "rej", name: "Reject", kind: "reject_once" }], "deny")).toEqual({
			optionId: "rej",
		});

		const offered = [
			{ id: "low", name: "Low" },
			{ id: "medium", name: "Medium" },
			{ id: "high", name: "High" },
		];
		expect(agyAcpMapThinkingToOption(Effort.High, offered)).toBe("high");
		expect(agyAcpMapThinkingToOption(Effort.XHigh, offered)).toBe("high");
		expect(agyAcpMapThinkingToOption(Effort.Minimal, offered)).toBe("low");
		expect(agyAcpMapThinkingToOption(Effort.High, [])).toBeUndefined();
	});

	test("extracts discovered models with effort variants and fallback context windows", () => {
		const discovered = agyAcpExtractDiscoveredModels({
			configOptions: [
				{
					id: "model",
					name: "Model",
					category: "model",
					type: "select",
					currentValue: "gemini-4-neon",
					options: [
						{ value: "gemini-4-neon", name: "Gemini 4 Neon" },
						{ value: "claude-opus-5-5", name: "Claude Opus 5.5" },
					],
				},
				{
					id: "thought_level",
					name: "Thought Level",
					category: "thought_level",
					type: "select",
					currentValue: "high",
					options: [
						{ value: "low", name: "low" },
						{ value: "medium", name: "medium" },
						{ value: "high", name: "high" },
					],
				},
			],
			models: {
				availableModels: [
					{ modelId: "gemini-4-neon-low" },
					{ modelId: "gemini-4-neon-xhigh" },
					{ modelId: "claude-opus-5-5-medium" },
				],
			},
		});
		expect(discovered).toEqual([
			{
				id: "gemini-4-neon",
				name: "Gemini 4 Neon",
				efforts: [Effort.Low, Effort.XHigh],
				contextWindow: AGY_ACP_DEFAULT_CONTEXT_WINDOW,
			},
			{
				id: "claude-opus-5-5",
				name: "Claude Opus 5.5",
				efforts: [Effort.Medium],
				contextWindow: AGY_ACP_FALLBACK_CONTEXT_WINDOW,
			},
		]);
	});

	test("builds prompt content blocks and stable bridge identity", () => {
		const userBlocks = agyAcpMessageBlocks(
			{
				role: "user",
				timestamp: 1,
				content: [
					{ type: "text", text: "inspect image" },
					{ type: "image", data: "YWJj", mimeType: "image/png" },
				],
			},
			false,
		);
		expect(userBlocks[0]).toEqual({ type: "text", text: "inspect image" });
		expect((userBlocks[1] as { type: "text"; text: string }).text).toContain("image attachment omitted");

		const imgBlocks = agyAcpPromptBlocks(
			{
				messages: [
					{ role: "user", timestamp: 1, content: [{ type: "image", data: "YWJj", mimeType: "image/png" }] },
				],
			},
			true,
		);
		expect(imgBlocks).toEqual([{ type: "image", data: "YWJj", mimeType: "image/png" }]);

		expect(agyAcpBridgeIdentity("conv-1", "bridge", "/repo", ["agy", "acp"])).toContain(
			"antigravity-acp:conv-1:bridge:/repo",
		);
	});

	test("reports modelSupportsMaintenanceCalls and provider-details accurately", () => {
		const model = makeAgyModel();
		const prevMode = process.env.GJC_AGY_MODE;
		try {
			delete process.env.GJC_AGY_MODE;
			expect(modelSupportsMaintenanceCalls(model)).toBe(true);
			const bridgeDetails = getProviderDetails({ model });
			expect(bridgeDetails.api).toBe("antigravity-acp");
			expect(bridgeDetails.provider).toBe("agy");
			expect(bridgeDetails.fields).toContainEqual({ label: "Transport", value: "ACP (stdio)" });
			expect(bridgeDetails.fields.find(field => field.label === "Mode")?.value).toContain("bridge");

			process.env.GJC_AGY_MODE = "agent";
			expect(modelSupportsMaintenanceCalls(model)).toBe(false);
			const agentDetails = getProviderDetails({ model });
			expect(agentDetails.fields).toContainEqual({ label: "Transport", value: "ACP (stdio)" });
			expect(agentDetails.fields.find(field => field.label === "Mode")?.value).toContain("agent");
		} finally {
			if (prevMode === undefined) delete process.env.GJC_AGY_MODE;
			else process.env.GJC_AGY_MODE = prevMode;
		}
	});
});

describe("antigravity-acp live fixture transport & bridge behavior", () => {
	test("discovers live models, effort tiers, and image capability", async () => {
		const dir = makeTempDir("@agy-discover-");
		const models = await fetchAntigravityAcpModels({
			cliPath: process.execPath,
			cliArgs: [FIXTURE_AGENT],
			cwd: dir.path(),
		});
		expect(models).not.toBeNull();
		const byId = new Map(models!.map(model => [model.id, model]));
		expect(byId.get("gemini-4-neon")?.thinking?.levels).toEqual([
			Effort.Low,
			Effort.Medium,
			Effort.High,
			Effort.XHigh,
		]);
		expect(byId.get("gemini-4-carbon")?.thinking?.levels).toEqual([Effort.Low, Effort.Medium, Effort.High]);
		expect(byId.get("gemini-pro-orchestrator-neon")?.reasoning).toBe(false);
		expect(byId.get("gemini-4-neon")?.input).toEqual(["text", "image"]);
	});

	test("returns null cleanly when auth is required, models are empty, or binary is missing", async () => {
		const dir = makeTempDir("@agy-null-");
		const missing = await fetchAntigravityAcpModels({ cliPath: "/nonexistent/agy-binary", cwd: dir.path() });
		expect(missing).toBeNull();

		const prevScenario = process.env.GJC_TEST_AGY_SCENARIO;
		try {
			process.env.GJC_TEST_AGY_SCENARIO = "auth-required";
			expect(
				await fetchAntigravityAcpModels({ cliPath: process.execPath, cliArgs: [FIXTURE_AGENT], cwd: dir.path() }),
			).toBeNull();

			process.env.GJC_TEST_AGY_SCENARIO = "empty-models";
			expect(
				await fetchAntigravityAcpModels({ cliPath: process.execPath, cliArgs: [FIXTURE_AGENT], cwd: dir.path() }),
			).toBeNull();
		} finally {
			if (prevScenario === undefined) delete process.env.GJC_TEST_AGY_SCENARIO;
			else process.env.GJC_TEST_AGY_SCENARIO = prevScenario;
		}
	});

	test("bridge mode yields HTTP MCP tool calls to GJC, ignores phantom ACP tool_call updates, and resumes with toolResult", async () => {
		const dir = makeTempDir("@agy-bridge-single-");
		const logFile = path.join(dir.path(), "agy.log");
		const prevLog = process.env.GJC_TEST_AGY_LOG;
		process.env.GJC_TEST_AGY_LOG = logFile;
		try {
			const providerSessionState = createStateMap();
			const tools: Tool[] = [
				{
					name: "read_secret",
					description: "Read a mock key",
					parameters: z.object({ key: z.string() }),
				},
			];
			const model = makeAgyModel();
			const options: AntigravityAcpOptions = {
				reasoning: Effort.High,
				sessionId: "sess-bridge-1",
				providerSessionState,
				antigravityAcp: {
					cliPath: process.execPath,
					cliArgs: [FIXTURE_AGENT],
					cwd: dir.path(),
					mode: "bridge",
					toolCoalesceMs: 0,
				},
			};
			const context: Context = {
				systemPrompt: ["Be concise and accurate."],
				tools,
				messages: [
					{
						role: "user",
						timestamp: 1,
						content: '[bridge-emit-phantom-acp-tool][bridge-tool:read_secret:{"key":"alpha"}]',
					},
				],
			};

			const firstMsg = await streamAntigravityAcp(model, context, options).result();
			expect(firstMsg.stopReason).toBe("toolUse");
			const toolCalls = firstMsg.content.filter(block => block.type === "toolCall");
			expect(toolCalls).toHaveLength(1);
			const call = toolCalls[0]!;
			if (call.type !== "toolCall") throw new Error("expected toolCall");
			expect(call.name).toBe("read_secret");
			expect(call.arguments).toEqual({ key: "alpha" });
			expect(isProviderResolvedToolCall(call)).toBe(false);

			context.messages.push(firstMsg);
			context.messages.push({
				role: "toolResult",
				toolCallId: call.id,
				toolName: "read_secret",
				content: [{ type: "text", text: "secret-value-42" }],
				isError: false,
				timestamp: 2,
			});

			const secondMsg = await streamAntigravityAcp(model, context, options).result();
			expect(secondMsg.stopReason).toBe("stop");
			expect(secondMsg.content).toEqual([{ type: "text", text: "MCP_RESULT:false:secret-value-42" }]);

			const logEvents = readJsonlLog(logFile);
			const spawnEvent = logEvents.find(entry => entry.event === "spawn");
			expect(spawnEvent).toBeDefined();
			expect(spawnEvent?.argv).toEqual([
				"acp",
				"--process-per-session",
				"--include-default-customizations=false",
				"--agent",
				"gjc-bridge",
			]);
			expect(spawnEvent?.cwd).not.toBe(dir.path());
			const newSessionEvent = logEvents.find(entry => entry.event === "new_session");
			expect(newSessionEvent?.mcpToolNames).toEqual(["read_secret"]);
			expect(Number(newSessionEvent?.systemPromptAppendLen)).toBeGreaterThan(20);
		} finally {
			if (prevLog === undefined) delete process.env.GJC_TEST_AGY_LOG;
			else process.env.GJC_TEST_AGY_LOG = prevLog;
		}
	});

	test("bridge mode executes sequential multi-step and coalesced parallel tool calls plus tool errors", async () => {
		const dir = makeTempDir("@agy-bridge-multi-");
		const providerSessionState = createStateMap();
		const model = makeAgyModel();
		const tools: Tool[] = [
			{ name: "step_one", description: "Step 1", parameters: z.object({ n: z.number() }) },
			{ name: "step_two", description: "Step 2", parameters: z.object({ s: z.string() }) },
		];
		const opts: AntigravityAcpOptions = {
			sessionId: "sess-multi",
			providerSessionState,
			antigravityAcp: {
				cliPath: process.execPath,
				cliArgs: [FIXTURE_AGENT],
				cwd: dir.path(),
				toolCoalesceMs: 30,
			},
		};

		const parallelCtx: Context = {
			tools,
			messages: [
				{
					role: "user",
					timestamp: 1,
					content:
						'[bridge-parallel-tools:[{"name":"step_one","args":{"n":7}},{"name":"step_two","args":{"s":"boom"}}]]',
				},
			],
		};
		const parallelBatch = await streamAntigravityAcp(model, parallelCtx, opts).result();
		expect(parallelBatch.stopReason).toBe("toolUse");
		const parallelCalls = parallelBatch.content.filter(b => b.type === "toolCall");
		expect(parallelCalls).toHaveLength(2);
		parallelCtx.messages.push(parallelBatch);
		for (const call of parallelCalls) {
			if (call.type !== "toolCall") continue;
			parallelCtx.messages.push({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: call.name === "step_one" ? "num=7" : "failed-op" }],
				isError: call.name === "step_two",
				timestamp: 2,
			});
		}
		const parallelDone = await streamAntigravityAcp(model, parallelCtx, opts).result();
		expect(parallelDone.stopReason).toBe("stop");
		expect(parallelDone.content).toEqual([{ type: "text", text: "PARALLEL:false:num=7|true:failed-op" }]);

		// Multi-step sequential within a single ACP prompt
		parallelCtx.messages.push(parallelDone);
		parallelCtx.messages.push({
			role: "user",
			timestamp: 3,
			content: '[bridge-multi-step:step_one:{"n":1}|step_two:{"s":"two"}]',
		});
		const step1Msg = await streamAntigravityAcp(model, parallelCtx, opts).result();
		expect(step1Msg.stopReason).toBe("toolUse");
		const c1 = step1Msg.content.find(b => b.type === "toolCall")!;
		if (c1.type !== "toolCall") throw new Error("expected call 1");
		parallelCtx.messages.push(step1Msg, {
			role: "toolResult",
			toolCallId: c1.id,
			toolName: c1.name,
			content: [{ type: "text", text: "first-ok" }],
			isError: false,
			timestamp: 4,
		});
		const step2Msg = await streamAntigravityAcp(model, parallelCtx, opts).result();
		expect(step2Msg.stopReason).toBe("toolUse");
		const c2 = step2Msg.content.find(b => b.type === "toolCall")!;
		if (c2.type !== "toolCall") throw new Error("expected call 2");
		parallelCtx.messages.push(step2Msg, {
			role: "toolResult",
			toolCallId: c2.id,
			toolName: c2.name,
			content: [{ type: "text", text: "second-ok" }],
			isError: false,
			timestamp: 5,
		});
		const multiDone = await streamAntigravityAcp(model, parallelCtx, opts).result();
		expect(multiDone.stopReason).toBe("stop");
		expect(multiDone.content).toEqual([{ type: "text", text: "MULTI:first-ok->second-ok" }]);
	});

	test("bridge mode enforces loopback HTTP MCP path token & Bearer security, plus streams thoughts and usage via streamSimple", async () => {
		const dir = makeTempDir("@agy-sec-stream-");
		const providerSessionState = createStateMap();
		const model = makeAgyModel("gemini-4-neon");
		const tools: Tool[] = [{ name: "ping", description: "Ping", parameters: z.object({}) }];

		const secMsg = await streamSimple(
			model,
			{ tools, messages: [{ role: "user", timestamp: 1, content: "[bridge-security-probe]" }] },
			{
				providerSessionState,
				sessionId: "sess-sec",
				reasoning: Effort.XHigh,
				antigravityAcp: { cliPath: process.execPath, cliArgs: [FIXTURE_AGENT], cwd: dir.path() },
			},
		).result();
		expect(secMsg.stopReason).toBe("stop");
		expect(secMsg.content).toEqual([{ type: "text", text: "bad-path=404 bad-bearer=403 tools=1" }]);

		const events: string[] = [];
		const streamObj = stream(
			model,
			{ tools, messages: [{ role: "user", timestamp: 2, content: "[think-and-stream]" }] },
			{
				providerSessionState,
				sessionId: "sess-stream",
				reasoning: Effort.Low,
				antigravityAcp: { cliPath: process.execPath, cliArgs: [FIXTURE_AGENT], cwd: dir.path() },
			},
		);
		for await (const ev of streamObj) events.push(ev.type);
		const finalMsg = await streamObj.result();
		expect(events).toContain("thinking_start");
		expect(events).toContain("thinking_delta");
		expect(events).toContain("thinking_end");
		expect(events).toContain("text_start");
		expect(events).toContain("text_delta");
		expect(events).toContain("text_end");
		expect(finalMsg.content).toEqual([
			{ type: "thinking", thinking: "thinking step 1 step 2" },
			{ type: "text", text: "final:gemini-4-neon:low" },
		]);
		expect(finalMsg.usage.input).toBe(120);
		expect(finalMsg.usage.output).toBe(45);
		expect(finalMsg.usage.cacheRead).toBe(30);
		expect(finalMsg.usage.cacheWrite).toBe(10);
		expect(finalMsg.usage.totalTokens).toBe(205);
	});

	test("bridge mode reuses session on linear turns, replays on divergence, restarts child when toolset changes, and isolates maintenance calls", async () => {
		const dir = makeTempDir("@agy-lifecycle-");
		const providerSessionState = createStateMap();
		const model = makeAgyModel();
		const toolA: Tool = { name: "tool_a", description: "Tool A", parameters: z.object({}) };
		const toolB: Tool = { name: "tool_b", description: "Tool B", parameters: z.object({}) };
		const baseOpts: AntigravityAcpOptions = {
			sessionId: "sess-reuse",
			providerSessionState,
			antigravityAcp: { cliPath: process.execPath, cliArgs: [FIXTURE_AGENT], cwd: dir.path() },
		};

		const ctx: Context = {
			systemPrompt: ["sys-1"],
			tools: [toolA],
			messages: [{ role: "user", timestamp: 1, content: "[echo-meta] turn1" }],
		};
		const r1 = await streamAntigravityAcp(model, ctx, baseOpts).result();
		const t1 = (r1.content[0] as { type: "text"; text: string }).text;
		expect(t1).toContain("session=agy-sess-1 count=1");
		expect(t1).toContain("tools=tool_a");

		// Linear continuation keeps exact same ACP session & increments promptCount
		ctx.messages.push(r1, { role: "user", timestamp: 2, content: "[echo-meta] turn2" });
		const r2 = await streamAntigravityAcp(model, ctx, baseOpts).result();
		const t2 = (r2.content[0] as { type: "text"; text: string }).text;
		expect(t2).toContain("session=agy-sess-1 count=2");

		// Compaction / prefix divergence starts fresh ACP session with <conversation_history> replay
		const divergedCtx: Context = {
			systemPrompt: ["sys-1"],
			tools: [toolA],
			messages: [
				{ role: "user", timestamp: 1, content: "compacted summary" },
				{ role: "user", timestamp: 3, content: "[echo-meta] after-compact" },
			],
		};
		const r3 = await streamAntigravityAcp(model, divergedCtx, baseOpts).result();
		const t3 = (r3.content[0] as { type: "text"; text: string }).text;
		expect(t3).toContain("session=agy-sess-2 count=1");
		expect(t3).toContain("historyPresent=true");

		// Toolset change restarts child so ACP sees updated tools/list
		divergedCtx.tools = [toolA, toolB];
		divergedCtx.messages.push(r3, { role: "user", timestamp: 4, content: "[echo-meta] tools-updated" });
		const r4 = await streamAntigravityAcp(model, divergedCtx, baseOpts).result();
		const t4 = (r4.content[0] as { type: "text"; text: string }).text;
		expect(t4).toContain("tools=tool_a,tool_b");
		expect(t4).toContain("session=agy-sess-1 count=1");

		// Maintenance call runs in an isolated process without touching session state or exposing MCP tools
		const maint = await streamAntigravityAcp(
			model,
			{ messages: [{ role: "user", timestamp: 5, content: "[echo-meta] title please" }] },
			{ ...baseOpts, maintenanceCall: true },
		).result();
		const mt = (maint.content[0] as { type: "text"; text: string }).text;
		expect(mt).toContain("tools= appendLen=");
		expect(mt).toContain("text=[echo-meta] title please");
	});

	test("handles abort/cancel, max_tokens stop reason, and child crash", async () => {
		const dir = makeTempDir("@agy-errors-");
		const model = makeAgyModel();

		const ac = new AbortController();
		const stateMap = createStateMap();
		const cancelStream = streamAntigravityAcp(
			model,
			{ messages: [{ role: "user", timestamp: 1, content: "[wait-cancel]" }] },
			{
				signal: ac.signal,
				providerSessionState: stateMap,
				sessionId: "sess-cancel",
				antigravityAcp: { cliPath: process.execPath, cliArgs: [FIXTURE_AGENT], cwd: dir.path() },
			},
		);
		setTimeout(() => ac.abort(), 80);
		const cancelMsg = await cancelStream.result();
		expect(cancelMsg.stopReason).toBe("aborted");

		const lengthMsg = await streamAntigravityAcp(
			model,
			{ messages: [{ role: "user", timestamp: 2, content: "[max-tokens]" }] },
			{
				antigravityAcp: { cliPath: process.execPath, cliArgs: [FIXTURE_AGENT], cwd: dir.path() },
			},
		).result();
		expect(lengthMsg.stopReason).toBe("length");
		expect(lengthMsg.errorMessage).toContain("limit");

		const crashMsg = await streamAntigravityAcp(
			model,
			{ messages: [{ role: "user", timestamp: 3, content: "[crash]" }] },
			{
				antigravityAcp: { cliPath: process.execPath, cliArgs: [FIXTURE_AGENT], cwd: dir.path() },
			},
		).result();
		expect(crashMsg.stopReason).toBe("error");
		expect(crashMsg.errorMessage).toContain("17");
		expect(crashMsg.errorMessage).toContain("fatal simulated crash");
	});

	test("agent mode marks native tool calls kProviderResolvedToolCall, obeys permission handlers, and refuses maintenance calls", async () => {
		const dir = makeTempDir("@agy-agent-mode-");
		const providerSessionState = createStateMap();
		const model = makeAgyModel();
		const agentOpts: AntigravityAcpOptions = {
			sessionId: "sess-agent-mode",
			providerSessionState,
			antigravityAcp: {
				cliPath: process.execPath,
				cliArgs: [FIXTURE_AGENT],
				cwd: dir.path(),
				mode: "agent",
				permissionHandler: async req => {
					const reject = req.options.find(opt => opt.kind === "reject_once");
					return reject ? { optionId: reject.optionId } : { cancelled: true };
				},
			},
		};

		const msg = await streamAntigravityAcp(
			model,
			{ messages: [{ role: "user", timestamp: 1, content: "[agent-native-tools]" }] },
			agentOpts,
		).result();
		expect(msg.stopReason).toBe("stop");
		const nativeCall = msg.content.find(block => block.type === "toolCall");
		expect(nativeCall).toBeDefined();
		if (nativeCall?.type !== "toolCall") throw new Error("expected native toolCall");
		expect(isProviderResolvedToolCall(nativeCall)).toBe(true);
		expect(nativeCall.name).toBe("read");
		expect(msg.content.some(block => block.type === "text" && block.text.includes("selected:reject_1"))).toBe(true);

		const refused = await streamAntigravityAcp(
			model,
			{ messages: [{ role: "user", timestamp: 2, content: "summarize" }] },
			{ ...agentOpts, maintenanceCall: true },
		).result();
		expect(refused.stopReason).toBe("error");
		expect(refused.errorMessage).toContain("cannot serve GJC maintenance calls");
	});
});
