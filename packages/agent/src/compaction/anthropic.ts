/**
 * Anthropic on-demand compaction (`compaction: {type: "summarize"}`, beta
 * `compact-2026-09-04`).
 *
 * The request carries the conversation as the model saw it: the same message
 * conversion as a normal turn (signed thinking blocks unchanged), the live
 * system prompt, and the live tools. The API summarizes it server-side, earlier
 * thinking included, and returns one `compaction` block whose readable text
 * becomes the compaction summary. The signed block itself is not replayed on
 * later requests.
 */
import {
	ANTHROPIC_COMPACTION_INSTRUCTIONS_MAX_CHARS,
	type AssistantMessage,
	type Context,
	isAnthropicThinkingSignatureInvalidError,
	type Model,
	type SimpleStreamOptions,
	supportsAnthropicOnDemandCompaction,
} from "@gajae-code/ai";
import { type AgentTelemetry, instrumentedCompleteSimple } from "../telemetry";

/** First-party Anthropic Messages models documented to support on-demand compaction. */
export function shouldUseAnthropicNativeCompaction(model: Model): boolean {
	return (
		model.api === "anthropic-messages" &&
		model.provider === "anthropic" &&
		supportsAnthropicOnDemandCompaction(model.id)
	);
}

/**
 * True when the provider reported the documented 400: a replayed thinking
 * signature failed the prefix check. The provider deliberately does not repair
 * this for a compaction request, so the reason is named for the health hook.
 */
function rejectedThinkingSignature(status: number | undefined, detail: string | undefined): boolean {
	if (!detail) return false;
	const error = Object.assign(new Error(detail), status === undefined ? {} : { status });
	return isAnthropicThinkingSignatureInvalidError(error);
}

const REJECTED_THINKING_SIGNATURE_REASON =
	"Anthropic rejected the compaction request: thinking signature rejected (HTTP 400); the local summary runs without thinking";

/**
 * Request a server-side summary of `context`. Resolves to the summary text, or
 * throws with the reason when no usable summary came back (refusal, a plain
 * stop without compaction proof, empty text, max_tokens, tool_use, or an HTTP
 * error), so the caller can fall back to local summarization.
 */
export async function requestAnthropicNativeCompaction(
	model: Model,
	context: Context,
	instructions: string,
	options: SimpleStreamOptions,
	telemetry?: AgentTelemetry,
): Promise<string> {
	if (instructions.trim().length === 0 || instructions.length > ANTHROPIC_COMPACTION_INSTRUCTIONS_MAX_CHARS) {
		throw new Error(
			`Anthropic native compaction instructions are ${instructions.length} characters (allowed 1-${ANTHROPIC_COMPACTION_INSTRUCTIONS_MAX_CHARS})`,
		);
	}
	let response: AssistantMessage;
	try {
		response = await instrumentedCompleteSimple(
			model,
			context,
			{ ...options, anthropicCompaction: { type: "summarize", instructions } },
			{ telemetry, oneshotKind: "compaction_native" },
		);
	} catch (err) {
		if (isAnthropicThinkingSignatureInvalidError(err)) {
			throw new Error(`${REJECTED_THINKING_SIGNATURE_REASON}: ${err instanceof Error ? err.message : String(err)}`);
		}
		throw err;
	}
	if (response.stopReason !== "stop") {
		if (response.stopReason === "error" && rejectedThinkingSignature(response.errorStatus, response.errorMessage)) {
			throw new Error(`${REJECTED_THINKING_SIGNATURE_REASON}: ${response.errorMessage}`);
		}
		const detail = response.errorMessage ? `: ${response.errorMessage}` : "";
		throw new Error(`Anthropic native compaction stopped with ${response.stopReason}${detail}`);
	}
	// `mapStopReason` maps both `end_turn` and `compaction` to `stop`, so a
	// plain `stop` alone proves nothing: a proxy that ignored the beta or the
	// compaction field answers the last user turn, and that answer must reach
	// the fallback below, not replace the discarded history as a "summary".
	if (!response.compaction) {
		throw new Error(
			"Anthropic native compaction reply carries no proof of compaction (stop reason was not compaction and no compaction block streamed)",
		);
	}
	const summary = response.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map(block => block.text)
		.join("\n")
		.trim();
	if (!summary) {
		throw new Error("Anthropic native compaction returned no summary text");
	}
	return summary;
}
