import { consumePendingGoalModeRequest } from "../../gjc-runtime/goal-mode-request";
import {
	canonicalArgsKey,
	classifyToolOutcome,
	decideTimeoutHold,
	type TimeoutToolOutcome,
	toResultText,
	turnTimeoutFingerprint,
} from "../../goals/continuation-timeout-guard";
import { confirmInteractiveGoalStop } from "../../goals/interactive-stop";
import { type Goal, type GoalModeState, isInheritedUltragoalGoal, normalizeGoal } from "../../goals/state";
import type { AgentSession, AgentSessionEvent } from "../../session/agent-session";
import type { SessionContext, SessionManager } from "../../session/session-manager";
import { formatDuration } from "../../slash-commands/helpers/format";
import type { SubmittedUserInput } from "../types";
import type { ModeGate } from "./mode-gate";

type GoalSubcommand = "set" | "show" | "pause" | "resume" | "drop";

const GOAL_SUBCOMMANDS = new Set<GoalSubcommand>(["set", "show", "pause", "resume", "drop"]);

// C0 except tab and newline, plus DEL and C1. U+FFFD and lone surrogates stay.
const GOAL_STATUS_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;

/** Display text only. The stored objective stays intact, including U+FFFD. */
function goalStatusObjective(objective: string): string {
	GOAL_STATUS_CONTROL.lastIndex = 0;
	if (GOAL_STATUS_CONTROL.exec(objective) === null) return objective;
	const stripped = objective.includes("\u001b") ? Bun.stripANSI(objective) : objective;
	GOAL_STATUS_CONTROL.lastIndex = 0;
	return stripped.replace(GOAL_STATUS_CONTROL, "");
}

interface GoalModeControllerContext {
	readonly session: AgentSession;
	readonly sessionManager: SessionManager;
	readonly modeGate: ModeGate;
	get planModeActive(): boolean;
	get inputCallback(): ((input: SubmittedUserInput) => void) | undefined;
	get hasPendingSubmission(): boolean;
	get hasPendingImages(): boolean;
	get editorText(): string;
	startPendingSubmission(input: {
		text: string;
		inputRewritten?: true;
		customType?: string;
		display?: boolean;
	}): SubmittedUserInput;
	showStatus(message: string): void;
	showWarning(message: string): void;
	showError(message: string): void;
	showHookConfirm(title: string, message: string): Promise<boolean>;
	showHookSelector(title: string, options: string[]): Promise<string | undefined>;
	showHookEditor(title: string, options?: { promptStyle?: boolean }): Promise<string | undefined>;
	updateGoalModeStatus(status: { enabled: boolean; paused: boolean } | undefined): void;
}

function parseGoalSubcommand(args: string): { sub: GoalSubcommand | undefined; rest: string } {
	const trimmed = args.trim();
	if (!trimmed) return { sub: undefined, rest: "" };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return { sub: undefined, rest: trimmed };
	const first = match[1].toLowerCase();
	if (GOAL_SUBCOMMANDS.has(first as GoalSubcommand)) {
		return { sub: first as GoalSubcommand, rest: match[2]?.trim() ?? "" };
	}
	return { sub: undefined, rest: trimmed };
}

/** Owns goal-mode state, continuation scheduling, commands, and session restoration. */
export class GoalModeController {
	#enabled = false;
	#paused = false;
	#previousTools: string[] | undefined;
	#previousMCPToolNames: string[] | undefined;
	#continuationTimer: NodeJS.Timeout | undefined;
	#turnHadToolCalls = false;
	#continuationTurnInFlight = false;
	#suppressNextContinuation = false;
	#goalStopConfirmationPending = false;
	#goalTurnToolStarts = new Map<string, { toolName: string; argsKey: string }>();
	#goalTurnOutcomes: TimeoutToolOutcome[] = [];
	#goalTurnUnpaired = false;
	#goalTurnSnapshotKey: string | undefined;
	#goalHeldSnapshotKey: string | undefined;
	#goalTimeoutFingerprint: string | undefined;
	#goalIdenticalTimeoutStreak = 0;
	#completedExit: Promise<void> | undefined;
	#continuationScheduleId = 0;

	constructor(private readonly ctx: GoalModeControllerContext) {}

	get enabled(): boolean {
		return this.#enabled;
	}

	get paused(): boolean {
		return this.#paused;
	}

	setEnabledForCompatibility(enabled: boolean): void {
		this.#enabled = enabled;
	}

	setPausedForCompatibility(paused: boolean): void {
		this.#paused = paused;
	}

	/**
	 * Drop the predecessor goal binding after a committed switch to a different
	 * session file. No mode entry is written: the predecessor file keeps its goal.
	 */
	async detachForSessionSwitch(): Promise<void> {
		const previousTools = this.#previousTools;
		this.#enabled = false;
		this.#paused = false;
		this.#previousTools = undefined;
		this.#previousMCPToolNames = undefined;
		this.#continuationTurnInFlight = false;
		this.#resetContinuationSuppression();
		this.cancelContinuation();
		this.ctx.modeGate.exit("goal");
		this.#updateStatus();
		if (previousTools === undefined || previousTools.includes("goal")) return;
		const activeTools = this.ctx.session.getActiveToolNames();
		if (!activeTools.includes("goal")) return;
		await this.ctx.session.setActiveToolsByName(
			activeTools.filter(name => name !== "goal"),
			{ explicit: false, persistMCPSelection: false, retryOnMcpCatalogChange: true },
		);
	}

