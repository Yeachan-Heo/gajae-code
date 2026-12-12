import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@gajae-code/ai";
import { hookFetch } from "@gajae-code/utils";
import { buildRequestUrl, SpecStreamProvider, searchSpecStream } from "../../src/web/search/providers/specstream";
import { SearchProviderError } from "../../src/web/search/types";

describe("SpecStream web search provider", () => {
	beforeEach(() => {
		process.env.SPECSTREAM_API_KEY = "test-specstream-key";
	});

	afterEach(() => {
		vi.restoreAllMocks();
		delete process.env.SPECSTREAM_API_KEY;
	});

	const fakeAuthStorage = {
		async getApiKey() {
			return process.env.SPECSTREAM_API_KEY ?? undefined;
		},
		hasAuth() {
			return Boolean(process.env.SPECSTREAM_API_KEY);
		},
	} as unknown as AuthStorage;

	function makeParams(query: string) {
		return {
			query,
			authStorage: fakeAuthStorage,
			systemPrompt: "SpecStream test prompt",
		} as const;
	}

	function errorResponse(status: number, code: string, message: string, headers: Record<string, string> = {}) {
		return new Response(JSON.stringify({ error: { code, message, details: {} } }), {
			status,
			headers: { "Content-Type": "application/json", ...headers },
		});
	}

	it("is available only with credentials", () => {
		expect(new SpecStreamProvider().isAvailable(fakeAuthStorage)).toBe(true);
		delete process.env.SPECSTREAM_API_KEY;
		expect(new SpecStreamProvider().isAvailable(fakeAuthStorage)).toBe(false);
	});

	it("sends a fast GET with a bearer key and maps data.sources into SearchResponse", async () => {
		let requestUrl = "";
		let requestMethod = "";
		let requestHeaders = new Headers();

		using _hook = hookFetch(async (input, init) => {
			requestUrl = String(input);
			requestMethod = init?.method ?? "GET";
			requestHeaders = new Headers(init?.headers);
			return Response.json({
				data: {
					sources: [
						{
							url: "https://example.com/one",
							title: "Result One",
							snippet: "First line\n\n  second   line",
							published: "2026-09-30",
							highlights: ["ignored when a snippet exists"],
						},
						{
							url: "https://example.com/two",
							title: "",
							snippet: "",
							published: null,
							highlights: ["first highlight", "second highlight"],
						},
						{ title: "No URL", snippet: "dropped" },
					],
				},
			});
		});

		const response = await searchSpecStream({ ...makeParams("bun test runner"), numSearchResults: 2 });
		const url = new URL(requestUrl);
		expect(`${url.origin}${url.pathname}`).toBe("https://api.specstream.ai/v1/web-search");
		expect(url.searchParams.get("q")).toBe("bun test runner");
		expect(url.searchParams.get("num")).toBe("2");
		expect(url.searchParams.get("speed")).toBe("fast");
		expect(requestMethod).toBe("GET");
		expect(requestHeaders.get("Authorization")).toBe("Bearer test-specstream-key");
		expect(response).toEqual({
			provider: "specstream",
			sources: [
				{
					title: "Result One",
					url: "https://example.com/one",
					snippet: "First line second line",
					publishedDate: "2026-09-30",
					ageSeconds: expect.any(Number),
				},
				{
					title: "https://example.com/two",
					url: "https://example.com/two",
					snippet: "first highlight second highlight",
					publishedDate: undefined,
					ageSeconds: undefined,
				},
			],
			authMode: "api_key",
		});
	});

	it("reads results inside data, not from a top-level sources array", async () => {
		using _hook = hookFetch(() =>
			Response.json({ sources: [{ url: "https://example.com/top-level", title: "Wrong place" }] }),
		);

		const error = await searchSpecStream(makeParams("top level")).catch(err => err);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({
			provider: "specstream",
			status: 502,
			message: "SpecStream API returned malformed response body (data must be an object)",
		});
	});

	it("cleans display fields before choosing URL and highlight fallbacks", async () => {
		const reset = "\x1b[0m";
		const url = "https://example.com";
		const sources = [
			{ url: reset, title: "No usable URL" },
			{ url, title: `Title${reset}`, snippet: "First\x00\tsecond", published: `2026-09-30${reset}` },
			{ url: `${url}/two${reset}`, title: reset, snippet: reset, highlights: [`One${reset}`, "two"] },
		];
		using _hook = hookFetch(() => Response.json({ data: { sources } }));

		const response = await searchSpecStream(makeParams("display"));
		expect(response.sources).toMatchObject([
			{ url, title: "Title", snippet: "First second", publishedDate: "2026-09-30" },
			{ url: `${url}/two`, title: `${url}/two`, snippet: "One two" },
		]);
	});

	it("classifies truncated JSON in a successful response as malformed", async () => {
		using _hook = hookFetch(() => new Response('{"data":'));
		const error = await searchSpecStream(makeParams("truncated")).catch(err => err);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({ provider: "specstream", status: 502 });
	});

	it("returns no sources for an empty data.sources array without failing", async () => {
		using _hook = hookFetch(() => Response.json({ data: { sources: [] } }));

		const response = await searchSpecStream(makeParams("no hits"));
		expect(response).toEqual({ provider: "specstream", sources: [], authMode: "api_key" });
	});

	it.each([
		["a non-object body", [{ url: "https://example.com/one" }], "expected a JSON object"],
		["null data", { data: null }, "data must be an object"],
		["missing sources", { data: {} }, "data.sources must be an array"],
		["non-array sources", { data: { sources: { url: "https://example.com/one" } } }, "data.sources must be an array"],
		["only rows without a URL", { data: { sources: [null, { title: "No URL" }] } }, "no source has a URL"],
	])("rejects a 2xx body with %s as a malformed provider error", async (_label, body, detail) => {
		using _hook = hookFetch(() => Response.json(body));

		const error = await searchSpecStream(makeParams("malformed")).catch(err => err);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({
			provider: "specstream",
			status: 502,
			message: `SpecStream API returned malformed response body (${detail})`,
		});
	});

	it("clamps the result count to 1..20 with a default of 10", () => {
		const num = (value?: number) =>
			new URL(buildRequestUrl({ query: "q", num_results: value })).searchParams.get("num");
		expect(num()).toBe("10");
		expect(num(0)).toBe("10");
		expect(num(-5)).toBe("1");
		expect(num(7)).toBe("7");
		expect(num(500)).toBe("20");
	});

	it("surfaces the API message on a rate limit", async () => {
		using _hook = hookFetch(() => errorResponse(429, "rate_limited", "Too many requests", { "Retry-After": "2" }));

		await expect(searchSpecStream(makeParams("too many"))).rejects.toEqual(
			expect.objectContaining({
				provider: "specstream",
				status: 429,
				message: "SpecStream API error (429): Too many requests",
			}) satisfies Partial<SearchProviderError>,
		);
	});

	it("classifies a rejected key", async () => {
		using _hook = hookFetch(() => errorResponse(401, "unauthorized", "Invalid API key"));

		await expect(searchSpecStream(makeParams("bad auth"))).rejects.toEqual(
			expect.objectContaining({
				provider: "specstream",
				status: 401,
				message: "specstream: 401 unauthorized",
			}) satisfies Partial<SearchProviderError>,
		);
	});

	it("classifies an account out of credit", async () => {
		using _hook = hookFetch(() => errorResponse(402, "payment_required", "Out of credit"));

		await expect(searchSpecStream(makeParams("no credit"))).rejects.toEqual(
			expect.objectContaining({
				provider: "specstream",
				status: 402,
				message: "specstream: 402 credits exhausted",
			}) satisfies Partial<SearchProviderError>,
		);
	});

	it("bounds unclassified provider error text", async () => {
		const body = `<html>\n<body>\u001b[31m${"upstream exploded ".repeat(200)}</body>\n</html>`;
		using _hook = hookFetch(() => new Response(body, { status: 503, headers: { "Content-Type": "text/html" } }));

		const error = (await searchSpecStream(makeParams("server error")).catch(err => err)) as SearchProviderError;
		const prefix = "SpecStream API error (503): ";
		expect(error.provider).toBe("specstream");
		expect(error.status).toBe(503);
		expect(error.message.endsWith("…")).toBe(true);
		expect(error.message.length).toBe(prefix.length + 200);
		expect(error.message).not.toMatch(/[\n\u001b]/);
	});

	it("throws a clear error when SpecStream credentials are missing", async () => {
		delete process.env.SPECSTREAM_API_KEY;
		let called = false;
		using _hook = hookFetch(() => {
			called = true;
			return Response.json({ data: { sources: [] } });
		});

		await expect(searchSpecStream(makeParams("missing creds"))).rejects.toThrow(
			'SpecStream credentials not found. Set SPECSTREAM_API_KEY or configure an API key for provider "specstream".',
		);
		expect(called).toBe(false);
	});
});
