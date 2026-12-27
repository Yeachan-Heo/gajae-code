import { describe, expect, it, vi } from "bun:test";
import { streamBedrock } from "../src/providers/amazon-bedrock";
import { streamAzureOpenAIResponses } from "../src/providers/azure-openai-responses";
import { streamGoogle } from "../src/providers/google";
import { streamGoogleVertex } from "../src/providers/google-vertex";
import { streamKiroCodeWhisperer } from "../src/providers/kiro-codewhisperer";
import { streamOllama } from "../src/providers/ollama";
import { streamOpenAICodexResponses } from "../src/providers/openai-codex-responses";
import { streamOpenAIResponses } from "../src/providers/openai-responses";
import { streamPiNative } from "../src/providers/pi-native-client";
import type {
	AssistantMessageEvent,
	Context,
	FetchImpl,
	Model,
	ProviderDispatch,
	ProviderSessionState,
	Tool,
} from "../src/types";
import {
	invokeProviderDispatch,
	isLocalDispatchRefusalError,
	isLocalDispatchRefusalMessage,
	wrapFetchForProviderDispatch,
} from "../src/utils/provider-dispatch";

function createSseResponse(): Response {
	const events = [
		{
			type: "response.output_item.added",
			item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "Hi" },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Hi" }],
			},
		},
		{
			type: "response.completed",
			response: {
				status: "completed",
				usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	const payload = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const context: Context = {
	messages: [{ role: "user", content: "Say hi", timestamp: Date.now() }],
};

const responsesModel: Model<"openai-responses"> = {
	id: "gpt-4o-mini",
	name: "GPT-4o mini",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

const azureModel: Model<"azure-openai-responses"> = {
	id: "gpt-5-mini",
	name: "GPT-5 mini",
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.openai.azure.com/openai/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400_000,
	maxTokens: 128_000,
};

const googleModel: Model<"google-generative-ai"> = {
	id: "gemini-test",
	name: "Gemini Test",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4_096,
};

const googleVertexModel: Model<"google-vertex"> = {
	...googleModel,
	api: "google-vertex",
	provider: "google-vertex",
};

const googleTool: Tool = {
	name: "read",
	description: "Read",
	parameters: { type: "object", properties: {}, additionalProperties: false },
};

const bedrockModel: Model<"bedrock-converse-stream"> = {
	id: "anthropic.claude-test",
	name: "Bedrock Claude Test",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const ollamaModel: Model<"ollama-chat"> = {
	id: "llama",
	name: "Llama",
	api: "ollama-chat",
	provider: "ollama",
	baseUrl: "http://127.0.0.1:11434",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
};

async function withBedrockFetch<T>(fetchImpl: typeof globalThis.fetch, run: () => Promise<T>): Promise<T> {
	const originalFetch = globalThis.fetch;
	const originalSkipAuth = process.env.AWS_BEDROCK_SKIP_AUTH;
	globalThis.fetch = fetchImpl;
	process.env.AWS_BEDROCK_SKIP_AUTH = "1";
	try {
		return await run();
	} finally {
		globalThis.fetch = originalFetch;
		if (originalSkipAuth === undefined) delete process.env.AWS_BEDROCK_SKIP_AUTH;
		else process.env.AWS_BEDROCK_SKIP_AUTH = originalSkipAuth;
	}
}

const kiroModel: Model<"kiro-codewhisperer-stream"> = {
	id: "test-model",
	name: "Test Model",
	api: "kiro-codewhisperer-stream",
	provider: "kiro",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	output: ["text"],
	contextWindow: 128_000,
	maxTokens: 4_096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const piNativeModel: Model<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "http://llm-gateway.internal:4000",
	reasoning: true,
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200_000,
	maxTokens: 64_000,
	transport: "pi-native",
};

const codexToken = `aaa.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
	"utf8",
).toBase64()}.bbb`;

const codexModel: Model<"openai-codex-responses"> = {
	id: "gpt-5.3-codex",
	name: "GPT-5.3 Codex",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	preferWebsockets: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 128_000,
};

function refusalError(): Error {
	return Object.assign(new Error("Provider configuration changed. The model is no longer available."), {
		code: "model_unavailable",
	});
}

function googleSseResponse(): Response {
	const event = {
		candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
		usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
	};
	return new Response(`data: ${JSON.stringify(event)}\n\n`, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function piNativeDone(): Response {
	const events: AssistantMessageEvent[] = [
		{
			type: "done",
			reason: "stop",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 0,
			},
		},
	];
	const body = `${events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(body));
				controller.close();
			},
		}),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

describe("provider send dispatch fence", () => {
	it("awaits an async dispatch hook before OpenAI Responses reaches fetch", async () => {
		const order: string[] = [];
		const fetchImpl = (async () => {
			order.push("fetch");
			return createSseResponse();
		}) as FetchImpl;

		const message = await streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch: fetchImpl,
			onProviderDispatch: async dispatch => {
				order.push("dispatch:start");
				expect(dispatch.url).toContain("/responses");
				expect(dispatch.method).toBe("POST");
				expect(dispatch.headers.get("authorization")).toBe("Bearer test-key");
				expect(typeof dispatch.body).toBe("string");
				await new Promise(resolve => setTimeout(resolve, 5));
				order.push("dispatch:end");
			},
		}).result();

		expect(message.stopReason).toBe("stop");
		expect(order).toEqual(["dispatch:start", "dispatch:end", "fetch"]);
	});

	it("fences every OpenAI SDK retry and stops before the retried network send", async () => {
		const retryableErrorResponse = () =>
			new Response(JSON.stringify({ error: { type: "api_error", message: "boom" } }), {
				status: 500,
				headers: { "content-type": "application/json", "x-should-retry": "true", "retry-after-ms": "1" },
			});
		let fetchCalls = 0;
		const fetchImpl = (async () => {
			fetchCalls++;
			return retryableErrorResponse();
		}) as FetchImpl;
		let dispatchCalls = 0;
		const message = await streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch: fetchImpl,
			requestMaxRetries: 1,
			onProviderDispatch: async () => {
				dispatchCalls++;
				if (dispatchCalls === 2) throw refusalError();
			},
		}).result();

		expect(dispatchCalls).toBe(2);
		expect(fetchCalls).toBe(1);
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});

	for (const providerName of ["OpenAI Responses", "Azure OpenAI Responses"]) {
		it(`${providerName} refuses before fetch, does not retry, and marks the local refusal`, async () => {
			const fetchImpl = vi.fn(async () => createSseResponse());
			const dispatch = vi.fn(async () => {
				throw refusalError();
			});
			const message =
				providerName === "OpenAI Responses"
					? await streamOpenAIResponses(responsesModel, context, {
							apiKey: "test-key",
							fetch: fetchImpl as FetchImpl,
							requestMaxRetries: 2,
							onProviderDispatch: dispatch,
						}).result()
					: await streamAzureOpenAIResponses(azureModel, context, {
							apiKey: "test-key",
							azureBaseUrl: azureModel.baseUrl,
							azureApiVersion: "v1",
							fetch: fetchImpl as FetchImpl,
							requestMaxRetries: 2,
							onProviderDispatch: dispatch,
						}).result();

			expect(fetchImpl).not.toHaveBeenCalled();
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(message.stopReason).toBe("error");
			expect(message.errorKind).toBe("local_dispatch_refusal");
			expect(message.errorCode).toBe("model_unavailable");
			expect(message.errorMessage).toContain("Provider configuration changed");
		});
	}

	it("blocks pi-native before its gateway fetch and emits a marked error event", async () => {
		const fetchImpl = vi.fn(async () => piNativeDone());
		const dispatch = vi.fn(async () => {
			throw refusalError();
		});

		const message = await streamPiNative(piNativeModel, context, {
			apiKey: "gw-bearer",
			fetch: fetchImpl as unknown as FetchImpl,
			onProviderDispatch: dispatch,
		}).result();

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
		expect(message.errorMessage).toContain("Provider configuration changed");
	});

	it("keeps dispatch callback and non-wire hooks out of the pi-native wire body", async () => {
		let body: { options?: Record<string, unknown> } | undefined;
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			body = JSON.parse(init?.body as string) as { options?: Record<string, unknown> };
			return piNativeDone();
		}) as FetchImpl;

		await streamPiNative(piNativeModel, context, {
			apiKey: "gw-bearer",
			fetch: fetchImpl,
			onProviderDispatch: () => {},
		}).result();

		expect(body?.options && "onProviderDispatch" in body.options).toBe(false);
	});

	it("refuses a Codex HTTP dispatch before fetch and marks the local refusal", async () => {
		const fetchImpl = vi.fn(async () => createSseResponse());
		const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {
			throw refusalError();
		});
		const message = await streamOpenAICodexResponses(codexModel, context, {
			apiKey: codexToken,
			preferWebsockets: false,
			fetch: fetchImpl as unknown as FetchImpl,
			requestMaxRetries: 2,
			onProviderDispatch: dispatch,
		}).result();

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
			api: "openai-codex-responses",
			url: "https://chatgpt.com/backend-api/codex/responses",
			method: "POST",
		});
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
		expect(message.errorMessage).toContain("Provider configuration changed");
	});

	it("fences every Codex HTTP retry and stops before the retried send", async () => {
		let fetchCalls = 0;
		const fetchImpl = (async () => {
			fetchCalls++;
			return new Response(JSON.stringify({ error: { message: "boom" } }), {
				status: 429,
				headers: { "content-type": "application/json", "retry-after": "0" },
			});
		}) as FetchImpl;
		let dispatchCalls = 0;
		const message = await streamOpenAICodexResponses(codexModel, context, {
			apiKey: codexToken,
			preferWebsockets: false,
			fetch: fetchImpl,
			requestMaxRetries: 1,
			onProviderDispatch: async () => {
				dispatchCalls++;
				if (dispatchCalls === 2) throw refusalError();
			},
		}).result();

		expect(dispatchCalls).toBe(2);
		expect(fetchCalls).toBe(1);
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});

	it("refuses a Codex WebSocket dispatch before connecting or falling back to HTTP", async () => {
		const originalWebSocket = global.WebSocket;
		const constructed: string[] = [];
		const sends: string[] = [];
		class RecordingWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readyState = RecordingWebSocket.CONNECTING;
			binaryType = "nodebuffer";
			onopen: ((event: Event) => void) | null = null;
			onmessage: ((event: MessageEvent) => void) | null = null;
			onerror: ((event: Event) => void) | null = null;
			onclose: ((event: Event) => void) | null = null;

			constructor(url: string) {
				constructed.push(url);
				setTimeout(() => {
					this.readyState = RecordingWebSocket.OPEN;
					this.onopen?.(new Event("open"));
				}, 0);
			}

			send(data: string): void {
				sends.push(data);
				this.onmessage?.({
					data: JSON.stringify({
						type: "response.completed",
						response: {
							id: "resp_test",
							status: "completed",
							usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
						},
					}),
				} as MessageEvent);
			}

			close(): void {
				this.readyState = RecordingWebSocket.CLOSED;
			}
		}
		global.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;
		try {
			const fetchImpl = vi.fn(async () => createSseResponse());
			const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {
				throw refusalError();
			});
			const message = await streamOpenAICodexResponses(codexModel, context, {
				apiKey: codexToken,
				preferWebsockets: true,
				sessionId: "codex-ws-dispatch-refusal",
				providerSessionState: new Map<string, ProviderSessionState>(),
				fetch: fetchImpl as unknown as FetchImpl,
				onProviderDispatch: dispatch,
			}).result();

			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
				api: "openai-codex-responses",
				url: "wss://chatgpt.com/backend-api/codex/responses",
				method: "POST",
			});
			expect(constructed).toEqual([]);
			expect(sends).toEqual([]);
			expect(fetchImpl).not.toHaveBeenCalled();
			expect(message.stopReason).toBe("error");
			expect(message.errorKind).toBe("local_dispatch_refusal");
			expect(message.errorCode).toBe("model_unavailable");
			expect(message.errorMessage).toContain("Provider configuration changed");
		} finally {
			global.WebSocket = originalWebSocket;
		}
	});

	it("runs the Codex WebSocket dispatch finalizer before connect and before socket send", async () => {
		const originalWebSocket = global.WebSocket;
		const constructed: string[] = [];
		const sends: string[] = [];
		let finalizeCalls = 0;
		class RecordingWebSocket {
			static readonly CONNECTING = 0;
			static readonly OPEN = 1;
			static readonly CLOSING = 2;
			static readonly CLOSED = 3;
			readyState = RecordingWebSocket.CONNECTING;
			binaryType = "nodebuffer";
			onopen: ((event: Event) => void) | null = null;
			onmessage: ((event: MessageEvent) => void) | null = null;
			onerror: ((event: Event) => void) | null = null;
			onclose: ((event: CloseEvent) => void) | null = null;
			constructor(url: string) {
				constructed.push(url);
				setTimeout(() => {
					this.readyState = RecordingWebSocket.OPEN;
					this.onopen?.(new Event("open"));
				}, 0);
			}
			send(data: string): void {
				sends.push(data);
			}
			close(): void {
				this.readyState = RecordingWebSocket.CLOSED;
			}
		}
		global.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;
		try {
			const fetchImpl = vi.fn(async () => createSseResponse());
			const message = await streamOpenAICodexResponses(codexModel, context, {
				apiKey: codexToken,
				preferWebsockets: true,
				sessionId: "codex-ws-dispatch-finalizer",
				providerSessionState: new Map<string, ProviderSessionState>(),
				fetch: fetchImpl as unknown as FetchImpl,
				onProviderDispatch: () => () => {
					finalizeCalls++;
					if (finalizeCalls === 2) throw refusalError();
				},
			}).result();

			expect(constructed).toHaveLength(1);
			expect(sends).toEqual([]);
			expect(fetchImpl).not.toHaveBeenCalled();
			expect(message.stopReason).toBe("error");
			expect(message.errorKind).toBe("local_dispatch_refusal");
			expect(message.errorCode).toBe("model_unavailable");
		} finally {
			global.WebSocket = originalWebSocket;
		}
	});

	it("disables automatic redirects for dispatch-gated Google sends", async () => {
		const inits: RequestInit[] = [];
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			inits.push(init ?? {});
			return googleSseResponse();
		}) as FetchImpl;
		await streamGoogle(googleModel, context, {
			apiKey: "test-key",
			fetch: fetchImpl,
			onProviderDispatch: async () => {},
		}).result();
		await streamGoogle(googleModel, context, { apiKey: "test-key", fetch: fetchImpl }).result();

		expect(inits).toHaveLength(2);
		expect(inits[0]?.redirect).toBe("error");
		expect(inits[1]?.redirect).toBeUndefined();
	});

	it("refuses Kiro OAuth and API-key sends before fetch and marks local refusals", async () => {
		for (const apiKey of ["oauth-token", "ksk_test-secret"]) {
			const fetchImpl = vi.fn(async () => new Response("unexpected", { status: 200 }));
			const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {
				throw refusalError();
			});
			const message = await streamKiroCodeWhisperer(kiroModel, context, {
				apiKey,
				fetch: fetchImpl as unknown as FetchImpl,
				onProviderDispatch: dispatch,
			}).result();

			expect(fetchImpl).not.toHaveBeenCalled();
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
				api: "kiro-codewhisperer-stream",
				method: "POST",
			});
			expect(message.stopReason).toBe("error");
			expect(message.errorKind).toBe("local_dispatch_refusal");
			expect(message.errorCode).toBe("model_unavailable");
			expect(isLocalDispatchRefusalMessage(message)).toBe(true);
		}
	});

	it("disables pi-native redirects and refuses before fetch when dispatch is rejected", async () => {
		const inits: RequestInit[] = [];
		const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
			inits.push(init ?? {});
			return piNativeDone();
		});
		const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {});
		await streamPiNative(piNativeModel, context, {
			apiKey: "gw-bearer",
			fetch: fetchImpl as unknown as FetchImpl,
			onProviderDispatch: dispatch,
		}).result();
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(inits[0]?.redirect).toBe("error");

		const refusedFetch = vi.fn(async () => piNativeDone());
		const refused = await streamPiNative(piNativeModel, context, {
			apiKey: "gw-bearer",
			fetch: refusedFetch as unknown as FetchImpl,
			onProviderDispatch: async () => {
				throw refusalError();
			},
		}).result();
		expect(refusedFetch).not.toHaveBeenCalled();
		expect(refused.stopReason).toBe("error");
		expect(refused.errorKind).toBe("local_dispatch_refusal");
		expect(refused.errorCode).toBe("model_unavailable");
	});

	it("runs the synchronous dispatch finalizer before fetch to close the commit window", async () => {
		let commitQueued = false;
		const fetchImpl = vi.fn(async () => createSseResponse());
		const rejection = refusalError();
		const wrapped = wrapFetchForProviderDispatch(fetchImpl as unknown as FetchImpl, "openai-responses", async () => {
			queueMicrotask(() => {
				commitQueued = true;
			});
			return () => {
				if (commitQueued) throw rejection;
			};
		});
		const error = await wrapped("https://example.test/v1/responses", { method: "POST", body: "{}" }).then(
			() => undefined,
			caught => caught,
		);
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(error).toBe(rejection);
		expect(isLocalDispatchRefusalError(error)).toBe(true);
	});

	it("runs the synchronous Bedrock dispatch finalizer immediately before fetch", async () => {
		const fetchImpl = vi.fn(async () => createSseResponse());
		const message = await withBedrockFetch(fetchImpl as unknown as typeof globalThis.fetch, () =>
			streamBedrock(bedrockModel, context, {
				apiKey: "bedrock-test-key",
				onProviderDispatch: () => {
					let stale = false;
					queueMicrotask(() => {
						stale = true;
					});
					return () => {
						if (stale) throw refusalError();
					};
				},
			}).result(),
		);

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});

	it("runs the synchronous Ollama dispatch finalizer immediately before fetch", async () => {
		const fetchImpl = vi.fn(async () => new Response(""));
		const message = await streamOllama(ollamaModel, context, {
			apiKey: "ollama-key",
			fetch: fetchImpl as unknown as FetchImpl,
			onProviderDispatch: () => {
				let stale = false;
				queueMicrotask(() => {
					stale = true;
				});
				return () => {
					if (stale) throw refusalError();
				};
			},
		}).result();

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});

	it("runs the synchronous Codex SSE dispatch finalizer before fetch and rejects redirects", async () => {
		const inits: RequestInit[] = [];
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			inits.push(init ?? {});
			return createSseResponse();
		}) as FetchImpl;
		const message = await streamOpenAICodexResponses(codexModel, context, {
			apiKey: codexToken,
			preferWebsockets: false,
			fetch: fetchImpl,
			onProviderDispatch: () => {
				let stale = false;
				queueMicrotask(() => {
					stale = true;
				});
				return () => {
					if (stale) throw refusalError();
				};
			},
		}).result();

		expect(inits).toHaveLength(0);
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");

		const redirects: Array<RequestInit["redirect"]> = [];
		const redirectFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
			redirects.push(init?.redirect);
			return createSseResponse();
		}) as FetchImpl;
		await streamOpenAICodexResponses(codexModel, context, {
			apiKey: codexToken,
			preferWebsockets: false,
			fetch: redirectFetch,
			onProviderDispatch: () => {},
		}).result();
		expect(redirects).toEqual(["error"]);
	});

	it("disables automatic redirects for dispatch-gated generic fetch wrappers", async () => {
		const inits: RequestInit[] = [];
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			inits.push(init ?? {});
			return createSseResponse();
		}) as FetchImpl;
		await streamOpenAIResponses(responsesModel, context, {
			apiKey: "test-key",
			fetch: fetchImpl,
			onProviderDispatch: async () => {},
		}).result();
		await streamOpenAIResponses(responsesModel, context, { apiKey: "test-key", fetch: fetchImpl }).result();

		expect(inits).toHaveLength(2);
		expect(inits[0]?.redirect).toBe("error");
		expect(inits[1]?.redirect).toBeUndefined();
	});

	it("fences the Google forced-tool-choice corrective resend with redirects disabled", async () => {
		const inits: RequestInit[] = [];
		let fetchCalls = 0;
		const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
			inits.push(init ?? {});
			fetchCalls++;
			if (fetchCalls === 1) {
				return new Response(
					JSON.stringify({ error: { message: "tool_choice forces tool use is not compatible with this model" } }),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			return googleSseResponse();
		}) as FetchImpl;
		const dispatch = vi.fn(async () => {});
		const message = await streamGoogle(
			{
				...googleModel,
				id: "gemini-redirect-corrective-test",
				compat: { toolChoiceSupport: "required" },
			},
			{ ...context, tools: [googleTool] },
			{
				apiKey: "test-key",
				toolChoice: "required",
				fetch: fetchImpl,
				onProviderDispatch: dispatch,
			},
		).result();

		expect(dispatch).toHaveBeenCalledTimes(2);
		expect(inits).toHaveLength(2);
		expect(inits[0]?.redirect).toBe("error");
		expect(inits[1]?.redirect).toBe("error");
		expect(message.stopReason).toBe("stop");
	});

	it("refuses a Bedrock dispatch before fetch and marks the local refusal", async () => {
		const fetchImpl = vi.fn(async () => createSseResponse());
		const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {
			throw refusalError();
		});
		const message = await withBedrockFetch(fetchImpl as unknown as typeof globalThis.fetch, () =>
			streamBedrock(bedrockModel, context, {
				apiKey: "bedrock-test-key",
				onProviderDispatch: dispatch,
			}).result(),
		);

		expect(fetchImpl).not.toHaveBeenCalled();
		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
			api: "bedrock-converse-stream",
			url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-test/converse-stream",
			method: "POST",
		});
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});

	it("fences every Bedrock retry and stops before the retried send", async () => {
		let fetchCalls = 0;
		const fetchImpl = (async () => {
			fetchCalls++;
			return new Response("retry later", { status: 429, headers: { "retry-after": "0" } });
		}) as FetchImpl;
		let dispatchCalls = 0;
		const message = await withBedrockFetch(fetchImpl as unknown as typeof globalThis.fetch, () =>
			streamBedrock(bedrockModel, context, {
				apiKey: "bedrock-test-key",
				requestMaxRetries: 1,
				onProviderDispatch: async () => {
					dispatchCalls++;
					if (dispatchCalls === 2) throw refusalError();
				},
			}).result(),
		);

		expect(dispatchCalls).toBe(2);
		expect(fetchCalls).toBe(1);
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});

	it("fences the Bedrock forced-tool-choice corrective resend before fetch", async () => {
		let fetchCalls = 0;
		const fetchImpl = (async () => {
			fetchCalls++;
			return new Response("tool_choice forces tool use is not compatible with this model", {
				status: 400,
				headers: { "content-type": "text/plain" },
			});
		}) as FetchImpl;
		let dispatchCalls = 0;
		const message = await withBedrockFetch(fetchImpl as unknown as typeof globalThis.fetch, () =>
			streamBedrock(
				{ ...bedrockModel, compat: { toolChoiceSupport: "required" } },
				{ ...context, tools: [googleTool] },
				{
					apiKey: "bedrock-test-key",
					toolChoice: "required",
					onProviderDispatch: async () => {
						dispatchCalls++;
						if (dispatchCalls === 2) throw refusalError();
					},
				},
			).result(),
		);

		expect(dispatchCalls).toBe(2);
		expect(fetchCalls).toBe(1);
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});

	for (const providerName of ["Google", "Vertex"]) {
		it(`${providerName} refuses before fetch and marks the local refusal`, async () => {
			const fetchImpl = vi.fn(async () => googleSseResponse());
			const dispatch = vi.fn(async (_dispatch: ProviderDispatch) => {
				throw refusalError();
			});
			const message =
				providerName === "Google"
					? await streamGoogle(googleModel, context, {
							apiKey: "test-key",
							fetch: fetchImpl as FetchImpl,
							onProviderDispatch: dispatch,
						}).result()
					: await streamGoogleVertex(googleVertexModel, context, {
							apiKey: "vertex-test-key",
							fetch: fetchImpl as FetchImpl,
							onProviderDispatch: dispatch,
						}).result();

			expect(fetchImpl).not.toHaveBeenCalled();
			expect(dispatch).toHaveBeenCalledTimes(1);
			expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
				api: providerName === "Google" ? "google-generative-ai" : "google-vertex",
				method: "POST",
			});
			expect(message.stopReason).toBe("error");
			expect(message.errorKind).toBe("local_dispatch_refusal");
			expect(message.errorCode).toBe("model_unavailable");
			expect(isLocalDispatchRefusalMessage(message)).toBe(true);
		});
	}

	it("fences the Google forced-tool-choice corrective resend before fetch", async () => {
		const fetchImpl = vi.fn(
			async () =>
				new Response(
					JSON.stringify({ error: { message: "tool_choice forces tool use is not compatible with this model" } }),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
		);
		let dispatchCalls = 0;
		const dispatch = vi.fn(async () => {
			dispatchCalls++;
			if (dispatchCalls === 2) throw refusalError();
		});
		const result = streamGoogle(
			{ ...googleModel, compat: { toolChoiceSupport: "required" } },
			{ ...context, tools: [googleTool] },
			{
				apiKey: "test-key",
				toolChoice: "required",
				fetch: fetchImpl as FetchImpl,
				onProviderDispatch: dispatch,
			},
		);
		const message = await result.result();

		expect(dispatchCalls).toBe(2);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
	});

	it("does not authenticate a remote local_dispatch_refusal label from pi-native", async () => {
		const spoofed: AssistantMessageEvent = {
			type: "error",
			reason: "error",
			error: {
				role: "assistant",
				content: [],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				errorMessage: "Provider configuration changed.",
				errorKind: "local_dispatch_refusal",
				errorCode: "model_unavailable",
				timestamp: 0,
			},
		};
		const body = `data: ${JSON.stringify(spoofed)}\n\n`;
		const fetchImpl = vi.fn(
			async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
		);
		const message = await streamPiNative(piNativeModel, context, {
			apiKey: "gw-bearer",
			fetch: fetchImpl as unknown as FetchImpl,
		}).result();

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(message.stopReason).toBe("error");
		expect(isLocalDispatchRefusalMessage(message)).toBe(false);
		expect(isLocalDispatchRefusalError(message)).toBe(false);
	});

	it("marks dispatch rejection errors as local refusals", async () => {
		const error = refusalError();
		await expect(
			invokeProviderDispatch(
				async () => {
					throw error;
				},
				{
					api: "openai-responses",
					url: "https://example.test",
					method: "POST",
					headers: new Headers(),
					body: "{}",
				},
			),
		).rejects.toBe(error);
		expect(isLocalDispatchRefusalError(error)).toBe(true);
	});
});
