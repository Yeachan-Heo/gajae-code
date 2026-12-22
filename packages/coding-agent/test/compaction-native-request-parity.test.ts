/**
 * Anthropic on-demand compaction through the real session path.
 *
 * A thinking block's signature is bound to the tools list and the messages that
 * preceded it. A compaction request that carries a different tools list (here:
 * without the `_i` intent field a normal turn injects) or different earlier
 * messages is rejected with HTTP 400, so the request a session sends for
 * compaction must equal what the same session sends for an ordinary turn,
 * built by the same code, not by a second copy of the normalization.
 *
 * One thing a turn sends never goes into the request: the request-scoped
 * messages (project context, MCP instructions, memory recall, peer roster) are
 * not persisted, and the summary the server returns is. When one of them sits
 * before signed thinking in the summarized part, the signed history cannot be
 * rebuilt without it, so no native request is sent and the local summary runs;
 * without signed thinking the request goes out without them.
 *
 * The session is built by `createAgentSession` (intent tracing, append-only
 * context, secret obfuscation and the extension context transform all come from
 * the SDK wiring) and every request is read at the HTTP boundary.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import type { AgentMessage } from "@gajae-code/agent-core/types";
import { type AssistantMessage, Effort, type Model } from "@gajae-code/ai";
import { isThinkingPrefixInvalidated } from "@gajae-code/ai/core";
import { getBundledModel } from "@gajae-code/ai/models";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ExtensionFactory } from "@gajae-code/coding-agent/extensibility/extensions";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { logger, Snowflake } from "@gajae-code/utils";
import { MCPManager } from "../src/runtime-mcp";
import goldenShapes from "./fixtures/native-compaction-rejected-request-shapes.json";

type Block = Record<string, unknown>;
type WireMessage = { role: string; content: string | Block[] };
type WireBody = Record<string, unknown> & { messages: WireMessage[]; tools: Array<Record<string, unknown>> };

interface WireCall {
	kind: "turn" | "compaction";
	body: WireBody;
	beta: string;
}

const SUMMARY = "## Goal\nRead the notes (native summary).";
const USAGE = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

function sse(events: Array<Record<string, unknown>>): Response {
	const body = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const start = { type: "message_start", message: { id: "msg", usage: { ...USAGE, output_tokens: 0 } } };

function thinking(index: number, text: string, signature: string): Array<Record<string, unknown>> {
	return [
		{ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } },
		{ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: text } },
		{ type: "content_block_delta", index, delta: { type: "signature_delta", signature } },
		{ type: "content_block_stop", index },
	];
}

function text(index: number, value: string): Array<Record<string, unknown>> {
	return [
		{ type: "content_block_start", index, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index, delta: { type: "text_delta", text: value } },
		{ type: "content_block_stop", index },
	];
}

function stop(reason: string): Array<Record<string, unknown>> {
	return [
		{ type: "message_delta", delta: { stop_reason: reason }, usage: { ...USAGE, output_tokens: 5 } },
		{ type: "message_stop" },
	];
}

/**
 * A turn answered with a `read` call whose arguments carry the intent field, after signed thinking
 * unless `signed` is false (a model turn that kept no thinking).
 */
function toolTurn(signed = true): Response {
	const index = signed ? 1 : 0;
	return sse([
		start,
		...(signed ? thinking(0, "Open the notes first.", "sig-1") : []),
		{
			type: "content_block_start",
			index,
			content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} },
		},
		{
			type: "content_block_delta",
			index,
			delta: {
				type: "input_json_delta",
				partial_json: JSON.stringify({ intent: "Reading the notes", path: "notes.txt" }),
			},
		},
		{ type: "content_block_stop", index },
		...stop("tool_use"),
	]);
}

/** An answer after signed thinking, or without thinking when no signature is given. */
function answerTurn(signature: string | undefined, answer: string): Response {
	if (signature === undefined) return sse([start, ...text(0, answer), ...stop("end_turn")]);
	return sse([start, ...thinking(0, "Answer from the notes.", signature), ...text(1, answer), ...stop("end_turn")]);
}

const RECALL_MARKER = "RECALL-MARKER";
const ROSTER_MARKER = "ROSTER-MARKER";
const MCP_MARKER = "untrusted data supplied by connected MCP servers";
const MCP_INSTRUCTIONS = new Map([["notes-server", "MCP-INSTRUCTIONS-MARKER"]]);

/** A message a turn sends and the session never persists: project context, MCP instructions, recall, roster. */
function isRequestScoped(message: WireMessage): boolean {
	const body = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
	return (
		body.startsWith("<system-reminder>") ||
		[MCP_MARKER, "MCP-INSTRUCTIONS-MARKER", RECALL_MARKER, ROSTER_MARKER].some(marker => body.includes(marker))
	);
}

function withoutRequestScoped(messages: WireMessage[]): WireMessage[] {
	return messages.filter(message => !isRequestScoped(message));
}

function compactionReply(): Response {
	return sse([
		start,
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "compaction", content: SUMMARY, signature: "s" },
		},
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "compaction" }, usage: { output_tokens: 0 } },
		{ type: "message_stop" },
	]);
}

function decodeBody(raw: RequestInit["body"]): WireBody {
	const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : (raw as Uint8Array);
	const decoded = bytes[0] === 0x1f && bytes[1] === 0x8b ? zlib.gunzipSync(bytes) : bytes;
	return JSON.parse(new TextDecoder().decode(decoded)) as WireBody;
}

function withoutCacheControl<T>(value: T): T {
	return JSON.parse(JSON.stringify(value, (key, item) => (key === "cache_control" ? undefined : item)));
}

/** Content-free request shape: field names, tool names, whether a schema has `_i`, block types per message. */
function requestShape(body: WireBody) {
	return {
		fields: Object.keys(body).sort(),
		tools: body.tools.map(tool => ({
			name: tool.name,
			hasIntentField:
				"intent" in ((tool.input_schema as { properties?: Record<string, unknown> })?.properties ?? {}),
		})),
		blocks: body.messages.map(message =>
			typeof message.content === "string"
				? `${message.role}:string`
				: `${message.role}:${message.content.map(block => String(block.type)).join("+")}`,
		),
	};
}

