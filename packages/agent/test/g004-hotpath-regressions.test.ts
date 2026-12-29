import { describe, expect, it, spyOn } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, Context, Message, Tool } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as z from "zod/v4";
import { normalizeAnthropicToolSchema } from "../../ai/src/providers/anthropic";
import {
	flattenToolRootCombinators,
	normalizeSchemaForCCA,
	normalizeSchemaForGoogle,
	sanitizeSchemaForOpenAIResponses,
	toolWireSchema,
} from "../../ai/src/utils/schema";
import { agentLoop, agentLoopContinue } from "../src/agent-loop";
import {
	AppendOnlyContextManager,
	hashJsonStructural,
	isFrozenJsonSnapshot,
	StablePrefix,
	tryHashPlainJson,
} from "../src/append-only-context";
import { PromptPrefixTracker } from "../src/prompt-prefix-telemetry";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool, StreamFn } from "../src/types";
import { createAssistantMessage, createUserMessage } from "./helpers";

const BUILD_OPTS = { intentTracing: false } as const;
const MODEL_INFO = { provider: "anthropic", id: "claude-sonnet" } as const;

function makeTool(
	name: string,
	overrides?: Partial<Pick<AgentTool, "description" | "parameters" | "strict" | "customFormat" | "customWireName">>,
): AgentTool {
	return {
		name,
		label: name,
		description: overrides?.description ?? `Tool ${name}`,
		parameters: overrides?.parameters ?? {
			type: "object",
			properties: {
				path: { type: "string", description: "workspace path" },
			},
			required: ["path"],
		},
		...(overrides?.strict !== undefined ? { strict: overrides.strict } : {}),
		...(overrides?.customFormat !== undefined ? { customFormat: overrides.customFormat } : {}),
		...(overrides?.customWireName !== undefined ? { customWireName: overrides.customWireName } : {}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	} as AgentTool;
}

function makeAgentContext(overrides?: Partial<AgentContext>): AgentContext {
	return {
		systemPrompt: ["You are helpful."],
		messages: [],
		tools: [
			makeTool("read", {
				customFormat: { syntax: "lark", definition: "start: /[a-z]+/" },
			}),
		],
		...overrides,
	};
}

function createMutableStreamingAssistant(
	model: { api: AssistantMessage["api"]; provider: AssistantMessage["provider"]; id: string },
	content: AssistantMessage["content"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: 10,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 30,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1000,
	};
}

function createScriptedStream(
	steps: Array<() => AssistantMessageEvent>,
	finalMessage: () => AssistantMessage,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	let index = 0;
	(stream as unknown as { [Symbol.asyncIterator]: () => AsyncIterator<AssistantMessageEvent> })[Symbol.asyncIterator] =
		() => ({
			async next() {
				if (index < steps.length) {
					const event = steps[index++]!();
					if (event.type === "done" || event.type === "error") {
						stream.end(finalMessage());
					}
					return { done: false, value: event };
				}
				stream.end(finalMessage());
				return { done: true, value: undefined };
			},
			async return() {
				stream.end(finalMessage());
				return { done: true, value: undefined };
			},
		});
	return stream;
}

// ---------------------------------------------------------------------------
// StablePrefix immutability, provider schema compatibility & snapshot isolation
// ---------------------------------------------------------------------------

describe("G004 StablePrefix freezing & snapshot isolation", () => {
	it("freezes systemPrompt, tools array, tool wrappers, and customFormat while isolating #snapshot.tools from parameters mutation", () => {
		const prefix = new StablePrefix();
		const ctx = makeAgentContext();
		prefix.build(ctx, BUILD_OPTS);
		const fpBefore = prefix.fingerprint;
		const versionBefore = prefix.version;

		const out = prefix.toContext();
		expect(Object.isFrozen(out.systemPrompt)).toBe(true);
		expect(isFrozenJsonSnapshot(out.systemPrompt)).toBe(true);
		expect(Object.isFrozen(out.tools)).toBe(true);
		expect(Object.isFrozen(out.tools[0])).toBe(true);
		expect(Object.isFrozen(out.tools[0]!.customFormat)).toBe(true);

		expect(() => {
			(out.systemPrompt as string[]).push("tampered");
		}).toThrow(TypeError);
		expect(() => {
			(out.tools as Tool[]).push(out.tools[0]!);
		}).toThrow(TypeError);
		expect(() => {
			(out.tools[0] as { name: string }).name = "tampered";
		}).toThrow(TypeError);
		expect(() => {
			(out.tools[0]!.customFormat as { definition: string }).definition = "tampered";
		}).toThrow(TypeError);

		// Provider adapters stamp non-enumerable symbol caches onto tool.parameters,
		// so tool.parameters stays extensible. Even if a caller mutates it in place,
		// StablePrefix.#snapshot.tools, fingerprint, version, exportSnapshot(), and
		// subsequent toContext() calls must remain completely uncorrupted.
		const params = out.tools[0]!.parameters as Record<string, unknown>;
		params.tampered = true;
		((params.properties as Record<string, Record<string, unknown>>).path as Record<string, unknown>).type = "number";

		expect(prefix.fingerprint).toBe(fpBefore);
		expect(prefix.version).toBe(versionBefore);
		const exported = prefix.exportSnapshot()!;
		expect((exported.tools[0]!.parameters as Record<string, unknown>).tampered).toBeUndefined();
		expect(
			(exported.tools[0]!.parameters as Record<string, Record<string, Record<string, unknown>>>).properties.path
				.type,
		).toBe("string");

		const freshOut = prefix.toContext();
		expect(freshOut.tools).not.toBe(out.tools);
		expect((freshOut.tools[0]!.parameters as Record<string, unknown>).tampered).toBeUndefined();
		expect(
			(freshOut.tools[0]!.parameters as Record<string, Record<string, Record<string, unknown>>>).properties.path
				.type,
		).toBe("string");
	});

	it("preserves identical immutability and isolation after importSnapshot()", () => {
		const source = new StablePrefix();
		source.build(makeAgentContext(), BUILD_OPTS);
		const exported = source.exportSnapshot()!;

		const imported = new StablePrefix();
		imported.importSnapshot(exported, BUILD_OPTS);
		const fpBefore = imported.fingerprint;
		const versionBefore = imported.version;

		const out = imported.toContext();
		expect(Object.isFrozen(out.systemPrompt)).toBe(true);
		expect(isFrozenJsonSnapshot(out.systemPrompt)).toBe(true);
		expect(Object.isFrozen(out.tools)).toBe(true);
		expect(Object.isFrozen(out.tools[0])).toBe(true);
		expect(Object.isFrozen(out.tools[0]!.customFormat)).toBe(true);

		expect(() => {
			(out.tools[0] as { description: string }).description = "tampered";
		}).toThrow(TypeError);

		(out.tools[0]!.parameters as Record<string, unknown>).injected = "bad";
		expect(imported.fingerprint).toBe(fpBefore);
		expect(imported.version).toBe(versionBefore);
		expect((imported.toContext().tools[0]!.parameters as Record<string, unknown>).injected).toBeUndefined();
	});

	it("allows all @gajae-code/ai provider schema utilities to stamp symbol caches onto toContext().tools and keeps view identity across turns", () => {
		const zodTool = {
			name: "bash",
			label: "bash",
			description: "run command",
			parameters: z.object({
				command: z.string(),
				env: z.record(z.string(), z.unknown()).optional(),
			}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		} as unknown as AgentTool;

		const manager = new AppendOnlyContextManager();
		const agentCtx = makeAgentContext({ tools: [zodTool] });
		const first = manager.build(agentCtx, { intentTracing: true });
		const tool = first.tools![0]!;

		// Exercise every provider schema normalizer that stamps symbol caches.
		const wire = toolWireSchema(tool);
		expect(wire).toBeDefined();
		expect(flattenToolRootCombinators(wire)).toBeDefined();
		expect(sanitizeSchemaForOpenAIResponses(wire)).toBeDefined();
		expect(normalizeSchemaForGoogle(wire)).toBeDefined();
		expect(normalizeSchemaForCCA(wire)).toBeDefined();
		expect(normalizeAnthropicToolSchema(wire)).toBeDefined();

		// Symbol stamps must NOT trigger re-materialization on the next turn.
		const second = manager.build(agentCtx, { intentTracing: true });
		expect(second.tools).toBe(first.tools);
		expect(second.tools![0]).toBe(first.tools![0]);
	});
});

// ---------------------------------------------------------------------------
// PromptPrefixTracker frozen fast path & mutation detection
// ---------------------------------------------------------------------------

describe("G004 PromptPrefixTracker frozen fast paths & mutation detection", () => {
	it("reuses frozen snapshots without re-serializing systemPrompt or synced messages while ignoring provider symbol stamps on tools", () => {
		const manager = new AppendOnlyContextManager();
		const agentCtx = makeAgentContext({
			systemPrompt: ["System section A", "System section B"],
			tools: [
				makeTool("bash", {
					parameters: z.object({ command: z.string() }) as unknown as Record<string, unknown>,
				}),
			],
		});
		const m1 = createUserMessage("turn 1") as Message;
		const m2 = createAssistantMessage([{ type: "text", text: "reply 1" }]) as Message;
		const m3 = createUserMessage("turn 2") as Message;

		manager.syncMessages([m1, m2]);
		const ctx1 = manager.build(agentCtx, { intentTracing: true });
		const tracker = new PromptPrefixTracker();
		const obs1 = tracker.observe(MODEL_INFO, ctx1)!;
		expect(obs1.change).toBe("initial");

		// Provider stamps symbol caches onto ctx1.tools[0].parameters.
		toolWireSchema(ctx1.tools![0]!);
		normalizeAnthropicToolSchema(ctx1.tools![0]!.parameters);

		manager.syncMessages([m1, m2, m3]);
		const ctx2 = manager.build(agentCtx, { intentTracing: true });
		expect(isFrozenJsonSnapshot(ctx2.systemPrompt)).toBe(true);
		expect(isFrozenJsonSnapshot(ctx2.messages[0])).toBe(true);
		expect(isFrozenJsonSnapshot(ctx2.messages[1])).toBe(true);

		const stringifySpy = spyOn(JSON, "stringify");
		try {
			const obs2 = tracker.observe(MODEL_INFO, ctx2)!;
			expect(obs2).toMatchObject({ change: "append", reusedMessages: 2, messages: 3 });
			// Only the newly appended message m3 needs JSON.stringify; frozen systemPrompt,
			// frozen prior messages m1/m2, and unchanged tools hit fast paths without stringify.
			expect(stringifySpy.mock.calls).toHaveLength(1);
			expect(stringifySpy.mock.calls[0]?.[0]).toEqual(m3);
		} finally {
			stringifySpy.mockRestore();
		}
	});

	it("detects in-place mutations of unfrozen tools, tool.parameters, and customFormat", () => {
		const tracker = new PromptPrefixTracker();
		const userMsg = createUserMessage("hello") as Message;
		const params: Record<string, unknown> = {
			type: "object",
			properties: { query: { type: "string" } },
		};
		const customFormat: Record<string, unknown> = { type: "text", mode: "raw" };
		const mutableTools: Tool[] = [
			{
				name: "search",
				description: "Search docs",
				parameters: params,
				customFormat,
			} as unknown as Tool,
		];
		const makeReq = (): Context => ({
			systemPrompt: ["Sys"],
			tools: mutableTools,
			messages: [userMsg],
		});

		expect(tracker.observe(MODEL_INFO, makeReq())?.change).toBe("initial");
		expect(tracker.observe(MODEL_INFO, makeReq())?.change).toBe("append");

		// Mutate nested tool.parameters in place.
		((params.properties as Record<string, Record<string, unknown>>).query as Record<string, unknown>).type = "number";
		expect(tracker.observe(MODEL_INFO, makeReq())?.change).toBe("tools");
		expect(tracker.observe(MODEL_INFO, makeReq())?.change).toBe("append");

		// Mutate customFormat in place.
		customFormat.mode = "structured";
		expect(tracker.observe(MODEL_INFO, makeReq())?.change).toBe("tools");
		expect(tracker.observe(MODEL_INFO, makeReq())?.change).toBe("append");

		// Mutate top-level tool description in place.
		mutableTools[0]!.description = "Updated description";
		expect(tracker.observe(MODEL_INFO, makeReq())?.change).toBe("tools");
	});
});

// ---------------------------------------------------------------------------
// hashJsonStructural / tryHashPlainJson JSON-parity & isIntentFieldDisabled
// ---------------------------------------------------------------------------

describe("G004 hashJsonStructural / tryHashPlainJson JSON parity & PI_NO_INTENT", () => {
	const outA = new Uint32Array(2);
	const outB = new Uint32Array(2);

	function plainDigest(value: unknown, allowBigInt = false): [boolean, number, number] {
		const ok = tryHashPlainJson(value, outA, allowBigInt);
		return [ok, outA[0]!, outA[1]!];
	}

	it("matches JSON.stringify parity for -0 vs 0, NaN/Infinity, and sparse arrays", () => {
		// -0 and 0 serialize identically in JSON.
		expect(hashJsonStructural({ n: -0 })).toBe(hashJsonStructural({ n: 0 }));
		expect(tryHashPlainJson({ n: -0 }, outA)).toBe(true);
		expect(tryHashPlainJson({ n: 0 }, outB)).toBe(true);
		expect([outA[0], outA[1]]).toEqual([outB[0], outB[1]]);

		// Non-finite numbers serialize as null in JSON.
		const nullDigest = hashJsonStructural({ a: null, b: null, c: null });
		expect(hashJsonStructural({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: Number.NEGATIVE_INFINITY })).toBe(
			nullDigest,
		);
		expect(tryHashPlainJson({ a: null, b: null, c: null }, outA)).toBe(true);
		expect(tryHashPlainJson({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: Number.NEGATIVE_INFINITY }, outB)).toBe(
			true,
		);
		expect([outA[0], outA[1]]).toEqual([outB[0], outB[1]]);

		// Sparse array holes, explicit undefined, and null all serialize as null.
		// biome-ignore lint/suspicious/noSparseArray: intentional sparse array parity test
		const sparse = [1, , 3];
		const withUndefined = [1, undefined, 3];
		const withNull = [1, null, 3];
		expect(hashJsonStructural(sparse)).toBe(hashJsonStructural(withNull));
		expect(hashJsonStructural(withUndefined)).toBe(hashJsonStructural(withNull));
		expect(tryHashPlainJson(sparse, outA)).toBe(true);
		expect(tryHashPlainJson(withNull, outB)).toBe(true);
		expect([outA[0], outA[1]]).toEqual([outB[0], outB[1]]);
		expect(tryHashPlainJson(withUndefined, outB)).toBe(true);
		expect([outA[0], outA[1]]).toEqual([outB[0], outB[1]]);
	});

	it("distinguishes long (>64-char) strings that differ only by unpaired surrogates", () => {
		const a = "\uD800".repeat(70);
		const b = "\uD801".repeat(70);
		expect(hashJsonStructural({ s: a })).not.toBe(hashJsonStructural({ s: b }));
		expect(tryHashPlainJson({ s: a }, outA)).toBe(true);
		expect(tryHashPlainJson({ s: b }, outB)).toBe(true);
		expect([outA[0], outA[1]]).not.toEqual([outB[0], outB[1]]);
	});

	it("handles toJSON, getters, Proxies, circular references, and bigint consistently", () => {
		// toJSON: hashJsonStructural evaluates once (including self-returning); tryHashPlainJson bails out.
		let calls = 0;
		const withToJson = {
			toJSON(key: string) {
				calls++;
				return { k: key, v: 42 };
			},
		};
		expect(hashJsonStructural(withToJson)).toBe(hashJsonStructural({ k: "", v: 42 }));
		expect(calls).toBe(1);
		expect(plainDigest(withToJson)[0]).toBe(false);

		const selfToJson = {
			v: 7,
			toJSON() {
				return this;
			},
		};
		expect(hashJsonStructural(selfToJson)).toBe(hashJsonStructural({ v: 7 }));

		// Getters: hashJsonStructural evaluates getter; tryHashPlainJson bails out.
		let getterReads = 0;
		const withGetter = {
			get value() {
				getterReads++;
				return "computed";
			},
		};
		expect(hashJsonStructural(withGetter)).toBe(hashJsonStructural({ value: "computed" }));
		expect(getterReads).toBe(1);
		expect(plainDigest(withGetter)[0]).toBe(false);

		// Proxies: tryHashPlainJson bails out; hashJsonStructural walks transparently.
		const proxied = new Proxy({ a: 1 }, {});
		expect(plainDigest(proxied)[0]).toBe(false);
		expect(hashJsonStructural(proxied)).toBe(hashJsonStructural({ a: 1 }));

		// Circular references: hashJsonStructural throws TypeError; tryHashPlainJson returns false (and cleans up state).
		const cyclic: Record<string, unknown> = { a: 1 };
		cyclic.self = cyclic;
		expect(() => hashJsonStructural(cyclic)).toThrow(TypeError);
		expect(plainDigest(cyclic)[0]).toBe(false);
		// Verify shared hash state recovered cleanly after bailout/throw.
		expect(tryHashPlainJson({ ok: true }, outA)).toBe(true);
		expect(hashJsonStructural({ ok: true })).toBe(hashJsonStructural({ ok: true }));

		// BigInt: hashJsonStructural throws TypeError; tryHashPlainJson rejects when allowBigInt=false and accepts when true.
		expect(() => hashJsonStructural({ n: 123n })).toThrow(TypeError);
		expect(plainDigest({ n: 123n }, false)[0]).toBe(false);
		expect(tryHashPlainJson({ n: 123n }, outA, true)).toBe(true);
		expect(tryHashPlainJson({ n: 124n }, outB, true)).toBe(true);
		expect([outA[0], outA[1]]).not.toEqual([outB[0], outB[1]]);
	});

	it("invalidates StablePrefix fast path when PI_NO_INTENT toggles at runtime", () => {
		const prev = process.env.PI_NO_INTENT;
		try {
			delete process.env.PI_NO_INTENT;
			const prefix = new StablePrefix();
			const ctx = makeAgentContext();

			expect(prefix.build(ctx, { intentTracing: true })).toBe(true);
			const fpEnabled = prefix.fingerprint;
			const propsEnabled = (prefix.toContext().tools[0]!.parameters as { properties: Record<string, unknown> })
				.properties;
			expect(Object.hasOwn(propsEnabled, "intent")).toBe(true);

			// Same inputs, unchanged env => cache hit.
			expect(prefix.build(ctx, { intentTracing: true })).toBe(false);

			// Toggle PI_NO_INTENT on => must invalidate fast path and drop `intent`.
			process.env.PI_NO_INTENT = "1";
			expect(prefix.build(ctx, { intentTracing: true })).toBe(true);
			expect(prefix.fingerprint).not.toBe(fpEnabled);
			const propsDisabled = (prefix.toContext().tools[0]!.parameters as { properties: Record<string, unknown> })
				.properties;
			expect(Object.hasOwn(propsDisabled, "intent")).toBe(false);

			// Toggle PI_NO_INTENT back off => restores original fingerprint.
			delete process.env.PI_NO_INTENT;
			expect(prefix.build(ctx, { intentTracing: true })).toBe(true);
			expect(prefix.fingerprint).toBe(fpEnabled);
		} finally {
			if (prev === undefined) delete process.env.PI_NO_INTENT;
			else process.env.PI_NO_INTENT = prev;
		}
	});
});

// ---------------------------------------------------------------------------
// agent-loop convertedContextCache keying across appendOnlyContext
// ---------------------------------------------------------------------------

describe("G004 convertedContextCache keying across appendOnlyContext", () => {
	it("reuses converted cache across distinct AgentLoopConfig objects sharing the same appendOnlyContext and invalidates on mutation", async () => {
		const mock = createMockModel();
		const appendOnly = new AppendOnlyContextManager();
		const convertCalls: number[] = [];
		const convertToLlm = (messages: AgentMessage[]): Message[] => {
			convertCalls.push(messages.length);
			return messages.filter(
				(m): m is Message => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
			);
		};
		const captured: Context[] = [];
		const streamFn: StreamFn = (_model, context) => {
			captured.push(context);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = createAssistantMessage([{ type: "text", text: "ack" }]);
				stream.push({ type: "done", reason: "stop", message: msg });
				stream.end(msg);
			});
			return stream;
		};

		const runWithFreshConfig = async (context: AgentContext): Promise<void> => {
			// Fresh config object each turn (mirrors Agent creating a new config per prompt).
			const config: AgentLoopConfig = {
				model: mock,
				appendOnlyContext: appendOnly,
				convertToLlm,
			};
			const stream = agentLoopContinue(context, config, undefined, streamFn);
			for await (const _event of stream) {
				// drain
			}
			await stream.result();
			if (context.messages.at(-1)?.role === "assistant") {
				context.messages.pop();
			}
		};

		const firstMsg = createUserMessage("turn-1");
		const context: AgentContext = {
			systemPrompt: ["Sys"],
			messages: [firstMsg],
			tools: [],
		};

		// Turn 1: cold convert (1 message).
		await runWithFreshConfig(context);
		expect(convertCalls).toEqual([1]);

		// Turn 2: fresh config object, identical messages => full cache hit (0 convert calls).
		await runWithFreshConfig(context);
		expect(convertCalls).toEqual([1]);

		// Turn 3: append new message with fresh config object => suffix-only conversion (1 message).
		context.messages.push(createUserMessage("turn-2"));
		await runWithFreshConfig(context);
		expect(convertCalls).toEqual([1, 1]);
		expect(captured.at(-1)!.messages.map(m => m.content)).toEqual(["turn-1", "turn-2"]);

		// Turn 4: mutate earlier message in place => cache invalidates and re-converts full transcript (2 messages).
		firstMsg.content = "turn-1-edited";
		await runWithFreshConfig(context);
		expect(convertCalls).toEqual([1, 1, 2]);
		expect(captured.at(-1)!.messages.map(m => m.content)).toEqual(["turn-1-edited", "turn-2"]);
	});
});

