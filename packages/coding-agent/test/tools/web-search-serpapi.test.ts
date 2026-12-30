import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AuthStorage } from "@gajae-code/ai/core";
import { hookFetch } from "@gajae-code/utils";
import { getSearchProvider } from "../../src/web/search/provider";
import type { SearchParams } from "../../src/web/search/providers/base";

const key = "mock-serpapi-credential";
const success = { search_metadata: { status: "Success" } };
const row = { title: "First", link: "https://example.com/first" };

describe("SerpApi Google web search", () => {
	const original = process.env.SERPAPI_API_KEY;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		process.env.SERPAPI_API_KEY = key;
		authStorage = await AuthStorage.create(":memory:");
	});

	afterEach(() => {
		authStorage.close();
		if (original === undefined) delete process.env.SERPAPI_API_KEY;
		else process.env.SERPAPI_API_KEY = original;
	});

	async function search(params: Partial<SearchParams> = {}) {
		const provider = await getSearchProvider("serpapi");
		return provider.search({ query: "tea + coffee & 日本", systemPrompt: "", authStorage, ...params });
	}

	it("uses trusted environment auth for one Google request and maps the first usable rows in order", async () => {
		const requests: URL[] = [];
		let redirect: RequestInit["redirect"];
		using _hook = hookFetch((input, init) => {
			requests.push(new URL(String(input)));
			redirect = init?.redirect;
			return Response.json({
				...success,
				organic_results: [
					null,
					{ link: "javascript:alert(1)" },
					{ link: "https://user:pass@example.com" },
					{ link: "https://example.com/\u202e" },
					{ ...row, title: " First\n title ", snippet: "A\u0007\u200b snippet", date: "Sep 8, 2023" },
					{ link: "http://example.com/second", snippet: null },
					{ ...row, title: "Not requested" },
				],
			});
		});
		const response = await search({ limit: 1, numSearchResults: 2 });
		expect(requests).toHaveLength(1);
		const [url] = requests;
		expect(url.origin + url.pathname).toBe("https://serpapi.com/search.json");
		expect(url.searchParams.get("engine")).toBe("google");
		expect(url.searchParams.get("q")).toBe("tea + coffee & 日本");
		expect(url.searchParams.get("api_key")).toBe(key);
		expect(url.searchParams.has("tbs")).toBe(false);
		expect(redirect).toBe("error");
		expect(response).toEqual({
			provider: "serpapi",
			authMode: "api_key",
			sources: [
				{
					url: row.link,
					title: "First title",
					snippet: "A snippet",
					publishedDate: "Sep 8, 2023",
					ageSeconds: expect.any(Number),
				},
				{ url: "http://example.com/second", title: "http://example.com/second" },
			],
		});
	});

	it("applies only the requested time filter and limits output to one page", async () => {
		const filters: (string | null)[] = [];
		using _hook = hookFetch(input => {
			filters.push(new URL(String(input)).searchParams.get("tbs"));
			return Response.json({ ...success, organic_results: Array(12).fill(row) });
		});
		for (const recency of ["day", "week", "month", "year"] as const) {
			expect((await search({ recency, limit: 50 })).sources).toHaveLength(10);
		}
		expect(filters).toEqual(["qdr:d", "qdr:w", "qdr:m", "qdr:y"]);
		expect((await search({ limit: 3 })).sources).toHaveLength(3);
	});

	it("does not send blank queries or requests without credentials", async () => {
		let calls = 0;
		using _hook = hookFetch(() => {
			calls++;
			return Response.json({});
		});
		await expect(search({ query: "   " })).rejects.toMatchObject({ status: 400 });
		delete process.env.SERPAPI_API_KEY;
		await expect(search()).rejects.toThrow("SERPAPI_API_KEY");
		expect(calls).toBe(0);
	});

	it("resolves fresh stored credentials and recovers on the next search", async () => {
		delete process.env.SERPAPI_API_KEY;
		const provider = await getSearchProvider("serpapi");
		expect(provider.isAvailable(authStorage)).toBe(false);
		authStorage.setRuntimeApiKey("serpapi", "rejected");
		expect(provider.isAvailable(authStorage)).toBe(true);
		using _hook = hookFetch(input =>
			new URL(String(input)).searchParams.get("api_key") === key
				? Response.json({ ...success, organic_results: [row] })
				: new Response("", { status: 401 }),
		);
		await expect(search()).rejects.toMatchObject({ status: 401 });
		authStorage.setRuntimeApiKey("serpapi", key);
		expect((await search()).sources[0].url).toBe(row.link);
	});

	it("drops rows reflecting the credential and rejects oversized bodies", async () => {
		{
			using _hook = hookFetch(input =>
				Response.json({
					...success,
					organic_results: [{ ...row, link: String(input) }, { ...row, title: key }, row],
				}),
			);
			const response = await search();
			expect(response.sources).toEqual([{ title: row.title, url: row.link }]);
		}
		using _hook = hookFetch(() =>
			Response.json({ ...success, organic_results: [row], padding: "x".repeat(1024 * 1024) }),
		);
		await expect(search()).rejects.toMatchObject({ status: 502 });
	});

	it.each([
		{ ...success, organic_results: [] },
		{
			...success,
			search_information: { organic_results_state: "Fully empty" },
			error: "Google hasn't returned any results for this query.",
		},
	])("accepts documented successful no-hit responses: %j", async body => {
		using _hook = hookFetch(() => Response.json(body));
		expect((await search({ recency: "day" })).sources).toEqual([]);
	});

	const failedResponses: Record<string, unknown>[] = [
		{},
		{ ...success, organic_results: null },
		{ ...success, organic_results: [{ link: "/relative" }, null] },
		{ ...success, organic_results: [row], error: "upstream failure" },
		{ search_metadata: { status: "Error" }, organic_results: [] },
		{ search_metadata: { status: "Processing" }, organic_results: [row] },
	];
	it.each(failedResponses)("fails over on malformed or unsuccessful responses: %j", async body => {
		using _hook = hookFetch(() => Response.json(body));
		await expect(search()).rejects.toMatchObject({ provider: "serpapi", status: 502 });
	});

	it.each([401, 403, 429, 503])("reports HTTP %i without echoing the body or request URL", async status => {
		using _hook = hookFetch(input => new Response(String(input), { status }));
		await expect(search()).rejects.toMatchObject({
			provider: "serpapi",
			status,
			message: expect.not.stringContaining(key),
		});
	});

	it("does not expose a keyed URL from transport or JSON errors", async () => {
		for (const networkError of [true, false]) {
			using _hook = hookFetch(input => {
				if (networkError) throw new Error(`Could not connect to ${input}`);
				return new Response(String(input));
			});
			await expect(search()).rejects.toMatchObject({
				provider: "serpapi",
				status: 502,
				message: expect.not.stringContaining(key),
			});
		}
	});

	it("honors cancellation and the per-request timeout", async () => {
		using _hook = hookFetch(async (_input, init) => {
			const signal = init?.signal;
			if (!signal) throw new Error("No request signal");
			if (!signal.aborted) await Bun.sleep(20);
			signal.throwIfAborted();
			return Response.json(success);
		});
		await expect(search({ signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
		await expect(search({ hardTimeoutMs: 2 })).rejects.toMatchObject({ name: "TimeoutError" });
	});
});
