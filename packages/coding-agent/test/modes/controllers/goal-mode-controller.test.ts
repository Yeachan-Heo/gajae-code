import { describe, expect, test } from "bun:test";
import { bindInteractiveGoalStop } from "../../../src/goals/interactive-stop";
import { GoalModeController } from "../../../src/modes/controllers/goal-mode-controller";
import { ModeGate } from "../../../src/modes/controllers/mode-gate";
import type { AgentSession } from "../../../src/session/agent-session";
import type { SessionManager } from "../../../src/session/session-manager";

describe("GoalModeController", () => {
	test("a confirmation cannot transfer to a replacement session", async () => {
		let session = {} as AgentSession;
		const errors: string[] = [];
		const approval = Promise.withResolvers<boolean>();
		let stops = 0;
		bindInteractiveGoalStop(session, () => async () => ++stops);
		const controller = new GoalModeController({
			get session() {
				return session;
			},
			sessionManager: {} as SessionManager,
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
			showWarning: () => {},
			showError: message => errors.push(message),
			showHookConfirm: () => approval.promise,
			showHookSelector: async () => undefined,
			showHookEditor: async () => undefined,
			updateGoalModeStatus: () => {},
		});
		const command = controller.handleCommand("drop --force");
		session = {} as AgentSession;
		approval.resolve(true);
		await command;
		expect(errors).toEqual(["Goal stop session changed. Confirm again."]);
		expect(stops).toBe(0);
	});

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
