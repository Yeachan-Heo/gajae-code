/**
 * Olostep Web Search Provider
 *
 * Calls the Olostep Search API with a user-provided API key and maps result
 * descriptions into the unified SearchResponse shape. Requires OLOSTEP_API_KEY
 * or a stored "olostep" credential.
 */
import { type AuthStorage, getEnvApiKey } from "@gajae-code/ai/core";
import type { SearchResponse, SearchSource } from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { asRecord, cleanText, describeErrorBody, redactApiKey, truncateText, usableUrl } from "./remote-text";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const OLOSTEP_SEARCH_URL = "https://api.olostep.com/v1/searches";
const DEFAULT_NUM_RESULTS = 10;
/** The API rejects a larger limit. */
const MAX_NUM_RESULTS = 25;
/** Descriptions can hold long page extracts; keep each result to a readable snippet. */
const MAX_SNIPPET_CHARS = 2000;
/** Cap on provider-supplied error text surfaced in fallback warnings and tool errors. */
const MAX_ERROR_MESSAGE_CHARS = 200;

export interface OlostepSearchParams {
	query: string;
	num_results?: number;
	signal?: AbortSignal;
}

interface OlostepSearchResult {
	title?: string | null;
	url?: string | null;
	description?: string | null;
	/** Publication date, present for some results. */
	published_at?: string | null;
}

interface OlostepSearchResponse {
	/** Rows are unvalidated; `toSource` keeps the usable ones. */
	links: unknown[];
}

function malformedResponse(detail: string): never {
	throw new SearchProviderError("olostep", `Olostep API returned malformed response body (${detail})`, 502);
}

/**
 * Validate a 2xx body. A missing, null, or non-array `result.links` is a provider failure,
 * so the caller tries its fallback providers; `links: []` is a real no-hit answer.
 */
function parseSearchResponse(value: unknown): OlostepSearchResponse {
	const result = asRecord(asRecord(value)?.result);
	if (!result) malformedResponse("expected a result object");
	if (!Array.isArray(result.links)) malformedResponse("result.links must be an array");
	return { links: result.links };
}

/** Map one result row to a source, or null when the row has no http(s) URL to cite. */
function toSource(row: unknown, apiKey: string): SearchSource | null {
	const result = asRecord(row) as OlostepSearchResult | null;
	if (!result) return null;
	const rawUrl = typeof result.url === "string" ? redactApiKey(result.url, apiKey) : result.url;
	const url = usableUrl(rawUrl);
	if (!url) return null;
	const publishedDate = cleanText(result.published_at);
	const ageSeconds = dateToAgeSeconds(publishedDate);
	const title = redactApiKey(cleanText(result.title), apiKey);
	const description = redactApiKey(cleanText(result.description), apiKey);
	return {
		title: title || url,
		url,
		snippet: truncateText(description, MAX_SNIPPET_CHARS) || undefined,
		publishedDate: ageSeconds === undefined ? undefined : publishedDate,
		ageSeconds,
	};
}

/** Find Olostep API key through AuthStorage's unified refresh pipeline. */
export async function findApiKey(
	authStorage: AuthStorage,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	return (await authStorage.getApiKey("olostep", sessionId, { signal, baseUrl: OLOSTEP_SEARCH_URL })) ?? null;
}

/** Exported for testing. Builds the Olostep search body from unified params. */
export function buildRequestBody(params: OlostepSearchParams): Record<string, unknown> {
	return {
		query: params.query,
		limit: clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	};
}

async function callOlostepSearch(apiKey: string, params: OlostepSearchParams): Promise<OlostepSearchResponse> {
	let response: Response;
	try {
		response = await fetch(OLOSTEP_SEARCH_URL, {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
			},
			body: JSON.stringify(buildRequestBody(params)),
			// A followed redirect could forward the keyed request; fail closed instead.
			redirect: "error",
			signal: withHardTimeout(params.signal, "api"),
		});
	} catch (error) {
		if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
		throw new SearchProviderError("olostep", "Olostep request failed (network error or refused redirect)", 502);
	}

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("olostep", response.status, errorText);
		if (classified) throw classified;
		// The body is remote text that ends up in model-facing output; a key reflected in it must not.
		const redacted = redactApiKey(describeErrorBody(errorText, response.statusText), apiKey);
		throw new SearchProviderError(
			"olostep",
			`Olostep API error (${response.status}): ${truncateText(cleanText(redacted), MAX_ERROR_MESSAGE_CHARS)}`,
			response.status,
		);
	}

	const body = await response.json().catch(error => {
		if (error instanceof SyntaxError) malformedResponse("invalid JSON");
		throw error;
	});
	return parseSearchResponse(body);
}

/** Execute Olostep web search. */
export async function searchOlostep(params: SearchParams): Promise<SearchResponse> {
	const olostepParams: OlostepSearchParams = {
		query: params.query,
		num_results: params.numSearchResults ?? params.limit,
		signal: params.signal,
	};
	const apiKey = (await findApiKey(params.authStorage, params.sessionId, params.signal))?.trim();
	if (!apiKey) {
		throw new Error(
			'Olostep credentials not found. Set OLOSTEP_API_KEY or configure an API key for provider "olostep".',
		);
	}

	const numResults = clampNumResults(olostepParams.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const response = await callOlostepSearch(apiKey, olostepParams);
	const sources: SearchSource[] = [];
	for (const row of response.links) {
		const source = toSource(row, apiKey);
		if (source) sources.push(source);
	}
	// A nonempty array with nothing citable is as broken as a missing one: throw so
	// the fallback chain runs. `links: []` stays a valid no-hit answer.
	if (response.links.length > 0 && sources.length === 0) malformedResponse("no result has an http(s) URL");

	return {
		provider: "olostep",
		sources: sources.slice(0, numResults),
		authMode: "api_key",
	};
}

/** Search provider for Olostep web search. Requires a user-provided API key. */
export class OlostepProvider extends SearchProvider {
	readonly id = "olostep";
	readonly label = "Olostep";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.hasAuth("olostep") || !!getEnvApiKey("olostep");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchOlostep(params);
	}
}
