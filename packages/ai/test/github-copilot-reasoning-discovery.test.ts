import { afterEach, describe, expect, it, vi } from "bun:test";
import { Effort, getSupportedEfforts } from "../src/model-thinking";
import { getBundledModel } from "../src/models";
import {
	applyReviewedGithubCopilotCapabilities,
	githubCopilotModelManagerOptions,
} from "../src/provider-models/openai-compat";
import { streamAnthropic } from "../src/providers/anthropic";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { streamOpenAIResponses } from "../src/providers/openai-responses";
import type { Context, Model } from "../src/types";
import { createAbortedSignal } from "./helpers";

const testContext: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

const LIVE_ROWS: Record<string, unknown>[] = [
	{
		id: "claude-fable-5.1",
		supported_endpoints: ["/v1/messages", "/chat/completions"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] } },
	},
	{
		id: "gpt-6-astra",
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] } },
	},
	{
		id: "gpt-6-luna",
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["none", "low", "medium", "high", "xhigh", "max"] } },
	},
	{
		id: "gpt-6-sol",
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["none", "low", "medium", "high", "xhigh", "max"] } },
	},
	{
		id: "gpt-6.1-sol",
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] } },
	},
	{
		id: "gpt-6.1-terra",
		supported_endpoints: ["/responses", "ws:/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh", "max"] } },
	},
	{
		id: "grok-4.7",
		supported_endpoints: ["/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "medium", "high", "xhigh"] } },
	},
	{
		id: "synthetic-sparse",
		supported_endpoints: ["/responses"],
		capabilities: { supports: { reasoning_effort: ["low", "high", "max"] } },
	},
	{
		id: "synthetic-completions",
		supported_endpoints: ["/chat/completions"],
		capabilities: { supports: { reasoning_effort: ["low", "high"] } },
	},
	{
		id: "synthetic-completions-off",
		supported_endpoints: ["/chat/completions"],
		capabilities: { supports: { reasoning_effort: ["none", "low", "high"] } },
	},
];

async function discoverCopilotModels(rows: Record<string, unknown>[]): Promise<Model[]> {
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: rows }));
	try {
		const options = githubCopilotModelManagerOptions({ apiKey: "fixture" });
		const models = await options.fetchDynamicModels?.();
		if (!models) throw new Error("Expected Copilot dynamic discovery");
		return [...models];
	} finally {
		fetchSpy.mockRestore();
	}
}

function modelById(models: Model[], id: string): Model {
	const model = models.find(candidate => candidate.id === id);
	if (!model) throw new Error(`Missing discovered model ${id}`);
	return model;
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
	return Promise.race([
		promise,
		Bun.sleep(500).then(() => {
			throw new Error(`Timed out capturing payload for ${label}`);
		}),
	]);
}

async function captureResponsesPayload(
	model: Model,
	options: Record<string, unknown>,
	label: string,
): Promise<Record<string, unknown>> {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	streamOpenAIResponses(model as Model<"openai-responses">, testContext, {
		apiKey: "fixture",
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload as Record<string, unknown>),
		...options,
	});
	return withTimeout(promise, label);
}

async function captureAnthropicPayload(
	model: Model,
	options: Record<string, unknown>,
	label: string,
): Promise<Record<string, unknown>> {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	streamAnthropic(model as Model<"anthropic-messages">, testContext, {
		apiKey: "fixture",
		isOAuth: false,
		thinkingEnabled: true,
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload as Record<string, unknown>),
		...options,
	});
	return withTimeout(promise, label);
}

