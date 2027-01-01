import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai/models";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import * as ultragoalCancellation from "../../src/gjc-runtime/ultragoal-cancellation";
import type { Goal } from "../../src/goals/state";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";

function testModel() {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled Anthropic test model");
	return model;
}

describe("goal SDK restoration regression test for issue #7947", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "goal-sdk-restoration-"));
		cwd = path.join(root, "work");
		agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("preserves completed goal state disabled during SDK restoration (issue #7947)", async () => {
		// Setup: Create a session manager with a completed goal
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		manager.appendMessage({ role: "user", content: "test", timestamp: Date.now() });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text" as const, text: "response" }],
			api: "anthropic-messages" as const,
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		});

		// Create a completed goal state - when a goal is completed, it has:
		// - status: "complete"
		// - enabled: false (in the state)
		// - mode: "exiting" (in the state)
		const completedGoal: Goal = {
			id: "goal-123",
			objective: "Test objective",
			status: "complete",
			tokensUsed: 100,
			timeUsedSeconds: 10,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};

		// Persist the completed goal state using mode_change entry
		manager.appendModeChange("goal", { goal: completedGoal });
		await manager.flush();

		// Create AgentSession which runs #restoreGoalModeStateFromBranch()
		const sessionContext = manager.buildSessionContext();
		const agent = new Agent({
			initialState: {
				model: testModel(),
				systemPrompt: ["Test"],
				tools: [],
				messages: sessionContext.messages,
			},
		});

		const authStorage = await AuthStorage.create(":memory:");
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});

		try {
			// This is the critical part: after initialization, the goal mode restoration
			// should NOT set enabled=true, mode="active" for completed goals.
			// Issue #7947: The restore function was blindly setting mode="active" for all
			// goals with mode="goal", without checking if goal.status="complete".

			// Wait for async goal restoration
			await new Promise(resolve => setTimeout(resolve, 50));

			const goalState = session.getGoalModeState();

			// A completed goal MUST NOT be enabled or in active mode
			if (goalState && goalState.goal.status === "complete") {
				// The fix requires:
				// - enabled MUST be false
				// - mode MUST be "exiting"
				// - reason MUST be "completed"
				expect(goalState.enabled).toBe(false);
				expect(goalState.mode).toBe("exiting");
				expect(goalState.reason).toBe("completed");
			}
		} finally {
			await session.dispose();
			await manager.close();
		}
	});

	it("preserves a goal created while startup restoration awaits cancellation checks", async () => {
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		manager.appendMessage({ role: "user", content: "test", timestamp: Date.now() });
		const savedGoal: Goal = {
			id: "goal-saved",
			objective: "Saved goal",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
		};
		manager.appendModeChange("goal", { goal: savedGoal });
		await manager.flush();
		const sessionContext = manager.buildSessionContext();
		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: testModel(),
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionContext.messages,
				},
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "goal.enabled": true }),
			modelRegistry: new ModelRegistry(await AuthStorage.create(":memory:")),
		});
		const cancellationEntered = Promise.withResolvers<void>();
		const cancellationRelease = Promise.withResolvers<void>();
		const cancelled = spyOn(session, "isGoalRunCancelled").mockImplementation(async () => {
			cancellationEntered.resolve();
			await cancellationRelease.promise;
			return false;
		});
		try {
			await cancellationEntered.promise;
			await session.goalRuntime.createGoal({ objective: "Created during restore" });
			const created = session.getGoalModeState()!;
			expect(created.goal.objective).toBe("Created during restore");
			cancellationRelease.resolve();
			await Bun.sleep(100);

			const state = session.getGoalModeState();
			expect(state).toMatchObject({
				enabled: true,
				goal: { id: created.goal.id, objective: "Created during restore" },
			});
			expect(state?.goal.id).not.toBe(savedGoal.id);
		} finally {
			cancellationRelease.resolve();
			cancelled.mockRestore();
			await session.dispose();
			await manager.close();
		}
	});

	it("preserves a replacement goal changed during the final startup hold check", async () => {
		const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		manager.appendMessage({ role: "user", content: "test", timestamp: Date.now() });
		const savedGoal: Goal = {
			id: "goal-saved",
			objective: "Saved goal",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 1,
			updatedAt: 1,
			provenance: { source: "user" },
		};
		manager.appendModeChange("goal", { goal: savedGoal });
		await manager.flush();
		const sessionContext = manager.buildSessionContext();
		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: testModel(),
					systemPrompt: ["Test"],
					tools: [],
					messages: sessionContext.messages,
				},
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "goal.enabled": true }),
			modelRegistry: new ModelRegistry(await AuthStorage.create(":memory:")),
		});
		const holdEntered = Promise.withResolvers<void>();
		const holdRelease = Promise.withResolvers<void>();
		let calls = 0;
		const held = spyOn(ultragoalCancellation, "humanCancellationHoldsGoal").mockImplementation(async () => {
			calls += 1;
			if (calls < 4) return false;
			if (calls === 4) {
				holdEntered.resolve();
				await holdRelease.promise;
				return true;
			}
			return false;
		});
		try {
			await holdEntered.promise;
			await session.goalRuntime.dropGoal();
			await session.goalRuntime.createGoal({ objective: "Replacement during final hold" });
			const replacement = session.getGoalModeState()!;
			expect(replacement.goal.objective).toBe("Replacement during final hold");
			holdRelease.resolve();
			await Bun.sleep(100);

			const state = session.getGoalModeState();
			expect(state).toMatchObject({
				enabled: true,
				goal: { id: replacement.goal.id, objective: "Replacement during final hold" },
			});
			expect(state?.goal.id).not.toBe(savedGoal.id);
		} finally {
			holdRelease.resolve();
			held.mockRestore();
			await session.dispose();
			await manager.close();
		}
	});
});