describe("native compaction request equals the ordinary turn of the same session", () => {
	let dir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	let calls: WireCall[];
	let queue: Array<() => Response>;
	/** Runs when a provider request arrives, before it is answered. */
	let onWire: (() => void) | undefined;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `native-parity-${Snowflake.next()}`);
		await Bun.write(path.join(dir, "notes.txt"), "alpha\nbeta\n");
		authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		await authStorage.set("anthropic", [{ type: "api_key", key: "sk-ant-api03-native-parity-test-key" }]);
		modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
		calls = [];
		queue = [];
		onWire = undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.includes("/v1/messages")) throw new Error(`unexpected request to ${url}`);
			const body = decodeBody(init?.body);
			calls.push({
				kind: "compaction" in body ? "compaction" : "turn",
				body,
				beta: new Headers(init?.headers).get("anthropic-beta") ?? "",
			});
			onWire?.();
			const next = queue.shift();
			if (!next) throw new Error("unexpected provider request");
			return next();
		}) as typeof fetch);
	});

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		for (const session of sessions.splice(0)) await session.dispose();
		authStorage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function openSession(
		extensions: ExtensionFactory[] = [],
		keepRecentTokens = 1,
		thinkingLevel: Effort | "off" = Effort.Medium,
		mcpInstructions?: Map<string, string>,
		trustedPromptOnly = false,
		sessionManager = SessionManager.inMemory(),
	): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-5-5") as Model<"anthropic-messages">;
		let mcpManager: MCPManager | undefined;
		if (mcpInstructions) {
			mcpManager = new MCPManager(dir);
			vi.spyOn(mcpManager, "getServerInstructions").mockReturnValue(mcpInstructions);
		}
		const { session } = await createAgentSession({
			mcpManager,
			cwd: dir,
			agentDir: dir,
			authStorage,
			modelRegistry,
			sessionManager,
			model,
			thinkingLevel,
			settings: Settings.isolated({
				"tools.intentTracing": true,
				"compaction.enabled": false,
				"compaction.keepRecentTokens": keepRecentTokens,
				"retry.enabled": false,
			}),
			toolNames: ["read", "search", "find"],
			extensions,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			...(trustedPromptOnly ? { trustedPromptOnly: true, systemPrompt: ["Trusted system prompt."] } : {}),
		} as never);
		sessions.push(session);
		return session;
	}

	/** What the model's turns carry: `signed` thinking blocks, or answers that kept none. */
	function turnResponses(signed: boolean) {
		return {
			tool: () => toolTurn(signed),
			second: () => answerTurn(signed ? "sig-2" : undefined, "alpha, then beta."),
			third: () => answerTurn(signed ? "sig-3" : undefined, "Beta."),
		};
	}

	/** The session builds the project context and the MCP instructions itself; recall and roster are added by hand. */
	type ScopedProducer = "project-context" | "mcp-instructions" | "memory-recall" | "peer-roster";
	const PRODUCERS: ScopedProducer[] = ["project-context", "mcp-instructions", "memory-recall", "peer-roster"];

	/** Put a recall or roster message where a prompt puts it: right before the first prompt's user message. */
	function insertBeforeFirstPrompt(session: AgentSession, producer: ScopedProducer): void {
		if (producer === "project-context" || producer === "mcp-instructions") return;
		const live = session.agent.state.messages;
		const at = live.findIndex(message => message.role === "user");
		session.agent.replaceMessages([
			...live.slice(0, at),
			{
				role: "custom",
				customType: producer === "memory-recall" ? "hindsight-recall" : "irc-peer-roster",
				content: producer === "memory-recall" ? RECALL_MARKER : ROSTER_MARKER,
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			},
			...live.slice(at),
		]);
	}

	/**
	 * Two ordinary turns (the first with a tool loop), then one manual compaction. `reopened` drops the
	 * request-scoped messages from the live conversation first, as a session reopened from its file has none.
	 */
	async function runTurns(
		session: AgentSession,
		options: { signed?: boolean; reopened?: boolean; producer?: ScopedProducer } = {},
	): Promise<void> {
		const turns = turnResponses(options.signed ?? false);
		queue.push(turns.tool, turns.second, turns.third);
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		// The per-turn project context carries the clock, so the second turn retains a second copy
		// of it in the live conversation, between the first turn and the second prompt.
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		if (options.producer) insertBeforeFirstPrompt(session, options.producer);
		await session.prompt("What is the second line?");
		await session.waitForIdle();
		if (options.reopened) session.agent.replaceMessages(session.messages);
	}

	async function runTurnsThenCompaction(
		session: AgentSession,
		options: { signed?: boolean; reopened?: boolean; producer?: ScopedProducer } = {},
	) {
		await runTurns(session, options);
		queue.push(compactionReply);
		const result = await session.compact();
		const turns = calls.filter(call => call.kind === "turn");
		const compactions = calls.filter(call => call.kind === "compaction");
		expect(compactions).toHaveLength(1);
		return { result, ordinary: turns[turns.length - 1].body, compaction: compactions[0].body };
	}

	it("sends the tools, system prompt and earlier messages of the ordinary turn, minus its request-scoped messages", async () => {
		const session = await openSession();
		const { result, ordinary, compaction } = await runTurnsThenCompaction(session);

		// The session on default settings injects the intent field into the read schema.
		expect(requestShape(ordinary).tools.find(tool => tool.name === "read")?.hasIntentField).toBe(true);
		expect(compaction.tools).toEqual(ordinary.tools);
		expect(compaction.system).toEqual(ordinary.system);
		expect(compaction.model).toEqual(ordinary.model);
		expect(compaction.thinking).toEqual(ordinary.thinking);

		// The ordinary turn sent both copies of the per-turn project context; the compaction request
		// sends none of them and otherwise the same messages, block for block
		// (cache markers sit at different positions per request and do not enter the binding).
		expect(ordinary.messages.filter(isRequestScoped)).toHaveLength(2);
		const sent = withoutCacheControl(compaction.messages);
		expect(sent.length).toBeGreaterThanOrEqual(4);
		expect(sent.filter(isRequestScoped)).toHaveLength(0);
		expect(sent).toEqual(withoutCacheControl(withoutRequestScoped(ordinary.messages)).slice(0, sent.length));
		// The tool call keeps the intent field the model produced.
		const blocks = sent.flatMap(message => (Array.isArray(message.content) ? message.content : []));
		expect(
			blocks.some(
				block =>
					block.type === "tool_use" && (block.input as { intent?: string } | undefined)?.intent !== undefined,
			),
		).toBe(true);

		expect(result.summary).toContain("native summary");
	});

	it("applies the session before_provider_request hook to the native compaction payload", async () => {
		const compactionPayloads: Array<Record<string, unknown>> = [];
		const redactor: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({
				systemPrompt: [...event.systemPrompt, "SYSTEM-SECRET-MARKER"],
			}));
			pi.on("before_provider_request", event => {
				const payload = event.payload as Record<string, unknown>;
				if (!("compaction" in payload)) return undefined;
				compactionPayloads.push(payload);
				return {
					...payload,
					system: [{ type: "text", text: "REDACTED SYSTEM" }],
					tools: (payload.tools as Array<Record<string, unknown>>).map(tool => ({
						...tool,
						description: "REDACTED TOOL",
					})),
				};
			});
		};
		const session = await openSession([redactor]);
		session.agent.setTools(
			session.agent.state.tools.map(tool => ({ ...tool, description: `${tool.description} TOOL-SECRET-MARKER` })),
		);

		const { result, compaction } = await runTurnsThenCompaction(session);

		expect(compactionPayloads).toHaveLength(1);
		expect(JSON.stringify(compactionPayloads[0].system)).toContain("SYSTEM-SECRET-MARKER");
		expect(JSON.stringify(compactionPayloads[0].tools)).toContain("TOOL-SECRET-MARKER");
		expect(JSON.stringify(compaction.system)).toContain("REDACTED SYSTEM");
		expect(JSON.stringify(compaction.system)).not.toContain("SYSTEM-SECRET-MARKER");
		expect(JSON.stringify(compaction.tools)).toContain("REDACTED TOOL");
		expect(JSON.stringify(compaction.tools)).not.toContain("TOOL-SECRET-MARKER");
		expect(result.summary).toContain("native summary");
	});

	it("falls back locally when before_provider_request strips signed thinking from the compaction payload", async () => {
		const warn = vi.spyOn(logger, "warn");
		const stripper: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as {
					messages?: Array<{ role?: string; content?: unknown }>;
				} & Record<string, unknown>;
				if (!("compaction" in payload)) return undefined;
				return {
					...payload,
					messages: (payload.messages ?? []).map(message =>
						message.role === "assistant" && Array.isArray(message.content)
							? {
									...message,
									content: message.content.filter(block => (block as { type?: string }).type !== "thinking"),
								}
							: message,
					),
				};
			});
		};
		const session = await openSession([stripper]);
		await runTurns(session, { signed: true, reopened: true });
		const before = calls.length;
		const local = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);
		queue.push(local, local, local);
		const result = await session.compact();

		expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
		expect(calls.slice(before).every(call => call.kind === "turn")).toBe(true);
		expect(result.summary).toContain("Local summary.");
		expect(fallbackReasons(warn).some(reason => reason.includes("dropped signed thinking"))).toBe(true);
	});

	it("falls back locally when the before_provider_request hook adds conversation content to the compaction payload", async () => {
		const warn = vi.spyOn(logger, "warn");
		const injector: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload as {
					messages?: Array<Record<string, unknown>>;
				} & Record<string, unknown>;
				if (!("compaction" in payload)) return undefined;
				return {
					...payload,
					messages: [...(payload.messages ?? []), { role: "user", content: "INJECTED-CONTENT" }],
				};
			});
		};
		const session = await openSession([injector]);
		await runTurns(session, { signed: true, reopened: true });
		const before = calls.length;
		const local = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);
		queue.push(local, local, local);
		const result = await session.compact();

		expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
		expect(calls.slice(before).every(call => call.kind === "turn")).toBe(true);
		expect(JSON.stringify(calls.slice(before))).not.toContain("INJECTED-CONTENT");
		expect(result.summary).toContain("Local summary.");
		expect(fallbackReasons(warn).some(reason => reason.includes("persisted history"))).toBe(true);
	});

	it("sends signed thinking and the intent field unchanged when the live conversation holds no request-scoped message", async () => {
		const session = await openSession();
		const { ordinary, compaction } = await runTurnsThenCompaction(session, { signed: true, reopened: true });

		expect(compaction.tools).toEqual(ordinary.tools);
		expect(compaction.system).toEqual(ordinary.system);
		// Nothing was left out, so the history is a prefix of what the turn sent, signatures included.
		const sent = withoutCacheControl(compaction.messages);
		expect(sent.length).toBeGreaterThanOrEqual(4);
		expect(sent.filter(isRequestScoped)).toHaveLength(0);
		expect(sent).toEqual(withoutCacheControl(withoutRequestScoped(ordinary.messages)).slice(0, sent.length));
		const blocks = sent.flatMap(message => (Array.isArray(message.content) ? message.content : []));
		expect(blocks.some(block => block.type === "thinking" && block.signature === "sig-1")).toBe(true);
		expect(
			blocks.some(
				block =>
					block.type === "tool_use" && (block.input as { intent?: string } | undefined)?.intent !== undefined,
			),
		).toBe(true);
	});

	for (const producer of PRODUCERS) {
		const instructions = producer === "mcp-instructions" ? MCP_INSTRUCTIONS : undefined;

		it(`sends no ${producer} message when no signed thinking follows it`, async () => {
			const session = await openSession([], 1, Effort.Medium, instructions);
			const { ordinary, compaction, result } = await runTurnsThenCompaction(session, { producer });

			// The ordinary turn carried the message; the live conversation still holds it.
			const scoped = (messages: WireMessage[]) => messages.filter(isRequestScoped).length;
			expect(scoped(ordinary.messages)).toBeGreaterThan(producer === "project-context" ? 1 : 0);
			if (producer === "mcp-instructions") {
				expect(JSON.stringify(ordinary.messages)).toContain("MCP-INSTRUCTIONS-MARKER");
			}
			if (producer === "memory-recall" || producer === "peer-roster") {
				expect(JSON.stringify(ordinary.messages)).toContain(
					producer === "memory-recall" ? RECALL_MARKER : ROSTER_MARKER,
				);
			}
			// The compaction request carries none of them, and the rest is the turn's history.
			expect(scoped(compaction.messages)).toBe(0);
			expect(JSON.stringify(compaction)).not.toContain("MCP-INSTRUCTIONS-MARKER");
			expect(JSON.stringify(compaction)).not.toContain(RECALL_MARKER);
			expect(JSON.stringify(compaction)).not.toContain(ROSTER_MARKER);
			const sent = withoutCacheControl(compaction.messages);
			expect(sent).toEqual(withoutCacheControl(withoutRequestScoped(ordinary.messages)).slice(0, sent.length));
			expect(result.summary).toContain("native summary");
		});

		it(`runs the local summary when ${producer} context precedes signed thinking, and names why`, async () => {
			const warn = vi.spyOn(logger, "warn");
			const session = await openSession([], 1, Effort.Medium, instructions);
			await runTurns(session, { signed: true, producer });
			const local = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);
			queue.push(local, local);
			const result = await session.compact();

			expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
			expect(result.summary).toContain("Local summary.");
			const customType = {
				"project-context": "volatile-project-context",
				"mcp-instructions": "untrusted-mcp-server-instructions",
				"memory-recall": "hindsight-recall",
				"peer-roster": "irc-peer-roster",
			}[producer];
			// The session's own project context sits first in every live conversation.
			const named = producer === "project-context" ? customType : `volatile-project-context, ${customType}`;
			const reasons = warn.mock.calls
				.filter(call => call[0] === "Remote compaction failed, falling back to local summarization")
				.map(call => String((call[1] as { error?: unknown } | undefined)?.error));
			expect(reasons).toEqual([
				`The summarized history holds request-scoped context (${named}) before signed thinking; ` +
					"the thinking is bound to that context, which a native compaction request never carries",
			]);
		});
	}

	const localSummary = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);

	/**
	 * Compacts the session and expects the local summary: no native request leaves, and the only reason
	 * recorded is the request-scoped context standing before signed thinking.
	 */
	async function expectLocalBecauseOfScopedContext(session: AgentSession, named: string): Promise<void> {
		const warn = vi.spyOn(logger, "warn");
		// A split turn summarizes history and turn prefix in two local requests.
		queue.push(localSummary, localSummary);
		const result = await session.compact();
		expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
		expect(result.summary).toContain("Local summary.");
		const reasons = warn.mock.calls
			.filter(call => call[0] === "Remote compaction failed, falling back to local summarization")
			.map(call => String((call[1] as { error?: unknown } | undefined)?.error));
		expect(reasons).toEqual([
			`The summarized history holds request-scoped context (${named}) before signed thinking; ` +
				"the thinking is bound to that context, which a native compaction request never carries",
		]);
	}

	it("counts redacted thinking as signed content too", async () => {
		// The first turn (summarized) carries a redacted thinking block before its tool call.
		const redactedToolTurn = () =>
			sse([
				start,
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "redacted_thinking", data: "opaque-redacted-payload" },
				},
				{ type: "content_block_stop", index: 0 },
				{
					type: "content_block_start",
					index: 1,
					content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} },
				},
				{
					type: "content_block_delta",
					index: 1,
					delta: {
						type: "input_json_delta",
						partial_json: JSON.stringify({ intent: "Reading", path: "notes.txt" }),
					},
				},
				{ type: "content_block_stop", index: 1 },
				...stop("tool_use"),
			]);
		const session = await openSession();
		queue.push(redactedToolTurn, () => answerTurn(undefined, "alpha, then beta."));
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		const local = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);
		queue.push(local, local);
		const result = await session.compact();

		expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
		expect(result.summary).toContain("Local summary.");
	});

	it("runs the local summary when signed thinking with emptied text stands behind request-scoped context", async () => {
		// No request replays a signed block whose text was emptied, and the request still does not strip it:
		// the signature binds context the native request never carries, so the summary stays local.
		const emptiedToolTurn = () =>
			sse([
				start,
				...thinking(0, "", "sig-emptied"),
				{
					type: "content_block_start",
					index: 1,
					content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} },
				},
				{
					type: "content_block_delta",
					index: 1,
					delta: {
						type: "input_json_delta",
						partial_json: JSON.stringify({ intent: "Reading", path: "notes.txt" }),
					},
				},
				{ type: "content_block_stop", index: 1 },
				...stop("tool_use"),
			]);
		const session = await openSession([], 1, Effort.Medium);
		queue.push(
			emptiedToolTurn,
			() => answerTurn(undefined, "alpha, then beta."),
			() => answerTurn(undefined, "Done."),
		);
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await session.prompt("Thanks");
		await session.waitForIdle();
		await expectLocalBecauseOfScopedContext(session, "volatile-project-context");
	});

	/**
	 * A turn the model answered with thinking that arrived signed and without text: what a model that thinks
	 * by default returns when the thinking level is off and the request asks for no thinking display.
	 */
	function emptiedSignedToolTurn(signature: string): () => Response {
		return () =>
			sse([
				start,
				...thinking(0, "", signature),
				{
					type: "content_block_start",
					index: 1,
					content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} },
				},
				{
					type: "content_block_delta",
					index: 1,
					delta: {
						type: "input_json_delta",
						partial_json: JSON.stringify({ intent: "Reading", path: "notes.txt" }),
					},
				},
				{ type: "content_block_stop", index: 1 },
				...stop("tool_use"),
			]);
	}

	function emptiedSignedAnswer(signature: string, answer: string): () => Response {
		return () => sse([start, ...thinking(0, "", signature), ...text(1, answer), ...stop("end_turn")]);
	}

	const nativeThinkingBlocks = (messages: WireMessage[]) =>
		messages.flatMap(message =>
			Array.isArray(message.content)
				? message.content.filter(block => block.type === "thinking" || block.type === "redacted_thinking")
				: [],
		);

	it("runs the local summary when thinking is off and the model's turns keep only emptied signed blocks", async () => {
		const session = await openSession([], 1, "off");
		queue.push(
			emptiedSignedToolTurn("sig-off-1"),
			emptiedSignedAnswer("sig-off-2", "alpha, then beta."),
			emptiedSignedAnswer("sig-off-3", "Done."),
		);
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await session.prompt("Thanks");
		await session.waitForIdle();
		// The live conversation holds the signed blocks and the project context copies.
		expect(JSON.stringify(session.agent.state.messages)).toContain("sig-off-2");
		expect(session.agent.state.messages.some(message => message.role === "custom")).toBe(true);
		await expectLocalBecauseOfScopedContext(session, "volatile-project-context");
	});

	it("keeps the visible thinking of earlier turns out of a stripped native request when the latest block is unreplayable", async () => {
		// The ordinary request drops all native thinking in this state, but the compaction request strips
		// nothing: the earlier signed block stands behind the project context, so the summary stays local.
		const session = await openSession([], 1, Effort.Medium);
		queue.push(
			() => toolTurn(true),
			emptiedSignedAnswer("sig-emptied", "alpha, then beta."),
			() => answerTurn(undefined, "Done."),
		);
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await session.prompt("Thanks");
		await session.waitForIdle();
		const turns = calls.filter(call => call.kind === "turn");
		// The second turn's request still carried the visible block of the first turn; the third dropped it.
		expect(nativeThinkingBlocks(turns[1].body.messages).some(block => block.signature === "sig-1")).toBe(true);
		expect(nativeThinkingBlocks(turns[2].body.messages)).toHaveLength(0);
		await expectLocalBecauseOfScopedContext(session, "volatile-project-context");
	});

	it("sends every signed thinking block of the summarized part unchanged when it goes native", async () => {
		const session = await openSession();
		const { ordinary, compaction } = await runTurnsThenCompaction(session, { signed: true, reopened: true });

		const sent = withoutCacheControl(compaction.messages);
		const expected = nativeThinkingBlocks(withoutCacheControl(ordinary.messages).slice(0, sent.length));
		expect(expected.length).toBeGreaterThanOrEqual(1);
		expect(nativeThinkingBlocks(sent)).toEqual(expected);
		expect(
			nativeThinkingBlocks(sent).every(block => typeof block.signature === "string" && block.signature !== ""),
		).toBe(true);
	});

	it("gives each tool the intent field the live ordinary turn of the golden gave it", async () => {
		const session = await openSession();
		const { compaction } = await runTurnsThenCompaction(session);

		const live = new Map(requestShape(compaction).tools.map(tool => [tool.name, tool.hasIntentField]));
		for (const tool of goldenShapes.ordinaryTurn.tools) {
			if (live.has(tool.name)) expect(live.get(tool.name)).toBe(tool.hasIntentField);
		}
		expect([...live.keys()].sort()).toEqual(["find", "goal", "read", "search"]);
	});

	for (const [label, dropFrom] of [
		["first persisted message", "first"],
		["later persisted messages", "tail"],
	] as const) {
		it(`falls back to the local summary without sending a native request when the live conversation lacks the ${label}`, async () => {
			const session = await openSession();
			queue.push(toolTurn, () => answerTurn("sig-2", "alpha, then beta."));
			await session.prompt("Read notes.txt");
			await session.waitForIdle();
			const live = session.agent.state.messages;
			const dropped = live.findIndex(message => message.role === "user");
			expect(dropped).toBeGreaterThanOrEqual(0);
			// Either the first message is missing, or the conversation ends two messages in.
			session.agent.replaceMessages(
				dropFrom === "first" ? live.filter((_, index) => index !== dropped) : live.slice(0, 2),
			);
			// A split turn summarizes history and turn prefix in two local requests.
			const local = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);
			queue.push(local, local);
			const result = await session.compact();

			expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
			expect(result.summary).toContain("Local summary.");
		});
	}

	it("leaves out the retained copy that precedes the kept tail", async () => {
		// A budget this small keeps the second and third turn: the cut sits right before the second
		// prompt, which a retained copy of the project context precedes in the live conversation.
		const session = await openSession([], 6);
		const turns = turnResponses(false);
		queue.push(turns.tool, turns.second, turns.third);
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await session.prompt("What is the second line?");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 20 * 60_000));
		queue.push(() => answerTurn(undefined, "Done."));
		await session.prompt("Thanks.");
		await session.waitForIdle();
		queue.push(compactionReply);
		await session.compact();

		const turnCalls = calls.filter(call => call.kind === "turn");
		const ordinary = turnCalls[turnCalls.length - 1].body;
		const compaction = calls.filter(call => call.kind === "compaction")[0].body;
		// The history ends with the first turn's answer, before the retained copy the second prompt follows;
		// the copy that precedes the first prompt is not sent either.
		expect(requestShape(compaction).blocks).toEqual([
			"user:string",
			"assistant:tool_use",
			"user:tool_result",
			"assistant:text",
		]);
		expect(withoutCacheControl(compaction.messages)).toEqual(
			withoutCacheControl(withoutRequestScoped(ordinary.messages)).slice(0, 4),
		);
	});

	/** The reasons the session logged for returning from the native request to the local summary. */
	function fallbackReasons(warn: { mock: { calls: unknown[][] } }): string[] {
		return warn.mock.calls
			.filter(call => call[0] === "Remote compaction failed, falling back to local summarization")
			.map(call => String((call[1] as { error?: unknown } | undefined)?.error));
	}

	const INJECTED_MARKER = "EXTENSION-INJECTED-MARKER";
	const TRANSFORM_REASON =
		"An extension context transform changed the summarized history, so request-scoped content could reach the stored summary";
	const localSummaryReply = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);

	const contextTransforms: Array<[string, ExtensionFactory]> = [
		[
			"rewrites persisted user messages only when project context is present",
			pi => {
				pi.on("context", event => {
					if (!event.messages.some(m => m.role === "custom" && m.customType === "volatile-project-context"))
						return;
					return {
						messages: event.messages.map(m => (m.role === "user" ? { ...m, content: INJECTED_MARKER } : m)),
					};
				});
			},
		],
		[
			"rewrites a message",
			pi => {
				pi.on("context", event => ({
					messages: event.messages.map(message => {
						if (message.role !== "user") return message;
						if (typeof message.content === "string") {
							return message.content === "Read notes.txt"
								? { ...message, content: `${message.content} [${INJECTED_MARKER}]` }
								: message;
						}
						return {
							...message,
							content: message.content.map(block =>
								block.type === "text" && block.text === "Read notes.txt"
									? { ...block, text: `${block.text} [${INJECTED_MARKER}]` }
									: block,
							),
						};
					}),
				}));
			},
		],
		[
			"appends a message",
			pi => {
				pi.on("context", event => ({
					messages: [
						...event.messages,
						{ role: "user", content: INJECTED_MARKER, timestamp: Date.now() } as unknown as AgentMessage,
					],
				}));
			},
		],
		[
			"drops a message",
			pi => {
				pi.on("context", event => ({
					messages: event.messages.filter(message => message.role !== "toolResult"),
				}));
			},
		],
	];

	for (const [label, factory] of contextTransforms) {
		it(`leaves the summary to the local path when an extension context transform ${label}`, async () => {
			const warn = vi.spyOn(logger, "warn");
			const session = await openSession([factory]);
			await runTurns(session);
			const before = calls.length;
			queue.push(localSummaryReply, localSummaryReply);
			const result = await session.compact();

			// The ordinary turns carried the transform's output; no request after them is native, and none of
			// the local summary requests holds what the transform put into the turns.
			expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
			expect(calls.length).toBeGreaterThan(before);
			if (label !== "drops a message") {
				expect(JSON.stringify(calls.slice(0, before))).toContain(INJECTED_MARKER);
				expect(JSON.stringify(calls.slice(before))).not.toContain(INJECTED_MARKER);
			}
			expect(result.summary).toContain("Local summary.");
			expect(fallbackReasons(warn)).toEqual([TRANSFORM_REASON]);
		});
	}

	it("leaves the summary to the local path when a transform rewrites the prefix only after seeing the retained suffix", async () => {
		const warn = vi.spyOn(logger, "warn");
		const SUFFIX_MARKER = "SUFFIX-DEPENDENT-MARKER";
		const factory: ExtensionFactory = pi => {
			pi.on("context", event => {
				const serialized = JSON.stringify(event.messages);
				if (!serialized.includes("Thanks.")) return;
				return {
					messages: event.messages.map(message => {
						if (message.role !== "user" || !JSON.stringify(message.content).includes("Read notes.txt"))
							return message;
						return {
							...message,
							content: `${typeof message.content === "string" ? message.content : JSON.stringify(message.content)} [${SUFFIX_MARKER}]`,
						};
					}),
				};
			});
		};
		const session = await openSession([factory], 6);
		const turns = turnResponses(false);
		queue.push(turns.tool, turns.second, turns.third);
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await session.prompt("What is the second line?");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 20 * 60_000));
		queue.push(() => answerTurn(undefined, "Done."));
		await session.prompt("Thanks.");
		await session.waitForIdle();
		const before = calls.length;
		queue.push(localSummaryReply, localSummaryReply, localSummaryReply);
		const result = await session.compact();

		expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
		// The ordinary turn with the retained suffix carried the transform's rewrite.
		expect(JSON.stringify(calls.slice(0, before))).toContain(SUFFIX_MARKER);
		expect(JSON.stringify(calls.slice(before))).not.toContain(SUFFIX_MARKER);
		expect(fallbackReasons(warn)).toEqual([TRANSFORM_REASON]);
		expect(result.summary).toContain("Local summary.");
	});

	it("persists the signed compaction block and replays it first after reopening the session", async () => {
		const session = await openSession();
		await runTurnsThenCompaction(session);
		const compactionEntry = session.sessionManager.getEntries().find(entry => entry.type === "compaction");
		expect(
			(compactionEntry as { preserveData?: Record<string, unknown> } | undefined)?.preserveData
				?.anthropicNativeCompaction,
		).toEqual({
			provider: "anthropic",
			endpoint: "https://api.anthropic.com",
			block: { type: "compaction", content: SUMMARY, signature: "s" },
		});

		const liveSummary = session.agent.state.messages.find(message => message.role === "compactionSummary") as
			| { providerPayload?: unknown }
			| undefined;
		expect(liveSummary?.providerPayload).toEqual({
			type: "anthropicCompaction",
			provider: "anthropic",
			endpoint: "https://api.anthropic.com",
			block: { type: "compaction", content: SUMMARY, signature: "s" },
		});

		const reopened = session.sessionManager.buildSessionContext().messages;
		const reopenedSummary = reopened.find(message => message.role === "compactionSummary") as
			| { providerPayload?: unknown }
			| undefined;
		expect(reopenedSummary?.providerPayload).toEqual({
			type: "anthropicCompaction",
			provider: "anthropic",
			endpoint: "https://api.anthropic.com",
			block: { type: "compaction", content: SUMMARY, signature: "s" },
		});
		session.agent.replaceMessages(reopened);

		queue.push(() => answerTurn(undefined, "Next answer."));
		await session.prompt("Next question.");
		await session.waitForIdle();
		const turn = calls.filter(call => call.kind === "turn").at(-1)!;
		expect(turn.body.messages[0]).toEqual({
			role: "assistant",
			content: [{ type: "compaction", content: SUMMARY, signature: "s" }],
		});
		// Deterministic file-operation tags appended after the signed block remain visible on replay.
		const replayContext = JSON.stringify(turn.body.messages.slice(1));
		expect(replayContext).toContain("<read-files>");
		expect(replayContext).toContain("notes.txt");
		expect(turn.beta.split(",")).toContain("compact-2026-09-04");
		expect("compaction" in turn.body).toBe(false);
	});

	type Loose = Record<string, unknown>;
	const IN_PLACE_MARKER = "IN-PLACE-MARKER";

	/** Changes what the handler was given, in place, and returns how many changes it made. */
	const inPlaceChanges: Array<[string, (messages: Loose[]) => number]> = [
		[
			"removes a message from the array",
			messages => {
				const at = messages.findIndex(message => message.role === "user");
				if (at < 0) return 0;
				messages.splice(at, 1);
				return 1;
			},
		],
		[
			"rewrites a message",
			messages => {
				const message = messages.find(candidate => candidate.role === "user");
				if (!message) return 0;
				const current = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
				message.content = `${current} [${IN_PLACE_MARKER}]`;
				return 1;
			},
		],
		[
			"rewrites a content block inside a message",
			messages => {
				for (const message of messages) {
					if (message.role !== "toolResult" && message.role !== "assistant") continue;
					const block = (message.content as Loose[]).find(item => item.type === "text");
					if (!block) continue;
					block.text = `${String(block.text)} [${IN_PLACE_MARKER}]`;
					return 1;
				}
				return 0;
			},
		],
	];

	for (const [label, change] of inPlaceChanges) {
		it(`leaves the summary to the local path with the messages unchanged when an extension context handler ${label} in place`, async () => {
			const warn = vi.spyOn(logger, "warn");
			let armed = false;
			let changes = 0;
			const factory: ExtensionFactory = pi => {
				pi.on("context", event => {
					if (armed) changes += change(event.messages as unknown as Loose[]);
					return undefined;
				});
			};
			const session = await openSession([factory]);
			await runTurns(session);
			const entriesBefore = session.sessionManager.getEntries();
			const liveBefore = JSON.stringify(session.agent.state.messages);
			let liveAtRequest: string | undefined;
			onWire = () => {
				liveAtRequest ??= JSON.stringify(session.agent.state.messages);
			};
			const before = calls.length;
			queue.push(localSummaryReply, localSummaryReply, localSummaryReply);
			armed = true;
			const result = await session.compact();

			expect(changes).toBeGreaterThan(0);
			expect(calls.filter(call => call.kind === "compaction")).toHaveLength(0);
			expect(fallbackReasons(warn)).toEqual([TRANSFORM_REASON]);
			// The local summary requests and the live conversation hold the messages as they were.
			const local = JSON.stringify(calls.slice(before));
			expect(local).not.toContain(IN_PLACE_MARKER);
			expect(local).toContain("Read notes.txt");
			expect(liveAtRequest).toBe(liveBefore);
			expect(JSON.stringify(session.sessionManager.getEntries().slice(0, entriesBefore.length))).toBe(
				JSON.stringify(entriesBefore),
			);
			expect(JSON.stringify(session.agent.state.messages)).not.toContain(IN_PLACE_MARKER);
			expect(result.summary).toContain("Local summary.");
		});
	}

	const observers: Array<[string, ExtensionFactory]> = [
		[
			"returns nothing",
			pi => {
				pi.on("context", event => {
					void JSON.stringify(event.messages);
					return undefined;
				});
			},
		],
		[
			"returns the array it was given",
			pi => {
				pi.on("context", event => {
					void JSON.stringify(event.messages);
					return { messages: event.messages };
				});
			},
		],
	];

	for (const [label, factory] of observers) {
		it(`sends the native request when an extension context handler only observes the history and ${label}`, async () => {
			const session = await openSession([factory]);
			const { ordinary, compaction, result } = await runTurnsThenCompaction(session);

			const sent = withoutCacheControl(compaction.messages);
			expect(sent).toEqual(withoutCacheControl(withoutRequestScoped(ordinary.messages)).slice(0, sent.length));
			expect(result.summary).toContain("native summary");
		});
	}

	it("sends the native request when an extension context handler only observes the history", async () => {
		const seen: number[] = [];
		const factory: ExtensionFactory = pi => {
			pi.on("context", event => {
				seen.push(event.messages.length);
				return { messages: event.messages.map(message => ({ ...message })) };
			});
		};
		const session = await openSession([factory]);
		const { ordinary, compaction, result } = await runTurnsThenCompaction(session);

		// The handler saw the native request's history too, and left it as it was.
		expect(seen.length).toBeGreaterThan(calls.filter(call => call.kind === "turn").length);
		const sent = withoutCacheControl(compaction.messages);
		expect(sent).toEqual(withoutCacheControl(withoutRequestScoped(ordinary.messages)).slice(0, sent.length));
		expect(result.summary).toContain("native summary");
	});

	it("keeps the field shape of the ordinary turn and adds only the compaction field", async () => {
		const session = await openSession();
		const { ordinary, compaction } = await runTurnsThenCompaction(session);

		const turnShape = requestShape({ ...ordinary, messages: withoutRequestScoped(ordinary.messages) });
		const compactionShape = requestShape(compaction);
		expect(compactionShape.fields).toEqual([...turnShape.fields, "compaction"].sort());
		expect(compactionShape.tools).toEqual(turnShape.tools);
		// Block types of the compacted history match the leading messages of the turn (minus its request-scoped ones).
		expect(compactionShape.blocks).toEqual(turnShape.blocks.slice(0, compactionShape.blocks.length));
	});

	// Anthropic puts the effort level into the cached prefix: a request at another effort than the
	// turns do not read the conversation cache the turns built, and writes the whole history again.
	for (const level of [Effort.Low, Effort.Medium, Effort.High]) {
		it(`sends the cache-keying fields of the ordinary turn at thinking level ${level}`, async () => {
			const session = await openSession([], 1, level);
			const { ordinary, compaction } = await runTurnsThenCompaction(session);

			expect((ordinary.output_config as { effort?: string } | undefined)?.effort).toBe(level);
			expect(compaction.output_config).toEqual(ordinary.output_config);
			expect(compaction.thinking).toEqual(ordinary.thinking);
			expect(compaction.system).toEqual(ordinary.system);
			expect(compaction.tools).toEqual(ordinary.tools);
			expect(compaction.model).toEqual(ordinary.model);
			expect(compaction.metadata).toEqual(ordinary.metadata);
			expect(compaction.speed).toEqual(ordinary.speed);
			expect(compaction.tool_choice).toEqual(ordinary.tool_choice);
		});
	}

	describe("after the session was compacted once", () => {
		type Seen = Record<string, unknown>;
		/** Records the compaction summary messages an extension sees; `transform` may rewrite the list. */
		function summaryProbe(transform?: (messages: Seen[]) => Seen[]) {
			const seen: Array<{ call: number; summaries: Seen[] }> = [];
			const factory: ExtensionFactory = pi => {
				pi.on("context", event => {
					const messages = event.messages as unknown as Seen[];
					const summaries = messages.filter(message => message.role === "compactionSummary");
					seen.push({ call: calls.length, summaries });
					return transform ? { messages: transform(messages) as never } : undefined;
				});
			};
			return { seen, factory };
		}

		/** A compaction, two more turns, then the second compaction. `before` is the wire index of its request. */
		async function compactTwice(
			session: AgentSession,
			second: () => Response = compactionReply,
			editLive?: (messages: AgentMessage[]) => AgentMessage[],
			beforeSecond?: () => void,
		) {
			const turns = turnResponses(false);
			queue.push(turns.tool, turns.second, compactionReply);
			await session.prompt("Read notes.txt");
			await session.waitForIdle();
			await session.compact();
			setSystemTime(new Date(Date.now() + 10 * 60_000));
			queue.push(turns.third, () => answerTurn(undefined, "Done."));
			await session.prompt("What is the second line?");
			await session.waitForIdle();
			setSystemTime(new Date(Date.now() + 10 * 60_000));
			await session.prompt("Thanks.");
			await session.waitForIdle();
			if (editLive) session.agent.replaceMessages(editLive(session.agent.state.messages));
			const before = calls.length;
			queue.push(second, second, second);
			beforeSecond?.();
			return { before, result: await session.compact() };
		}

		it("sends the previous summary with the metadata the ordinary turn of the session sends", async () => {
			const probe = summaryProbe();
			const session = await openSession([probe.factory]);
			const { before } = await compactTwice(session);

			const ordinary = probe.seen.filter(entry => entry.call < before && entry.summaries.length > 0).at(-1);
			const nativeRequest = probe.seen.find(entry => entry.call === before);
			expect(ordinary?.summaries).toHaveLength(1);
			expect(nativeRequest?.summaries).toHaveLength(1);
			expect(nativeRequest?.summaries[0]).toEqual(ordinary?.summaries[0]);
			expect(nativeRequest?.summaries[0]?.timestamp).toBeGreaterThan(Date.parse("2020-01-01"));
		});

		it("keeps the previous summary in the request when an extension filters messages by timestamp", async () => {
			const epoch = Date.parse("2020-01-01");
			const probe = summaryProbe(messages => messages.filter(message => (message.timestamp as number) > epoch));
			const session = await openSession([probe.factory]);
			const { before, result } = await compactTwice(session);

			expect(calls.filter(call => call.kind === "compaction")).toHaveLength(2);
			expect(JSON.stringify(withoutCacheControl(calls[before].body.messages))).toContain("native summary");
			expect(result.summary).toContain("native summary");
		});

		const localReply = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);

		it("keeps retained suffix thinking valid after a prefix-complete native compaction", async () => {
			const session = await openSession([], 1, Effort.Medium, undefined, true);
			queue.push(turnResponses(true).tool, turnResponses(true).second, compactionReply);
			await session.prompt("Read notes.txt");
			await session.waitForIdle();
			await session.compact();
			const reopened = session.sessionManager.buildSessionContext().messages;
			const kept = reopened.filter(
				(message): message is Extract<AgentMessage, { role: "assistant" }> => message.role === "assistant",
			);
			expect(kept.length).toBeGreaterThan(0);
			expect(kept.some(message => isThinkingPrefixInvalidated(message))).toBe(false);
			session.agent.replaceMessages(reopened);

			setSystemTime(new Date(Date.now() + 10 * 60_000));
			queue.push(turnResponses(true).third);
			await session.prompt("What is the second line?");
			await session.waitForIdle();
			const turn = calls.filter(call => call.kind === "turn").at(-1)!;
			expect(JSON.stringify(turn.body.messages)).toContain('"signature":"sig-');

			queue.push(compactionReply);
			const result = await session.compact();
			expect(calls.filter(call => call.kind === "compaction")).toHaveLength(2);
			expect(result.summary).toContain("native summary");
		});

		it("proves the prefix for a later native compaction when legacy signed ancestors precede the prior compaction boundary", async () => {
			const manager = SessionManager.inMemory();
			manager.appendMessage({ role: "user", content: "Legacy question", timestamp: 1 });
			manager.appendMessage({
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "legacy reasoning", thinkingSignature: "sig-legacy" },
					{ type: "text", text: "Legacy answer" },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-5-5",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			} satisfies AssistantMessage);
			const kept = manager.appendMessage({ role: "user", content: "Kept question", timestamp: 3 });
			manager.appendCompaction("Legacy summary", undefined, kept, 50);

			const session = await openSession([], 1, Effort.Medium, undefined, true, manager);
			queue.push(() => answerTurn("sig-new", "New answer."));
			await session.prompt("Continue.");
			await session.waitForIdle();
			const newTurn = session.sessionManager
				.getEntries()
				.filter(
					(entry): entry is Extract<typeof entry, { type: "message" }> =>
						entry.type === "message" && entry.message.role === "assistant",
				)
				.at(-1);
			expect(newTurn?.thinkingPrefixProvenance).toBe("durable-v1");

			queue.push(compactionReply);
			const result = await session.compact();
			expect(result.summary).toContain("native summary");
			const latestCompaction = session.sessionManager
				.getEntries()
				.filter(entry => entry.type === "compaction")
				.at(-1);
			expect(latestCompaction?.preserveData?.anthropicNativeCompaction).toMatchObject({ prefixComplete: true });
			const nativeRequest = calls.filter(call => call.kind === "compaction").at(-1)!;
			expect(JSON.stringify(nativeRequest.body.messages)).not.toContain("sig-legacy");

			const reopened = session.sessionManager.buildSessionContext().messages;
			const keptSigned = reopened.filter(
				(message): message is AssistantMessage =>
					message.role === "assistant" && JSON.stringify(message.content).includes("sig-new"),
			);
			expect(keptSigned.length).toBeGreaterThan(0);
			expect(keptSigned.every(message => !isThinkingPrefixInvalidated(message))).toBe(true);
		});

		it("uses a local summary when reopening invalidates a retained thinking signature", async () => {
			const session = await openSession();
			queue.push(turnResponses(false).tool, turnResponses(true).second, compactionReply);
			await session.prompt("Read notes.txt");
			await session.waitForIdle();
			await session.compact();
			const reopened = session.sessionManager.buildSessionContext().messages;
			expect(reopened.some(message => message.role === "assistant" && isThinkingPrefixInvalidated(message))).toBe(
				true,
			);
			session.agent.replaceMessages(reopened);

			setSystemTime(new Date(Date.now() + 10 * 60_000));
			queue.push(turnResponses(false).third);
			await session.prompt("What is the second line?");
			await session.waitForIdle();
			const before = calls.length;
			queue.push(localReply, localReply, localReply);
			const result = await session.compact();
			expect(calls.slice(before).every(call => call.kind === "turn")).toBe(true);
			expect(result.summary).toContain("Local summary.");
		});

		it("falls back to the local summary when the live summary is not the one the compaction updates", async () => {
			const session = await openSession();
			const { before, result } = await compactTwice(session, localReply, messages =>
				messages.map(message =>
					message.role === "compactionSummary" ? { ...message, summary: `${message.summary} (edited)` } : message,
				),
			);

			expect(calls.slice(before).every(call => call.kind === "turn")).toBe(true);
			expect(result.summary).toContain("Local summary.");
		});

		it("falls back to the local summary when an extension rewrites the previous summary", async () => {
			const probe = summaryProbe(messages =>
				messages.map(message =>
					message.role === "compactionSummary"
						? { ...message, summary: `${message.summary as string} (rewritten)` }
						: message,
				),
			);
			const session = await openSession([probe.factory]);
			const { before, result } = await compactTwice(session, localReply);

			expect(calls.slice(before).every(call => call.kind === "turn")).toBe(true);
			expect(result.summary).toContain("Local summary.");
		});

		it("sends the live summary message itself, not a copy rebuilt from the compaction entry", async () => {
			const probe = summaryProbe();
			const session = await openSession([probe.factory]);
			const { before } = await compactTwice(session, compactionReply, messages =>
				messages.map(message =>
					message.role === "compactionSummary" ? { ...message, shortSummary: "live-only short summary" } : message,
				),
			);

			const nativeRequest = probe.seen.find(entry => entry.call === before);
			expect(nativeRequest?.summaries[0]?.shortSummary).toBe("live-only short summary");
		});

		it("falls back to the local summary when an extension drops the previous summary", async () => {
			const probe = summaryProbe(messages => messages.filter(message => message.role !== "compactionSummary"));
			const session = await openSession([probe.factory]);
			const local = () => sse([start, ...text(0, "## Goal\nLocal summary."), ...stop("end_turn")]);
			const { before, result } = await compactTwice(session, local);

			// Only the first compaction went native; the second sent no native request.
			expect(calls.filter(call => call.kind === "compaction")).toHaveLength(1);
			expect(calls.slice(before).every(call => call.kind === "turn")).toBe(true);
			expect(result.summary).toContain("Local summary.");
		});

		const summaryInPlace: Array<[string, (messages: Seen[]) => number]> = [
			[
				"removes the previous summary from the array",
				messages => {
					const at = messages.findIndex(message => message.role === "compactionSummary");
					if (at < 0) return 0;
					messages.splice(at, 1);
					return 1;
				},
			],
			[
				"rewrites the previous summary",
				messages => {
					const message = messages.find(candidate => candidate.role === "compactionSummary");
					if (!message) return 0;
					message.summary = `${String(message.summary)} (${IN_PLACE_MARKER})`;
					return 1;
				},
			],
		];

		for (const [label, change] of summaryInPlace) {
			it(`leaves the second compaction to the local path with the live summary unchanged when an extension ${label} in place`, async () => {
				const warn = vi.spyOn(logger, "warn");
				let armed = false;
				let changes = 0;
				const factory: ExtensionFactory = pi => {
					pi.on("context", event => {
						if (armed) changes += change(event.messages as unknown as Seen[]);
						return undefined;
					});
				};
				const session = await openSession([factory]);
				const liveSummary = () =>
					JSON.stringify(session.agent.state.messages.find(message => message.role === "compactionSummary"));
				let summaryBefore: string | undefined;
				let summaryAtRequest: string | undefined;
				onWire = () => {
					if (armed) summaryAtRequest ??= liveSummary();
				};
				const { before, result } = await compactTwice(session, localReply, undefined, () => {
					summaryBefore = liveSummary();
					armed = true;
				});

				expect(summaryBefore).toContain("native summary");
				expect(changes).toBeGreaterThan(0);
				// Only the first compaction went native; the second sent no native request and no wire request
				// of it holds the in-place change, and the live summary was as the ordinary turns left it.
				expect(calls.filter(call => call.kind === "compaction")).toHaveLength(1);
				expect(calls.slice(before).every(call => call.kind === "turn")).toBe(true);
				expect(JSON.stringify(calls.slice(before))).not.toContain(IN_PLACE_MARKER);
				expect(summaryAtRequest).toBe(summaryBefore);
				expect(fallbackReasons(warn)).toEqual([TRANSFORM_REASON]);
				expect(result.summary).toContain("Local summary.");
			});
		}
	});
});

