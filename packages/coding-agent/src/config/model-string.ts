import type { ThinkingLevel } from "@gajae-code/agent-core";
import { splitSelectorThinkingSuffix } from "../thinking";

/**
 * Parse a model string in "provider/modelId" format.
 * Returns undefined if the format is invalid.
 */
export function parseModelString(
	modelStr: string,
): { provider: string; id: string; thinkingLevel?: ThinkingLevel } | undefined {
	const slashIdx = modelStr.indexOf("/");
	if (slashIdx <= 0) return undefined;
	const provider = modelStr.slice(0, slashIdx);
	const suffix = splitSelectorThinkingSuffix(modelStr);
	return suffix.thinkingLevel
		? { provider, id: suffix.selector.slice(slashIdx + 1), thinkingLevel: suffix.thinkingLevel }
		: { provider, id: modelStr.slice(slashIdx + 1) };
}
