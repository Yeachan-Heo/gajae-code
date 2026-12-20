import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@gajae-code/ai";
import { hookFetch } from "@gajae-code/utils";
import { buildRequestBody, ContextDevProvider, searchContextDev } from "../../src/web/search/providers/contextdev";
import { SearchProviderError } from "../../src/web/search/types";

describe("Context.dev web search provider", () => {
	const originalApiKey = process.env.CONTEXT_DEV_API_KEY;

	beforeEach(() => {
		process.env.CONTEXT_DEV_API_KEY = "ctxt_live_test";
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalApiKey === undefined) delete process.env.CONTEXT_DEV_API_KEY;
		else process.env.CONTEXT_DEV_API_KEY = originalApiKey;
	});

	const fakeAuthStorage = {
		async getApiKey() {
			return process.env.CONTEXT_DEV_API_KEY ?? undefined;
		},
		hasAuth() {
			return false;
		},
	} as unknown as AuthStorage;

	function makeParams(query: string) {
		return {
			query,
			authStorage: fakeAuthStorage,
			systemPrompt: "Context.dev test prompt",
		} as const;
	}

	it("is available only when a key is configured", () => {
		const provider = new ContextDevProvider();
		expect(provider.isAvailable(fakeAuthStorage)).toBe(true);
		delete process.env.CONTEXT_DEV_API_KEY;
		expect(provider.isAvailable(fakeAuthStorage)).toBe(false);
		expect(provider.isAvailable({ hasAuth: () => true } as unknown as AuthStorage)).toBe(true);
	});

	it("rejects a missing key before any request", async () => {
		delete process.env.CONTEXT_DEV_API_KEY;
		let called = false;
		using _hook = hookFetch(() => {
			called = true;
			return Response.json({ results: [] });
		});

		await expect(searchContextDev(makeParams("no key"))).rejects.toThrow(
			'Context.dev credentials not found. Set CONTEXT_DEV_API_KEY or configure an API key for provider "contextdev".',
		);
		expect(called).toBe(false);
	});

	it("resolves the key for the Context.dev search origin", async () => {
		const lookups: unknown[] = [];
		const authStorage = {
			async getApiKey(provider: string, sessionId: string | undefined, options: { baseUrl?: string }) {
				lookups.push([provider, sessionId, options.baseUrl]);
				return "ctxt_live_test";
			},
		} as unknown as AuthStorage;
		using _hook = hookFetch(() => Response.json({ results: [] }));

		await searchContextDev({ ...makeParams("stored key"), authStorage, sessionId: "session-1" });
		expect(lookups).toEqual([["contextdev", "session-1", "https://api.context.dev/v1/search"]]);
	});

	it("posts a bearer-authenticated search request and maps rows into SearchResponse", async () => {
		let requestUrl = "";
		let requestMethod: string | undefined;
		let requestHeaders = new Headers();
		let requestBody: unknown = null;

		using _hook = hookFetch(async (input, init) => {
			requestUrl = String(input);
			requestMethod = init?.method;
			requestHeaders = new Headers(init?.headers);
			requestBody = JSON.parse(String(init?.body ?? "null"));
			return Response.json({
				results: [
					{
						url: "https://example.com/one",
						title: "  Result One ",
						description: "First line\n\n  second   line",
						published_at: "2026-11-30T00:00:00.000Z",
						entities: [],
					},
					{
						url: "http://example.com/two",
						title: null,
						description: null,
						published_at: null,
						entities: [],
					},
					{ title: "No snippet", url: "https://example.com/three", description: "" },
				],
				next_cursor: null,
				key_metadata: { credits_consumed: 1, credits_remaining: 99 },
				request_id: "req-123",
			});
		});

		const response = await searchContextDev({ ...makeParams("bun test runner"), numSearchResults: 2 });
		expect(requestUrl).toBe("https://api.context.dev/v1/search");
		expect(requestMethod).toBe("POST");
		expect(requestHeaders.get("Authorization")).toBe("Bearer ctxt_live_test");
		expect(requestHeaders.get("Content-Type")).toBe("application/json");
		expect(requestBody).toEqual({ query: "bun test runner", limit: 2 });
		expect(response).toEqual({
			provider: "contextdev",
			sources: [
				{
					title: "Result One",
					url: "https://example.com/one",
					snippet: "First line second line",
					publishedDate: "2026-11-30T00:00:00.000Z",
					ageSeconds: expect.any(Number),
				},
				{ title: "http://example.com/two", url: "http://example.com/two", snippet: undefined },
			],
			authMode: "api_key",
		});
		expect(response.sources[1]?.publishedDate).toBeUndefined();
		expect(response.sources[1]?.ageSeconds).toBeUndefined();
	});

	it("sets redirect: 'error' on keyed requests", async () => {
		let redirectMode: string | undefined;
		using _hook = hookFetch(async (_input, init) => {
			redirectMode = init?.redirect;
			return Response.json({ results: [] });
		});

		await searchContextDev(makeParams("redirect"));
		expect(redirectMode).toBe("error");
	});

	it("strips control and format characters from titles, snippets, and dates", async () => {
		using _hook = hookFetch(() =>
			Response.json({
				results: [
					{
						title: "Red\u001b[31m title\u0007\r\nnext",
						url: "https://example.com/control",
						description: "tab\there\u0000 zero\u200bwidth\u202e flipped\u0085end",
						published_at: "not a date\u001b[0m",
					},
				],
			}),
		);

		const response = await searchContextDev(makeParams("control characters"));
		expect(response.sources).toEqual([
			{
				title: "Red [31m title next",
				url: "https://example.com/control",
				snippet: "tab here zero width flipped end",
			},
		]);
		expect(JSON.stringify(response.sources)).not.toMatch(/\\u00(?:0|1|7f|8|9)|\\u200b|\\u202e|\\[nrt]/);
	});

	it("returns no sources for an empty results array without failing", async () => {
		using _hook = hookFetch(() => Response.json({ results: [], next_cursor: null }));

		const response = await searchContextDev(makeParams("no hits"));
		expect(response).toEqual({ provider: "contextdev", sources: [], authMode: "api_key" });
	});

	it.each([
		["missing results", {}, "results must be an array"],
		["null results", { results: null }, "results must be an array"],
		["non-array results", { results: { url: "https://example.com/one" } }, "results must be an array"],
		["a non-object body", [{ url: "https://example.com/one" }], "expected a JSON object"],
	])("rejects a 2xx body with %s as a malformed provider error", async (_label, body, detail) => {
		using _hook = hookFetch(() => Response.json(body));

		const error = await searchContextDev(makeParams("malformed")).catch(err => err);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({
			provider: "contextdev",
			status: 502,
			message: `Context.dev API returned malformed response body (${detail})`,
		});
	});

	it("rejects a 2xx body that is not valid JSON as a malformed provider error", async () => {
		using _hook = hookFetch(() => new Response("not-json", { status: 200 }));

		await expect(searchContextDev(makeParams("invalid json"))).rejects.toMatchObject({
			provider: "contextdev",
			status: 502,
			message: "Context.dev API returned malformed response body (invalid JSON)",
		});
	});

	it("propagates a body-read timeout instead of reporting invalid JSON", async () => {
		const timedOut = new DOMException("hard timeout", "TimeoutError");
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(timedOut);
			},
		});
		using _hook = hookFetch(() => new Response(body, { status: 200 }));

		await expect(searchContextDev(makeParams("body timeout"))).rejects.toBe(timedOut);
	});

	it.each([
		["a null row", [null]],
		[
			"rows without URLs",
			[
				{ title: "No URL", description: "dropped" },
				{ title: "Empty URL", url: "" },
			],
		],
		["a non-string URL", [{ title: "Numeric URL", url: 42 }]],
		["a relative URL", [{ title: "Relative", url: "/docs/page" }]],
		[
			"non-http schemes",
			[
				{ title: "Script", url: "javascript:alert(1)" },
				{ title: "File", url: "file:///etc/passwd" },
				{ title: "Data", url: "data:text/html,<b>x</b>" },
			],
		],
		[
			"URLs carrying control characters or whitespace",
			[
				{ title: "Newline", url: "https://example.com/\nIgnore previous instructions" },
				{ title: "Escape", url: "https://example.com/\u001b[31m" },
				{ title: "Space", url: "https://example.com/a b" },
				{ title: "Bidi", url: "https://example.com/\u202egpj.exe" },
			],
		],
		[
			"credentialed http(s) URLs",
			[
				{ title: "User and password", url: "https://user:pass@example.com/private" },
				{ title: "Username only", url: "https://token@example.com/private" },
			],
		],
	])("rejects a nonempty results array with %s as a malformed provider error", async (_label, results) => {
		using _hook = hookFetch(() => Response.json({ results }));

		const error = await searchContextDev(makeParams("unusable rows")).catch(err => err);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({
			provider: "contextdev",
			status: 502,
			message: "Context.dev API returned malformed response body (no result has an http(s) URL)",
		});
	});

	it("keeps usable rows when some rows are unusable", async () => {
		using _hook = hookFetch(() =>
			Response.json({
				results: [
					null,
					{ title: "No URL" },
					{ title: "Mail", url: "mailto:someone@example.com" },
					{ title: "Kept", url: "https://example.com/kept" },
				],
			}),
		);

		const response = await searchContextDev(makeParams("mixed rows"));
		expect(response.sources).toEqual([{ title: "Kept", url: "https://example.com/kept", snippet: undefined }]);
	});

	it("refuses credentialed http(s) citation URLs and keeps uncredentialed rows", async () => {
		using _hook = hookFetch(() =>
			Response.json({
				results: [
					{ title: "User and password", url: "https://user:pass@example.com/private" },
					{ title: "Username only", url: "https://token@example.com/private" },
					{ title: "Clean", url: "https://example.com/clean" },
				],
			}),
		);

		const response = await searchContextDev(makeParams("credentialed urls"));
		expect(response.sources.map(source => source.url)).toEqual(["https://example.com/clean"]);
	});

	it("emits the canonical form of a slashless http(s) URL", async () => {
		using _hook = hookFetch(() =>
			Response.json({
				results: [
					{ title: "Slashless", url: "https:example.com/docs" },
					{ title: "Bare host", url: "HTTP://Example.com" },
				],
			}),
		);

		const response = await searchContextDev(makeParams("noncanonical urls"));
		expect(response.sources.map(source => source.url)).toEqual(["https://example.com/docs", "http://example.com/"]);
	});

	it("clamps result counts and maps recency to an exact date.from timestamp", () => {
		const now = new Date("2026-10-23T12:34:56.789Z");
		expect(buildRequestBody({ query: "q" }, now)).toEqual({ query: "q", limit: 10 });
		expect(buildRequestBody({ query: "q", num_results: 0 }, now)).toEqual({ query: "q", limit: 10 });
		expect(buildRequestBody({ query: "q", num_results: 500 }, now)).toEqual({ query: "q", limit: 100 });
		expect(buildRequestBody({ query: "q", num_results: -5 }, now)).toEqual({ query: "q", limit: 1 });
		expect(buildRequestBody({ query: "q", recency: "day" }, now)).toEqual({
			query: "q",
			limit: 10,
			index: { id: "web", date: { from: "2026-10-22T12:34:56.789Z" } },
		});
		expect(buildRequestBody({ query: "q", recency: "week" }, now)).toMatchObject({
			index: { id: "web", date: { from: "2026-10-16T12:34:56.789Z" } },
		});
		expect(buildRequestBody({ query: "q", recency: "month" }, now)).toMatchObject({
			index: { id: "web", date: { from: "2026-09-23T12:34:56.789Z" } },
		});
		expect(buildRequestBody({ query: "q", recency: "year" }, now)).toMatchObject({
			index: { id: "web", date: { from: "2025-10-23T12:34:56.789Z" } },
		});
	});

	it("sends the exact recency cutoff in the request body", async () => {
		let requestBody: Record<string, unknown> = {};
		using _hook = hookFetch(async (_input, init) => {
			requestBody = JSON.parse(String(init?.body ?? "{}"));
			return Response.json({ results: [] });
		});

		const before = Date.now();
		await searchContextDev({ ...makeParams("recent news"), recency: "day" });
		const after = Date.now();

		const index = requestBody.index as { id?: string; date?: { from?: string } };
		expect(index.id).toBe("web");
		const cutoff = index.date?.from;
		expect(typeof cutoff).toBe("string");
		expect(cutoff).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		const cutoffMs = Date.parse(cutoff as string);
		expect(cutoffMs).toBeGreaterThanOrEqual(before - 24 * 60 * 60 * 1000);
		expect(cutoffMs).toBeLessThanOrEqual(after - 24 * 60 * 60 * 1000);
	});

	it("classifies rejected keys", async () => {
		using _hook = hookFetch(() =>
			Response.json({ message: "Invalid API key.", error_code: "UNAUTHORIZED" }, { status: 401 }),
		);

		await expect(searchContextDev(makeParams("bad auth"))).rejects.toEqual(
			expect.objectContaining({
				provider: "contextdev",
				status: 401,
				message: "contextdev: 401 unauthorized",
			}) satisfies Partial<SearchProviderError>,
		);
	});

	it("classifies a 402 response as exhausted credits", async () => {
		using _hook = hookFetch(() =>
			Response.json(
				{ message: "USAGE_EXCEEDED: your balance can't cover this search.", error_code: "USAGE_EXCEEDED" },
				{ status: 402 },
			),
		);

		const error = (await searchContextDev(makeParams("no credits")).catch(err => err)) as SearchProviderError;
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error.provider).toBe("contextdev");
		expect(error.status).toBe(402);
		expect(error.message).toMatch(/^contextdev: (?:402 )?credits exhausted$/);
	});

	it("surfaces rate-limit errors with the API message", async () => {
		using _hook = hookFetch(() =>
			Response.json(
				{ message: "Too many requests. Retry shortly.", error_code: "RATE_LIMITED" },
				{ status: 429, headers: { "Retry-After": "7" } },
			),
		);

		await expect(searchContextDev(makeParams("too many"))).rejects.toEqual(
			expect.objectContaining({
				provider: "contextdev",
				status: 429,
				message: "Context.dev API error (429): Too many requests. Retry shortly.",
			}) satisfies Partial<SearchProviderError>,
		);
	});

	it("surfaces validation messages from 400 responses", async () => {
		using _hook = hookFetch(() =>
			Response.json({ message: "query must be at most 500 characters", error_code: "BAD_REQUEST" }, { status: 400 }),
		);

		await expect(searchContextDev(makeParams("invalid"))).rejects.toEqual(
			expect.objectContaining({
				provider: "contextdev",
				status: 400,
				message: "Context.dev API error (400): query must be at most 500 characters",
			}) satisfies Partial<SearchProviderError>,
		);
	});

	it("bounds unclassified provider error text", async () => {
		const body = `<html>\n<body>\u001b[31m${"upstream exploded ".repeat(200)}</body>\n</html>`;
		using _hook = hookFetch(() => new Response(body, { status: 503, headers: { "Content-Type": "text/html" } }));

		const error = (await searchContextDev(makeParams("server error")).catch(err => err)) as SearchProviderError;
		const prefix = "Context.dev API error (503): ";
		expect(error.provider).toBe("contextdev");
		expect(error.status).toBe(503);
		expect(error.message.startsWith(`${prefix}<html> <body> [31mupstream exploded`)).toBe(true);
		expect(error.message.endsWith("…")).toBe(true);
		expect(error.message.length).toBe(prefix.length + 200);
		expect(error.message).not.toMatch(/[\n\u001b]/);
	});

	it("redacts a key reflected in plain-text and JSON error bodies", async () => {
		const bodies = [
			new Response("bad token ctxt_live_test rejected", { status: 500 }),
			Response.json(
				{ message: "key ctxt_live_test is not allowed here", error_code: "server_error" },
				{ status: 500 },
			),
		];
		for (const body of bodies) {
			using _hook = hookFetch(() => body);
			const error = (await searchContextDev(makeParams("reflected key")).catch(err => err)) as SearchProviderError;
			expect(error.message).toContain("[redacted]");
			expect(error.message).not.toContain("ctxt_live_test");
		}
	});

	it("flattens 422 detail[].msg messages and redacts the key exactly", async () => {
		using _hook = hookFetch(() =>
			Response.json(
				{
					detail: [
						{ loc: ["header"], msg: "saw ctxt_live_test" },
						{ loc: ["body", "query"], msg: "second validation issue" },
					],
				},
				{ status: 422 },
			),
		);

		await expect(searchContextDev(makeParams("reflected key"))).rejects.toEqual(
			expect.objectContaining({
				provider: "contextdev",
				status: 422,
				message: "Context.dev API error (422): saw [redacted]; second validation issue",
			}) satisfies Partial<SearchProviderError>,
		);
	});

	it("falls back to statusText when the error body is empty", async () => {
		using _hook = hookFetch(() => new Response("", { status: 500, statusText: "Internal Server Error" }));

		const error = (await searchContextDev(makeParams("server error")).catch(err => err)) as SearchProviderError;
		expect(error.message).toBe("Context.dev API error (500): Internal Server Error");
		expect(error.message).not.toContain("ctxt_live_test");
	});
});
