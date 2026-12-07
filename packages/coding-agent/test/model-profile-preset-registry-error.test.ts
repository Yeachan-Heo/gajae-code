import { describe, expect, test } from "bun:test";
import {
	ModelProfileRegistryError,
	projectModelProfileCatalog,
	UnknownModelProfileError,
	validateModelProfileName,
} from "../src/config/model-profile-contract";
import type { ModelProfileDefinition } from "../src/config/model-profiles";

describe("model profile validation with preset registry errors", () => {
	const localProfiles = new Map<string, ModelProfileDefinition>([
		[
			"local-profile",
			{
				name: "local-profile",
				requiredProviders: [],
				modelMapping: { default: "openai/gpt-4" },
				displayName: "Local Profile",
				source: "user",
			},
		],
		[
			"builtin-profile",
			{
				name: "builtin-profile",
				requiredProviders: [],
				modelMapping: { default: "openai/gpt-4" },
				displayName: "Built-in Profile",
				source: "builtin",
			},
		],
	]);

	const emptyProfiles = new Map<string, ModelProfileDefinition>();

	const mockRegistryError = new Error("Registry failed to load");

	test("validateModelProfileName succeeds when profile exists locally even with registry error", () => {
		const profileName = validateModelProfileName("local-profile", localProfiles, mockRegistryError);
		expect(profileName).toBe("local-profile");
	});

	test("validateModelProfileName throws UnknownModelProfileError when profile not found and no registry error", () => {
		expect(() => validateModelProfileName("unknown-profile", localProfiles)).toThrow(UnknownModelProfileError);
	});

	test("validateModelProfileName throws ModelProfileRegistryError when profile not found and registry error present", () => {
		expect(() => validateModelProfileName("unknown-profile", localProfiles, mockRegistryError)).toThrow(
			ModelProfileRegistryError,
		);
	});

	test("projectModelProfileCatalog returns catalog when profiles exist even with registry error", () => {
		const catalog = projectModelProfileCatalog(localProfiles, mockRegistryError);
		expect(catalog).toHaveLength(2);
		expect(catalog.map(item => item.id)).toEqual(["builtin-profile", "local-profile"]);
	});

	test("projectModelProfileCatalog throws ModelProfileRegistryError when no profiles and registry error", () => {
		expect(() => projectModelProfileCatalog(emptyProfiles, mockRegistryError)).toThrow(ModelProfileRegistryError);
	});

	test("projectModelProfileCatalog returns empty catalog when no profiles and no registry error", () => {
		const catalog = projectModelProfileCatalog(emptyProfiles);
		expect(catalog).toHaveLength(0);
	});

	test("projectModelProfileCatalog returns catalog when profiles exist and no registry error", () => {
		const catalog = projectModelProfileCatalog(localProfiles);
		expect(catalog).toHaveLength(2);
	});

	test("validateModelProfileName resolves legacy aliases when profile exists locally even with registry error", () => {
		const profilesWithAlias = new Map<string, ModelProfileDefinition>([
			...localProfiles,
			[
				"codex-medium",
				{
					name: "codex-medium",
					requiredProviders: [],
					modelMapping: { default: "anthropic/claude" },
					displayName: "Codex Medium",
					source: "user",
				},
			],
		]);
		// codex-standard is a legacy alias for codex-medium
		const profileName = validateModelProfileName("codex-standard", profilesWithAlias, mockRegistryError);
		expect(profileName).toBe("codex-medium");
	});
});
