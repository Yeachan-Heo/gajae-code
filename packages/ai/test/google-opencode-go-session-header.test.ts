import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamGoogle } from "@gajae-code/ai/providers/google";
import type { Context, Model } from "@gajae-code/ai/types";
import { hookFetch } from "@gajae-code/utils";

const openCodeGoModel: Model<"google-generative-ai"> = {
	id: "gemini-4-argon",
	name: "Gemini 4 Argon",
	api: "google-generative-ai",
	provider: "opencode-go",
	baseUrl: "https://opencode.ai/inference/go/google/v1beta",
	reasoning: true,
	input: ["text"],
	cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
};

const googleDirectModel: Model<"google-generative-ai"> = {
	id: "gemini-2.5-flash",
	name: "Gemini 2.5 Flash",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "https://generativelanguage.googleapis.com/v1beta",
	reasoning: false,
	input: ["text"],
	cost: { input: 0.075, output: 0.3, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 8_192,
};

const context: Context = {
	systemPrompt: ["You are a helpful assistant."],
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Google provider OpenCode Go session header", () => {
	it.each([
		"https://opencode.ai/zen/go/v1",
		"https://opencode.ai/inference/go/google/v1beta?proxy=true",
		"https://opencode.ai/inference/go/google/v1beta#fragment",
		"https://user:secret@opencode.ai/inference/go/google/v1beta",
		"https://example.com/inference/go/google/v1beta",
	])("strips caller-supplied session identity on untrusted route %s", async baseUrl => {
		let headers: Headers | undefined;
		using _hook = hookFetch((_input, init) => {
			headers = new Headers(init?.headers);
			return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
		});
		await streamGoogle({ ...openCodeGoModel, baseUrl }, context, {
			apiKey: "test-key",
			providerSessionId: "owned-side-session",
			headers: { "X-OpenCode-Session": "untrusted-session" },
		}).result();
		expect(headers).toBeDefined();
		expect(headers?.get("x-opencode-session")).toBeNull();
	});

	it("adds x-opencode-session header when model provider is opencode-go and baseUrl is OpenCode Go endpoint", async () => {
		let capturedHeaders: Record<string, string> | undefined;
		let capturedUrl: string | undefined;

		using _hook = hookFetch((input, init) => {
			if (typeof input === "string") {
				capturedUrl = input;
				capturedHeaders = init?.headers as Record<string, string>;
			}
			return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		const sessionId = "test-session-123";
		await streamGoogle(openCodeGoModel, context, {
			apiKey: "test-key",
			providerSessionId: sessionId,
		}).result();

		expect(capturedHeaders).toBeDefined();
		expect(capturedUrl).toBe(
			"https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:streamGenerateContent?alt=sse",
		);
		expect(capturedHeaders?.["x-opencode-session"]).toBe(sessionId);
		expect(capturedHeaders?.["x-goog-api-key"]).toBe("test-key");
	});

	it("does not add x-opencode-session header when provider is google (not opencode-go)", async () => {
		let capturedHeaders: Record<string, string> | undefined;

		using _hook = hookFetch((input, init) => {
			if (typeof input === "string") {
				capturedHeaders = init?.headers as Record<string, string>;
			}
			return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		const sessionId = "test-session-123";
		await streamGoogle(googleDirectModel, context, {
			apiKey: "test-key",
			providerSessionId: sessionId,
		}).result();

		expect(capturedHeaders).toBeDefined();
		expect(capturedHeaders?.["x-opencode-session"]).toBeUndefined();
		expect(capturedHeaders?.["x-goog-api-key"]).toBe("test-key");
	});

	it("does not add x-opencode-session header when providerSessionId is not provided", async () => {
		let capturedHeaders: Record<string, string> | undefined;

		using _hook = hookFetch((input, init) => {
			if (typeof input === "string") {
				capturedHeaders = init?.headers as Record<string, string>;
			}
			return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		await streamGoogle(openCodeGoModel, context, {
			apiKey: "test-key",
		}).result();

		expect(capturedHeaders).toBeDefined();
		expect(capturedHeaders?.["x-opencode-session"]).toBeUndefined();
		expect(capturedHeaders?.["x-goog-api-key"]).toBe("test-key");
	});

	it("does not add x-opencode-session header when baseUrl is not an OpenCode Go endpoint", async () => {
		let capturedHeaders: Record<string, string> | undefined;

		using _hook = hookFetch((input, init) => {
			if (typeof input === "string") {
				capturedHeaders = init?.headers as Record<string, string>;
			}
			return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
		});

		const modelWithCustomBase: Model<"google-generative-ai"> = {
			...openCodeGoModel,
			baseUrl: "https://example.com/custom",
		};

		const sessionId = "test-session-123";
		await streamGoogle(modelWithCustomBase, context, {
			apiKey: "test-key",
			providerSessionId: sessionId,
		}).result();

		expect(capturedHeaders).toBeDefined();
		expect(capturedHeaders?.["x-opencode-session"]).toBeUndefined();
	});
});
