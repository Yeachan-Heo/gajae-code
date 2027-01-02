import { ThinkingLevel } from "@gajae-code/agent-core";
import { type Model, modelsAreEqual } from "@gajae-code/ai/core";
import { splitSelectorThinkingSuffix } from "../thinking";
import type { ModelRegistry } from "./model-registry";
import { formatModelSelectorValue, resolveModelRoleValue } from "./model-resolver";
import { normalizeModelSelectorValue } from "./model-selector-value";
import type { Settings } from "./settings";

export interface DefaultModelChainState {
	origin: string;
	identity?: string;
	explicitHead: boolean;
	preserveGlobalProfile?: true;
}

export interface NormalizeSavedDefaultModelChainInput {
	configuredChain?: readonly string[];
	sessionDefaultSelector?: string;
	settingsDefaultChain?: readonly string[];
	chainState?: DefaultModelChainState;
	exactSelectors: ReadonlySet<string>;
	liveModel?: Pick<Model, "provider" | "id">;
	liveThinkingLevel?: ThinkingLevel;
}

function chainSelectorHasThinkingSuffix(selector: string, exactSelectors: ReadonlySet<string>): boolean {
	if (exactSelectors.has(selector)) return false;
	return splitSelectorThinkingSuffix(selector).thinkingLevel !== undefined;
}

function chainSelectorBase(selector: string, exactSelectors: ReadonlySet<string>): string {
	if (exactSelectors.has(selector)) return selector;
	const split = splitSelectorThinkingSuffix(selector);
	return split.thinkingLevel !== undefined ? split.selector : selector;
}

function chainSelectorIsExactModelId(selector: string, exactSelectors: ReadonlySet<string>): boolean {
	if (!exactSelectors.has(selector)) return false;
	const modelId = selector.slice(selector.indexOf("/") + 1);
	return modelId.includes(":");
}

/**
 * Resolve the saved default chain used by /model role edits and fallback-tail
 * display. Legacy and startup-override session chains persist a bare head, so
 * known thinking and fallback-tail metadata is reconciled without letting a
 * temporary live model become the saved assignment.
 */
export function normalizeSavedDefaultModelChain(input: NormalizeSavedDefaultModelChainInput): string[] | undefined {
	const configured = input.configuredChain;
	const settingsDefault = normalizeModelSelectorValue(input.settingsDefaultChain);
	const baseFromSettings =
		!(configured && configured.length > 0) && !input.sessionDefaultSelector && settingsDefault.length > 0;
	const baseChain = baseFromSettings
		? [...settingsDefault]
		: configured && configured.length > 0
			? [...configured]
			: input.sessionDefaultSelector
				? [input.sessionDefaultSelector]
				: undefined;
	if (!baseChain) return undefined;
	const exactSelectors = input.exactSelectors;
	const chainState = input.chainState;
	const baseHead = baseChain[0];
	const settingsHead = settingsDefault[0];
	const sameHeadBase =
		baseHead !== undefined &&
		settingsHead !== undefined &&
		chainSelectorBase(baseHead, exactSelectors) === chainSelectorBase(settingsHead, exactSelectors);
	if (baseFromSettings) return baseChain;
	const recoverLiveThinking =
		chainState === undefined || chainState.origin === "legacy_session" || chainState.origin === "startup-override";
	const liveModel = input.liveModel;
	if (
		recoverLiveThinking &&
		baseHead !== undefined &&
		!chainSelectorIsExactModelId(baseHead, exactSelectors) &&
		!chainSelectorHasThinkingSuffix(baseHead, exactSelectors) &&
		liveModel !== undefined &&
		baseHead === `${liveModel.provider}/${liveModel.id}` &&
		input.liveThinkingLevel !== undefined
	) {
		baseChain[0] = formatModelSelectorValue(baseHead, input.liveThinkingLevel);
	}
	if (sameHeadBase && (chainState?.origin === "legacy_session" || chainState === undefined)) {
		if (
			!chainSelectorIsExactModelId(baseChain[0]!, exactSelectors) &&
			!chainSelectorHasThinkingSuffix(baseChain[0]!, exactSelectors) &&
			settingsHead
		) {
			baseChain[0] = settingsHead;
		}
		if (settingsDefault.length > baseChain.length) {
			baseChain.push(...settingsDefault.slice(baseChain.length));
		}
	}
	if (
		chainState?.origin === "startup-override" &&
		baseHead !== undefined &&
		sameHeadBase &&
		!chainSelectorIsExactModelId(baseHead, exactSelectors) &&
		!chainSelectorHasThinkingSuffix(baseChain[0]!, exactSelectors) &&
		settingsHead !== undefined &&
		chainSelectorHasThinkingSuffix(settingsHead, exactSelectors)
	) {
		baseChain[0] = settingsHead;
	}
	return baseChain;
}

