import { type ResolvedThinkingLevel, ThinkingLevel } from "@gajae-code/agent-core/thinking";
import {
	clampThinkingLevelForModel,
	Effort,
	getMiniMaxThinkingMode,
	getSupportedEfforts,
	isAnthropicThinkingAlwaysOnModel,
	THINKING_EFFORTS,
} from "@gajae-code/ai/model-thinking";
import type { Model } from "@gajae-code/ai/types";
import { getThinkingLevelMetadata as getLevelMetadata, type ThinkingLevelMetadata } from "./thinking-metadata";

export type { ThinkingLevelMetadata } from "./thinking-metadata";

export function getThinkingLevelMetadata(level: ThinkingLevel, model?: Model): ThinkingLevelMetadata {
	const mode = model && getMiniMaxThinkingMode(model);
	if (mode === "always-on") {
		return { value: level, label: "always on", description: "Reasoning is always on; effort control is unsupported" };
	}
	if (mode === "toggle" && level !== ThinkingLevel.Inherit) {
		return level === ThinkingLevel.Off
			? { value: level, label: "off", description: "Disable thinking (disabled)" }
			: { value: level, label: "on", description: "Enable thinking (adaptive); no effort or token budget" };
	}
	return getLevelMetadata(level);
}

const THINKING_LEVELS = new Set<string>([ThinkingLevel.Inherit, ThinkingLevel.Off, ...THINKING_EFFORTS]);

/**
 * Parses an agent-local thinking selector.
 */
export function parseThinkingLevel(value: string | null | undefined): ThinkingLevel | undefined {
	return value !== undefined && value !== null && THINKING_LEVELS.has(value) ? (value as ThinkingLevel) : undefined;
}

/**
 * Converts an agent-local selector into the effort sent to providers.
 */
export function toReasoningEffort(level: ThinkingLevel | undefined): Effort | undefined {
	if (level === undefined || level === ThinkingLevel.Off || level === ThinkingLevel.Inherit) {
		return undefined;
	}
	return level;
}

/**
 * Converts a selector level into provider request options, preserving the
 * difference between explicit Off (disableReasoning) and omitted/Inherit.
 */
export function toReasoningOptions(level: ThinkingLevel | undefined): {
	reasoning?: Effort;
	disableReasoning?: boolean;
} {
	if (level === ThinkingLevel.Off) return { disableReasoning: true };
	const reasoning = toReasoningEffort(level);
	return reasoning === undefined ? {} : { reasoning };
}

/**
 * Whether "off" is an honest choice for `model`. Always-on models (Fable 5.2+) think when
 * thinking is omitted and reject an explicit disable, so Off would be shown but not applied,
 * and advertised capability sets that omit `none` must not offer Off either.
 */
export function modelSupportsThinkingOff(model: Model | undefined): boolean {
	if (model === undefined) return true;
	if (model.thinking?.supportsOff === false) return false;
	return !isAnthropicThinkingAlwaysOnModel(model);
}

export function getSelectableThinkingLevels(model: Model): ThinkingLevel[] {
	const levels: ThinkingLevel[] = modelSupportsThinkingOff(model) ? [ThinkingLevel.Off] : [];
	let efforts: readonly string[];
	try {
		efforts = getSupportedEfforts(model);
	} catch {
		return levels;
	}
	for (const effort of efforts) {
		const level = parseThinkingLevel(effort);
		if (level && !levels.includes(level)) levels.push(level);
	}
	return levels;
}

/** Lowest real effort of an always-on model, which is what an Off request resolves to. */
function alwaysOnFloor(model: Model): Effort | undefined {
	// `persistent` is an opt-in mode, never the floor an Off request falls back to.
	const depths = getSupportedEfforts(model).filter(effort => effort !== Effort.Persistent);
	return depths.length > 0 ? clampThinkingLevelForModel(model, depths[0]) : undefined;
}

/** Default thinking level advertised by model metadata, including an advertised off default. */
export function getModelDefaultThinkingLevel(model: Model | undefined): ThinkingLevel | undefined {
	if (model?.thinking?.defaultOff === true && modelSupportsThinkingOff(model)) return ThinkingLevel.Off;
	return model?.thinking?.defaultLevel;
}

/**
 * Resolves a selector against the current model while preserving explicit "off" where the
 * model can honor it; on always-on models Off resolves to the lowest supported effort.
 */
export function resolveThinkingLevelForModel(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
): ResolvedThinkingLevel | undefined {
	if (level === undefined || level === ThinkingLevel.Inherit) {
		return undefined;
	}
	if (level === ThinkingLevel.Off) {
		return model && !modelSupportsThinkingOff(model) ? alwaysOnFloor(model) : ThinkingLevel.Off;
	}
	return clampThinkingLevelForModel(model, level);
}

export function clampExplicitThinkingLevelForModel(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
	if (level === undefined || level === ThinkingLevel.Inherit) {
		return level;
	}
	if (level === ThinkingLevel.Off) {
		return model && !modelSupportsThinkingOff(model) ? alwaysOnFloor(model) : level;
	}
	return clampThinkingLevelForModel(model, level);
}

export interface SelectorThinkingSuffix {
	selector: string;
	thinkingLevel?: ThinkingLevel;
	invalidSuffix?: string;
}

/** Split the final selector suffix once, preserving colons in model IDs. */
export function splitSelectorThinkingSuffix(selector: string): SelectorThinkingSuffix {
	const colonIndex = selector.lastIndexOf(":");
	if (colonIndex === -1) return { selector };

	const suffix = selector.slice(colonIndex + 1);
	const thinkingLevel = parseThinkingLevel(suffix);
	return thinkingLevel
		? { selector: selector.slice(0, colonIndex), thinkingLevel }
		: { selector: selector.slice(0, colonIndex), invalidSuffix: suffix };
}

export function formatClampedModelSelector(selector: string, model: Model | undefined): string {
	const slashIdx = selector.indexOf("/");
	if (slashIdx <= 0) return selector;
	const id = selector.slice(slashIdx + 1);
	const { selector: baseId, thinkingLevel } = splitSelectorThinkingSuffix(id);
	if (!thinkingLevel) return selector;
	const clamped = clampExplicitThinkingLevelForModel(model, thinkingLevel);
	return clamped && clamped !== ThinkingLevel.Inherit
		? `${selector.slice(0, slashIdx + 1)}${baseId}:${clamped}`
		: selector.slice(0, slashIdx + 1) + baseId;
}
