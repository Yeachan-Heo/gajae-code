import { beforeEach, describe, expect, it } from "bun:test";
import { buildGoogleGenerateContentParams, mapToolChoice, streamGoogleGenAI } from "../src/providers/google-shared";
import { streamGoogleVertex } from "../src/providers/google-vertex";
import type { Context, Model, Tool } from "../src/types";
import {
	clearToolChoiceIncapabilityRegistryForTests,
	markToolChoiceIncapability,
} from "../src/utils/tool-choice-capability";
import {
	collectEvents,
	createErrorResponse,
	createSseResponse,
	expectSingleCleanFallbackEvents,
} from "./openai-tool-choice-test-helpers";

const tool: Tool = {
	name: "read",
	description: "Read",
	parameters: { type: "object", properties: {}, additionalProperties: false },
};

const model: Model<"google-generative-ai"> = {
	id: "gemini-test",
	name: "Gemini Test",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

const vertexModel: Model<"google-vertex"> = {
	...model,
	api: "google-vertex",
	provider: "google-vertex",
};

const context: Context = {
	messages: [{ role: "user", content: "hi", timestamp: 1 }],
	tools: [tool],
};

beforeEach(() => clearToolChoiceIncapabilityRegistryForTests());

describe("Google shared tool choice", () => {
	it("maps required and any to FunctionCallingConfig ANY", () => {
		expect(mapToolChoice("required")).toBe("ANY");
		expect(mapToolChoice("any")).toBe("ANY");
		expect(mapToolChoice("none")).toBe("NONE");
		expect(mapToolChoice("auto")).toBe("AUTO");
	});

	it("builds required as ANY", () => {
		const params = buildGoogleGenerateContentParams(model, context, { toolChoice: "required" });
		expect(params.config?.toolConfig?.functionCallingConfig?.mode).toBe("ANY");
	});

	it.each([
		"gemini-3-pro-preview",
		"gemini-3.1-pro",
		"gemini-4-argon",
	])("enables argument streaming with tools on Vertex v1 for %s", id => {
		const params = buildGoogleGenerateContentParams({ ...vertexModel, id }, context, {});
		expect(params.config?.toolConfig?.functionCallingConfig).toEqual({
			mode: "AUTO",
			streamFunctionCallArguments: true,
		});
		const withoutTools = buildGoogleGenerateContentParams({ ...vertexModel, id }, { ...context, tools: [] }, {});
		expect(withoutTools.config?.toolConfig).toBeUndefined();
	});

	it.each([
		"gemini-2.5-pro",
		"gemini-1.5-pro",
		"claude-sonnet",
		"gemini-test",
		"gemini-3-pro-preview",
		"gemini-3.1-pro",
		"gemini-4-argon",
	])("does not enable argument streaming on native Gemini for %s", id => {
		const params = buildGoogleGenerateContentParams({ ...model, id }, context, { toolChoice: "required" });
		expect(params.config?.toolConfig?.functionCallingConfig).toEqual({ mode: "ANY" });
	});

	it.each([
		"gemini-2.5-pro",
		"gemini-1.5-pro",
		"claude-sonnet",
		"gemini-test",
		"gemini-3.1-flash-lite",
		"gemini-3.5-flash-lite",
	])("does not enable argument streaming on Vertex for unsupported %s", id => {
		const params = buildGoogleGenerateContentParams({ ...vertexModel, id }, context, { toolChoice: "required" });
		expect(params.config?.toolConfig?.functionCallingConfig).toEqual({ mode: "ANY" });
	});

	it("keeps streamFunctionCallArguments off Vertex Flash-Lite request bodies and on Argon", async () => {
		for (const [id, expectedStreaming] of [
			["gemini-3.1-flash-lite", false],
			["gemini-4-argon", true],
		] as const) {
			const bodies: Record<string, unknown>[] = [];
			const stream = streamGoogleVertex({ ...vertexModel, id }, context, {
				apiKey: "vertex-test-key",
				toolChoice: "required",
				fetch: async (_input, init) => {
					bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
					return createSseResponse([
						{
							candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
							usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
						},
					]);
				},
			});
			await collectEvents(stream);
			await stream.result();
			expect(bodies).toHaveLength(1);
			expect(bodies[0]?.tools).toBeDefined();
			expect(bodies[0]?.toolConfig).toEqual({
				functionCallingConfig: {
					mode: "ANY",
					...(expectedStreaming ? { streamFunctionCallArguments: true } : {}),
				},
			});
		}
	});

	it("keeps streaming with auto-only capability and explicit NONE", () => {
		const target = { ...vertexModel, id: "gemini-4-argon", compat: { toolChoiceSupport: "auto" as const } };
		const params = buildGoogleGenerateContentParams(target, context, { toolChoice: "required" });
		expect(params.config?.toolConfig?.functionCallingConfig).toEqual({
			mode: "AUTO",
			streamFunctionCallArguments: true,
		});
		const none = buildGoogleGenerateContentParams(target, context, { toolChoice: "none" });
		expect(none.config?.toolConfig?.functionCallingConfig).toEqual({
			mode: "NONE",
			streamFunctionCallArguments: true,
		});
	});

	it("omits toolConfig for static forced-tool incapability while keeping tools", () => {
		const params = buildGoogleGenerateContentParams({ ...model, compat: { toolChoiceSupport: "auto" } }, context, {
			toolChoice: "required",
		});
		expect(params.config?.tools).toBeDefined();
		expect(params.config?.toolConfig).toBeUndefined();
	});

	it("omits toolConfig after runtime auto marking", () => {
		const target = { ...model, compat: { toolChoiceSupport: "named" as const } };
		markToolChoiceIncapability(target, "auto", "tool_choice is not supported");
		const params = buildGoogleGenerateContentParams(target, context, { toolChoice: "required" });
		expect(params.config?.tools).toBeDefined();
		expect(params.config?.toolConfig).toBeUndefined();
	});

	it("retries from post-onPayload params and strips only toolConfig", async () => {
		const bodies: Record<string, unknown>[] = [];
		const testModel = { ...model, id: "runtime-google" };
		const stream = streamGoogleGenAI({
			model: testModel,
			api: "google-generative-ai",
			options: {
				toolChoice: "required",
				onPayload: payload => {
					const params = payload as { config?: Record<string, unknown> };
					return { ...params, config: { ...params.config, customInjected: "kept" } };
				},
			},
			prepare: () => ({
				params: buildGoogleGenerateContentParams(testModel, context, { toolChoice: "required" }),
				url: "https://google.example.test/stream",
				headers: {},
				fetch: async (_input, init) => {
					bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
					return bodies.length === 1
						? createErrorResponse("forced tool_choice is not supported")
						: createSseResponse([
								{
									candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
									usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
								},
							]);
				},
			}),
		});

		const events = await collectEvents(stream);
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(bodies).toHaveLength(2);
		expect(bodies[0]?.toolConfig).toBeDefined();
		expect(bodies[1]?.toolConfig).toBeUndefined();
		expect(bodies[1]?.contents).toEqual(bodies[0]?.contents);
		expectSingleCleanFallbackEvents(events);
	});

	it("does not retry forced tool choice in managed mode", async () => {
		let calls = 0;
		const testModel = { ...model, id: "managed-runtime-google" };
		const result = await streamGoogleGenAI({
			model: testModel,
			api: "google-generative-ai",
			options: { toolChoice: "required", fallbackManaged: true },
			prepare: () => ({
				params: buildGoogleGenerateContentParams(testModel, context, { toolChoice: "required" }),
				url: "https://google.example.test/stream",
				headers: {},
				fetch: async () => {
					calls += 1;
					return createErrorResponse("forced tool_choice is not supported");
				},
			}),
		}).result();
		expect(calls).toBe(1);
		expect(result.stopReason).toBe("error");
	});
});
