/**
 * Anthropic on-demand compaction (`compaction: {type: "summarize"}`, beta
 * `compact-2026-09-04`).
 *
 * The request carries the conversation as the model saw it: the same message
 * conversion as a normal turn (signed thinking blocks unchanged), the live
 * system prompt, and the live tools. The API summarizes it server-side, earlier
 * thinking included, and returns one `compaction` block. Its readable text
 * becomes the summary, while the full signed block is preserved in the
 * compaction entry's provider payload and replayed unchanged (with the beta
 * header) on later compatible Anthropic requests.
 */
import {
	ANTHROPIC_COMPACTION_INSTRUCTIONS_MAX_CHARS,
	type AnthropicCompactionBlock,
	type AnthropicCompactionPayload,
	type AssistantMessage,
	type Context,
	isAnthropicThinkingSignatureInvalidError,
	isLocalDispatchRefusalMessage,
	localDispatchRefusalErrorFromMessage,
	type Model,
	type SimpleStreamOptions,
	supportsAnthropicOnDemandCompaction,
} from "@gajae-code/ai/core";
import { getAnthropicCompactionPayload, isAnthropicCompactionBlock } from "@gajae-code/ai/utils";
import { isRecord } from "@gajae-code/utils";
import { type AgentTelemetry, instrumentedCompleteSimple } from "../telemetry";

export const ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY = "anthropicNativeCompaction";

export interface AnthropicNativeCompactionPreserveData {
	provider: string;
	endpoint?: string;
	block: AnthropicCompactionBlock;
	/** True when no request-scoped prefix context was omitted, so retained suffix thinking stays valid. */
	prefixComplete?: boolean;
}

/** Read the signed compaction block persisted on a compaction entry, if any. */
export function getPreservedAnthropicNativeCompactionData(
	preserveData: Record<string, unknown> | undefined,
): AnthropicNativeCompactionPreserveData | undefined {
	const candidate = preserveData?.[ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY];
	if (!isRecord(candidate)) return undefined;
	if (typeof candidate.provider !== "string" || candidate.provider.length === 0) return undefined;
	if (
		candidate.endpoint !== undefined &&
		(typeof candidate.endpoint !== "string" || candidate.endpoint.length === 0)
	) {
		return undefined;
	}
	if (candidate.prefixComplete !== undefined && typeof candidate.prefixComplete !== "boolean") return undefined;
	if (!isAnthropicCompactionBlock(candidate.block)) return undefined;
	return {
		provider: candidate.provider,
		...(candidate.endpoint !== undefined ? { endpoint: candidate.endpoint } : {}),
		block: candidate.block,
		...(candidate.prefixComplete === true ? { prefixComplete: true } : {}),
	};
}

export function withAnthropicNativeCompactionPreserveData(
	preserveData: Record<string, unknown> | undefined,
	nativeCompaction: AnthropicNativeCompactionPreserveData | undefined,
): Record<string, unknown> | undefined {
	if (nativeCompaction) {
		return {
			...(preserveData ?? {}),
			[ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY]: nativeCompaction,
		};
	}
	if (!preserveData || !(ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY in preserveData)) {
		return preserveData;
	}
	const { [ANTHROPIC_NATIVE_COMPACTION_PRESERVE_KEY]: _removed, ...rest } = preserveData;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

export function getAnthropicNativeCompactionProviderPayload(
	preserveData: Record<string, unknown> | undefined,
): AnthropicCompactionPayload | undefined {
	const data = getPreservedAnthropicNativeCompactionData(preserveData);
	if (!data) return undefined;
	return {
		type: "anthropicCompaction",
		provider: data.provider,
		...(data.endpoint !== undefined ? { endpoint: data.endpoint } : {}),
		block: data.block,
	};
}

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
 * Request a server-side summary of `context`. Resolves to the summary text and
 * the signed compaction block (when the reply carried one), or throws with the
 * reason when no usable summary came back (refusal, a plain stop without
 * compaction proof, empty text, max_tokens, tool_use, or an HTTP error), so the
 * caller can fall back to local summarization.
 */
export async function requestAnthropicNativeCompaction(
	model: Model,
	context: Context,
	instructions: string,
	options: SimpleStreamOptions,
	telemetry?: AgentTelemetry,
): Promise<{ summary: string; providerPayload?: AnthropicCompactionPayload }> {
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
	if (response.stopReason === "aborted") {
		const abortError = new Error("Anthropic native compaction aborted");
		abortError.name = "AbortError";
		throw abortError;
	}
	if (response.stopReason !== "stop") {
		if (isLocalDispatchRefusalMessage(response)) throw localDispatchRefusalErrorFromMessage(response);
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
	const providerPayload = getAnthropicCompactionPayload(response.providerPayload, model.provider);
	return providerPayload ? { summary, providerPayload } : { summary };
}
