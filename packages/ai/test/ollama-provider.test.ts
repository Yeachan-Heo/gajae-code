import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import { Effort, modelSupportsSampledVideoFrames } from "../src/model-thinking";
import { ollamaModelManagerOptions } from "../src/provider-models/openai-compat";
import { streamOllama } from "../src/providers/ollama";
import { NON_VISION_IMAGE_PLACEHOLDER } from "../src/providers/vision-guard";
import type { Context, Model, Tool } from "../src/types";
import * as loopbackTransport from "../src/utils/loopback-transport";

const originalFetch = global.fetch;

// The stubs answer through the global fetch; the direct loopback socket that discovery
// dials in production is covered by the child-process proxy tests.
beforeEach(() => {
	spyOn(loopbackTransport, "fetchDiscovery").mockImplementation((input, init) => global.fetch(input, init));
});

afterEach(() => {
	global.fetch = originalFetch;
	vi.restoreAllMocks();
});

interface OllamaRequestBody {
	messages?: Array<{
		role: string;
		content: string;
		images?: string[];
		tool_name?: string;
	}>;
	tools?: Array<{ function: { name: string } }>;
	tool_choice?: string;
}

describe("ollama local provider discovery", () => {
	test("applies /api/show context and thinking capabilities to OpenAI-compatible local models", async () => {
		global.fetch = vi.fn(async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/v1/models") {
				return new Response(
					JSON.stringify({
						object: "list",
						data: [{ id: "deepseek-v4:latest", object: "model" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				expect(body.model).toBe("deepseek-v4:latest");
				return new Response(
					JSON.stringify({
						capabilities: ["completion", "tools", "thinking", "vision"],
						model_info: { "deepseek4.context_length": 1048576 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof fetch;

		const options = ollamaModelManagerOptions();
		const models = await options.fetchDynamicModels?.();
		const model = models?.find(candidate => candidate.id === "deepseek-v4:latest");

		expect(model?.api).toBe("openai-responses");
		expect(model?.contextWindow).toBe(1048576);
		expect(model?.reasoning).toBe(true);
		expect(model?.thinking).toEqual({ mode: "effort", minLevel: Effort.Minimal, maxLevel: Effort.High });
		expect(model?.input).toEqual(["text", "image"]);
		expect(model?.supportsTools).toBe(true);
	});

	test("records vision without tools as not tool-capable for sampled video", async () => {
		global.fetch = vi.fn(async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/v1/models") {
				return new Response(
					JSON.stringify({ object: "list", data: [{ id: "vision-only:latest", object: "model" }] }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				expect(body.model).toBe("vision-only:latest");
				return new Response(
					JSON.stringify({
						capabilities: ["completion", "vision"],
						model_info: { "vision.context_length": 32768 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof fetch;

		const options = ollamaModelManagerOptions();
		const models = await options.fetchDynamicModels?.();
		const model = models?.find(candidate => candidate.id === "vision-only:latest");

		// The bundled reference does not contribute image capability without /api/show; ensure
		// even an image-capable Ollama model without the tools capability is rejected.
		const imageCapable = { ...model!, input: ["text", "image"] as ("text" | "image")[] };
		expect(imageCapable.supportsTools).toBe(false);
		expect(modelSupportsSampledVideoFrames(imageCapable)).toBe(false);
	});
});

// #847: Context metadata discovery also covers unbundled models and failed probes.
describe("ollama provider context window discovery", () => {
	test("uses /api/show context_length for unbundled cloud models like deepseek-v4-flash:cloud", async () => {
		const showCalls: string[] = [];
		global.fetch = vi.fn(async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/v1/models") {
				return new Response(
					JSON.stringify({
						object: "list",
						data: [
							{ id: "deepseek-v4-flash:cloud", object: "model" },
							{ id: "llama3.2:3b", object: "model" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				showCalls.push(body.model ?? "");
				if (body.model === "deepseek-v4-flash:cloud") {
					return new Response(
						JSON.stringify({
							model_info: { "deepseek4.context_length": 1048576 },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (body.model === "llama3.2:3b") {
					return new Response(
						JSON.stringify({
							model_info: { "llama.context_length": 131072 },
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({}), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof fetch;

		const options = ollamaModelManagerOptions();
		const models = await options.fetchDynamicModels?.();

		const deepseek = models?.find(m => m.id === "deepseek-v4-flash:cloud");
		const llama = models?.find(m => m.id === "llama3.2:3b");
		expect(deepseek?.contextWindow).toBe(1048576);
		expect(llama?.contextWindow).toBe(131072);
		expect(showCalls.sort()).toEqual(["deepseek-v4-flash:cloud", "llama3.2:3b"]);
	});

	test("caches /api/show results across repeated fetchDynamicModels calls", async () => {
		const showCalls: string[] = [];
		global.fetch = vi.fn(async (input, init) => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/v1/models") {
				return new Response(
					JSON.stringify({
						object: "list",
						data: [{ id: "deepseek-v4-flash:cloud", object: "model" }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
				showCalls.push(body.model ?? "");
				return new Response(JSON.stringify({ model_info: { "deepseek4.context_length": 1048576 } }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof fetch;

		const options = ollamaModelManagerOptions();
		await options.fetchDynamicModels?.();
		await options.fetchDynamicModels?.();
		expect(showCalls).toEqual(["deepseek-v4-flash:cloud"]);
	});

	test("falls back to 128k when /api/show is unavailable", async () => {
		global.fetch = vi.fn(async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:11434/v1/models") {
				return new Response(JSON.stringify({ object: "list", data: [{ id: "mystery:1b", object: "model" }] }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url === "http://127.0.0.1:11434/api/show") {
				return new Response(null, { status: 500 });
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof fetch;

		const options = ollamaModelManagerOptions();
		const models = await options.fetchDynamicModels?.();
		const mystery = models?.find(m => m.id === "mystery:1b");
		expect(mystery?.contextWindow).toBe(128000);
	});
});

describe("ollama image capability filtering", () => {
	for (const supportsImages of [false, true]) {
		test(`${supportsImages ? "preserves" : "omits"} MCP tool-result images for ${supportsImages ? "vision-capable" : "text-only"} models`, async () => {
			let requestBody: OllamaRequestBody | undefined;
			global.fetch = vi.fn(async (_input, init) => {
				requestBody = JSON.parse(String(init?.body ?? "{}")) as OllamaRequestBody;
				return new Response(`${JSON.stringify({ done: true })}\n`, {
					status: 200,
					headers: { "Content-Type": "application/x-ndjson" },
				});
			}) as unknown as typeof fetch;

			const model: Model<"ollama-chat"> = {
				id: "gemma3:12b",
				name: "Gemma 3 12B",
				api: "ollama-chat",
				provider: "ollama-cloud",
				baseUrl: "https://ollama.com",
				reasoning: false,
				input: supportsImages ? ["text", "image"] : ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32_768,
				maxTokens: 8_192,
			};
			const timestamp = Date.now();
			const imageData = "c2NyZWVuc2hvdA==";
			const context: Context = {
				messages: [
					{ role: "user", content: "Describe the screenshot", timestamp },
					{
						role: "assistant",
						content: [{ type: "toolCall", id: "call-1", name: "mcp__fixture_screenshot", arguments: {} }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "toolUse",
						timestamp: timestamp + 1,
					},
					{
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "mcp__fixture_screenshot",
						content: [
							{ type: "text", text: "Screenshot attached" },
							{ type: "image", data: imageData, mimeType: "image/png" },
						],
						isError: false,
						timestamp: timestamp + 2,
					},
				],
			};

			for await (const _event of streamOllama(model, context, { apiKey: "test-key" })) {
				// Drain the provider stream.
			}

			expect(requestBody?.messages?.find(message => message.role === "tool")).toEqual({
				role: "tool",
				tool_name: "mcp__fixture_screenshot",
				content: supportsImages ? "Screenshot attached" : `Screenshot attached\n${NON_VISION_IMAGE_PLACEHOLDER}`,
				...(supportsImages ? { images: [imageData] } : {}),
			});
		});
	}
});

describe("ollama tool forcing", () => {
	test("limits named forced tool requests to the selected tool", async () => {
		let requestBody: OllamaRequestBody | undefined;
		global.fetch = vi.fn(async (_input, init) => {
			requestBody = JSON.parse(String(init?.body ?? "{}")) as OllamaRequestBody;
			return new Response(`${JSON.stringify({ done: true })}\n`, {
				status: 200,
				headers: { "Content-Type": "application/x-ndjson" },
			});
		}) as unknown as typeof fetch;

		const model = {
			id: "ggml-org/gemma-3-1b-it/GGUF",
			name: "Gemma 3 1B",
			api: "ollama-chat",
			provider: "ollama",
			baseUrl: "http://127.0.0.1:11434",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_768,
			maxTokens: 8_192,
		} satisfies Model<"ollama-chat">;
		const readTool = {
			name: "read",
			description: "Read a file",
			parameters: { type: "object", properties: {}, additionalProperties: false },
		} satisfies Tool;
		const writeTool = {
			name: "write",
			description: "Write a file",
			parameters: { type: "object", properties: {}, additionalProperties: false },
		} satisfies Tool;
		const context = {
			messages: [{ role: "user", content: "Create README.md", timestamp: Date.now() }],
			tools: [readTool, writeTool],
		} satisfies Context;

		const eventTypes: string[] = [];
		for await (const event of streamOllama(model, context, {
			apiKey: "test-key",
			toolChoice: { type: "function", name: "write" },
		})) {
			eventTypes.push(event.type);
		}

		expect(eventTypes).toContain("done");
		expect(requestBody?.tool_choice).toBe("required");
		expect(requestBody?.tools?.map(tool => tool.function.name)).toEqual(["write"]);
	});
});
