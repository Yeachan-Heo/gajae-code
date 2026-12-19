import { describe, expect, it } from "bun:test";
import { Agent } from "@gajae-code/agent-core/agent";
import { agentLoopContinue } from "@gajae-code/agent-core/agent-loop";
import { type PromptPrefixRequestOptions, PromptPrefixTracker } from "@gajae-code/agent-core/prompt-prefix-telemetry";
import type { AgentContext, AgentLoopConfig, AgentMessage, StreamFn } from "@gajae-code/agent-core/types";
import type { AssistantMessage, Context, Message, Tool } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { snapshotSeedMessage } from "../src/seed-snapshot";
import { createAssistantMessage, createUserMessage } from "./helpers";

const model = { provider: "anthropic", id: "claude" };
const tool: Tool = { name: "read", description: "read a file", parameters: { type: "object", properties: {} } };

function request(messages: Message[], overrides: Partial<Context> = {}): Context {
	return { systemPrompt: ["You are helpful."], tools: [tool], messages, ...overrides };
}

function legacyHash(context: Context, options: PromptPrefixRequestOptions): string {
	const digest = (value: unknown) =>
		Bun.hash.xxHash64(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v)) ?? "null");
	const fields = [
		`${model.provider}/${model.id}`,
		digest([options.toolChoice ?? null, options.reasoning ?? null, options.serviceTier ?? null]),
		digest(context.tools ?? []),
		digest(context.systemPrompt ?? []),
		context.messages.map(digest).join(","),
	];
	return Bun.hash.xxHash64(fields.join("|")).toString(16).padStart(16, "0");
}

