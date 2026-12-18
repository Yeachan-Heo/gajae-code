import type { SubagentLifecycle } from "../async/job-manager";
import {
	isRetiredUltragoalProjection,
	readProjectedUltragoalPlan,
	type UltragoalPlan,
} from "../gjc-runtime/ultragoal-runtime";
import type { Goal, GoalModeState } from "../goals/state";
import type { SessionManager } from "../session/session-manager";
import {
	normalizeWorkflowHudSummary,
	readVisibleSkillActiveStateWithStatus,
	type SkillActiveState,
} from "../skill-state/active-state";
import { findLatestTodoPhasesFromEntries, type TodoPhase } from "../tools/todo-write";
import type { ProgressDurableSource } from "./progress-contract";
import {
	computeProjectProgress,
	type ProgressUltragoalInput,
	type ProgressWorkflowInput,
	type ProjectProgressInput,
	type ProjectProgressReport,
} from "./project-progress";

/** Session-owned state the overview reads; everything else comes from durable `.gjc` files. */
export interface ProjectProgressSessionView {
	cwd: string;
	/** GJC session id that scopes `.gjc/_session-{id}` state; without it no workflow state is read. */
	sessionId: string | undefined;
	goal: Goal | undefined;
	todoPhases: readonly TodoPhase[];
	subagents: readonly SubagentLifecycle[];
}

function projectWorkflows(state: SkillActiveState | null, retiredPlan?: UltragoalPlan): ProgressWorkflowInput[] {
	return (state?.active_skills ?? [])
		.filter(entry => entry.active !== false && !(retiredPlan && isRetiredUltragoalProjection(retiredPlan, entry)))
		.map(entry => {
			const hud = normalizeWorkflowHudSummary(entry.hud);
			return {
				skill: entry.skill,
				phase: entry.phase?.trim() || "unknown",
				...(hud?.summary ? { summary: hud.summary } : {}),
				chips: (hud?.chips ?? []).map(chip => ({
					label: chip.label,
					...(chip.value ? { value: chip.value } : {}),
					...(chip.severity ? { severity: chip.severity } : {}),
				})),
			};
		});
}

function projectUltragoal(plan: UltragoalPlan): ProgressUltragoalInput | undefined {
	if (plan.goals.length === 0) return undefined;
	return {
		objective: plan.gjcObjective,
		stories: plan.goals.map(goal => ({
			id: goal.id,
			title: goal.title,
			status: goal.status,
			hasVerificationReceipt: typeof goal.completionVerification?.receiptId === "string",
		})),
	};
}

/**
 * Gather progress input strictly by reading state. A source that fails to read
 * is reported as unreadable and excluded; it never aborts the overview and is
 * never replaced by a guess. A source rebuilt from authoritative per-entry
 * records after its snapshot failed to read is reported as recovered; one whose
 * readable derived snapshot listed stale rows is reported as discarded; one whose
 * rows could not be attributed to an authority is reported as unresolved.
 */
export async function collectProjectProgressInput(view: ProjectProgressSessionView): Promise<ProjectProgressInput> {
	const unreadable: ProgressDurableSource[] = [];
	const recovered: ProgressDurableSource[] = [];
	const discarded: ProgressDurableSource[] = [];
	const unresolved: ProgressDurableSource[] = [];
	const sessionId = view.sessionId?.trim() || undefined;
	let workflows: ProgressWorkflowInput[] = [];
	let ultragoal: ProgressUltragoalInput | undefined;
	if (sessionId) {
		// The strict reader distinguishes missing state from an unreadable snapshot
		// and does not let rows from a derived snapshot stand in for their source.
		const [workflowResult, ultragoalResult] = await Promise.allSettled([
			readVisibleSkillActiveStateWithStatus(view.cwd, sessionId),
			readProjectedUltragoalPlan(view.cwd, sessionId),
		]);
		const plan = ultragoalResult.status === "fulfilled" ? ultragoalResult.value : undefined;
		// The marker may be durable before the retiring entry is removed.
		const retiredPlan = plan?.supersededPlanSha256 ? plan : undefined;
		if (workflowResult.status === "rejected" || workflowResult.value.status === "failed") {
			unreadable.push("workflow-state");
		} else {
			workflows = projectWorkflows(workflowResult.value.state, retiredPlan);
			if (workflowResult.value.status === "recovered") recovered.push("workflow-state");
			else if (workflowResult.value.status === "discarded") discarded.push("workflow-state");
			else if (workflowResult.value.status === "unresolved") unresolved.push("workflow-state");
		}
		if (ultragoalResult.status === "rejected") unreadable.push("ultragoal-plan");
		else if (plan && !retiredPlan) ultragoal = projectUltragoal(plan);
	}
	return {
		...(view.goal
			? {
					goal: {
						objective: view.goal.objective,
						status: view.goal.status,
						timeUsedSeconds: view.goal.timeUsedSeconds,
					},
				}
			: {}),
		todos: view.todoPhases.flatMap(phase =>
			phase.tasks.map(task => ({ content: task.content, status: task.status })),
		),
		workflows,
		...(ultragoal ? { ultragoal } : {}),
		subagents: [...view.subagents],
		sessionStateRead: sessionId !== undefined,
		unreadable,
		recovered,
		discarded,
		unresolved,
	};
}

/** The live session state `/progress` and `session.progress` read; satisfied by `AgentSession`. */
export interface ProjectProgressSessionSource {
	getGoalModeState(): GoalModeState | undefined;
	getTodoPhases(): TodoPhase[];
	getSubagentLifecycleStatuses(): SubagentLifecycle[];
}

/**
 * Single entry point shared by the human view and the machine snapshot.
 *
 * Todos come from the persisted branch history, as `/todo` reads them: the live
 * list drops completed and abandoned items when a session is resumed, so it is
 * only the fallback when no todo state was ever persisted. A persisted empty
 * list is authoritative and is not replaced by live state.
 */
export async function buildSessionProjectProgress(
	session: ProjectProgressSessionSource,
	sessionManager: Pick<SessionManager, "getCwd" | "getSessionId" | "getBranch">,
): Promise<ProjectProgressReport> {
	const input = await collectProjectProgressInput({
		cwd: sessionManager.getCwd(),
		sessionId: sessionManager.getSessionId(),
		goal: session.getGoalModeState()?.goal,
		todoPhases: findLatestTodoPhasesFromEntries(sessionManager.getBranch()) ?? session.getTodoPhases(),
		subagents: session.getSubagentLifecycleStatuses(),
	});
	return computeProjectProgress(input);
}
