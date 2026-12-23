/**
 * TinyFish Web Search Provider
 *
 * Calls the TinyFish Search API with a user-provided API key and maps result
 * snippets into the unified SearchResponse shape. Requires TINYFISH_API_KEY
 * or a stored "tinyfish" credential.
 */
import { type AuthStorage, getEnvApiKey } from "@gajae-code/ai/core";
import type { SearchResponse, SearchSource } from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const TINYFISH_SEARCH_URL = "https://api.search.tinyfish.ai/";
/** Identifies Gajae-Code traffic to TinyFish; carries no user data. */
const TINYFISH_CLIENT_NAME = "gajae-code";
/** One results page holds up to 10 rows and the API takes no count parameter. */
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 10;
/** The API rejects queries longer than this many characters. */
const MAX_QUERY_CHARS = 2000;
/** Cap on provider-supplied error text surfaced in fallback warnings and tool errors. */
const MAX_ERROR_MESSAGE_CHARS = 200;
/** Whitespace, control, and format characters that remote text must not carry through. */
const UNSAFE_TEXT_RUN = /[\s\p{Cc}\p{Cf}]+/gu;
const UNSAFE_URL_CHAR = /[\s\p{Cc}\p{Cf}]/u;

/** Map our recency filter to TinyFish's recency_minutes window. */
const RECENCY_MINUTES: Record<"day" | "week" | "month" | "year", number> = {
	day: 24 * 60,
	week: 7 * 24 * 60,
	month: 30 * 24 * 60,
	year: 365 * 24 * 60,
};

export interface TinyFishSearchParams {
	query: string;
	num_results?: number;
	recency?: "day" | "week" | "month" | "year";
	signal?: AbortSignal;
}

interface TinyFishSearchResult {
	title?: string | null;
	url?: string | null;
	snippet?: string | null;
	/** Publication date, present for news and some web results. */
	date?: string | null;
}

interface TinyFishSearchResponse {
	/** Rows are unvalidated; `toSource` keeps the usable ones. */
	results: unknown[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null) return null;
	return value as Record<string, unknown>;
}

function malformedResponse(detail: string): never {
	throw new SearchProviderError("tinyfish", `TinyFish API returned malformed response body (${detail})`, 502);
}

/**
 * Validate a 2xx body. A missing, null, or non-array `results` is a provider failure,
 * so the caller tries its fallback providers; `results: []` is a real no-hit answer.
 */
function parseSearchResponse(value: unknown): TinyFishSearchResponse {
	const record = asRecord(value);
	if (!record || Array.isArray(record)) malformedResponse("expected a JSON object");
	if (!Array.isArray(record.results)) malformedResponse("results must be an array");
	return { results: record.results };
}

/** Collapse whitespace, control, and format characters in remote text to single spaces. */
function cleanText(value: unknown): string {
	return typeof value === "string" ? value.replace(UNSAFE_TEXT_RUN, " ").trim() : "";
}

/**
 * Accept only absolute credential-free http(s) URLs without whitespace or control
 * characters, and return the parsed form, so a slashless `https:host/path` cannot
 * be read as a relative reference and embedded userinfo never reaches citations.
 */
function usableUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length === 0 || UNSAFE_URL_CHAR.test(value)) return null;
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return null;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
	if (parsed.username || parsed.password) return null;
	return parsed.href;
}

/** Map one result row to a source, or null when the row has no http(s) URL to cite. */
function toSource(row: unknown): SearchSource | null {
	const result = asRecord(row) as TinyFishSearchResult | null;
	if (!result) return null;
	const url = usableUrl(result.url);
	if (!url) return null;
	const publishedDate = cleanText(result.date);
	const ageSeconds = dateToAgeSeconds(publishedDate);
	return {
		title: cleanText(result.title) || url,
		url,
		snippet: cleanText(result.snippet) || undefined,
		publishedDate: ageSeconds === undefined ? undefined : publishedDate,
		ageSeconds,
	};
}

function getErrorMessage(value: unknown): string | null {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : null;
	}

	if (Array.isArray(value)) {
		const messages: string[] = [];
		for (const entry of value) {
			const message = getErrorMessage(entry);
			if (message) messages.push(message);
		}
		return messages.length > 0 ? messages.join("; ") : null;
	}

	const record = asRecord(value);
	if (!record) return null;

	for (const key of ["message", "error", "detail", "msg", "error_code"]) {
		const message = getErrorMessage(record[key]);
		if (message) return message;
	}

	return null;
}

