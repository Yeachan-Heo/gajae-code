import { afterEach, describe, expect, test, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import { createMockModel, type MockResponseSource, registerMockApi } from "@gajae-code/ai/providers/mock";
import { TempDir, withTimeout } from "@gajae-code/utils";
import { AsyncJobManager } from "../src/async";
import { Settings } from "../src/config/settings";
import * as bashExecutor from "../src/exec/bash-executor";
import { createAcpClientBridge } from "../src/modes/acp/acp-client-bridge";
import type { AcpClientPeer } from "../src/modes/acp/acp-connection";
import { type CreateAgentSessionOptions, type CreateAgentSessionResult, createAgentSession } from "../src/sdk";
import { type AgentSession, sendMonitorNotification } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import type { ClientBridgeTerminalHandle } from "../src/session/client-bridge";
import { FOLD_WAKE_MERGE_WINDOW_MS } from "../src/session/fold-coordinator";
import { type SessionReclaim, sessionClaimSetOf } from "../src/session/internal/session-claim-set";
import { SessionManager } from "../src/session/session-manager";
import { lookupOwnedRegistration } from "../src/session/terminal-abort";
import { createAssistantMessage } from "./helpers/agent-session-setup";

function observeEnqueues(session: AgentSession, expected: ReadonlySet<string>, jobOrder?: string[]) {
	if (expected.size === 0) return Promise.resolve();
	const ready = Promise.withResolvers<void>();
	const enqueue = session.yieldQueue.enqueue.bind(session.yieldQueue);
	const seen = new Set<string>();
	vi.spyOn(session.yieldQueue, "enqueue").mockImplementation((kind, entry) => {
		enqueue(kind, entry);
		const receipt = entry as { jobId?: string; message?: { details?: { taskId?: string } } };
		const id = receipt.jobId ?? receipt.message?.details?.taskId;
		if (receipt.jobId && expected.has(receipt.jobId)) jobOrder?.push(receipt.jobId);
		if (id && expected.has(id)) seen.add(id);
		if (seen.size === expected.size) ready.resolve();
	});
	return ready.promise;
}

function holdMergeWindow() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const wait = scheduler.wait.bind(scheduler);
	vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
		const signal = options?.signal;
		if (delay !== FOLD_WAKE_MERGE_WINDOW_MS || !signal) return wait(delay, options);
		signal.throwIfAborted();
		const aborted = Promise.withResolvers<void>();
		const onAbort = () => aborted.resolve();
		signal.addEventListener("abort", onAbort, { once: true });
		try {
			entered.resolve();
			await Promise.race([release.promise, aborted.promise]);
			signal.throwIfAborted();
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	});
	return { entered: entered.promise, release: release.resolve };
}

function observeMonitorSends(session: AgentSession) {
	const sends: Promise<void>[] = [];
	const send = session[sendMonitorNotification].bind(session);
	vi.spyOn(session, sendMonitorNotification).mockImplementation((message, options) => {
		const delivery = send(message, options);
		sends.push(delivery);
		return delivery;
	});
	return () => Promise.allSettled(sends);
}

function holdMonitorDebounce(emit: () => void) {
	const setTimer = globalThis.setTimeout;
	const held: { timer?: { fire: () => void; clear: () => void } } = {};
	const intercept = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		if (delay !== 250 || typeof callback !== "function") return setTimer(callback, delay, ...args);
		// Only the timer armed by synchronous stdout ingestion is held; the SDK and timeout guards keep real time.
		const handle = setTimer(() => {}, 60_000).unref();
		held.timer = { fire: () => callback(...args), clear: () => clearTimeout(handle) };
		return handle;
	};
	const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(Object.assign(intercept, setTimer));
	try {
		emit();
	} finally {
		timer.mockRestore();
	}
	if (!held.timer) throw new Error("Persistent monitor did not arm its debounce timer");
	return held.timer;
}

function deliveryEntries(session: AgentSession) {
	return session.sessionManager
		.getBranch()
		.filter(entry => entry.type === "custom_message")
		.filter(entry => entry.customType === "task-notification" || entry.customType === "async-result");
}

