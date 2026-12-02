/**
 * Google Gemini Web Search Provider
 *
 * Supports native Gemini web search via the Generative Language REST API.
 * Auth is resolved through API key environment variables.
 */

import type {
	ActiveSearchModelContext,
	ActiveSearchModelCredentials,
	SearchCitation,
	SearchResponse,
	SearchSource,
} from "../../../web/search/types";
import { SearchProviderError } from "../../../web/search/types";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const DEFAULT_MODEL = "gemini-2.5-flash";



function isGenerativeLanguageWire(api: string): boolean {
	return api === "google-generative-ai" || api === "google-generative-language" || api === "gemini-wire";
}

function isGoogleWire(api: string): boolean {
	return isGenerativeLanguageWire(api) || api === "google-vertex";
}

const OFFICIAL_GEMINI_HOSTS = new Set([
	"generativelanguage.googleapis.com",
]);
const CANONICAL_GEMINI_PROVIDERS = new Set(["google", "gemini"]);

function isOfficialGeminiBaseUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl?.trim()) return true;
	try {
		const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
		return OFFICIAL_GEMINI_HOSTS.has(host);
	} catch {
		return false;
	}
}

function isCustomGeminiContext(ctx: ActiveSearchModelContext | undefined): boolean {
	if (!ctx || !isGoogleWire(ctx.api)) return false;
	if (ctx.ownerAuthOverride) return true;
	if (!isOfficialGeminiBaseUrl(ctx.baseUrl)) return true;
	const provider = ctx.provider.toLowerCase();
	return Boolean(ctx.resolveCredentials && !CANONICAL_GEMINI_PROVIDERS.has(provider));
}

function isCustomGenerativeLanguageContext(ctx: ActiveSearchModelContext | undefined): boolean {
	return isGenerativeLanguageWire(ctx?.api ?? "") && isCustomGeminiContext(ctx);
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
	const normalized = name.toLowerCase();
	return Object.keys(headers).some(key => key.toLowerCase() === normalized);
}

interface GeminiToolParams {
	google_search?: Record<string, unknown>;
	code_execution?: Record<string, unknown>;
	url_context?: Record<string, unknown>;
}



export function buildGeminiRequestTools(params: GeminiToolParams): Array<Record<string, Record<string, unknown>>> {
	const tools: Array<Record<string, Record<string, unknown>>> = [{ googleSearch: params.google_search ?? {} }];
	if (params.code_execution !== undefined) {
		tools.push({ codeExecution: params.code_execution });
	}
	if (params.url_context !== undefined) {
		tools.push({ urlContext: params.url_context });
	}
	return tools;
}



/** Gemini grounding metadata for web search results. */
interface GeminiGroundingChunk {
	web?: {
		uri?: string;
		title?: string;
	};
}

interface GeminiGroundingSupport {
	segment?: {
		startIndex?: number;
		endIndex?: number;
		text?: string;
	};
	groundingChunkIndices?: number[];
	confidenceScores?: number[];
}

interface GeminiGroundingMetadata {
	groundingChunks?: GeminiGroundingChunk[];
	groundingSupports?: GeminiGroundingSupport[];
	webSearchQueries?: string[];
}



/**
 * Native Gemini web search over the public Generative Language REST API
 * (`{baseUrl}/v1beta/models/{model}:generateContent`), reusing the ACTIVE
 * model's own API key + baseUrl. This is the "native search over a proxy" path
 * for Generative Language wire models. Distinct from {@link searchGemini},
 * which speaks the Cloud Code Assist API with OAuth.
 */
