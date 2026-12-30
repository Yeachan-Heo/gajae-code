import { describe, expect, test } from "bun:test";
import { ModelBindingsApplier } from "../src/config/model-bindings-applier";
import { restoreConcurrentProfileOverrides } from "../src/config/model-profile-activation";
import { Settings } from "../src/config/settings";

function createSettings(initial: {
	modelRoles: Record<string, string | string[]>;
	agentModelOverrides: Record<string, string | string[]>;
}) {
	const values = {
		modelRoles: { ...initial.modelRoles },
		"task.agentModelOverrides": { ...initial.agentModelOverrides },
	};
	const globalValues = {
		modelRoles: { ...initial.modelRoles },
		"task.agentModelOverrides": { ...initial.agentModelOverrides },
	};
	const overrides: Partial<typeof values> = {};
	function setManualValue(path: keyof typeof values, key: string, value: string | string[]) {
		globalValues[path][key] = value;
		overrides[path] = { ...(overrides[path] ?? {}), [key]: value };
		values[path] = { ...globalValues[path], ...overrides[path] };
	}
	function removeManualValue(path: keyof typeof values, key: string) {
		delete globalValues[path][key];
		if (overrides[path]) delete overrides[path][key];
		values[path] = { ...globalValues[path], ...overrides[path] };
	}
	return {
		values,
		setManualValue,
		removeManualValue,
		settings: {
			get(key: keyof typeof values) {
				return values[key];
			},
			getGlobal(key: keyof typeof values) {
				return globalValues[key];
			},
			getOverride(key: keyof typeof values) {
				return overrides[key];
			},
			override(key: keyof typeof values, value: (typeof values)[typeof key]) {
				values[key] = { ...globalValues[key], ...value };
				overrides[key] = value;
			},
			clearOverride(key: keyof typeof values) {
				delete overrides[key];
				values[key] = globalValues[key];
			},
		} as unknown as Settings,
	};
}

