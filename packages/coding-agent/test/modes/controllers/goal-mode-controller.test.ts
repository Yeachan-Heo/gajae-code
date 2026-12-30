import { describe, expect, spyOn, test } from "bun:test";
import type { AssistantMessage } from "@gajae-code/ai";
import { bindInteractiveGoalStop } from "../../../src/goals/interactive-stop";
import type { Goal, GoalModeState } from "../../../src/goals/state";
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

	function forceDropRearmHarness() {
		let sessionId = "session-a";
		let cwd = "/repo-a";
		let cancelled = false;
		const confirmEntered = Promise.withResolvers<void>();
		const confirmResult = Promise.withResolvers<boolean>();
		const errors: string[] = [];
		const goal: Goal = {
			id: "goal",
			objective: "Finish",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
		const manager = {
			getSessionId: () => sessionId,
			getCwd: () => cwd,
		} as SessionManager;
		const makeSession = () =>
			({
				sessionManager: manager,
				settings: {
					get: (key: string) =>
						key === "goal.enabled" ? true : key === "goal.continuationModes" ? ["interactive"] : undefined,
				},
				getGoalModeState: () => ({ enabled: true, mode: "active", goal }),
				isGoalRunCancelled: async () => cancelled,
				isAwaitingJobs: false,
				isStreaming: false,
				isCompacting: false,
				goalRuntime: { buildContinuationPromptIfAllowed: async () => "Continue" },
			}) as unknown as AgentSession;
		let session = makeSession();
		const controller = new GoalModeController({
			get session() {
				return session;
			},
			sessionManager: manager,
			modeGate: new ModeGate(),
			planModeActive: false,
			inputCallback: () => {},
			hasPendingSubmission: false,
			hasPendingImages: false,
			editorText: "",
			startPendingSubmission: input => ({ ...input, cancelled: false, started: false }),
			showStatus: () => {},
			showWarning: () => {},
			showError: message => errors.push(message),
			showHookConfirm: () => {
				confirmEntered.resolve();
				return confirmResult.promise;
			},
			showHookSelector: async () => undefined,
			showHookEditor: async () => undefined,
			updateGoalModeStatus: () => {},
		});
		controller.setEnabledForCompatibility(true);
		return {
			controller,
			goal,
			errors,
			confirmEntered: confirmEntered.promise,
			approve: () => confirmResult.resolve(true),
			commitStop: () => {
				cancelled = true;
			},
			switchSession: () => {
				sessionId = "session-b";
				cwd = "/repo-b";
				session = makeSession();
			},
			initialSession: session,
		};
	}

	test("a rejected force drop does not re-arm continuation after a session switch", async () => {
		const h = forceDropRearmHarness();
		let stops = 0;
		bindInteractiveGoalStop(h.initialSession, () => async () => ++stops);
		const rearm = spyOn(globalThis, "setTimeout");
		try {
			const command = h.controller.handleCommand("drop --force");
			await h.confirmEntered;
			h.switchSession();
			h.approve();
			await command;
			expect(h.errors).toEqual(["Goal stop session changed. Confirm again."]);
			expect(stops).toBe(0);
			expect(rearm).not.toHaveBeenCalled();
		} finally {
			rearm.mockRestore();
			h.controller.cancelContinuation();
		}
	});

	test("a committed force-drop rejection does not re-arm continuation", async () => {
		const h = forceDropRearmHarness();
		bindInteractiveGoalStop(h.initialSession, () => async onValidated => {
			onValidated?.();
			h.commitStop();
			throw Object.assign(new Error("Human cancellation was recorded, but cleanup failed."), {
				cancelled: true,
			});
		});
		const rearm = spyOn(globalThis, "setTimeout");
		try {
			const command = h.controller.handleCommand("drop --force");
			await h.confirmEntered;
			h.approve();
			await command;
			expect(h.errors).toEqual(["Human cancellation was recorded, but cleanup failed."]);
			expect(rearm).not.toHaveBeenCalled();
		} finally {
			rearm.mockRestore();
			h.controller.cancelContinuation();
		}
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

	test("rechecks composer guards after awaiting continuation admission", async () => {
		for (const guard of ["editorText", "hasPendingImages", "hasPendingSubmission"] as const) {
			const composer = { editorText: "", hasPendingImages: false, hasPendingSubmission: false };
			const promptEntered = Promise.withResolvers<void>();
			const promptRelease = Promise.withResolvers<string | undefined>();
			let promptCalls = 0;
			let started = 0;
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
				settings: {
					get: (key: string) => (key === "goal.continuationModes" ? ["interactive"] : undefined),
				},
				isAwaitingJobs: false,
				isStreaming: false,
				isCompacting: false,
				getGoalModeState: () => state,
				goalRuntime: {
					buildContinuationPromptIfAllowed: () => {
						promptCalls++;
						if (promptCalls === 1) return Promise.resolve("Continue");
						promptEntered.resolve();
						return promptRelease.promise;
					},
				},
			} as unknown as AgentSession;
			const controller = new GoalModeController({
				session,
				sessionManager: {} as SessionManager,
				modeGate: new ModeGate(),
				planModeActive: false,
				get inputCallback() {
					return () => {
						started++;
					};
				},
				get hasPendingSubmission() {
					return composer.hasPendingSubmission;
				},
				get hasPendingImages() {
					return composer.hasPendingImages;
				},
				get editorText() {
					return composer.editorText;
				},
				startPendingSubmission: input => ({ ...input, cancelled: false, started: true }),
				showStatus: () => {},
				showWarning: () => {},
				showError: () => {},
				showHookConfirm: async () => true,
				showHookSelector: async () => undefined,
				showHookEditor: async () => undefined,
				updateGoalModeStatus: () => {},
			});
			controller.setEnabledForCompatibility(true);
			const schedule = spyOn(globalThis, "setTimeout");
			try {
				await controller.scheduleContinuation();
				expect(promptCalls, guard).toBe(1);
				expect(schedule, guard).toHaveBeenCalledTimes(1);
				const timerCallback = schedule.mock.calls[0]?.[0] as unknown as (() => void) | undefined;
				expect(typeof timerCallback, guard).toBe("function");
				timerCallback?.();
				await promptEntered.promise;
				if (guard === "editorText") composer.editorText = "draft";
				else if (guard === "hasPendingImages") composer.hasPendingImages = true;
				else composer.hasPendingSubmission = true;
				promptRelease.resolve("Continue");
				await Promise.resolve();
				await Promise.resolve();
				await Promise.resolve();
				expect(started, guard).toBe(0);
			} finally {
				schedule.mockRestore();
				controller.cancelContinuation();
			}
		}
	});

	function restoreGoal(id: string, objective: string): Goal {
		return {
			id,
			objective,
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
	}

	function restoreContext(goal: Goal): Parameters<GoalModeController["restoreFromSession"]>[0] {
		return { mode: "goal", modeData: { goal } } as unknown as Parameters<GoalModeController["restoreFromSession"]>[0];
	}

	function restoreSessionMock(options: {
		goal?: Goal;
		onThreadResumed?: () => Promise<{ goal: Goal; enabled: boolean }>;
		createGoal?: () => Promise<GoalModeState>;
		dropGoal?: () => Promise<Goal | undefined>;
		isGoalRunCancelled?: (args?: { confirmedOnly?: boolean; goal?: Goal }) => Promise<boolean>;
		explicitEmptyTools?: boolean;
		setActiveToolsByName?: () => Promise<void>;
	}): AgentSession {
		let state: GoalModeState | undefined = options.goal
			? { enabled: true, mode: "active", goal: options.goal }
			: undefined;
		return {
			settings: {
				get: (key: string) => {
					if (key === "goal.enabled") return true;
					if (key === "goal.continuationModes") return ["interactive"];
					return undefined;
				},
			},
			isGoalRunCancelled: options.isGoalRunCancelled ?? (async () => false),
			setGoalModeState: async (next: GoalModeState) => {
				state = next;
			},
			getGoalModeState: () => state,
			goalRuntime: {
				onThreadResumed: options.onThreadResumed,
				...(options.createGoal ? { createGoal: options.createGoal } : {}),
				...(options.dropGoal ? { dropGoal: options.dropGoal } : {}),
				buildContinuationPromptIfAllowed: async () => "Continue",
			},
			isAwaitingJobs: false,
			getActiveToolNames: () => ["goal"],
			getActiveMCPToolNames: () => [],
			isExplicitEmptyToolSelection: () => options.explicitEmptyTools ?? true,
			setActiveToolsByName: options.setActiveToolsByName ?? (async () => {}),
		} as unknown as AgentSession;
	}

	function restoreHarness(getSession: () => AgentSession, getActiveId: () => string) {
		const gate = new ModeGate();
		const warnings: string[] = [];
		const manager = {
			getSessionId: () => `session-${getActiveId()}`,
			getCwd: () => `/repo/${getActiveId()}`,
		} as unknown as SessionManager;
		const controller = new GoalModeController({
			get session() {
				return getSession();
			},
			sessionManager: manager,
			modeGate: gate,
			planModeActive: false,
			inputCallback: () => {},
			hasPendingSubmission: false,
			hasPendingImages: false,
			editorText: "",
			startPendingSubmission: input => ({ ...input, cancelled: false, started: false }),
			showStatus: () => {},
			showWarning: message => warnings.push(message),
			showError: () => {},
			showHookConfirm: async () => true,
			showHookSelector: async () => undefined,
			showHookEditor: async () => undefined,
			updateGoalModeStatus: () => {},
		});
		return { controller, gate, warnings };
	}

	test("a restore pending on the initial cancellation check cannot overwrite a successor goal", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const checkEntered = Promise.withResolvers<void>();
		const checkRelease = Promise.withResolvers<boolean>();
		const sessionA = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async () => {
				checkEntered.resolve();
				return checkRelease.promise;
			},
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
		});
		const sessionB = restoreSessionMock({
			goal: goalB,
			onThreadResumed: async () => ({ goal: goalB, enabled: true }),
		});
		let active = "a";
		const { controller, gate } = restoreHarness(
			() => (active === "a" ? sessionA : sessionB),
			() => active,
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await checkEntered.promise;
		active = "b";
		expect(await controller.restoreFromSession(restoreContext(goalB))).toBe(true);
		expect(controller.enabled).toBe(true);
		expect(sessionB.getGoalModeState()?.goal.id).toBe("goal-b");

		checkRelease.resolve(false);
		expect(await stale).toBe(false);
		expect(controller.enabled).toBe(true);
		expect(gate.activeMode).toBe("goal");
		expect(sessionB.getGoalModeState()?.goal.id).toBe("goal-b");
	});

	test("a cancelled restore preserves a replacement created during the confirmed cancellation check", async () => {
		const goalA = restoreGoal("goal-a", "Held");
		const goalB = restoreGoal("goal-b", "Replacement");
		const checkEntered = Promise.withResolvers<void>();
		const checkRelease = Promise.withResolvers<boolean>();
		const session = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async options => {
				if (!options?.confirmedOnly) return true;
				checkEntered.resolve();
				return checkRelease.promise;
			},
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
		});
		const { controller, gate, warnings } = restoreHarness(
			() => session,
			() => "a",
		);

		const restoring = controller.restoreFromSession(restoreContext(goalA));
		await checkEntered.promise;
		await session.setGoalModeState({ enabled: true, mode: "active", goal: goalB });
		await controller.handleSessionEvent({
			type: "goal_updated",
			goal: goalB,
			state: { enabled: true, mode: "active", goal: goalB },
		} as unknown as Parameters<GoalModeController["handleSessionEvent"]>[0]);
		checkRelease.resolve(false);

		expect(await restoring).toBe(false);
		expect(session.getGoalModeState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(controller.enabled).toBe(true);
		expect(gate.activeMode).toBe("goal");
		expect(warnings).toEqual([]);
	});

	test("a stale restore cannot clear a successor session's restored goal state", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const entered = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<{ goal: Goal; enabled: boolean }>();
		const sessionA = restoreSessionMock({
			goal: goalA,
			onThreadResumed: async () => {
				entered.resolve();
				return resumed.promise;
			},
		});
		const sessionB = restoreSessionMock({
			goal: goalB,
			onThreadResumed: async () => ({ goal: goalB, enabled: true }),
		});
		let active = "a";
		const { controller, gate } = restoreHarness(
			() => (active === "a" ? sessionA : sessionB),
			() => active,
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await entered.promise;
		active = "b";
		expect(await controller.restoreFromSession(restoreContext(goalB))).toBe(true);
		expect(controller.enabled).toBe(true);
		expect(gate.activeMode).toBe("goal");

		resumed.resolve({ goal: goalA, enabled: true });
		expect(await stale).toBe(false);
		expect(controller.enabled).toBe(true);
		expect(controller.paused).toBe(false);
		expect(gate.activeMode).toBe("goal");
		expect(sessionB.getGoalModeState()?.goal.id).toBe("goal-b");
	});

	test("a stale restore cannot overwrite a successor session during the cancellation recheck", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = { ...restoreGoal("goal-b", "Second"), status: "paused" as const };
		const recheckEntered = Promise.withResolvers<void>();
		const recheckRelease = Promise.withResolvers<boolean>();
		let checks = 0;
		const sessionA = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async () => {
				checks++;
				if (checks === 1) return false;
				recheckEntered.resolve();
				return recheckRelease.promise;
			},
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
		});
		const sessionB = restoreSessionMock({
			goal: goalB,
			onThreadResumed: async () => ({ goal: goalB, enabled: false }),
		});
		let active = "a";
		const { controller, gate } = restoreHarness(
			() => (active === "a" ? sessionA : sessionB),
			() => active,
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await recheckEntered.promise;
		active = "b";
		expect(
			await controller.restoreFromSession({
				mode: "goal_paused",
				modeData: { goal: goalB },
			} as unknown as Parameters<GoalModeController["restoreFromSession"]>[0]),
		).toBe(true);
		expect(controller.enabled).toBe(false);
		expect(controller.paused).toBe(true);

		recheckRelease.resolve(false);
		expect(await stale).toBe(false);
		expect(controller.enabled).toBe(false);
		expect(controller.paused).toBe(true);
		expect(gate.activeMode).toBe("goal");
		expect(sessionB.getGoalModeState()?.goal.id).toBe("goal-b");
	});

	test("a stale restore cannot clear state after the awaited tool-selection update", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const toolsEntered = Promise.withResolvers<void>();
		const toolsRelease = Promise.withResolvers<void>();
		const sessionA = restoreSessionMock({
			goal: goalA,
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
			explicitEmptyTools: false,
			setActiveToolsByName: async () => {
				toolsEntered.resolve();
				await toolsRelease.promise;
			},
		});
		const sessionB = restoreSessionMock({
			goal: goalB,
			onThreadResumed: async () => ({ goal: goalB, enabled: true }),
			explicitEmptyTools: true,
		});
		let active = "a";
		const { controller } = restoreHarness(
			() => (active === "a" ? sessionA : sessionB),
			() => active,
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await toolsEntered.promise;
		active = "b";
		expect(await controller.restoreFromSession(restoreContext(goalB))).toBe(true);
		expect(controller.enabled).toBe(true);
		await controller.scheduleContinuation();
		const clearSpy = spyOn(globalThis, "clearTimeout");
		try {
			toolsRelease.resolve();
			expect(await stale).toBe(false);
			expect(controller.enabled).toBe(true);
			expect(clearSpy).not.toHaveBeenCalled();
		} finally {
			clearSpy.mockRestore();
			controller.cancelContinuation();
		}
	});

	test("a stale restore cannot clear a successor session during rollback tool selection", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const rollbackEntered = Promise.withResolvers<void>();
		const rollbackRelease = Promise.withResolvers<void>();
		let cancelChecks = 0;
		let toolUpdates = 0;
		const sessionA = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async () => ++cancelChecks === 3,
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
			explicitEmptyTools: false,
			setActiveToolsByName: async () => {
				toolUpdates++;
				if (toolUpdates !== 2) return;
				rollbackEntered.resolve();
				await rollbackRelease.promise;
			},
		});
		const sessionB = restoreSessionMock({
			goal: goalB,
			onThreadResumed: async () => ({ goal: goalB, enabled: true }),
			explicitEmptyTools: true,
		});
		let active = "a";
		const { controller, gate } = restoreHarness(
			() => (active === "a" ? sessionA : sessionB),
			() => active,
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await rollbackEntered.promise;
		active = "b";
		expect(await controller.restoreFromSession(restoreContext(goalB))).toBe(true);
		expect(controller.enabled).toBe(true);
		await controller.scheduleContinuation();
		const clearSpy = spyOn(globalThis, "clearTimeout");
		try {
			rollbackRelease.resolve();
			expect(await stale).toBe(false);
			expect(controller.enabled).toBe(true);
			expect(gate.activeMode).toBe("goal");
			expect(clearSpy).not.toHaveBeenCalled();
		} finally {
			clearSpy.mockRestore();
			controller.cancelContinuation();
		}
	});

	test("a stale restore leaves a same-session replacement goal enabled", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const session = restoreSessionMock({
			goal: goalA,
			onThreadResumed: async () => {
				entered.resolve();
				await release.promise;
				return { goal: goalA, enabled: true };
			},
		});
		const { controller, gate, warnings } = restoreHarness(
			() => session,
			() => "a",
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await entered.promise;
		await session.setGoalModeState({ enabled: true, mode: "active", goal: goalB });
		await controller.handleSessionEvent({
			type: "goal_updated",
			goal: goalB,
			state: { enabled: true, mode: "active", goal: goalB },
		} as unknown as Parameters<GoalModeController["handleSessionEvent"]>[0]);
		release.resolve();

		expect(await stale).toBe(false);
		expect(session.getGoalModeState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(controller.enabled).toBe(true);
		expect(gate.activeMode).toBe("goal");
		expect(warnings).toEqual([]);
	});

	test("a stale restore preserves a same-session replacement goal created during tool selection", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let toolUpdates = 0;
		const session = restoreSessionMock({
			goal: goalA,
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
			explicitEmptyTools: false,
			setActiveToolsByName: async () => {
				toolUpdates++;
				entered.resolve();
				await release.promise;
			},
		});
		const { controller, gate, warnings } = restoreHarness(
			() => session,
			() => "a",
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await entered.promise;
		await session.setGoalModeState({ enabled: true, mode: "active", goal: goalB });
		await controller.handleSessionEvent({
			type: "goal_updated",
			goal: goalB,
			state: { enabled: true, mode: "active", goal: goalB },
		} as unknown as Parameters<GoalModeController["handleSessionEvent"]>[0]);
		release.resolve();

		expect(await stale).toBe(false);
		expect(toolUpdates).toBe(1);
		expect(session.getGoalModeState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(controller.enabled).toBe(true);
		expect(gate.activeMode).toBe("goal");
		expect(warnings).toEqual([]);
	});

	test("a stale restore preserves a same-session replacement goal created during rollback tool selection", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const rollbackEntered = Promise.withResolvers<void>();
		const rollbackRelease = Promise.withResolvers<void>();
		let cancelChecks = 0;
		let toolUpdates = 0;
		const session = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async () => ++cancelChecks === 3,
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
			explicitEmptyTools: false,
			setActiveToolsByName: async () => {
				toolUpdates++;
				if (toolUpdates !== 2) return;
				rollbackEntered.resolve();
				await rollbackRelease.promise;
			},
		});
		const { controller, gate, warnings } = restoreHarness(
			() => session,
			() => "a",
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await rollbackEntered.promise;
		await session.setGoalModeState({ enabled: true, mode: "active", goal: goalB });
		await controller.handleSessionEvent({
			type: "goal_updated",
			goal: goalB,
			state: { enabled: true, mode: "active", goal: goalB },
		} as unknown as Parameters<GoalModeController["handleSessionEvent"]>[0]);
		rollbackRelease.resolve();

		expect(await stale).toBe(false);
		expect(toolUpdates).toBe(2);
		expect(session.getGoalModeState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(controller.enabled).toBe(true);
		expect(gate.activeMode).toBe("goal");
		expect(warnings).toEqual([]);
	});

	test("a stale restore preserves a same-session replacement goal created during the confirmed cancellation check", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const cancellationEntered = Promise.withResolvers<void>();
		const cancellationRelease = Promise.withResolvers<boolean>();
		let cancelChecks = 0;
		const session = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async () => {
				cancelChecks++;
				if (cancelChecks === 1) return false;
				if (cancelChecks === 2) return true;
				cancellationEntered.resolve();
				return cancellationRelease.promise;
			},
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
		});
		const { controller, gate, warnings } = restoreHarness(
			() => session,
			() => "a",
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await cancellationEntered.promise;
		await session.setGoalModeState({ enabled: true, mode: "active", goal: goalB });
		await controller.handleSessionEvent({
			type: "goal_updated",
			goal: goalB,
			state: { enabled: true, mode: "active", goal: goalB },
		} as unknown as Parameters<GoalModeController["handleSessionEvent"]>[0]);
		cancellationRelease.resolve(false);

		expect(await stale).toBe(false);
		expect(session.getGoalModeState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(controller.enabled).toBe(true);
		expect(gate.activeMode).toBe("goal");
		expect(warnings).toEqual([]);
	});

	test("a failed goal entry does not roll back a successor session's goal after a session switch", async () => {
		const goalB = restoreGoal("goal-b", "Second");
		const admissionEntered = Promise.withResolvers<void>();
		const admissionRelease = Promise.withResolvers<void>();
		let dropCalls = 0;
		const sessionA = restoreSessionMock({
			createGoal: async () => {
				admissionEntered.resolve();
				await admissionRelease.promise;
				throw new Error("Goal creation ownership changed before activation could be committed.");
			},
		});
		const sessionB = restoreSessionMock({
			goal: goalB,
			dropGoal: async () => {
				dropCalls++;
				return goalB;
			},
		});
		let active = "a";
		const { controller } = restoreHarness(
			() => (active === "a" ? sessionA : sessionB),
			() => active,
		);

		const entering = controller.enter({ objective: "Ship from session A" });
		await admissionEntered.promise;
		active = "b";
		admissionRelease.resolve();

		await expect(entering).rejects.toThrow("Goal creation ownership changed");
		expect(dropCalls).toBe(0);
		expect(sessionB.getGoalModeState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(controller.enabled).toBe(false);
	});

	test("a restore cannot install its saved goal over a replacement created during the initial cancellation check", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const goalB = restoreGoal("goal-b", "Second");
		const cancellationEntered = Promise.withResolvers<void>();
		const cancellationRelease = Promise.withResolvers<void>();
		let cancelChecks = 0;
		let onThreadResumedCalls = 0;
		const session = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async () => {
				cancelChecks++;
				if (cancelChecks === 1) {
					cancellationEntered.resolve();
					await cancellationRelease.promise;
				}
				return false;
			},
			onThreadResumed: async () => {
				onThreadResumedCalls++;
				return { goal: goalA, enabled: true };
			},
		});
		const { controller, gate } = restoreHarness(
			() => session,
			() => "a",
		);

		const restoring = controller.restoreFromSession(restoreContext(goalA));
		await cancellationEntered.promise;
		await session.setGoalModeState({ enabled: true, mode: "active", goal: goalB });
		await controller.handleSessionEvent({
			type: "goal_updated",
			goal: goalB,
			state: { enabled: true, mode: "active", goal: goalB },
		} as unknown as Parameters<GoalModeController["handleSessionEvent"]>[0]);
		cancellationRelease.resolve();

		expect(await restoring).toBe(false);
		expect(onThreadResumedCalls).toBe(0);
		expect(session.getGoalModeState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(controller.enabled).toBe(true);
		expect(gate.activeMode).toBe("goal");
	});

	test("a restore does not undo a same-goal pause during the initial cancellation check", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const checkEntered = Promise.withResolvers<void>();
		const checkRelease = Promise.withResolvers<boolean>();
		let onThreadResumedCalls = 0;
		const session = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async () => {
				checkEntered.resolve();
				return checkRelease.promise;
			},
			onThreadResumed: async () => {
				onThreadResumedCalls++;
				return { goal: goalA, enabled: true };
			},
		});
		const { controller } = restoreHarness(
			() => session,
			() => "a",
		);

		const restoring = controller.restoreFromSession(restoreContext(goalA));
		await checkEntered.promise;
		await session.setGoalModeState({
			enabled: false,
			mode: "active",
			goal: { ...goalA, status: "paused", updatedAt: 2 },
		});
		checkRelease.resolve(false);

		expect(await restoring).toBe(false);
		expect(onThreadResumedCalls).toBe(0);
		expect(session.getGoalModeState()).toMatchObject({ enabled: false, goal: { id: "goal-a", status: "paused" } });
		expect(controller.enabled).toBe(false);
	});

	test("a stale restore preserves a same-goal resume during restoration validation", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const pausedGoal = { ...goalA, status: "paused" as const, updatedAt: 1 };
		const resumedGoal = { ...goalA, status: "active" as const, updatedAt: 2 };
		const validationEntered = Promise.withResolvers<void>();
		const validationRelease = Promise.withResolvers<boolean>();
		let cancelChecks = 0;
		const session = restoreSessionMock({
			goal: pausedGoal,
			isGoalRunCancelled: async () => {
				cancelChecks++;
				if (cancelChecks === 1) return false;
				validationEntered.resolve();
				return validationRelease.promise;
			},
			onThreadResumed: async () => ({ goal: pausedGoal, enabled: false }),
		});
		const { controller, gate, warnings } = restoreHarness(
			() => session,
			() => "a",
		);
		const context = {
			mode: "goal_paused",
			modeData: { goal: pausedGoal },
		} as unknown as Parameters<GoalModeController["restoreFromSession"]>[0];

		const stale = controller.restoreFromSession(context);
		await validationEntered.promise;
		await session.setGoalModeState({ enabled: true, mode: "active", goal: resumedGoal });
		await controller.handleSessionEvent({
			type: "goal_updated",
			goal: resumedGoal,
			state: { enabled: true, mode: "active", goal: resumedGoal },
		} as unknown as Parameters<GoalModeController["handleSessionEvent"]>[0]);
		validationRelease.resolve(false);

		expect(await stale).toBe(false);
		expect(cancelChecks).toBe(2);
		expect(session.getGoalModeState()).toMatchObject({
			enabled: true,
			mode: "active",
			goal: { id: "goal-a", status: "active", updatedAt: 2 },
		});
		expect(controller.enabled).toBe(true);
		expect(controller.paused).toBe(false);
		expect(gate.activeMode).toBe("goal");
		expect(warnings).toEqual([]);
	});

	test("a stale restore preserves a same-goal pause during tool selection", async () => {
		const goalA = restoreGoal("goal-a", "First");
		const pausedGoal = { ...goalA, status: "paused" as const, updatedAt: 2 };
		const validationEntered = Promise.withResolvers<void>();
		const validationRelease = Promise.withResolvers<boolean>();
		let cancelChecks = 0;
		let toolUpdates = 0;
		const session = restoreSessionMock({
			goal: goalA,
			isGoalRunCancelled: async () => {
				cancelChecks++;
				if (cancelChecks < 3) return false;
				validationEntered.resolve();
				return validationRelease.promise;
			},
			onThreadResumed: async () => ({ goal: goalA, enabled: true }),
			explicitEmptyTools: false,
			setActiveToolsByName: async () => {
				toolUpdates++;
			},
		});
		const { controller, gate, warnings } = restoreHarness(
			() => session,
			() => "a",
		);

		const stale = controller.restoreFromSession(restoreContext(goalA));
		await validationEntered.promise;
		await session.setGoalModeState({ enabled: false, mode: "active", goal: pausedGoal });
		await controller.handleSessionEvent({
			type: "goal_updated",
			goal: pausedGoal,
			state: { enabled: false, mode: "active", goal: pausedGoal },
		} as unknown as Parameters<GoalModeController["handleSessionEvent"]>[0]);
		validationRelease.resolve(false);

		expect(await stale).toBe(false);
		expect(cancelChecks).toBe(3);
		expect(toolUpdates).toBe(1);
		expect(session.getGoalModeState()).toMatchObject({
			enabled: false,
			goal: { id: "goal-a", status: "paused", updatedAt: 2 },
		});
		expect(controller.enabled).toBe(false);
		expect(controller.paused).toBe(true);
		expect(gate.activeMode).toBe("goal");
		expect(warnings).toEqual([]);
	});

	for (const pauseAt of ["toolSelection", "modeStateCommit"] as const) {
		for (const clearsState of [true, false]) {
			test(`a concurrent force drop rejects goal entry awaiting ${pauseAt} (state cleared: ${clearsState})`, async () => {
				let state: GoalModeState | undefined;
				let stopped = false;
				let submissions = 0;
				let entryStateCommitPaused = false;
				const entryEntered = Promise.withResolvers<void>();
				const entryRelease = Promise.withResolvers<void>();
				const manager = {
					getSessionId: () => "force-drop-session",
					getCwd: () => "/repo",
				} as SessionManager;
				const session = {
					sessionManager: manager,
					settings: {
						get: (key: string) => {
							if (key === "goal.enabled") return true;
							if (key === "goal.continuationModes") return ["interactive"];
							return undefined;
						},
					},
					getGoalModeState: () => state,
					setGoalModeState: async (next: GoalModeState | undefined) => {
						state = next;
						if (pauseAt === "modeStateCommit" && !entryStateCommitPaused) {
							entryStateCommitPaused = true;
							entryEntered.resolve();
							await entryRelease.promise;
						}
					},
					isGoalRunCancelled: async () => stopped,
					getActiveToolNames: () => ["read"],
					getActiveMCPToolNames: () => [],
					isExplicitEmptyToolSelection: () => false,
					setActiveToolsByName: async () => {
						if (pauseAt !== "toolSelection" || stopped) return;
						entryEntered.resolve();
						await entryRelease.promise;
					},
					goalRuntime: {
						createGoal: async ({ objective }: { objective: string }) => {
							state = {
								enabled: true,
								mode: "active",
								goal: {
									id: "stale-goal",
									objective,
									status: "active",
									tokensUsed: 0,
									timeUsedSeconds: 0,
									createdAt: 1,
									updatedAt: 1,
								},
							};
							return state;
						},
					},
				} as unknown as AgentSession;
				bindInteractiveGoalStop(session, () => async onValidated => {
					onValidated?.();
					stopped = true;
					if (clearsState) state = undefined;
					return { execution: { turn: "stopped", ownedWork: "stopped" } };
				});
				const controller = new GoalModeController({
					session,
					sessionManager: manager,
					modeGate: new ModeGate(),
					planModeActive: false,
					inputCallback: () => {
						submissions++;
					},
					hasPendingSubmission: false,
					hasPendingImages: false,
					editorText: "",
					startPendingSubmission: input => ({ ...input, cancelled: false, started: false }),
					showStatus: () => {},
					showWarning: () => {},
					showError: message => {
						throw new Error(message);
					},
					showHookConfirm: async () => true,
					showHookSelector: async () => undefined,
					showHookEditor: async () => undefined,
					updateGoalModeStatus: () => {},
				});

				const setting = controller.handleCommand("Ship the release");
				await entryEntered.promise;
				expect(state?.goal.objective).toBe("Ship the release");
				await controller.handleCommand("drop --force");
				expect(controller.enabled).toBe(false);
				expect(state?.goal.id).toBe(clearsState ? undefined : "stale-goal");
				entryRelease.resolve();
				await setting;

				expect(submissions).toBe(0);
				expect(state?.goal.id).toBe(clearsState ? undefined : "stale-goal");
				expect(controller.enabled).toBe(false);
			});
		}
	}

	test("a concurrent force drop rejects replacement goal submission during state publication", async () => {
		let state: GoalModeState | undefined = {
			enabled: true,
			mode: "active",
			goal: {
				id: "original-goal",
				objective: "Original objective",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: 1,
				updatedAt: 1,
			},
		};
		let stopped = false;
		let submissions = 0;
		let statePublishPaused = false;
		const statePublishEntered = Promise.withResolvers<void>();
		const statePublishRelease = Promise.withResolvers<void>();
		const manager = {
			getSessionId: () => "force-drop-session",
			getCwd: () => "/repo",
		} as SessionManager;
		const session = {
			sessionManager: manager,
			settings: {
				get: (key: string) => (key === "goal.enabled" ? true : undefined),
			},
			getGoalModeState: () => state,
			setGoalModeState: async (next: GoalModeState | undefined) => {
				state = next;
				if (!statePublishPaused) {
					statePublishPaused = true;
					statePublishEntered.resolve();
					await statePublishRelease.promise;
				}
			},
			isGoalRunCancelled: async () => stopped,
			isStreaming: false,
			goalRuntime: {
				replaceGoal: async ({ objective }: { objective: string }) => {
					state = {
						enabled: true,
						mode: "active",
						goal: {
							id: "replacement-goal",
							objective,
							status: "active",
							tokensUsed: 0,
							timeUsedSeconds: 0,
							createdAt: 2,
							updatedAt: 2,
						},
					};
					return state;
				},
			},
		} as unknown as AgentSession;
		bindInteractiveGoalStop(session, () => async onValidated => {
			onValidated?.();
			stopped = true;
			state = undefined;
			return { execution: { turn: "stopped", ownedWork: "stopped" } };
		});
		const controller = new GoalModeController({
			session,
			sessionManager: manager,
			modeGate: new ModeGate(),
			planModeActive: false,
			inputCallback: () => {
				submissions++;
			},
			hasPendingSubmission: false,
			hasPendingImages: false,
			editorText: "",
			startPendingSubmission: input => ({ ...input, cancelled: false, started: false }),
			showStatus: () => {},
			showWarning: () => {},
			showError: message => {
				throw new Error(message);
			},
			showHookConfirm: async () => true,
			showHookSelector: async () => undefined,
			showHookEditor: async () => undefined,
			updateGoalModeStatus: () => {},
		});
		controller.setEnabledForCompatibility(true);

		const replacing = controller.handleCommand("set Replacement objective");
		await statePublishEntered.promise;
		expect(state?.goal.objective).toBe("Replacement objective");
		await controller.handleCommand("drop --force");
		expect(controller.enabled).toBe(false);
		expect(state).toBeUndefined();
		statePublishRelease.resolve();
		await replacing;

		expect(submissions).toBe(0);
		expect(state).toBeUndefined();
		expect(controller.enabled).toBe(false);
	});

	test("routine usage accounting during context delivery does not suppress replacement objective submission", async () => {
		let state: GoalModeState | undefined = {
			enabled: true,
			mode: "active",
			goal: {
				id: "original-goal",
				objective: "Original objective",
				status: "active",
				tokensUsed: 5,
				timeUsedSeconds: 2,
				createdAt: 1,
				updatedAt: 1,
			},
		};
		const submissions: string[] = [];
		const contextEntered = Promise.withResolvers<void>();
		const contextRelease = Promise.withResolvers<void>();
		const manager = {
			getSessionId: () => "replace-accounting-session",
			getCwd: () => "/repo",
		} as SessionManager;
		const session = {
			sessionManager: manager,
			settings: {
				get: (key: string) => (key === "goal.enabled" ? true : undefined),
			},
			getGoalModeState: () => state,
			setGoalModeState: async (next: GoalModeState | undefined) => {
				state = next;
			},
			isGoalRunCancelled: async () => false,
			isStreaming: true,
			sendGoalModeContext: async () => {
				contextEntered.resolve();
				await contextRelease.promise;
			},
			goalRuntime: {
				replaceGoal: async ({ objective }: { objective: string }) => {
					state = {
						enabled: true,
						mode: "active",
						goal: {
							id: "replacement-goal",
							objective,
							status: "active",
							tokensUsed: 0,
							timeUsedSeconds: 0,
							createdAt: 2,
							updatedAt: 2,
						},
					};
					return state;
				},
			},
		} as unknown as AgentSession;
		const controller = new GoalModeController({
			session,
			sessionManager: manager,
			modeGate: new ModeGate(),
			planModeActive: false,
			inputCallback: input => {
				submissions.push(input.text);
			},
			hasPendingSubmission: false,
			hasPendingImages: false,
			editorText: "",
			startPendingSubmission: input => ({ ...input, cancelled: false, started: false }),
			showStatus: () => {},
			showWarning: () => {},
			showError: message => {
				throw new Error(message);
			},
			showHookConfirm: async () => true,
			showHookSelector: async () => undefined,
			showHookEditor: async () => undefined,
			updateGoalModeStatus: () => {},
		});
		controller.setEnabledForCompatibility(true);

		const replacing = controller.handleCommand("set Replacement objective");
		await contextEntered.promise;
		// A tool completion flushes routine usage while goal-mode context delivery awaits.
		state = {
			...state!,
			goal: { ...state!.goal, tokensUsed: 17, timeUsedSeconds: 4, updatedAt: 3 },
		};
		contextRelease.resolve();
		await replacing;

		expect(submissions).toEqual(["Replacement objective"]);
		expect(state?.goal.objective).toBe("Replacement objective");
	});
});
