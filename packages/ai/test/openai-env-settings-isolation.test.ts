import { describe, expect, it } from "bun:test";
import { AzureOpenAI, default as OpenAI } from "openai";
import { streamAzureOpenAIResponses } from "../src/providers/azure-openai-responses";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { createAzureOpenAIProviderClient, createOpenAIProviderClient } from "../src/providers/openai-provider-client";
import { streamOpenAIResponses } from "../src/providers/openai-responses";
import type { Context, Model } from "../src/types";
import { createBaseModel, createSseResponse } from "./openai-tool-choice-test-helpers";

const ACCOUNT_ENV = {
	OPENAI_ORG_ID: "org-leak",
	OPENAI_PROJECT_ID: "proj-leak",
	OPENAI_CUSTOM_HEADERS: "Authorization: Bearer leak-token\nX-Leak: yes",
	OPENAI_ADMIN_KEY: "admin-leak",
} as const;

function withEnv(overrides: Record<string, string | undefined>): () => void {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(overrides)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	return () => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

const COMPLETIONS_EVENTS = [
	{
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 0,
		model: "test-model",
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	},
	"[DONE]",
];

const RESPONSES_EVENTS = [
	{ type: "response.created", response: { id: "resp_test" } },
	{
		type: "response.completed",
		response: {
			id: "resp_test",
			status: "completed",
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
		},
	},
];

const SIMPLE_CONTEXT: Context = {
	messages: [{ role: "user", content: "hello", timestamp: 0 }],
};

function capturingFetch(captured: Headers[], events: unknown[]) {
	return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		captured.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)));
		return createSseResponse(events);
	};
}

function nonOpenAIModel<TApi extends "openai-completions" | "openai-responses">(api: TApi): Model<TApi> {
	return {
		...createBaseModel(api),
		provider: "ai-api",
		headers: { "X-Provider-Header": "provider-value" },
	};
}

