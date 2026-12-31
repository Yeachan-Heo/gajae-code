import { describe, expect, it } from "bun:test";
import { join } from "node:path";

import {
	escapeXmlText,
	GoalRuntime,
	type GoalRuntimeHost,
	goalTokenDelta,
	renderGoalPrompt,
	renderTrustedObjective,
} from "@gajae-code/coding-agent/goals/runtime";
import type { Goal, GoalModeState, GoalRuntimeEvent, GoalTokenUsage } from "@gajae-code/coding-agent/goals/state";

function createUsage(overrides: Partial<GoalTokenUsage> = {}): GoalTokenUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		...overrides,
	};
}

function createGoal(overrides: Partial<Goal> & Record<string, unknown> = {}): Goal {
	return {
		id: "goal-1",
		objective: "Ship <fast> & safely",
		status: "active",
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	} as Goal;
}

function cloneGoal(goal: Goal): Goal {
	return { ...goal };
}

function cloneState(state: GoalModeState | undefined): GoalModeState | undefined {
	return state ? { ...state, goal: cloneGoal(state.goal) } : undefined;
}

function cloneEvent(event: GoalRuntimeEvent): GoalRuntimeEvent {
	if (event.type === "goal_updated") {
		return {
			...event,
			goal: event.goal ? cloneGoal(event.goal) : null,
			state: cloneState(event.state),
		};
	}
	return { ...event };
}

function createHarness(
	initial: {
		state?: GoalModeState;
		usage?: GoalTokenUsage;
		now?: number;
		canContinue?: () => boolean | Promise<boolean>;
		assertCanActivate?: GoalRuntimeHost["assertCanActivate"];
		getOwnership?: () => string | undefined;
		onEmit?: (event: GoalRuntimeEvent) => void | Promise<void>;
	} = {},
) {
	let state = cloneState(initial.state);
	let usage = createUsage(initial.usage);
	let now = initial.now ?? 0;
	const events: GoalRuntimeEvent[] = [];
	const persists: Array<{ mode: "goal" | "goal_paused" | "none"; state?: GoalModeState }> = [];
	const hiddenMessages: Array<{ customType: string; content: string; deliverAs?: "steer" | "followUp" | "nextTurn" }> =
		[];
	const host: GoalRuntimeHost = {
		assertCanActivate: initial.assertCanActivate,
		getOwnership: initial.getOwnership,
		canContinue: initial.canContinue,
		getState: () => cloneState(state),
		setState: next => {
			state = cloneState(next);
		},
		getCurrentUsage: () => createUsage(usage),
		emit: async event => {
			events.push(cloneEvent(event));
			await initial.onEmit?.(event);
		},
		persist: (mode, persistedState) => {
			persists.push({ mode, state: cloneState(persistedState) });
		},
		sendHiddenMessage: async message => {
			hiddenMessages.push({ ...message });
		},
		now: () => now,
	};
	return {
		runtime: new GoalRuntime(host),
		getState: () => cloneState(state),
		setState: (next: GoalModeState | undefined) => {
			state = cloneState(next);
		},
		setUsage: (next: Partial<GoalTokenUsage>) => {
			usage = createUsage(next);
		},
		advance: (ms: number) => {
			now += ms;
		},
		events,
		persists,
		hiddenMessages,
	};
}

