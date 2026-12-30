import { describe, expect, it, vi } from "bun:test";
import { Effort } from "../src/model-thinking";
import { getBundledModels } from "../src/models";
import { streamGoogleInteractions as stream } from "../src/providers/google-interactions";
import { stream as dispatchStream, streamSimple as dispatchStreamSimple } from "../src/stream";
import type { Context, FetchImpl, Model, ProviderDispatch } from "../src/types";
import { isRejectedAccessTokenFailure, transportFailureFacts } from "../src/utils/fallback-transport";

const model: Model<"google-interactions"> = {
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: "google-interactions",
	provider: "google-ai-ultra",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1048576,
	maxTokens: 65536,
};
const context: Context = { messages: [{ role: "user", content: "Hi", timestamp: 0 }] };
const headers = { Authorization: "Bearer token" };
const encoder = new TextEncoder();

function frame(data: { event_type: string } & Record<string, unknown>): string {
	return `event: ${data.event_type}\ndata: ${JSON.stringify(data)}\n\n`;
}
function sseResponse(frames: string[]): Response {
	return new Response(frames.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("google-interactions stream", () => {
	it.each([
		"model",
		"request",
		"restored",
	])("attributes auth rejection to the effective Authorization (%s)", async override => {
		const sent: string[] = [];
		let authRetries = 0;
		const message = await dispatchStreamSimple(
			{ ...model, headers: { aUtHoRiZaTiOn: override === "request" ? "Bearer resolved" : "Bearer caller" } },
			context,
			{
				apiKey: "resolved",
				headers:
					override === "model"
						? undefined
						: { AUTHORIZATION: override === "restored" ? "Bearer resolved" : "Bearer caller" },
				fetch: async (_url, init) => {
					sent.push(new Headers(init?.headers).get("authorization") ?? "");
					return new Response("", { status: 401 });
				},
				onAuthError: async () => {
					authRetries++;
					return undefined;
				},
			},
		).result();
		expect(sent).toEqual([override === "restored" ? "Bearer resolved" : "Bearer caller"]);
		expect(authRetries).toBe(override === "restored" ? 1 : 0);
		expect(message.errorStatus).toBe(401);
		const persisted = transportFailureFacts(JSON.parse(JSON.stringify(message.transportFailure)));
		expect(isRejectedAccessTokenFailure(persisted)).toBe(override === "restored");
	});

	it("preserves structured early HTTP 401 facts for rejected OAuth recovery", async () => {
		const message = await stream(model, context, {
			apiKey: "unexpired-token",
			fallbackManaged: true,
			fetch: async () => new Response("", { status: 401 }),
		}).result();
		expect(message.content).toEqual([]);
		expect(message.errorStatus).toBe(401);
		expect(message.transportFailure).toMatchObject({ kind: "transport", status: 401 });
		expect(message.errorMessage).toContain("Run /login");
	});

	it("turns thought, text and function_call steps into one message", async () => {
		const frames = [
			frame({ event_type: "step.start", index: 0, step: { type: "thought" } }),
			frame({
				event_type: "step.delta",
				index: 0,
				delta: { type: "thought_summary", content: { type: "text", text: "Need the file." } },
			}),
			frame({ event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "c2ln" } }),
			frame({ event_type: "step.stop", index: 0 }),
			frame({ event_type: "step.start", index: 1, step: { type: "model_output" } }),
			frame({ event_type: "step.delta", index: 1, delta: { type: "text", text: "Reading it." } }),
			frame({ event_type: "step.stop", index: 1 }),
			frame({
				event_type: "step.start",
				index: 2,
				step: { type: "function_call", id: "call_1", name: "read_file", arguments: {} },
			}),
			frame({ event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '{"path":' } }),
			frame({ event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: '"a.py"}' } }),
			frame({ event_type: "step.stop", index: 2 }),
			frame({
				event_type: "interaction.completed",
				interaction: {
					status: "requires_action",
					usage: {
						total_tokens: 184,
						total_input_tokens: 114,
						total_cached_tokens: 10,
						total_output_tokens: 26,
						total_thought_tokens: 44,
					},
				},
			}),
			"event: done\ndata: [DONE]\n\n",
		];
		const fetch: FetchImpl = async () => sseResponse(frames);
		const message = await stream(model, context, { headers, fetch }).result();
		expect(message.content).toEqual([
			{ type: "thinking", thinking: "Need the file.", thinkingSignature: "c2ln" },
			{ type: "text", text: "Reading it." },
			{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.py" } },
		]);
		expect(message.stopReason).toBe("toolUse");
		expect(message.usage).toMatchObject({
			input: 104,
			cacheRead: 10,
			output: 70,
			reasoningTokens: 44,
			totalTokens: 184,
		});
	});

	it("fails a stream that closes before interaction.completed", async () => {
		const fetch: FetchImpl = async () =>
			sseResponse([
				frame({ event_type: "step.start", index: 0, step: { type: "model_output" } }),
				frame({ event_type: "step.delta", index: 0, delta: { type: "text", text: "Partial" } }),
			]);
		const message = await stream(model, context, { headers, fetch, maxRetries: 0 }).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("Google stream ended before interaction.completed");
	});
});

