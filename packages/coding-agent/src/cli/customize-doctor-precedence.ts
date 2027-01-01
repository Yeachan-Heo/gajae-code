export interface DiscoveryPrecedenceCandidate {
	key: string | undefined;
	name: string;
	provider: string;
	scope: "user" | "project" | "native";
	path?: string;
	eligible: boolean;
	enabled: boolean;
}

export interface DiscoveryPrecedenceResult {
	shadowed: boolean;
	shadowedBy?: { name: string; provider: string; scope: DiscoveryPrecedenceCandidate["scope"]; path?: string };
}

/** Resolve ordered discovery candidates without allowing ineligible or disabled entries to own keys. */
export function resolveDiscoveryPrecedence(
	candidates: readonly DiscoveryPrecedenceCandidate[],
): DiscoveryPrecedenceResult[] {
	const winners = new Map<string, NonNullable<DiscoveryPrecedenceResult["shadowedBy"]>>();

	return candidates.map(candidate => {
		if (!candidate.eligible || candidate.key === undefined) return { shadowed: false };

		const winner = winners.get(candidate.key);
		if (winner) return { shadowed: true, shadowedBy: winner };

		if (candidate.enabled) {
			winners.set(candidate.key, {
				name: candidate.name,
				provider: candidate.provider,
				scope: candidate.scope,
				...(candidate.path ? { path: candidate.path } : {}),
			});
		}
		return { shadowed: false };
	});
}
