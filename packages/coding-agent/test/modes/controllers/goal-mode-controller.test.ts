import { describe, expect, spyOn, test } from "bun:test";
import type { AssistantMessage } from "@gajae-code/ai";
import { bindInteractiveGoalStop } from "../../../src/goals/interactive-stop";
import type { GoalModeState } from "../../../src/goals/state";
import { GoalModeController } from "../../../src/modes/controllers/goal-mode-controller";
import { ModeGate } from "../../../src/modes/controllers/mode-gate";
import type { AgentSession } from "../../../src/session/agent-session";
import type { SessionManager } from "../../../src/session/session-manager";

describe("GoalModeController", () => {
	for (const terminal of ["cancelled", "aborted"] as const) {
		test(`does not schedule after ${terminal} agent_end and preserves the active goal`, async () => {
			const state: GoalModeState = {
				enabled: true,
				mode: "active",
				goal: {
					id: "goal",
					objective: "Finish",
					status: "active",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: 1,
					updatedAt: 1,
				},
			};
			const session = {
				settings: { get: () => ["interactive"] },
				getGoalModeState: () => state,
				getActiveToolNames: () => [],
				goalRuntime: { buildContinuationPromptIfAllowed: async () => "Continue" },
			} as unknown as AgentSession;
			const controller = new GoalModeController({
				session,
				sessionManager: {} as SessionManager,
				modeGate: new ModeGate(),
				planModeActive: false,
				inputCallback: () => {
					throw new Error("Cancelled goal must not continue");
				},
				hasPendingSubmission: false,
				hasPendingImages: false,
				editorText: "",
				startPendingSubmission: input => ({ ...input, cancelled: false, started: false }),
				showStatus: () => {},
				showWarning: () => {},
				showError: () => {},
				showHookConfirm: async () => false,
				showHookSelector: async () => undefined,
				showHookEditor: async () => undefined,
				updateGoalModeStatus: () => {},
			});
			await controller.handleSessionEvent({ type: "goal_updated", goal: state.goal, state });
			const schedule = spyOn(globalThis, "setTimeout");
			const cancel = spyOn(globalThis, "clearTimeout");
			try {
				await controller.scheduleContinuation();
				expect(schedule).toHaveBeenCalledTimes(1);
				await controller.handleSessionEvent({
					type: "agent_end",
					stopReason: terminal === "cancelled" ? "cancelled" : "completed",
					messages:
						terminal === "aborted" ? [{ role: "assistant", stopReason: "aborted" } as AssistantMessage] : [],
				});
				// The next getUserInput call must not rearm the timer either.
				await controller.scheduleContinuation();
				expect(schedule).toHaveBeenCalledTimes(1);
				expect(cancel).toHaveBeenCalledTimes(1);
				expect(state.goal.status).toBe("active");
				controller.onUserSubmission();
				await controller.scheduleContinuation();
				expect(schedule).toHaveBeenCalledTimes(2);
				controller.onUserInterrupt();
				await controller.scheduleContinuation();
				expect(schedule).toHaveBeenCalledTimes(2);
				expect(cancel).toHaveBeenCalledTimes(2);
			} finally {
				controller.cancelContinuation();
				schedule.mockRestore();
				cancel.mockRestore();
			}
		});
	}
	function stopHarness() {
		const scope = { session: "original", cwd: "/original", goal: "goal", run: "original" };
		const manager = {
			getSessionId: () => scope.session,
			getCwd: () => scope.cwd,
		} as SessionManager;
		let session = {
			sessionManager: manager,
			getGoalModeState: () =>
				scope.goal
					? { goal: { id: scope.goal, provenance: { source: "ultragoal", runId: scope.run } } }
					: undefined,
		} as unknown as AgentSession;
		const errors: string[] = [];
		const warnings: string[] = [];
		const approval = Promise.withResolvers<boolean>();
		const controller = new GoalModeController({
			get session() {
				return session;
			},
			sessionManager: manager,
			modeGate: new ModeGate(),
			planModeActive: false,
			inputCallback: undefined,
			hasPendingSubmission: false,
			hasPendingImages: false,
			editorText: "",
			startPendingSubmission: () => {
				throw new Error("unexpected submission");
			},
			showStatus: () => {},
			showWarning: message => warnings.push(message),
			showError: message => errors.push(message),
			showHookConfirm: () => approval.promise,
			showHookSelector: async () => undefined,
			showHookEditor: async () => undefined,
			updateGoalModeStatus: () => {},
		});
		const replace = () => {
			session = {} as AgentSession;
		};
		return { session, controller, approval, errors, warnings, scope, replace };
	}

	test("a confirmation cannot transfer to a replacement session", async () => {
		const { session, controller, approval, errors, replace } = stopHarness();
		let stops = 0;
		bindInteractiveGoalStop(session, () => async () => ++stops);
		const command = controller.handleCommand("drop --force");
		replace();
		approval.resolve(true);
		await command;
		expect(errors).toEqual(["Goal stop session changed. Confirm again."]);
		expect(stops).toBe(0);
	});

	for (const change of ["session", "cwd", "goal", "run", "cleared", "unchanged"] as const) {
		test(`delayed stop exits only the confirmed goal: ${change}`, async () => {
			const { session, controller, approval, errors, warnings, scope } = stopHarness();
			const validated = Promise.withResolvers<void>();
			const cleanup = Promise.withResolvers<void>();
			bindInteractiveGoalStop(session, () => async onValidated => {
				onValidated?.();
				validated.resolve();
				await cleanup.promise;
				return { execution: { turn: "uncertain" } };
			});
			const command = controller.handleCommand("drop --force");
			approval.resolve(true);
			await validated.promise;
			if (change === "cleared") scope.goal = "";
			else if (change !== "unchanged") scope[change] = "replacement";
			controller.setEnabledForCompatibility(true);
			cleanup.resolve();
			await command;
			const sameRun = change === "cleared" || change === "unchanged";
			expect(errors).toEqual([]);
			expect(controller.enabled).toBe(!sameRun);
			expect(warnings).toHaveLength(sameRun ? 1 : 0);
		});
	}

	test("refuses commands while plan mode is active", async () => {
		const gate = new ModeGate();
		const warnings: string[] = [];
		const session = {
			settings: { get: () => true },
		} as unknown as AgentSession;
		const controller = new GoalModeController({
			session,
			sessionManager: {} as SessionManager,
			modeGate: gate,
			planModeActive: true,
			inputCallback: undefined,
			hasPendingSubmission: false,
			hasPendingImages: false,
			editorText: "",
			startPendingSubmission: () => {
				throw new Error("goal creation must not submit while plan mode owns the gate");
			},
			showStatus: () => {},
			showWarning: message => warnings.push(message),
			showError: () => {},
			showHookConfirm: async () => false,
			showHookSelector: async () => undefined,
			showHookEditor: async () => undefined,
			updateGoalModeStatus: () => {},
		});

		await controller.handleCommand("Ship the release");

		expect(warnings).toEqual(["Exit plan mode first."]);
		expect(controller.enabled).toBe(false);
	});
});