describe("goal runtime", () => {
	it("counts cache writes but ignores cache reads in token deltas", () => {
		expect(
			goalTokenDelta(
				createUsage({ input: 13, output: 6, cacheRead: 999, cacheWrite: 8 }),
				createUsage({ input: 10, output: 4, cacheRead: 1, cacheWrite: 5 }),
			),
		).toBe(8);
	});

	it("clamps token deltas at zero across usage resets", () => {
		expect(
			goalTokenDelta(
				createUsage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 2 }),
				createUsage({ input: 100, output: 50, cacheRead: 500, cacheWrite: 20 }),
			),
		).toBe(0);
	});

	it("advances wall-clock accounting only by persisted whole seconds", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.advance(2_500);
		await harness.runtime.flushUsage();
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(2);
		expect(harness.runtime.snapshot.wallClock.lastAccountedAt).toBe(2_000);
		expect(harness.persists).toHaveLength(1);

		harness.advance(400);
		await harness.runtime.flushUsage();
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(2);
		expect(harness.runtime.snapshot.wallClock.lastAccountedAt).toBe(2_000);
		expect(harness.persists).toHaveLength(1);

		harness.advance(700);
		await harness.runtime.flushUsage();
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(3);
		expect(harness.runtime.snapshot.wallClock.lastAccountedAt).toBe(3_000);
		expect(harness.persists).toHaveLength(2);
	});

	it("accounts usage at tool boundaries in memory and persists it once at agent end", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		for (let call = 1; call <= 5; call++) {
			harness.setUsage({ input: call * 10 });
			harness.advance(1_000);
			await harness.runtime.onToolCompleted("bash");
		}
		await harness.runtime.onGoalToolCompleted();

		expect(harness.getState()?.goal.tokensUsed).toBe(50);
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(5);
		expect(harness.events.filter(event => event.type === "goal_updated")).toHaveLength(5);
		expect(harness.persists).toHaveLength(0);

		// No usage since the last tool boundary: the pending counters are still written.
		await harness.runtime.onAgentEnd({ currentUsage: createUsage({ input: 50 }) });
		expect(harness.persists).toHaveLength(1);
		expect(harness.persists[0]?.mode).toBe("goal");
		expect(harness.persists[0]?.state?.goal.tokensUsed).toBe(50);
		expect(harness.persists[0]?.state?.goal.timeUsedSeconds).toBe(5);

		// Nothing new to record: a second end-of-run flush does not append another entry.
		harness.runtime.onTurnStart("turn-2", createUsage({ input: 50 }));
		await harness.runtime.onAgentEnd({ currentUsage: createUsage({ input: 50 }) });
		expect(harness.persists).toHaveLength(1);
	});

	it("persists tool-boundary usage when the goal is paused mid-run", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.setUsage({ input: 30 });
		await harness.runtime.onToolCompleted("read");
		await harness.runtime.pauseGoal();

		expect(harness.persists.map(entry => entry.mode)).toEqual(["goal_paused"]);
		expect(harness.persists[0]?.state?.goal.tokensUsed).toBe(30);
	});

	it("keeps goals active when usage exceeds a legacy token budget", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ tokenBudget: 10, tokensUsed: 8 }),
			},
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.setUsage({ input: 50 });
		await harness.runtime.flushUsage();

		const state = harness.getState();
		expect(state?.goal.status).toBe("active");
		expect(state?.goal.tokensUsed).toBe(58);
		expect("tokenBudget" in (state?.goal ?? {})).toBe(false);
		expect(harness.hiddenMessages).toHaveLength(0);
	});

	it("normalizes legacy budget-limited state on thread resume", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ status: "budget-limited" as never, tokenBudget: 10, tokensUsed: 12 }),
			},
		});

		const resumed = await harness.runtime.onThreadResumed();

		expect(resumed?.enabled).toBe(true);
		expect(resumed?.goal.status).toBe("active");
		expect("tokenBudget" in (resumed?.goal ?? {})).toBe(false);
		expect(harness.getState()?.goal.status).toBe("active");
	});

	it("keeps an active goal active when an interruption aborts the task", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.advance(1_000);
		harness.setUsage({ output: 4 });
		await harness.runtime.onTaskAborted({ reason: "interrupted" });

		const state = harness.getState();
		expect(state?.enabled).toBe(true);
		expect(state?.goal.status).toBe("active");
		expect(state?.goal.tokensUsed).toBe(4);
		expect(state?.goal.timeUsedSeconds).toBe(1);
		expect(harness.persists.at(-1)?.mode).toBe("goal");
	});

	it("keeps the exported prompt builders synchronous and exposes hold-aware async variants", async () => {
		let checks = 0;
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
			canContinue: async () => {
				checks++;
				return false;
			},
		});

		// The exported contract stays synchronous: existing callers receive
		// string | undefined and never await a prompt build.
		expect(harness.runtime.buildActivePrompt()).toBeTypeOf("string");
		expect(harness.runtime.buildContinuationPrompt()).toBeTypeOf("string");
		expect(checks).toBe(0);

		// Hold-aware surfaces opt into the asynchronous veto explicitly.
		expect(await harness.runtime.buildActivePromptIfAllowed()).toBeUndefined();
		expect(await harness.runtime.buildContinuationPromptIfAllowed()).toBeUndefined();
		expect(checks).toBe(2);
	});

	it("awaits an asynchronous continuation veto during thread restore", async () => {
		let checks = 0;
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
			canContinue: async () => {
				checks++;
				return false;
			},
		});

		const resumed = await harness.runtime.onThreadResumed();
		expect(checks).toBe(1);
		expect(resumed).toBeUndefined();
		expect(harness.events).toEqual([]);
	});

	it("keeps active goals active when a thread resumes", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		const resumed = await harness.runtime.onThreadResumed();
		expect(resumed?.enabled).toBe(true);
		expect(resumed?.goal.status).toBe("active");
		expect(harness.getState()?.enabled).toBe(true);
		expect(harness.getState()?.goal.status).toBe("active");
		expect(harness.persists.at(-1)?.mode).toBeUndefined();
	});

	it("escapes XML in goal helpers and rendered prompts without budget language", () => {
		const objective = "Fix <root>&keep>safe";
		const goal = createGoal({ objective });
		const prompt = renderGoalPrompt("active", goal);

		expect(renderTrustedObjective(objective)).toBe("<objective>\nFix &lt;root&gt;&amp;keep&gt;safe\n</objective>");
		expect(prompt).toContain("Fix &lt;root&gt;&amp;keep&gt;safe");
		expect(prompt).not.toContain(objective);
		expect(prompt.toLowerCase()).not.toContain("budget");
		expect(prompt.toLowerCase()).not.toContain("remaining");
	});

	it("renders active prompts byte-identically across adversarial live counter changes", () => {
		const objective = "Fix <root>&keep>safe";
		const first = renderGoalPrompt(
			"active",
			createGoal({ objective, tokensUsed: 0, timeUsedSeconds: 0, updatedAt: 10 }),
		);
		const second = renderGoalPrompt(
			"active",
			createGoal({ objective, tokensUsed: 999_999, timeUsedSeconds: 987_654, updatedAt: 20 }),
		);

		expect(second).toBe(first);
		expect(first).toContain("Fix &lt;root&gt;&amp;keep&gt;safe");
		expect(first).not.toContain(objective);
		expect(first).toContain('goal({op:"get"})` returns the current goal and usage state');
		expect(first).not.toContain("Tokens used");
		expect(first).not.toContain("Time used");
	});

	it("keeps the goal continuation prompt template counter-free", async () => {
		const templatePath = join(import.meta.dir, "../../src/prompts/goals/goal-continuation.md");
		const content = await Bun.file(templatePath).text();

		expect(content).not.toContain("Tokens used");
		expect(content).not.toContain("Time used");
	});

	it("renders continuation prompts without budget language", () => {
		const prompt = renderGoalPrompt("continuation", createGoal());
		expect(prompt.toLowerCase()).not.toContain("budget");
		expect(prompt.toLowerCase()).not.toContain("remaining");
	});

	it("returns the input verbatim when escapeXmlText has nothing to escape", () => {
		const input = "plain text — with 'quotes' and \"double\" plus unicode ✓";
		expect(escapeXmlText(input)).toBe(input);
		expect(escapeXmlText(input)).toBe(escapeXmlText(input));
	});

	it("escapeXmlText escapes only the XML-significant trio and leaves other characters untouched", () => {
		expect(escapeXmlText("a & b < c > d")).toBe("a &amp; b &lt; c &gt; d");
		expect(escapeXmlText("'\"`")).toBe("'\"`");
	});

	it("completeGoalFromTool clears enabled and flips status to complete with mode exiting (fix #1)", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ tokensUsed: 42, timeUsedSeconds: 7 }),
			},
		});

		const completed = await harness.runtime.completeGoalFromTool();

		expect(completed.status).toBe("complete");
		const state = harness.getState();
		expect(state?.enabled).toBe(false);
		expect(state?.mode).toBe("exiting");
		expect(state?.reason).toBe("completed");
		expect(state?.goal.status).toBe("complete");
	});

	it("dropGoal emits goal_updated with the dropped goal and clears persisted state", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ id: "g-99", objective: "Ship soon" }),
			},
		});

		const dropped = await harness.runtime.dropGoal();

		expect(dropped?.status).toBe("dropped");
		expect(dropped?.id).toBe("g-99");
		expect(harness.getState()).toBeUndefined();
		const lastEvent = harness.events.at(-1);
		if (lastEvent?.type !== "goal_updated") {
			throw new Error("expected goal_updated event after dropGoal");
		}
		expect(lastEvent.goal?.status).toBe("dropped");
		expect(lastEvent.state?.enabled).toBe(false);
	});

	it("rejects op=create on the runtime when a non-dropped goal already exists", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ objective: "Existing" }),
			},
		});

		await expect(harness.runtime.createGoal({ objective: "Second" })).rejects.toThrow(
			"cannot create a new goal because this session already has a goal",
		);
	});

	it("rejects creating a goal when session ownership changes during activation admission", async () => {
		const activationEntered = Promise.withResolvers<void>();
		const activationRelease = Promise.withResolvers<void>();
		let owner = "session-a";
		const harness = createHarness({
			getOwnership: () => owner,
			assertCanActivate: async () => {
				activationEntered.resolve();
				await activationRelease.promise;
			},
		});

		const creating = harness.runtime.createGoal({
			objective: "Ship from session A",
			provenance: { source: "ultragoal", runId: "session-a", goalId: "goal-created" },
		});
		await activationEntered.promise;
		owner = "session-b";
		activationRelease.resolve();

		await expect(creating).rejects.toThrow("Goal creation ownership changed");
		expect(harness.getState()).toBeUndefined();
		expect(harness.persists).toEqual([]);
		expect(harness.events).toEqual([]);
	});

	it("rejects replacing a goal when session ownership changes during activation admission", async () => {
		const activationEntered = Promise.withResolvers<void>();
		const activationRelease = Promise.withResolvers<void>();
		let owner = "session-a";
		const harness = createHarness({
			state: {
				enabled: false,
				mode: "active",
				goal: createGoal({ id: "goal-a", objective: "Paused source", status: "paused" }),
			},
			getOwnership: () => owner,
			assertCanActivate: async () => {
				activationEntered.resolve();
				await activationRelease.promise;
			},
		});

		const replacing = harness.runtime.replaceGoal({ objective: "Replace from session A" });
		await activationEntered.promise;
		owner = "session-b";
		harness.setState({
			enabled: true,
			mode: "active",
			goal: createGoal({ id: "goal-b", objective: "Destination goal", status: "active" }),
		});
		activationRelease.resolve();

		await expect(replacing).rejects.toThrow("Goal replacement ownership changed");
		expect(harness.getState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(harness.persists).toEqual([]);
		expect(harness.events).toEqual([]);
	});

	it("rejects resuming a paused goal when session ownership or destination state changes during activation", async () => {
		const activationEntered = Promise.withResolvers<void>();
		const activationRelease = Promise.withResolvers<void>();
		let owner = "session-a";
		const harness = createHarness({
			state: {
				enabled: false,
				mode: "active",
				goal: createGoal({ id: "goal-a", status: "paused" }),
			},
			getOwnership: () => owner,
			assertCanActivate: async () => {
				activationEntered.resolve();
				await activationRelease.promise;
			},
		});

		const resuming = harness.runtime.resumeGoal();
		await activationEntered.promise;
		owner = "session-b";
		harness.setState({
			enabled: true,
			mode: "active",
			goal: createGoal({ id: "goal-b", objective: "Destination goal", status: "active" }),
		});
		activationRelease.resolve();

		await expect(resuming).rejects.toThrow("Goal resume ownership changed");
		expect(harness.getState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(harness.persists).toEqual([]);
		expect(harness.events).toEqual([]);
	});

	it("rejects a queued drop when session ownership or goal changes behind accounting", async () => {
		const activationEntered = Promise.withResolvers<void>();
		const activationRelease = Promise.withResolvers<void>();
		let owner = "session-a";
		const harness = createHarness({
			state: {
				enabled: false,
				mode: "active",
				goal: createGoal({ id: "goal-a", status: "paused" }),
			},
			getOwnership: () => owner,
			assertCanActivate: async () => {
				activationEntered.resolve();
				await activationRelease.promise;
			},
		});

		const resuming = harness.runtime.resumeGoal();
		await activationEntered.promise;
		const dropping = harness.runtime.dropGoal({ expectedOwnership: "session-a", expectedGoalId: "goal-a" });
		owner = "session-b";
		harness.setState({
			enabled: true,
			mode: "active",
			goal: createGoal({ id: "goal-b", objective: "Destination goal", status: "active" }),
		});
		const resumeError = resuming.then(
			() => undefined,
			error => error as Error,
		);
		const dropError = dropping.then(
			() => undefined,
			error => error as Error,
		);
		activationRelease.resolve();
		expect((await resumeError)?.message).toContain("Goal resume ownership changed");
		expect((await dropError)?.message).toContain("Goal drop ownership changed");
		expect(harness.getState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(harness.persists).toEqual([]);
		expect(harness.events).toEqual([]);
	});

	it("rejects a guarded drop when session ownership changes during goal_updated delivery", async () => {
		const emitEntered = Promise.withResolvers<void>();
		const emitRelease = Promise.withResolvers<void>();
		let owner = "session-a";
		const harness = createHarness({
			state: {
				enabled: false,
				mode: "active",
				goal: createGoal({ id: "goal-a", status: "paused" }),
			},
			getOwnership: () => owner,
			onEmit: async () => {
				emitEntered.resolve();
				await emitRelease.promise;
			},
		});

		const dropping = harness.runtime.dropGoal({ expectedOwnership: "session-a", expectedGoalId: "goal-a" });
		await emitEntered.promise;
		owner = "session-b";
		harness.setState({
			enabled: true,
			mode: "active",
			goal: createGoal({ id: "goal-b", objective: "Destination goal", status: "active" }),
		});
		emitRelease.resolve();

		await expect(dropping).rejects.toThrow("Goal drop ownership changed");
		expect(harness.getState()).toMatchObject({ enabled: true, goal: { id: "goal-b", status: "active" } });
		expect(harness.persists).toEqual([]);
	});

	it("replaces an active goal with a fresh active goal", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ objective: "Existing" }),
			},
		});
		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.advance(1_000);
		harness.setUsage({ input: 12 });

		const next = await harness.runtime.replaceGoal({ objective: "Second" });

		expect(next.enabled).toBe(true);
		expect(next.goal.objective).toBe("Second");
		expect(next.goal.status).toBe("active");
		expect(next.goal.tokensUsed).toBe(0);
		expect(next.goal.timeUsedSeconds).toBe(0);
		expect(next.goal.id).not.toBe("goal-1");
		expect(harness.persists.at(-1)?.state?.goal.objective).toBe("Second");
	});

	it("allows creating a new goal after the previous one is complete", async () => {
		const harness = createHarness({
			state: {
				enabled: false,
				mode: "exiting",
				reason: "completed",
				goal: createGoal({ status: "complete" }),
			},
		});

		const next = await harness.runtime.createGoal({ objective: "Phase 4" });
		expect(next.goal.objective).toBe("Phase 4");
		expect(next.goal.status).toBe("active");
		expect(next.enabled).toBe(true);
	});

	it("completeGoalFromTool succeeds for a paused goal (enabled=false)", async () => {
		const harness = createHarness({
			state: {
				enabled: false,
				mode: "active",
				goal: createGoal({ status: "paused", tokensUsed: 30, timeUsedSeconds: 5 }),
			},
		});

		const completed = await harness.runtime.completeGoalFromTool();
		expect(completed.status).toBe("complete");
		const state = harness.getState();
		expect(state?.enabled).toBe(false);
		expect(state?.mode).toBe("exiting");
		expect(state?.goal.status).toBe("complete");
	});
});
