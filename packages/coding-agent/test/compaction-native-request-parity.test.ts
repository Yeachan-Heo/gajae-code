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
 * The session is built by `createAgentSession` (intent tracing, append-only
 * context, secret obfuscation and the extension context transform all come from
 * the SDK wiring) and every request is read at the HTTP boundary.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync } from "node:zlib";
import { Effort, type Model } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai/models";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ExtensionFactory } from "@gajae-code/coding-agent/extensibility/extensions";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import type { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { Snowflake } from "@gajae-code/utils";
import goldenShapes from "./fixtures/native-compaction-rejected-request-shapes.json";

type Block = Record<string, unknown>;
type WireMessage = { role: string; content: string | Block[] };
type WireBody = Record<string, unknown> & { messages: WireMessage[]; tools: Array<Record<string, unknown>> };

interface WireCall {
	kind: "turn" | "compaction";
	body: WireBody;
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

/** A turn answered with signed thinking and a `read` call whose arguments carry the intent field. */
function toolTurn(): Response {
	return sse([
		start,
		...thinking(0, "Open the notes first.", "sig-1"),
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
				partial_json: JSON.stringify({ _i: "Reading the notes", path: "notes.txt" }),
			},
		},
		{ type: "content_block_stop", index: 1 },
		...stop("tool_use"),
	]);
}