// ---------------------------------------------------------------------------
// agent-loop incremental streaming shell state machine & slack verification
// ---------------------------------------------------------------------------

describe("G004 incremental streaming shell state machine & slack verification", () => {
	it("streams text, thinking (with signature), and flat-arg toolCall deltas via incremental shells without per-delta structuredClone", async () => {
		const model = createMockModel();
		(model as { provider: string; id: string }).provider = "venice";
		(model as { provider: string; id: string }).id = "deepseek-r1";

		// Mirror real provider block progression: thinking (index 0) -> text (index 1) -> toolCall (index 2).
		const livePartial = createMutableStreamingAssistant(model, [
			{ type: "thinking", thinking: "", thinkingSignature: "sig-0" },
		]);

		const steps: Array<() => AssistantMessageEvent> = [() => ({ type: "start", partial: livePartial })];
		for (let i = 0; i < 8; i++) {
			steps.push(() => {
				const delta = `t${i}-`;
				(livePartial.content[0] as { type: "thinking"; thinking: string }).thinking += delta;
				return { type: "thinking_delta", contentIndex: 0, delta, partial: livePartial };
			});
		}
		steps.push(() => {
			livePartial.content.push({ type: "text", text: "" });
			return { type: "text_start", contentIndex: 1, partial: livePartial };
		});
		for (let i = 0; i < 8; i++) {
			steps.push(() => {
				const delta = `w${i}-`;
				(livePartial.content[1] as { type: "text"; text: string }).text += delta;
				return { type: "text_delta", contentIndex: 1, delta, partial: livePartial };
			});
		}
		steps.push(() => {
			livePartial.content.push({ type: "toolCall", id: "call-1", name: "read", arguments: {} });
			return { type: "toolcall_start", contentIndex: 2, partial: livePartial };
		});
		for (let i = 0; i < 8; i++) {
			steps.push(() => {
				(livePartial.content[2] as { type: "toolCall"; arguments: Record<string, unknown> }).arguments = {
					path: "src/a.ts",
					line: i + 1,
					strict: i % 2 === 0,
					note: null,
				};
				return {
					type: "toolcall_delta",
					contentIndex: 2,
					delta: `,"line":${i + 1}`,
					partial: livePartial,
				};
			});
		}
		steps.push(() => ({ type: "done", reason: "stop", message: livePartial }));

		const updates: AssistantMessage[] = [];
		let streamCalls = 0;
		let cloneCalls = 0;
		const cloneSpy = spyOn(globalThis, "structuredClone");
		try {
			for await (const event of agentLoop(
				[createUserMessage("run")],
				{ systemPrompt: [], messages: [], tools: [makeTool("read")] },
				{
					model,
					fallbackManaged: true,
					convertToLlm: messages => messages as Message[],
				},
				undefined,
				() => {
					streamCalls++;
					if (streamCalls === 1) {
						return createScriptedStream(steps, () => livePartial);
					}
					const followUp = createMutableStreamingAssistant(model, [{ type: "text", text: "finished" }]);
					return createScriptedStream(
						[
							() => ({ type: "start", partial: followUp }),
							() => ({ type: "done", reason: "stop", message: followUp }),
						],
						() => followUp,
					);
				},
			)) {
				if (event.type === "message_update" && event.message.role === "assistant") {
					updates.push(event.message);
				}
			}
			cloneCalls = cloneSpy.mock.calls.length;
		} finally {
			cloneSpy.mockRestore();
		}

		// 8 thinking_delta + text_start + 8 text_delta + toolcall_start + 8 toolcall_delta = 26 updates
		expect(updates).toHaveLength(26);
		// Incremental shell state eliminates per-delta structuredClone across all 24 deltas.
		expect(cloneCalls).toBeLessThan(updates.length);
		expect(updates[7]!.content[0]).toEqual({
			type: "thinking",
			thinking: "t0-t1-t2-t3-t4-t5-t6-t7-",
			thinkingSignature: "sig-0",
		});
		expect(updates[16]!.content[1]).toEqual({
			type: "text",
			text: "w0-w1-w2-w3-w4-w5-w6-w7-",
		});
		expect(updates[25]!.content[2]).toMatchObject({
			type: "toolCall",
			arguments: { path: "src/a.ts", line: 8, strict: false, note: null },
		});
	});

	it("preserves an own __proto__ argument key through the flat incremental toolCall shell", async () => {
		const model = createMockModel();
		(model as { provider: string; id: string }).provider = "venice";
		(model as { provider: string; id: string }).id = "deepseek-r1";

		const protoArgs = JSON.parse('{"ordinary":"kept","__proto__":7}') as Record<string, unknown>;
		expect(Object.hasOwn(protoArgs, "__proto__")).toBe(true);

		const livePartial = createMutableStreamingAssistant(model, [
			{ type: "toolCall", id: "call-proto", name: "read", arguments: {} },
		]);
		const steps: Array<() => AssistantMessageEvent> = [
			() => ({ type: "start", partial: livePartial }),
			() => {
				(livePartial.content[0] as { type: "toolCall"; arguments: Record<string, unknown> }).arguments = protoArgs;
				return { type: "toolcall_delta", contentIndex: 0, delta: "", partial: livePartial };
			},
			() => ({ type: "done", reason: "stop", message: livePartial }),
		];

		let streamCalls = 0;
		let observedArgs: Record<string, unknown> | undefined;
		for await (const event of agentLoop(
			[createUserMessage("run")],
			{ systemPrompt: [], messages: [], tools: [makeTool("read")] },
			{
				model,
				fallbackManaged: true,
				convertToLlm: messages => messages as Message[],
			},
			undefined,
			() => {
				streamCalls++;
				if (streamCalls === 1) return createScriptedStream(steps, () => livePartial);
				const followUp = createMutableStreamingAssistant(model, [{ type: "text", text: "finished" }]);
				return createScriptedStream(
					[
						() => ({ type: "start", partial: followUp }),
						() => ({ type: "done", reason: "stop", message: followUp }),
					],
					() => followUp,
				);
			},
		)) {
			if (event.type === "message_update" && event.message.role === "assistant") {
				const block = event.message.content[0];
				if (block?.type === "toolCall") {
					observedArgs = block.arguments as Record<string, unknown>;
				}
			}
		}

		expect(observedArgs).toBeDefined();
		expect(Object.hasOwn(observedArgs!, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(observedArgs!, "__proto__")?.value).toBe(7);
		expect(observedArgs!.ordinary).toBe("kept");
	});

	it("preserves own __proto__ keys in nested tool-call arguments through the fast detached snapshot", async () => {
		const model = createMockModel();
		const nestedArgs = JSON.parse(
			'{"ordinary":"kept","__proto__":7,"nested":{"__proto__":9,"inner":"ok"}}',
		) as Record<string, unknown>;
		const finalMessage = createMutableStreamingAssistant(model, [
			{ type: "toolCall", id: "call-proto-nested", name: "read", arguments: nestedArgs },
		]);
		const steps: Array<() => AssistantMessageEvent> = [
			() => ({ type: "start", partial: finalMessage }),
			() => ({ type: "done", reason: "stop", message: finalMessage }),
		];

		let observedArgs: Record<string, unknown> | undefined;
		for await (const event of agentLoop(
			[createUserMessage("run")],
			{ systemPrompt: [], messages: [], tools: [makeTool("read")] },
			{
				model,
				convertToLlm: messages => messages as Message[],
			},
			undefined,
			() => createScriptedStream(steps, () => finalMessage),
		)) {
			if (event.type === "message_end" && event.message.role === "assistant") {
				const block = event.message.content[0];
				if (block?.type === "toolCall") {
					observedArgs = block.arguments as Record<string, unknown>;
					break;
				}
			}
		}

		expect(observedArgs).toBeDefined();
		expect(Object.hasOwn(observedArgs!, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(observedArgs!, "__proto__")?.value).toBe(7);
		const nested = observedArgs!.nested as Record<string, unknown>;
		expect(Object.hasOwn(nested, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(nested, "__proto__")?.value).toBe(9);
	});

	it("catches adversarial prefix rewrites via slack re-verification (#verifyUnverifiedEntries) and enforces staging byte cap", async () => {
		const prevCap = process.env.GJC_FALLBACK_MAX_STAGED_BYTES;
		// Cap fits the initial 2,200-byte ASCII frame comfortably (~10 KB staged),
		// but rewriting the 2,200-char prefix into 6-byte JSON-escaped NULs (\u0000)
		// expands even a single frame past 24,000 B so compaction cannot hide it.
		process.env.GJC_FALLBACK_MAX_STAGED_BYTES = "24000";
		try {
			const model = createMockModel();
			(model as { provider: string; id: string }).provider = "venice";
			(model as { provider: string; id: string }).id = "deepseek-r1";

			const prefixLen = 2200;
			const livePartial = createMutableStreamingAssistant(model, [{ type: "text", text: "a".repeat(prefixLen) }]);
			const deltaCount = 6;
			const steps: Array<() => AssistantMessageEvent> = [() => ({ type: "start", partial: livePartial })];
			for (let i = 0; i < deltaCount; i++) {
				steps.push(() => {
					const block = livePartial.content[0] as { type: "text"; text: string };
					// Adversarial rewrite: preserve total length === prev.length + delta.length
					// AND endsWith(delta), while turning ASCII prefix bytes into 6-byte `\u0000`
					// escapes so the optimistic incremental estimate undercounts real JSON bytes.
					const delta = "z";
					block.text = `${"\u0000".repeat(block.text.length)}${delta}`;
					return { type: "text_delta", contentIndex: 0, delta, partial: livePartial };
				});
			}
			steps.push(() => ({ type: "done", reason: "stop", message: livePartial }));

			const terminalMessages: AssistantMessage[] = [];
			let caughtError: unknown;
			try {
				for await (const event of agentLoop(
					[createUserMessage("adversarial")],
					{ systemPrompt: [], messages: [], tools: [] },
					{
						model,
						fallbackManaged: true,
						convertToLlm: messages => messages as Message[],
					},
					undefined,
					() => createScriptedStream(steps, () => livePartial),
				)) {
					if (event.type === "message_end" && event.message.role === "assistant") {
						terminalMessages.push(event.message);
					}
				}
			} catch (error) {
				caughtError = error;
			}

			// Slack verification must catch the prefix expansion and reject with overflow
			// rather than allowing the unverified frames to blow past maxStagedBytes.
			const overflowed =
				(caughtError instanceof Error && /overflow/i.test(`${caughtError.name} ${caughtError.message}`)) ||
				terminalMessages.some(
					m =>
						m.stopReason === "error" &&
						(m.bufferOverflow !== undefined || /overflow/i.test(m.errorMessage ?? "")),
				);
			expect(overflowed).toBe(true);
		} finally {
			if (prevCap === undefined) delete process.env.GJC_FALLBACK_MAX_STAGED_BYTES;
			else process.env.GJC_FALLBACK_MAX_STAGED_BYTES = prevCap;
		}
	});

	it("verifies outstanding incremental slack before admitting an immediate terminal snapshot", async () => {
		const prevCap = process.env.GJC_FALLBACK_MAX_STAGED_BYTES;
		process.env.GJC_FALLBACK_MAX_STAGED_BYTES = "60000";
		try {
			const model = createMockModel();
			(model as { provider: string; id: string }).provider = "venice";
			(model as { provider: string; id: string }).id = "deepseek-r1";

			const prefixLen = 2200;
			const livePartial = createMutableStreamingAssistant(model, [{ type: "text", text: "a".repeat(prefixLen) }]);
			const steps: Array<() => AssistantMessageEvent> = [
				() => ({ type: "start", partial: livePartial }),
				() => {
					const block = livePartial.content[0] as { type: "text"; text: string };
					block.text = `${"\u0000".repeat(block.text.length)}z`;
					return { type: "text_delta", contentIndex: 0, delta: "z", partial: livePartial };
				},
				() => ({ type: "done", reason: "stop", message: livePartial }),
			];

			let updateCount = 0;
			let finalText = "";
			for await (const event of agentLoop(
				[createUserMessage("immediate-terminal-slack")],
				{ systemPrompt: [], messages: [], tools: [] },
				{
					model,
					fallbackManaged: true,
					convertToLlm: messages => messages as Message[],
				},
				undefined,
				() => createScriptedStream(steps, () => livePartial),
			)) {
				if (event.type === "message_update" && event.message.role === "assistant") updateCount += 1;
				if (event.type === "message_end" && event.message.role === "assistant") {
					const block = event.message.content[0];
					if (block?.type === "text") finalText = block.text;
				}
			}

			// Terminal admission must verify the unverified rewritten delta first; the
			// corrected byte count triggers superseded-frame compaction instead of
			// retaining the unverified delta alongside the terminal snapshot past the cap.
			expect(updateCount).toBe(0);
			expect(finalText).toBe(`${"\u0000".repeat(prefixLen)}z`);
		} finally {
			if (prevCap === undefined) delete process.env.GJC_FALLBACK_MAX_STAGED_BYTES;
			else process.env.GJC_FALLBACK_MAX_STAGED_BYTES = prevCap;
		}
	});

	it("re-verifies unverified slack without false overflow on honest ASCII streams", async () => {
		const prevCap = process.env.GJC_FALLBACK_MAX_STAGED_BYTES;
		// Worst-case 6x slack exceeds 24,000 B after just 2 deltas on a 400-char prefix,
		// forcing #verifyUnverifiedEntries(), while real staged bytes stay well below cap.
		process.env.GJC_FALLBACK_MAX_STAGED_BYTES = "24000";
		try {
			const model = createMockModel();
			(model as { provider: string; id: string }).provider = "venice";
			(model as { provider: string; id: string }).id = "deepseek-r1";

			const base = "h".repeat(400);
			const livePartial = createMutableStreamingAssistant(model, [{ type: "text", text: base }]);
			const steps: Array<() => AssistantMessageEvent> = [() => ({ type: "start", partial: livePartial })];
			for (let i = 0; i < 6; i++) {
				steps.push(() => {
					const block = livePartial.content[0] as { type: "text"; text: string };
					const delta = `-${i}`;
					block.text += delta;
					return { type: "text_delta", contentIndex: 0, delta, partial: livePartial };
				});
			}
			steps.push(() => ({ type: "done", reason: "stop", message: livePartial }));

			let finalText = "";
			for await (const event of agentLoop(
				[createUserMessage("honest")],
				{ systemPrompt: [], messages: [], tools: [] },
				{
					model,
					fallbackManaged: true,
					convertToLlm: messages => messages as Message[],
				},
				undefined,
				() => createScriptedStream(steps, () => livePartial),
			)) {
				if (event.type === "message_end" && event.message.role === "assistant") {
					expect(event.message.stopReason).toBe("stop");
					const block = event.message.content[0];
					if (block?.type === "text") finalText = block.text;
				}
			}

			expect(finalText).toBe(`${base}-0-1-2-3-4-5`);
		} finally {
			if (prevCap === undefined) delete process.env.GJC_FALLBACK_MAX_STAGED_BYTES;
			else process.env.GJC_FALLBACK_MAX_STAGED_BYTES = prevCap;
		}
	});

	it("handles surrogate pairs split across a delta chunk seam without corrupting text or byte counts", async () => {
		const model = createMockModel();
		(model as { provider: string; id: string }).provider = "venice";
		(model as { provider: string; id: string }).id = "deepseek-r1";

		// U+1F600 (😀) split into high surrogate \uD83D and low surrogate \uDE00.
		const high = "\uD83D";
		const low = "\uDE00";
		const livePartial = createMutableStreamingAssistant(model, [{ type: "text", text: "" }]);
		const steps: Array<() => AssistantMessageEvent> = [
			() => ({ type: "start", partial: livePartial }),
			() => {
				(livePartial.content[0] as { type: "text"; text: string }).text += `hi ${high}`;
				return { type: "text_delta", contentIndex: 0, delta: `hi ${high}`, partial: livePartial };
			},
			() => {
				(livePartial.content[0] as { type: "text"; text: string }).text += `${low}!`;
				return { type: "text_delta", contentIndex: 0, delta: `${low}!`, partial: livePartial };
			},
			() => {
				(livePartial.content[0] as { type: "text"; text: string }).text += " ok";
				return { type: "text_delta", contentIndex: 0, delta: " ok", partial: livePartial };
			},
			() => ({ type: "done", reason: "stop", message: livePartial }),
		];

		const updateTexts: string[] = [];
		let finalText = "";
		for await (const event of agentLoop(
			[createUserMessage("emoji")],
			{ systemPrompt: [], messages: [], tools: [] },
			{
				model,
				fallbackManaged: true,
				convertToLlm: messages => messages as Message[],
			},
			undefined,
			() => createScriptedStream(steps, () => livePartial),
		)) {
			if (event.type === "message_update" && event.message.role === "assistant") {
				const block = event.message.content[0];
				if (block?.type === "text") updateTexts.push(block.text);
			}
			if (event.type === "message_end" && event.message.role === "assistant") {
				const block = event.message.content[0];
				if (block?.type === "text") finalText = block.text;
			}
		}

		expect(updateTexts).toEqual([`hi ${high}`, "hi 😀!", "hi 😀! ok"]);
		expect(finalText).toBe("hi 😀! ok");
	});

	it.each([
		"proxy",
		"getter",
		"toJSON",
	] as const)("bails out cleanly from incremental/fast shell cloning to full managed snapshot on %s payloads", async kind => {
		const model = createMockModel();
		const basePartial = createMutableStreamingAssistant(model, [{ type: "text", text: "init" }]);

		const makeExoticPartial = (text: string): AssistantMessage => {
			const raw = createMutableStreamingAssistant(model, [{ type: "text", text }]);
			if (kind === "proxy") {
				return new Proxy(raw, {});
			}
			if (kind === "getter") {
				const block = { type: "text" as const } as { type: "text"; text: string };
				Object.defineProperty(block, "text", {
					enumerable: true,
					get() {
						return text;
					},
				});
				raw.content = [block];
				return raw;
			}
			// toJSON on the content block
			const toJsonBlock = {
				type: "text" as const,
				text: "ignored-raw",
				toJSON() {
					return { type: "text", text };
				},
			};
			raw.content = [toJsonBlock as unknown as AssistantMessage["content"][number]];
			return raw;
		};

		const exotic1 = makeExoticPartial("init-a");
		const exotic2 = makeExoticPartial("init-ab");
		const finalMsg = createMutableStreamingAssistant(model, [{ type: "text", text: "init-ab" }]);

		const steps: Array<() => AssistantMessageEvent> = [
			() => ({ type: "start", partial: basePartial }),
			() => ({ type: "text_delta", contentIndex: 0, delta: "-a", partial: exotic1 }),
			() => ({ type: "text_delta", contentIndex: 0, delta: "b", partial: exotic2 }),
			() => ({ type: "done", reason: "stop", message: finalMsg }),
		];

		const seenByCallback: string[] = [];
		const seenByStream: string[] = [];
		for await (const event of agentLoop(
			[createUserMessage("exotic")],
			{ systemPrompt: [], messages: [], tools: [] },
			{
				model,
				fallbackManaged: true,
				convertToLlm: messages => messages as Message[],
				onAssistantMessageEvent: message => {
					const block = message.content[0];
					if (block?.type === "text") {
						seenByCallback.push(block.text);
						// Mutating the callback's copy must never affect stream events.
						block.text = "tampered-callback";
					}
				},
			},
			undefined,
			() => createScriptedStream(steps, () => finalMsg),
		)) {
			if (event.type === "message_update" && event.message.role === "assistant") {
				const block = event.message.content[0];
				if (block?.type === "text") seenByStream.push(block.text);
			}
		}

		const expected =
			kind === "proxy"
				? ["init-a", "init-ab"]
				: kind === "getter"
					? ["[accessor]", "[accessor]"]
					: ["ignored-raw", "ignored-raw"];
		expect(seenByCallback).toEqual(expected);
		expect(seenByStream).toEqual(expected);
	});

	it("preserves an own __proto__ key in committed tool-call callback copies", async () => {
		const model = createMockModel();
		const args = JSON.parse('{"__proto__":"keep-me","path":"src/a.ts"}') as Record<string, unknown>;
		const livePartial = createMutableStreamingAssistant(model, [
			{ type: "toolCall", id: "call-1", name: "read", arguments: args },
		]);
		const steps: Array<() => AssistantMessageEvent> = [
			() => ({ type: "start", partial: livePartial }),
			() => ({ type: "toolcall_start", contentIndex: 0, partial: livePartial }),
			() => ({ type: "done", reason: "stop", message: livePartial }),
		];
		const callbackArguments: Array<Record<string, unknown>> = [];
		let streamCalls = 0;
		for await (const _event of agentLoop(
			[createUserMessage("proto")],
			{ systemPrompt: [], messages: [], tools: [makeTool("read")] },
			{
				model,
				fallbackManaged: true,
				convertToLlm: messages => messages as Message[],
				onAssistantMessageEvent: message => {
					for (const block of message.content) {
						if (block.type === "toolCall") callbackArguments.push(block.arguments as Record<string, unknown>);
					}
				},
			},
			undefined,
			() => {
				streamCalls++;
				if (streamCalls === 1) return createScriptedStream(steps, () => livePartial);
				const followUp = createMutableStreamingAssistant(model, [{ type: "text", text: "finished" }]);
				return createScriptedStream(
					[
						() => ({ type: "start", partial: followUp }),
						() => ({ type: "text_start", contentIndex: 0, partial: followUp }),
						() => ({ type: "text_delta", contentIndex: 0, delta: "finished", partial: followUp }),
						() => ({ type: "done", reason: "stop", message: followUp }),
					],
					() => followUp,
				);
			},
		)) {
			// drain
		}

		expect(callbackArguments.length).toBeGreaterThan(0);
		const protoDescriptor = Object.getOwnPropertyDescriptor(callbackArguments[0]!, "__proto__");
		expect(Object.hasOwn(callbackArguments[0]!, "__proto__")).toBe(true);
		expect(protoDescriptor).toEqual({ value: "keep-me", writable: true, enumerable: true, configurable: true });
		expect(callbackArguments[0]!.path).toBe("src/a.ts");
	});
});
