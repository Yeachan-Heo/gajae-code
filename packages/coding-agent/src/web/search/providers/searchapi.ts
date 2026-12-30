/**
 * SearchApi Web Search Provider
 *
 * Calls SearchApi's Google Search engine and maps organic results into the
 * unified SearchResponse shape. Requires SEARCHAPI_API_KEY or a stored
 * "searchapi" credential.
 *
 * Google returns many links as opaque `google.com/goto` redirects. They are kept,
 * and the site goes into the title.
 *
 * Reference: https://www.searchapi.io/docs/google
 */
import { type AuthStorage, getEnvApiKey } from "@gajae-code/ai/core";
import type { SearchResponse, SearchSource } from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const SEARCHAPI_SEARCH_URL = "https://www.searchapi.io/api/v1/search";
/** One Google page holds at most 10 organic results. */
const MAX_NUM_RESULTS = 10;
/** Error text of a 200 response for a search without hits. */
const NO_RESULTS_ERROR = "Google didn't return any results.";
/** Cap on provider-supplied error text surfaced in fallback warnings and tool errors. */
const MAX_ERROR_MESSAGE_CHARS = 200;
/** Whitespace, control, and format characters that remote text must not carry through. */
const UNSAFE_TEXT_RUN = /[\s\p{Cc}\p{Cf}]+/gu;
const UNSAFE_URL_CHAR = /[\s\p{Cc}\p{Cf}]/u;
const RELATIVE_DATE = /^(\d+) (second|minute|hour|day|week|month|year)s? ago$/;

const UNIT_SECONDS: Record<string, number> = {
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86_400,
	week: 604_800,
	month: 2_592_000,
	year: 31_536_000,
};

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

function malformedResponse(detail: string): never {
	throw new SearchProviderError("searchapi", `SearchApi returned malformed response body (${detail})`, 502);
}

/** Collapse whitespace, control, and format characters in remote text to single spaces. */
function cleanText(value: unknown): string {
	return typeof value === "string" ? value.replace(UNSAFE_TEXT_RUN, " ").trim() : "";
}

/** Accept only absolute credential-free http(s) URLs without whitespace or control characters. */
function usableUrl(value: unknown): URL | null {
	if (typeof value !== "string" || value.length === 0 || UNSAFE_URL_CHAR.test(value)) return null;
	const parsed = URL.parse(value);
	if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
	if (parsed.username || parsed.password) return null;
	return parsed;
}

function isGoogleRedirect(url: URL): boolean {
	return /(?:^|\.)google\.com$/.test(url.hostname) && url.pathname === "/goto";
}

/** Google dates are either absolute ("Sep 8, 2023") or relative ("3 days ago"). */
function toAgeSeconds(date: string): number | undefined {
	const relative = RELATIVE_DATE.exec(date);
	return relative ? Number(relative[1]) * UNIT_SECONDS[relative[2]] : dateToAgeSeconds(date);
}

/** Map one organic row to a source, or null when the row has no http(s) URL to cite. */
function toSource(row: unknown): SearchSource | null {
	const result = asRecord(row);
	const url = usableUrl(result?.link);
	if (!result || !url) return null;
	const title = cleanText(result.title) || url.href;
	// Google serves many links as opaque redirects, so name the site it reports.
	const site = isGoogleRedirect(url) ? cleanText(result.domain) : "";
	const publishedDate = cleanText(result.date);
	const ageSeconds = toAgeSeconds(publishedDate);
	return {
		title: site ? `${title} (${site})` : title,
		url: url.href,
		snippet: cleanText(result.snippet) || undefined,
		publishedDate: ageSeconds === undefined ? undefined : publishedDate,
		ageSeconds,
	};
}

/** Redact the key, collapse whitespace and control characters, and cap the length of remote error text. */
function safeErrorMessage(text: string, apiKey: string): string {
	const collapsed = cleanText(text.split(apiKey).join("[redacted]"));
	if (collapsed.length <= MAX_ERROR_MESSAGE_CHARS) return collapsed;
	return `${collapsed.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…`;
}

/** Find SearchApi API key through AuthStorage's unified refresh pipeline. */
async function findApiKey(
	authStorage: AuthStorage,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	return (await authStorage.getApiKey("searchapi", sessionId, { signal, baseUrl: SEARCHAPI_SEARCH_URL })) ?? null;
}

