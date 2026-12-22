/**
 * Context.dev Web Search Provider
 *
 * Calls the Context.dev search API with a user-provided API key and maps result
 * snippets into the unified SearchResponse shape. Requires CONTEXT_DEV_API_KEY
 * or a stored "contextdev" credential. Keyless trial access is intentionally
 * not used: shipped integrations must run on the caller's own key.
 */
import { type AuthStorage, getEnvApiKey } from "@gajae-code/ai/core";
import type { SearchResponse, SearchSource } from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const CONTEXT_DEV_SEARCH_URL = "https://api.context.dev/v1/search";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Cap on provider-supplied error text surfaced in fallback warnings and tool errors. */
const MAX_ERROR_MESSAGE_CHARS = 200;
/** Whitespace, control, and format characters that remote text must not carry through. */
const UNSAFE_TEXT_RUN = /[\s\p{Cc}\p{Cf}]+/gu;
const UNSAFE_URL_CHAR = /[\s\p{Cc}\p{Cf}]/u;

/** Map our recency filter to a lookback window for Context.dev's date.from filter. */
const RECENCY_DAYS: Record<"day" | "week" | "month" | "year", number> = {
	day: 1,
	week: 7,
	month: 30,
	year: 365,
};

export interface ContextDevSearchParams {
	query: string;
	num_results?: number;
	recency?: "day" | "week" | "month" | "year";
	signal?: AbortSignal;
}

interface ContextDevSearchResult {
	title?: string | null;
	url?: string | null;
	description?: string | null;
	/** ISO 8601 publication timestamp, when known. */
	published_at?: string | null;
}

interface ContextDevSearchResponse {
	/** Rows are unvalidated; `toSource` keeps the usable ones. */
	results: unknown[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null) return null;
	return value as Record<string, unknown>;
}

function malformedResponse(detail: string): never {
	throw new SearchProviderError("contextdev", `Context.dev API returned malformed response body (${detail})`, 502);
}

/**
 * Validate a 2xx body. A missing, null, or non-array `results` is a provider failure,
 * so the caller tries its fallback providers; `results: []` is a real no-hit answer.
 */
function parseSearchResponse(value: unknown): ContextDevSearchResponse {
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
	const result = asRecord(row) as ContextDevSearchResult | null;
	if (!result) return null;
	const url = usableUrl(result.url);
	if (!url) return null;
	const publishedDate = cleanText(result.published_at);
	const ageSeconds = dateToAgeSeconds(publishedDate);
	return {
		title: cleanText(result.title) || url,
		url,
		snippet: cleanText(result.description) || undefined,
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

/** Find Context.dev API key through AuthStorage's unified refresh pipeline. */
export async function findApiKey(
	authStorage: AuthStorage,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	return (await authStorage.getApiKey("contextdev", sessionId, { signal, baseUrl: CONTEXT_DEV_SEARCH_URL })) ?? null;
}

/** Exported for testing. Builds the Context.dev request body from unified params. */
export function buildRequestBody(params: ContextDevSearchParams, now: Date = new Date()): Record<string, unknown> {
	const body: Record<string, unknown> = {
		query: params.query,
		limit: clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	};
	if (params.recency) {
		// Send the full timestamp: a date-only cutoff widens the window to 00:00 UTC.
		const since = new Date(now.getTime() - RECENCY_DAYS[params.recency] * DAY_MS).toISOString();
		body.index = { id: "web", date: { from: since } };
	}
	return body;
}

async function callContextDevSearch(apiKey: string, params: ContextDevSearchParams): Promise<ContextDevSearchResponse> {
	const response = await fetch(CONTEXT_DEV_SEARCH_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify(buildRequestBody(params)),
		// A followed redirect can forward this keyed POST to another target; fail closed instead.
		redirect: "error",
		signal: withHardTimeout(params.signal, "api"),
	});

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("contextdev", response.status, errorText);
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
			"contextdev",
			`Context.dev API error (${response.status}): ${boundErrorMessage(redacted)}`,
			response.status,
		);
	}

	const body = await response.json().catch(error => {
		if (error instanceof SyntaxError) malformedResponse("invalid JSON");
		throw error;
	});
	return parseSearchResponse(body);
}

/** Execute Context.dev web search. */
export async function searchContextDev(params: SearchParams): Promise<SearchResponse> {
	const contextDevParams: ContextDevSearchParams = {
		query: params.query,
		num_results: params.numSearchResults ?? params.limit,
		recency: params.recency,
		signal: params.signal,
	};
	const apiKey = await findApiKey(params.authStorage, params.sessionId, params.signal);
	if (!apiKey) {
		throw new Error(
			'Context.dev credentials not found. Set CONTEXT_DEV_API_KEY or configure an API key for provider "contextdev".',
		);
	}

	const numResults = clampNumResults(contextDevParams.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const response = await callContextDevSearch(apiKey, contextDevParams);
	const sources: SearchSource[] = [];
	for (const row of response.results) {
		const source = toSource(row);
		if (source) sources.push(source);
	}
	// A nonempty array with nothing citable is as broken as a missing one: throw so
	// the fallback chain runs. `results: []` stays a valid no-hit answer.
	if (response.results.length > 0 && sources.length === 0) malformedResponse("no result has an http(s) URL");

	return {
		provider: "contextdev",
		sources: sources.slice(0, numResults),
		authMode: "api_key",
	};
}

/** Search provider for Context.dev web search. Requires a user-provided API key. */
export class ContextDevProvider extends SearchProvider {
	readonly id = "contextdev";
	readonly label = "Context.dev";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.hasAuth("contextdev") || !!getEnvApiKey("contextdev");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchContextDev(params);
	}
}
