import { describe, expect, test } from "bun:test";
import { getKnownRoleIds, getRoleInfo, MODEL_ROLE_IDS } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";

describe("getRoleInfo", () => {
	test("returns built-in role info", () => {
		const settings = Settings.isolated({});

		expect(getRoleInfo("default", settings)).toEqual({
			name: "Default",
			color: "success",
			tag: "DEFAULT",
		});
	});

	test("returns custom role info from modelTags", () => {
		const settings = Settings.isolated({
			modelTags: {
				custom: { name: "My Custom Tag", color: "error" },
				another: { name: "Another Tag" },
			},
		});

		expect(getRoleInfo("custom", settings)).toEqual({
			name: "My Custom Tag",
			color: "error",
		});
		expect(getRoleInfo("another", settings)).toEqual({
			name: "Another Tag",
			color: undefined,
		});
	});

	test("returns fallback for unknown roles", () => {
		const settings = Settings.isolated({});

		expect(getRoleInfo("unknown-role", settings)).toEqual({
			name: "unknown-role",
			color: "muted",
		});
	});

	test("configured metadata overrides built-in role info while keeping built-in defaults", () => {
		const settings = Settings.isolated({
			modelTags: {
				default: { name: "My Default", color: "accent" },
			},
		});

		expect(getRoleInfo("default", settings)).toEqual({
			tag: "DEFAULT",
			name: "My Default",
			color: "accent",
		});
	});
});

describe("getKnownRoleIds", () => {
	test("tolerates settings that omit role collections", () => {
		const settings = { get: () => undefined } as unknown as Settings;

		expect(getKnownRoleIds(settings)).toEqual([...MODEL_ROLE_IDS]);
	});

	test("appends custom roles from cycle order, assignments, and tags without duplicates", () => {
		const settings = Settings.isolated({
			cycleOrder: ["reviewer", "default"] as never,
			modelRoles: { reviewer: "anthropic/claude", planner: "anthropic/claude" } as never,
			modelTags: { reviewer: { name: "Reviewer" }, triage: { name: "Triage" } },
		});

		expect(getKnownRoleIds(settings)).toEqual([...MODEL_ROLE_IDS, "reviewer", "planner", "triage"]);
	});
});
