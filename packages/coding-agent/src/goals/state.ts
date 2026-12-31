import type { UsageStatistics } from "../session/session-manager";

export type GoalStatus = "active" | "paused" | "complete" | "dropped";

export type GoalProvenance = { source: "ultragoal"; runId: string; goalId: string } | { source: "user" };

export function isInheritedUltragoalGoal(goal: Goal | undefined, sessionId: string): boolean {
	return goal?.provenance?.source === "ultragoal" && goal.provenance.runId !== sessionId;
}

export interface Goal {
	id: string;
	objective: string;
	status: GoalStatus;
	tokensUsed: number;
	timeUsedSeconds: number;
	createdAt: number;
	updatedAt: number;
	provenance?: GoalProvenance;
}

export const ORDINARY_GOAL_OPERATIONS = ["create", "get", "resume", "pause", "complete", "drop"] as const;
export type OrdinaryGoalOperation = (typeof ORDINARY_GOAL_OPERATIONS)[number];
export function isOrdinaryGoalOperation(value: unknown): value is OrdinaryGoalOperation {
	return typeof value === "string" && (ORDINARY_GOAL_OPERATIONS as readonly string[]).includes(value);
}

export interface GoalOperateInputError {
	code: "invalid_input";
	message: string;
}

export function validateOrdinaryGoalOperateInput(input: Record<string, unknown>): GoalOperateInputError | undefined {
	if (Object.hasOwn(input, "force"))
		return { code: "invalid_input", message: "Confirm /goal drop --force in the owning terminal instead." };
	if (Object.keys(input).some(key => key !== "op" && key !== "objective"))
		return { code: "invalid_input", message: "mode.goal.operate accepts only ordinary op and objective fields." };
	if (!isOrdinaryGoalOperation(input.op))
		return { code: "invalid_input", message: "mode.goal.operate requires a supported op." };
	if (input.objective !== undefined && typeof input.objective !== "string")
		return { code: "invalid_input", message: "mode.goal.operate objective must be a string." };
	return undefined;
}

export interface GoalModeState {
	enabled: boolean;
	mode: "active" | "exiting";
	reason?: "completed";
	goal: Goal;
}
export interface GoalToolDetails {
	op: "create" | "get" | "complete" | "resume" | "drop" | "pause";
	goal?: Goal | null;
}

export type GoalRuntimeEvent =
	| { type: "goal_updated"; goal: Goal | null; state?: GoalModeState }
	| { type: "goal_continuation_requested"; prompt: string };

export type GoalTokenUsage = Pick<UsageStatistics, "input" | "output" | "cacheRead" | "cacheWrite">;

export function normalizeGoal(candidate: unknown): Goal | null {
	if (typeof candidate !== "object" || candidate === null) return null;
	const value = candidate as Record<string, unknown>;
	if (
		typeof value.id !== "string" ||
		typeof value.objective !== "string" ||
		typeof value.status !== "string" ||
		typeof value.tokensUsed !== "number" ||
		typeof value.timeUsedSeconds !== "number" ||
		typeof value.createdAt !== "number" ||
		typeof value.updatedAt !== "number"
	) {
		return null;
	}
	const status = value.status === "budget-limited" ? "active" : value.status;
	if (status !== "active" && status !== "paused" && status !== "complete" && status !== "dropped") {
		return null;
	}
	const provenance = value.provenance;
	if (
		provenance !== undefined &&
		(!provenance ||
			typeof provenance !== "object" ||
			((provenance as Record<string, unknown>).source === "ultragoal" &&
				(typeof (provenance as Record<string, unknown>).runId !== "string" ||
					typeof (provenance as Record<string, unknown>).goalId !== "string")) ||
			((provenance as Record<string, unknown>).source !== "ultragoal" &&
				(provenance as Record<string, unknown>).source !== "user"))
	) {
		return null;
	}

	return {
		id: value.id,
		objective: value.objective,
		status,
		tokensUsed: value.tokensUsed,
		timeUsedSeconds: value.timeUsedSeconds,
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
		...(provenance ? { provenance: provenance as GoalProvenance } : {}),
	};
}

export function normalizeGoalModeState(candidate: GoalModeState | undefined): GoalModeState | undefined {
	if (!candidate) return undefined;
	const goal = normalizeGoal(candidate.goal);
	if (!goal) return undefined;
	return { ...candidate, goal };
}
