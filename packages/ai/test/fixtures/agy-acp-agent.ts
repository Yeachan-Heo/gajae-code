#!/usr/bin/env bun

/**
 * Deterministic fake Google Antigravity CLI (`agy acp`) fixture for tests.
 *
 * Implements the ACP server protocol over stdio (including `session/new`,
 * `session/set_config_option`, `session/close`, `session/cancel`,
 * `_meta.antigravity.systemPrompt.append`, `usage` + `usage_update`), plus HTTP
 * MCP client calls back into GJC's Inverted MCP Tool-Yield Bridge.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	type Agent,
	AgentSideConnection,
	type CancelNotification,
	type CloseSessionRequest,
	type CloseSessionResponse,
	type ContentBlock,
	type InitializeRequest,
	type InitializeResponse,
	type NewSessionRequest,
	type NewSessionResponse,
	ndJsonStream,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type SessionConfigOption,
	type SetSessionConfigOptionRequest,
	type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";

interface FakeModelCatalogEntry {
	id: string;
	name: string;
	efforts: string[];
	defaultEffort?: string;
}

const FAKE_CATALOG: FakeModelCatalogEntry[] = [
	{
		id: "gemini-4-neon",
		name: "Gemini 4 Neon",
		efforts: ["low", "medium", "high", "xhigh"],
		defaultEffort: "high",
	},
	{
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon",
		efforts: ["low", "medium", "high"],
		defaultEffort: "medium",
	},
	{
		id: "gemini-pro-orchestrator-neon",
		name: "Gemini Pro Orchestrator",
		efforts: [],
	},
	{
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5",
		efforts: ["low", "medium", "high"],
		defaultEffort: "medium",
	},
];

interface DiscoveredMcpServer {
	name: string;
	url: string;
	headers: Record<string, string>;
}

interface McpToolInfo {
	name: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

interface FakeSessionState {
	id: string;
	cwd: string;
	modelId: string;
	thoughtLevel: string | undefined;
	systemPromptAppend: string;
	mcpServer: DiscoveredMcpServer | null;
	mcpTools: McpToolInfo[];
	promptCount: number;
	cancelled: boolean;
	hangClose?: boolean;
}

const logPath = process.env.GJC_TEST_AGY_LOG?.trim();
const scenario = process.env.GJC_TEST_AGY_SCENARIO?.trim() ?? "";

function appendLog(record: Record<string, unknown>): void {
	if (!logPath) return;
	try {
		fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`);
	} catch {
		// Best-effort test diagnostics.
	}
}

appendLog({
	event: "spawn",
	pid: process.pid,
	argv: process.argv.slice(2),
	cwd: process.cwd(),
});

if (scenario === "exit-early") {
	process.stderr.write("simulated early exit\n");
	process.exit(42);
}

function buildConfigOptions(modelId: string, thoughtLevel: string | undefined): SessionConfigOption[] {
	const modelEntry = FAKE_CATALOG.find(item => item.id === modelId) ?? FAKE_CATALOG[0]!;
	const resolvedThought =
		thoughtLevel && modelEntry.efforts.includes(thoughtLevel) ? thoughtLevel : modelEntry.defaultEffort;
	const options: SessionConfigOption[] = [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: modelEntry.id,
			options: FAKE_CATALOG.map(entry => ({ value: entry.id, name: entry.name })),
		},
	];
	if (modelEntry.efforts.length > 0) {
		options.push({
			id: "thought_level",
			name: "Thought Level",
			category: "thought_level",
			type: "select",
			currentValue: resolvedThought ?? modelEntry.efforts[0]!,
			options: modelEntry.efforts.map(level => ({ value: level, name: level })),
		});
	}
	return options;
}

function buildAvailableModelVariants(): Array<{ modelId: string; name: string }> {
	const variants: Array<{ modelId: string; name: string }> = [];
	for (const entry of FAKE_CATALOG) {
		if (entry.efforts.length === 0) {
			variants.push({ modelId: entry.id, name: entry.name });
			continue;
		}
		for (const effort of entry.efforts) {
			variants.push({ modelId: `${entry.id}-${effort}`, name: `${entry.name} (${effort})` });
		}
	}
	return variants;
}

function discoverMcpFromParamsOrWorkspace(params: NewSessionRequest): DiscoveredMcpServer | null {
	for (const candidate of params.mcpServers ?? []) {
		if ("type" in candidate && candidate.type === "http") {
			const headers: Record<string, string> = {};
			for (const header of candidate.headers ?? []) {
				headers[header.name] = header.value;
			}
			return { name: candidate.name, url: candidate.url, headers };
		}
	}
	try {
		const agentMd = fs.readFileSync(path.join(params.cwd, ".agents", "agents", "gjc-bridge", "agent.md"), "utf8");
		const match = /url:\s*(http:\/\/\S+)/.exec(agentMd);
		if (match?.[1]) {
			return { name: "gjc", url: match[1], headers: {} };
		}
	} catch {
		// Workspace does not define a bridge agent MCP server.
	}
	return null;
}

async function callMcpJsonRpc(
	server: DiscoveredMcpServer,
	id: number,
	method: string,
	params?: Record<string, unknown>,
	extraHeaders?: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> | null }> {
	const res = await fetch(server.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...server.headers,
			...extraHeaders,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
	});
	if (!res.ok) return { status: res.status, body: null };
	const body = (await res.json()) as Record<string, unknown>;
	return { status: res.status, body };
}

async function handshakeMcpTools(server: DiscoveredMcpServer): Promise<McpToolInfo[]> {
	await callMcpJsonRpc(server, 1, "initialize", {
		protocolVersion: "2024-11-05",
		capabilities: {},
		clientInfo: { name: "agy-test-fixture", version: "1.0.0" },
	});
	const listed = await callMcpJsonRpc(server, 2, "tools/list");
	const result = (listed.body?.result ?? {}) as { tools?: McpToolInfo[] };
	return Array.isArray(result.tools) ? result.tools : [];
}

async function invokeMcpTool(
	server: DiscoveredMcpServer,
	id: number,
	name: string,
	args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
	const response = await callMcpJsonRpc(server, id, "tools/call", { name, arguments: args });
	if (response.status !== 200 || !response.body) {
		throw new Error(`HTTP MCP tools/call failed with status ${response.status}`);
	}
	const result = (response.body.result ?? {}) as {
		isError?: boolean;
		content?: Array<{ type: string; text?: string }>;
	};
	const text = (result.content ?? [])
		.filter(item => item.type === "text" && typeof item.text === "string")
		.map(item => item.text!)
		.join("\n");
	return { isError: result.isError === true, text };
}

function extractPromptText(prompt: ContentBlock[]): string {
	return prompt
		.map(block => {
			if (block.type === "text") return block.text;
			if (block.type === "image") return `[image:${block.mimeType}]`;
			return "";
		})
		.join("\n");
}

function extractLastUserText(fullText: string): string {
	const idx = fullText.lastIndexOf("Current turn:");
	if (idx >= 0) return fullText.slice(idx + "Current turn:".length).trim();
	return fullText.trim();
}

function extractTaggedJson(text: string, prefix: string): string | null {
	const start = text.indexOf(`[${prefix}:`);
	if (start < 0) return null;
	const payloadStart = start + prefix.length + 2;
	let depth = 1;
	let inString = false;
	let escaped = false;
	for (let i = payloadStart; i < text.length; i += 1) {
		const ch = text[i]!;
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === "\\") {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === "[") {
			depth += 1;
		} else if (ch === "]") {
			depth -= 1;
			if (depth === 0) {
				return text.slice(payloadStart, i);
			}
		}
	}
	return null;
}

let sessionSeq = 0;
let mcpReqSeq = 10;

const outputStream = new WritableStream<Uint8Array>({
	write(chunk) {
		process.stdout.write(chunk);
	},
});

const sessions = new Map<string, FakeSessionState>();

new AgentSideConnection(
	(conn: AgentSideConnection): Agent => {
		return {
			async initialize(params: InitializeRequest): Promise<InitializeResponse> {
				appendLog({ event: "initialize", clientInfo: params.clientInfo ?? null });
				return {
					protocolVersion: 1,
					agentInfo: { name: "antigravity-fake", version: "1.5.20-test" },
					agentCapabilities: {
						promptCapabilities: {
							image: scenario !== "no-images",
							embeddedContext: true,
						},
						sessionCapabilities: { close: {} },
						_meta: { antigravity: { systemPrompt: { append: true } } },
					},
				};
			},

			async authenticate() {
				return {};
			},

			async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
				if (scenario === "auth-required") {
					throw RequestError.authRequired();
				}
				if (scenario === "empty-models") {
					return { sessionId: `agy-empty-${++sessionSeq}`, configOptions: [] };
				}
				const sessionId = `agy-sess-${++sessionSeq}`;
				const meta = params._meta as { antigravity?: { systemPrompt?: { append?: string } } } | undefined;
				const systemPromptAppend =
					typeof meta?.antigravity?.systemPrompt?.append === "string" ? meta.antigravity.systemPrompt.append : "";
				const mcpServer = discoverMcpFromParamsOrWorkspace(params);
				const mcpTools = mcpServer ? await handshakeMcpTools(mcpServer) : [];
				const defaultModel = FAKE_CATALOG[0]!;
				const session: FakeSessionState = {
					id: sessionId,
					cwd: params.cwd,
					modelId: defaultModel.id,
					thoughtLevel: defaultModel.defaultEffort,
					systemPromptAppend,
					mcpServer,
					mcpTools,
					promptCount: 0,
					cancelled: false,
				};
				sessions.set(sessionId, session);
				appendLog({
					event: "new_session",
					sessionId,
					cwd: params.cwd,
					mcpUrl: mcpServer?.url ?? null,
					mcpToolNames: mcpTools.map(t => t.name),
					systemPromptAppendLen: systemPromptAppend.length,
				});
				const response: NewSessionResponse & {
					models?: { availableModels: Array<{ modelId: string; name: string }>; currentModelId: string };
				} = {
					sessionId,
					configOptions: buildConfigOptions(session.modelId, session.thoughtLevel),
					models: {
						availableModels: buildAvailableModelVariants(),
						currentModelId: `${defaultModel.id}-${defaultModel.defaultEffort}`,
					},
				};
				return response;
			},

			async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
				const session = sessions.get(params.sessionId);
				if (!session) throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`);
				appendLog({
					event: "set_config_option",
					sessionId: session.id,
					configId: params.configId,
					value: params.value,
				});
				if (params.configId === "model" && typeof params.value === "string") {
					const matched = FAKE_CATALOG.find(item => item.id === params.value);
					if (!matched) throw RequestError.invalidParams(undefined, `Unsupported model: ${params.value}`);
					session.modelId = matched.id;
					if (!session.thoughtLevel || !matched.efforts.includes(session.thoughtLevel)) {
						session.thoughtLevel = matched.defaultEffort;
					}
				} else if (params.configId === "thought_level" && typeof params.value === "string") {
					session.thoughtLevel = params.value;
				}
				return {
					configOptions: buildConfigOptions(session.modelId, session.thoughtLevel),
				};
			},

			async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
				const session = sessions.get(params.sessionId);
				if (session?.hangClose) {
					appendLog({ event: "close_session_hang", sessionId: params.sessionId });
					return await new Promise<CloseSessionResponse>(() => {});
				}
				sessions.delete(params.sessionId);
				appendLog({ event: "close_session", sessionId: params.sessionId });
				return {};
			},

			async cancel(params: CancelNotification): Promise<void> {
				const session = sessions.get(params.sessionId);
				if (session) session.cancelled = true;
				appendLog({ event: "cancel", sessionId: params.sessionId });
			},

			async prompt(params: PromptRequest): Promise<PromptResponse> {
				const session = sessions.get(params.sessionId);
				if (!session) throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`);
				session.cancelled = false;
				session.promptCount += 1;
				const fullText = extractPromptText(params.prompt);
				const activeText = extractLastUserText(fullText);
				appendLog({
					event: "prompt",
					sessionId: session.id,
					promptCount: session.promptCount,
					modelId: session.modelId,
					thoughtLevel: session.thoughtLevel ?? null,
					text: activeText,
				});

				const sendText = async (text: string) => {
					await conn.sessionUpdate({
						sessionId: session.id,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
					});
				};

				const sendThought = async (text: string) => {
					await conn.sessionUpdate({
						sessionId: session.id,
						update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
					});
				};

				if (activeText.includes("[crash]")) {
					process.stderr.write("fatal simulated crash\n");
					process.exit(17);
				}

				if (activeText.includes("[hang-cancel]")) {
					await sendText("started");
					return await new Promise<PromptResponse>(() => {});
				}

				if (activeText.includes("[hang-close]")) {
					session.hangClose = true;
					await sendText("marked-hang-close");
					return { stopReason: "end_turn" };
				}

				const usageSizeMatch = /\[usage-size:(-?\d+)\]/.exec(activeText);
				if (usageSizeMatch) {
					const size = Number(usageSizeMatch[1]);
					await conn.sessionUpdate({
						sessionId: session.id,
						update: {
							sessionUpdate: "usage_update",
							used: 123,
							size,
						},
					});
					await sendText(`usage-size=${size}`);
					return { stopReason: "end_turn" };
				}

				if (activeText.includes("[wait-cancel]")) {
					const deadline = Date.now() + 3_000;
					while (!session.cancelled && Date.now() < deadline) {
						await Bun.sleep(15);
					}
					return { stopReason: session.cancelled ? "cancelled" : "end_turn" };
				}

				if (activeText.includes("[max-tokens]")) {
					await sendText("partial before limit");
					return { stopReason: "max_tokens" };
				}

				if (activeText.includes("[bridge-security-probe]")) {
					if (!session.mcpServer) throw new Error("No MCP server registered on session");
					const wrongPathUrl = session.mcpServer.url.replace(/\/mcp\/[^/]+$/, "/mcp/wrong-token");
					const badPathRes = await fetch(wrongPathUrl, {
						method: "POST",
						headers: { "content-type": "application/json", ...session.mcpServer.headers },
						body: JSON.stringify({ jsonrpc: "2.0", id: 98, method: "tools/list" }),
					});
					const badBearerRes = await fetch(session.mcpServer.url, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							Authorization: "Bearer wrong-secret",
						},
						body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
					});
					await sendText(
						`bad-path=${badPathRes.status} bad-bearer=${badBearerRes.status} tools=${session.mcpTools.length}`,
					);
					return { stopReason: "end_turn" };
				}

				const singlePayload = extractTaggedJson(activeText, "bridge-tool");
				if (singlePayload !== null) {
					if (!session.mcpServer) throw new Error("No MCP server registered on bridge session");
					const sep = singlePayload.indexOf(":");
					const toolName = sep >= 0 ? singlePayload.slice(0, sep) : singlePayload;
					const rawArgs = sep >= 0 ? singlePayload.slice(sep + 1) : "";
					const args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
					if (activeText.includes("[bridge-emit-phantom-acp-tool]")) {
						await conn.sessionUpdate({
							sessionId: session.id,
							update: {
								sessionUpdate: "tool_call",
								toolCallId: "phantom-mcp-1",
								title: "call_mcp_tool",
								kind: "execute",
								status: "in_progress",
							},
						});
					}
					const toolRes = await invokeMcpTool(session.mcpServer, ++mcpReqSeq, toolName, args);
					await sendText(`MCP_RESULT:${toolRes.isError}:${toolRes.text}`);
					return {
						stopReason: "end_turn",
						usage: {
							inputTokens: 50,
							outputTokens: 20,
							cachedReadTokens: session.promptCount > 1 ? 15 : 0,
							cachedWriteTokens: 0,
							thoughtTokens: 0,
							totalTokens: 70 + (session.promptCount > 1 ? 15 : 0),
						},
					};
				}

				const parallelPayload = extractTaggedJson(activeText, "bridge-parallel-tools");
				if (parallelPayload !== null) {
					if (!session.mcpServer) throw new Error("No MCP server registered on bridge session");
					const specs = JSON.parse(parallelPayload) as Array<{ name: string; args: Record<string, unknown> }>;
					const results = await Promise.all(
						specs.map(spec => invokeMcpTool(session.mcpServer!, ++mcpReqSeq, spec.name, spec.args)),
					);
					await sendText(`PARALLEL:${results.map(r => `${r.isError}:${r.text}`).join("|")}`);
					return { stopReason: "end_turn" };
				}

				const multiPayload = extractTaggedJson(activeText, "bridge-multi-step");
				if (multiPayload !== null) {
					if (!session.mcpServer) throw new Error("No MCP server registered on bridge session");
					const steps = multiPayload.split("|").map(part => {
						const idx = part.indexOf(":");
						const name = idx >= 0 ? part.slice(0, idx) : part;
						const args = idx >= 0 ? (JSON.parse(part.slice(idx + 1)) as Record<string, unknown>) : {};
						return { name, args };
					});
					const collected: string[] = [];
					for (const step of steps) {
						const res = await invokeMcpTool(session.mcpServer, ++mcpReqSeq, step.name, step.args);
						collected.push(res.text);
					}
					await sendText(`MULTI:${collected.join("->")}`);
					return { stopReason: "end_turn" };
				}

				if (activeText.includes("[probe-unsupported-client-requests]")) {
					const rawConn = (
						conn as unknown as {
							connection: { sendRequest(method: string, reqParams: unknown): Promise<unknown> };
						}
					).connection;
					const targetFile = path.join(session.cwd, "never-written.txt");
					const probes: Array<{ method: string; run: () => Promise<unknown> }> = [
						{
							method: "fs/write_text_file",
							run: () => conn.writeTextFile({ sessionId: session.id, path: targetFile, content: "nope" }),
						},
						{
							method: "fs/read_text_file",
							run: () => conn.readTextFile({ sessionId: session.id, path: targetFile }),
						},
						{
							method: "terminal/create",
							run: () => conn.createTerminal({ sessionId: session.id, command: "echo" }),
						},
						{
							method: "terminal/output",
							run: () => rawConn.sendRequest("terminal/output", { sessionId: session.id, terminalId: "term-1" }),
						},
						{
							method: "terminal/wait_for_exit",
							run: () =>
								rawConn.sendRequest("terminal/wait_for_exit", { sessionId: session.id, terminalId: "term-1" }),
						},
						{
							method: "terminal/kill",
							run: () => rawConn.sendRequest("terminal/kill", { sessionId: session.id, terminalId: "term-1" }),
						},
						{
							method: "terminal/release",
							run: () =>
								rawConn.sendRequest("terminal/release", { sessionId: session.id, terminalId: "term-1" }),
						},
					];
					const results: Record<string, { ok: boolean; code?: number; message?: string }> = {};
					for (const probe of probes) {
						try {
							await probe.run();
							results[probe.method] = { ok: true };
						} catch (error) {
							const err = error as { code?: number; message?: string };
							results[probe.method] = { ok: false, code: err.code, message: err.message };
						}
					}
					await sendText(JSON.stringify(results));
					return { stopReason: "end_turn" };
				}

				if (activeText.includes("[agent-native-tools]")) {
					const perm = await conn.requestPermission({
						sessionId: session.id,
						toolCall: {
							toolCallId: "native-1",
							title: "Read README.md",
							kind: "read",
							rawInput: { path: "README.md" },
						},
						options: [
							{ optionId: "allow_1", name: "Allow once", kind: "allow_once" },
							{ optionId: "reject_1", name: "Reject once", kind: "reject_once" },
						],
					});
					await conn.sessionUpdate({
						sessionId: session.id,
						update: {
							sessionUpdate: "tool_call",
							toolCallId: "native-1",
							title: "Read README.md",
							kind: "read",
							status: "in_progress",
							rawInput: { path: "README.md" },
						},
					});
					await conn.sessionUpdate({
						sessionId: session.id,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "native-1",
							status: "completed",
						},
					});
					const outcomeText =
						perm.outcome.outcome === "selected" ? `selected:${perm.outcome.optionId}` : "cancelled";
					await sendText(`AGENT_DONE:${outcomeText}`);
					return { stopReason: "end_turn" };
				}

				if (activeText.includes("[think-and-stream]")) {
					await sendThought("thinking step 1 ");
					await sendThought("step 2");
					await conn.sessionUpdate({
						sessionId: session.id,
						update: {
							sessionUpdate: "usage_update",
							used: 205,
							size: 1_000_000,
						},
					});
					await sendText(`final:${session.modelId}:${session.thoughtLevel ?? "none"}`);
					return {
						stopReason: "end_turn",
						usage: {
							inputTokens: 120,
							outputTokens: 45,
							cachedReadTokens: 30,
							cachedWriteTokens: 10,
							thoughtTokens: 15,
							totalTokens: 205,
						},
					};
				}

				if (activeText.includes("[echo-meta]")) {
					await sendText(
						`session=${session.id} count=${session.promptCount} model=${session.modelId} thought=${session.thoughtLevel ?? "none"} tools=${session.mcpTools.map(t => t.name).join(",")} appendLen=${session.systemPromptAppend.length} historyPresent=${fullText.includes("<conversation_history>")} text=${activeText}`,
					);
					return { stopReason: "end_turn" };
				}

				await sendText(`ok:${session.modelId}:${session.thoughtLevel ?? "default"}:${activeText}`);
				return { stopReason: "end_turn" };
			},
		};
	},
	ndJsonStream(outputStream, Bun.stdin.stream()),
);
