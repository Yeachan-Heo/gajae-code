import { afterAll, describe, expect, it } from "bun:test";
import type { Api, Model } from "@gajae-code/ai";
import { isOpenAIHostedImageModel } from "@gajae-code/coding-agent/tools/image-gen";

const originalOpenAIBaseUrl = Bun.env.OPENAI_BASE_URL;
delete Bun.env.OPENAI_BASE_URL;

afterAll(() => {
	if (originalOpenAIBaseUrl === undefined) delete Bun.env.OPENAI_BASE_URL;
	else Bun.env.OPENAI_BASE_URL = originalOpenAIBaseUrl;
});

function model<TApi extends Api>(
	overrides: Partial<Model<TApi>> & Pick<Model<TApi>, "id" | "api" | "provider">,
): Model<TApi> {
	return {
		name: overrides.id,
		baseUrl: "https://proxy.example/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
		...overrides,
	} as Model<TApi>;
}

describe("isOpenAIHostedImageModel", () => {
	it("accepts first-party OpenAI GPT/o3 Responses models (unchanged)", () => {
		expect(
			isOpenAIHostedImageModel(
				model({
					id: "gpt-5.5",
					api: "openai-responses",
					provider: "openai",
					baseUrl: "https://api.openai.com/v1",
				}),
			),
		).toBe(true);
		expect(
			isOpenAIHostedImageModel(model({ id: "o3", api: "openai-responses", provider: "openai", baseUrl: "" })),
		).toBe(true);
		expect(
			isOpenAIHostedImageModel(
				model({
					id: "o3",
					api: "openai-codex-responses",
					provider: "openai-codex",
					baseUrl: "https://chatgpt.com/backend-api",
				}),
			),
		).toBe(true);
		expect(
			isOpenAIHostedImageModel(
				model({
					id: "gpt-5.5",
					api: "openai-codex-responses",
					provider: "openai-codex",
					baseUrl: "https://chatgpt.com/backend-api/codex",
				}),
			),
		).toBe(true);
		expect(
			isOpenAIHostedImageModel(
				model({
					id: "gpt-5.5",
					api: "openai-codex-responses",
					provider: "openai-codex",
					baseUrl: "https://chatgpt.com/backend-api/codex/responses",
				}),
			),
		).toBe(true);
	});

	it("rejects the first-party heuristic when OPENAI_BASE_URL diverts requests to a proxy", () => {
		Bun.env.OPENAI_BASE_URL = "https://proxy.example/v1";
		try {
			expect(
				isOpenAIHostedImageModel(
					model({ id: "gpt-5.5", api: "openai-responses", provider: "openai", baseUrl: "" }),
				),
			).toBe(false);
			expect(
				isOpenAIHostedImageModel(
					model({
						id: "gpt-5.5",
						api: "openai-responses",
						provider: "openai",
						baseUrl: "",
						output: ["text", "image"],
					}),
				),
			).toBe(true);
		} finally {
			delete Bun.env.OPENAI_BASE_URL;
		}
	});

	it("accepts any provider whose Responses model declares image output", () => {
		expect(
			isOpenAIHostedImageModel(
				model({ id: "gpt-5.5", api: "openai-responses", provider: "layofflabs", output: ["text", "image"] }),
			),
		).toBe(true);
	});

	it("rejects a custom Responses model that does not declare image output", () => {
		expect(isOpenAIHostedImageModel(model({ id: "gpt-5.5", api: "openai-responses", provider: "layofflabs" }))).toBe(
			false,
		);
	});

	it("rejects GPT/o3 model IDs through an overridden OpenAI-compatible endpoint without declared image output", () => {
		expect(isOpenAIHostedImageModel(model({ id: "gpt-5.5", api: "openai-responses", provider: "openai" }))).toBe(
			false,
		);
		expect(
			isOpenAIHostedImageModel(
				model({
					id: "gpt-5.5",
					api: "openai-codex-responses",
					provider: "openai-codex",
					baseUrl: "https://gateway.example/v1",
				}),
			),
		).toBe(false);
	});

	it("accepts an overridden OpenAI-compatible endpoint when the model declares image output", () => {
		expect(
			isOpenAIHostedImageModel(
				model({
					id: "gpt-5.5",
					api: "openai-responses",
					provider: "openai",
					baseUrl: "https://gateway.example/v1",
					output: ["text", "image"],
				}),
			),
		).toBe(true);
	});

	it("rejects image output declared over a non-Responses API", () => {
		expect(
			isOpenAIHostedImageModel(
				model({ id: "gpt-image-2", api: "openai-completions", provider: "layofflabs", output: ["text", "image"] }),
			),
		).toBe(false);
	});

	it("rejects a non-GPT first-party model without declared image output", () => {
		expect(
			isOpenAIHostedImageModel(
				model({
					id: "text-embedding-3",
					api: "openai-responses",
					provider: "openai",
					baseUrl: "https://api.openai.com/v1",
				}),
			),
		).toBe(false);
	});

	it("rejects undefined", () => {
		expect(isOpenAIHostedImageModel(undefined)).toBe(false);
	});
});
