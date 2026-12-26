import { describe, expect, it } from "bun:test";
import { hookFetch } from "@gajae-code/utils";
import type { AuthStorage } from "../../../src/session/auth-storage";
import { AnthropicProvider } from "../../../src/web/search/providers/anthropic";
import { OpenAICompatibleSearchProvider } from "../../../src/web/search/providers/openai-compatible";
import { extractTextSources } from "../../../src/web/search/providers/text-citations";
import type { ActiveSearchModelContext } from "../../../src/web/search/types";

function keyAuth(keys: Record<string, string> = {}): AuthStorage {
	return {
		hasAuth: (p: string) => Boolean(keys[p]),
		hasOAuth: () => false,
		getOAuthAccess: () => undefined,
		getApiKey: (p: string) => keys[p],
		getSessionCredentialType: () => "api-key",
	} as unknown as AuthStorage;
}

const openaiCtx = (api: "openai-responses" | "openai-completions"): ActiveSearchModelContext => ({
	provider: "proxy",
	modelId: "gpt-5.5",
	api,
	baseUrl: "https://proxy.example/v1",
});

async function ocSearch(json: unknown, api: "openai-responses" | "openai-completions" = "openai-responses") {
	using _hook = hookFetch(async input => {
		// Chat-wire contexts exercise the real responses-first control flow: the
		// mock proxy has no /responses (404), so the adapter falls back to
		// /chat/completions and parses the supplied chat-shaped payload.
		if (api === "openai-completions" && String(input).endsWith("/responses")) {
			return new Response("not found", { status: 404 });
		}
		return Response.json(json);
	});
	return await new OpenAICompatibleSearchProvider().search({
		query: "latest stable Bun version",
		systemPrompt: "Search the web and cite sources.",
		limit: 5,
		authStorage: keyAuth({ proxy: "sk-proxy" }),
		activeModelContext: openaiCtx(api),
	} as any);
}

describe("OpenAI-compatible inline citation harvest (responses)", () => {
	it("harvests inline sources when a web_search_call ran but annotations are absent", async () => {
		const r = await ocSearch({
			id: "resp_1",
			output: [
				{ type: "web_search_call", status: "completed", action: { type: "search", query: "bun" } },
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "Latest stable Bun is v1.3.14. ([github.com](https://github.com/oven-sh/bun/releases))",
						},
					],
				},
			],
		});
		expect(r.provider).toBe("openai-compatible");
		expect(r.sources.map(s => s.url)).toEqual(["https://github.com/oven-sh/bun/releases"]);
	});

	it("treats tool_usage.web_search.num_requests as proof of search", async () => {
		const r = await ocSearch({
			id: "resp_2",
			tool_usage: { web_search: { num_requests: 2 } },
			output: [{ type: "message", content: [{ type: "output_text", text: "See https://bun.com/ for details." }] }],
		});
		expect(r.sources.map(s => s.url)).toEqual(["https://bun.com/"]);
	});

	it("returns the grounded answer with empty sources when a search ran but no URLs are present", async () => {
		const r = await ocSearch({
			id: "resp_3",
			output: [
				{ type: "web_search_call", status: "completed", action: { type: "search" } },
				{ type: "message", content: [{ type: "output_text", text: "Bun v1.3.14 is the latest stable release." }] },
			],
		});
		expect(r.sources).toEqual([]);
		expect(r.answer).toContain("1.3.14");
	});

	it("still fails closed (424) for a non-search answer that merely mentions a URL", async () => {
		await expect(
			ocSearch({ id: "resp_4", output_text: "I think it's around https://bun.com somewhere." }),
		).rejects.toMatchObject({ provider: "openai-compatible", status: 424 });
	});

	it("returns a searched response with empty sources when the answer has only non-http tokens", async () => {
		const r = await ocSearch({
			id: "resp_non_http",
			output: [
				{ type: "web_search_call", status: "completed", action: { type: "search", query: "bun releases" } },
				{ type: "message", content: [{ type: "output_text", text: "Latest release is listed at bun:releases." }] },
			],
		});
		expect(r.answer).toContain("bun:releases");
		expect(r.sources).toEqual([]);
	});

	it("treats tool_usage.web_search.num_requests === 0 as not searched", async () => {
		await expect(
			ocSearch({
				id: "resp_zero_requests",
				tool_usage: { web_search: { num_requests: 0 } },
				output: [
					{ type: "message", content: [{ type: "output_text", text: "See https://bun.com/ for details." }] },
				],
			}),
		).rejects.toMatchObject({ provider: "openai-compatible", status: 424 });
	});
});

