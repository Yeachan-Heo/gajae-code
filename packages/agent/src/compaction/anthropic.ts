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
	type Context,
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
 * Request a server-side summary of `context`. Resolves to the summary text, or
 * throws with the reason when no usable summary came back (refusal, empty
 * end_turn, max_tokens, tool_use, or an HTTP error), so the caller can fall
 * back to local summarization.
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
	const response = await instrumentedCompleteSimple(
		model,
		context,
		{ ...options, anthropicCompaction: { type: "summarize", instructions } },
		{ telemetry, oneshotKind: "compaction_native" },
	);
	if (response.stopReason !== "stop") {
		const detail = response.errorMessage ? `: ${response.errorMessage}` : "";
		throw new Error(`Anthropic native compaction stopped with ${response.stopReason}${detail}`);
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