describe("google-interactions request", () => {
	it("sends a stateless request with a supported thinking level and no sampling settings", async () => {
		let body: Record<string, unknown> = {};
		const fetch: FetchImpl = async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return new Response("", { status: 500 });
		};
		await stream(
			model,
			{
				systemPrompt: ["Be brief."],
				tools: [
					{
						name: "read_file",
						description: "Read a file",
						parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
					},
				],
				messages: [{ role: "user", content: "Hi", timestamp: 0 }],
			},
			{ headers, fetch, thinkingLevel: "low", temperature: 0.5, maxRetries: 0 },
		).result();
		expect(body).toMatchObject({
			model: "gemini-4-hydrogen",
			store: false,
			stream: true,
			system_instruction: "Be brief.",
			tools: [{ type: "function", name: "read_file", description: "Read a file" }],
			generation_config: { thinking_level: "low", thinking_summaries: "auto" },
		});
		expect(body.generation_config).not.toHaveProperty("temperature");
	});

	it("invokes onProviderDispatch with the final request and rejects redirects", async () => {
		const inits: RequestInit[] = [];
		const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {});
		const fetch: FetchImpl = async (_url, init) => {
			inits.push(init ?? {});
			return sseResponse([
				frame({ event_type: "step.start", index: 0, step: { type: "model_output" } }),
				frame({ event_type: "interaction.completed", interaction: { status: "completed" } }),
			]);
		};
		const message = await stream(model, context, {
			apiKey: "token",
			fetch,
			onProviderDispatch: dispatch,
		}).result();

		expect(message.stopReason).toBe("stop");
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
			api: model.api,
			url: `${model.baseUrl}/interactions:createPerUserQuota`,
			method: "POST",
		});
		expect(dispatch.mock.calls[0]?.[0].headers.get("authorization")).toBe("Bearer token");
		expect(inits[0]?.redirect).toBe("error");
	});

	it("refuses a retried Google Interactions attempt locally before fetch", async () => {
		let fetchCalls = 0;
		const fetch: FetchImpl = async () => {
			fetchCalls++;
			return new Response("", { status: 500, headers: { "retry-after-ms": "0" } });
		};
		let dispatchCalls = 0;
		const message = await stream(model, context, {
			apiKey: "token",
			fetch,
			maxRetries: 1,
			onProviderDispatch: async () => {
				dispatchCalls++;
				if (dispatchCalls === 2) {
					throw Object.assign(new Error("Provider configuration changed."), { code: "model_unavailable" });
				}
			},
		}).result();

		expect(dispatchCalls).toBe(2);
		expect(fetchCalls).toBe(1);
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});
});

