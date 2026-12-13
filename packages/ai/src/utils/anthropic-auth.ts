/**
 * Anthropic Authentication
 *
 * Thin helper for turning an already-resolved API key into the request-shaping
 * config consumed by {@link buildAnthropicSearchHeaders} / {@link buildAnthropicUrl}.
 *
 * Credential storage and refresh live in `AuthStorage` — call
 * {@link resolveAnthropicBaseUrl} first and use the same base URL for
 * credential selection and {@link buildAnthropicAuthConfig}.
 */
import { assertEndpointConfiguration, type EndpointConfiguration, readEndpointConfiguration } from "@gajae-code/utils";
import {
	buildAnthropicMessagesUrl,
	buildAnthropicHeaders as buildProviderAnthropicHeaders,
} from "../providers/anthropic";
import { isFoundryEnabled } from "./foundry";

/** Auth configuration for Anthropic */
export interface AnthropicAuthConfig {
	apiKey: string;
	baseUrl: string;
	isOAuth: boolean;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";

function normalizeBaseUrl(baseUrl: string | undefined): string | undefined {
	const trimmed = baseUrl?.trim();
	if (!trimmed) {
		return undefined;
	}
	// Trim slashes from the path only: a slash inside a signed query is data.
	const suffixStart = trimmed.search(/[?#]/);
	if (suffixStart === -1) {
		return trimmed.replace(/\/+$/, "");
	}
	return `${trimmed.slice(0, suffixStart).replace(/\/+$/, "")}${trimmed.slice(suffixStart)}`;
}

/**
 * Resolve the Anthropic base URL from the environment.
 *
 * Trusted sources only: the result becomes the request URL that carries the
 * Anthropic API key / OAuth token, so whatever can set it can redirect
 * authenticated traffic. `$env` merges the caller's `cwd/.env`, so reading it
 * there would let repository content choose where credentials are sent.
 */
export function resolveAnthropicBaseUrlFromEnv(endpointConfiguration?: EndpointConfiguration): string | undefined {
	if (isFoundryEnabled(endpointConfiguration)) {
		const foundryBaseUrl = normalizeBaseUrl(readEndpointConfiguration(endpointConfiguration, "FOUNDRY_BASE_URL"));
		if (foundryBaseUrl) return foundryBaseUrl;
	}
	const anthropicBaseUrl = normalizeBaseUrl(readEndpointConfiguration(endpointConfiguration, "ANTHROPIC_BASE_URL"));
	return anthropicBaseUrl || undefined;
}

export function resolveAnthropicBaseUrl(baseUrl?: string, endpointConfiguration?: EndpointConfiguration): string {
	assertEndpointConfiguration(endpointConfiguration);
	return normalizeBaseUrl(baseUrl) ?? resolveAnthropicBaseUrlFromEnv(endpointConfiguration) ?? DEFAULT_BASE_URL;
}

/**
 * Checks if a token is an OAuth token by looking for sk-ant-oat prefix.
 */
export function isOAuthToken(apiKey: string): boolean {
	return apiKey.includes("sk-ant-oat");
}

/**
 * Build an {@link AnthropicAuthConfig} from an already-resolved API key.
 *
 * `apiKey` is whatever the caller chose for `Authorization`/`x-api-key` —
 * usually `authStorage.getApiKey("anthropic", sessionId, { baseUrl })`. `baseUrl` overrides the
 * env-derived base; pass `undefined` to fall back to FOUNDRY/ANTHROPIC env
 * resolution and finally `DEFAULT_BASE_URL`.
 *
 * `isOAuth` is derived from the token prefix so the helper stays pure: callers
 * never have to thread the OAuth flag through their own resolution logic.
 */
export function buildAnthropicAuthConfig(
	apiKey: string,
	baseUrl?: string,
	endpointConfiguration?: EndpointConfiguration,
): AnthropicAuthConfig {
	return {
		apiKey,
		baseUrl: resolveAnthropicBaseUrl(baseUrl, endpointConfiguration),
		isOAuth: isOAuthToken(apiKey),
	};
}

/**
 * Builds HTTP headers for Anthropic API requests (search variant).
 */
export function buildAnthropicSearchHeaders(auth: AnthropicAuthConfig): Record<string, string> {
	return buildProviderAnthropicHeaders({
		apiKey: auth.apiKey,
		baseUrl: auth.baseUrl,
		isOAuth: auth.isOAuth,
		extraBetas: ["web-search-2025-03-05"],
		stream: false,
	});
}

/**
 * Builds the full API URL for Anthropic messages endpoint.
 */
export function buildAnthropicUrl(auth: AnthropicAuthConfig): string {
	return buildAnthropicMessagesUrl(auth.baseUrl, "beta=true");
}