describe("ModelBindingsApplier", () => {
	test("forced configured bindings do not resurrect previously observed profile values", () => {
		const { settings, values } = createSettings({ modelRoles: {}, agentModelOverrides: {} });
		const applier = new ModelBindingsApplier();
		applier.setBindings({ modelRoles: { smol: "config/smol" } });
		applier.applyTo(settings);
		values.modelRoles.smol = "profile/smol";
		applier.apply();
		expect(values.modelRoles.smol).toBe("profile/smol");
		applier.forceApplyTo(settings);
		expect(values.modelRoles.smol).toBe("config/smol");
		applier.apply();
		expect(values.modelRoles.smol).toBe("config/smol");
	});

	test("restores untouched bindings while preserving user edits", () => {
		const { settings, values } = createSettings({
			modelRoles: { default: "openai/gpt-4.1" },
			agentModelOverrides: { executor: "anthropic/claude-sonnet" },
		});
		const applier = new ModelBindingsApplier();
		const configuredChain = ["openai/gpt-5", "anthropic/claude-opus"];

		applier.setBindings({
			modelRoles: { default: configuredChain },
			agentModelOverrides: { planner: "google/gemini-2.5-pro" },
		});
		applier.applyTo(settings);

		expect(values.modelRoles.default).toEqual(configuredChain);
		expect(values.modelRoles.default).not.toBe(configuredChain);
		expect(values["task.agentModelOverrides"]).toEqual({
			executor: "anthropic/claude-sonnet",
			planner: "google/gemini-2.5-pro",
		});

		values.modelRoles.default = "user/chosen-model";
		applier.setBindings(undefined);
		applier.apply();

		expect(values.modelRoles).toEqual({ default: "user/chosen-model" });
		expect(values["task.agentModelOverrides"]).toEqual({ executor: "anthropic/claude-sonnet" });
	});
	test("tracks later manual role and agent selections across reloads", () => {
		const { settings, values, setManualValue } = createSettings({ modelRoles: {}, agentModelOverrides: {} });
		const applier = new ModelBindingsApplier();
		applier.setBindings({
			modelRoles: { default: "config/role" },
			agentModelOverrides: { executor: "config/agent" },
		});
		applier.applyTo(settings);

		setManualValue("modelRoles", "default", "manual/role-b");
		setManualValue("task.agentModelOverrides", "executor", "manual/agent-b");
		applier.setBindings({
			modelRoles: { default: "config/role", reviewer: "config/reviewer" },
			agentModelOverrides: { executor: "config/agent", planner: "config/planner" },
		});
		applier.apply();

		setManualValue("modelRoles", "default", "manual/role-c");
		setManualValue("task.agentModelOverrides", "executor", "manual/agent-c");
		applier.apply();

		expect(values.modelRoles.default).toBe("manual/role-c");
		expect(values["task.agentModelOverrides"].executor).toBe("manual/agent-c");
	});

	test("preserves manual role and agent removals across reloads", () => {
		const { settings, values, setManualValue, removeManualValue } = createSettings({
			modelRoles: {},
			agentModelOverrides: {},
		});
		const applier = new ModelBindingsApplier();
		applier.setBindings({
			modelRoles: { default: "config/role" },
			agentModelOverrides: { executor: "config/agent" },
		});
		applier.applyTo(settings);

		setManualValue("modelRoles", "default", "manual/role-b");
		setManualValue("task.agentModelOverrides", "executor", "manual/agent-b");
		applier.setBindings({
			modelRoles: { default: "config/role", reviewer: "config/reviewer" },
			agentModelOverrides: { executor: "config/agent", planner: "config/planner" },
		});
		applier.apply();

		removeManualValue("modelRoles", "default");
		removeManualValue("task.agentModelOverrides", "executor");
		applier.apply();
		applier.setBindings(undefined);
		applier.apply();

		expect(Object.hasOwn(values.modelRoles, "default")).toBe(false);
		expect(Object.hasOwn(values["task.agentModelOverrides"], "executor")).toBe(false);
	});
	test("keeps binding lifecycle isolated per Settings instance", () => {
		const first = createSettings({
			modelRoles: { default: "first/baseline" },
			agentModelOverrides: { executor: "first/executor" },
		});
		const second = createSettings({
			modelRoles: { default: "second/baseline" },
			agentModelOverrides: { executor: "second/executor" },
		});
		const applier = new ModelBindingsApplier();

		applier.setBindings({
			modelRoles: { default: "config/default" },
			agentModelOverrides: { executor: "config/executor" },
		});
		applier.applyTo(first.settings);
		applier.applyTo(second.settings);

		expect(first.values).toEqual({
			modelRoles: { default: "first/baseline" },
			"task.agentModelOverrides": { executor: "first/executor" },
		});
		expect(second.values).toEqual({
			modelRoles: { default: "config/default" },
			"task.agentModelOverrides": { executor: "config/executor" },
		});
	});

	test("snapshots applied bindings and lifecycle onto independent Settings", () => {
		const sourceSettings = Settings.isolated({
			modelRoles: { default: "baseline/default" },
			"task.agentModelOverrides": { executor: "baseline/executor" },
		});
		const sourceApplier = new ModelBindingsApplier();
		sourceApplier.setBindings({
			modelRoles: { default: ["configured/default", "configured/fallback"] },
			agentModelOverrides: { executor: ["configured/executor", "configured/executor-fallback"] },
		});
		sourceApplier.applyTo(sourceSettings);

		sourceSettings.override("modelRoles", {
			...sourceSettings.get("modelRoles"),
			default: "profile/default",
		});
		sourceSettings.override("task.agentModelOverrides", {
			...sourceSettings.get("task.agentModelOverrides"),
			executor: "profile/executor",
		});

		const capturedSettings = sourceSettings.snapshot();
		const fork = sourceApplier.snapshotForSettings(capturedSettings);
		expect(fork.getBindings()).toEqual(sourceApplier.getBindings());
		expect(capturedSettings.get("modelRoles").default).toBe("profile/default");
		expect(capturedSettings.get("task.agentModelOverrides").executor).toBe("profile/executor");

		// The fork already targets the captured Settings; this must not restore or retarget the source.
		fork.applyTo(capturedSettings);
		expect(sourceSettings.get("modelRoles").default).toBe("profile/default");
		expect(sourceSettings.get("task.agentModelOverrides").executor).toBe("profile/executor");

		const callerChain = ["fork/default", "fork/fallback"];
		fork.setBindings({
			modelRoles: { default: callerChain },
			agentModelOverrides: { executor: "fork/executor" },
		});
		callerChain[0] = "caller/mutated";
		fork.forceApplyTo(capturedSettings);
		fork.applyTo(capturedSettings);
		expect(capturedSettings.get("modelRoles").default).toEqual(["fork/default", "fork/fallback"]);
		expect(capturedSettings.get("task.agentModelOverrides").executor).toBe("fork/executor");
		expect(sourceApplier.getBindings()).toEqual({
			modelRoles: { default: ["configured/default", "configured/fallback"] },
			agentModelOverrides: { executor: ["configured/executor", "configured/executor-fallback"] },
		});
		expect(sourceSettings.get("modelRoles").default).toBe("profile/default");
		expect(sourceSettings.get("task.agentModelOverrides").executor).toBe("profile/executor");

		fork.setBindings(undefined);
		fork.apply();
		expect(capturedSettings.get("modelRoles").default).toBe("baseline/default");
		expect(capturedSettings.get("task.agentModelOverrides").executor).toBe("baseline/executor");

		sourceApplier.setBindings({
			modelRoles: { default: "source/default" },
			agentModelOverrides: { executor: "source/executor" },
		});
		sourceApplier.forceApplyTo(sourceSettings);
		fork.setBindings({
			modelRoles: { default: "fork/independent" },
			agentModelOverrides: { executor: "fork/independent" },
		});
		fork.forceApplyTo(capturedSettings);
		expect(sourceSettings.get("modelRoles").default).toBe("source/default");
		expect(sourceSettings.get("task.agentModelOverrides").executor).toBe("source/executor");
		expect(capturedSettings.get("modelRoles").default).toBe("fork/independent");
		expect(capturedSettings.get("task.agentModelOverrides").executor).toBe("fork/independent");
		expect(sourceApplier.getBindings()).toEqual({
			modelRoles: { default: "source/default" },
			agentModelOverrides: { executor: "source/executor" },
		});
		expect(fork.getBindings()).toEqual({
			modelRoles: { default: "fork/independent" },
			agentModelOverrides: { executor: "fork/independent" },
		});

		sourceApplier.setBindings(undefined);
		sourceApplier.apply();
		fork.setBindings(undefined);
		fork.apply();
		expect(sourceSettings.get("modelRoles").default).toBe("baseline/default");
		expect(sourceSettings.get("task.agentModelOverrides").executor).toBe("baseline/executor");
		expect(capturedSettings.get("modelRoles").default).toBe("baseline/default");
		expect(capturedSettings.get("task.agentModelOverrides").executor).toBe("baseline/executor");
	});

	test("snapshots configured selector arrays before applying them", () => {
		const { settings, values } = createSettings({ modelRoles: {}, agentModelOverrides: {} });
		const applier = new ModelBindingsApplier();
		const configuredChain = ["config/primary", "config/fallback"];

		applier.setBindings({ modelRoles: { default: configuredChain } });
		configuredChain[0] = "caller/mutated";
		applier.applyTo(settings);

		expect(values.modelRoles.default).toEqual(["config/primary", "config/fallback"]);
	});

	test("claims a removed configured role so profile rollback cannot restore it", () => {
		const settings = Settings.isolated({ modelRoles: {}, "task.agentModelOverrides": {} });
		const applier = new ModelBindingsApplier();
		applier.setBindings({ modelRoles: { default: "cfg/default", reviewer: "cfg/reviewer" } });
		applier.applyTo(settings);
		const previous = settings.getOverride("modelRoles");
		const previousEntryRevisions = settings.getOverrideEntryRevisions("modelRoles");

		// Profile activation B starts from the applier snapshot and omits reviewer.
		const publicationB = settings.override("modelRoles", { default: "B/default" }, Symbol("B"), {
			claimedKeys: ["default"],
			claimOmissions: true,
		});

		// A registry refresh drops reviewer while leaving default unchanged.
		applier.setBindings({ modelRoles: { default: "cfg/default" } });
		applier.apply();
		const current = settings.getOverride("modelRoles");
		const currentEntryRevisions = settings.getOverrideEntryRevisions("modelRoles");
		const ownership = settings.rollbackOverrideReplacement("modelRoles", publicationB);
		expect(ownership.removedKeys?.has("reviewer")).toBe(true);

		const restored = restoreConcurrentProfileOverrides(
			previous,
			publicationB.value,
			current,
			previousEntryRevisions,
			currentEntryRevisions,
			publicationB.entryRevisions,
			ownership,
		);
		expect(restored.override).toEqual({ default: "cfg/default" });
	});

	test("clearing the last configured role preserves the active replacement owner and claims its removal", () => {
		const settings = Settings.isolated();
		const profilePublication = settings.override("modelRoles", {}, Symbol("profile"), {
			claimedKeys: [],
			claimOmissions: true,
		});
		const applier = new ModelBindingsApplier();
		applier.setBindings({ modelRoles: { default: "cfg/default" } });
		applier.applyTo(settings);
		applier.setBindings(undefined);
		applier.apply();
		expect(settings.getOverride("modelRoles")).toBeUndefined();
		const ownership = settings.rollbackOverrideReplacement("modelRoles", profilePublication);
		expect(ownership.ownsOmissions).toBe(true);
		expect(ownership.removedKeys?.has("default")).toBe(true);
	});
});