describe("SDK production ACP fold path", () => {
	let created: CreateAgentSessionResult | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;
	let sessionManager: SessionManager | undefined;

	afterEach(async () => {
		await created?.session.dispose();
		vi.restoreAllMocks();
		authStorage?.close();
		tempDir?.removeSync();
		created = undefined;
		authStorage = undefined;
		tempDir = undefined;
		sessionManager = undefined;
		AsyncJobManager.resetForTests();
	});

	async function createSession(
		options: Pick<CreateAgentSessionOptions, "extensions" | "toolNames"> = {},
		fixture: { persisted?: boolean; responses?: MockResponseSource } = {},
	) {
		tempDir = TempDir.createSync("@gjc-sdk-fold-acp-");
		registerMockApi();
		authStorage = await AuthStorage.create(`${tempDir.path()}/auth.db`);
		const mock = createMockModel({ responses: fixture.responses, handler: { content: ["wake complete"] } });
		authStorage.setRuntimeApiKey(mock.model.provider, "test-key");
		sessionManager = fixture.persisted
			? SessionManager.create(tempDir.path(), `${tempDir.path()}/sessions`, undefined, "exempt")
			: SessionManager.inMemory(tempDir.path());
		created = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			settings: Settings.isolated({
				"async.enabled": true,
				"bash.autoBackground.enabled": false,
				"compaction.enabled": false,
				"tools.bashOutputTailBytes": 32 * 1024,
			}),
			model: mock.model,
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			sdkHostModeSupported: false,
			notificationHostModeSupported: false,
			...options,
		});
		return mock;
	}

	async function createCompactionFixture(
		options: { cancelTree?: boolean; persisted?: boolean; responses?: MockResponseSource } = {},
	) {
		const autoEntered = Promise.withResolvers<AbortSignal>();
		const manualEntered = Promise.withResolvers<AbortSignal>();
		const releaseAuto = Promise.withResolvers<void>();
		const releaseManual = Promise.withResolvers<void>();
		const mock = await createSession(
			{
				toolNames: ["monitor"],
				extensions: [
					pi => {
						pi.on("session_before_compact", async ({ preparation, customInstructions, signal }) => {
							const manual = customInstructions !== undefined;
							(manual ? manualEntered : autoEntered).resolve(signal);
							await (manual ? releaseManual : releaseAuto).promise;
							return {
								compaction: {
									summary: manual ? "manual compaction summary" : "idle compaction summary",
									shortSummary: undefined,
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
									details: {},
								},
							};
						});
						if (options.cancelTree) pi.on("session_before_tree", () => ({ cancel: true }));
					},
				],
			},
			options,
		);
		const session = created?.session;
		const manager = session?.getAsyncJobManager();
		if (!session || !manager) throw new Error("Expected SDK session with its own async job manager");
		const transcript = session.sessionManager;
		vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([mock.model]);
		session.settings.override("compaction.enabled", options.responses === undefined);
		session.settings.override("compaction.strategy", "context-full");
		session.settings.override("compaction.keepRecentTokens", 1);
		session.settings.override("compaction.autoContinue", true);
		session.settings.override("todo.reminders", false);
		for (let i = 0; i < 4; i++) {
			transcript.appendMessage({ role: "user", content: `earlier request ${i}`, timestamp: Date.now() });
			transcript.appendMessage(createAssistantMessage(`earlier response ${i}`));
		}
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		return { mock, session, manager, transcript, autoEntered, manualEntered, releaseAuto, releaseManual };
	}

	async function reachCompaction<T>(run: Promise<T>, entered: Promise<AbortSignal>) {
		return withTimeout(
			Promise.race([
				entered,
				run.then(() => {
					throw new Error("Compaction settled before entering its hook");
				}),
			]),
			5_000,
			"Compaction did not reach its hook",
		);
	}

	function mockMonitorProcesses(commands: string[]) {
		const finish = Promise.withResolvers<number | undefined>();
		const started = new Map(commands.map(command => [command, Promise.withResolvers<(chunk: string) => void>()]));
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async (command, options) => {
			const barrier = started.get(command);
			if (!barrier || !options?.onRawChunk) throw new Error(`Unexpected monitor command: ${command}`);
			barrier.resolve(options.onRawChunk);
			const exitCode = await finish.promise;
			return {
				output: "",
				exitCode,
				cancelled: options.signal?.aborted ?? false,
				truncated: false,
				totalLines: 0,
				totalBytes: 0,
				outputLines: 0,
				outputBytes: 0,
			};
		});
		return {
			finish: (exitCode?: number) => finish.resolve(exitCode),
			async stdout(command: string) {
				const barrier = started.get(command);
				if (!barrier) throw new Error(`No monitor fixture for ${command}`);
				return withTimeout(barrier.promise, 5_000, `Monitor did not start: ${command}`);
			},
		};
	}

	async function startMonitor(session: AgentSession, command: string, persistent = false) {
		const monitor = session.getToolForExecution("monitor");
		if (!monitor) throw new Error("Expected the SDK monitor tool");
		const result = await monitor.execute(`direct-monitor-${command.replaceAll(" ", "-")}`, {
			command,
			kind: "log",
			description: "one standalone monitor line",
			persistent,
		});
		const id = (result.details as { taskId?: string } | undefined)?.taskId;
		if (!id) throw new Error("Expected the started monitor's task id");
		return id;
	}

	function ownedMonitorResponses(command: string, persistent: boolean): MockResponseSource {
		return [
			{
				stopReason: "toolUse",
				content: [
					{
						type: "toolCall",
						id: "call-owned-monitor",
						name: "monitor",
						arguments: { command, kind: "log", description: "owned monitor", persistent },
					},
				],
			},
			{ content: ["monitor launched"] },
		];
	}

	async function startMonitorBehindTerminalFence(
		session: AgentSession,
		manager: AsyncJobManager,
		scope: "turn" | "owned",
	) {
		let runHandle: string | undefined;
		await session.prompt("launch owned monitor", {
			onRunAccepted: () => {
				runHandle = session.activePromptHandle;
			},
		});
		const [job] = manager.getAllJobs();
		const endpoint = AsyncJobManager.endpointIdOf(manager);
		if (!job || !endpoint || !runHandle) throw new Error("Expected an executed monitor with a real turn handle");
		const origin = lookupOwnedRegistration(job.id, job.generation, endpoint);
		if (!origin) throw new Error("Real monitor tool call did not register its ownership");
		// Close the fence without the host's cancellation sweep stopping the producer first.
		const proof = await session.abortPromptAndWait(runHandle, {
			graceMs: 0,
			terminal: { scope, expectedEpoch: origin.promptAttemptEpoch },
		});
		expect(proof.terminalScope?.abortedAttemptEpoch).toBe(origin.promptAttemptEpoch);
		return { id: job.id, generation: job.generation, endpoint, origin };
	}

	function holdIdleAdmission(transcript: SessionManager) {
		const entered = Promise.withResolvers<void>();
		const admission = Promise.withResolvers<SessionReclaim>();
		vi.spyOn(sessionClaimSetOf(transcript), "reclaimCurrent").mockImplementationOnce(() => {
			entered.resolve();
			return admission.promise;
		});
		return { entered: entered.promise, release: () => admission.resolve({ status: "none" }) };
	}

	function expectSingleDelivery(
		session: AgentSession,
		context: unknown,
		payloads: readonly string[],
		jobRuns?: string[][],
	) {
		const entries = deliveryEntries(session);
		const transcript = JSON.stringify(entries.map(entry => entry.content));
		const messages = JSON.stringify(context);
		for (const payload of payloads) {
			expect(transcript.split(payload)).toHaveLength(2);
			expect(messages.split(payload)).toHaveLength(2);
		}
		const monitorCount = payloads.filter(payload => payload.startsWith("monitor-payload-")).length;
		expect(entries.filter(entry => entry.customType === "task-notification")).toHaveLength(monitorCount);
		const results = entries.filter(entry => entry.customType === "async-result");
		if (jobRuns) {
			expect(results).toHaveLength(jobRuns.length);
			expect(results.map(entry => entry.details)).toMatchObject(
				jobRuns.map(run => ({ jobs: run.map(jobId => ({ jobId })) })),
			);
		} else {
			expect(results).toHaveLength(payloads.length > monitorCount ? 1 : 0);
		}
	}

	function expectSingleMonitorExit(session: AgentSession, context: unknown, id: string, payload: string) {
		expectSingleDelivery(session, context, [payload]);
		expect(deliveryEntries(session)).toMatchObject([{ details: { taskId: id, exitCode: 0 } }]);
	}

	for (const scenario of ["no event", "mixed batch", "Stop", "manual replacement"] as const) {
		test(`idle auto-compaction: ${scenario}`, async () => {
			const { mock, session, manager, transcript, autoEntered, manualEntered, releaseAuto, releaseManual } =
				await createCompactionFixture();
			const commands = ["echo first-monitor", "echo second-monitor"];
			const monitors = mockMonitorProcesses(commands);
			const finishJobs = Promise.withResolvers<void>();
			const monitorPayloads = ["monitor-payload-alpha", "monitor-payload-beta"];
			const jobPayloads = ["ordinary-completion-alpha", "ordinary-failure-beta", "awaited-failure-gamma"];
			const jobOrder: string[] = [];
			const jobIds: string[] = [];
			let compacting: Promise<void> | undefined;
			let replacing: Promise<unknown> | undefined;
			let stopping: Promise<void> | undefined;
			try {
				const monitorIds: string[] = [];
				const stdout: Array<(chunk: string) => void> = [];
				if (scenario !== "no event") {
					for (const command of commands) {
						monitorIds.push(await startMonitor(session, command));
						stdout.push(await monitors.stdout(command));
					}
					for (const [index, payload] of jobPayloads.entries()) {
						jobIds.push(
							manager.register(
								"bash",
								`producer ${index}`,
								async () => {
									await finishJobs.promise;
									if (index !== 0) throw new Error(payload);
									return payload;
								},
								{ ownerId: session.getAgentId(), await: index === 2 },
							),
						);
					}
				}
				const queued = observeEnqueues(session, new Set([...monitorIds, ...jobIds]), jobOrder);
				compacting = session.runIdleCompaction();
				const signal = await reachCompaction(compacting, autoEntered.promise);
				expect(session.isCompacting).toBe(true);
				expect(session.sessionLifecycle.transitioning).toBe(true);
				await expect(
					withTimeout(
						session.prompt("independent SDK prompt during compaction"),
						5_000,
						"External prompt waited instead of refusing during compaction",
					),
				).rejects.toMatchObject({ code: "busy" });
				await expect(
					withTimeout(
						session.sendCustomMessage(
							{
								customType: "task-notification",
								content: "external notification during compaction",
								display: false,
							},
							{ triggerTurn: true, deliverAs: "followUp" },
						),
						5_000,
						"External notification waited instead of refusing during compaction",
					),
				).rejects.toMatchObject({ code: "busy" });

				// Both one-shot processes unwind before release; no completion can rescue a lost line.
				for (const [index, emit] of stdout.entries()) emit(`${monitorPayloads[index]}\n`);
				monitors.finish();
				finishJobs.resolve();
				await withTimeout(manager.waitForAll(), 5_000, "Background producers did not settle");
				if (scenario !== "no event") {
					await withTimeout(queued, 5_000, "Not all background receipts reached the yield queue");
					expect(session.yieldQueue.hasQueuedAwaitedResult()).toBe(true);
					expect(jobIds.map(id => manager.getJob(id)?.status)).toEqual(["completed", "failed", "failed"]);
				}
				expect(mock.calls).toHaveLength(0);
				expect(deliveryEntries(session)).toEqual([]);

				if (scenario === "Stop") {
					stopping = session.abort({ cause: "user_interrupt" });
					expect(signal.aborted).toBe(true);
				} else if (scenario === "manual replacement") {
					replacing = session.compact("replace automatic maintenance");
					void replacing.catch(() => {});
					expect(signal.aborted).toBe(true);
					releaseAuto.resolve();
					await reachCompaction(replacing, manualEntered.promise);
					expect(session.yieldQueue.hasQueuedAwaitedResult()).toBe(true);
					expect(mock.calls).toHaveLength(0);
				}
			} finally {
				monitors.finish();
				finishJobs.resolve();
				releaseAuto.resolve();
				releaseManual.resolve();
				await withTimeout(Promise.all([compacting, replacing, stopping]), 5_000, "Compaction did not settle");
			}

			// Wait for the real scheduled drain, not flush(), which would hide missed rearming.
			await withTimeout(session.waitForIdle(), 5_000, "Post-compaction delivery did not settle");
			const compactions = transcript.getBranch().filter(entry => entry.type === "compaction");
			if (scenario === "no event" || scenario === "Stop") {
				expect(compactions).toHaveLength(scenario === "Stop" ? 0 : 1);
				expect(mock.calls).toHaveLength(0);
				expect(deliveryEntries(session)).toEqual([]);
			} else {
				expect(compactions).toEqual([
					expect.objectContaining({
						summary: scenario === "manual replacement" ? "manual compaction summary" : "idle compaction summary",
					}),
				]);
				expect(mock.calls).toHaveLength(1);
				// The awaited job separates ordinary FIFO runs, regardless of completion order.
				expect(jobOrder.toSorted()).toEqual(jobIds.toSorted());
				const split = jobOrder.indexOf(jobIds[2]);
				expect(split).toBeGreaterThanOrEqual(0);
				const runs = [jobOrder.slice(0, split), [jobIds[2]], jobOrder.slice(split + 1)].filter(run => run.length);
				expectSingleDelivery(session, mock.calls[0]?.context.messages, [...monitorPayloads, ...jobPayloads], runs);
			}
			expect(session.yieldQueue.has()).toBe(false);
			const history = JSON.stringify(transcript.getBranch());
			expect(history).not.toContain("independent SDK prompt during compaction");
			expect(history).not.toContain("external notification during compaction");
		}, 20_000);
	}

	for (const [navigation, persistent] of [
		["no-op", false],
		["cancelled", false],
		["committed", false],
		["no-op", true],
		["committed", true],
	] as const) {
		test(`queued ${persistent ? "persistent" : "one-shot"} monitor across ${navigation} tree navigation`, async () => {
			const { mock, session, manager, transcript, autoEntered, releaseAuto } = await createCompactionFixture({
				cancelTree: navigation === "cancelled",
			});
			const command = "echo branch-monitor";
			const payload = "monitor-payload-before-navigation";
			const monitor = mockMonitorProcesses([command]);
			const merge = holdMergeWindow();
			let compacting: Promise<void> | undefined;
			try {
				const id = await startMonitor(session, command, persistent);
				const emit = await monitor.stdout(command);
				const queued = observeEnqueues(session, new Set([id]));
				compacting = session.runIdleCompaction();
				await reachCompaction(compacting, autoEntered.promise);
				emit(`${payload}\n`);
				if (!persistent) {
					monitor.finish();
					await withTimeout(manager.waitForAll(), 5_000, "Monitor did not unwind");
				}
				await withTimeout(queued, 5_000, "Monitor did not reach the yield queue");
				releaseAuto.resolve();
				await withTimeout(compacting, 5_000, "Idle compaction did not settle");
				await withTimeout(merge.entered, 5_000, "Compaction did not schedule the merge window");
				expect(session.yieldQueue.has()).toBe(true);
				const leaf = transcript.getLeafId();
				const earlier = transcript.getBranch().find(entry => entry.type === "message")?.id;
				const target = navigation === "no-op" ? leaf : earlier;
				if (!leaf || !target) throw new Error("Expected navigation endpoints");
				const result = await withTimeout(
					session.navigateTree(target, { includeTarget: true }),
					5_000,
					"Tree navigation could not finish while the idle merge window was held",
				);
				expect(result.cancelled).toBe(navigation === "cancelled");
				expect(transcript.getLeafId()).toBe(navigation === "committed" ? target : leaf);
				expect(mock.calls).toHaveLength(0);
				if (persistent) {
					// The original line predates the tree move; its producer exits only after the move and before flush.
					expect(manager.getJob(id)?.status).toBe("running");
					monitor.finish(0);
					await withTimeout(manager.waitForAll(), 5_000, "Persistent monitor did not exit");
					expect(manager.getJob(id)?.status).toBe("completed");
				}
				merge.release();
				await withTimeout(session.waitForIdle(), 5_000, "Post-navigation delivery did not settle");
				if (navigation === "committed") {
					expect(mock.calls).toHaveLength(0);
					expect(deliveryEntries(session)).toEqual([]);
				} else {
					expect(mock.calls).toHaveLength(1);
					const context = mock.calls[0]?.context.messages;
					if (persistent) expectSingleMonitorExit(session, context, id, payload);
					else expectSingleDelivery(session, context, [payload]);
				}
				expect(session.yieldQueue.has()).toBe(false);
			} finally {
				monitor.finish();
				releaseAuto.resolve();
				merge.release();
				if (compacting) await withTimeout(compacting, 5_000, "Idle compaction did not settle");
			}
		}, 20_000);
	}

	test("monitor progress survives a single pre-acceptance reclaim failure", async () => {
		const command = "echo transient-progress";
		const { mock, session, transcript } = await createCompactionFixture({ persisted: true });
		const monitor = mockMonitorProcesses([command]);
		await startMonitor(session, command, true);
		const emit = await monitor.stdout(command);
		const payload = "monitor-payload-transient-progress";
		const debounce = holdMonitorDebounce(() => emit(`${payload}\n`));
		const reclaim = vi.spyOn(sessionClaimSetOf(transcript), "reclaimCurrent").mockImplementationOnce(async () => {
			throw new Error("synthetic refusal");
		});
		try {
			debounce.fire();
			await session.yieldQueue.flush("idle");
			await session.waitForIdle();
			expect(reclaim).toHaveBeenCalled();
			expect(mock.calls).toHaveLength(1);
			expectSingleDelivery(session, mock.calls[0]?.context.messages, [payload]);
		} finally {
			debounce.clear();
			monitor.finish(0);
		}
	}, 15000);

	test("cancel a progress line debounced across compaction while reclaim is pending", async () => {
		const command = "echo delayed-progress";
		const { mock, session, manager, transcript, autoEntered, releaseAuto } = await createCompactionFixture({
			persisted: true,
		});
		const monitor = mockMonitorProcesses([command]);
		const settle = observeMonitorSends(session);
		const id = await startMonitor(session, command, true);
		const emit = await monitor.stdout(command);
		const compacting = session.runIdleCompaction();
		await reachCompaction(compacting, autoEntered.promise);
		const debounce = holdMonitorDebounce(() => emit("delayed-progress-marker\n"));
		releaseAuto.resolve();
		await compacting;
		const admission = holdIdleAdmission(transcript);
		try {
			debounce.fire();
			await withTimeout(admission.entered, 5000, "Progress did not reach admission");
			expect(manager.cancel(id, { ownerId: session.getAgentId() })).toBe(true);
		} finally {
			debounce.clear();
			admission.release();
			monitor.finish(0);
		}
		await settle();
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
		expect(deliveryEntries(session)).toEqual([]);
	}, 15000);

	for (const outcome of ["accept", "Stop", "navigate"] as const) {
		test(`monitor exits during merge, then waits for persisted admission: ${outcome}`, async () => {
			const command = "echo exit-before-idle-admission";
			const payload = "monitor-payload-exit-before-idle-admission";
			const { mock, session, manager, transcript, autoEntered, releaseAuto } = await createCompactionFixture({
				persisted: true,
			});
			const monitor = mockMonitorProcesses([command]);
			const merge = holdMergeWindow();
			const settleMonitorSends = observeMonitorSends(session);
			let compacting: Promise<void> | undefined;
			let releaseAdmission: (() => void) | undefined;
			try {
				const id = await startMonitor(session, command, true);
				const emit = await monitor.stdout(command);
				const queued = observeEnqueues(session, new Set([id]));
				compacting = session.runIdleCompaction();
				await reachCompaction(compacting, autoEntered.promise);
				emit(`${payload}\n`);
				await withTimeout(queued, 5_000, "Persistent progress did not reach the compaction queue");
				releaseAuto.resolve();
				await withTimeout(compacting, 5_000, "Idle compaction did not settle");
				await withTimeout(merge.entered, 5_000, "Compaction did not schedule the merge window");
				expect(session.yieldQueue.has()).toBe(true);
				expect(session.hasPromptAdmission).toBe(false);

				const admission = holdIdleAdmission(transcript);
				releaseAdmission = admission.release;
				monitor.finish(0);
				await withTimeout(manager.waitForAll(), 5_000, "Monitor did not exit inside the held merge window");
				expect(manager.getJob(id)?.status).toBe("completed");
				merge.release();
				await withTimeout(admission.entered, 5_000, "Exit wake did not reach persisted turn admission");
				expect(transcript.isPersisted()).toBe(true);
				expect(mock.calls).toHaveLength(0);
				expect(deliveryEntries(session)).toEqual([]);

				if (outcome === "Stop") {
					await withTimeout(session.abort({ cause: "user_interrupt" }), 5_000, "Stop waited for the held reclaim");
				} else if (outcome === "navigate") {
					const target = transcript.getBranch().find(entry => entry.type === "message")?.id;
					if (!target) throw new Error("Expected an earlier tree destination");
					const result = await withTimeout(
						session.navigateTree(target, { includeTarget: true }),
						5_000,
						"Tree navigation waited for the held reclaim",
					);
					expect(result.cancelled).toBe(false);
					expect(transcript.getLeafId()).toBe(target);
				}
				admission.release();
				// A direct monitor prompt waiting on reclaim is not yet tracked by waitForIdle().
				await withTimeout(settleMonitorSends(), 5_000, "Monitor ingress did not settle after reclaim");
				await withTimeout(session.waitForIdle(), 5_000, "Exit wake did not settle after reclaim");
				expect(mock.calls).toHaveLength(outcome === "accept" ? 1 : 0);
				if (outcome === "accept") {
					expectSingleMonitorExit(session, mock.calls[0]?.context.messages, id, payload);
				} else {
					expect(deliveryEntries(session)).toEqual([]);
					expect(JSON.stringify(transcript.getEntries())).not.toContain(payload);
				}
				expect(session.yieldQueue.has()).toBe(false);
			} finally {
				monitor.finish(0);
				releaseAuto.resolve();
				merge.release();
				releaseAdmission?.();
				if (compacting) await withTimeout(compacting, 5_000, "Idle compaction did not settle");
			}
		}, 20_000);
	}

	for (const [fresh, flushDebounce] of [
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	] as const) {
		test(`persistent monitor ${fresh ? "new-branch" : "old-branch"} output on exit ${flushDebounce ? "after" : "before"} debounce`, async () => {
			const { mock, session, manager, transcript, autoEntered, releaseAuto } = await createCompactionFixture();
			const command = "echo monitor-debounce-destination";
			const oldPayload = "monitor-payload-old-branch";
			const newPayload = "monitor-payload-new-branch";
			const monitor = mockMonitorProcesses([command]);
			const merge = holdMergeWindow();
			const settleMonitorSends = observeMonitorSends(session);
			let compacting: Promise<void> | undefined;
			let clearDebounce: (() => void) | undefined;
			try {
				const id = await startMonitor(session, command, true);
				const emit = await monitor.stdout(command);
				// In the stale-only scenario the first line stays in the debounce slot across the leaf change.
				const oldDebounce = fresh ? undefined : holdMonitorDebounce(() => emit(`${oldPayload}\n`));
				clearDebounce = oldDebounce?.clear;
				if (fresh) {
					// Leave a previously sent line in branch A's merge queue before receiving a line in branch B.
					const queued = observeEnqueues(session, new Set([id]));
					compacting = session.runIdleCompaction();
					await reachCompaction(compacting, autoEntered.promise);
					emit(`${oldPayload}\n`);
					await withTimeout(queued, 5_000, "Old branch progress did not reach the compaction queue");
					releaseAuto.resolve();
					await withTimeout(compacting, 5_000, "Idle compaction did not settle");
					await withTimeout(merge.entered, 5_000, "Compaction did not schedule the merge window");
					expect(session.yieldQueue.has()).toBe(true);
				}
				const target = transcript.getBranch().find(entry => entry.type === "message")?.id;
				if (!target || target === transcript.getLeafId()) throw new Error("Expected a different tree destination");
				const result = await withTimeout(
					session.navigateTree(target, { includeTarget: true }),
					5_000,
					"Tree navigation did not settle",
				);
				expect(result.cancelled).toBe(false);
				expect(transcript.getLeafId()).toBe(target);
				expect(mock.calls).toHaveLength(0);
				const debounce = oldDebounce ?? holdMonitorDebounce(() => emit(`${newPayload}\n`));
				clearDebounce = debounce.clear;
				if (flushDebounce) {
					debounce.fire();
					merge.release();
					await withTimeout(settleMonitorSends(), 5_000, "Debounced progress did not settle");
					await withTimeout(session.waitForIdle(), 5_000, "Debounced progress wake did not settle");
					expect(mock.calls).toHaveLength(fresh ? 1 : 0);
					if (fresh) expectSingleDelivery(session, mock.calls[0]?.context.messages, [newPayload]);
				}

				monitor.finish(0);
				await withTimeout(manager.waitForAll(), 5_000, "Persistent monitor did not exit");
				expect(manager.getJob(id)?.status).toBe("completed");
				merge.release();
				await withTimeout(settleMonitorSends(), 5_000, "Monitor ingress did not settle");
				await withTimeout(session.waitForIdle(), 5_000, "Monitor wake did not settle");
				const history = JSON.stringify(transcript.getEntries());
				expect(history).not.toContain(oldPayload);
				expect(mock.calls).toHaveLength(fresh ? 1 : 0);
				if (fresh) {
					if (!flushDebounce) expectSingleMonitorExit(session, mock.calls[0]?.context.messages, id, newPayload);
					expect(history.split(newPayload)).toHaveLength(2);
					expect(JSON.stringify(mock.calls[0]?.context.messages)).not.toContain(oldPayload);
					const newEntry = deliveryEntries(session).find(entry =>
						JSON.stringify(entry.content).includes(newPayload),
					);
					expect(newEntry?.details).toMatchObject({ taskId: id, coalescedCount: 0 });
				}
				expect(deliveryEntries(session).filter(entry => entry.customType === "async-result")).toEqual([]);
				expect(session.yieldQueue.has()).toBe(false);
			} finally {
				monitor.finish(0);
				clearDebounce?.();
				releaseAuto.resolve();
				merge.release();
				if (compacting) await withTimeout(compacting, 5_000, "Idle compaction did not settle");
			}
		}, 20_000);
	}

	for (const stop of [false, true]) {
		test(`persistent-session admission after compaction: ${stop ? "Stop" : "accept"}`, async () => {
			const { mock, session, manager, transcript, autoEntered, releaseAuto } = await createCompactionFixture({
				persisted: true,
			});
			const finish = Promise.withResolvers<string>();
			const payload = "ordinary-completion-before-admission";
			let releaseAdmission: (() => void) | undefined;
			let compacting: Promise<void> | undefined;
			let stopping: Promise<void> | undefined;
			try {
				const id = manager.register("bash", "persistent admission fixture", () => finish.promise, {
					ownerId: session.getAgentId(),
				});
				const queued = observeEnqueues(session, new Set([id]));
				compacting = session.runIdleCompaction();
				await reachCompaction(compacting, autoEntered.promise);
				finish.resolve(payload);
				await withTimeout(queued, 5_000, "Persistent-session job did not reach the yield queue");
				// Delay only the actual turn-ownership check, after the idle batch left the queue.
				const admission = holdIdleAdmission(transcript);
				releaseAdmission = admission.release;
				releaseAuto.resolve();
				await withTimeout(compacting, 5_000, "Idle compaction did not settle");
				await withTimeout(admission.entered, 5_000, "Idle batch did not reach turn admission");
				expect(transcript.isPersisted()).toBe(true);
				expect(session.yieldQueue.has("async-result")).toBe(false);
				expect(mock.calls).toHaveLength(0);
				if (stop) stopping = session.abort({ cause: "user_interrupt" });
			} finally {
				finish.resolve(payload);
				releaseAuto.resolve();
				releaseAdmission?.();
				await withTimeout(Promise.all([compacting, stopping]), 5_000, "Admission fixture did not settle");
			}
			await withTimeout(session.waitForIdle(), 5_000, "Admission did not settle");
			expect(mock.calls).toHaveLength(stop ? 0 : 1);
			if (stop) expect(deliveryEntries(session)).toEqual([]);
			else expectSingleDelivery(session, mock.calls[0]?.context.messages, [payload]);
		}, 20_000);
	}

	for (const [persistent, scope] of [
		[false, "turn"],
		[false, "owned"],
		[true, "turn"],
		[true, "owned"],
	] as const) {
		test(`${persistent ? "persistent exit handoff" : "one-shot monitor"} after terminal abort with scope ${scope}`, async () => {
			const command = "echo owned-monitor";
			const payload = "monitor-payload-owned";
			const { mock, session, manager, autoEntered, releaseAuto } = await createCompactionFixture({
				responses: ownedMonitorResponses(command, persistent),
			});
			const monitor = mockMonitorProcesses([command]);
			let compacting: Promise<void> | undefined;
			try {
				const { id, generation, endpoint, origin } = await startMonitorBehindTerminalFence(session, manager, scope);
				const emit = await monitor.stdout(command);
				const callsBeforeWake = mock.calls.length;
				expect(callsBeforeWake).toBe(2);
				const queued = observeEnqueues(session, new Set([id]));
				session.settings.override("compaction.enabled", true);
				compacting = session.runIdleCompaction();
				await reachCompaction(compacting, autoEntered.promise);
				emit(`${payload}\n`);
				await withTimeout(queued, 5_000, "Monitor line did not reach the yield queue");
				if (persistent) expect(manager.getJob(id)?.status).toBe("running");
				monitor.finish(persistent ? 0 : undefined);
				await withTimeout(manager.waitForAll(), 5_000, "Monitor did not unwind");
				expect(manager.getJob(id)?.status).toBe(persistent ? "completed" : "cancelled");
				if (!persistent) expect(lookupOwnedRegistration(id, generation, endpoint)).toBe(origin);
				expect(mock.calls).toHaveLength(callsBeforeWake);
				releaseAuto.resolve();
				await withTimeout(compacting, 5_000, "Idle compaction did not settle");
				await withTimeout(session.waitForIdle(), 5_000, "Owned monitor delivery did not settle");
				expect(mock.calls).toHaveLength(callsBeforeWake + (scope === "turn" ? 1 : 0));
				if (scope === "turn") {
					const context = mock.calls[callsBeforeWake]?.context.messages;
					if (persistent) expectSingleMonitorExit(session, context, id, payload);
					else expectSingleDelivery(session, context, [payload]);
					expect(session.getTerminalTurnEpoch()).toBeGreaterThan(origin.promptAttemptEpoch);
				} else {
					expect(deliveryEntries(session)).toEqual([]);
				}
				expect(lookupOwnedRegistration(id, generation, endpoint)).toBeUndefined();
			} finally {
				monitor.finish();
				releaseAuto.resolve();
				if (compacting) await withTimeout(compacting, 5_000, "Idle compaction did not settle");
			}
		}, 20_000);
	}

	for (const outcome of ["cancel", "exit"] as const) {
		test(`persistent monitor ${outcome} while a drained line waits for SDK turn admission`, async () => {
			const command = "echo admission-monitor";
			const payload = "monitor-payload-before-reclaim";
			const { mock, session, manager, transcript, autoEntered, releaseAuto } = await createCompactionFixture({
				persisted: true,
				responses: outcome === "exit" ? ownedMonitorResponses(command, true) : undefined,
			});
			const monitor = mockMonitorProcesses([command]);
			let compacting: Promise<void> | undefined;
			let releaseAdmission: (() => void) | undefined;
			try {
				// Cancellation must also purge an ordinary line, with no terminal ownership check to drop it later.
				const owned =
					outcome === "exit" ? await startMonitorBehindTerminalFence(session, manager, "turn") : undefined;
				const id = owned?.id ?? (await startMonitor(session, command, true));
				const emit = await monitor.stdout(command);
				const callsBeforeWake = mock.calls.length;
				expect(callsBeforeWake).toBe(outcome === "exit" ? 2 : 0);
				const queued = observeEnqueues(session, new Set([id]));
				session.settings.override("compaction.enabled", true);
				compacting = session.runIdleCompaction();
				await reachCompaction(compacting, autoEntered.promise);
				emit(`${payload}\n`);
				await withTimeout(queued, 5_000, "Monitor line did not reach the yield queue");
				const admission = holdIdleAdmission(transcript);
				releaseAdmission = admission.release;
				releaseAuto.resolve();
				await withTimeout(compacting, 5_000, "Idle compaction did not settle");
				await withTimeout(admission.entered, 5_000, "Monitor line did not reach persisted turn admission");
				expect(transcript.isPersisted()).toBe(true);
				expect(session.yieldQueue.has()).toBe(false);
				expect(mock.calls).toHaveLength(callsBeforeWake);
				expect(deliveryEntries(session)).toEqual([]);
				expect(manager.getJob(id)?.status).toBe("running");
				if (outcome === "cancel") expect(manager.cancel(id, { ownerId: session.getAgentId() })).toBe(true);
				monitor.finish(0);
				await withTimeout(manager.waitForAll(), 5_000, "Persistent monitor did not settle during admission");
				expect(manager.getJob(id)?.status).toBe(outcome === "exit" ? "completed" : "cancelled");
				const started = Promise.withResolvers<void>();
				const unsubscribe = session.subscribe(event => {
					if (event.type === "agent_start") started.resolve();
				});
				try {
					admission.release();
					if (outcome === "exit") await withTimeout(started.promise, 5_000, "Exit turn did not start");
				} finally {
					unsubscribe();
				}
				await withTimeout(session.waitForIdle(), 5_000, "Post-admission delivery did not settle");
				expect(mock.calls).toHaveLength(callsBeforeWake + (outcome === "exit" ? 1 : 0));
				if (owned) {
					expectSingleMonitorExit(session, mock.calls[callsBeforeWake]?.context.messages, id, payload);
					expect(session.getTerminalTurnEpoch()).toBeGreaterThan(owned.origin.promptAttemptEpoch);
					expect(lookupOwnedRegistration(id, owned.generation, owned.endpoint)).toBeUndefined();
				} else {
					expect(deliveryEntries(session)).toEqual([]);
				}
				expect(session.yieldQueue.has()).toBe(false);
			} finally {
				monitor.finish(0);
				releaseAuto.resolve();
				releaseAdmission?.();
				if (compacting) await withTimeout(compacting, 5_000, "Idle compaction did not settle");
			}
		}, 20_000);
	}

	test("persistent monitor exit does not restore its original from a manual compaction snapshot", async () => {
		const command = "echo snapshot-monitor";
		const payload = "monitor-payload-before-compact-abort";
		const streamEntered = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		const { mock, session, manager, manualEntered, releaseManual } = await createCompactionFixture({
			responses: [
				async () => {
					streamEntered.resolve();
					await releaseStream.promise;
					return { content: ["interrupted stream"] };
				},
			],
		});
		const monitor = mockMonitorProcesses([command]);
		const queued = Promise.withResolvers<void>();
		const followUp = session.agent.followUp.bind(session.agent);
		vi.spyOn(session.agent, "followUp").mockImplementation((message, options) => {
			followUp(message, options);
			if (
				message.role === "custom" &&
				message.customType === "task-notification" &&
				typeof message.content === "string" &&
				message.content.includes(payload)
			) {
				queued.resolve();
			}
		});
		const abortEntered = Promise.withResolvers<void>();
		const releaseAbort = Promise.withResolvers<void>();
		const abort = session.abort.bind(session);
		vi.spyOn(session, "abort").mockImplementation(async options => {
			if (options?.cause !== "compaction") return abort(options);
			// The real compact call has already snapshotted the live follow-up queue here.
			abortEntered.resolve();
			await releaseAbort.promise;
			const aborting = abort(options);
			releaseStream.resolve();
			await aborting;
		});
		let compacting: Promise<unknown> | undefined;
		let running: Promise<unknown> | undefined;
		try {
			const id = await startMonitor(session, command, true);
			const emit = await monitor.stdout(command);
			running = session.prompt("hold the SDK stream");
			void running.catch(() => {});
			await withTimeout(streamEntered.promise, 5_000, "SDK model did not start streaming");
			emit(`${payload}\n`);
			await withTimeout(queued.promise, 5_000, "Persistent line did not reach the live follow-up queue");
			expect(JSON.stringify(session.agent.snapshotFollowUp())).toContain(payload);
			expect(deliveryEntries(session)).toEqual([]);

			compacting = session.compact("compact while the monitor line is queued");
			void compacting.catch(() => {});
			await withTimeout(abortEntered.promise, 5_000, "Manual compaction did not reach its internal abort");
			expect(session.sessionLifecycle.transitioning).toBe(true);
			expect(manager.getJob(id)?.status).toBe("running");
			monitor.finish(0);
			await withTimeout(manager.waitForAll(), 5_000, "Monitor did not exit while the snapshot was held");
			expect(manager.getJob(id)?.status).toBe("completed");
			expect(mock.calls).toHaveLength(1);
			releaseAbort.resolve();
			await reachCompaction(compacting, manualEntered.promise);
			releaseManual.resolve();
			await withTimeout(Promise.all([compacting, running]), 5_000, "Manual compaction did not finish its abort");
			await withTimeout(session.waitForIdle(), 5_000, "Post-compact delivery did not settle");
			const context = mock.calls.slice(1).flatMap(call => call.context.messages);
			expectSingleMonitorExit(session, context, id, payload);
			expect(session.yieldQueue.has()).toBe(false);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		} finally {
			monitor.finish(0);
			releaseAbort.resolve();
			releaseStream.resolve();
			releaseManual.resolve();
			await withTimeout(Promise.all([compacting, running]), 5_000, "Manual compaction fixture did not settle");
		}
	}, 20_000);

	for (const storage of ["secured", "unavailable", "refused"] as const) {
		test(`ordinary unowned large completion queues and wakes with ${storage} storage`, async () => {
			const mock = await createSession();
			if (!created || !sessionManager) throw new Error("expected SDK fixture");
			const originalPublication = sessionManager.captureArtifactPublication();
			const publish = vi.fn((content: string, toolType: string) => {
				if (storage === "unavailable") return Promise.resolve(undefined);
				if (storage === "refused") return Promise.reject(new Error("private refusal"));
				return originalPublication(content, toolType);
			});
			vi.spyOn(sessionManager, "captureArtifactPublication").mockImplementation(() => publish);
			const manager = AsyncJobManager.instance();
			if (!manager) throw new Error("expected SDK async manager");
			const output = "ordinary large completion\n".repeat(1_000);
			const callsBeforeWake = mock.calls.length;
			const finish = Promise.withResolvers<string>();
			const id = manager.register("bash", "ordinary completion", () => finish.promise);
			const queued = observeEnqueues(created.session, new Set([id]));
			finish.resolve(output);
			await withTimeout(queued, 5_000, "Ordinary completion did not reach the yield queue");
			await created.session.yieldQueue.flush("idle");
			expect(mock.calls.length).toBe(callsBeforeWake + 1);
			expect(publish).toHaveBeenCalledWith(output, "async");
			const wakeMessages = JSON.stringify(mock.calls[mock.calls.length - 1]?.context.messages);
			expect(wakeMessages).toContain("ordinary large completion");
			if (storage === "secured") {
				const artifactId = wakeMessages.match(/artifact:\/\/([^\s"\\]+)/)?.[1];
				if (!artifactId) throw new Error("expected secured completion receipt");
				const artifactPath = await sessionManager.getArtifactPath(artifactId);
				if (!artifactPath) throw new Error("expected secured completion path");
				expect(await Bun.file(artifactPath).text()).toBe(output);
			} else {
				expect(wakeMessages).toContain("storage unavailable");
				expect(wakeMessages).not.toContain("artifact://");
				expect(wakeMessages).not.toContain("private refusal");
			}
		});
	}

	test.each([
		"inline",
		"refused",
	] as const)("creates, folds, wakes, and releases through SDK and ACP with %s storage", async storage => {
		const mock = await createSession();
		if (!created || !sessionManager) throw new Error("expected SDK fixture");
		const output = storage === "inline" ? "folded output\n" : "folded output\n".repeat(1_000);
		const originalPublication = sessionManager.captureArtifactPublication();
		const publish = vi.fn((content: string, toolType: string) => {
			if (storage === "refused") return Promise.reject(new Error("private folded refusal"));
			return originalPublication(content, toolType);
		});
		vi.spyOn(sessionManager, "captureArtifactPublication").mockImplementation(() => publish);

		const exit = Promise.withResolvers<{ exitCode: number | null; signal: string | null }>();
		const released = Promise.withResolvers<void>();
		let releaseCalls = 0;
		const terminal: ClientBridgeTerminalHandle = {
			terminalId: "sdk-acp-fold-terminal",
			currentOutput: async () => ({ output, truncated: false }),
			waitForExit: () => exit.promise,
			kill: async () => {
				exit.resolve({ exitCode: null, signal: "SIGTERM" });
			},
			release: async () => {
				releaseCalls += 1;
				released.resolve();
			},
		};
		const connection = {
			createTerminal: async () => ({
				id: terminal.terminalId,
				currentOutput: terminal.currentOutput,
				waitForExit: terminal.waitForExit,
				kill: terminal.kill,
				release: terminal.release,
			}),
		} as unknown as AcpClientPeer;
		const bridge = createAcpClientBridge(connection, created.session.sessionId, {
			terminal: true,
		} as ClientCapabilities);
		created.session.setClientBridge(bridge);

		const bash = created.session.getToolForExecution("bash");
		if (!bash) throw new Error("expected SDK bash tool");
		const foldReady = Promise.withResolvers<void>();
		const register = created.session.registerForegroundFoldParticipant.bind(created.session);
		vi.spyOn(created.session, "registerForegroundFoldParticipant").mockImplementation(adapter => {
			const unregister = register(adapter);
			foldReady.resolve();
			return unregister;
		});
		const run = bash.execute("sdk-fold-call", { command: "echo folded-output" }, undefined, () => {});
		await withTimeout(foldReady.promise, 5_000, "Foreground bash did not register its fold participant");
		expect(created.session.hasForegroundBashBackgroundRequestHandler()).toBe(true);

		expect(await created.session.requestForegroundBashBackground()).toBe(true);
		const foreground = await run;
		expect(foreground.details?.async?.state).toBe("running");
		const jobId = foreground.details?.async?.jobId;
		if (!jobId) throw new Error("expected folded SDK job id");
		const callsBeforeWake = mock.calls.length;
		const queued = observeEnqueues(created.session, new Set([jobId]));

		exit.resolve({ exitCode: 0, signal: null });
		await withTimeout(released.promise, 5_000, "Folded ACP terminal was not released");
		await withTimeout(queued, 5_000, "Folded completion did not reach the yield queue");
		await created.session.yieldQueue.flush("idle");
		// Flushing the receipt through the public queue drives the normal model wake.
		expect(mock.calls.length).toBeGreaterThan(callsBeforeWake);
		expect(mock.calls.length).toBe(callsBeforeWake + 1);
		expect(releaseCalls).toBe(1);
		const wakeMessages = JSON.stringify(mock.calls[mock.calls.length - 1]?.context.messages);
		expect(wakeMessages).toContain("folded output");
		expect(wakeMessages).toContain("folded client-terminal wait");
		if (storage === "refused") {
			expect(publish).toHaveBeenCalledWith(expect.stringContaining("folded output"), "async");
			expect(wakeMessages).toContain("storage unavailable");
			expect(wakeMessages).not.toContain("artifact://");
			expect(wakeMessages).not.toContain("private folded refusal");
		} else {
			expect(publish).not.toHaveBeenCalled();
		}
		await created.session.yieldQueue.flush("idle");
		expect(mock.calls.length).toBe(callsBeforeWake + 1);
		expect(releaseCalls).toBe(1);
	});
});