async function searchGeminiViaGenerativeLanguage(params: SearchParams): Promise<SearchResponse> {
	const ctx = params.activeModelContext;
	if (!ctx) throw new SearchProviderError("gemini", "Gemini web search requires active model context", 400);
	const activeCredentials: ActiveSearchModelCredentials = ctx.resolveCredentials
		? await ctx.resolveCredentials({ sessionId: params.sessionId, signal: params.signal })
		: {
				apiKey: await params.authStorage.getApiKey(ctx.provider, params.sessionId, {
					baseUrl: ctx.baseUrl,
					modelId: ctx.modelId,
					signal: params.signal,
				}),
				headers: ctx.headers,
			};
	const apiKey = activeCredentials.apiKey;
	const headers = { ...(activeCredentials.headers ?? ctx.headers ?? {}) };
	if (apiKey && !hasHeader(headers, "x-goog-api-key")) headers["x-goog-api-key"] = apiKey;
	if (!apiKey && !hasHeader(headers, "x-goog-api-key")) {
		throw new SearchProviderError("gemini", `No credentials for ${ctx.provider}`, 401);
	}

	const model = ctx.wireModelId ?? ctx.modelId;
	const base = (ctx.baseUrl ?? "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
	// Respect an already-versioned active baseUrl (e.g. a proxy exposing `…/v1beta`)
	// instead of double-appending the version segment.
	const versionedBase = /\/v1(beta|alpha)?$/.test(base) ? base : `${base}/v1beta`;
	const url = `${versionedBase}/models/${encodeURIComponent(model)}:generateContent`;
	const systemPrompt = params.systemPrompt?.toWellFormed();
	const body: Record<string, unknown> = {
		contents: [{ role: "user", parts: [{ text: params.query }] }],
		tools: buildGeminiRequestTools({ google_search: params.googleSearch }),
		...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
	};
	if (params.maxOutputTokens !== undefined || params.temperature !== undefined) {
		const generationConfig: Record<string, number> = {};
		if (params.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = params.maxOutputTokens;
		if (params.temperature !== undefined) generationConfig.temperature = params.temperature;
		body.generationConfig = generationConfig;
	}

	const response = await fetch(url, {
		method: "POST",
		headers: {
			...headers,
			...(hasHeader(headers, "content-type") ? {} : { "Content-Type": "application/json" }),
		},
		body: JSON.stringify(body),
		signal: withHardTimeout(params.signal, "llm"),
	});
	const text = await response.text();
	if (!response.ok) {
		const classified = classifyProviderHttpError("gemini", response.status, text);
		if (classified) throw classified;
		throw new SearchProviderError("gemini", `Gemini API error (${response.status}): ${text}`, response.status);
	}

	const json = text ? JSON.parse(text) : {};
	const candidate = json.candidates?.[0];
	const grounding: GeminiGroundingMetadata | undefined = candidate?.groundingMetadata;
	const answer = (candidate?.content?.parts ?? []).map((part: { text?: string }) => part.text ?? "").join("");

	const sources: SearchSource[] = [];
	const citations: SearchCitation[] = [];
	const searchQueries: string[] = [];
	const seenUrls = new Set<string>();
	const chunks = grounding?.groundingChunks ?? [];
	for (const grChunk of chunks) {
		const uri = grChunk.web?.uri;
		if (uri && !seenUrls.has(uri)) {
			seenUrls.add(uri);
			sources.push({ title: grChunk.web?.title ?? uri, url: uri });
		}
	}
	for (const support of grounding?.groundingSupports ?? []) {
		const citedText = support.segment?.text;
		for (const idx of support.groundingChunkIndices ?? []) {
			const uri = chunks[idx]?.web?.uri;
			if (uri) citations.push({ url: uri, title: chunks[idx]?.web?.title ?? uri, citedText });
		}
	}
	for (const q of grounding?.webSearchQueries ?? []) {
		if (!searchQueries.includes(q)) searchQueries.push(q);
	}

	if (sources.length === 0) {
		throw new SearchProviderError("gemini", "Gemini native search returned no grounding sources", 424);
	}
	const limit = params.numSearchResults ?? params.limit;
	return {
		provider: "gemini",
		answer: answer || undefined,
		sources: limit && sources.length > limit ? sources.slice(0, limit) : sources,
		citations: citations.length > 0 ? citations : undefined,
		searchQueries: searchQueries.length > 0 ? searchQueries : undefined,
		model: json.modelVersion ?? model,
	};
}

/** Search provider for Google Gemini web search. */
export class GeminiProvider extends SearchProvider {
	readonly id = "gemini";
	readonly label = "Gemini";

	isAvailable(): boolean {
		// Gemini web search now requires an active model context (Generative Language API key).
		// It is not available through the provider chain without a context.
		// All requests must come through an explicitly selected active model.
		return false;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		const ctx = params.activeModelContext;
		// Gemini web search now only supports Generative Language API (via active model context).
		if (!ctx || !isGenerativeLanguageWire(ctx.api)) {
			return Promise.reject(
				new SearchProviderError(
					"gemini",
					"Gemini web search requires an active Generative Language model (google provider)",
					400,
				),
			);
		}
		return searchGeminiViaGenerativeLanguage(params);
	}
}
