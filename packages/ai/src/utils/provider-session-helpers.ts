import type { Model, ProviderSessionState } from "../types";

export const ANTHROPIC_PROVIDER_SESSION_STATE_KEY = "anthropic-messages";

interface AnthropicFastModeSessionState extends ProviderSessionState {
	fastModeDisabled?: boolean;
}

export function normalizeAnthropicBaseUrl(baseUrl?: string): string | undefined {
	const trimmed = baseUrl?.trim();
	if (!trimmed) {
		return undefined;
	}
	// Normalize the path only: a slash or `/v1` inside a signed query is data.
	const suffixStart = trimmed.search(/[?#]/);
	const path = suffixStart === -1 ? trimmed : trimmed.slice(0, suffixStart);
	const suffix = suffixStart === -1 ? "" : trimmed.slice(suffixStart);
	const withoutTrailingSlashes = path.replace(/\/+$/, "");
	const origin = withoutTrailingSlashes.endsWith("/v1") ? withoutTrailingSlashes.slice(0, -3) : withoutTrailingSlashes;
	return `${origin}${suffix}`;
}

export function clearAnthropicFastModeFallback(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): void {
	if (!providerSessionState) return;
	const state = providerSessionState.get(ANTHROPIC_PROVIDER_SESSION_STATE_KEY) as
		| AnthropicFastModeSessionState
		| undefined;
	if (state) state.fastModeDisabled = false;
}

export const CODEX_NON_RETRYABLE_EVENT_MESSAGE =
	/invalid[_ -]function[_ -]parameters|invalid schema for function|invalid[_ -]tool[_ -]schema|schema must have type ["']?object["']?|request blocked[^\n]*invalid[_ -]prompt|code=invalid[_ -]prompt/i;

export const CODEX_EXPLICIT_TERMINAL_VETO_CODES = new Set([
	"invalid_function_parameters",
	"invalid_schema",
	"invalid_tool_schema",
	"invalid_prompt",
]);

export function isExplicitCodexTerminalVeto(code?: string, providerMessage?: string): boolean {
	return (
		CODEX_EXPLICIT_TERMINAL_VETO_CODES.has(code?.toLowerCase() ?? "") ||
		CODEX_NON_RETRYABLE_EVENT_MESSAGE.test(providerMessage ?? "")
	);
}

/**
 * Provider-reserved tool names dropped when declaring tools for `openai-responses`.
 *
 * Some gateways reserve a tool name (e.g. `web_search`) for their own server-side
 * implementation and reject client declarations with a 400.
 */
export const PROVIDER_RESERVED_TOOL_NAMES: Record<string, readonly string[]> = {
	"opencode-go": ["web_search"],
	"opencode-zen": ["web_search"],
};

/** @internal Exported for tests. */
export function resolveReservedToolNames(model: Model<"openai-responses">): readonly string[] {
	return model.compat?.reservedToolNames ?? PROVIDER_RESERVED_TOOL_NAMES[model.provider] ?? [];
}

/**
 * Normalize a session id into a Responses API prompt cache key, hashing ids longer
 * than the 64-character limit. Kept SDK-free so both Responses providers can use it
 * without pulling the OpenAI client runtime into shared/lightweight modules.
 */
export function normalizeOpenAIResponsesPromptCacheKey(sessionId: string | undefined): string | undefined {
	if (!sessionId || sessionId.length === 0) return undefined;
	const wellFormed = sessionId.toWellFormed();
	if (wellFormed.length <= 64) return wellFormed;
	return `pc_${Bun.hash(wellFormed).toString(36)}`;
}