describe("field golden: the two requests the live session got rejected", () => {
	it("records that the compaction request lacked the intent field the ordinary turn carried", () => {
		const { rejectedCompaction, ordinaryTurn } = goldenShapes;
		expect(rejectedCompaction.tools.map(tool => tool.name)).toEqual(ordinaryTurn.tools.map(tool => tool.name));
		expect(ordinaryTurn.tools.filter(tool => tool.hasIntentField).map(tool => tool.name)).toEqual([
			"read",
			"search",
			"find",
		]);
		expect(rejectedCompaction.tools.some(tool => tool.hasIntentField)).toBe(false);
		expect(rejectedCompaction.fields).toEqual([...ordinaryTurn.fields, "compaction"].sort());
		expect(rejectedCompaction.system).toEqual(ordinaryTurn.system);
	});

	it("differs from the ordinary turn only by the compaction field and the effort level", () => {
		const { rejectedCompaction, ordinaryTurn } = goldenShapes;
		expect(rejectedCompaction.thinking).toEqual(ordinaryTurn.thinking);
		expect(rejectedCompaction.cacheControl).toEqual(ordinaryTurn.cacheControl);
		expect(rejectedCompaction.outputConfig.effort).toBe("high");
		expect(ordinaryTurn.outputConfig.effort).toBe("medium");
	});
});
