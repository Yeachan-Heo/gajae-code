/**
 * Automatio Web Search Provider
 *
 * Calls the Automatio web search API with a user-provided API key and maps result
 * descriptions into the unified SearchResponse shape. Requires AUTOMATIO_API_KEY
 * or a stored "automatio" credential.
 */
import { type AuthStorage, getEnvApiKey } from "@gajae-code/ai/core";
import type { SearchResponse, SearchSource } from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import { clampNumResults, toAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { asRecord, cleanText, describeErrorBody, redactApiKey, truncateText, usableUrl } from "./remote-text";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const AUTOMATIO_SEARCH_URL = "https://automatio.ai/api/v1/tools/web_search";
const DEFAULT_NUM_RESULTS = 10;
/** The API has no count parameter, so the count is applied to the answer. */
const MAX_NUM_RESULTS = 10;
/** Keep each result to a readable snippet. */
const MAX_SNIPPET_CHARS = 2000;
/** Cap on provider-supplied error text surfaced in fallback warnings and tool errors. */
const MAX_ERROR_MESSAGE_CHARS = 200;

export interface AutomatioSearchParams {
	query: string;
	signal?: AbortSignal;
}

interface AutomatioSearchResult {
	title?: string | null;
	url?: string | null;
	description?: string | null;
	/** Present for some results, absolute ("Dec 3, 2026") or relative ("1 day ago"). */
	date?: string | null;
}

interface AutomatioSearchResponse {
	/** Rows are unvalidated; `toSource` keeps the usable ones. */
	results: unknown[];
}

function malformedResponse(detail: string): never {
	throw new SearchProviderError("automatio", `Automatio API returned malformed response body (${detail})`, 502);
}

/**
 * Validate a 2xx body. A missing, null, or non-array `data.results` is a provider failure,
 * so the caller tries its fallback providers; `results: []` is a real no-hit answer.
 */
function parseSearchResponse(value: unknown): AutomatioSearchResponse {
	const body = asRecord(value);
	if (body?.success === false) malformedResponse("success is false");
	const data = asRecord(body?.data);
	if (!data) malformedResponse("expected a data object");
	if (!Array.isArray(data.results)) malformedResponse("data.results must be an array");
	return { results: data.results };
}

/** Map one result row to a source, or null when the row has no http(s) URL to cite. */
function toSource(row: unknown, apiKey: string): SearchSource | null {
	const result = asRecord(row) as AutomatioSearchResult | null;
	if (!result) return null;
	const rawUrl = typeof result.url === "string" ? redactApiKey(result.url, apiKey) : result.url;
	const url = usableUrl(rawUrl);
	if (!url) return null;
	const publishedDate = redactApiKey(cleanText(result.date), apiKey);
	const ageSeconds = toAgeSeconds(publishedDate);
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

/** Find Automatio API key through AuthStorage's unified refresh pipeline. */
export async function findApiKey(
	authStorage: AuthStorage,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	return (await authStorage.getApiKey("automatio", sessionId, { signal, baseUrl: AUTOMATIO_SEARCH_URL })) ?? null;
}

/** Exported for testing. Builds the Automatio search body from unified params. */
export function buildRequestBody(params: AutomatioSearchParams): Record<string, unknown> {
	return { query: params.query };
}

async function callAutomatioSearch(apiKey: string, params: AutomatioSearchParams): Promise<AutomatioSearchResponse> {
	let response: Response;
	try {
		response = await fetch(AUTOMATIO_SEARCH_URL, {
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
		throw new SearchProviderError("automatio", "Automatio request failed (network error or refused redirect)", 502);
	}

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("automatio", response.status, errorText);
		if (classified) throw classified;
		// The body is remote text that ends up in model-facing output; a key reflected in it must not.
		const redacted = redactApiKey(describeErrorBody(errorText, response.statusText), apiKey);
		throw new SearchProviderError(
			"automatio",
			`Automatio API error (${response.status}): ${truncateText(cleanText(redacted), MAX_ERROR_MESSAGE_CHARS)}`,
			response.status,
		);
	}

	const body = await response.json().catch(error => {
		if (error instanceof SyntaxError) malformedResponse("invalid JSON");
		throw error;
	});
	return parseSearchResponse(body);
}

/** Execute Automatio web search. */
export async function searchAutomatio(params: SearchParams): Promise<SearchResponse> {
	const automatioParams: AutomatioSearchParams = {
		query: params.query,
		signal: params.signal,
	};
	const apiKey = (await findApiKey(params.authStorage, params.sessionId, params.signal))?.trim();
	if (!apiKey) {
		throw new Error(
			'Automatio credentials not found. Set AUTOMATIO_API_KEY or configure an API key for provider "automatio".',
		);
	}

	const numResults = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const response = await callAutomatioSearch(apiKey, automatioParams);
	const sources: SearchSource[] = [];
	for (const row of response.results) {
		const source = toSource(row, apiKey);
		if (source) sources.push(source);
	}
	// A nonempty array with nothing citable is as broken as a missing one: throw so
	// the fallback chain runs. `results: []` stays a valid no-hit answer.
	if (response.results.length > 0 && sources.length === 0) malformedResponse("no result has an http(s) URL");

	return {
		provider: "automatio",
		sources: sources.slice(0, numResults),
		authMode: "api_key",
	};
}

/** Search provider for Automatio web search. Requires a user-provided API key. */
export class AutomatioProvider extends SearchProvider {
	readonly id = "automatio";
	readonly label = "Automatio";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.hasAuth("automatio") || !!getEnvApiKey("automatio");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchAutomatio(params);
	}
}
