import { describe, expect, spyOn, test } from "bun:test";
import type { AssistantMessage } from "@gajae-code/ai";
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
				goalRuntime: { buildContinuationPrompt: () => "Continue" },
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
				controller.scheduleContinuation();
				expect(schedule).toHaveBeenCalledTimes(1);
				await controller.handleSessionEvent({
					type: "agent_end",
					stopReason: terminal === "cancelled" ? "cancelled" : "completed",
					messages:
						terminal === "aborted" ? [{ role: "assistant", stopReason: "aborted" } as AssistantMessage] : [],
				});
				// The next getUserInput call must not rearm the timer either.
				controller.scheduleContinuation();
				expect(schedule).toHaveBeenCalledTimes(1);
				expect(cancel).toHaveBeenCalledTimes(1);
				expect(state.goal.status).toBe("active");
				controller.onUserSubmission();
				controller.scheduleContinuation();
				expect(schedule).toHaveBeenCalledTimes(2);
				controller.onUserInterrupt();
				controller.scheduleContinuation();
				expect(schedule).toHaveBeenCalledTimes(2);
				expect(cancel).toHaveBeenCalledTimes(2);
			} finally {
				controller.cancelContinuation();
				schedule.mockRestore();
				cancel.mockRestore();
			}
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