describe("PromptPrefixTracker", () => {
	const first = createUserMessage("first") as Message;
	const reply = createAssistantMessage([{ type: "text", text: "ok" }]) as Message;
	const second = createUserMessage("second") as Message;

	it("matches the full legacy join across replays, appends, edits, truncations and option changes", () => {
		const tracker = new PromptPrefixTracker();
		const messages: Message[] = [];
		function observe(options: PromptPrefixRequestOptions = {}, overrides: Partial<Context> = {}) {
			const context = request(messages, overrides);
			const result = tracker.observe(model, context, options);
			expect(result?.hash).toBe(legacyHash(context, options));
			return result;
		}

		expect(observe()?.change).toBe("initial");
		expect(observe()?.change).toBe("append");
		messages.push(first);
		expect(observe()?.reusedMessages).toBe(0);
		messages.push(reply, second);
		expect(observe()).toMatchObject({ change: "append", reusedMessages: 1 });
		expect(observe()).toMatchObject({ change: "append", reusedMessages: 3 });
		expect(observe({ reasoning: "high" })?.change).toBe("options");
		messages.push(reply);
		expect(observe({ serviceTier: "priority" })?.change).toBe("options");
		messages[1] = second;
		expect(observe()).toMatchObject({ change: "messages", reusedMessages: 1, divergedRole: "assistant" });
		messages.length = 2;
		expect(observe()).toMatchObject({ change: "messages", reusedMessages: 2, divergedRole: "user" });
		messages.push(reply);
		expect(observe()?.change).toBe("append");
		expect(observe({}, { tools: [] })?.change).toBe("tools");
		expect(observe({}, { tools: [], systemPrompt: [] })?.change).toBe("system");
	});

	it("checks every seed slot and mutable provider edit across buffer reuse and resizing", () => {
		const tracker = new PromptPrefixTracker();
		const seeds = Array.from({ length: 32 }, (_, i) => snapshotSeedMessage(createUserMessage(String(i)) as Message));
		const block = { type: "text" as const, text: "original" };
		const mutable = Object.freeze({ role: "user" as const, content: [block], timestamp: 1 });
		const messages: Message[] = [...seeds, mutable];
		const context = request(messages);
		function observe() {
			const result = tracker.observe(model, context);
			expect(result?.hash).toBe(legacyHash(context, {}));
			return result;
		}

		expect(observe()?.change).toBe("initial");
		messages.push(reply);
		expect(observe()?.reusedMessages).toBe(33);
		block.text = "edited";
		expect(observe()).toMatchObject({ change: "messages", reusedMessages: 32, divergedRole: "user" });
		messages[7] = snapshotSeedMessage(reply);
		expect(observe()).toMatchObject({ reusedMessages: 7, divergedRole: "user" });
		messages[7] = seeds[7];
		messages.push(...seeds);
		expect(observe()).toMatchObject({ reusedMessages: 7, divergedRole: "assistant", previousMessages: 34 });
		messages.length = 4;
		expect(observe()).toMatchObject({ reusedMessages: 4, divergedRole: "user", previousMessages: 66 });
		messages.push(seeds[4]);
		expect(observe()).toMatchObject({ change: "append", reusedMessages: 4 });
	});

	it("discards partially overwritten digests after a message serialization failure", () => {
		const tracker = new PromptPrefixTracker();
		const context = request([first, reply]);
		tracker.observe(model, context);
		const cyclic = { ...reply, self: {} };
		cyclic.self = cyclic;
		expect(tracker.observe(model, request([second, cyclic]))).toBeUndefined();
		expect(tracker.observe(model, context)).toMatchObject({
			change: "initial",
			previousMessages: 0,
			hash: legacyHash(context, {}),
		});
	});

	it("classifies a pure append as prefix-preserving and keeps a stable hash for identical requests", () => {
		const tracker = new PromptPrefixTracker();
		const initial = tracker.observe(model, request([first]))!;
		const appended = tracker.observe(model, request([first, reply, second]))!;

		expect(initial).toMatchObject({ change: "initial", messages: 1, reusedMessages: 0, previousMessages: 0 });
		expect(appended).toMatchObject({ change: "append", messages: 3, reusedMessages: 1, previousMessages: 1 });
		expect(appended.divergedRole).toBeUndefined();
		expect(appended.hash).toMatch(/^[0-9a-f]{16}$/);

		const replay = new PromptPrefixTracker();
		replay.observe(model, request([first]));
		expect(replay.observe(model, request([first, reply, second]))?.hash).toBe(appended.hash);
	});

	it("hashes tool schemas with bigint bounds and never throws on unserializable requests", () => {
		const tracker = new PromptPrefixTracker();
		const bigintTool = {
			...tool,
			parameters: { type: "object", properties: { n: { type: "integer", maximum: 2n ** 63n } } },
		} as unknown as Tool;
		expect(tracker.observe(model, request([first], { tools: [bigintTool] }))?.change).toBe("initial");
		expect(tracker.observe(model, request([first, second], { tools: [bigintTool] }))?.change).toBe("append");

		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(tracker.observe(model, request([first], { tools: [cyclic as unknown as Tool] }))).toBeUndefined();
		// The lineage restarts after an unhashable request.
		expect(tracker.observe(model, request([first]))?.change).toBe("initial");
	});

	it("attributes the first mutated layer in provider cache order", () => {
		const tracker = new PromptPrefixTracker();
		tracker.observe(model, request([first]));

		const system = tracker.observe(model, request([first, second], { systemPrompt: ["Changed."] }));
		expect(system?.change).toBe("system");
		// Tools precede the system prompt in the cached prefix, so a combined change is attributed to tools.
		const tools = tracker.observe(model, request([first, second], { systemPrompt: ["Other."], tools: [] }));
		expect(tools?.change).toBe("tools");
		const switched = tracker.observe({ provider: "openai", id: "gpt" }, request([first, second], { tools: [] }));
		expect(switched).toMatchObject({ change: "model", reusedMessages: 0 });
	});

	it("attributes a serialization-option change with byte-identical prompts to the client", () => {
		const tracker = new PromptPrefixTracker();
		tracker.observe(model, request([first]), { toolChoice: "auto" });
		const forced = tracker.observe(model, request([first, reply, second]), {
			toolChoice: { type: "tool", name: "read" },
		});
		expect(forced).toMatchObject({ change: "options", reusedMessages: 1 });
		// A prompt-layer rewrite still takes precedence over an option change.
		const rewritten = tracker.observe(model, request([second]), { toolChoice: "auto" });
		expect(rewritten?.change).toBe("messages");
		// Same options again with an appended suffix is a pure append.
		expect(tracker.observe(model, request([second, reply]), { toolChoice: "auto" })?.change).toBe("append");
	});

	it("records how far the message prefix survived and which role was rewritten", () => {
		const tracker = new PromptPrefixTracker();
		tracker.observe(model, request([first, reply, second]));
		const rewrittenReply = createAssistantMessage([{ type: "text", text: "edited" }]) as Message;

		const rewritten = tracker.observe(model, request([first, rewrittenReply, second]));
		expect(rewritten).toMatchObject({
			change: "messages",
			reusedMessages: 1,
			previousMessages: 3,
			divergedRole: "assistant",
		});

		// Dropping the tail (e.g. a removed ephemeral message) is a client-side rewrite too.
		const truncated = tracker.observe(model, request([first]));
		expect(truncated).toMatchObject({ change: "messages", reusedMessages: 1, divergedRole: "assistant" });
	});
});

