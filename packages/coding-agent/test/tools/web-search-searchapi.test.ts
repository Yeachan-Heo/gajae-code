import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@gajae-code/ai";
import { hookFetch } from "@gajae-code/utils";
import { buildSearchUrl, SearchApiProvider, searchSearchApi } from "../../src/web/search/providers/searchapi";
import { SearchProviderError } from "../../src/web/search/types";

const GOTO = "https://www.google.com/goto?url=";

interface RecordedRequest {
	url: string;
	init: RequestInit | undefined;
}

describe("SearchApi web search provider", () => {
	const originalApiKey = process.env.SEARCHAPI_API_KEY;

	beforeEach(() => {
		process.env.SEARCHAPI_API_KEY = "sapi_live_test";
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalApiKey === undefined) delete process.env.SEARCHAPI_API_KEY;
		else process.env.SEARCHAPI_API_KEY = originalApiKey;
	});

	const fakeAuthStorage = {
		async getApiKey() {
			return process.env.SEARCHAPI_API_KEY ?? undefined;
		},
		hasAuth() {
			return false;
		},
	} as unknown as AuthStorage;

	function makeParams(query: string) {
		return { query, authStorage: fakeAuthStorage, systemPrompt: "SearchApi test prompt" } as const;
	}

	/** Answer the requests in order and record them. */
	function answer(requests: RecordedRequest[], ...responses: Array<() => Response>) {
		return hookFetch((input, init) => {
			const respond = responses[requests.length];
			requests.push({ url: String(input), init });
			if (!respond) throw new Error("unexpected request");
			return respond();
		});
	}

	function organic(...rows: unknown[]) {
		return () => Response.json({ search_metadata: { status: "Success" }, organic_results: rows });
	}

	it("is available only when a key is configured", () => {
		const provider = new SearchApiProvider();
		expect(provider.isAvailable(fakeAuthStorage)).toBe(true);
		delete process.env.SEARCHAPI_API_KEY;
		expect(provider.isAvailable(fakeAuthStorage)).toBe(false);
		expect(provider.isAvailable({ hasAuth: () => true } as unknown as AuthStorage)).toBe(true);
	});

	it("rejects a missing key before any request", async () => {
		delete process.env.SEARCHAPI_API_KEY;
		const requests: RecordedRequest[] = [];
		using _hook = answer(requests);
		await expect(searchSearchApi(makeParams("no key"))).rejects.toThrow("SEARCHAPI_API_KEY");
		expect(requests).toEqual([]);
	});

	it.each([
		"sapi_live_test…",
		"sapi_live\ntest",
		"sapi live test",
	])("rejects a malformed key without echoing it: %j", async key => {
		process.env.SEARCHAPI_API_KEY = key;
		const requests: RecordedRequest[] = [];
		using _hook = answer(requests);
		await expect(searchSearchApi(makeParams("malformed key"))).rejects.toMatchObject({
			provider: "searchapi",
			status: 401,
			message: "SearchApi API key contains invalid characters",
		});
		expect(requests).toEqual([]);
	});

	it("resolves the key for the SearchApi origin", async () => {
		const lookups: unknown[] = [];
		const authStorage = {
			async getApiKey(provider: string, sessionId: string | undefined, options: { baseUrl?: string }) {
				lookups.push([provider, sessionId, options.baseUrl]);
				return "sapi_live_test";
			},
		} as unknown as AuthStorage;
		using _hook = answer([], organic());
		await searchSearchApi({ ...makeParams("stored key"), authStorage, sessionId: "session-1" });
		expect(lookups).toEqual([["searchapi", "session-1", "https://www.searchapi.io/api/v1/search"]]);
	});

	it("sends one bearer-authenticated GET and maps rows into SearchResponse", async () => {
		const requests: RecordedRequest[] = [];
		using _hook = answer(
			requests,
			organic(
				{ title: "  Result One ", link: "https://example.com/one", snippet: "First\n\n line", date: "Sep 8, 2023" },
				{ title: null, link: "http://example.com/two", snippet: null, date: "someday" },
				{ title: "Relative", link: "https://example.com/three", date: "3 days ago" },
				{ title: "Cut", link: "https://example.com/four" },
			),
		);

		const response = await searchSearchApi({ ...makeParams("bun test & runner"), numSearchResults: 3 });
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe("https://www.searchapi.io/api/v1/search?engine=google&q=bun+test+%26+runner");
		expect(requests[0]?.init?.method ?? "GET").toBe("GET");
		expect(requests[0]?.init?.redirect).toBe("error");
		expect(new Headers(requests[0]?.init?.headers).get("Authorization")).toBe("Bearer sapi_live_test");
		expect(response).toEqual({
			provider: "searchapi",
			sources: [
				{
					title: "Result One",
					url: "https://example.com/one",
					snippet: "First line",
					publishedDate: "Sep 8, 2023",
					ageSeconds: expect.any(Number),
				},
				{ title: "http://example.com/two", url: "http://example.com/two" },
				{
					title: "Relative",
					url: "https://example.com/three",
					publishedDate: "3 days ago",
					ageSeconds: 3 * 86_400,
				},
			],
			authMode: "api_key",
		});
	});

	it("maps recency to time_period", () => {
		for (const recency of ["day", "week", "month", "year"] as const) {
			expect(new URL(buildSearchUrl({ query: "q", recency })).searchParams.get("time_period")).toBe(
				`last_${recency}`,
			);
		}
		expect(new URL(buildSearchUrl({ query: "q" })).searchParams.has("time_period")).toBe(false);
	});

	it("clamps the result count to one Google page", async () => {
		const rows = Array.from({ length: 12 }, (_, i) => ({ title: `R${i}`, link: `https://example.com/${i}` }));
		for (const [numSearchResults, expected] of [
			[undefined, 10],
			[50, 10],
			[-5, 1],
			[4, 4],
		] as const) {
			using _hook = answer([], organic(...rows));
			const response = await searchSearchApi({ ...makeParams("count"), numSearchResults });
			expect(response.sources).toHaveLength(expected);
		}
	});

	it("keeps Google redirects and names the site when it is reported", async () => {
		const requests: RecordedRequest[] = [];
		using _hook = answer(
			requests,
			organic(
				{ title: "One", link: `${GOTO}A`, link_token: "tok-a", domain: "one.example" },
				{ title: "Two", link: `${GOTO}B`, link_token: "tok-b" },
				{ title: "Three", link: "https://three.example/", domain: "three.example" },
			),
		);
		const response = await searchSearchApi(makeParams("redirects"));
		expect(response.sources.map(source => [source.title, source.url])).toEqual([
			["One (one.example)", `${GOTO}A`],
			["Two", `${GOTO}B`],
			["Three", "https://three.example/"],
		]);
		expect(requests).toHaveLength(1);
	});

	it("asks once more when a time-filtered search comes back empty", async () => {
		const requests: RecordedRequest[] = [];
		const empty = () => Response.json({ error: "Google didn't return any results." });
		using _hook = answer(requests, empty, organic({ title: "One", link: "https://one.example/" }));
		const response = await searchSearchApi({ ...makeParams("recent"), recency: "year" });
		expect(response.sources).toEqual([{ title: "One", url: "https://one.example/" }]);
		expect(requests).toHaveLength(2);
		expect(requests[1]?.url).toBe(requests[0]?.url);
		expect(requests[0]?.init?.signal).toBeInstanceOf(AbortSignal);
		expect(requests[1]?.init?.signal).toBe(requests[0]?.init?.signal);
	});

	it("fails over when a time-filtered search is empty twice", async () => {
		const requests: RecordedRequest[] = [];
		const empty = () => Response.json({ error: "Google didn't return any results." });
		using _hook = answer(requests, empty, empty);
		await expect(searchSearchApi({ ...makeParams("recent"), recency: "week" })).rejects.toMatchObject({
			provider: "searchapi",
			status: 502,
			message: "SearchApi found no results for the last week",
		});
		expect(requests).toHaveLength(2);
	});

	it.each([
		["an empty list", { organic_results: [] }],
		["the no-results error", { search_metadata: {}, error: "Google didn't return any results." }],
	])("returns no sources for a search without hits: %s", async (_label, body) => {
		using _hook = hookFetch(() => Response.json(body));
		const response = await searchSearchApi(makeParams("no hits"));
		expect(response).toEqual({ provider: "searchapi", sources: [], authMode: "api_key" });
	});

	it.each([
		["a non-object body", [], "expected a JSON object"],
		["neither results nor an error", { search_metadata: {} }, "organic_results must be an array"],
		["a non-array list", { organic_results: {} }, "organic_results must be an array"],
		[
			"only unusable rows",
			{
				organic_results: [
					null,
					{ title: "No URL" },
					{ link: "javascript:alert(1)" },
					{ link: "/docs/page" },
					{ link: "https://user:pass@example.com/" },
					{ link: "https://example.com/\u202egpj.exe" },
				],
			},
			"no result has an http(s) URL",
		],
	])("rejects a 2xx body with %s as a malformed provider error", async (_label, body, detail) => {
		using _hook = hookFetch(() => Response.json(body));
		const error = await searchSearchApi(makeParams("malformed")).catch(err => err);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({
			provider: "searchapi",
			status: 502,
			message: `SearchApi returned malformed response body (${detail})`,
		});
	});

	it("reports invalid JSON but propagates a body-read timeout", async () => {
		{
			using _hook = hookFetch(() => new Response("not-json"));
			await expect(searchSearchApi(makeParams("invalid json"))).rejects.toMatchObject({
				status: 502,
				message: "SearchApi returned malformed response body (invalid JSON)",
			});
		}
		const timedOut = new DOMException("hard timeout", "TimeoutError");
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.error(timedOut);
			},
		});
		using _hook = hookFetch(() => new Response(body));
		await expect(searchSearchApi(makeParams("body timeout"))).rejects.toBe(timedOut);
	});

	it("strips control and format characters from remote text", async () => {
		using _hook = answer(
			[],
			organic({
				title: "Red\u001b[31m title\u0007\r\nnext",
				link: `${GOTO}A`,
				snippet: "zero\u200bwidth\u202e flipped",
				date: "not a date\u001b[0m",
				domain: "one\u001b.example",
			}),
		);
		const response = await searchSearchApi(makeParams("control characters"));
		expect(response.sources).toEqual([
			{ title: "Red [31m title next (one .example)", url: `${GOTO}A`, snippet: "zero width flipped" },
		]);
	});

	it("classifies rejected keys", async () => {
		using _hook = hookFetch(() => Response.json({ error: "Invalid API key." }, { status: 401 }));
		await expect(searchSearchApi(makeParams("bad auth"))).rejects.toMatchObject({
			provider: "searchapi",
			status: 401,
			message: "searchapi: 401 unauthorized",
		});
	});

	it.each([
		[
			"a 400 message",
			() => Response.json({ error: "Unsupported value `x`." }, { status: 400 }),
			400,
			"SearchApi error (400): Unsupported value `x`.",
		],
		[
			"a 429 message",
			() => Response.json({ error: "Slow down." }, { status: 429 }),
			429,
			"SearchApi error (429): Slow down.",
		],
		[
			"an empty body",
			() => new Response("", { status: 500, statusText: "Internal Server Error" }),
			500,
			"SearchApi error (500): Internal Server Error",
		],
		[
			"a key reflected in plain text",
			() => new Response("bad sapi_live_test\n\u001bhere", { status: 500 }),
			500,
			"SearchApi error (500): bad [redacted] here",
		],
		[
			"an error in a 200 body",
			() => Response.json({ organic_results: [], error: "Search failed for sapi_live_test" }),
			502,
			"SearchApi error: Search failed for [redacted]",
		],
		[
			"a 200 body error alongside organic results",
			() =>
				Response.json({
					organic_results: [{ title: "Result", link: "https://example.com/" }],
					error: "Search failed for sapi_live_test",
				}),
			502,
			"SearchApi error: Search failed for [redacted]",
		],
	])("surfaces %s", async (_label, respond, status, message) => {
		using _hook = hookFetch(respond);
		await expect(searchSearchApi(makeParams("error"))).rejects.toMatchObject({
			provider: "searchapi",
			status,
			message,
		});
	});

	it("bounds provider error text", async () => {
		using _hook = hookFetch(() => new Response("upstream exploded ".repeat(200), { status: 503 }));
		const error = (await searchSearchApi(makeParams("server error")).catch(err => err)) as SearchProviderError;
		expect(error.message).toHaveLength("SearchApi error (503): ".length + 200);
		expect(error.message.endsWith("…")).toBe(true);
	});
});