	async beforeGetUserInput(): Promise<void> {
		if (this.ctx.session.getGoalModeState()?.mode === "exiting") {
			await this.#exitCompletedGoal();
		}
	}

	/**
	 * agent_end and the next input prompt both observe the "exiting" state before the
	 * exit clears it; they must share one exit instead of racing two tool restores.
	 */
	#exitCompletedGoal(): Promise<void> {
		this.#completedExit ??= this.exit({ reason: "completed", silent: true }).finally(() => {
			this.#completedExit = undefined;
		});
		return this.#completedExit;
	}

	#canSubmitContinuation(scheduleId: number): boolean {
		if (scheduleId !== this.#continuationScheduleId) return false;
		if (this.#goalStopConfirmationPending) return false;
		if (this.ctx.session.isAwaitingJobs) return false;
		if (this.ctx.planModeActive || !this.ctx.inputCallback || !this.#enabled || this.#paused) return false;
		if (this.ctx.hasPendingSubmission || this.ctx.editorText.trim() || this.ctx.hasPendingImages) return false;
		const state = this.ctx.session.getGoalModeState();
		return Boolean(state?.enabled && state.goal.status === "active");
	}

	async scheduleContinuation(): Promise<void> {
		this.cancelContinuation();
		const scheduleId = this.#continuationScheduleId;
		if (this.#goalStopConfirmationPending) return;
		if (this.ctx.session.isAwaitingJobs) {
			this.#continuationTurnInFlight = false;
			return;
		}
		if (!this.ctx.inputCallback) return;
		if (!this.ctx.session.settings.get("goal.continuationModes").includes("interactive")) return;
		if (this.ctx.planModeActive || !this.#enabled || this.#paused || this.#suppressNextContinuation) return;
		if (this.ctx.hasPendingSubmission || this.ctx.editorText.trim() || this.ctx.hasPendingImages) return;
		const state = this.ctx.session.getGoalModeState();
		if (!state?.enabled || state.goal.status !== "active") return;
		const prompt = await this.ctx.session.goalRuntime.buildContinuationPromptIfAllowed();
		if (scheduleId !== this.#continuationScheduleId || !prompt) return;
		this.#continuationTimer = setTimeout(() => {
			this.#continuationTimer = undefined;
			void (async () => {
				if (!this.#canSubmitContinuation(scheduleId)) return;
				if (this.ctx.session.isStreaming || this.ctx.session.isCompacting) {
					void this.scheduleContinuation();
					return;
				}
				const prompt = await this.ctx.session.goalRuntime.buildContinuationPromptIfAllowed();
				if (!prompt) return;
				// Composer state, admission, or session state can change while the
				// continuation prompt checks filesystem gates. Revalidate immediately
				// before handing the prompt to the interactive submission path.
				if (!this.#canSubmitContinuation(scheduleId)) return;
				if (this.ctx.session.isStreaming || this.ctx.session.isCompacting) {
					void this.scheduleContinuation();
					return;
				}
				const inputCallback = this.ctx.inputCallback;
				if (!inputCallback) return;
				this.#continuationTurnInFlight = true;
				inputCallback(
					this.ctx.startPendingSubmission({ text: prompt, customType: "goal-continuation", display: false }),
				);
			})();
		}, 800);
	}

	cancelContinuation(): void {
		this.#continuationScheduleId++;
		if (this.#continuationTimer) clearTimeout(this.#continuationTimer);
		this.#continuationTimer = undefined;
	}

	onPendingSubmissionFinished(customType?: string): void {
		if (customType === "goal-continuation") this.#continuationTurnInFlight = false;
	}

	onUserSubmission(): void {
		this.#resetContinuationSuppression();
	}

	onUserInterrupt(): void {
		this.cancelContinuation();
		this.#suppressNextContinuation = true;
		this.#continuationTurnInFlight = false;
	}

	async handleSessionEvent(event: AgentSessionEvent): Promise<void> {
		if (event.type === "agent_start") {
			this.#turnHadToolCalls = false;
			this.#goalTurnToolStarts.clear();
			this.#goalTurnOutcomes = [];
			this.#goalTurnUnpaired = false;
			const goal = this.ctx.session.getGoalModeState()?.goal;
			this.#goalTurnSnapshotKey = goal ? `${goal.id}\u0000${goal.objective}` : undefined;
			this.cancelContinuation();
			return;
		}
		if (event.type === "tool_execution_start") {
			this.#turnHadToolCalls = true;
			this.#goalTurnToolStarts.set(event.toolCallId, {
				toolName: event.toolName,
				argsKey: canonicalArgsKey(event.args),
			});
			if (!this.#continuationTurnInFlight) this.#resetContinuationSuppression();
			return;
		}
		if (event.type === "tool_execution_end") {
			const start = this.#goalTurnToolStarts.get(event.toolCallId);
			if (!start) {
				this.#turnHadToolCalls = true;
				this.#goalTurnUnpaired = true;
			} else {
				this.#goalTurnOutcomes.push({
					...start,
					kind: classifyToolOutcome(event.isError, toResultText(event.result)),
				});
				this.#goalTurnToolStarts.delete(event.toolCallId);
			}
			return;
		}
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			this.#resetContinuationSuppression();
			return;
		}
		if (event.type === "goal_updated") {
			if (event.state?.goal?.status === "dropped") {
				await this.exit({ reason: "dropped", silent: true });
				return;
			}
			const goal = event.state?.goal;
			const snapshotKey = goal ? `${goal.id}\u0000${goal.objective}` : undefined;
			if (this.#goalHeldSnapshotKey !== undefined && this.#goalHeldSnapshotKey !== snapshotKey)
				this.#resetContinuationSuppression();
			if (event.state?.enabled && !this.#previousTools) this.#previousTools = this.ctx.session.getActiveToolNames();
			this.#enabled = event.state?.enabled === true;
			this.#paused = event.state?.enabled !== true && event.state?.goal?.status === "paused";
			if (this.#enabled || this.#paused) this.ctx.modeGate.enter("goal");
			else this.ctx.modeGate.exit("goal");
			if (!event.state?.enabled) {
				this.#resetContinuationSuppression();
				this.cancelContinuation();
			}
			this.#updateStatus();
			return;
		}
		if (event.type !== "agent_end") return;
		const lastAssistant = event.messages.findLast(message => message.role === "assistant");
		if (event.stopReason === "cancelled" || lastAssistant?.stopReason === "aborted") {
			this.onUserInterrupt();
			return;
		}
		if (this.ctx.session.isAwaitingJobs) {
			this.#continuationTurnInFlight = false;
			this.cancelContinuation();
			return;
		}
		if (this.#continuationTurnInFlight) {
			this.#suppressNextContinuation = !this.#turnHadToolCalls;
			const fingerprint =
				this.#goalTurnToolStarts.size > 0 || this.#goalTurnUnpaired
					? null
					: turnTimeoutFingerprint(this.#goalTurnOutcomes);
			const decision = decideTimeoutHold(
				{
					heldSnapshotKey: this.#goalHeldSnapshotKey,
					fingerprint: this.#goalTimeoutFingerprint,
					streak: this.#goalIdenticalTimeoutStreak,
				},
				{ snapshotKey: this.#goalTurnSnapshotKey ?? "", fingerprint },
			);
			if (fingerprint === null) this.#resetTimeoutHold();
			else {
				this.#goalHeldSnapshotKey = decision.next.heldSnapshotKey;
				this.#goalTimeoutFingerprint = decision.next.fingerprint;
				this.#goalIdenticalTimeoutStreak = decision.next.streak;
			}
			if (decision.hold) {
				this.#suppressNextContinuation = true;
				this.ctx.showStatus(
					`Goal paused for attention: repeated identical timeout from ${this.#goalTurnOutcomes[0]?.toolName ?? "tool"}. Send a message to continue.`,
				);
			}
			this.#continuationTurnInFlight = false;
		} else {
			this.#resetTimeoutHold();
		}
		if (this.ctx.session.getGoalModeState()?.mode === "exiting") {
			await this.#exitCompletedGoal();
			return;
		}
		this.scheduleContinuation();
	}

	/**
	 * Restore durable goal state. Recovery hydration deliberately performs only
	 * in-memory restoration: it neither consumes a pending request nor repairs
	 * invalid persisted state by writing a fallback mode entry.
	 */
	async restoreFromSession(
		sessionContext: SessionContext,
		options?: { recoveryHydration?: boolean },
	): Promise<boolean> {
		const session = this.ctx.session;
		const sessionId = this.ctx.sessionManager.getSessionId();
		const cwd = this.ctx.sessionManager.getCwd();
		const recoveryHydration = options?.recoveryHydration === true;
		const savedGoal = normalizeGoal(sessionContext.modeData?.goal) ?? undefined;
		const goalOwnerBeforeCancellationCheck = this.#goalOwnerId(session);
		const cancelled = await session.isGoalRunCancelled({ goal: savedGoal });
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
		if (this.#goalOwnerId(session) !== goalOwnerBeforeCancellationCheck) return false;
		if (cancelled) {
			this.cancelContinuation();
			if (sessionContext.mode !== "goal" && sessionContext.mode !== "goal_paused") return false;
			this.#enabled = false;
			this.#paused = false;
			const goalOwnerBeforeConfirmedCancellationCheck = this.#goalOwnerId(session);
			const confirmedCancelled = await session.isGoalRunCancelled({ confirmedOnly: true, goal: savedGoal });
			if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
			if (this.#goalOwnerId(session) !== goalOwnerBeforeConfirmedCancellationCheck) return false;
			if (!confirmedCancelled) {
				const goal = savedGoal;
				if (goal && (goal.status === "active" || goal.status === "paused")) {
					await session.setGoalModeState({ enabled: false, mode: "active", goal });
				}
				if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
				this.ctx.showWarning(
					"Automatic continuation held. Confirm /goal drop --force interactively to abandon the goal.",
				);
			}
			return true;
		}
		const goalEnabled = session.settings.get("goal.enabled");
		if (!goalEnabled && (sessionContext.mode === "goal" || sessionContext.mode === "goal_paused")) {
			if (recoveryHydration) return false;
			session.appendModeChangeInBackground("none");
			return true;
		}
		if (sessionContext.mode === "goal" || sessionContext.mode === "goal_paused") {
			const goal = normalizeGoal(sessionContext.modeData?.goal) ?? undefined;
			if (!goal) {
				if (recoveryHydration) throw new Error("Recovery hydration rejected an invalid persisted goal state.");
				session.appendModeChangeInBackground("none");
				return true;
			}
			const inherited = isInheritedUltragoalGoal(goal, sessionId);
			await session.setGoalModeState({ enabled: sessionContext.mode === "goal", mode: "active", goal });
			if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
			if (recoveryHydration) {
				this.#enabled = sessionContext.mode === "goal" && !inherited;
				this.#paused = sessionContext.mode === "goal_paused" || inherited;
				if (this.#enabled || this.#paused) this.ctx.modeGate.enter("goal");
				this.#updateStatus();
				return true;
			}
			const restored = await session.goalRuntime.onThreadResumed();
			const restoredGoal = restored?.goal;
			const restoreValidation = restoredGoal
				? await this.#restoreStillValid(session, sessionId, cwd, restoredGoal.id)
				: "invalid";
			// A confirmed stop or session switch can land while onThreadResumed awaits
			// continuation checks or goal-update delivery. Do not adopt stale state.
			if (!restoredGoal || restoreValidation !== "valid") {
				if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
				const currentState = session.getGoalModeState();
				// A same-session replacement owns the controller now; a stale restore for
				// the older goal must not clear it or disable its continuation.
				const restorationGoalId = restoredGoal?.id ?? savedGoal?.id;
				if (currentState?.goal && restorationGoalId && currentState.goal.id !== restorationGoalId) return false;
				if (
					restoreValidation === "changed" &&
					currentState?.goal &&
					restorationGoalId &&
					currentState.goal.id === restorationGoalId
				) {
					// A newer same-goal transition (for example an SDK resume or pause) won
					// while validation was in flight; adopt its controller state without
					// clearing or disabling the live goal.
					await this.handleSessionEvent({
						type: "goal_updated",
						goal: currentState.goal,
						state: currentState,
					});
					return false;
				}
				this.#clearRestoredState();
				const goalOwnerBeforeConfirmedCancellationCheck = this.#goalOwnerId(session);
				const confirmedCancelled =
					!currentState?.goal || (currentState.goal.status !== "active" && currentState.goal.status !== "paused")
						? true
						: await session.isGoalRunCancelled({ confirmedOnly: true, goal: savedGoal });
				if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
				if (this.#goalOwnerId(session) !== goalOwnerBeforeConfirmedCancellationCheck) return false;
				if (
					!confirmedCancelled &&
					currentState?.goal &&
					(currentState.goal.status === "active" || currentState.goal.status === "paused")
				) {
					await session.setGoalModeState({ enabled: false, mode: "active", goal: currentState.goal });
					if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
					this.ctx.showWarning(
						"Automatic continuation held. Confirm /goal drop --force interactively to abandon the goal.",
					);
				}
				this.#updateStatus();
				return true;
			}
			this.#enabled = restored.enabled === true;
			this.#paused = restored.enabled !== true && restored.goal.status === "paused";
			if (this.#enabled || this.#paused) this.ctx.modeGate.enter("goal");
			this.#previousTools = session.getActiveToolNames();
			this.#previousMCPToolNames = session.getActiveMCPToolNames();
			if (!session.isExplicitEmptyToolSelection()) {
				await session.setActiveToolsByName([...new Set([...this.#previousTools, "goal"])], {
					explicit: false,
					persistMCPSelection: false,
					retryOnMcpCatalogChange: true,
				});
				const restoreValidation = await this.#restoreStillValid(session, sessionId, cwd, restored.goal.id);
				if (restoreValidation !== "valid") {
					if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
					if (this.#hasReplacementGoal(session, restored.goal.id)) return false;
					const currentState = session.getGoalModeState();
					if (restoreValidation === "changed" && currentState?.goal && currentState.goal.id === restored.goal.id) {
						// A newer same-goal transition won while tools were being updated;
						// keep the updated tools and adopt the live controller state.
						await this.handleSessionEvent({
							type: "goal_updated",
							goal: currentState.goal,
							state: currentState,
						});
						return false;
					}
					const previousTools = this.#previousTools;
					if (previousTools) {
						await session.setActiveToolsByName(this.#restoreToolsWithCurrentMCPSelection(previousTools), {
							explicit: false,
							persistMCPSelection: false,
							retryOnMcpCatalogChange: true,
						});
						if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
						if (this.#hasReplacementGoal(session, restored.goal.id)) return false;
					}
					this.#clearRestoredState();
					this.ctx.modeGate.exit("goal");
					this.#updateStatus();
					return true;
				}
			}
			this.#updateStatus();
			return true;
		}
		if (recoveryHydration) return false;
		if (session.isExplicitEmptyToolSelection()) return false;
		const pendingGoal = goalEnabled ? await consumePendingGoalModeRequest(cwd, sessionId) : null;
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
		if (!pendingGoal) return false;
		const pendingCancelled = await session.isGoalRunCancelled();
		if (!this.#isSameLogicalSession(session, sessionId, cwd) || pendingCancelled) return false;
		const entered = await this.enter({
			objective: pendingGoal.objective,
			provenance: pendingGoal.provenance,
			silent: true,
		});
		if (!entered) return false;
		this.scheduleContinuation();
		return true;
	}

	#isSameLogicalSession(session: AgentSession, sessionId: string, cwd: string): boolean {
		return (
			this.ctx.session === session &&
			this.ctx.sessionManager.getSessionId() === sessionId &&
			this.ctx.sessionManager.getCwd() === cwd
		);
	}

	async #entryStillOwned(
		session: AgentSession,
		sessionId: string,
		cwd: string,
		goalId: string,
		expectedOwner: string | undefined,
	): Promise<boolean> {
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
		const current = session.getGoalModeState();
		if (!current?.goal || current.goal.id !== goalId) return false;
		if (this.#goalOwnerId(session) !== expectedOwner) return false;
		if (await session.isGoalRunCancelled({ goal: current.goal })) return false;
		return this.#isSameLogicalSession(session, sessionId, cwd) && this.#goalOwnerId(session) === expectedOwner;
	}

	async #canSubmitOwnedObjective(
		session: AgentSession,
		sessionId: string,
		cwd: string,
		goalId: string,
		expectedOwner: string | undefined,
	): Promise<boolean> {
		if (!this.#enabled) return false;
		const current = session.getGoalModeState();
		if (!current?.enabled || current.goal.id !== goalId || current.goal.status !== "active") return false;
		if (!(await this.#entryStillOwned(session, sessionId, cwd, goalId, expectedOwner))) return false;
		if (!this.#enabled) return false;
		const latest = session.getGoalModeState();
		return latest?.enabled === true && latest.goal.id === goalId && latest.goal.status === "active";
	}

	#hasReplacementGoal(session: AgentSession, restorationGoalId: string): boolean {
		const current = session.getGoalModeState()?.goal;
		return current !== undefined && current.id !== restorationGoalId;
	}

	/** Cancellation-relevant ownership fingerprint; routine usage accounting must not invalidate a pending command. */
	#goalOwnerId(session: AgentSession): string | undefined {
		const state = session.getGoalModeState();
		if (!state) return undefined;
		const { goal } = state;
		return JSON.stringify([
			goal.id,
			goal.objective,
			goal.status,
			goal.createdAt,
			goal.provenance?.source ?? null,
			goal.provenance?.source === "ultragoal" ? goal.provenance.runId : null,
			goal.provenance?.source === "ultragoal" ? goal.provenance.goalId : null,
			state.enabled,
			state.mode,
			state.reason ?? null,
		]);
	}

	async #restoreStillValid(
		session: AgentSession,
		sessionId: string,
		cwd: string,
		goalId: string,
	): Promise<"valid" | "cancelled" | "changed" | "invalid"> {
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return "invalid";
		const currentState = session.getGoalModeState();
		const current = currentState?.goal;
		if (!current || current.id !== goalId) return "invalid";
		if (await session.isGoalRunCancelled({ goal: current })) return "cancelled";
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return "invalid";
		const latestState = session.getGoalModeState();
		const latest = latestState?.goal;
		if (!latest || latest.id !== goalId) return "invalid";
		if (
			latest.status !== current.status ||
			latestState?.enabled !== currentState.enabled ||
			latestState?.mode !== currentState.mode
		) {
			return "changed";
		}
		return "valid";
	}

	#clearRestoredState(): void {
		this.#enabled = false;
		this.#paused = false;
		this.#previousTools = undefined;
		this.#previousMCPToolNames = undefined;
		this.#continuationTurnInFlight = false;
		this.#resetContinuationSuppression();
		this.cancelContinuation();
	}

	async handleCommand(rest?: string, inputRewritten?: true): Promise<void> {
		try {
			if (rest?.trim() === "drop --force") return await this.#drop(true);
			if (this.ctx.planModeActive) return this.ctx.showWarning("Exit plan mode first.");
			if (!this.ctx.session.settings.get("goal.enabled"))
				return this.ctx.showWarning("Goal mode is disabled. Enable it in settings (goal.enabled).");
			const { sub, rest: subRest } = parseGoalSubcommand(rest ?? "");
			if (sub) return await this.#dispatchSubcommand(sub, subRest, inputRewritten);
			if (this.#enabled) {
				if (subRest)
					return this.ctx.showStatus(
						"Goal mode is already active. Use /goal to manage it, or /goal drop to start over.",
					);
				return await this.#openMenu("active");
			}
			if (this.#getPausedState()) {
				if (subRest)
					return this.ctx.showWarning("Resume the current goal first, or drop it before setting a new objective.");
				return await this.#openMenu("paused");
			}
			const objective = subRest || (await this.ctx.showHookEditor("Goal objective", { promptStyle: true }))?.trim();
			if (objective) await this.#startFromObjective(objective, subRest ? inputRewritten : undefined);
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	async enter(options: {
		objective?: string;
		provenance?: Goal["provenance"];
		resume?: boolean;
		silent?: boolean;
	}): Promise<boolean> {
		if (this.#enabled) return true;
		if (!this.ctx.modeGate.enter("goal")) {
			this.ctx.showWarning("Exit plan mode first.");
			return false;
		}
		const session = this.ctx.session;
		const sessionId = this.ctx.sessionManager.getSessionId();
		const cwd = this.ctx.sessionManager.getCwd();
		const previousGoalState = this.ctx.session.getGoalModeState();
		this.#previousTools = this.ctx.session.getActiveToolNames();
		this.#previousMCPToolNames = this.ctx.session.getActiveMCPToolNames();
		this.#paused = false;
		let state: GoalModeState;
		let entryOwner: string | undefined;
		try {
			state = options.resume
				? await this.ctx.session.goalRuntime.resumeGoal()
				: await this.ctx.session.goalRuntime.createGoal({
						objective: options.objective ?? "",
						provenance: options.provenance,
					});
			entryOwner = this.#goalOwnerId(session);
			if (!(await this.#entryStillOwned(session, sessionId, cwd, state.goal.id, entryOwner))) return false;
			if (!this.ctx.session.isExplicitEmptyToolSelection()) {
				await this.ctx.session.setActiveToolsByName(
					[...new Set([...this.#restoreToolsWithCurrentMCPSelection(this.#previousTools), "goal"])],
					{
						explicit: false,
						persistMCPSelection: false,
						retryOnMcpCatalogChange: true,
					},
				);
			}
			if (!(await this.#entryStillOwned(session, sessionId, cwd, state.goal.id, entryOwner))) return false;
		} catch (error) {
			if (!this.#isSameLogicalSession(session, sessionId, cwd)) throw error;
			const currentGoalState = this.ctx.session.getGoalModeState();
			const goalWasActivated =
				currentGoalState?.enabled === true &&
				currentGoalState.goal.status === "active" &&
				(options.resume
					? previousGoalState?.goal.status === "paused" && currentGoalState.goal.id === previousGoalState.goal.id
					: currentGoalState.goal.id !== previousGoalState?.goal.id);
			let rollbackError: unknown;
			if (goalWasActivated) {
				try {
					if (options.resume) await this.ctx.session.goalRuntime.pauseGoal();
					else await this.ctx.session.goalRuntime.dropGoal();
				} catch (goalRollbackError) {
					rollbackError = goalRollbackError;
				}
			}
			const rollbackState = this.ctx.session.getGoalModeState();
			this.#enabled = rollbackState?.enabled === true;
			this.#paused = rollbackState?.enabled !== true && rollbackState?.goal.status === "paused";
			this.#previousTools = undefined;
			this.#previousMCPToolNames = undefined;
			this.#continuationTurnInFlight = false;
			this.#resetContinuationSuppression();
			this.cancelContinuation();
			if (this.#enabled || this.#paused) this.ctx.modeGate.enter("goal");
			else this.ctx.modeGate.exit("goal");
			this.#updateStatus();
			if (rollbackError !== undefined) {
				throw new AggregateError(
					[error, rollbackError],
					"Goal-mode entry failed and goal state rollback also failed",
				);
			}
			throw error;
		}
		await this.ctx.session.setGoalModeState(state);
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
		const currentState = session.getGoalModeState();
		if (!currentState?.enabled || currentState.goal.id !== state.goal.id) return false;
		if (!(await this.#entryStillOwned(session, sessionId, cwd, state.goal.id, entryOwner))) return false;
		this.#enabled = true;
		this.#resetContinuationSuppression();
		this.#updateStatus();
		if (this.ctx.session.isStreaming) await this.ctx.session.sendGoalModeContext({ deliverAs: "steer" });
		if (!options.silent) this.ctx.showStatus(options.resume ? "Goal mode resumed." : "Goal mode enabled.");
		return true;
	}

	async exit(options?: {
		silent?: boolean;
		paused?: boolean;
		reason?: "completed" | "paused" | "dropped";
	}): Promise<void> {
		const shouldRestoreTools =
			this.#previousTools &&
			options?.reason !== "dropped" &&
			(this.#enabled || options?.reason === "completed" || options?.paused);
		if (shouldRestoreTools && this.#previousTools)
			await this.ctx.session.setActiveToolsByName(this.#restoreToolsWithCurrentMCPSelection(this.#previousTools), {
				explicit: false,
				persistMCPSelection: false,
				retryOnMcpCatalogChange: true,
			});
		const currentState = this.ctx.session.getGoalModeState();
		if (options?.reason === "completed") {
			await this.ctx.session.setGoalModeState(undefined);
			this.ctx.session.appendModeChangeInBackground("none");
			this.ctx.session.appendCustomEntryInBackground("goal-completed", {
				objective: currentState?.goal?.objective,
				tokensUsed: currentState?.goal?.tokensUsed,
				timeUsedSeconds: currentState?.goal?.timeUsedSeconds,
			});
		}
		this.#enabled = false;
		this.#paused = options?.paused ?? false;
		this.#previousTools = undefined;
		this.#previousMCPToolNames = undefined;
		this.#continuationTurnInFlight = false;
		this.#resetContinuationSuppression();
		this.cancelContinuation();
		if (!this.#paused) this.ctx.modeGate.exit("goal");
		this.#updateStatus();
		if (!options?.silent)
			this.ctx.showStatus(
				options?.reason === "completed"
					? "Goal mode completed."
					: options?.reason === "dropped"
						? "Goal dropped."
						: options?.paused
							? "Goal mode paused."
							: "Goal mode disabled.",
			);
	}

	#restoreToolsWithCurrentMCPSelection(previousTools: readonly string[]): string[] {
		const previousMCPToolNames = new Set(this.#previousMCPToolNames ?? []);
		return [
			...new Set([
				...previousTools.filter(name => !previousMCPToolNames.has(name)),
				...this.ctx.session.getActiveMCPToolNames(),
			]),
		];
	}

	#getPausedState(): GoalModeState | undefined {
		const state = this.ctx.session.getGoalModeState();
		return state?.goal && !state.enabled && state.goal.status === "paused" ? state : undefined;
	}

	#updateStatus(): void {
		this.ctx.updateGoalModeStatus(
			this.#enabled || this.#paused ? { enabled: this.#enabled, paused: this.#paused } : undefined,
		);
	}

	#resetTimeoutHold(): void {
		this.#goalTurnToolStarts.clear();
		this.#goalTurnOutcomes = [];
		this.#goalTurnUnpaired = false;
		this.#goalTurnSnapshotKey = undefined;
		this.#goalHeldSnapshotKey = undefined;
		this.#goalTimeoutFingerprint = undefined;
		this.#goalIdenticalTimeoutStreak = 0;
	}

	#resetContinuationSuppression(): void {
		this.#suppressNextContinuation = false;
		this.#resetTimeoutHold();
	}

	async #dispatchSubcommand(sub: GoalSubcommand, rest: string, inputRewritten?: true): Promise<void> {
		switch (sub) {
			case "set":
				return await this.#set(rest, inputRewritten);
			case "show":
				return this.#showDetails();
			case "pause":
				return await this.#pause();
			case "resume":
				return await this.#resume();
			case "drop":
				if (rest && rest !== "--force") return this.ctx.showWarning("Usage: /goal drop [--force]");
				return await this.#drop(rest === "--force");
		}
	}

	async #openMenu(state: "active" | "paused"): Promise<void> {
		const goal = this.ctx.session.getGoalModeState()?.goal;
		if (!goal) return;
		const visible = goalStatusObjective(goal.objective);
		const summary = visible.length > 48 ? `${visible.slice(0, 47)}…` : visible;
		const choice = await this.ctx.showHookSelector(
			state === "active" ? `Goal: ${summary} (${goal.status})` : `Goal paused: ${summary}`,
			state === "active" ? ["Show details", "Pause", "Drop"] : ["Resume", "Show details", "Drop"],
		);
		if (choice === "Show details") this.#showDetails();
		else if (choice === "Pause") await this.#pause();
		else if (choice === "Resume") await this.#resume();
		else if (choice === "Drop") await this.#drop();
	}

	#showDetails(): void {
		const state = this.ctx.session.getGoalModeState();
		const goal = state?.goal;
		if (!goal) return this.ctx.showStatus("No goal set.");
		this.ctx.showStatus(
			[
				`Objective: ${goalStatusObjective(goal.objective)}`,
				`Status: ${goal.status}${state?.enabled ? "" : " (paused)"}`,
				`Tokens used: ${goal.tokensUsed.toLocaleString()}`,
				`Time spent: ${formatDuration(goal.timeUsedSeconds * 1000)}`,
			].join("\n"),
		);
	}

	async #pause(): Promise<void> {
		if (!this.#enabled) return this.ctx.showWarning("No active goal to pause.");
		await this.ctx.session.goalRuntime.pauseGoal();
		await this.exit({ paused: true, reason: "paused" });
	}

	async #resume(): Promise<void> {
		if (!this.#getPausedState()) return this.ctx.showWarning("No paused goal to resume.");
		const goal = this.ctx.session.getGoalModeState()?.goal;
		// An inherited Ultragoal goal is paused on purpose: this fork does not own the
		// run, and goal-state normalization forces it back to paused. Reporting success
		// here would leave the user with a "resumed" goal that never continues.
		if (isInheritedUltragoalGoal(goal, this.ctx.sessionManager.getSessionId()))
			return this.ctx.showWarning(
				"This goal was inherited from the Ultragoal run that created this session; a fork cannot resume it. Resume the run from the original session, or drop this goal here and create a new one.",
			);
		const resumed = await this.enter({ resume: true, silent: true });
		if (!resumed) return;
		this.ctx.showStatus("Goal mode resumed.");
		this.scheduleContinuation();
	}

	async #shouldRearmRejectedForceDrop(
		session: AgentSession,
		sessionId: string,
		cwd: string,
		goal: Goal | undefined,
		error: unknown,
	): Promise<boolean> {
		if (typeof error === "object" && error !== null && (error as { cancelled?: unknown }).cancelled === true)
			return false;
		if (!goal || !this.#enabled || this.#paused) return false;
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
		const goalSource = goal.provenance?.source;
		const goalRunId = goal.provenance?.source === "ultragoal" ? goal.provenance.runId : undefined;
		const state = session.getGoalModeState();
		const current = state?.goal;
		if (!state?.enabled || !current || current.status !== "active") return false;
		if (
			current.id !== goal.id ||
			current.provenance?.source !== goalSource ||
			(current.provenance?.source === "ultragoal" && current.provenance.runId !== goalRunId)
		)
			return false;
		try {
			if (await session.isGoalRunCancelled({ goal: current })) return false;
		} catch {
			return false;
		}
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return false;
		const latest = session.getGoalModeState();
		return (
			latest?.enabled === true &&
			latest.goal.status === "active" &&
			latest.goal.id === goal.id &&
			latest.goal.provenance?.source === goalSource &&
			(latest.goal.provenance?.source !== "ultragoal" || latest.goal.provenance.runId === goalRunId)
		);
	}

	async #drop(force = false): Promise<void> {
		if (force) {
			const session = this.ctx.session;
			const sessionId = session.sessionManager.getSessionId();
			const cwd = session.sessionManager.getCwd();
			const goal = session.getGoalModeState()?.goal;
			const goalId = goal?.id;
			const source = goal?.provenance?.source;
			const runId = goal?.provenance?.source === "ultragoal" ? goal.provenance.runId : undefined;
			const inherited = isInheritedUltragoalGoal(goal, sessionId);
			const confirmationDetail = inherited
				? "Stop the current turn and its exact owned background work, disable automatic continuation, and stop only this fork-local goal? The parent Ultragoal run remains active. The plan and ledger are retained; unfinished work is not marked complete."
				: "Stop the current turn and its exact owned background work, disable automatic continuation, and abandon any associated Ultragoal run? The plan and ledger are retained; unfinished work is not marked complete.";
			this.cancelContinuation();
			this.#goalStopConfirmationPending = true;
			let result: { execution?: { turn?: string; ownedWork?: string } } | undefined;
			let failure: { error: unknown } | undefined;
			try {
				result = (await confirmInteractiveGoalStop(
					() => this.ctx.session,
					() => this.ctx.showHookConfirm("Stop and drop this goal?", confirmationDetail),
					() => this.cancelContinuation(),
				)) as { execution?: { turn?: string; ownedWork?: string } } | undefined;
			} catch (error) {
				failure = { error };
			} finally {
				this.#goalStopConfirmationPending = false;
			}
			if (failure) {
				if (await this.#shouldRearmRejectedForceDrop(session, sessionId, cwd, goal, failure.error))
					await this.scheduleContinuation();
				throw failure.error;
			}
			if (!result) {
				if (
					this.ctx.session === session &&
					session.sessionManager.getSessionId() === sessionId &&
					session.sessionManager.getCwd() === cwd
				)
					await this.scheduleContinuation();
				return;
			}
			if (this.ctx.session !== session) return;
			// Cleanup can outlive a switch on the same AgentSession. A successful drop clears the goal.
			if (session.sessionManager.getSessionId() !== sessionId || session.sessionManager.getCwd() !== cwd) return;
			const current = session.getGoalModeState()?.goal;
			if (
				current &&
				(current.id !== goalId ||
					current.provenance?.source !== source ||
					(current.provenance?.source === "ultragoal" && current.provenance.runId !== runId))
			)
				return;
			await this.exit({ reason: "dropped", silent: true });
			const inheritedNote = inherited ? " The parent Ultragoal run remains active." : "";
			const droppedLabel = inherited ? "Goal dropped locally" : "Goal dropped";
			if (result.execution?.turn === "stopped" && result.execution?.ownedWork === "stopped") {
				this.ctx.showStatus(`${droppedLabel}. Execution and its exact owned work stopped.${inheritedNote}`);
			} else {
				this.ctx.showWarning(
					`${droppedLabel} and automatic continuation disabled. Execution termination is uncertain; do not assume the turn or its owned work stopped.${inheritedNote}`,
				);
			}
			return;
		}
		if (!this.#enabled && !this.#getPausedState()) return this.ctx.showWarning("No goal to drop.");
		if (
			!(await this.ctx.showHookConfirm(
				"Drop goal?",
				"Remove the inline goal? This does not interrupt the running turn or cancel the durable Ultragoal plan. Accumulated usage stays in the session log.",
			))
		)
			return;
		await this.ctx.session.goalRuntime.dropGoal();
		await this.exit({ reason: "dropped" });
	}

	async #startFromObjective(objective: string, inputRewritten?: true): Promise<void> {
		const session = this.ctx.session;
		const sessionId = this.ctx.sessionManager.getSessionId();
		const cwd = this.ctx.sessionManager.getCwd();
		if (!(await this.enter({ objective, silent: true }))) return;
		const state = session.getGoalModeState();
		if (!state) return;
		if (!(await this.#canSubmitOwnedObjective(session, sessionId, cwd, state.goal.id, this.#goalOwnerId(session))))
			return;
		this.#resetContinuationSuppression();
		this.ctx.inputCallback?.(
			this.ctx.startPendingSubmission({ text: objective, ...(inputRewritten ? { inputRewritten: true } : {}) }),
		);
	}

	async #replaceFromObjective(objective: string, inputRewritten?: true): Promise<void> {
		const session = this.ctx.session;
		const sessionId = this.ctx.sessionManager.getSessionId();
		const cwd = this.ctx.sessionManager.getCwd();
		const state = await session.goalRuntime.replaceGoal({ objective });
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return;
		const entryOwner = this.#goalOwnerId(session);
		if (!(await this.#entryStillOwned(session, sessionId, cwd, state.goal.id, entryOwner))) return;
		await session.setGoalModeState(state);
		if (!this.#isSameLogicalSession(session, sessionId, cwd)) return;
		const current = session.getGoalModeState();
		if (!current?.enabled || current.goal.id !== state.goal.id) return;
		if (!(await this.#entryStillOwned(session, sessionId, cwd, state.goal.id, entryOwner))) return;
		this.#enabled = true;
		this.#paused = false;
		this.#resetContinuationSuppression();
		this.#updateStatus();
		if (session.isStreaming) await session.sendGoalModeContext({ deliverAs: "steer" });
		if (!(await this.#canSubmitOwnedObjective(session, sessionId, cwd, state.goal.id, entryOwner))) return;
		this.ctx.inputCallback?.(
			this.ctx.startPendingSubmission({ text: objective, ...(inputRewritten ? { inputRewritten: true } : {}) }),
		);
	}

	async #set(rest: string, inputRewritten?: true): Promise<void> {
		if (!this.#enabled && this.#getPausedState())
			return this.ctx.showWarning("Resume the current goal first, or drop it before setting a new objective.");
		const objective = rest || (await this.ctx.showHookEditor("Goal objective", { promptStyle: true }))?.trim();
		if (!objective) return;
		const objectiveRewritten = rest ? inputRewritten : undefined;
		if (this.#enabled) await this.#replaceFromObjective(objective, objectiveRewritten);
		else await this.#startFromObjective(objective, objectiveRewritten);
	}
}
