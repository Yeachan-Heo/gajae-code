import { extractHttpStatusFromError } from "@gajae-code/utils/fetch-retry";

/** Maximum character length for Anthropic server-side compaction instructions. */
export const ANTHROPIC_COMPACTION_INSTRUCTIONS_MAX_CHARS = 16_384;

/**
 * Proxies (e.g. CLIProxyAPI) can deliver Anthropic's 400 body as an in-stream
 * SSE `error` event on an HTTP 200 response; the thrown error then carries no
 * HTTP status at all (issue #3900). Accept both the direct 400 and the
 * statusless SSE shape — the strict `invalid_request_error` message checks in
 * each matcher keep the statusless branch from claiming unrelated failures.
 */
export function isAnthropicInvalidRequestStatus(error: unknown): boolean {
	const status = extractHttpStatusFromError(error);
	return status === 400 || status === undefined;
}

/**
 * 400 shape where a replayed `thinking`/`redacted_thinking` block fails signature
 * validation, e.g. `messages.5.content.24: Invalid \`signature\` in \`thinking\` block`.
 */
export function isAnthropicThinkingSignatureInvalidError(error: unknown): boolean {
	if (!isAnthropicInvalidRequestStatus(error)) return false;
	const message = error instanceof Error ? error.message : String(error);
	return (
		/invalid_request_error/i.test(message) &&
		/thinking|redacted_thinking/i.test(message) &&
		/invalid\s+`?signature`?/i.test(message)
	);
}
