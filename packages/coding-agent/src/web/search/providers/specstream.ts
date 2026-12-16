/**
 * SpecStream Web Search Provider
 *
 * Uses the SpecStream web search API on its fast tier. Requires a
 * SPECSTREAM_API_KEY or a stored "specstream" credential.
 */
import { type AuthStorage, getEnvApiKey } from "@gajae-code/ai/core";
import { sanitizeDisplayLine } from "@gajae-code/utils";
import type { SearchResponse, SearchSource } from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const SPECSTREAM_SEARCH_URL = "https://api.specstream.ai/v1/web-search";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
/** Cap on provider-supplied error text surfaced in fallback warnings and tool errors. */
const MAX_ERROR_MESSAGE_CHARS = 200;

export interface SpecStreamSearchParams {
	query: string;
	num_results?: number;
	signal?: AbortSignal;
}

interface SpecStreamSource {
	url?: string | null;
	title?: string | null;
	snippet?: string | null;
	highlights?: unknown;
	/** ISO date, or null when unknown. */
	published?: string | null;
}

interface SpecStreamSearchResponse {
	/** Rows are unvalidated; `toSource` keeps the usable ones. */
	sources: unknown[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

function malformedResponse(detail: string): never {
	throw new SearchProviderError("specstream", `SpecStream API returned malformed response body (${detail})`, 502);
}

/**
 * Validate a 2xx body. Results live under `data.sources`; a missing `data` object or a
 * non-array `sources` is a provider failure so the caller tries its fallback providers.
 */
function parseSearchResponse(value: unknown): SpecStreamSearchResponse {
	const record = asRecord(value);
	if (!record) malformedResponse("expected a JSON object");
	const data = asRecord(record.data);
	if (!data) malformedResponse("data must be an object");
	if (!Array.isArray(data.sources)) malformedResponse("data.sources must be an array");
	return { sources: data.sources };
}

function highlightsText(value: unknown): string {
	if (!Array.isArray(value)) return "";
	return value.filter((item): item is string => typeof item === "string").join(" ");
}

function sourceText(value: unknown): string {
	return typeof value === "string" ? sanitizeDisplayLine(value).replace(/\s+/g, " ").trim() : "";
}

/** Map one source row, or null when the row has no URL to cite. */
function toSource(row: unknown): SearchSource | null {
	const source = asRecord(row) as SpecStreamSource | null;
	if (!source) return null;
	const url = sourceText(source.url);
	if (!url) return null;
	const snippet = sourceText(source.snippet) || sourceText(highlightsText(source.highlights));
	const publishedDate = sourceText(source.published) || undefined;
	return {
		title: sourceText(source.title) || url,
		url,
		snippet: snippet || undefined,
		publishedDate,
		ageSeconds: dateToAgeSeconds(publishedDate),
	};
}

function getErrorMessage(value: unknown): string | null {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : null;
	}

	const record = asRecord(value);
	if (!record) return null;

	for (const key of ["error", "message", "detail"]) {
		const message = getErrorMessage(record[key]);
		if (message) return message;
	}

	return null;
}

/** Collapse whitespace and control characters in remote error text and cap its length. */
function boundErrorMessage(text: string): string {
	const collapsed = text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
	if (collapsed.length <= MAX_ERROR_MESSAGE_CHARS) return collapsed;
	return `${collapsed.slice(0, MAX_ERROR_MESSAGE_CHARS - 1)}…`;
}

/** Find SpecStream API key through AuthStorage's unified refresh pipeline. */
export async function findApiKey(
	authStorage: AuthStorage,
	sessionId: string | undefined,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	return (await authStorage.getApiKey("specstream", sessionId, { signal })) ?? null;
}

/** Exported for testing. Builds the SpecStream request URL from unified params. */
export function buildRequestUrl(params: SpecStreamSearchParams): string {
	const url = new URL(SPECSTREAM_SEARCH_URL);
	url.searchParams.set("q", params.query);
	url.searchParams.set("num", String(clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS)));
	url.searchParams.set("speed", "fast");
	return url.toString();
}

async function callSpecStreamSearch(apiKey: string, params: SpecStreamSearchParams): Promise<SpecStreamSearchResponse> {
	const response = await fetch(buildRequestUrl(params), {
		method: "GET",
		headers: {
			Accept: "application/json",
			Authorization: `Bearer ${apiKey}`,
		},
		signal: withHardTimeout(params.signal, "api"),
	});

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("specstream", response.status, errorText);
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
		throw new SearchProviderError(
			"specstream",
			`SpecStream API error (${response.status}): ${boundErrorMessage(message)}`,
			response.status,
		);
	}

	const body = await response.json().catch(error => {
		if (error instanceof SyntaxError) malformedResponse("invalid JSON");
		throw error;
	});
	return parseSearchResponse(body);
}

/** Execute SpecStream web search. */
export async function searchSpecStream(params: SearchParams): Promise<SearchResponse> {
	const specStreamParams: SpecStreamSearchParams = {
		query: params.query,
		num_results: params.numSearchResults ?? params.limit,
		signal: params.signal,
	};
	const apiKey = await findApiKey(params.authStorage, params.sessionId, params.signal);
	if (!apiKey) {
		throw new Error(
			'SpecStream credentials not found. Set SPECSTREAM_API_KEY or configure an API key for provider "specstream".',
		);
	}

	const numResults = clampNumResults(specStreamParams.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const response = await callSpecStreamSearch(apiKey, specStreamParams);
	const sources: SearchSource[] = [];
	for (const row of response.sources) {
		const source = toSource(row);
		if (source) sources.push(source);
	}
	// A nonempty array with nothing citable is as broken as a missing one: throw so
	// the fallback chain runs. `sources: []` stays a valid no-hit answer.
	if (response.sources.length > 0 && sources.length === 0) malformedResponse("no source has a URL");

	return {
		provider: "specstream",
		sources: sources.slice(0, numResults),
		authMode: "api_key",
	};
}

/** Search provider for SpecStream web search. */
export class SpecStreamProvider extends SearchProvider {
	readonly id = "specstream";
	readonly label = "SpecStream";

	isAvailable(authStorage: AuthStorage): boolean {
		return authStorage.hasAuth("specstream") || !!getEnvApiKey("specstream");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchSpecStream(params);
	}
}