/** Exported for testing. Builds the search URL from unified params. */
export function buildSearchUrl(params: Pick<SearchParams, "query" | "recency">): string {
	const query = new URLSearchParams({ engine: "google", q: params.query });
	if (params.recency) query.set("time_period", `last_${params.recency}`);
	return `${SEARCHAPI_SEARCH_URL}?${query}`;
}

async function callSearchApi(url: string, apiKey: string, signal: AbortSignal): Promise<Record<string, unknown>> {
	const response = await fetch(url, {
		headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
		// A followed redirect can forward the keyed request to another target; fail closed instead.
		redirect: "error",
		signal,
	});

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("searchapi", response.status, errorText);
		if (classified) throw classified;
		let message = errorText.trim() || response.statusText;
		try {
			const error = asRecord(JSON.parse(errorText))?.error;
			if (typeof error === "string" && error.trim()) message = error;
		} catch {
			// Keep raw text fallback.
		}
		throw new SearchProviderError(
			"searchapi",
			`SearchApi error (${response.status}): ${safeErrorMessage(message, apiKey)}`,
			response.status,
		);
	}

	const body = await response.json().catch(error => {
		if (error instanceof SyntaxError) malformedResponse("invalid JSON");
		throw error;
	});
	return asRecord(body) ?? malformedResponse("expected a JSON object");
}

/** Return the organic rows of a 200 body; `[]` is a real no-hit answer. */
function parseOrganicResults(body: Record<string, unknown>, apiKey: string): unknown[] {
	const rows = body.organic_results;
	// Provider errors take precedence over whatever rows the body carries so the fallback chain runs.
	if (typeof body.error === "string") {
		if (body.error !== NO_RESULTS_ERROR) {
			throw new SearchProviderError("searchapi", `SearchApi error: ${safeErrorMessage(body.error, apiKey)}`, 502);
		}
		return Array.isArray(rows) && rows.length > 0 ? rows : [];
	}
	if (Array.isArray(rows)) return rows;
	// A page can come back without the list and without an error although the query has
	// results, so a missing list is a failure and the fallback chain runs.
	malformedResponse("organic_results must be an array");
}

/** Execute SearchApi web search. */
export async function searchSearchApi(params: SearchParams): Promise<SearchResponse> {
	const apiKey = await findApiKey(params.authStorage, params.sessionId, params.signal);
	if (!apiKey) {
		throw new Error(
			'SearchApi credentials not found. Set SEARCHAPI_API_KEY or configure an API key for provider "searchapi".',
		);
	}

	// fetch echoes an invalid header value, key included, in its error.
	if (!/^[\x21-\x7e]+$/.test(apiKey)) {
		throw new SearchProviderError("searchapi", "SearchApi API key contains invalid characters", 401);
	}

	// One deadline covers both attempts.
	const signal = withHardTimeout(params.signal, "api");
	const url = buildSearchUrl(params);
	let rows = parseOrganicResults(await callSearchApi(url, apiKey, signal), apiKey);
	if (rows.length === 0 && params.recency) {
		// With a time filter the engine can report no results for a query that has them, so ask
		// once more, then let the fallback chain run instead of telling the model nothing exists.
		rows = parseOrganicResults(await callSearchApi(url, apiKey, signal), apiKey);
		if (rows.length === 0) {
			throw new SearchProviderError("searchapi", `SearchApi found no results for the last ${params.recency}`, 502);
		}
	}
	const numResults = clampNumResults(params.numSearchResults ?? params.limit, MAX_NUM_RESULTS, MAX_NUM_RESULTS);
	const sources = rows
		.map(toSource)
		.filter(source => source !== null)
		.slice(0, numResults);
	// A nonempty array with nothing citable is as broken as a missing one: throw so the fallback chain runs.
	if (rows.length > 0 && sources.length === 0) malformedResponse("no result has an http(s) URL");
	return { provider: "searchapi", sources, authMode: "api_key" };
}

/** Search provider for SearchApi web search. Requires a user-provided API key. */
export class SearchApiProvider extends SearchProvider {
	readonly id = "searchapi";
	readonly label = "SearchApi";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.hasAuth("searchapi") || !!getEnvApiKey("searchapi");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchSearchApi(params);
	}
}