function answerTurn(signature: string, answer: string): Response {
	return sse([start, ...thinking(0, "Answer from the notes.", signature), ...text(1, answer), ...stop("end_turn")]);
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
	const decoded = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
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
			hasIntentField: "_i" in ((tool.input_schema as { properties?: Record<string, unknown> })?.properties ?? {}),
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

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `native-parity-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "notes.txt"), "alpha\nbeta\n");
		authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		await authStorage.set("anthropic", [{ type: "api_key", key: "sk-ant-api03-native-parity-test-key" }]);
		modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
		calls = [];
		queue = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.includes("/v1/messages")) throw new Error(`unexpected request to ${url}`);
			const body = decodeBody(init?.body);
			calls.push({ kind: "compaction" in body ? "compaction" : "turn", body });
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
		fs.rmSync(dir, { recursive: true, force: true });
	});

	async function openSession(extensions: ExtensionFactory[] = [], keepRecentTokens = 1): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-5-5") as Model<"anthropic-messages">;
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			authStorage,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			model,
			thinkingLevel: Effort.Medium,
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
		} as never);
		sessions.push(session);
		return session;
	}

	/** Two ordinary turns (the first with a tool loop), then one manual compaction. */
	async function runTurnsThenCompaction(session: AgentSession) {
		queue.push(
			toolTurn,
			() => answerTurn("sig-2", "alpha, then beta."),
			() => answerTurn("sig-3", "Beta."),
		);
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		// The per-turn project context carries the clock, so the second turn retains a second copy
		// of it in the live conversation, between the first turn and the second prompt.
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await session.prompt("What is the second line?");
		await session.waitForIdle();
		queue.push(compactionReply);
		const result = await session.compact();
		const turns = calls.filter(call => call.kind === "turn");
		const compactions = calls.filter(call => call.kind === "compaction");
		expect(compactions).toHaveLength(1);
		return { result, ordinary: turns[turns.length - 1].body, compaction: compactions[0].body };
	}

	it("sends the same tools, system prompt and earlier messages as the ordinary turn", async () => {
		const session = await openSession();
		const { result, ordinary, compaction } = await runTurnsThenCompaction(session);

		// The session on default settings injects the intent field into the read schema.
		expect(requestShape(ordinary).tools.find(tool => tool.name === "read")?.hasIntentField).toBe(true);
		expect(compaction.tools).toEqual(ordinary.tools);
		expect(compaction.system).toEqual(ordinary.system);
		expect(compaction.model).toEqual(ordinary.model);
		expect(compaction.thinking).toEqual(ordinary.thinking);

		// The compacted history is a prefix of what the ordinary turn sent, block for block
		// (cache markers sit at different positions per request and do not enter the binding).
		const sent = withoutCacheControl(compaction.messages);
		expect(sent.length).toBeGreaterThanOrEqual(4);
		expect(sent).toEqual(withoutCacheControl(ordinary.messages).slice(0, sent.length));
		// Both retained copies of the per-turn project context are in the replay, each where the turn put it.
		const reminders = (messages: WireMessage[]) =>
			messages.filter(m => typeof m.content === "string" && m.content.startsWith("<system-reminder>")).length;
		expect(reminders(ordinary.messages)).toBe(2);
		expect(reminders(sent)).toBe(2);
		// The signed thinking of the first turn is part of that history, unchanged.
		const thinkingBlocks = sent.flatMap(message => (Array.isArray(message.content) ? message.content : []));
		expect(thinkingBlocks.some(block => block.type === "thinking" && block.signature === "sig-1")).toBe(true);
		// The tool call keeps the intent field the model produced.
		expect(
			thinkingBlocks.some(
				block => block.type === "tool_use" && (block.input as { _i?: string } | undefined)?._i !== undefined,
			),
		).toBe(true);

		expect(result.summary).toContain("native summary");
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
		const session = await openSession([], 10);
		queue.push(
			toolTurn,
			() => answerTurn("sig-2", "alpha, then beta."),
			() => answerTurn("sig-3", "Beta."),
		);
		await session.prompt("Read notes.txt");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 10 * 60_000));
		await session.prompt("What is the second line?");
		await session.waitForIdle();
		setSystemTime(new Date(Date.now() + 20 * 60_000));
		queue.push(() => answerTurn("sig-4", "Done."));
		await session.prompt("Thanks.");
		await session.waitForIdle();
		queue.push(compactionReply);
		await session.compact();

		const turns = calls.filter(call => call.kind === "turn");
		const ordinary = turns[turns.length - 1].body;
		const compaction = calls.filter(call => call.kind === "compaction")[0].body;
		// The history ends with the first turn's answer, before the retained copy the second prompt follows.
		expect(requestShape(compaction).blocks).toEqual([
			"user:string",
			"user:string",
			"assistant:thinking+tool_use",
			"user:tool_result",
			"assistant:thinking+text",
		]);
		expect(withoutCacheControl(compaction.messages)).toEqual(withoutCacheControl(ordinary.messages).slice(0, 5));
	});

	it("carries the same extension context transform as the ordinary turn", async () => {
		const factory: ExtensionFactory = pi => {
			pi.on("context", event => ({
				messages: event.messages.map(message => {
					if (message.role !== "user") return message;
					if (typeof message.content === "string") {
						return message.content === "Read notes.txt"
							? { ...message, content: `${message.content} [ctx]` }
							: message;
					}
					return {
						...message,
						content: message.content.map(block =>
							block.type === "text" && block.text === "Read notes.txt"
								? { ...block, text: `${block.text} [ctx]` }
								: block,
						),
					};
				}),
			}));
		};
		const session = await openSession([factory]);
		const { ordinary, compaction } = await runTurnsThenCompaction(session);

		const transformed = (body: WireBody) =>
			JSON.stringify(withoutCacheControl(body.messages)).includes("Read notes.txt [ctx]");
		expect(transformed(ordinary)).toBe(true);
		expect(transformed(compaction)).toBe(true);
	});

	it("keeps the field shape of the ordinary turn and adds only the compaction field", async () => {
		const session = await openSession();
		const { ordinary, compaction } = await runTurnsThenCompaction(session);

		const turnShape = requestShape(ordinary);
		const compactionShape = requestShape(compaction);
		expect(compactionShape.fields).toEqual([...turnShape.fields, "compaction"].sort());
		expect(compactionShape.tools).toEqual(turnShape.tools);
		// Block types of the compacted history match the leading messages of the turn.
		expect(compactionShape.blocks).toEqual(turnShape.blocks.slice(0, compactionShape.blocks.length));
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
