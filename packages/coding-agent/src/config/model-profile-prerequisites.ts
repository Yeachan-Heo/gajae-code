import { isKnownProvider } from "@gajae-code/ai/core";
import { aggregateModelProfileRequiredProviders, type ModelProfileDefinition } from "./model-profiles";

/** Static build/config check shared by activation and credential-free preflight. */
export function unknownProfileProviders(
	profile: ModelProfileDefinition,
	registry: {
		getConfiguredProviderIds?(): readonly string[] | undefined;
		isKnownProvider?(provider: string): boolean;
	},
	required = aggregateModelProfileRequiredProviders(profile.requiredProviders, profile),
): string[] {
	const configured = registry.getConfiguredProviderIds?.();
	if (configured === undefined && !registry.isKnownProvider) return [];
	const known = (provider: string): boolean =>
		registry.isKnownProvider?.(provider) === true ||
		isKnownProvider(provider) ||
		configured?.includes(provider) === true;
	const groups = profile.alternativeProviderGroups ?? [];
	const alternatives = new Set(groups.flat());
	const unknown = new Set(required.filter(provider => !alternatives.has(provider) && !known(provider)));
	for (const group of groups) {
		if (!group.some(known)) for (const provider of group) unknown.add(provider);
	}
	return [...unknown].sort();
}