describe("agent loop prompt-prefix telemetry", () => {
	function streamReturning(message: () => AssistantMessage): StreamFn {
		return () => {
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const final = message();
				stream.push({ type: "done", reason: "stop", message: final });
				stream.end(final);
			});
			return stream;
		};
	}

	async function run(context: AgentContext, config: AgentLoopConfig): Promise<AssistantMessage> {
		const stream = agentLoopContinue(
			context,
			config,
			undefined,
			streamReturning(() => createAssistantMessage([{ type: "text", text: "ok" }])),
		);
		for await (const _event of stream) {
			// drain
		}
		await stream.result();
		const last = context.messages[context.messages.length - 1] as AssistantMessage;
		expect(last.role).toBe("assistant");
		return last;
	}

	it("stamps each assistant turn with the prefix change of the request that produced it", async () => {
		const mock = createMockModel();
		const context: AgentContext = {
			systemPrompt: ["You are helpful."],
			messages: [createUserMessage("first")],
			tools: [],
		};
		const config: AgentLoopConfig = {
			model: mock,
			promptPrefixTracker: new PromptPrefixTracker(),
			convertToLlm: (messages: AgentMessage[]) =>
				messages.filter((m): m is Message => m.role === "user" || m.role === "assistant"),
		};

		const firstTurn = await run(context, config);
		expect(firstTurn.promptPrefix).toMatchObject({ change: "initial", messages: 1 });

		context.messages.push(createUserMessage("second"));
		const appendTurn = await run(context, config);
		expect(appendTurn.promptPrefix).toMatchObject({ change: "append", messages: 3, reusedMessages: 1 });

		context.systemPrompt = ["You are helpful.", "Injected mid-session."];
		context.messages.push(createUserMessage("third"));
		const mutatedTurn = await run(context, config);
		expect(mutatedTurn.promptPrefix).toMatchObject({ change: "system", messages: 5, reusedMessages: 3 });
	});

	it("starts a new prefix lineage after Agent.reset()", async () => {
		const mock = createMockModel({ responses: Array.from({ length: 3 }, () => ({ content: ["ack"] })) });
		const agent = new Agent({
			initialState: { model: mock, systemPrompt: ["s"], tools: [], messages: [] },
			streamFn: mock.stream,
		});
		const lastPrefix = () =>
			(agent.state.messages.findLast(m => m.role === "assistant") as AssistantMessage | undefined)?.promptPrefix;

		await agent.prompt("old session");
		expect(lastPrefix()?.change).toBe("initial");
		await agent.prompt("old session follow-up");
		expect(lastPrefix()?.change).toBe("append");

		// /new, context clear, and handoff reuse the Agent through reset(): the first
		// request of the successor is a cold start, not a client-side rewrite.
		agent.reset();
		await agent.prompt("new session");
		expect(lastPrefix()).toMatchObject({ change: "initial", previousMessages: 0, reusedMessages: 0 });
	});

	it("leaves assistant messages untouched when no tracker is configured", async () => {
		const mock = createMockModel();
		const context: AgentContext = { systemPrompt: ["s"], messages: [createUserMessage("hi")], tools: [] };
		const turn = await run(context, {
			model: mock,
			convertToLlm: (messages: AgentMessage[]) => messages.filter((m): m is Message => m.role === "user"),
		});
		expect(turn.promptPrefix).toBeUndefined();
	});
});
