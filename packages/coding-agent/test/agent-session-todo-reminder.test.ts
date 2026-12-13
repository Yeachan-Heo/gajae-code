import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { type DeveloperMessage, getBundledModel, type TextContent } from "@gajae-code/ai";
import { createMockModel, type MockModelHandle } from "@gajae-code/ai/providers/mock";
import { AsyncJobManager } from "@gajae-code/coding-agent/async";
import * as asyncResultFormatting from "@gajae-code/coding-agent/async/result-formatting";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import {
	lookupOwnedRegistration,
	type OwnedCompletionEnvelope,
	registerOwnedRegistration,
	registerTerminalTurnScope,
	resetTerminalAbortRegistriesForTests,
} from "@gajae-code/coding-agent/session/terminal-abort";
import type { TodoPhase } from "@gajae-code/coding-agent/tools/todo-write";
import { Snowflake, withTimeout } from "@gajae-code/utils";
import * as z from "zod/v4";

/**
 * Regression coverage for the todo completion reminder reopening a finished turn.
 *
 * `#checkTodoCompletion` runs inside the `agent_end` handler, before the deferred
 * terminal is published. Injecting a developer message plus `#scheduleAgentContinue`
 * parks that terminal behind a continuation hold, so the prompt never settles for a
 * consumer that cannot represent a server-initiated turn.
 */