/** Collapse whitespace and control characters in remote error text and cap its length. */
function boundErrorMessage(text: string): string {
	const collapsed = cleanText(text);
	if (collapsed.length <= MAX_ERROR_MESSAGE_CHARS) return collapsed;
	return `${collapsed.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…`;
}

/** Find TinyFish API key through AuthStorage's unified refresh pipeline. */
export async function findApiKey(
	authStorage: AuthStorage,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	return (await authStorage.getApiKey("tinyfish", sessionId, { signal, baseUrl: TINYFISH_SEARCH_URL })) ?? null;
}

/** Exported for testing. Builds the TinyFish search URL from unified params. */
export function buildRequestUrl(params: TinyFishSearchParams): string {
	const url = new URL(TINYFISH_SEARCH_URL);
	// Cut on code points so a surrogate pair is never split.
	url.searchParams.set("query", Array.from(params.query).slice(0, MAX_QUERY_CHARS).join(""));
	if (params.recency) url.searchParams.set("recency_minutes", String(RECENCY_MINUTES[params.recency]));
	return url.href;
}

async function callTinyFishSearch(apiKey: string, params: TinyFishSearchParams): Promise<TinyFishSearchResponse> {
	let response: Response;
	try {
		response = await fetch(buildRequestUrl(params), {
			method: "GET",
			headers: {
				Accept: "application/json",
				"X-API-Key": apiKey,
				"X-TF-Client-Name": TINYFISH_CLIENT_NAME,
			},
			// A followed redirect would forward the X-API-Key header; fail closed instead.
			redirect: "error",
			signal: withHardTimeout(params.signal, "api"),
		});
	} catch (error) {
		if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) throw error;
		// fetch errors embed the request URL, which carries the whole query; keep them out of output.
		throw new SearchProviderError("tinyfish", "TinyFish request failed (network error or refused redirect)", 502);
	}

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("tinyfish", response.status, errorText);
		if (classified) throw classified;
		let message = errorText.trim();
		if (message.length === 0) {
			message = response.statusText;
		} else {
			try {
				message = getErrorMessage(JSON.parse(errorText)) ?? message;
			} catch {
				// Keep raw text fallback.
			}
		}
		// The body is remote text that ends up in model-facing output; a key reflected in it must not.
		const redacted = message.split(apiKey).join("[redacted]");
		throw new SearchProviderError(
			"tinyfish",
			`TinyFish API error (${response.status}): ${boundErrorMessage(redacted)}`,
			response.status,
		);
	}

	const body = await response.json().catch(error => {
		if (error instanceof SyntaxError) malformedResponse("invalid JSON");
		throw error;
	});
	return parseSearchResponse(body);
}

/** Execute TinyFish web search. */
export async function searchTinyFish(params: SearchParams): Promise<SearchResponse> {
	const tinyFishParams: TinyFishSearchParams = {
		query: params.query,
		num_results: params.numSearchResults ?? params.limit,
		recency: params.recency,
		signal: params.signal,
	};
	const apiKey = (await findApiKey(params.authStorage, params.sessionId, params.signal))?.trim();
	if (!apiKey) {
		throw new Error(
			'TinyFish credentials not found. Set TINYFISH_API_KEY or configure an API key for provider "tinyfish".',
		);
	}

	const numResults = clampNumResults(tinyFishParams.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const response = await callTinyFishSearch(apiKey, tinyFishParams);
	const sources: SearchSource[] = [];
	for (const row of response.results) {
		const source = toSource(row);
		if (source) sources.push(source);
	}
	// A nonempty array with nothing citable is as broken as a missing one: throw so
	// the fallback chain runs. `results: []` stays a valid no-hit answer.
	if (response.results.length > 0 && sources.length === 0) malformedResponse("no result has an http(s) URL");

	return {
		provider: "tinyfish",
		sources: sources.slice(0, numResults),
		authMode: "api_key",
	};
}

/** Search provider for TinyFish web search. Requires a user-provided API key. */
export class TinyFishProvider extends SearchProvider {
	readonly id = "tinyfish";
	readonly label = "TinyFish";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.hasAuth("tinyfish") || !!getEnvApiKey("tinyfish");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchTinyFish(params);
	}
}