async function captureCompletionsPayload(
	model: Model,
	options: Record<string, unknown>,
	label: string,
): Promise<Record<string, unknown>> {
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
	streamOpenAICompletions(model as Model<"openai-completions">, testContext, {
		apiKey: "fixture",
		signal: createAbortedSignal(),
		onPayload: payload => resolve(payload as Record<string, unknown>),
		...options,
	});
	return withTimeout(promise, label);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("GitHub Copilot advertised capabilities", () => {
	it("routes live models from supported_endpoints and preserves exact sparse effort lists", async () => {
		const models = await discoverCopilotModels(LIVE_ROWS);
		const ids = LIVE_ROWS.map(row => String(row.id));

		expect(models.map(model => model.id)).toEqual([...ids].sort());
		expect(modelById(models, "claude-fable-5.1").api).toBe("anthropic-messages");
		for (const id of [
			"gpt-6-astra",
			"gpt-6-luna",
			"gpt-6-sol",
			"gpt-6.1-sol",
			"gpt-6.1-terra",
			"grok-4.7",
			"synthetic-sparse",
		]) {
			expect(modelById(models, id).api).toBe("openai-responses");
		}

		const sparse = modelById(models, "synthetic-sparse");
		expect(getSupportedEfforts(sparse)).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(sparse.thinking?.levels).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(sparse.thinking?.supportsOff).toBe(false);

		expect(modelById(models, "gpt-6-luna").thinking?.supportsOff).toBe(true);
		expect(modelById(models, "gpt-6-sol").thinking?.supportsOff).toBe(true);
		expect(modelById(models, "gpt-6-astra").thinking?.supportsOff).toBe(false);
		expect(modelById(models, "claude-fable-5.1").thinking?.supportsOff).toBe(false);
		expect(modelById(models, "grok-4.7").thinking?.supportsOff).toBe(false);

		const completions = modelById(models, "synthetic-completions");
		expect(completions.api).toBe("openai-completions");
		expect(getSupportedEfforts(completions)).toEqual([Effort.Low, Effort.High]);
		expect(completions).toMatchObject({ compat: { supportsReasoningEffort: true } });
	});

	it("sends each advertised effort and only sends none where advertised", async () => {
		const models = await discoverCopilotModels(LIVE_ROWS);
		for (const row of LIVE_ROWS) {
			const id = String(row.id);
			const model = modelById(models, id);
			const advertised = (row.capabilities as { supports: { reasoning_effort: string[] } }).supports
				.reasoning_effort;
			const expectedEfforts = advertised.filter(level => level !== "none");
			const levels = getSupportedEfforts(model);
			expect(levels.map(String), id).toEqual(expectedEfforts);

			for (const level of levels) {
				if (model.api === "anthropic-messages") {
					const payload = await captureAnthropicPayload(model, { reasoning: level }, id);
					expect((payload.output_config as { effort?: string } | undefined)?.effort, `${id}:${level}`).toBe(level);
				} else if (model.api === "openai-responses") {
					const payload = await captureResponsesPayload(model, { reasoning: level }, id);
					expect((payload.reasoning as { effort?: string } | undefined)?.effort, `${id}:${level}`).toBe(level);
				} else {
					const payload = await captureCompletionsPayload(model, { reasoning: level }, id);
					expect(payload.reasoning_effort, `${id}:${level}`).toBe(level);
				}
			}

			if (model.api === "openai-responses") {
				const disabled = await captureResponsesPayload(model, { disableReasoning: true }, `${id}:off`);
				const reasoning = disabled.reasoning as { effort?: string } | undefined;
				if (advertised.includes("none")) {
					expect(reasoning?.effort, id).toBe("none");
				} else {
					expect(reasoning, id).toBeUndefined();
				}
			} else if (model.api === "openai-completions") {
				const disabled = await captureCompletionsPayload(model, { disableReasoning: true }, `${id}:off`);
				expect(disabled.reasoning_effort, id).toBe(advertised.includes("none") ? "none" : undefined);
				expect(disabled.reasoning, id).toBeUndefined();
			}
		}
	});

	it("fails closed for unsupported or malformed advertised capabilities", async () => {
		const models = await discoverCopilotModels([
			{
				id: "explicit-false",
				supported_endpoints: ["/responses"],
				capabilities: { supports: { reasoning_effort: false } },
			},
			{
				id: "empty-list",
				supported_endpoints: ["/responses"],
				capabilities: { supports: { reasoning_effort: [] } },
			},
			{
				id: "unknown-levels",
				supported_endpoints: ["/responses"],
				capabilities: { supports: { reasoning_effort: ["warp"] } },
			},
			{ id: "missing-capability", supported_endpoints: ["/responses"] },
		]);

		for (const model of models) {
			expect(model.reasoning, model.id).toBe(false);
			expect(model.thinking, model.id).toBeUndefined();
			expect(getSupportedEfforts(model), model.id).toEqual([]);
			const payload = await captureResponsesPayload(model, { disableReasoning: true }, model.id);
			expect(payload.reasoning, model.id).toBeUndefined();
		}
	});

	it("does not treat an embedding or completion endpoint as an available chat model", async () => {
		const models = await discoverCopilotModels([
			{ id: "embedding", capabilities: { type: "embeddings" } },
			{ id: "autocomplete", capabilities: { type: "completion" } },
			{ id: "chat", capabilities: { type: "chat" } },
			{ id: "untyped" },
		]);
		expect(models.map(model => model.id)).toEqual(["chat", "untyped"]);
	});

	it("does not inherit bundled levels when a live Copilot row omits effort support", async () => {
		const models = await discoverCopilotModels([
			{ id: "gpt-6-astra", supported_endpoints: ["/responses"], capabilities: { supports: {} } },
			{ id: "gpt-6-luna" },
			{ id: "claude-fable-5.1", supported_endpoints: ["/v1/messages"] },
		]);
		expect(models).toHaveLength(3);
		for (const model of models) {
			expect(model.advertisedCapabilities).toBe(true);
			expect(model.reasoning).toBe(false);
			expect(model.thinking).toBeUndefined();
			expect(getSupportedEfforts(model)).toEqual([]);
			if (model.api === "anthropic-messages") continue;
			expect(model.compat).toMatchObject({ supportsReasoningEffort: false });
			const payload = await captureResponsesPayload(model, { reasoning: Effort.High }, model.id);
			expect(payload.reasoning).toBeUndefined();
		}
	});

	it("does not inherit bundled reasoning for Claude Haiku 4.5 when a live row omits effort support", async () => {
		// The static-only fallback keeps its bundled policy; only the live row fails closed.
		expect(getBundledModel("github-copilot", "claude-haiku-4.5")?.reasoning).toBe(true);
		const models = await discoverCopilotModels([
			{
				id: "claude-haiku-4.5",
				supported_endpoints: ["/v1/messages"],
				capabilities: {
					limits: { max_prompt_tokens: 128_000, max_output_tokens: 32_000 },
				},
			},
		]);

		const model = modelById(models, "claude-haiku-4.5");
		expect(model.api).toBe("anthropic-messages");
		expect(model.advertisedCapabilities).toBe(true);
		expect(model.reasoning).toBe(false);
		expect(model.thinking).toBeUndefined();
		expect(getSupportedEfforts(model)).toEqual([]);
		expect(model.contextWindow).toBe(128_000);
		expect(model.maxTokens).toBe(32_000);
		const payload = await captureAnthropicPayload(model, { reasoning: Effort.High }, model.id);
		expect(payload.thinking).toBeUndefined();
		expect(payload.output_config).toBeUndefined();
	});

	it("preserves automatic tool choice in the raw Fable catalog and discovery", async () => {
		const catalog = await Bun.file(new URL("../src/models.json", import.meta.url)).json();
		expect(catalog["github-copilot"]["claude-fable-5.1"].compat).toMatchObject({ toolChoiceSupport: "auto" });
		const fable = modelById(await discoverCopilotModels(LIVE_ROWS), "claude-fable-5.1");
		expect(fable.compat).toMatchObject({ toolChoiceSupport: "auto" });
	});

	it("keeps the seven bundled rows aligned with reviewed live capabilities", () => {
		const expected = new Map<string, { api: Model["api"]; levels: Effort[]; supportsOff: boolean }>([
			[
				"claude-fable-5.1",
				{
					api: "anthropic-messages",
					levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
					supportsOff: false,
				},
			],
			[
				"gpt-6-astra",
				{
					api: "openai-responses",
					levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
					supportsOff: false,
				},
			],
			[
				"gpt-6-luna",
				{
					api: "openai-responses",
					levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
					supportsOff: true,
				},
			],
			[
				"gpt-6-sol",
				{
					api: "openai-responses",
					levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
					supportsOff: true,
				},
			],
			[
				"gpt-6.1-sol",
				{
					api: "openai-responses",
					levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
					supportsOff: false,
				},
			],
			[
				"gpt-6.1-terra",
				{
					api: "openai-responses",
					levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
					supportsOff: false,
				},
			],
			[
				"grok-4.7",
				{
					api: "openai-responses",
					levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
					supportsOff: false,
				},
			],
		]);

		for (const [id, want] of expected) {
			const model = getBundledModel("github-copilot", id as never);
			if (!model) throw new Error(`Missing bundled github-copilot/${id}`);
			expect(model.api, id).toBe(want.api);
			expect(getSupportedEfforts(model), id).toEqual(want.levels);
			expect(model.thinking?.supportsOff, id).toBe(want.supportsOff);
		}
	});

	it("generator helper updates only reviewed Copilot rows", () => {
		const base = (id: string): Model => ({
			id,
			name: id,
			api: "openai-completions",
			provider: "github-copilot",
			baseUrl: "https://api.githubcopilot.com",
			reasoning: true,
			compat: {
				supportsDeveloperRole: false,
				supportsReasoningEffort: false,
				supportsStore: false,
			},
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		const models = [base("claude-fable-5.1"), base("gpt-6-luna"), base("grok-4.5")];

		applyReviewedGithubCopilotCapabilities(models);

		expect(models[0]?.api).toBe("anthropic-messages");
		expect(models[0]?.compat).toBeUndefined();
		expect(models[0]?.thinking).toEqual({
			mode: "anthropic-adaptive",
			minLevel: Effort.Low,
			maxLevel: Effort.Max,
			levels: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			supportsOff: false,
		});
		expect(models[1]?.api).toBe("openai-responses");
		expect(models[1]?.compat).toMatchObject({ supportsReasoningEffort: true });
		expect(models[1]?.thinking?.supportsOff).toBe(true);
		expect(models[2]?.api).toBe("openai-completions");
		expect(models[2]?.compat).toEqual({
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			supportsStore: false,
		});
	});
});
