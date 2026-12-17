/**
 * Sofya Web Search Provider
 *
 * Calls the Sofya search API and maps result snippets into the unified
 * SearchResponse shape. Requires a SOFYA_API_KEY or stored "sofya" credential.
 */
import { type AuthStorage, getEnvApiKey } from "@gajae-code/ai/core";
import type { SearchResponse, SearchSource } from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const SOFYA_SEARCH_URL = "https://sofya.co/v1/search";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
/** Cap on provider-supplied error text surfaced in fallback warnings and tool errors. */
const MAX_ERROR_MESSAGE_CHARS = 200;
/** Whitespace, control, and format characters that remote text must not carry through. */
const UNSAFE_TEXT_RUN = /[\s\p{Cc}\p{Cf}]+/gu;
const UNSAFE_URL_CHAR = /[\s\p{Cc}\p{Cf}]/u;

export interface SofyaSearchParams {
	query: string;
	num_results?: number;
	recency?: "day" | "week" | "month" | "year";
	signal?: AbortSignal;
}

interface SofyaSearchResult {
	title?: string | null;
	url?: string | null;
	/** Result snippet; `content` carries the same text when `description` is null. */
	description?: string | null;
	content?: string | null;
	/** Publication date (YYYY-MM-DD), when known. */
	published_date?: string | null;
}

interface SofyaSearchResponse {
	/** Rows are unvalidated; `toSource` keeps the usable ones. */
	results: unknown[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null) return null;
	return value as Record<string, unknown>;
}

function malformedResponse(detail: string): never {
	throw new SearchProviderError("sofya", `Sofya API returned malformed response body (${detail})`, 502);
}

/**
 * Validate a 2xx body. A missing, null, or non-array `results` is a provider failure,
 * so the caller tries its fallback providers; `results: []` is a real no-hit answer.
 */
function parseSearchResponse(value: unknown): SofyaSearchResponse {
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
 * Accept only absolute http(s) URLs free of whitespace and control characters, and
 * return the parsed form, so a slashless `https:host/path` cannot be read as a
 * relative reference by whatever resolves the citation later.
 */
function usableUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length === 0 || UNSAFE_URL_CHAR.test(value)) return null;
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return null;
	}
	return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
}

/** Map one result row to a source, or null when the row has no http(s) URL to cite. */
function toSource(row: unknown): SearchSource | null {
	const result = asRecord(row) as SofyaSearchResult | null;
	if (!result) return null;
	const url = usableUrl(result.url);
	if (!url) return null;
	const publishedDate = cleanText(result.published_date);
	const ageSeconds = dateToAgeSeconds(publishedDate);
	return {
		title: cleanText(result.title) || url,
		url,
		snippet: cleanText(result.description) || cleanText(result.content) || undefined,
		publishedDate: ageSeconds === undefined ? undefined : publishedDate,
		ageSeconds,
	};
}

function getErrorMessage(value: unknown): string | null {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : null;
	}

	// Validation errors (422) carry `detail` as a list of `{ loc, msg }` entries.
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

	for (const key of ["detail", "msg", "message", "error"]) {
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

/** Find Sofya API key through AuthStorage's unified refresh pipeline. */
export async function findApiKey(
	authStorage: AuthStorage,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	return (await authStorage.getApiKey("sofya", sessionId, { signal, baseUrl: SOFYA_SEARCH_URL })) ?? null;
}

/** Exported for testing. Builds the Sofya request body from unified params. */
export function buildRequestBody(params: SofyaSearchParams): Record<string, unknown> {
	const body: Record<string, unknown> = {
		query: params.query,
		max_results: clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
		search_depth: "snippets",
	};
	// Recency is a pure time filter: `topic` stays at its general default.
	if (params.recency) body.freshness = params.recency;
	return body;
}

async function callSofyaSearch(apiKey: string, params: SofyaSearchParams): Promise<SofyaSearchResponse> {
	const response = await fetch(SOFYA_SEARCH_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		body: JSON.stringify(buildRequestBody(params)),
		signal: withHardTimeout(params.signal, "api"),
	});

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("sofya", response.status, errorText);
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
			"sofya",
			`Sofya API error (${response.status}): ${boundErrorMessage(redacted)}`,
			response.status,
		);
	}

	return parseSearchResponse(await response.json());
}

/** Execute Sofya web search. */
export async function searchSofya(params: SearchParams): Promise<SearchResponse> {
	const sofyaParams: SofyaSearchParams = {
		query: params.query,
		num_results: params.numSearchResults ?? params.limit,
		recency: params.recency,
		signal: params.signal,
	};
	const apiKey = await findApiKey(params.authStorage, params.sessionId, params.signal);
	if (!apiKey) {
		throw new Error('Sofya credentials not found. Set SOFYA_API_KEY or configure an API key for provider "sofya".');
	}

	const numResults = clampNumResults(sofyaParams.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const response = await callSofyaSearch(apiKey, sofyaParams);
	const sources: SearchSource[] = [];
	for (const row of response.results) {
		const source = toSource(row);
		if (source) sources.push(source);
	}
	// A nonempty array with nothing citable is as broken as a missing one: throw so
	// the fallback chain runs. `results: []` stays a valid no-hit answer.
	if (response.results.length > 0 && sources.length === 0) malformedResponse("no result has an http(s) URL");

	return {
		provider: "sofya",
		sources: sources.slice(0, numResults),
		authMode: "api_key",
	};
}

/** Search provider for Sofya web search. */
export class SofyaProvider extends SearchProvider {
	readonly id = "sofya";
	readonly label = "Sofya";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.hasAuth("sofya") || !!getEnvApiKey("sofya");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchSofya(params);
	}
}
