import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Model } from "@gajae-code/ai";
import {
	AgentRunCollector,
	type AgentRunSummary,
	aggregateAgentRunSummaries,
	emptyAgentRunSummary,
} from "../src/run-collector";
import { finishInvokeAgentSpan, PiGenAIAggregateAttr, resolveTelemetry, startInvokeAgentSpan } from "../src/telemetry";

const MOCK_MODEL = {
	id: "mock-model",
	name: "Mock",
	provider: "mock",
	api: "anthropic-messages",
	baseUrl: "http://127.0.0.1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 },
	contextWindow: 200_000,
	maxTokens: 4096,
} as Model<any>;

function makeUsage(input: number, cacheRead: number, cacheWrite: number, output = 10) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + cacheRead + cacheWrite + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function makeAssistant(usage: ReturnType<typeof makeUsage>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "mock",
		model: "mock-model",
		stopReason: "stop",
		timestamp: Date.now(),
		usage,
	};
}

function makeRecordingTracer() {
	const attrs: Record<string, unknown> = {};
	const span = {
		setAttribute(k: string, v: unknown) {
			attrs[k] = v;
			return span;
		},
		setAttributes(obj: Record<string, unknown>) {
			Object.assign(attrs, obj);
			return span;
		},
		recordException() {},
		setStatus() {
			return span;
		},
		end() {},
		spanContext() {
			return { traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 1 };
		},
		isRecording() {
			return true;
		},
	};
	return {
		attrs,
		tracer: {
			startSpan() {
				return span;
			},
			startActiveSpan(_name: string, fn: any) {
				return fn(span);
			},
		} as any,
	};
}

