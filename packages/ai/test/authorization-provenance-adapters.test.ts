import { afterEach, describe, expect, it } from "bun:test";
import { streamKiroCodeWhisperer } from "../src/providers/kiro-codewhisperer";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { streamOpenAIResponses } from "../src/providers/openai-responses";
import type { Context, Model } from "../src/types";
import { isRejectedAccessTokenFailure, transportFailureFacts } from "../src/utils/fallback-transport";

const originalFetch = global.fetch;

afterEach(() => {
	global.fetch = originalFetch;
});

const testContext: Context = {
	messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
};

const completionsModel: Model<"openai-completions"> = {
	id: "test-completions",
	name: "Test Completions",
	api: "openai-completions",
	provider: "xai",
	baseUrl: "https://api.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

const responsesModel: Model<"openai-responses"> = {
	id: "test-responses",
	name: "Test Responses",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

const kiroModel: Model<"kiro-codewhisperer-stream"> = {
	id: "auto",
	name: "Kiro Auto",
	api: "kiro-codewhisperer-stream",
	provider: "kiro",
	baseUrl: "https://q.us-east-1.amazonaws.com/",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

function unauthorizedResponse(): Response {
	return new Response(JSON.stringify({ error: { message: "Unauthorized", type: "authentication_error" } }), {
		status: 401,
		headers: { "Content-Type": "application/json" },
	});
}

function persisted(facts: unknown): unknown {
	return transportFailureFacts(JSON.parse(JSON.stringify(facts)));
}

describe("Authorization provenance for OpenAI-compatible transports", () => {
	it.each([
		"model",
		"request",
		"restored",
	] as const)("attributes an OpenAI Completions 401 to the effective Authorization (%s)", async override => {
		const sent: string[] = [];
		const effectiveModel =
			override === "model"
				? { ...completionsModel, headers: { Authorization: "Bearer caller" } }
				: override === "restored"
					? { ...completionsModel, headers: { Authorization: "Bearer caller" } }
					: completionsModel;
		const message = await streamOpenAICompletions(effectiveModel, testContext, {
			apiKey: "oauth-token",
			requestMaxRetries: 0,
			headers:
				override === "request"
					? { AUTHORIZATION: "Bearer caller" }
					: override === "restored"
						? { Authorization: "Bearer oauth-token" }
						: undefined,
			fetch: async (_url, init) => {
				sent.push(new Headers(init?.headers).get("authorization") ?? "");
				return unauthorizedResponse();
			},
		}).result();
		expect(sent).toEqual([override === "restored" ? "Bearer oauth-token" : "Bearer caller"]);
		const displaced = override !== "restored";
		expect(message.transportFailure?.authCredentialDisplaced).toBe(displaced ? true : undefined);
		expect(isRejectedAccessTokenFailure(message.transportFailure)).toBe(!displaced);
		expect(isRejectedAccessTokenFailure(persisted(message.transportFailure))).toBe(!displaced);
	});

	it.each([
		"model",
		"request",
		"restored",
	] as const)("attributes an OpenAI Responses 401 to the effective Authorization (%s)", async override => {
		const sent: string[] = [];
		const effectiveModel =
			override === "model"
				? { ...responsesModel, headers: { Authorization: "Bearer caller" } }
				: override === "restored"
					? { ...responsesModel, headers: { Authorization: "Bearer caller" } }
					: responsesModel;
		const message = await streamOpenAIResponses(effectiveModel, testContext, {
			apiKey: "oauth-token",
			requestMaxRetries: 0,
			headers:
				override === "request"
					? { AUTHORIZATION: "Bearer caller" }
					: override === "restored"
						? { Authorization: "Bearer oauth-token" }
						: undefined,
			fetch: async (_url, init) => {
				sent.push(new Headers(init?.headers).get("authorization") ?? "");
				return unauthorizedResponse();
			},
		}).result();
		expect(sent).toEqual([override === "restored" ? "Bearer oauth-token" : "Bearer caller"]);
		const displaced = override !== "restored";
		expect(message.transportFailure?.authCredentialDisplaced).toBe(displaced ? true : undefined);
		expect(isRejectedAccessTokenFailure(message.transportFailure)).toBe(!displaced);
		expect(isRejectedAccessTokenFailure(persisted(message.transportFailure))).toBe(!displaced);
	});
});

describe("Authorization provenance for Kiro", () => {
	it("marks a caller Authorization override as credential-displaced", async () => {
		const sent: string[] = [];
		const message = await streamKiroCodeWhisperer(kiroModel, testContext, {
			apiKey: "oauth-token",
			headers: { AUTHORIZATION: "Bearer caller" },
			fetch: async (_url, init) => {
				sent.push(new Headers(init?.headers).get("authorization") ?? "");
				return unauthorizedResponse();
			},
		}).result();
		expect(sent).toEqual(["Bearer caller"]);
		expect(message.errorStatus).toBe(401);
		expect(message.transportFailure?.authCredentialDisplaced).toBe(true);
		expect(isRejectedAccessTokenFailure(message.transportFailure)).toBe(false);
		expect(isRejectedAccessTokenFailure(persisted(message.transportFailure))).toBe(false);
	});

	it("keeps the selected bearer credential attributable without an override", async () => {
		const sent: string[] = [];
		const message = await streamKiroCodeWhisperer(kiroModel, testContext, {
			apiKey: "oauth-token",
			fetch: async (_url, init) => {
				sent.push(new Headers(init?.headers).get("authorization") ?? "");
				return unauthorizedResponse();
			},
		}).result();
		expect(sent).toEqual(["Bearer oauth-token"]);
		expect(message.errorStatus).toBe(401);
		expect(message.transportFailure?.authCredentialDisplaced).toBeUndefined();
		expect(isRejectedAccessTokenFailure(message.transportFailure)).toBe(true);
		expect(isRejectedAccessTokenFailure(persisted(message.transportFailure))).toBe(true);
	});
});
