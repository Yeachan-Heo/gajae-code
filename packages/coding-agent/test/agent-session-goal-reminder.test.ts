import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import type { AssistantMessage, ToolCall } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai/models";
import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { sessionRuntimeDir } from "@gajae-code/coding-agent/gjc-runtime/session-layout";
import { SessionStateLockUnavailableError } from "@gajae-code/coding-agent/gjc-runtime/session-state-lock";
import * as sidecar from "@gajae-code/coding-agent/gjc-runtime/session-state-sidecar";
import {
	GJC_COORDINATOR_SESSION_ID_ENV,
	GJC_COORDINATOR_SESSION_STATE_FILE_ENV,
} from "@gajae-code/coding-agent/gjc-runtime/session-state-sidecar";
import type { GoalModeState } from "@gajae-code/coding-agent/goals/state";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { logger, TempDir } from "@gajae-code/utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { installExactIdentityNatives } from "./helpers/exact-identity-natives";

// Coordinator state writes serialize on a lock whose removals go through identity-bound
// native primitives; point them at a working implementation.
installExactIdentityNatives();

describe("AgentSession active goal reminders", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-goal-reminder-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");

		session = new AgentSession({
			ownedAsyncJobManager: new AsyncJobManager({ onJobComplete: () => {} }),
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({
				"goal.enabled": true,
				"todo.reminders": true,
				"todo.reminders.max": 3,
			}),
			modelRegistry,
		});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	function setActiveGoal(id = "goal-1", objective = "Ship the idle reminder fix"): void {
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id,
				objective,
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: 0,
				updatedAt: 0,
			},
		});
	}

	async function emitAssistantStop(timestamp: number): Promise<void> {
		const assistantMessage = { ...createAssistantMessage("I stopped."), timestamp };
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		await Bun.sleep(50);
		for (let i = 0; i < 20; i++) await Promise.resolve();
		await session.waitForIdle();
	}

	function developerReminderCount(): number {
		return session.agent.state.messages.filter(message => {
			if (message.role !== "developer" || typeof message.content === "string") return false;
			return message.content.some(
				part => part.type === "text" && part.text.includes("goal is still active and uncleared"),
			);
		}).length;
	}

	it("skips turn-start token baseline scan when goal accounting is inactive", async () => {
		const statsSpy = vi.spyOn(session, "getSessionStats");

		session.agent.emitExternalEvent({ type: "turn_start" });
		for (let i = 0; i < 5; i++) await Promise.resolve();

		expect(statsSpy).not.toHaveBeenCalled();
	});

	it("captures turn-start token baseline when a goal is active", async () => {
		setActiveGoal();
		const statsSpy = vi.spyOn(session, "getSessionStats");

		session.agent.emitExternalEvent({ type: "turn_start" });
		for (let i = 0; i < 5; i++) await Promise.resolve();

		expect(statsSpy).toHaveBeenCalled();
		expect(session.goalRuntime.snapshot.turnSnapshot?.activeGoalId).toBe("goal-1");
	});

	it("does not reuse an active-goal baseline after goal mode is disabled", async () => {
		setActiveGoal();
		const statsSpy = vi.spyOn(session, "getSessionStats");

		session.agent.emitExternalEvent({ type: "turn_start" });
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(statsSpy).toHaveBeenCalledTimes(1);

		session.setGoalModeState({
			enabled: false,
			mode: "active",
			goal: {
				id: "goal-1",
				objective: "Ship the idle reminder fix",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: 0,
				updatedAt: 0,
			},
		});
		session.agent.emitExternalEvent({ type: "turn_start" });
		for (let i = 0; i < 5; i++) await Promise.resolve();

		expect(statsSpy).toHaveBeenCalledTimes(1);
	});

	it("does not append goal reminders while an awaited dependency is unsettled", async () => {
		setActiveGoal();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const done = Promise.withResolvers<string>();
		const manager = session.getAsyncJobManager()!;
		session.yieldQueue.register<{ generation: string }>("async-result", {
			build: entries => {
				for (const entry of entries) manager.releaseDeliveryClaim(entry.generation);
				return null;
			},
		});
		const id = manager.register(
			"bash",
			"dependency",
			({ signal }) => {
				signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
				return done.promise;
			},
			{ await: true },
		);
		await emitAssistantStop(99);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(developerReminderCount()).toBe(0);
		expect(session.getGoalModeState()?.goal.status).toBe("active");
		manager.cancel(id);
		await manager.getJob(id)!.promise;
	});

	it("continues after an assistant stop when an active goal remains uncleared", async () => {
		setActiveGoal();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		await emitAssistantStop(100);

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(developerReminderCount()).toBe(1);
		const reminder = session.agent.state.messages.find(message => message.role === "developer");
		expect(JSON.stringify(reminder?.content)).toContain("Ship the idle reminder fix");
		expect(JSON.stringify(reminder?.content)).toContain('goal({op:\\"complete\\"})');
	});

	it("does not let an abort without an active goal suppress a later goal reminder", async () => {
		await session.abort();
		setActiveGoal();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		await emitAssistantStop(125);

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(developerReminderCount()).toBe(1);
	});

	it("suppresses only the first reminder after aborting an active goal", async () => {
		setActiveGoal();
		await session.abort();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		await emitAssistantStop(125);
		expect(continueSpy).not.toHaveBeenCalled();
		expect(developerReminderCount()).toBe(0);

		await emitAssistantStop(126);
		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(developerReminderCount()).toBe(1);
	});

	it("clears active-goal abort suppression after an inactive reminder evaluation", async () => {
		setActiveGoal();
		await session.abort();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		session.setGoalModeState(undefined);
		await emitAssistantStop(125);
		setActiveGoal();
		await emitAssistantStop(126);

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(developerReminderCount()).toBe(1);
	});

	it("lets a later inactive abort clear suppression from an earlier active-goal abort", async () => {
		setActiveGoal();
		await session.abort();
		session.setGoalModeState(undefined);
		await session.abort();
		setActiveGoal();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		await emitAssistantStop(125);

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(developerReminderCount()).toBe(1);
	});

	it("does not transfer abort suppression to a replacement goal", async () => {
		setActiveGoal("goal-1", "First goal");
		await session.abort();
		setActiveGoal("goal-2", "Replacement goal");
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		await emitAssistantStop(125);

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(developerReminderCount()).toBe(1);
		expect(JSON.stringify(session.agent.state.messages.find(message => message.role === "developer"))).toContain(
			"Replacement goal",
		);
	});

	it("clears abort suppression when the aborted goal is paused and re-enabled", async () => {
		setActiveGoal();
		await session.abort();
		await session.goalRuntime.pauseGoal();
		await session.goalRuntime.resumeGoal();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		await emitAssistantStop(125);

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(developerReminderCount()).toBe(1);
	});

	it("continues after a successful yield when an active goal remains uncleared", async () => {
		setActiveGoal();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const yieldCall: ToolCall = {
			type: "toolCall",
			id: "call_yield_done",
			name: "yield",
			arguments: { result: { data: { done: true } } },
		};
		const assistantMessage: AssistantMessage = {
			...createAssistantMessage(""),
			content: [yieldCall],
			stopReason: "toolUse",
			timestamp: 150,
		};

		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({
			type: "tool_execution_end",
			toolCallId: yieldCall.id,
			toolName: "yield",
			result: {
				content: [{ type: "text", text: "Result submitted." }],
				details: { status: "success", data: { done: true } },
			},
			isError: false,
		});
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		for (let i = 0; i < 20; i++) await Promise.resolve();
		await session.waitForIdle();

		expect(continueSpy).toHaveBeenCalledTimes(1);
		expect(developerReminderCount()).toBe(1);
		const reminder = session.agent.state.messages.find(message => message.role === "developer");
		expect(JSON.stringify(reminder?.content)).toContain("Ship the idle reminder fix");
		expect(JSON.stringify(reminder?.content)).toContain('goal({op:\\"complete\\"})');
	});

	it("deduplicates the same assistant stop but reminds again on a later uncleared stop", async () => {
		setActiveGoal();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		await emitAssistantStop(100);
		await emitAssistantStop(100);
		await emitAssistantStop(200);

		expect(continueSpy).toHaveBeenCalledTimes(2);
		expect(developerReminderCount()).toBe(2);
	});

	it("suppresses reminders when the goal is complete, paused, or dropped", async () => {
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		const terminalStates: Array<GoalModeState | undefined> = [
			{
				enabled: false,
				mode: "exiting",
				reason: "completed",
				goal: {
					id: "goal-complete",
					objective: "Done",
					status: "complete",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: 0,
					updatedAt: 0,
				},
			},
			{
				enabled: false,
				mode: "active",
				goal: {
					id: "goal-paused",
					objective: "Held",
					status: "paused",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: 0,
					updatedAt: 0,
				},
			},
			undefined,
		];

		for (const [index, state] of terminalStates.entries()) {
			session.setGoalModeState(state);
			await emitAssistantStop(300 + index);
		}

		expect(continueSpy).not.toHaveBeenCalled();
		expect(developerReminderCount()).toBe(0);
	});
	it("contains background coordinator state persistence failures without leaking sidecar data", async () => {
		const stateFile = path.join(tempDir.path(), "corrupt-runtime-state.json");
		await Bun.write(stateFile, '{"private_payload":"must-not-reach-logs"}');
		const previousStateFile = process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV];
		const previousSessionId = process.env[GJC_COORDINATOR_SESSION_ID_ENV];
		process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV] = stateFile;
		process.env[GJC_COORDINATOR_SESSION_ID_ENV] = session.sessionId;
		const deliveredEvents: string[] = [];
		session.subscribe(event => deliveredEvents.push(event.type));
		let resolveWarning: (() => void) | undefined;
		const warningLogged = new Promise<void>(resolve => {
			resolveWarning = resolve;
		});
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation((message, metadata) => {
			if (message === "Failed to persist coordinator runtime state" && metadata?.event === "turn_start")
				resolveWarning?.();
		});

		try {
			session.agent.emitExternalEvent({ type: "turn_start" });
			expect(deliveredEvents).toEqual(["turn_start"]);
			await Promise.race([
				warningLogged,
				Bun.sleep(1_000).then(() => {
					throw new Error("Timed out waiting for coordinator runtime-state failure containment");
				}),
			]);
			const persistCall = warnSpy.mock.calls.find(
				([message]) => message === "Failed to persist coordinator runtime state",
			);
			expect(persistCall).toBeDefined();
			const persistFields = persistCall?.[1] as Record<string, unknown>;
			expect(persistFields).toMatchObject({
				event: "turn_start",
				stateFile,
				error: expect.any(String),
			});
			expect(Object.keys(persistFields).sort()).toEqual(["error", "event", "stateFile"]);
			expect(JSON.stringify(persistFields)).not.toContain("must-not-reach-logs");
			expect(JSON.stringify(persistFields)).not.toContain("private_payload");
		} finally {
			if (previousStateFile === undefined) delete process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV];
			else process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV] = previousStateFile;
			if (previousSessionId === undefined) delete process.env[GJC_COORDINATOR_SESSION_ID_ENV];
			else process.env[GJC_COORDINATOR_SESSION_ID_ENV] = previousSessionId;
		}
	});

	/**
	 * A runtime-state update that loses the lock is dropped outright: nothing re-derives
	 * the snapshot later, so the coordinator keeps reporting stale lifecycle/tool activity
	 * for the session. A pure-contention refusal is therefore retried rather than warned
	 * about and abandoned.
	 */
	it("retries a persist that lost only a lock race, then reports nothing", async () => {
		const contention = new SessionStateLockUnavailableError({
			lockPath: path.join(tempDir.path(), "runtime-state.json.lock"),
			reason: "lock_owner_live_or_unverifiable",
		});
		const persisted = Promise.withResolvers<void>();
		let calls = 0;
		const persist = vi.spyOn(sidecar, "persistCoordinatorRuntimeStateFromEvent").mockImplementation(async () => {
			calls++;
			if (calls < 3) throw contention;
			persisted.resolve();
		});
		const warned: string[] = [];
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(message => {
			if (message === "Failed to persist coordinator runtime state") warned.push(message);
		});
		const previousSessionId = process.env[GJC_COORDINATOR_SESSION_ID_ENV];
		process.env[GJC_COORDINATOR_SESSION_ID_ENV] = session.sessionId;
		try {
			session.agent.emitExternalEvent({ type: "turn_start" });
			await Promise.race([
				persisted.promise,
				Bun.sleep(30_000).then(() => {
					throw new Error("Timed out waiting for the contended persist to be retried");
				}),
			]);

			// The update landed on a later attempt instead of being dropped, so there is
			// nothing to report.
			expect(calls).toBe(3);
			expect(warned).toEqual([]);
		} finally {
			if (previousSessionId === undefined) delete process.env[GJC_COORDINATOR_SESSION_ID_ENV];
			else process.env[GJC_COORDINATOR_SESSION_ID_ENV] = previousSessionId;
			persist.mockRestore();
			warnSpy.mockRestore();
		}
	}, 60_000);

	/**
	 * A refusal that is not contention describes a standing condition a retry would only
	 * repeat, so it must be reported on the first attempt rather than delayed.
	 */
	it("reports a non-contention persist failure immediately without retrying", async () => {
		const refusal = new SessionStateLockUnavailableError({
			lockPath: path.join(tempDir.path(), "runtime-state.json.lock"),
			reason: "unsafe_lock_path_type",
		});
		let calls = 0;
		const persist = vi.spyOn(sidecar, "persistCoordinatorRuntimeStateFromEvent").mockImplementation(async () => {
			calls++;
			throw refusal;
		});
		const warningLogged = Promise.withResolvers<void>();
		const warned: Array<Record<string, unknown>> = [];
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation((message, metadata) => {
			if (message === "Failed to persist coordinator runtime state") {
				warned.push(metadata ?? {});
				warningLogged.resolve();
			}
		});
		const previousSessionId = process.env[GJC_COORDINATOR_SESSION_ID_ENV];
		process.env[GJC_COORDINATOR_SESSION_ID_ENV] = session.sessionId;
		try {
			session.agent.emitExternalEvent({ type: "turn_start" });
			await Promise.race([
				warningLogged.promise,
				Bun.sleep(1_000).then(() => {
					throw new Error("Timed out waiting for an immediate non-contention persist failure");
				}),
			]);

			expect(calls).toBe(1);
			expect(warned).toHaveLength(1);
			expect(warned[0]).toMatchObject({ event: "turn_start", reason: "unsafe_lock_path_type" });
			expect(warned[0]).not.toHaveProperty("retries");
		} finally {
			if (previousSessionId === undefined) delete process.env[GJC_COORDINATOR_SESSION_ID_ENV];
			else process.env[GJC_COORDINATOR_SESSION_ID_ENV] = previousSessionId;
			persist.mockRestore();
			warnSpy.mockRestore();
		}
	});

	/**
	 * Retrying is bounded: a lock that stays contended is still reported, and the report
	 * records how many attempts were spent on it.
	 */
	it("gives up on persistent contention and records the attempts it spent", async () => {
		const contention = new SessionStateLockUnavailableError({
			lockPath: path.join(tempDir.path(), "runtime-state.json.lock"),
			reason: "transition_claim_timeout",
		});
		let calls = 0;
		const persist = vi.spyOn(sidecar, "persistCoordinatorRuntimeStateFromEvent").mockImplementation(async () => {
			calls++;
			throw contention;
		});
		const warningLogged = Promise.withResolvers<void>();
		const warned: Array<Record<string, unknown>> = [];
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation((message, metadata) => {
			if (message === "Failed to persist coordinator runtime state") {
				warned.push(metadata ?? {});
				warningLogged.resolve();
			}
		});
		const previousSessionId = process.env[GJC_COORDINATOR_SESSION_ID_ENV];
		process.env[GJC_COORDINATOR_SESSION_ID_ENV] = session.sessionId;
		try {
			session.agent.emitExternalEvent({ type: "turn_start" });
			await Promise.race([
				warningLogged.promise,
				Bun.sleep(30_000).then(() => {
					throw new Error("Timed out waiting for bounded persist retries to be exhausted");
				}),
			]);

			// One initial attempt plus a bounded number of retries, never an unbounded loop.
			expect(calls).toBe(4);
			expect(warned).toHaveLength(1);
			expect(warned[0]).toMatchObject({
				event: "turn_start",
				reason: "transition_claim_timeout",
				retries: 3,
			});
		} finally {
			if (previousSessionId === undefined) delete process.env[GJC_COORDINATOR_SESSION_ID_ENV];
			else process.env[GJC_COORDINATOR_SESSION_ID_ENV] = previousSessionId;
			persist.mockRestore();
			warnSpy.mockRestore();
		}
	}, 60_000);

	it("attributes a delayed persist failure to the document captured before a rescope", async () => {
		const cwdA = path.join(tempDir.path(), "cwd-a");
		const cwdB = path.join(tempDir.path(), "cwd-b");
		const stateFileA = path.join(sessionRuntimeDir(cwdA, session.sessionId), "runtime-state.json");
		const stateFileB = path.join(sessionRuntimeDir(cwdB, session.sessionId), "runtime-state.json");
		const previousStateFile = process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV];
		const previousSessionId = process.env[GJC_COORDINATOR_SESSION_ID_ENV];
		const admitted = Promise.withResolvers<void>();
		const releaseFailure = Promise.withResolvers<void>();
		const failure = new Error("persist failed after document rescope");
		let currentCwd = cwdA;
		const cwdSpy = vi.spyOn(session.sessionManager, "getCwd").mockImplementation(() => currentCwd);
		const persist = vi.spyOn(sidecar, "persistCoordinatorRuntimeStateFromEvent").mockImplementation(async () => {
			admitted.resolve();
			await releaseFailure.promise;
			throw failure;
		});
		const warned: Array<Record<string, unknown>> = [];
		const warningLogged = Promise.withResolvers<void>();
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation((message, metadata) => {
			if (message === "Failed to persist coordinator runtime state") {
				warned.push(metadata ?? {});
				warningLogged.resolve();
			}
		});
		const sessionFileEnv = GJC_COORDINATOR_SESSION_STATE_FILE_ENV;
		delete process.env[sessionFileEnv];
		process.env[GJC_COORDINATOR_SESSION_ID_ENV] = session.sessionId;
		try {
			session.agent.emitExternalEvent({ type: "turn_start" });
			await admitted.promise;
			currentCwd = cwdB;
			releaseFailure.resolve();
			await Promise.race([
				warningLogged.promise,
				Bun.sleep(1_000).then(() => {
					throw new Error("Timed out waiting for delayed coordinator runtime-state failure");
				}),
			]);
			expect(persist.mock.calls[0]?.[1]).toMatchObject({
				sessionId: session.sessionId,
				cwd: cwdA,
				stateFile: stateFileA,
			});
			expect(stateFileA).not.toBe(stateFileB);
			expect(warned).toHaveLength(1);
			expect(warned[0]).toMatchObject({ stateFile: stateFileA, error: String(failure), event: "turn_start" });
		} finally {
			if (previousStateFile === undefined) delete process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV];
			else process.env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV] = previousStateFile;
			if (previousSessionId === undefined) delete process.env[GJC_COORDINATOR_SESSION_ID_ENV];
			else process.env[GJC_COORDINATOR_SESSION_ID_ENV] = previousSessionId;
			cwdSpy.mockRestore();
			persist.mockRestore();
			warnSpy.mockRestore();
		}
	});
});