describe("AgentSession todo completion reminder", () => {
	let session: AgentSession;
	let settings: Settings;
	let tempDir: string;
	let mock: MockModelHandle;
	let authStorage: AuthStorage | undefined;
	let modelRegistry: ModelRegistry | undefined;
	let events: AgentSessionEvent[];
	let beforeResponse: (() => Promise<void>) | undefined;
	let manager: AsyncJobManager;
	/** `mock.calls.length` sampled every time a terminal `agent_end` reaches subscribers. */
	let modelCallsAtAgentEnd: number[];

	const incompletePhases = (): TodoPhase[] => [
		{
			name: "Investigation",
			tasks: [
				{ content: "Trace the settlement path", status: "in_progress" },
				{ content: "Report the mechanism", status: "pending" },
			],
		},
	];

	const completedPhases = (): TodoPhase[] => [
		{ name: "Investigation", tasks: [{ content: "Trace the settlement path", status: "completed" }] },
	];

	const isInjectedReminder = (message: AgentMessage): message is DeveloperMessage =>
		message.role === "developer" &&
		Array.isArray(message.content) &&
		message.content.some(block => block.type === "text" && block.text.includes("incomplete todo item(s)"));

	const injectedReminders = (): DeveloperMessage[] => session.agent.state.messages.filter(isInjectedReminder);

	const reminderText = (message: DeveloperMessage | undefined): string => {
		if (!message) return "";
		if (typeof message.content === "string") return message.content;
		return message.content
			.filter((block): block is TextContent => block.type === "text")
			.map(block => block.text)
			.join("");
	};

	const reminderEvents = (): Extract<AgentSessionEvent, { type: "todo_reminder" }>[] =>
		events.filter((event): event is Extract<AgentSessionEvent, { type: "todo_reminder" }> => {
			return event.type === "todo_reminder";
		});

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-todo-reminder-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });

		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Test model not found in registry");
		}

		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		beforeResponse = undefined;
		mock = createMockModel({
			handler: async () => {
				const action = beforeResponse;
				beforeResponse = undefined;
				await action?.();
				return { content: ["Final report delivered."] };
			},
		});

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
			convertToLlm,
		});

		settings = Settings.isolated();
		manager = new AsyncJobManager({
			onJobComplete: async (jobId, text, job) => {
				if (manager.isDeliverySuppressed(jobId, job?.generation)) return;
				const registration =
					job && lookupOwnedRegistration(jobId, job.generation, AsyncJobManager.endpointIdOf(manager));
				const result = await asyncResultFormatting.formatAsyncResultForFollowUp(session.sessionManager, text);
				session.yieldQueue.enqueue("async-result", {
					jobId,
					generation: job?.generation ?? "",
					result,
					...(registration
						? {
								ownedCompletion: {
									lineageIdHash: registration.lineageIdHash,
									promptAttemptEpoch: registration.promptAttemptEpoch,
									registration,
								},
							}
						: {}),
				});
				if (job) manager.retainDeliveryClaim(job);
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			ownedAsyncJobManager: manager,
		});
		session.yieldQueue.register<{
			jobId: string;
			generation: string;
			result: string;
			ownedCompletion?: OwnedCompletionEnvelope;
		}>("async-result", {
			build: entries => {
				for (const entry of entries) manager.releaseDeliveryClaim(entry.generation);
				return {
					role: "custom",
					customType: "async-result",
					content: entries.map(entry => entry.result).join("\n"),
					display: false,
					timestamp: Date.now(),
					details: {
						jobs: entries.map(entry => entry.jobId),
						ownedCompletions: entries.flatMap(entry => (entry.ownedCompletion ? [entry.ownedCompletion] : [])),
					},
				};
			},
		});

		events = [];
		modelCallsAtAgentEnd = [];
		session.subscribe(event => {
			events.push(event);
			if (event.type === "agent_end") modelCallsAtAgentEnd.push(mock.calls.length);
		});
	});

	afterEach(async () => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		const errors: unknown[] = [];
		for (const step of [() => session.dispose(), () => modelRegistry?.dispose(), () => authStorage?.close()]) {
			try {
				await step();
			} catch (error) {
				errors.push(error);
			}
		}
		modelRegistry = undefined;
		authStorage = undefined;
		if (fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1) throw new AggregateError(errors, "Fixture cleanup failed");
	});

	for (const phase of ["queued", "formatting", "rollback"] as const) {
		it(`handoff isolates awaited outcomes during ${phase}`, async () => {
			settings.set("todo.reminders", false);
			await session.prompt("predecessor");
			const handoffEntered = Promise.withResolvers<void>();
			const finishHandoff = Promise.withResolvers<void>();
			vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async () => {
				handoffEntered.resolve();
				await finishHandoff.promise;
				return "Continue in successor";
			});
			const formattingEntered = Promise.withResolvers<void>();
			const finishFormatting = Promise.withResolvers<void>();
			if (phase !== "queued") {
				vi.spyOn(asyncResultFormatting, "formatAsyncResultForFollowUp").mockImplementation(
					async (_manager, text) => {
						formattingEntered.resolve();
						await finishFormatting.promise;
						return text;
					},
				);
			}
			if (phase === "rollback") {
				vi.spyOn(session.sessionManager, "prepareNewSession").mockRejectedValueOnce(new Error("prepare refused"));
			}
			const predecessor = session.sessionId;
			const transition = session.handoff();
			await handoffEntered.promise;
			const enqueued = vi.spyOn(session.yieldQueue, "enqueue");
			const id = manager.register("bash", "predecessor", async () => "PREDECESSOR OUTCOME", { await: true });
			await manager.getJob(id)!.promise;
			if (phase === "queued") {
				await withTimeout(
					(async () => {
						while (!enqueued.mock.calls.some(([kind]) => kind === "async-result")) await Bun.sleep(5);
					})(),
					2000,
					"Awaited outcome was not queued",
				);
			} else await formattingEntered.promise;
			finishHandoff.resolve();
			if (phase === "rollback") await expect(transition).rejects.toThrow("prepare refused");
			else await transition;
			finishFormatting.resolve();
			await Bun.sleep(1000);
			const outcomes = session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "async-result",
			);
			if (phase === "rollback") {
				expect(session.sessionId).toBe(predecessor);
				expect(outcomes).toHaveLength(1);
				expect(JSON.stringify(outcomes)).toContain("PREDECESSOR OUTCOME");
			} else {
				expect(session.sessionId).not.toBe(predecessor);
				expect(outcomes).toHaveLength(0);
				expect(session.isAwaitingJobs).toBe(false);
			}
		});
	}

	it("rejects await before execution when the host has no result-delivery owner", () => {
		const unregister = session.yieldQueue.register("async-result", { build: () => null });
		unregister();
		let executed = false;
		expect(() =>
			manager.register(
				"bash",
				"unsupported",
				async () => {
					executed = true;
					return "unexpected";
				},
				{ await: true },
			),
		).toThrow("cannot wake");
		expect(executed).toBe(false);
	});

	it("background wakes cannot renew an exhausted reminder budget; user intent and todo progress can", async () => {
		settings.set("todo.reminders.max", 1);
		session.setTodoPhases(incompletePhases());
		await session.prompt("work");
		expect(reminderEvents().map(event => event.attempt)).toEqual([1]);
		const backgroundWake = async () => {
			await session.sendCustomMessage(
				{
					customType: "task-notification",
					content: "Background status",
					display: false,
				},
				{ triggerTurn: true },
			);
			await session.waitForIdle();
		};
		await backgroundWake();
		await backgroundWake();
		expect(reminderEvents().map(event => event.attempt)).toEqual([1]);
		session.setTodoPhases(incompletePhases());
		await backgroundWake();
		expect(reminderEvents()).toHaveLength(1);
		const progress = incompletePhases();
		progress[0]!.tasks[0]!.status = "completed";
		session.setTodoPhases(progress);
		await backgroundWake();
		expect(reminderEvents().map(event => event.attempt)).toEqual([1, 1]);
		await session.prompt("continue with my new request");
		expect(reminderEvents().map(event => event.attempt)).toEqual([1, 1, 1]);
	});

	it("awaited jobs suppress todo reminders and provider calls without spending their budget", async () => {
		const done = Promise.withResolvers<string>();
		let jobId = "";
		beforeResponse = async () => {
			jobId = manager.register(
				"bash",
				"dependency",
				({ signal }) => {
					signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
					return done.promise;
				},
				{ await: true },
			);
		};
		session.setTodoPhases(incompletePhases());
		await session.prompt("launch dependency");
		vi.useFakeTimers();
		vi.advanceTimersByTime(60_000);
		for (let i = 0; i < 30; i++) await Promise.resolve();
		expect(mock.calls).toHaveLength(1);
		expect(reminderEvents()).toHaveLength(0);
		expect(session.getTodoPhases()).toEqual(incompletePhases());
		expect(manager.getJob(jobId)?.status).toBe("running");
		done.resolve("ready");
		await manager.getJob(jobId)!.promise;
	});

	it("a goal timer that already produced a prompt is still gated at actual admission", async () => {
		settings.set("todo.reminders", false);
		const done = Promise.withResolvers<string>();
		let id = "";
		beforeResponse = async () => {
			id = manager.register(
				"bash",
				"dependency",
				({ signal }) => {
					signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
					return done.promise;
				},
				{ await: true },
			);
		};
		await session.prompt("launch");
		await session.promptCustomMessage({
			customType: "goal-continuation",
			content: "stale timer prompt",
			display: false,
			attribution: "agent",
		});
		expect(mock.calls).toHaveLength(1);
		done.resolve("TIMER-OUTCOME");
		await manager.getJob(id)!.promise;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).not.toContain("stale timer prompt");
	});

	it("formatting failure delivers bounded outcomes and diagnostics without extra provider calls", async () => {
		settings.set("todo.reminders", false);
		const done = Promise.withResolvers<string>();
		let id = "";
		beforeResponse = async () => {
			id = manager.register(
				"bash",
				"dependency",
				({ signal }) => {
					signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
					return done.promise;
				},
				{ await: true },
			);
		};
		await session.prompt("launch");
		const format = vi
			.spyOn(asyncResultFormatting, "formatAsyncResultForFollowUp")
			.mockRejectedValueOnce(new Error("temporary artifact refusal"));
		const resumed = Promise.withResolvers<void>();
		beforeResponse = async () => {
			resumed.resolve();
		};
		done.resolve(`FORMAT-OUTCOME${"x".repeat(100_000)}`);
		await manager.getJob(id)!.promise;
		expect(mock.calls).toHaveLength(1);
		await withTimeout(resumed.promise, 3_000, "Awaited outcome was stranded");
		await session.waitForIdle();
		expect(format).toHaveBeenCalledTimes(1);
		expect(mock.calls).toHaveLength(2);
		expect(
			mock.calls[1]!.context.messages.filter(message => JSON.stringify(message).includes("FORMAT-OUTCOME")),
		).toHaveLength(1);
		const outcomes = session.sessionManager
			.buildSessionContext()
			.messages.filter(message => message.role === "custom" && message.customType === "async-result");
		expect(outcomes).toHaveLength(1);
		expect(Buffer.byteLength(JSON.stringify(outcomes[0]))).toBeLessThan(70_000);
		expect(JSON.stringify(outcomes[0])).toContain("Outcome truncated");
		const notices = events.filter(event => event.type === "notice" && event.source === "awaited-jobs");
		expect(notices).toHaveLength(1);
		expect(JSON.stringify(notices)).toContain(id);
		expect(JSON.stringify(notices)).toContain("temporary artifact refusal");
		expect(JSON.stringify(notices)).not.toContain("FORMAT-OUTCOME");
	});

	it("retries a rejected idle admission without losing or duplicating awaited outcomes", async () => {
		settings.set("todo.reminders", false);
		const done = Promise.withResolvers<string>();
		let id = "";
		beforeResponse = async () => {
			id = manager.register(
				"bash",
				"dependency",
				({ signal }) => {
					signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
					return done.promise;
				},
				{ await: true },
			);
		};
		await session.prompt("launch");
		const admission = vi
			.spyOn(session.agent, "prompt")
			.mockRejectedValueOnce(new Error("temporary admission refusal"));
		const resumed = Promise.withResolvers<void>();
		beforeResponse = async () => {
			resumed.resolve();
		};
		done.resolve("ADMISSION-OUTCOME");
		await manager.getJob(id)!.promise;
		await withTimeout(resumed.promise, 3_000, "Awaited admission was stranded");
		await session.waitForIdle();
		expect(admission).toHaveBeenCalledTimes(2);
		expect(mock.calls).toHaveLength(2);
		const outcomes = session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "async-result",
		);
		expect(outcomes).toHaveLength(1);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("ADMISSION-OUTCOME");
		expect(
			session.sessionManager
				.buildSessionContext()
				.messages.filter(message => message.role === "custom" && message.customType === "async-result"),
		).toHaveLength(1);
	});

	it("permanent admission refusal surfaces job identities once and releases the barrier without a retry loop", async () => {
		settings.set("todo.reminders", false);
		const done = Promise.withResolvers<string>();
		let id = "";
		beforeResponse = async () => {
			id = manager.register(
				"bash",
				"dependency",
				({ signal }) => {
					signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
					return done.promise;
				},
				{ await: true },
			);
		};
		await session.prompt("launch");
		const admission = vi
			.spyOn(session.agent, "prompt")
			.mockRejectedValue(new Error("host refuses automatic admission"));
		const diagnostic = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "awaited-jobs") diagnostic.resolve();
		});
		done.resolve("PERMANENT-OUTCOME");
		await manager.getJob(id)!.promise;
		await withTimeout(diagnostic.promise, 3_000, "Permanent refusal stranded the barrier without diagnostics");
		await session.waitForIdle();
		expect(admission).toHaveBeenCalledTimes(2);
		expect(mock.calls).toHaveLength(1);
		expect(session.isAwaitingJobs).toBe(false);
		vi.useFakeTimers();
		vi.advanceTimersByTime(60_000);
		for (let i = 0; i < 30; i++) await Promise.resolve();
		expect(admission).toHaveBeenCalledTimes(2);
		vi.useRealTimers();
		admission.mockRestore();
		await session.prompt("user admits the next turn");
		expect(mock.calls).toHaveLength(2);
		expect(
			mock.calls[1]!.context.messages.filter(message => JSON.stringify(message).includes("PERMANENT-OUTCOME")),
		).toHaveLength(1);
		const outcomes = session.sessionManager
			.buildSessionContext()
			.messages.filter(message => message.role === "custom" && message.customType === "async-result");
		expect(outcomes).toHaveLength(1);
		expect(JSON.stringify(outcomes[0])).toContain(id);
		const notices = events.filter(event => event.type === "notice" && event.source === "awaited-jobs");
		expect(notices).toHaveLength(1);
		expect(JSON.stringify(notices)).toContain(id);
		expect(JSON.stringify(notices)).toContain("host refuses automatic admission");
		expect(JSON.stringify(notices)).not.toContain("PERMANENT-OUTCOME");
	});

	for (const policy of ["enabled", "disabled"] as const) {
		it(`terminal abort preserves the awaited owned-completion policy (${policy})`, async () => {
			resetTerminalAbortRegistriesForTests();
			settings.set("todo.reminders", false);
			const done = Promise.withResolvers<string>();
			let id = "";
			const endpointId = AsyncJobManager.endpointIdOf(manager);
			beforeResponse = async () => {
				id = manager.register(
					"bash",
					"owned dependency",
					({ signal }) => {
						signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
						return done.promise;
					},
					{ await: true },
				);
				registerOwnedRegistration({
					endpointId,
					lineageIdHash: `await-${policy}`,
					promptAttemptEpoch: 1,
					endpointGeneration: 1,
					jobId: id,
					jobGeneration: manager.getJob(id)!.generation,
				});
			};
			try {
				await session.prompt("launch owned work");
				registerTerminalTurnScope({
					lineageIdHash: `await-${policy}`,
					promptAttemptEpoch: 1,
					ownedCompletionPolicy: policy,
				});
				expect(manager.getJob(id)?.status).toBe("running");
				if (policy === "disabled") manager.cancel(id);
				else done.resolve("TURN-SURVIVOR");
				await manager.getJob(id)!.promise;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(policy === "enabled" ? 2 : 1);
				expect(session.isAwaitingJobs).toBe(false);
				expect(lookupOwnedRegistration(id, manager.getJob(id)!.generation, endpointId)).toBeUndefined();
			} finally {
				done.resolve("cleanup");
				resetTerminalAbortRegistriesForTests();
			}
		});
	}

	it("launches every sibling and commits every receipt before the cooperative awaited checkpoint", async () => {
		settings.set("todo.reminders", false);
		const done = Promise.withResolvers<string>();
		const launched: string[] = [];
		mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "launch-first", name: "launch", arguments: { id: "first" } },
						{ type: "toolCall", id: "launch-second", name: "launch", arguments: { id: "second" } },
					],
				},
				{ content: ["All outcomes received"] },
			],
		});
		session.agent.streamFn = mock.stream;
		session.agent.setTools([
			{
				name: "launch",
				label: "launch",
				description: "Launch a controlled dependency",
				parameters: z.object({ id: z.string() }),
				execute: async (_callId, args) => {
					launched.push(
						manager.register(
							"bash",
							args.id,
							({ signal }) => {
								signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
								return args.id === "first" ? Promise.resolve("FIRST") : done.promise;
							},
							{ await: true },
						),
					);
					return { content: [{ type: "text", text: `receipt-${args.id}` }] };
				},
			},
		]);
		await session.prompt("launch both");
		expect(launched).toHaveLength(2);
		expect(mock.calls).toHaveLength(1);
		expect(
			session.agent.state.messages
				.filter(message => message.role === "toolResult")
				.map(message => message.toolCallId),
		).toEqual(["launch-first", "launch-second"]);
		expect(events.some(event => event.type === "agent_end" && event.pauseReason === "awaited_jobs")).toBe(true);
		done.resolve("SECOND");
		await manager.getJob(launched[1]!)!.promise;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("FIRST");
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("SECOND");
	});

	for (const withTodo of [false, true]) {
		it(`awaited work holds an active goal without consuming reminders (todo=${withTodo})`, async () => {
			const done = Promise.withResolvers<string>();
			let id = "";
			beforeResponse = async () => {
				session.setGoalModeState({
					enabled: true,
					mode: "active",
					goal: {
						id: "waiting-goal",
						objective: "Use the dependency",
						status: "active",
						tokensUsed: 0,
						timeUsedSeconds: 0,
						createdAt: 0,
						updatedAt: 0,
					},
				});
				if (withTodo) session.setTodoPhases(incompletePhases());
				id = manager.register(
					"task",
					"dependency",
					({ signal }) => {
						signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
						return done.promise;
					},
					{ await: true },
				);
				// A broken hold must fail by call count, not run the baseline's active goal forever.
				beforeResponse = async () => {
					session.setGoalModeState(undefined);
				};
			};
			await session.prompt("launch");
			vi.useFakeTimers();
			vi.advanceTimersByTime(60_000);
			for (let i = 0; i < 30; i++) await Promise.resolve();
			expect(mock.calls).toHaveLength(1);
			expect(reminderEvents()).toHaveLength(0);
			expect(session.getGoalModeState()?.goal.status).toBe("active");
			vi.useRealTimers();
			beforeResponse = async () => {
				session.setGoalModeState(undefined);
				session.setTodoPhases(completedPhases());
			};
			done.resolve("dependency complete");
			await manager.getJob(id)!.promise;
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
		});
	}

	for (const [busyPromptMode, duringUser] of [
		["steer", false],
		["queue", false],
		["steer", true],
		["queue", true],
	] as const) {
		it(`all awaited outcomes wake once beyond the merge window, with user input (${busyPromptMode}, completion during user=${duringUser})`, async () => {
			settings.set("todo.reminders", false);
			settings.set("busyPromptMode", busyPromptMode);
			const first = Promise.withResolvers<string>();
			const second = Promise.withResolvers<string>();
			const ids: string[] = [];
			beforeResponse = async () => {
				for (const [label, done] of [
					["first", first],
					["second", second],
				] as const) {
					ids.push(
						manager.register(
							"bash",
							label,
							({ signal }) => {
								signal.addEventListener("abort", () => done.resolve("cancelled"), { once: true });
								return done.promise;
							},
							{ await: true },
						),
					);
				}
			};
			await session.prompt("launch two dependencies");
			expect(mock.calls).toHaveLength(1);
			first.resolve("FIRST-OUTCOME");
			await manager.getJob(ids[0]!)!.promise;
			vi.useFakeTimers();
			vi.advanceTimersByTime(2_000);
			await session.yieldQueue.flush("idle");
			expect(mock.calls).toHaveLength(1);
			vi.useRealTimers();
			if (duringUser)
				beforeResponse = async () => {
					expect(session.isAwaitingJobs).toBe(true);
					second.resolve("SECOND-OUTCOME");
					await manager.getJob(ids[1]!)!.promise;
				};
			await session.prompt("answer this user request now");
			if (!duringUser) {
				expect(mock.calls).toHaveLength(2);
				expect(session.isAwaitingJobs).toBe(true);
				second.resolve("SECOND-OUTCOME");
				await manager.getJob(ids[1]!)!.promise;
			}
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(3);
			const outcomes = session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "async-result",
			);
			expect(outcomes).toHaveLength(1);
			expect(JSON.stringify(outcomes)).toContain("FIRST-OUTCOME");
			expect(JSON.stringify(outcomes)).toContain("SECOND-OUTCOME");
			await session.yieldQueue.flush("idle");
			expect(mock.calls).toHaveLength(3);
			expect(session.isAwaitingJobs).toBe(false);
		});
	}

	it("settles a finished turn with incomplete todos instead of reopening it for a deferred-turn client", async () => {
		session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		session.setTodoPhases(incompletePhases());

		await session.prompt("do the long task");

		// The terminal published right after the single turn the user asked for.
		expect(modelCallsAtAgentEnd).toEqual([1]);
		expect(mock.calls).toHaveLength(1);
		expect(session.isStreaming).toBe(false);
		// Nothing reopened the conversation.
		expect(injectedReminders()).toHaveLength(0);
		// The advisory reminder is still produced for notification consumers.
		expect(reminderEvents()).toHaveLength(1);
		expect(reminderEvents()[0]?.todos.map(todo => todo.content)).toEqual([
			"Trace the settlement path",
			"Report the mechanism",
		]);
		expect(reminderEvents()[0]?.attempt).toBe(1);
	});

	it("still injects a visible reminder for an interactive session", async () => {
		settings.set("todo.reminders.max", 2);
		session.setTodoPhases(incompletePhases());

		await session.prompt("do the long task");

		expect(reminderEvents()).toHaveLength(2);
		const reminders = injectedReminders();
		expect(reminders).toHaveLength(2);
		expect(reminderText(reminders[0])).toContain("You stopped with 2 incomplete todo item(s)");
		expect(reminderText(reminders[0])).toContain("(Reminder 1/2)");
		expect(reminderText(reminders[1])).toContain("(Reminder 2/2)");

		// Both configured reminders are visible; the second consumes the final scripted response.
		expect(mock.calls).toHaveLength(2);
		const messages = session.agent.state.messages;
		const assistantIndices = messages
			.map((message, index) => (message.role === "assistant" ? index : -1))
			.filter(index => index >= 0);
		expect(assistantIndices).toHaveLength(2);
		for (const reminder of reminders) {
			const reminderIndex = messages.indexOf(reminder);
			expect(reminderIndex).toBeGreaterThan(assistantIndices[0]!);
		}
	});

	it("injects nothing once the todo.reminders.max budget is exhausted", async () => {
		settings.set("todo.reminders.max", 0);
		session.setTodoPhases(incompletePhases());

		await session.prompt("do the long task");

		expect(reminderEvents()).toHaveLength(0);
		expect(injectedReminders()).toHaveLength(0);
		expect(mock.calls).toHaveLength(1);
		expect(modelCallsAtAgentEnd).toEqual([1]);
	});

	it("leaves a turn with no incomplete todos untouched", async () => {
		session.setTodoPhases(completedPhases());

		await session.prompt("do the short task");

		expect(reminderEvents()).toHaveLength(0);
		expect(injectedReminders()).toHaveLength(0);
		expect(mock.calls).toHaveLength(1);
		expect(modelCallsAtAgentEnd).toEqual([1]);
	});

	it("resets the reminder counter on the next user prompt", async () => {
		settings.set("todo.reminders.max", 1);
		session.setTodoPhases(incompletePhases());

		await session.prompt("first task");
		expect(injectedReminders()).toHaveLength(1);
		expect(mock.calls).toHaveLength(2);

		await session.prompt("second task");

		// A stuck counter would have suppressed the second prompt's reminder.
		expect(injectedReminders()).toHaveLength(2);
		expect(reminderEvents()).toHaveLength(2);
		expect(reminderEvents().map(event => event.attempt)).toEqual([1, 1]);
		expect(mock.calls).toHaveLength(4);
	});

	function setActiveGoal(): void {
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "paused-todo-goal",
				objective: "Wait for the external review",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: 0,
				updatedAt: 0,
			},
		});
	}

	for (const deferred of [false, true]) {
		it(`settles after a goal pauses during the turn without todo reminders (deferred=${deferred})`, async () => {
			if (deferred) session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
			session.setTodoPhases(incompletePhases());
			setActiveGoal();
			beforeResponse = async () => {
				await session.operateGoal("pause");
			};

			await session.prompt("Pause until the external review arrives");

			expect(session.getGoalModeState()?.goal.status).toBe("paused");
			expect(session.getGoalModeState()?.enabled).toBe(false);
			expect(session.getTodoPhases()).toEqual(incompletePhases());
			expect(reminderEvents()).toHaveLength(0);
			expect(injectedReminders()).toHaveLength(0);
			expect(mock.calls).toHaveLength(1);
			expect(modelCallsAtAgentEnd).toEqual([1]);
			expect(session.isStreaming).toBe(false);
		});
	}

	it("restores ordinary todo reminders after the paused goal resumes and completes", async () => {
		settings.set("todo.reminders.max", 1);
		session.setTodoPhases(incompletePhases());
		setActiveGoal();
		await session.operateGoal("pause");
		await session.prompt("Report the external hold");
		expect(reminderEvents()).toHaveLength(0);
		expect(mock.calls).toHaveLength(1);

		await session.operateGoal("resume");
		expect(session.getGoalModeState()?.goal.status).toBe("active");
		beforeResponse = async () => {
			await session.operateGoal("complete");
		};
		await session.prompt("The review arrived; finish the goal");

		expect(session.getGoalModeState()?.goal.status).toBe("complete");
		expect(session.getTodoPhases()).toEqual(incompletePhases());
		expect(reminderEvents().map(event => event.attempt)).toEqual([1]);
		expect(injectedReminders()).toHaveLength(1);
		expect(mock.calls).toHaveLength(3);
	});

	it("allows active-goal continuation after resume and stops reminders on a second pause", async () => {
		session.setTodoPhases(incompletePhases());
		setActiveGoal();
		await session.operateGoal("pause");
		await session.prompt("Report the external hold");
		expect(mock.calls).toHaveLength(1);

		await session.operateGoal("resume");
		beforeResponse = async () => {
			// Let the resumed goal request one ordinary continuation, then pause
			// again during that continuation rather than changing its todos.
			beforeResponse = async () => {
				await session.operateGoal("pause");
			};
		};
		await session.prompt("Continue the resumed goal");

		expect(mock.calls).toHaveLength(3);
		const goalReminders = session.agent.state.messages.filter(
			message =>
				message.role === "developer" &&
				JSON.stringify(message.content).includes("goal is still active and uncleared"),
		);
		expect(goalReminders).toHaveLength(1);
		expect(session.getGoalModeState()?.goal.status).toBe("paused");
		expect(session.getTodoPhases()).toEqual(incompletePhases());
		expect(reminderEvents()).toHaveLength(0);
		expect(injectedReminders()).toHaveLength(0);
		expect(session.isStreaming).toBe(false);
	});

	it("delivers explicit user and cron wakes while keeping a goal paused and todos unfinished", async () => {
		session.setTodoPhases(incompletePhases());
		setActiveGoal();
		await session.operateGoal("pause");

		await session.prompt("Explicit owner question during the hold");
		await session.sendCustomMessage(
			{ customType: "cron-fire", content: "Scheduled external review check", display: false, attribution: "agent" },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(modelCallsAtAgentEnd).toEqual([1, 2]);
		expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("Explicit owner question during the hold");
		expect(
			session.agent.state.messages.some(
				message =>
					message.role === "custom" &&
					message.customType === "cron-fire" &&
					message.content === "Scheduled external review check",
			),
		).toBe(true);
		expect(session.getGoalModeState()?.goal.status).toBe("paused");
		expect(session.getTodoPhases()).toEqual(incompletePhases());
		expect(reminderEvents()).toHaveLength(0);
		expect(injectedReminders()).toHaveLength(0);
	});
});