describe("google-interactions request timeout", () => {
	it("covers only the wait for the response headers, not a long stream", async () => {
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				controller.enqueue(
					encoder.encode(frame({ event_type: "step.start", index: 0, step: { type: "model_output" } })),
				);
				await Bun.sleep(100);
				controller.enqueue(
					encoder.encode(frame({ event_type: "step.delta", index: 0, delta: { type: "text", text: "Hello" } })),
				);
				controller.enqueue(encoder.encode(frame({ event_type: "step.stop", index: 0 })));
				controller.enqueue(
					encoder.encode(frame({ event_type: "interaction.completed", interaction: { status: "completed" } })),
				);
				controller.close();
			},
		});
		const fetch: FetchImpl = async () => new Response(body, { status: 200 });
		const message = await stream(model, context, { headers, fetch, timeoutMs: 20 }).result();
		expect(message.stopReason).toBe("stop");
		expect(message.content).toEqual([{ type: "text", text: "Hello" }]);
	});

	it("fails when the response headers do not arrive in time", async () => {
		const fetch: FetchImpl = (_url, init) => {
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
			return promise;
		};
		const message = await stream(model, context, { headers, fetch, timeoutMs: 20, maxRetries: 0 }).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("Google response headers timed out after 20ms");
	});
});

describe("google-interactions through the standard dispatchers", () => {
	const frames = [
		frame({ event_type: "step.start", index: 0, step: { type: "model_output" } }),
		frame({ event_type: "step.delta", index: 0, delta: { type: "text", text: "dispatched" } }),
		frame({ event_type: "step.stop", index: 0 }),
		frame({ event_type: "interaction.completed", interaction: { status: "completed" } }),
	];

	it("stream() reaches the Interactions endpoint", async () => {
		const urls: string[] = [];
		const fetch: FetchImpl = async url => {
			urls.push(String(url));
			return sseResponse(frames);
		};
		const message = await dispatchStream(model, context, { apiKey: "token", headers, fetch, maxRetries: 0 }).result();
		expect(message.stopReason).not.toBe("error");
		expect(message.content).toEqual([{ type: "text", text: "dispatched" }]);
		expect(urls).toHaveLength(1);
	});

	it("streamSimple() maps options and reaches the Interactions endpoint", async () => {
		const urls: string[] = [];
		const fetch: FetchImpl = async url => {
			urls.push(String(url));
			return sseResponse(frames);
		};
		const message = await dispatchStreamSimple(model, context, {
			apiKey: "token",
			headers,
			fetch,
			toolChoice: "required",
		}).result();
		expect(message.stopReason).not.toBe("error");
		expect(message.content).toEqual([{ type: "text", text: "dispatched" }]);
		expect(urls).toHaveLength(1);
	});

	it("ships the plan's fixed catalog and sends the selected effort as thinking_level", async () => {
		const bundled = getBundledModels("google-ai-ultra");
		expect(bundled.map(entry => entry.id).sort()).toEqual([
			"gemini-3.5-flash-lite",
			"gemini-4-carbon",
			"gemini-4-hydrogen",
			"gemini-4-neon",
		]);
		const neon = bundled.find(entry => entry.id === "gemini-4-neon") as Model<"google-interactions">;
		const bodies: Record<string, unknown>[] = [];
		const fetch: FetchImpl = async (_url, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			return sseResponse(frames);
		};
		const message = await dispatchStreamSimple(neon, context, {
			apiKey: "token",
			headers,
			fetch,
			reasoning: Effort.XHigh,
		}).result();
		expect(message.stopReason).not.toBe("error");
		expect(bodies[0]?.generation_config).toMatchObject({ thinking_level: "xhigh", thinking_summaries: "auto" });

		const carbon = bundled.find(entry => entry.id === "gemini-4-carbon") as Model<"google-interactions">;
		await expect(async () => {
			await dispatchStreamSimple(carbon, context, {
				apiKey: "token",
				headers,
				fetch,
				reasoning: Effort.XHigh,
			}).result();
		}).toThrow("Thinking effort xhigh is not supported by google-ai-ultra/gemini-4-carbon");
		expect(bodies).toHaveLength(1);
	});
});