describe("OpenAI-compatible inline citation harvest (chat completions)", () => {
	it("fails closed for inline links in a chat answer with no search signal (anti-masking)", async () => {
		// A chat endpoint that ignored web search returns prose URLs with no
		// web_search_call / tool_usage; those guessed URLs must NOT be harvested.
		await expect(
			ocSearch(
				{
					id: "chat_1",
					choices: [
						{
							message: {
								content: "Latest stable Bun is v1.3.14. ([releases](https://github.com/oven-sh/bun/releases))",
							},
						},
					],
				},
				"openai-completions",
			),
		).rejects.toMatchObject({ provider: "openai-compatible", status: 424 });
	});

	it("fails closed (424) for a chat-completions answer with no citations", async () => {
		await expect(
			ocSearch(
				{ id: "chat_2", choices: [{ message: { content: "Bun is a JavaScript runtime." } }] },
				"openai-completions",
			),
		).rejects.toMatchObject({ provider: "openai-compatible", status: 424 });
	});

	it("uses structured url_citation annotations when present", async () => {
		const r = await ocSearch(
			{
				id: "chat_3",
				choices: [
					{
						message: {
							content: "Bun v1.3.14.",
							annotations: [{ type: "url_citation", url_citation: { url: "https://bun.com/", title: "Bun" } }],
						},
					},
				],
			},
			"openai-completions",
		);
		expect(r.sources.map(s => s.url)).toEqual(["https://bun.com/"]);
	});
});

describe("Anthropic inline citation harvest + fail-closed", () => {
	const ctx: ActiveSearchModelContext = {
		provider: "proxy",
		modelId: "claude-sonnet-4",
		api: "anthropic-messages",
		baseUrl: "https://proxy.example",
	};
	const run = async (json: unknown) => {
		using _hook = hookFetch(async () => Response.json(json));
		return await new AnthropicProvider().search({
			query: "latest stable Bun version",
			systemPrompt: "Search the web and cite sources.",
			limit: 5,
			authStorage: keyAuth({ proxy: "sk-proxy" }),
			activeModelContext: ctx,
		} as any);
	};

	it("harvests inline sources when a search ran but only inline links were emitted", async () => {
		const r = await run({
			id: "msg_1",
			model: "claude-sonnet-4",
			usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 1 } },
			content: [
				{ type: "server_tool_use", name: "web_search", input: { query: "bun" } },
				{
					type: "text",
					text: "Latest stable Bun is v1.3.14. See [releases](https://github.com/oven-sh/bun/releases).",
				},
			],
		});
		expect(r.provider).toBe("anthropic");
		expect(r.sources.map(s => s.url)).toEqual(["https://github.com/oven-sh/bun/releases"]);
	});

	it("keeps structured web_search_result sources when present", async () => {
		const r = await run({
			id: "msg_2",
			model: "claude-sonnet-4",
			usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 1 } },
			content: [
				{
					type: "web_search_tool_result",
					content: [{ type: "web_search_result", title: "Bun", url: "https://bun.com/" }],
				},
				{ type: "text", text: "Bun v1.3.14." },
			],
		});
		expect(r.sources.map(s => s.url)).toEqual(["https://bun.com/"]);
	});

	it("fails closed (424) when Claude answered without running a web search", async () => {
		await expect(
			run({
				id: "msg_3",
				model: "claude-sonnet-4",
				usage: { input_tokens: 1, output_tokens: 1 },
				content: [{ type: "text", text: "Bun is a fast JavaScript runtime (mentions https://bun.com)." }],
			}),
		).rejects.toMatchObject({ provider: "anthropic", status: 424 });
	});

	it("fails closed for a web_search_tool_result_error block with no results or citations", async () => {
		await expect(
			run({
				id: "msg_search_error",
				model: "claude-sonnet-4",
				usage: { input_tokens: 1, output_tokens: 1 },
				content: [
					{
						type: "web_search_tool_result",
						content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
					},
					{ type: "text", text: "I could not retrieve current release sources." },
				],
			}),
		).rejects.toMatchObject({ provider: "anthropic", status: 424 });
	});
});

describe("text source extraction", () => {
	it("normalizes valid URLs and drops malformed or non-http URL-like garbage", () => {
		expect(
			extractTextSources(
				"Bad: [ftp](ftp://example.com), [broken](https://), https://exa mple.com, javascript:alert(1), http://[::1. Good: [release](https://bun.com/releases).",
			)
				.map(source => source.url)
				.sort(),
		).toEqual(["https://bun.com/releases", "https://exa/"]);
	});
});
