import { describe, expect, test } from "bun:test";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import type { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import {
	normalizeSavedDefaultModelChain,
	resolveDefaultModelRoleView,
} from "@gajae-code/coding-agent/config/model-role-view";
import { Settings } from "@gajae-code/coding-agent/config/settings";

const modelA = getBundledModel("openai", "gpt-4o")!;
const modelB = getBundledModel("openai", "gpt-4o-mini")!;
const headA = `${modelA.provider}/${modelA.id}`;
const headB = `${modelB.provider}/${modelB.id}`;
const registry = { getAll: () => [modelA, modelB] } as unknown as ModelRegistry;

describe("normalizeSavedDefaultModelChain", () => {
	test("recovers the live thinking level for legacy bare heads only while the live model matches", () => {
		const chain = normalizeSavedDefaultModelChain({
			configuredChain: [headA],
			settingsDefaultChain: [`${headA}:low`],
			chainState: { origin: "legacy_session", explicitHead: true },
			exactSelectors: new Set(),
			liveModel: modelA,
			liveThinkingLevel: ThinkingLevel.High,
		});
		expect(chain).toEqual([`${headA}:high`]);

		const switched = normalizeSavedDefaultModelChain({
			configuredChain: [headA],
			settingsDefaultChain: [`${headA}:low`],
			chainState: { origin: "legacy_session", explicitHead: true },
			exactSelectors: new Set(),
			liveModel: modelB,
			liveThinkingLevel: ThinkingLevel.High,
		});
		expect(switched).toEqual([`${headA}:low`]);
	});

	test("preserves durable global thinking suffix and fallback tail on legacy changes", () => {
		expect(
			normalizeSavedDefaultModelChain({
				configuredChain: [headA],
				settingsDefaultChain: [`${headA}:medium`, `${headB}:low`],
				chainState: { origin: "legacy_session", explicitHead: true },
				exactSelectors: new Set(),
				liveModel: modelB,
				liveThinkingLevel: ThinkingLevel.High,
			}),
		).toEqual([`${headA}:medium`, `${headB}:low`]);
	});

	test("does not append a live suffix to non-startup bare heads", () => {
		expect(
			normalizeSavedDefaultModelChain({
				configuredChain: [headA],
				settingsDefaultChain: [`${headA}:high`],
				chainState: { origin: "modelRoles", explicitHead: true },
				exactSelectors: new Set(),
				liveModel: modelA,
				liveThinkingLevel: ThinkingLevel.High,
			}),
		).toEqual([headA]);
	});

	test("treats exact provider/model ids containing a colon suffix as non-thinking", () => {
		const exact = `${headA}:fast`;
		expect(
			normalizeSavedDefaultModelChain({
				configuredChain: [exact],
				settingsDefaultChain: [`${exact}:low`],
				chainState: { origin: "legacy_session", explicitHead: true },
				exactSelectors: new Set([exact]),
				liveModel: modelA,
				liveThinkingLevel: ThinkingLevel.High,
			}),
		).toEqual([exact]);
	});
});

describe("resolveDefaultModelRoleView", () => {
	test("reports a live thinking change while retaining the saved preset level", () => {
		const settings = Settings.isolated({ modelRoles: { default: `${headA}:medium` } });
		const view = resolveDefaultModelRoleView({
			savedChain: [`${headA}:medium`],
			settings,
			modelRegistry: registry,
			activeModelProfile: "cdx-pro",
			liveModel: modelA,
			liveThinkingLevel: ThinkingLevel.High,
		});
		expect(view.relation).toBe("thinking");
		expect(view.savedThinkingLevel).toBe(ThinkingLevel.Medium);
		expect(view.displayModel).toBe(modelA);
		expect(view.displayThinkingLevel).toBe(ThinkingLevel.High);
	});

	test("treats a bare saved head as inherit when the live session has a concrete level", () => {
		const settings = Settings.isolated({ modelRoles: { default: headA } });
		const view = resolveDefaultModelRoleView({
			savedChain: [headA],
			settings,
			modelRegistry: registry,
			liveModel: modelA,
			liveThinkingLevel: ThinkingLevel.High,
		});
		expect(view.relation).toBe("thinking");
		expect(view.savedThinkingLevel).toBeUndefined();
		expect(view.displayThinkingLevel).toBe(ThinkingLevel.High);
	});

	test("has no relation when the live model and thinking match the saved binding", () => {
		const settings = Settings.isolated({ modelRoles: { default: `${headA}:medium` } });
		const view = resolveDefaultModelRoleView({
			savedChain: [`${headA}:medium`],
			settings,
			modelRegistry: registry,
			liveModel: modelA,
			liveThinkingLevel: ThinkingLevel.Medium,
		});
		expect(view.relation).toBe("none");
		expect(view.displayModel).toBe(modelA);
		expect(view.displayThinkingLevel).toBe(ThinkingLevel.Medium);
	});

	test("classifies a different live model as temporary or fallback", () => {
		const settings = Settings.isolated({ modelRoles: { default: `${headA}:medium` } });
		const temporary = resolveDefaultModelRoleView({
			savedChain: [`${headA}:medium`],
			settings,
			modelRegistry: registry,
			activeModelProfile: "cdx-pro",
			liveModel: modelB,
			liveThinkingLevel: ThinkingLevel.High,
			fallbackActive: false,
		});
		expect(temporary.relation).toBe("temporary");
		expect(temporary.displayModel).toBe(modelB);
		expect(temporary.savedModel).toBe(modelA);
		expect(temporary.savedThinkingLevel).toBe(ThinkingLevel.Medium);

		const fallback = resolveDefaultModelRoleView({
			savedChain: [`${headA}:medium`],
			settings,
			modelRegistry: registry,
			activeModelProfile: "cdx-pro",
			liveModel: modelB,
			liveThinkingLevel: ThinkingLevel.High,
			fallbackActive: true,
		});
		expect(fallback.relation).toBe("fallback");
		expect(fallback.displayModel).toBe(modelB);
	});

	test("keeps active fallback visible when the fallback entry reuses the saved model", () => {
		const settings = Settings.isolated({ modelRoles: { default: `${headA}:medium` } });
		const view = resolveDefaultModelRoleView({
			savedChain: [`${headA}:medium`],
			settings,
			modelRegistry: registry,
			liveModel: modelA,
			liveThinkingLevel: ThinkingLevel.High,
			fallbackActive: true,
		});
		expect(view.relation).toBe("fallback");
		expect(view.displayThinkingLevel).toBe(ThinkingLevel.High);
	});

	test("distinguishes an explicitly cleared default from an unset default", () => {
		const settings = Settings.isolated({ modelRoles: { default: headA } });
		const cleared = resolveDefaultModelRoleView({
			savedChain: [],
			savedCleared: true,
			settings,
			modelRegistry: registry,
			liveModel: modelB,
			liveThinkingLevel: ThinkingLevel.High,
		});
		expect(cleared.relation).toBe("cleared");
		expect(cleared.displayModel).toBe(modelB);
		const unset = resolveDefaultModelRoleView({
			savedChain: [],
			settings,
			modelRegistry: registry,
			liveModel: modelB,
		});
		expect(unset.relation).toBe("none");
	});

	test("marks an unresolvable saved head as unavailable without hiding the live model", () => {
		const settings = Settings.isolated({ modelRoles: { default: "missing-provider/missing:medium" } });
		const live = resolveDefaultModelRoleView({
			savedChain: ["missing-provider/missing:medium"],
			settings,
			modelRegistry: registry,
			liveModel: modelB,
			liveThinkingLevel: ThinkingLevel.High,
		});
		expect(live.savedUnavailable).toBe(true);
		expect(live.relation).toBe("temporary");
		expect(live.displayModel).toBe(modelB);

		const noLive = resolveDefaultModelRoleView({
			savedChain: ["missing-provider/missing:medium"],
			settings,
			modelRegistry: registry,
		});
		expect(noLive.savedUnavailable).toBe(true);
		expect(noLive.relation).toBe("unavailable");
	});
});
