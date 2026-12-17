export const RALPLAN_EXECUTION_BOUNDARIES = ["plan-only", "approval-required"] as const;

/** State field binding a handoff-selected restriction onto the seeded Ralplan run. */
export const RALPLAN_HANDOFF_BOUNDARY_FIELD = "handoff_execution_boundary";

export type RalplanExecutionBoundary = (typeof RALPLAN_EXECUTION_BOUNDARIES)[number];

export function parseRalplanExecutionBoundary(value: unknown): RalplanExecutionBoundary | undefined {
	return typeof value === "string" && RALPLAN_EXECUTION_BOUNDARIES.includes(value as RalplanExecutionBoundary)
		? (value as RalplanExecutionBoundary)
		: undefined;
}

export type RalplanExecutionBoundaryFlag =
	| { present: false }
	| { present: true; value: RalplanExecutionBoundary }
	| { present: true; error: string };

export function parseRalplanExecutionBoundaryArgs(args: readonly string[]): RalplanExecutionBoundaryFlag {
	const occurrences = args.filter(arg => arg === "--execution-boundary");
	if (occurrences.length === 0) return { present: false };
	if (occurrences.length > 1) {
		return { present: true, error: "--execution-boundary may be specified only once." };
	}
	const index = args.indexOf("--execution-boundary");
	const raw = args[index + 1]?.trim();
	if (!raw || raw.startsWith("--")) {
		return { present: true, error: "--execution-boundary requires plan-only or approval-required." };
	}
	const value = parseRalplanExecutionBoundary(raw);
	if (!value) return { present: true, error: "--execution-boundary must be plan-only or approval-required." };
	return { present: true, value };
}
