import type { AuthStorage } from "@gajae-code/ai/core";
import { asRecord, isRecord } from "@gajae-code/utils";
import { SearchProviderError, type SearchResponse, type SearchSource } from "../types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import { type SearchParams, SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const ENDPOINT = "https://serpapi.com/search.json";
const PAGE_SIZE = 10;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const RECENCY = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };

function cleanText(value: unknown): string {
	return typeof value === "string" ? value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim() : "";
}

function toSource(row: unknown, apiKey: string): SearchSource | undefined {
	if (!isRecord(row) || typeof row.link !== "string" || /[\s\p{Cc}\p{Cf}]/u.test(row.link)) return;
	const url = URL.parse(row.link);
	if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
	const title = cleanText(row.title) || url.href;
	const snippet = cleanText(row.snippet);
	const date = cleanText(row.date);
	if ([url.href, title, snippet, date].some(value => value.includes(apiKey))) return;
	return {
		title,
		url: url.href,
		snippet: snippet || undefined,
		publishedDate: date || undefined,
		ageSeconds: dateToAgeSeconds(date),
	};
}

function organicResults(value: unknown): unknown[] {
	if (!isRecord(value) || asRecord(value.search_metadata)?.status !== "Success") {
		throw new SearchProviderError("serpapi", "SerpApi did not return a successful search", 502);
	}
	const rows = value.organic_results;
	// Google no-hits are successful searches despite the top-level error field.
	// https://serpapi.com/api-status-and-error-codes
	if (
		asRecord(value.search_information)?.organic_results_state === "Fully empty" &&
		(rows === undefined || (Array.isArray(rows) && rows.length === 0)) &&
		(value.error === undefined || value.error === "Google hasn't returned any results for this query.")
	) {
		return [];
	}
	if (value.error !== undefined || !Array.isArray(rows)) {
		throw new SearchProviderError("serpapi", "SerpApi returned invalid organic results", 502);
	}
	return rows;
}

async function request(url: URL, signal: AbortSignal): Promise<unknown> {
	// SerpApi authenticates in the URL. Never surface fetch errors or remote diagnostics.
	let response: Response;
	try {
		response = await fetch(url, { redirect: "error", signal, verbose: false });
	} catch {
		signal.throwIfAborted();
		throw new SearchProviderError("serpapi", "SerpApi request failed", 502);
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		const classified = classifyProviderHttpError("serpapi", response.status, "");
		if (classified) throw classified;
		const reason = response.status === 429 ? "rate limit or quota exceeded" : "request failed";
		throw new SearchProviderError("serpapi", `SerpApi ${reason} (${response.status})`, response.status);
	}
	try {
		const chunks: Uint8Array[] = [];
		let bytes = 0;
		if (response.body) {
			for await (const chunk of response.body) {
				bytes += chunk.byteLength;
				if (bytes > MAX_RESPONSE_BYTES) throw new Error("Oversized response");
				chunks.push(chunk);
			}
		}
		return JSON.parse(Buffer.concat(chunks).toString());
	} catch {
		signal.throwIfAborted();
		throw new SearchProviderError("serpapi", "SerpApi returned an invalid or oversized response", 502);
	}
}

/** Google organic results via https://serpapi.com/search-api. */
export class SerpApiProvider extends SearchProvider {
	readonly id = "serpapi";
	readonly label = "SerpApi";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.hasAuth(this.id, undefined, { baseUrl: ENDPOINT });
	}

	async search(params: SearchParams): Promise<SearchResponse> {
		if (!params.query.trim()) throw new SearchProviderError(this.id, "SerpApi requires a search query", 400);
		const signal = withHardTimeout(params.signal, "api", params.hardTimeoutMs);
		signal.throwIfAborted();
		const apiKey = await params.authStorage.getApiKey(this.id, params.sessionId, { baseUrl: ENDPOINT, signal });
		if (!apiKey?.trim()) throw new SearchProviderError(this.id, "Set SERPAPI_API_KEY to use SerpApi", 401);

		const url = new URL(ENDPOINT);
		url.searchParams.set("engine", "google");
		url.searchParams.set("q", params.query);
		url.searchParams.set("api_key", apiKey);
		if (params.recency) url.searchParams.set("tbs", RECENCY[params.recency]);

		const rows = organicResults(await request(url, signal));
		const limit = clampNumResults(params.numSearchResults ?? params.limit, PAGE_SIZE, PAGE_SIZE);
		const sources: SearchSource[] = [];
		for (const row of rows) {
			const source = toSource(row, apiKey);
			if (source) sources.push(source);
			if (sources.length >= limit) break;
		}
		if (rows.length && !sources.length) {
			throw new SearchProviderError(this.id, "SerpApi returned no usable organic links", 502);
		}
		return { provider: this.id, sources, authMode: "api_key" };
	}
}
