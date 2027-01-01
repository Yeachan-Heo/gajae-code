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
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const OLOSTEP_SEARCH_URL = "https://api.olostep.com/v1/searches";
const DEFAULT_NUM_RESULTS = 10;
/** The API rejects a larger limit. */
const MAX_NUM_RESULTS = 25;
/** Descriptions can hold long page extracts; keep each result to a readable snippet. */
const MAX_SNIPPET_CHARS = 2000;
/** Cap on provider-supplied error text surfaced in fallback warnings and tool errors. */
const MAX_ERROR_MESSAGE_CHARS = 200;
/** Whitespace, control, and format characters that remote text must not carry through. */
const UNSAFE_TEXT_RUN = /[\s\p{Cc}\p{Cf}]+/gu;
const UNSAFE_URL_CHAR = /[\s\p{Cc}\p{Cf}]/u;
const REDACTED_KEY = "[redacted]";
/** Generic suffix for error shapes that must not echo provider-supplied text. */
const GENERIC_ERROR_MESSAGE = "unexpected error response";
/** Bound decode passes used to detect percent- or JSON-encoded key reflections. */
const MAX_KEY_DECODE_DEPTH = 8;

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

function asRecord(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "object" || value === null) return null;
	return value as Record<string, unknown>;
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

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Match one UTF-8 percent-encoded byte with either hex digit case. */
function percentBytePattern(byte: number): string {
	const hex = byte.toString(16).padStart(2, "0");
	const digits = Array.from(hex, digit => (/[a-f]/.test(digit) ? `[${digit}${digit.toUpperCase()}]` : digit));
	return `%${digits.join("")}`;
}

/** Match one API key character either literally or percent-encoded as UTF-8 bytes. */
function encodedKeyCharPattern(char: string): string {
	const literal = escapeRegExp(char);
	const encoded = Array.from(new TextEncoder().encode(char), percentBytePattern).join("");
	const alternatives = [literal, encoded];
	if (char === " ") alternatives.push("\\+");
	return `(?:${alternatives.join("|")})`;
}

function encodedApiKeyPattern(apiKey: string): RegExp {
	return new RegExp(Array.from(apiKey, encodedKeyCharPattern).join(""), "g");
}

/** Decode one pass of valid percent escapes without throwing on malformed input. */
function decodePercentEscapes(text: string): string {
	return text.replace(/(?:%[0-9a-fA-F]{2})+/g, sequence => {
		try {
			return decodeURIComponent(sequence);
		} catch {
			return sequence;
		}
	});
}

/** Decode one pass of valid JSON string escapes without throwing on malformed input. */
function decodeJsonEscapes(text: string): string {
	return text.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (match, hex: string, simple: string) => {
		if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
		switch (simple) {
			case "b":
				return "\b";
			case "f":
				return "\f";
			case "n":
				return "\n";
			case "r":
				return "\r";
			case "t":
				return "\t";
			case '"':
				return '"';
			case "\\":
				return "\\";
			case "/":
				return "/";
			default:
				return match;
		}
	});
}

/** True when the text, or any percent- or JSON-decoded form, contains the API key. */
function containsEncodedApiKey(text: string, apiKey: string): boolean {
	let current = text;
	for (let pass = 0; pass < MAX_KEY_DECODE_DEPTH; pass++) {
		if (current.includes(apiKey)) return true;
		const decoded = decodeJsonEscapes(decodePercentEscapes(current));
		if (decoded === current) return false;
		current = decoded;
	}
	// Fail closed if the decoding budget is exhausted with percent escapes remaining.
	return current.includes(apiKey) || current.includes("%");
}

/** Replace exact, percent-encoded, and JSON-escaped occurrences of the API key in provider-controlled text. */
function redactApiKey(text: string, apiKey: string): string {
	let redacted = text.split(apiKey).join(REDACTED_KEY);
	redacted = redacted.replace(encodedApiKeyPattern(apiKey), REDACTED_KEY);
	// Fail closed on deeper or partial encodings the per-character matcher misses.
	if (containsEncodedApiKey(redacted, apiKey)) return REDACTED_KEY;
	return redacted;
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

	for (const key of ["detail", "message", "error", "title", "msg"]) {
		const message = getErrorMessage(record[key]);
		if (message) return message;
	}

	return null;
}

/** Cap text at `maxChars`, cutting on code points so a surrogate pair is never split. */
function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const chars = Array.from(text);
	return chars.length <= maxChars ? text : `${chars.slice(0, maxChars - 1).join("")}…`;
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
		let message = errorText.trim();
		if (message.length === 0) {
			message = response.statusText || GENERIC_ERROR_MESSAGE;
		} else {
			let parsed: unknown;
			let isJson = true;
			try {
				parsed = JSON.parse(errorText);
			} catch {
				isJson = false;
			}
			if (isJson) {
				// Never echo an unrecognized JSON shape: escape sequences in the raw
				// body can hide a reflected credential from the redactor. Keep only a
				// parsed recognized error field, otherwise fall back to a generic status.
				message = getErrorMessage(parsed) || response.statusText || GENERIC_ERROR_MESSAGE;
			}
		}
		// The body is remote text that ends up in model-facing output; a key reflected in it must not.
		const redacted = redactApiKey(message, apiKey);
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