describe("AgentRunSummary.cache", () => {
	it("returns zeroed cache metrics on empty summary", () => {
		expect(emptyAgentRunSummary().cache).toEqual({
			hitRate: 0,
			firstStepInputTokens: 0,
			firstStepCachedInputTokens: 0,
			warmStart: false,
			warmStartRuns: 0,
			runs: 0,
			partial: false,
		});
	});

	it("records cold start and multi-step aggregate cache hit rate", () => {
		const collector = new AgentRunCollector();
		const s1 = { setAttribute() {}, setAttributes() {} } as any;
		collector.beginChat(s1, { stepNumber: 0, model: MOCK_MODEL, provider: MOCK_MODEL.provider });
		collector.endChat(s1, makeAssistant(makeUsage(200, 0, 800)), {
			costUsd: undefined,
			costUnavailableReason: undefined,
		});
		const s2 = { setAttribute() {}, setAttributes() {} } as any;
		collector.beginChat(s2, { stepNumber: 1, model: MOCK_MODEL, provider: MOCK_MODEL.provider });
		collector.endChat(s2, makeAssistant(makeUsage(100, 900, 0)), {
			costUsd: undefined,
			costUnavailableReason: undefined,
		});

		const { summary } = collector.snapshot({ stepCount: 2 });
		expect(summary.cache).toEqual({
			hitRate: 900 / 2000,
			firstStepInputTokens: 1000,
			firstStepCachedInputTokens: 0,
			warmStart: false,
			warmStartRuns: 0,
			runs: 1,
			partial: false,
		});
	});

	it("flags warmStart when first step reads cached tokens and stamps OTel attributes", () => {
		const { tracer, attrs } = makeRecordingTracer();
		const telemetry = resolveTelemetry({ tracer }, "default")!;
		const root = startInvokeAgentSpan(telemetry, MOCK_MODEL);

		const chatSpan = telemetry.tracer?.startSpan("chat") as any;
		telemetry.collector.beginChat(chatSpan, { stepNumber: 0, model: MOCK_MODEL, provider: MOCK_MODEL.provider });
		telemetry.collector.endChat(chatSpan, makeAssistant(makeUsage(100, 900, 0)), {
			costUsd: undefined,
			costUnavailableReason: undefined,
		});
		const result = finishInvokeAgentSpan(telemetry, root, { stepCount: 1 });

		expect(result?.summary.cache).toEqual({
			hitRate: 0.9,
			firstStepInputTokens: 1000,
			firstStepCachedInputTokens: 900,
			warmStart: true,
			warmStartRuns: 1,
			runs: 1,
			partial: false,
		});
		expect(attrs[PiGenAIAggregateAttr.UsageCacheHitRate]).toBeCloseTo(0.9, 6);
		expect(attrs[PiGenAIAggregateAttr.UsageFirstStepInputTokens]).toBe(1000);
		expect(attrs[PiGenAIAggregateAttr.UsageFirstStepCachedInputTokens]).toBe(900);
		expect(attrs[PiGenAIAggregateAttr.UsageWarmStart]).toBe(true);
	});

	it("selects first-step metrics by step number when step 1 completes before step 0", () => {
		const collector = new AgentRunCollector();
		const s0 = { setAttribute() {}, setAttributes() {} } as any;
		const s1 = { setAttribute() {}, setAttributes() {} } as any;
		collector.beginChat(s1, { stepNumber: 1, model: MOCK_MODEL, provider: MOCK_MODEL.provider });
		collector.beginChat(s0, { stepNumber: 0, model: MOCK_MODEL, provider: MOCK_MODEL.provider });
		// Step 1 finishes first and is appended to the record list first.
		collector.endChat(s1, makeAssistant(makeUsage(100, 900, 0)), {
			costUsd: undefined,
			costUnavailableReason: undefined,
		});
		collector.endChat(s0, makeAssistant(makeUsage(200, 0, 800)), {
			costUsd: undefined,
			costUnavailableReason: undefined,
		});

		const { summary } = collector.snapshot({ stepCount: 2 });
		expect(summary.cache).toEqual({
			hitRate: 900 / 2000,
			firstStepInputTokens: 1000,
			firstStepCachedInputTokens: 0,
			warmStart: false,
			warmStartRuns: 0,
			runs: 1,
			partial: false,
		});
	});

	it("reports no first-step metrics when no chat carries a step number", () => {
		const collector = new AgentRunCollector();
		collector.endChatWithoutSpan(undefined, makeAssistant(makeUsage(100, 900, 0)), {
			costUsd: undefined,
			costUnavailableReason: undefined,
		});

		const { summary } = collector.snapshot({ stepCount: 1 });
		expect(summary.chats.total).toBe(1);
		expect(summary.cache).toEqual({
			hitRate: 0.9,
			firstStepInputTokens: 0,
			firstStepCachedInputTokens: 0,
			warmStart: false,
			warmStartRuns: 0,
			runs: 1,
			partial: false,
		});
	});

	it("aggregates mixed summaries including legacy records without cache", () => {
		const legacy: AgentRunSummary = {
			chats: { total: 1, byStopReason: { stop: 1 }, totalLatencyMs: 10 },
			tools: {
				total: 0,
				ok: 0,
				error: 0,
				skipped: 0,
				blocked: 0,
				timeout: 0,
				aborted: 0,
				totalLatencyMs: 0,
				byName: {},
			},
			usage: {
				inputTokens: 100,
				outputTokens: 10,
				cachedInputTokens: 0,
				cacheWriteTokens: 0,
				reasoningOutputTokens: 0,
				totalTokens: 110,
			},
			cost: { estimatedUsd: 0, unavailableReasons: [] },
			errors: { total: 0, byType: {} },
			stepCount: 1,
		};
		const warm: AgentRunSummary = {
			...legacy,
			usage: {
				inputTokens: 1000,
				outputTokens: 10,
				cachedInputTokens: 900,
				cacheWriteTokens: 0,
				reasoningOutputTokens: 0,
				totalTokens: 1010,
			},
			cache: {
				hitRate: 0.9,
				firstStepInputTokens: 1000,
				firstStepCachedInputTokens: 900,
				warmStart: true,
				warmStartRuns: 1,
				runs: 1,
				partial: false,
			},
		};
		const legacyOnly = aggregateAgentRunSummaries([legacy, legacy]);
		expect(legacyOnly.cache).toBeUndefined();
		expect(legacyOnly.chats.total).toBe(2);

		const merged = aggregateAgentRunSummaries([legacy, warm]);
		expect(merged.cache).toEqual({
			hitRate: 900 / 1100,
			firstStepInputTokens: 1000,
			firstStepCachedInputTokens: 900,
			warmStart: true,
			warmStartRuns: 1,
			runs: 1,
			partial: true,
		});

		// Grouping must not change the result: a legacy-only rollup has no cache field
		// and no recoverable run count, so it marks the aggregate partial either way.
		const flat = aggregateAgentRunSummaries([legacy, legacy, warm, warm]);
		const nested = aggregateAgentRunSummaries([legacyOnly, aggregateAgentRunSummaries([warm, warm])]);
		const mixedNested = aggregateAgentRunSummaries([merged, aggregateAgentRunSummaries([legacy, warm])]);
		expect(nested.cache).toEqual(flat.cache);
		expect(mixedNested.cache).toEqual(flat.cache);
		expect(flat.cache).toEqual({
			hitRate: 1800 / 2200,
			firstStepInputTokens: 2000,
			firstStepCachedInputTokens: 1800,
			warmStart: true,
			warmStartRuns: 2,
			runs: 2,
			partial: true,
		});

		const cacheAwareOnly = aggregateAgentRunSummaries([warm, warm]);
		expect(cacheAwareOnly.cache?.runs).toBe(2);
		expect(cacheAwareOnly.cache?.partial).toBe(false);
	});

	it("keeps legacy-only aggregates cache-detail free and ignores chatless legacy input", () => {
		const legacy: AgentRunSummary = {
			chats: { total: 3, byStopReason: { stop: 3 }, totalLatencyMs: 30 },
			tools: {
				total: 0,
				ok: 0,
				error: 0,
				skipped: 0,
				blocked: 0,
				timeout: 0,
				aborted: 0,
				totalLatencyMs: 0,
				byName: {},
			},
			usage: {
				inputTokens: 100,
				outputTokens: 10,
				cachedInputTokens: 0,
				cacheWriteTokens: 0,
				reasoningOutputTokens: 0,
				totalTokens: 110,
			},
			cost: { estimatedUsd: 0, unavailableReasons: [] },
			errors: { total: 0, byType: {} },
			stepCount: 1,
		};
		const chatless: AgentRunSummary = {
			...legacy,
			chats: { total: 0, byStopReason: {}, totalLatencyMs: 0 },
		};

		const merged = aggregateAgentRunSummaries([legacy, chatless]);
		expect(merged.cache).toBeUndefined();
		expect(merged.chats.total).toBe(3);

		const cacheAware: AgentRunSummary = {
			...legacy,
			cache: {
				hitRate: 0,
				firstStepInputTokens: 100,
				firstStepCachedInputTokens: 0,
				warmStart: false,
				warmStartRuns: 0,
				runs: 1,
				partial: false,
			},
		};
		expect(aggregateAgentRunSummaries([chatless, cacheAware]).cache?.partial).toBe(false);
	});
});