export interface DefaultModelRoleViewInput {
	savedChain?: readonly string[];
	/** The persisted session state explicitly cleared the DEFAULT role binding. */
	savedCleared?: boolean;
	settings: Settings;
	modelRegistry: ModelRegistry;
	credentialSessionId?: string;
	activeModelProfile?: string;
	liveModel?: Model;
	liveThinkingLevel?: ThinkingLevel;
	fallbackActive?: boolean;
}

export type DefaultModelRoleRelation = "none" | "thinking" | "fallback" | "temporary" | "unavailable" | "cleared";

export interface DefaultModelRoleView {
	savedChain: readonly string[];
	savedHead?: string;
	savedModel?: Model;
	/** Explicit saved thinking level; undefined when the saved binding inherits. */
	savedThinkingLevel?: ThinkingLevel;
	savedUnavailable: boolean;
	displayModel?: Model;
	displayThinkingLevel?: ThinkingLevel;
	relation: DefaultModelRoleRelation;
}

/**
 * Compare the saved default-role binding with the live session model and
 * thinking level. The returned display values are read-only: callers keep using
 * `savedChain` for edits and materialization so a live Shift+Tab level can
 * never be persisted into a preset.
 */
export function resolveDefaultModelRoleView(input: DefaultModelRoleViewInput): DefaultModelRoleView {
	const savedChain = input.savedChain ? [...input.savedChain] : [];
	const savedHead = savedChain[0];
	const liveThinkingLevel =
		input.liveThinkingLevel !== undefined && input.liveThinkingLevel !== ThinkingLevel.Inherit
			? input.liveThinkingLevel
			: undefined;
	if (savedHead === undefined) {
		return {
			savedChain,
			savedUnavailable: false,
			displayModel: input.liveModel,
			displayThinkingLevel: liveThinkingLevel,
			relation: input.savedCleared ? "cleared" : "none",
		};
	}
	const allModels = input.modelRegistry.getAll(input.credentialSessionId);
	const resolved = resolveModelRoleValue(savedHead, allModels, {
		settings: input.settings,
		matchPreferences: { usageOrder: input.settings.getStorage()?.getModelUsageOrder() },
		modelRegistry: input.modelRegistry,
		aliasIntent: input.activeModelProfile ? "preset-equivalent" : undefined,
		credentialSessionId: input.credentialSessionId,
	});
	const savedModel = resolved.model;
	const savedThinkingLevel =
		resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined ? resolved.thinkingLevel : undefined;
	const liveModel = input.liveModel;
	if (!savedModel) {
		return {
			savedChain,
			savedHead,
			savedUnavailable: true,
			displayModel: liveModel,
			displayThinkingLevel: liveThinkingLevel ?? ThinkingLevel.Inherit,
			relation: liveModel ? (input.fallbackActive ? "fallback" : "temporary") : "unavailable",
		};
	}
	if (liveModel && !modelsAreEqual(savedModel, liveModel)) {
		return {
			savedChain,
			savedHead,
			savedModel,
			savedThinkingLevel,
			savedUnavailable: false,
			displayModel: liveModel,
			displayThinkingLevel: liveThinkingLevel ?? ThinkingLevel.Inherit,
			relation: input.fallbackActive ? "fallback" : "temporary",
		};
	}
	if (liveThinkingLevel !== undefined) {
		return {
			savedChain,
			savedHead,
			savedModel,
			savedThinkingLevel,
			savedUnavailable: false,
			displayModel: savedModel,
			displayThinkingLevel: liveThinkingLevel,
			relation: savedThinkingLevel !== liveThinkingLevel ? (input.fallbackActive ? "fallback" : "thinking") : "none",
		};
	}
	return {
		savedChain,
		savedHead,
		savedModel,
		savedThinkingLevel,
		savedUnavailable: false,
		displayModel: savedModel,
		displayThinkingLevel: savedThinkingLevel ?? ThinkingLevel.Inherit,
		relation: "none",
	};
}