describe("OpenAI account env settings isolation", () => {
	it("does not send OpenAI account env settings to a non-OpenAI completions provider", async () => {
		const restore = withEnv(ACCOUNT_ENV);
		try {
			const captured: Headers[] = [];
			const result = await streamOpenAICompletions(nonOpenAIModel("openai-completions"), SIMPLE_CONTEXT, {
				apiKey: "provider-key",
				fetch: capturingFetch(captured, COMPLETIONS_EVENTS),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(captured).toHaveLength(1);
			const headers = captured[0]!;
			expect(headers.get("openai-organization")).toBeNull();
			expect(headers.get("openai-project")).toBeNull();
			expect(headers.get("x-leak")).toBeNull();
			expect(headers.get("authorization")).toBe("Bearer provider-key");
			expect(headers.get("x-provider-header")).toBe("provider-value");
		} finally {
			restore();
		}
	});

	it("does not send OpenAI account env settings to a non-OpenAI responses provider", async () => {
		const restore = withEnv(ACCOUNT_ENV);
		try {
			const captured: Headers[] = [];
			const result = await streamOpenAIResponses(nonOpenAIModel("openai-responses"), SIMPLE_CONTEXT, {
				apiKey: "provider-key",
				fetch: capturingFetch(captured, RESPONSES_EVENTS),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(captured).toHaveLength(1);
			const headers = captured[0]!;
			expect(headers.get("openai-organization")).toBeNull();
			expect(headers.get("openai-project")).toBeNull();
			expect(headers.get("x-leak")).toBeNull();
			expect(headers.get("authorization")).toBe("Bearer provider-key");
			expect(headers.get("x-provider-header")).toBe("provider-value");
		} finally {
			restore();
		}
	});

	it("does not send OpenAI account env settings to an Azure Responses provider", async () => {
		const restore = withEnv(ACCOUNT_ENV);
		try {
			const captured: Headers[] = [];
			const model: Model<"azure-openai-responses"> = {
				...createBaseModel("azure-openai-responses"),
				provider: "azure",
				baseUrl: "https://example.openai.azure.com/openai/v1",
				headers: { "X-Provider-Header": "provider-value" },
			};
			const result = await streamAzureOpenAIResponses(model, SIMPLE_CONTEXT, {
				apiKey: "provider-key",
				fetch: capturingFetch(captured, RESPONSES_EVENTS),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(captured).toHaveLength(1);
			const headers = captured[0]!;
			expect(headers.get("openai-organization")).toBeNull();
			expect(headers.get("openai-project")).toBeNull();
			expect(headers.get("x-leak")).toBeNull();
			expect(headers.get("authorization")).toBeNull();
			expect(headers.get("api-key")).toBe("provider-key");
			expect(headers.get("x-provider-header")).toBe("provider-value");
		} finally {
			restore();
		}
	});

	it("keeps reading OpenAI account env settings for the official OpenAI completions provider", async () => {
		const restore = withEnv({
			OPENAI_ORG_ID: "org-official",
			OPENAI_PROJECT_ID: "proj-official",
			OPENAI_CUSTOM_HEADERS: "X-Leak: official-custom",
			OPENAI_ADMIN_KEY: undefined,
		});
		try {
			const captured: Headers[] = [];
			const model: Model<"openai-completions"> = {
				...createBaseModel("openai-completions"),
				provider: "openai",
			};
			const result = await streamOpenAICompletions(model, SIMPLE_CONTEXT, {
				apiKey: "provider-key",
				fetch: capturingFetch(captured, COMPLETIONS_EVENTS),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(captured).toHaveLength(1);
			const headers = captured[0]!;
			expect(headers.get("openai-organization")).toBe("org-official");
			expect(headers.get("openai-project")).toBe("proj-official");
			expect(headers.get("x-leak")).toBe("official-custom");
			expect(headers.get("authorization")).toBe("Bearer provider-key");
		} finally {
			restore();
		}
	});

	it("keeps reading OpenAI account env settings for the official OpenAI responses provider", async () => {
		const restore = withEnv({
			OPENAI_ORG_ID: "org-official",
			OPENAI_PROJECT_ID: "proj-official",
			OPENAI_CUSTOM_HEADERS: "X-Leak: official-custom",
			OPENAI_ADMIN_KEY: undefined,
		});
		try {
			const captured: Headers[] = [];
			const model: Model<"openai-responses"> = {
				...createBaseModel("openai-responses"),
				provider: "openai",
			};
			const result = await streamOpenAIResponses(model, SIMPLE_CONTEXT, {
				apiKey: "provider-key",
				fetch: capturingFetch(captured, RESPONSES_EVENTS),
			}).result();

			expect(result.stopReason).toBe("stop");
			expect(captured).toHaveLength(1);
			const headers = captured[0]!;
			expect(headers.get("openai-organization")).toBe("org-official");
			expect(headers.get("openai-project")).toBe("proj-official");
			expect(headers.get("x-leak")).toBe("official-custom");
			expect(headers.get("authorization")).toBe("Bearer provider-key");
		} finally {
			restore();
		}
	});

	it("constructs non-OpenAI completions and Azure clients without a global process", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(globalThis, "process");
		Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
		try {
			const captured: Headers[] = [];
			const completions = await streamOpenAICompletions(nonOpenAIModel("openai-completions"), SIMPLE_CONTEXT, {
				apiKey: "provider-key",
				fetch: capturingFetch(captured, COMPLETIONS_EVENTS),
			}).result();

			expect(completions.stopReason).toBe("stop");
			expect(captured).toHaveLength(1);
			expect(captured[0]!.get("openai-organization")).toBeNull();
			expect(captured[0]!.get("authorization")).toBe("Bearer provider-key");

			const compatibleClient = createOpenAIProviderClient("compatible", {
				apiKey: "provider-key",
				baseURL: "https://example.test/v1",
			});
			expect(compatibleClient).toBeInstanceOf(OpenAI);
			expect(compatibleClient.organization).toBeNull();
			expect(compatibleClient.project).toBeNull();

			const azureClient = createAzureOpenAIProviderClient({
				apiKey: "provider-key",
				endpoint: "https://example.openai.azure.com",
				apiVersion: "2024-02-01",
				deployment: "deploy",
			});
			expect(azureClient).toBeInstanceOf(AzureOpenAI);
			expect(azureClient.organization).toBeNull();
			expect(azureClient.project).toBeNull();
		} finally {
			if (descriptor) Object.defineProperty(globalThis, "process", descriptor);
		}
	});
});
