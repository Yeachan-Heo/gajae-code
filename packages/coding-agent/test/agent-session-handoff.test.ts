import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import type { AssistantMessage, ProviderSessionState, ToolCall } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai/models";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { createAppendOnlyContextManager } from "@gajae-code/coding-agent/append-only-mode";
import { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { ExtensionRunner, loadExtensions } from "@gajae-code/coding-agent/extensibility/extensions";
import * as internalUrls from "@gajae-code/coding-agent/internal-urls";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { ArtifactManager } from "@gajae-code/coding-agent/session/artifacts";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import * as activeStateModule from "@gajae-code/coding-agent/skill-state/active-state";
import { hookFetch, TempDir } from "@gajae-code/utils";
import { MCPManager } from "../src/runtime-mcp/manager";
import { attachExactMcpControls } from "../src/runtime-mcp/redaction";
import { makeAssistantMessage } from "./session-manager/helpers";

describe("AgentSession handoff", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let events: AgentSessionEvent[];
	let asyncManager: AsyncJobManager | undefined;

	async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await Bun.sleep(10);
		}
		throw new Error("Timed out waiting for handoff maintenance observation");
	}

	async function waitForAbort(signal: AbortSignal): Promise<void> {
		if (signal.aborted) return;
		const aborted = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
	}

	async function interceptMcpRetirement(beforeCommit: () => Promise<void>): Promise<void> {
		const cwd = session.sessionManager.getCwd();
		const manager = new MCPManager(cwd, null, { toolsOnly: true });
		await session.replaceOwnedMcpManager(manager);
		attachExactMcpControls(session, {
			grantSource: "root-interactive-exact-config",
			configPath: path.join(cwd, "mcp.json"),
		});
		const reset = manager.prepareExactServerControlReset.bind(manager);
		vi.spyOn(manager, "prepareExactServerControlReset").mockImplementationOnce(async () => {
			const prepared = await reset();
			return {
				...prepared,
				commit: async () => {
					await beforeCommit();
					await prepared.commit();
				},
			};
		});
	}

	async function useInMemoryHandoffSession(): Promise<void> {
		await session.dispose();
		sessionManager = SessionManager.inMemory(tempDir.path());
		seedHandoffSession();
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-handoff-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		seedHandoffSession();
	});

	function seedHandoffSession() {
		events = [];

		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected built-in anthropic model to exist");
		}

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			appendOnlyContext: createAppendOnlyContextManager(model.provider),
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
			}),
			modelRegistry,
			agentId: "owner",
		});

		session.subscribe(event => {
			events.push(event);
		});

		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});
	}

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		if (asyncManager) await asyncManager.dispose({ timeoutMs: 100 });
		AsyncJobManager.setInstance(undefined);
		authStorage.close();
		try {
			await tempDir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

	it("prepares contribution artifacts without switching the active session", async () => {
		const beforeSessionFile = session.sessionFile;
		const beforeSessionId = session.sessionId;
		const result = await session.prepareContributionPrep({ artifactRoot: path.join(tempDir.path(), "prep") });

		expect(result.manifestPath).toEndWith("manifest.json");
		expect(session.sessionFile).toBe(beforeSessionFile);
		expect(session.sessionId).toBe(beforeSessionId);
		expect(
			sessionManager.getEntries().filter(entry => entry.type === "custom_message" && entry.customType === "handoff"),
		).toHaveLength(0);
	});

	it("persists active model when starting a new session", async () => {
		const created = await session.newSession();
		expect(created).toBe(true);
		expect(sessionManager.buildSessionContext().models.default).toBe("anthropic/claude-sonnet-4-5");
	});

	it("awaits UI identity listeners after starting a new session", async () => {
		const previousSessionId = session.sessionId;
		const listenerStarted = Promise.withResolvers<string>();
		const releaseListener = Promise.withResolvers<void>();
		const unsubscribe = session.subscribeSessionIdentityChanges(async () => {
			listenerStarted.resolve(session.sessionId);
			await releaseListener.promise;
		});
		const transition = session.newSession();
		try {
			const observedSessionId = await listenerStarted.promise;
			expect(observedSessionId).not.toBe(previousSessionId);
			let transitionSettled = false;
			void transition.then(() => {
				transitionSettled = true;
			});
			await Promise.resolve();
			expect(transitionSettled).toBe(false);

			releaseListener.resolve();
			await expect(transition).resolves.toBe(true);
			expect(transitionSettled).toBe(true);
		} finally {
			releaseListener.resolve();
			unsubscribe();
			await transition.catch(() => {});
		}
	});

	it("notifies after a new-session identity commit even when initialization rejects", async () => {
		const previousSessionId = session.sessionId;
		const observedSessionIds: string[] = [];
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observedSessionIds.push(session.sessionId);
		});
		vi.spyOn(sessionManager, "appendThinkingLevelChange").mockImplementationOnce(() => {
			throw new Error("new session initialization boom");
		});

		await expect(session.newSession()).rejects.toThrow("new session initialization boom");
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(observedSessionIds).toEqual([session.sessionId]);
		unsubscribe();
	});

	it("does not notify when a new session fails before identity commit", async () => {
		const previousSessionId = session.sessionId;
		const observedSessionIds: string[] = [];
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observedSessionIds.push(session.sessionId);
		});
		vi.spyOn(internalUrls, "initializeLocalRoot").mockRejectedValueOnce(new Error("new session readiness boom"));

		await expect(session.newSession()).rejects.toThrow("new session readiness boom");
		expect(session.sessionId).toBe(previousSessionId);
		expect(observedSessionIds).toEqual([]);
		unsubscribe();
	});

	it("notifies UI identity listeners after a successful handoff", async () => {
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nContinue from here");
		const previousSessionId = session.sessionId;
		const observedSessionIds: string[] = [];
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observedSessionIds.push(session.sessionId);
		});

		const result = await session.handoff();
		expect(result?.document).toBe("## Goal\nContinue from here");
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(observedSessionIds).toEqual([session.sessionId]);
		unsubscribe();
	});

	it.each([
		["handoff", undefined],
		["branch", undefined],
		["handoff", "runtime"],
		["branch", "runtime"],
		["handoff", "config"],
		["branch", "config"],
		["handoff", "fallback"],
		["branch", "fallback"],
	] as const)("keeps credential routing in production %s maintenance (override=%s)", async (kind, override) => {
		const bundled = getBundledModel("openai", "gpt-4o");
		if (!bundled) throw new Error("Expected bundled OpenAI model");
		const model = { ...bundled, api: "openai-completions" as const, baseUrl: "https://maintenance-proxy.example/v1" };
		session.agent.setModel(model);
		authStorage.set("openai", {
			type: "oauth",
			access: "fixture-oauth",
			refresh: "fixture-refresh",
			expires: Date.now() + 3600000,
		});
		expect(await modelRegistry.getApiKey(model, session.credentialSessionId)).toBe("fixture-oauth");
		if (override === "runtime") authStorage.setRuntimeApiKey("openai", "fixture-proxy-key");
		if (override === "config") modelRegistry.registerProvider("openai", { apiKey: "fixture-proxy-key" });
		if (override === "fallback") {
			authStorage.set("openai", {
				type: "oauth",
				access: "expired-fixture",
				refresh: "fixture-refresh",
				expires: 1,
			});
			authStorage.setFallbackResolver(
				provider => (provider === "openai" ? "fixture-proxy-key" : undefined),
				modelRegistry.getAuthStorageOwner(),
			);
		}
		const requests: { url: string; authorization: string | null }[] = [];
		using _hook = hookFetch(async (input, init) => {
			const request = input instanceof Request ? input : new Request(String(input), init);
			requests.push({ url: request.url, authorization: request.headers.get("authorization") });
			const chunk = {
				id: "fixture",
				object: "chat.completion.chunk",
				created: 1,
				model: model.id,
				choices: [{ index: 0, delta: { role: "assistant", content: "maintenance summary" }, finish_reason: null }],
			};
			const done = { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(done)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		});
		if (kind === "handoff") {
			const result = await session.handoff();
			expect(result?.document).toBe("maintenance summary");
		} else {
			const target = sessionManager.getBranch().find(entry => entry.type === "message");
			if (!target) throw new Error("Expected seeded branch");
			const result = await session.navigateTree(target.id, { summarize: true });
			expect(result.summaryEntry?.summary).toContain("maintenance summary");
		}
		expect(requests).toEqual([
			{
				url: `${override ? model.baseUrl : "https://api.openai.com/v1"}/chat/completions`,
				authorization: `Bearer ${override ? "fixture-proxy-key" : "fixture-oauth"}`,
			},
		]);
	});

	it("notifies after a committed session switch even when transition cleanup rejects", async () => {
		const previousSessionFile = sessionManager.getSessionFile();
		if (!previousSessionFile) throw new Error("Expected the current session file to exist");
		const nextSessionFile = path.join(tempDir.path(), "resume-target.jsonl");
		await fs.copyFile(previousSessionFile, nextSessionFile);
		attachExactMcpControls(session, {
			grantSource: "root-interactive-exact-config",
			configPath: path.join(tempDir.path(), "mcp.json"),
		});
		const observed: Array<{ sessionFile: string | undefined; hasExactMcpControls: boolean }> = [];
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observed.push({
				sessionFile: session.sessionFile,
				hasExactMcpControls: session.hasExactMcpControls,
			});
		});
		const unregisterCleanup = session.registerToolSessionTransitionCleanup(() => {
			throw new Error("switch cleanup boom");
		});

		try {
			await expect(session.switchSession(nextSessionFile)).rejects.toThrow("Tool session transition cleanup failed");
			expect(session.sessionFile).toBe(nextSessionFile);
			expect(session.hasExactMcpControls).toBe(false);
			expect(observed).toEqual([{ sessionFile: nextSessionFile, hasExactMcpControls: false }]);
		} finally {
			unregisterCleanup();
			unsubscribe();
		}
	});

	it("notifies after a committed branch even when transition cleanup rejects", async () => {
		const previousSessionId = session.sessionId;
		const userEntry = sessionManager
			.getEntries()
			.find(entry => entry.type === "message" && entry.message.role === "user");
		if (!userEntry) throw new Error("Expected a user entry to branch from");
		const observedSessionIds: string[] = [];
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observedSessionIds.push(session.sessionId);
		});
		const unregisterCleanup = session.registerToolSessionTransitionCleanup(() => {
			throw new Error("branch cleanup boom");
		});

		try {
			await expect(session.branch(userEntry.id)).rejects.toThrow("Tool session transition cleanup failed");
			expect(session.sessionId).not.toBe(previousSessionId);
			expect(observedSessionIds).toEqual([session.sessionId]);
		} finally {
			unregisterCleanup();
			unsubscribe();
		}
	});

	it("refreshes identity projections after command setup changes cwd, including setup failure", async () => {
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const projectAfterSetup = path.join(tempDir.path(), "after-setup");
		const projectAfterFailedSetup = path.join(tempDir.path(), "after-failed-setup");
		await fs.mkdir(projectAfterSetup);
		await fs.mkdir(projectAfterFailedSetup);

		const observedCwds: string[] = [];
		let commandCalls = 0;
		let failedSetupObservedCwd: string | undefined;
		let commandError: string | undefined;
		session = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				appendOnlyContext: createAppendOnlyContextManager(model.provider),
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": true, "compaction.autoContinue": false }),
			modelRegistry,
			customCommands: [
				{
					path: "identity-setup-test",
					resolvedPath: "identity-setup-test",
					source: "project",
					command: {
						name: "setup-project",
						description: "Move the successor to a project during setup",
						async execute(args, context) {
							commandCalls++;
							const failSetup = args[0] === "fail";
							try {
								await context.newSession({
									setup: async manager => {
										await manager.moveTo(failSetup ? projectAfterFailedSetup : projectAfterSetup);
										if (failSetup) throw new Error("setup failure");
									},
								});
							} catch (error) {
								failedSetupObservedCwd = observedCwds.at(-1);
								commandError = error instanceof Error ? error.message : String(error);
							}
						},
					},
				},
			],
		});
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observedCwds.push(sessionManager.getCwd());
		});

		const initialCwd = sessionManager.getCwd();
		expect(session.customCommands.map(command => command.command.name)).toContain("setup-project");
		await session.prompt("/setup-project");
		expect(commandCalls).toBe(1);
		expect(commandError).toBeUndefined();
		expect(observedCwds).toEqual([initialCwd, projectAfterSetup]);

		await session.prompt("/setup-project fail");
		expect(commandCalls).toBe(2);
		expect(observedCwds).toEqual([initialCwd, projectAfterSetup, projectAfterSetup, projectAfterFailedSetup]);
		expect(commandError).toBe("setup failure");
		expect(failedSetupObservedCwd).toBe(projectAfterFailedSetup);
		unsubscribe();
	});

	it("releases append-only provider-normalized history at the handoff rewrite boundary", async () => {
		const appendOnly = session.agent.appendOnlyContext;
		expect(appendOnly).not.toBeUndefined();
		appendOnly?.syncMessages([{ role: "user", content: "handoff-provider-marker" }]);
		expect(appendOnly?.log.length).toBe(1);
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nContinue from here");

		const result = await session.handoff();
		expect(result?.document).toContain("Continue from here");
		expect(appendOnly?.log.length).toBe(0);
	});

	it("does not run auto-compaction after handoff turn completes", async () => {
		const handoffText = "## Goal\nContinue from here";
		const generateHandoffSpy = vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue(handoffText);

		const result = await session.handoff();
		await Bun.sleep(20);

		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(result?.document).toBe(handoffText);
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
	});

	it("settles detached owner jobs before handoff artifact retirement", async () => {
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nContinue safely");
		asyncManager = new AsyncJobManager({ onJobComplete: async () => {} });
		AsyncJobManager.setInstance(asyncManager);
		const fallbackRoot = await fs.mkdtemp(path.join(tempDir.path(), "handoff-fallback-"));
		const fallbackManager = new ArtifactManager(fallbackRoot);
		sessionManager.adoptArtifactManager(fallbackManager);
		session.registerToolSessionTransitionCleanup(async () => {
			sessionManager.releaseArtifactManager(fallbackManager);
			await fs.rm(fallbackRoot, { recursive: true, force: true });
		});
		const order: string[] = [];
		const ownerJobId = asyncManager.register(
			"task",
			"handoff predecessor task",
			async ({ signal }) => {
				await waitForAbort(signal);
				await Bun.write(path.join(fallbackRoot, "late-task.md"), "settled before handoff cleanup");
				order.push("late-write");
				return "cancelled";
			},
			{
				ownerId: "owner",
				metadata: { subagent: { id: "handoff-child", agent: "executor", agentSource: "bundled" } },
			},
		);
		asyncManager.registerSubagentRecord({
			subagentId: "handoff-child",
			ownerId: "owner",
			currentJobId: ownerJobId,
			historicalJobIds: [],
			status: "running",
			sessionFile: null,
			resumable: true,
		});
		const foreignGate = Promise.withResolvers<string>();
		const foreignJobId = asyncManager.register("task", "foreign handoff task", async () => foreignGate.promise, {
			ownerId: "foreign",
		});
		const originalSettle = asyncManager.cancelAndSettleOwnerJobs.bind(asyncManager);
		vi.spyOn(asyncManager, "cancelAndSettleOwnerJobs").mockImplementation(async ownerId => {
			const settled = await originalSettle(ownerId);
			order.push("settle");
			return settled;
		});
		const originalCommit = sessionManager.commitPreparedNewSession.bind(sessionManager);
		vi.spyOn(sessionManager, "commitPreparedNewSession").mockImplementation(prepared => {
			order.push("commit");
			originalCommit(prepared);
		});

		await expect(session.handoff()).resolves.toBeDefined();
		expect(order).toEqual(["late-write", "settle", "commit"]);
		expect(await Bun.file(path.join(fallbackRoot, "late-task.md")).exists()).toBe(false);
		await Bun.sleep(20);
		expect(await Bun.file(fallbackRoot).exists()).toBe(false);
		expect(asyncManager.getJob(foreignJobId)?.status).toBe("running");
		foreignGate.resolve("foreign complete");
		await asyncManager.getJob(foreignJobId)?.promise;
	});

	it.each([
		"exact-mcp",
		"post-adoption",
	] as const)("restores in-memory artifacts when handoff rolls back during reversible adoption (%s)", async mode => {
		await useInMemoryHandoffSession();
		const originalText = "predecessor temporary artifact\n";
		const originalId = await sessionManager.saveArtifact(originalText, "bash");
		if (!originalId) throw new Error("Expected ephemeral artifact allocation");
		const originalManager = sessionManager.getArtifactManager();
		if (!originalManager) throw new Error("Expected ephemeral artifact manager");
		const originalRoot = originalManager.dir;
		const originalPath = await sessionManager.getArtifactPath(originalId);
		if (!originalPath) throw new Error("Expected ephemeral artifact path");
		expect(await Bun.file(originalPath).text()).toBe(originalText);
		const previousSessionId = sessionManager.getSessionId();
		const previousGeneration = sessionManager.getSessionIdentityGeneration();
		const failureMessage = mode === "exact-mcp" ? "handoff MCP refused" : "post-adoption boom";
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nContinue from here");
		if (mode === "exact-mcp") {
			await interceptMcpRetirement(async () => {
				throw new Error(failureMessage);
			});
		} else {
			const originalCommit = sessionManager.commitPreparedNewSession.bind(sessionManager);
			vi.spyOn(sessionManager, "commitPreparedNewSession").mockImplementationOnce(prepared => {
				originalCommit(prepared);
				throw new Error(failureMessage);
			});
		}

		await expect(session.handoff()).rejects.toThrow(failureMessage);
		expect(sessionManager.getSessionId()).toBe(previousSessionId);
		expect(sessionManager.getSessionIdentityGeneration()).toBeGreaterThan(previousGeneration);
		expect(sessionManager.getArtifactManager()).toBe(originalManager);
		expect(await sessionManager.getArtifactPath(originalId)).toBe(originalPath);
		expect(await sessionManager.readArtifactText(originalId)).toBe(originalText);
		expect(await Bun.file(originalPath).text()).toBe(originalText);
		expect((await fs.stat(originalRoot)).isDirectory()).toBe(true);

		const nextText = "post-rollback artifact\n";
		const nextId = await sessionManager.saveArtifact(nextText, "bash");
		if (!nextId) throw new Error("Expected post-rollback artifact allocation");
		expect(nextId).not.toBe(originalId);
		const nextPath = await sessionManager.getArtifactPath(nextId);
		if (!nextPath) throw new Error("Expected post-rollback artifact path");
		expect(nextPath).not.toBe(originalPath);
		expect(await sessionManager.readArtifactText(originalId)).toBe(originalText);
		expect(await sessionManager.readArtifactText(nextId)).toBe(nextText);
		expect(await Bun.file(originalPath).text()).toBe(originalText);
		expect(await Bun.file(nextPath).text()).toBe(nextText);
		expect(sessionManager.getArtifactManager()).toBe(originalManager);
	});

	it("deletes the predecessor in-memory artifact root after a successful handoff close", async () => {
		await useInMemoryHandoffSession();
		const originalId = await sessionManager.saveArtifact("predecessor temporary artifact\n", "bash");
		if (!originalId) throw new Error("Expected ephemeral artifact allocation");
		const originalManager = sessionManager.getArtifactManager();
		if (!originalManager) throw new Error("Expected ephemeral artifact manager");
		const originalRoot = originalManager.dir;
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nContinue from here");
		const previousSessionId = session.sessionId;

		const result = await session.handoff();
		expect(result?.document).toBe("## Goal\nContinue from here");
		expect(session.sessionId).not.toBe(previousSessionId);

		await session.dispose();
		await expect(fs.stat(originalRoot)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("does not run auto maintenance after final yield", async () => {
		session.settings.set("compaction.strategy", "handoff");
		session.settings.set("compaction.thresholdPercent", 1);
		session.settings.set("contextPromotion.enabled", false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}

		const yieldCall: ToolCall = {
			type: "toolCall",
			id: "call_yield_done",
			name: "yield",
			arguments: { result: { data: { done: true } } },
		};
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [yieldCall],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "toolUse",
			usage: {
				input: 10_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handoffSpy = vi.spyOn(session, "handoff").mockResolvedValue({ document: "handoff document" });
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
		await Bun.sleep(20);

		expect(handoffSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
	});

	it("persists handoff session immediately with previous session as parent", async () => {
		const previousSessionFile = session.sessionFile;
		if (!previousSessionFile) {
			throw new Error("Expected previous session file");
		}

		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue(handoffText);

		const result = await session.handoff();
		const handoffSessionFile = session.sessionFile;
		if (!handoffSessionFile) {
			throw new Error("Expected handoff session file");
		}

		type PersistedEntry = {
			type?: string;
			parentSession?: string;
			customType?: string;
			display?: boolean;
			model?: string;
		};
		const handoffEntries = (await Bun.file(handoffSessionFile).text())
			.trim()
			.split("\n")
			.map(line => JSON.parse(line) as PersistedEntry);

		expect(result?.document).toBe(handoffText);
		expect(session.getLastAssistantText()).toBeUndefined();
		expect(session.hasCopyCandidateAssistantMessage()).toBe(false);
		expect(session.getLastVisibleHandoffText()).toBe(
			`<handoff-context>\n${handoffText}\n</handoff-context>\n\nThe above is a handoff document from a previous session. Use this context to continue the work seamlessly.`,
		);
		expect(handoffSessionFile).not.toBe(previousSessionFile);
		expect(handoffEntries[0]).toMatchObject({ type: "session", parentSession: previousSessionFile });
		expect(
			handoffEntries.some(
				entry => entry.type === "custom_message" && entry.customType === "handoff" && entry.display,
			),
		).toBe(true);
		expect(
			handoffEntries.some(entry => entry.type === "model_change" && entry.model === "anthropic/claude-sonnet-4-5"),
		).toBe(true);

		const previousSessionText = await Bun.file(previousSessionFile).text();
		expect(previousSessionText).toContain('"text":"seed"');
	});

	it("does not run auto maintenance when strategy is off", async () => {
		session.settings.set("compaction.strategy", "off");
		session.settings.set("compaction.thresholdPercent", 1);
		session.settings.set("contextPromotion.enabled", false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}

		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "maintenance trigger" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 10_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handoffSpy = vi.spyOn(session, "handoff");
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		await Bun.sleep(20);

		expect(handoffSpy).not.toHaveBeenCalled();
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(0);
		expect(events.filter(event => event.type === "auto_compaction_end")).toHaveLength(0);
	});

	it("restores context-full strategy when enabling auto-compaction from off strategy", () => {
		session.settings.set("compaction.enabled", true);
		session.settings.set("compaction.strategy", "off");

		expect(session.autoCompactionEnabled).toBe(false);
		session.setAutoCompactionEnabled(true);
		expect(session.settings.get("compaction.strategy")).toBe("context-full");
		expect(session.autoCompactionEnabled).toBe(true);
	});

	it("falls back to context-full maintenance for overflow when strategy is handoff", async () => {
		session.settings.set("compaction.strategy", "handoff");
		session.settings.set("contextPromotion.enabled", false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}
		const handoffSpy = vi.spyOn(session, "handoff");

		const overflowAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "overflow" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "error",
			errorMessage: "maximum context length is 200000 tokens, however you requested 200001 tokens",
			usage: {
				input: 120_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		session.agent.emitExternalEvent({ type: "message_end", message: overflowAssistant });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [overflowAssistant] });
		await Bun.sleep(20);

		expect(handoffSpy).not.toHaveBeenCalled();
		const startEvents = events.filter(event => event.type === "auto_compaction_start");
		expect(startEvents).toHaveLength(1);
		expect(startEvents[0]).toMatchObject({
			type: "auto_compaction_start",
			reason: "overflow",
			action: "context-full",
		});
		const endEvents = events.filter(event => event.type === "auto_compaction_end");
		expect(endEvents).toHaveLength(1);
		expect(endEvents[0]).toMatchObject({ action: "context-full" });
		expect(endEvents[0]).not.toMatchObject({
			errorMessage: "Auto-handoff failed: no handoff document was generated",
		});
	});

	it("records zero-progress recovery across handoff no-op maintenance", async () => {
		const { sessionPath } = activeStateModule.getSkillActiveStatePaths(tempDir.path(), session.sessionId);
		await fs.mkdir(path.dirname(sessionPath), { recursive: true });
		await Bun.write(
			sessionPath,
			JSON.stringify({
				version: 1,
				active_skills: [
					{ skill: "ultragoal", phase: "active", active: true, updated_at: new Date().toISOString() },
				],
			}),
		);
		const workflowDir = path.join(tempDir.path(), ".gjc", `_session-${session.sessionId}`, "ultragoal");
		await fs.mkdir(workflowDir, { recursive: true });
		await Bun.write(
			path.join(workflowDir, "goals.json"),
			JSON.stringify({
				version: 1,
				brief: "zero-progress test",
				gjcGoalMode: "aggregate",
				gjcObjective: "Preserve workflow recovery progress",
				goals: [
					{
						id: "G001",
						title: "Observe recovery",
						objective: "Observe recovery",
						status: "active",
						createdAt: new Date().toISOString(),
						updatedAt: new Date().toISOString(),
					},
				],
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			}),
		);

		session.settings.set("compaction.strategy", "handoff");
		session.settings.set("contextPromotion.enabled", false);
		session.settings.set("compaction.keepRecentTokens", 100_000);
		const handoffSpy = vi.spyOn(session, "handoff").mockResolvedValue(undefined);
		const model = session.model;
		if (!model) throw new Error("Expected model to be set");
		const overflowAssistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "overflow" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "error",
			errorMessage: "maximum context length is 200000 tokens, however you requested 200001 tokens",
			usage: {
				input: 120_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_end", message: overflowAssistant });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [overflowAssistant] });
		await waitFor(() => events.filter(event => event.type === "auto_compaction_end").length === 1);
		await session.waitForIdle();

		// Two idle no-op observations bring the same durable projection to the
		// stalled threshold. Both still use the handoff strategy, but the mocked
		// handoff result forces the context-full fallback to discover no history.
		await session.runIdleCompaction();
		await session.runIdleCompaction();
		expect(handoffSpy).toHaveBeenCalledTimes(2);

		// Trigger one more no-op threshold maintenance. Its auto-continue prompt
		// renders the stalled marker only when all three earlier observations,
		// including the overflow no-op, were recorded.
		session.settings.set("compaction.autoContinue", true);
		session.settings.set("compaction.thresholdPercent", 1);
		const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue();
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "threshold response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 190_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 191_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		sessionManager.appendMessage(assistant);
		session.agent.emitExternalEvent({ type: "message_end", message: assistant });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistant] });
		await waitFor(() => promptSpy.mock.calls.length === 1);
		expect(JSON.stringify(promptSpy.mock.calls)).toContain("STALLED:");
	});

	it("uses handoff strategy for threshold-triggered auto maintenance", async () => {
		session.settings.set("compaction.strategy", "handoff");
		session.settings.set("compaction.thresholdPercent", 1);
		session.settings.set("contextPromotion.enabled", false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}

		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "maintenance trigger" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 10_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handoffSpy = vi.spyOn(session, "handoff").mockResolvedValue({ document: "handoff document" });

		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		await waitFor(() => handoffSpy.mock.calls.length === 1);

		expect(handoffSpy).toHaveBeenCalledTimes(1);
		expect(handoffSpy).toHaveBeenCalledWith(expect.stringContaining("Threshold-triggered maintenance"), {
			autoTriggered: true,
			signal: expect.anything(),
		});
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(1);
		const endEvents = events.filter(event => event.type === "auto_compaction_end");
		expect(endEvents).toHaveLength(1);
		expect(endEvents[0]).toMatchObject({ type: "auto_compaction_end", aborted: false, willRetry: false });
	});

	it("completes threshold-triggered auto-handoff while the original prompt is still unwinding", async () => {
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected built-in anthropic model to exist");
		}

		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});

		const mock = createMockModel({
			responses: [
				{
					content: [{ type: "text", text: "maintenance trigger" }],
					stopReason: "stop",
					usage: {
						input: 190_000,
						output: 1_000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 191_000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			],
		});

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
				"compaction.strategy": "handoff",
				"compaction.thresholdPercent": 1,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
		});
		session.subscribe(event => {
			events.push(event);
		});
		const previousSessionId = session.sessionId;
		const observedSessionIds: string[] = [];
		session.subscribeSessionIdentityChanges(() => {
			observedSessionIds.push(session.sessionId);
		});

		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoff")
			.mockResolvedValue("## Goal\nContinue from here");
		await session.prompt("Trigger threshold handoff");

		expect(mock.calls).toHaveLength(1);
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(observedSessionIds).toEqual([session.sessionId]);
		const endEvents = events.filter(event => event.type === "auto_compaction_end");
		expect(endEvents).toHaveLength(1);
		expect(endEvents[0]).toMatchObject({ type: "auto_compaction_end", action: "handoff", aborted: false });
		expect(endEvents[0]).not.toMatchObject({ errorMessage: expect.any(String) });
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
	});

	it("falls back to context-full when handoff strategy returns no document", async () => {
		session.settings.set("compaction.strategy", "handoff");
		session.settings.set("compaction.thresholdPercent", 1);
		session.settings.set("contextPromotion.enabled", false);

		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}

		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "maintenance trigger" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 10_000,
				output: 1_000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 11_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};

		const handoffSpy = vi.spyOn(session, "handoff").mockResolvedValue(undefined);

		session.agent.emitExternalEvent({ type: "message_end", message: assistantMessage });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMessage] });
		await waitFor(
			() => handoffSpy.mock.calls.length === 1 && events.some(event => event.type === "auto_compaction_end"),
		);

		expect(handoffSpy).toHaveBeenCalledTimes(1);
		const endEvents = events.filter(event => event.type === "auto_compaction_end");
		expect(endEvents).toHaveLength(1);
		expect(endEvents[0]).toMatchObject({
			type: "auto_compaction_end",
			action: "context-full",
			aborted: false,
			willRetry: false,
		});
		expect(endEvents[0]).not.toMatchObject({
			errorMessage: "Auto-handoff failed: no handoff document was generated",
		});
	});

	it("resets to the base system prompt before generating a handoff", async () => {
		const model = session.model;
		if (!model) {
			throw new Error("Expected model to be set");
		}
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());

		const extensionsResult = await loadExtensions([], tempDir.path());
		const extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			tempDir.path(),
			sessionManager,
			modelRegistry,
		);
		const emitBeforeAgentStart = vi.spyOn(extensionRunner, "emitBeforeAgentStart").mockResolvedValueOnce({
			systemPrompt: ["Hook override"],
		});
		vi.spyOn(extensionRunner, "emit").mockResolvedValue(undefined);

		const mock = createMockModel({
			responses: [{ content: ["normal response"] }],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner,
		});
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "seed" }],
			timestamp: Date.now() - 2,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "seed response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 16,
				output: 8,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 24,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1,
		});

		await session.prompt("hello from user");
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoff")
			.mockResolvedValue("## Goal\nContinue from here");
		await session.handoff();

		expect(emitBeforeAgentStart).toHaveBeenCalledTimes(1);
		expect(mock.calls.map(c => c.context.systemPrompt?.join("\n\n") ?? "")).toEqual(["Hook override"]);
		const handoffCall = generateHandoffSpy.mock.calls[0];
		if (!handoffCall) throw new Error("Expected generateHandoff call");
		expect(handoffCall[3].systemPrompt).toEqual(["Test"]);
	});

	it("saves auto-handoff document as an artifact when enabled", async () => {
		session.settings.set("compaction.handoffSaveToDisk", true);

		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue(handoffText);

		const result = await session.handoff(undefined, { autoTriggered: true });
		expect(result?.savedPath).toMatch(/^artifact:\/\/\d+$/);
		if (!result?.savedPath) throw new Error("Expected handoff artifact URI");
		const artifactPath = await session.sessionManager.getArtifactPath(result.savedPath.slice("artifact://".length));
		expect(artifactPath).toBeDefined();
		if (!artifactPath) throw new Error("Expected handoff artifact path");
		const savedText = await Bun.file(artifactPath).text();
		expect(savedText).toContain(handoffText);
	});

	it("does not save manual handoff document when save setting is enabled", async () => {
		session.settings.set("compaction.handoffSaveToDisk", true);

		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nManual handoff");

		const result = await session.handoff();
		expect(result?.savedPath).toBeUndefined();
	});

	it("does not start handoff prompt when provided signal is already cancelled", async () => {
		const controller = new AbortController();
		controller.abort();

		const generateHandoffSpy = vi.spyOn(compactionModule, "generateHandoff");

		await expect(session.handoff(undefined, { signal: controller.signal })).rejects.toThrow("Handoff cancelled");
		expect(generateHandoffSpy).not.toHaveBeenCalled();
	});

	it("aborts handoff generation when provided signal is cancelled", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<string>();
		const generateHandoffSpy = vi
			.spyOn(compactionModule, "generateHandoff")
			.mockImplementation((_messages, _model, _apiKey, _options, signal) => {
				started.resolve();
				const onAbort = () => {
					const error = new Error("aborted");
					error.name = "AbortError";
					cancelled.reject(error);
				};
				if (signal?.aborted) {
					onAbort();
				} else {
					signal?.addEventListener("abort", onAbort, { once: true });
				}
				return cancelled.promise;
			});

		const handoffPromise = session.handoff(undefined, { signal: controller.signal });
		await started.promise;
		controller.abort();

		await expect(handoffPromise).rejects.toThrow("Handoff cancelled");
		expect(generateHandoffSpy).toHaveBeenCalledTimes(1);
		expect(generateHandoffSpy.mock.calls[0]?.[4]?.aborted).toBe(true);
	});

	it("refuses a manual handoff while a response is streaming and does not mutate the session", async () => {
		const generateHandoffSpy = vi.spyOn(compactionModule, "generateHandoff");
		const beforeId = session.sessionId;
		const beforeFile = session.sessionFile;
		session.agent.state.isStreaming = true;
		try {
			await expect(session.handoff()).rejects.toThrow(/stream/i);
		} finally {
			session.agent.state.isStreaming = false;
		}
		expect(generateHandoffSpy).not.toHaveBeenCalled();
		expect(session.sessionId).toBe(beforeId);
		expect(session.sessionFile).toBe(beforeFile);
	});

	it("still allows an auto-triggered handoff even if the streaming flag is set", async () => {
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nauto");
		session.agent.state.isStreaming = true;
		try {
			const result = await session.handoff(undefined, { autoTriggered: true });
			expect(result?.document).toBe("## Goal\nauto");
		} finally {
			session.agent.state.isStreaming = false;
		}
	});

	it("keeps the predecessor active when successor local readiness fails, then retries", async () => {
		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue(handoffText);
		const beforeId = session.sessionId;
		const beforeFile = session.sessionFile;
		const observedSessionIds: string[] = [];
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observedSessionIds.push(session.sessionId);
		});
		vi.spyOn(internalUrls, "initializeLocalRoot").mockRejectedValueOnce(new Error("local readiness boom"));

		await expect(session.handoff()).rejects.toThrow("local readiness boom");
		expect(session.sessionId).toBe(beforeId);
		expect(session.sessionFile).toBe(beforeFile);
		expect(observedSessionIds).toEqual([]);
		expect(sessionManager.getBranch().filter(entry => entry.type === "custom_message")).toHaveLength(0);

		const result = await session.handoff();
		expect(result?.document).toBe(handoffText);
		expect(session.sessionId).not.toBe(beforeId);
		expect(observedSessionIds).toEqual([session.sessionId]);
		unsubscribe();
	});

	it("is non-destructive when the post-generation switch fails: session stays active and document is retained", async () => {
		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue(handoffText);
		const beforeId = session.sessionId;
		const beforeFile = session.sessionFile;
		const beforeMessageCount = session.agent.state.messages.length;
		const observedSessionIds: string[] = [];
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observedSessionIds.push(session.sessionId);
		});

		// Force a failure in staged injection before successor adoption.
		const appendSpy = vi.spyOn(sessionManager, "appendPreparedCustomMessageEntry").mockImplementationOnce(() => {
			throw new Error("inject boom");
		});

		let caught: unknown;
		try {
			await session.handoff();
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toContain("inject boom");
		// Generated document is preserved for copy/retry.
		expect((caught as { handoffDocument?: string }).handoffDocument).toBe(handoffText);
		// The active session is fully restored (non-destructive failure).
		expect(session.sessionId).toBe(beforeId);
		expect(session.sessionFile).toBe(beforeFile);
		expect(session.agent.state.messages.length).toBe(beforeMessageCount);
		expect(observedSessionIds).toEqual([]);
		// No handoff custom entry leaked into the restored session.
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "handoff"),
		).toHaveLength(0);

		appendSpy.mockRestore();

		// A subsequent handoff succeeds normally after the recovered failure.
		const result = await session.handoff();
		expect(result?.document).toBe(handoffText);
		expect(session.sessionId).not.toBe(beforeId);
		expect(observedSessionIds).toEqual([session.sessionId]);
		unsubscribe();
	});

	it.each([
		[
			"prepareNewSession throws before mutating (partial-switch guard)",
			() => vi.spyOn(sessionManager, "prepareNewSession").mockRejectedValueOnce(new Error("newSession boom")),
			"newSession boom",
		],
		[
			"staged persistence throws before successor adoption",
			() =>
				vi.spyOn(sessionManager, "ensurePreparedNewSessionOnDisk").mockRejectedValueOnce(new Error("ensure boom")),
			"ensure boom",
		],
		[
			"staged display rebuild throws before successor adoption",
			() =>
				vi.spyOn(session, "buildPreparedDisplaySessionContext").mockImplementationOnce(() => {
					throw new Error("display boom");
				}),
			"display boom",
		],
	])("is non-destructive when %s", async (_label, installFault, expectedMessage) => {
		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue(handoffText);
		const beforeId = session.sessionId;
		const beforeFile = session.sessionFile;
		const beforeMessageCount = session.agent.state.messages.length;

		const faultSpy = installFault();

		let caught: unknown;
		try {
			await session.handoff();
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toContain(expectedMessage);
		expect((caught as { handoffDocument?: string }).handoffDocument).toBe(handoffText);
		// Active session fully restored.
		expect(session.sessionId).toBe(beforeId);
		expect(session.sessionFile).toBe(beforeFile);
		expect(session.agent.state.messages.length).toBe(beforeMessageCount);
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "handoff"),
		).toHaveLength(0);

		faultSpy.mockRestore();

		// Recovery: a subsequent handoff succeeds.
		const result = await session.handoff();
		expect(result?.document).toBe(handoffText);
		expect(session.sessionId).not.toBe(beforeId);
	});
	it("restores an untrusted predecessor's title-history trust after a post-adoption handoff failure", async () => {
		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue(handoffText);
		const seeded = SessionManager.create(tempDir.path(), tempDir.path());
		const seed = seeded.appendMessage({ role: "user", content: "seed", timestamp: 1 });
		seeded.appendMessage(makeAssistantMessage());
		seeded.appendCompaction("compacted secret summary", "short", seed, 123);
		await seeded.flush();
		const file = seeded.getSessionFile()!;
		await seeded.close();
		const resumed = await SessionManager.open(file, tempDir.path());
		expect(resumed.isTitleHistoryPolicyCurrent()).toBe(false);
		const beforeId = resumed.getSessionId();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			appendOnlyContext: createAppendOnlyContextManager(model.provider),
		});
		const resumedSession = new AgentSession({
			agent,
			sessionManager: resumed,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.autoContinue": false,
			}),
			modelRegistry,
			agentId: "owner",
		});
		try {
			const originalCommit = resumed.commitPreparedNewSession.bind(resumed);
			vi.spyOn(resumed, "commitPreparedNewSession").mockImplementationOnce(prepared => {
				originalCommit(prepared);
				expect(resumed.isTitleHistoryPolicyCurrent()).toBe(true);
				throw new Error("post-adoption boom");
			});

			let caught: unknown;
			try {
				await resumedSession.handoff();
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).message).toContain("post-adoption boom");
			expect(resumed.getSessionId()).toBe(beforeId);
			expect(resumed.isTitleHistoryPolicyCurrent()).toBe(false);
		} finally {
			await resumedSession.dispose();
			await resumed.close();
		}
	});

	it("retains the committed successor when a post-commit step fails (no rollback)", async () => {
		const handoffText = "## Goal\nContinue from here";
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue(handoffText);
		const beforeId = session.sessionId;
		const observedSessionIds: string[] = [];
		const unsubscribe = session.subscribeSessionIdentityChanges(() => {
			observedSessionIds.push(session.sessionId);
		});
		// clearKind("async-result") runs at the commit boundary, after `committed`
		// is set. A failure there must NOT roll back the already-committed switch.
		vi.spyOn(session.yieldQueue, "clearKind").mockImplementationOnce(() => {
			throw new Error("post-commit boom");
		});

		let caught: unknown;
		try {
			await session.handoff();
		} catch (error) {
			caught = error;
		}

		// Post-commit failure is surfaced explicitly while retaining the successor.
		expect(caught).toBeInstanceOf(Error);
		expect((caught as { code?: string }).code).toBe("handoff_committed_degraded");
		expect((caught as { handoffDocument?: string }).handoffDocument).toBe(handoffText);
		expect((caught as Error).cause).toBeInstanceOf(Error);
		expect(((caught as Error).cause as Error).message).toContain("post-commit boom");
		expect(session.sessionId).not.toBe(beforeId);
		expect(observedSessionIds).toEqual([session.sessionId]);
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "handoff"),
		).toHaveLength(1);
		unsubscribe();
	});

	it("fences background async idle delivery during a handoff transition", async () => {
		const unregister = session.yieldQueue.register("handoff-fence-test", {
			build: survivors => ({
				role: "user" as const,
				content: [{ type: "text" as const, text: `entries:${survivors.length}` }],
				timestamp: Date.now(),
			}),
		});
		const promptSpy = vi.spyOn(session.agent, "prompt");
		const gate = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async () => {
			await gate.promise;
			return "## Goal\nContinue";
		});

		const handoffPromise = session.handoff();
		await Bun.sleep(5); // let handoff engage the delivery fence and enter generation

		// A background completion lands mid-handoff. The session is not streaming, so
		// without the fence this would schedule an idle flush that calls agent.prompt.
		session.yieldQueue.enqueue("handoff-fence-test", { done: true });
		await Bun.sleep(30);
		expect(promptSpy).not.toHaveBeenCalled();

		gate.resolve();
		await handoffPromise;
		// The fenced predecessor delivery was dropped at commit, never delivered.
		expect(promptSpy).not.toHaveBeenCalled();
		unregister();
	});
	it("rejects a concurrent handoff while one is in progress (single-flight)", async () => {
		const gate = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async () => {
			await gate.promise;
			return "## Goal\nContinue";
		});
		const first = session.handoff();
		await Bun.sleep(5); // let the first handoff engage the transition

		await expect(session.handoff()).rejects.toThrow(/already in progress/i);

		gate.resolve();
		await first;
	});

	it("rejects an external prompt turn while a handoff is in progress", async () => {
		const gate = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async () => {
			await gate.promise;
			return "## Goal\nContinue";
		});
		const handoffPromise = session.handoff();
		await Bun.sleep(5);

		// The admission barrier fences external turns for the whole transition.
		await expect(session.prompt("hello during handoff")).rejects.toThrow(/handoff is in progress/i);

		gate.resolve();
		await handoffPromise;
	});

	it("rejects steer/follow-up turn starters while a handoff is in progress", async () => {
		const gate = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async () => {
			await gate.promise;
			return "## Goal\nContinue";
		});
		const handoffPromise = session.handoff();
		await Bun.sleep(5);

		// The bypass turn-start paths (steer/follow-up/sendUserMessage) are fenced too.
		await expect(session.steer("steer during handoff")).rejects.toThrow(/handoff is in progress/i);
		await expect(session.followUp("follow-up during handoff")).rejects.toThrow(/handoff is in progress/i);
		await expect(session.sendUserMessage("msg", { deliverAs: "followUp" })).rejects.toThrow(
			/handoff is in progress/i,
		);

		gate.resolve();
		await handoffPromise;
	});

	it("retains the generated document when a turn starts during generation (late busy)", async () => {
		const handoffText = "## Goal\nGenerated before the late race";
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async () => {
			// A turn begins after generation started but before the switch.
			session.agent.state.isStreaming = true;
			return handoffText;
		});

		let caught: unknown;
		try {
			await session.handoff();
		} catch (error) {
			caught = error;
		} finally {
			session.agent.state.isStreaming = false;
		}

		expect(caught).toBeInstanceOf(Error);
		expect((caught as { code?: string }).code).toBe("busy");
		// The generated document is retained on the late-busy rejection for copy/retry.
		expect((caught as { handoffDocument?: string }).handoffDocument).toBe(handoffText);
		// Non-destructive: the current session is unchanged.
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "handoff"),
		).toHaveLength(0);
	});

	it("releases the turn fence on the committed successor (no over-fencing after handoff)", async () => {
		vi.spyOn(compactionModule, "generateHandoff").mockResolvedValue("## Goal\nContinue");
		const result = await session.handoff();
		expect(result?.document).toBeDefined();

		// The transition fence is released at commit (before session_switch), so a
		// turn starter on the committed successor is NOT rejected as "handoff in
		// progress". (#queueFollowUp resolves after enqueue; the continuation runs
		// detached.)
		let rejection: unknown;
		try {
			await session.followUp("after handoff");
		} catch (error) {
			rejection = error;
		}
		expect(String((rejection as Error | undefined)?.message ?? "")).not.toMatch(/handoff is in progress/i);
	});

	it("owns the shared transition lease and rejects every other identity transition (handoff → others)", async () => {
		const gate = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async () => {
			await gate.promise;
			return "## Goal\nContinue";
		});
		const handoffPromise = session.handoff();
		await Bun.sleep(5); // let handoff acquire the shared session-transition lease

		// Every session-identity transition acquires the same lease at its entry, so
		// each is rejected as "busy" while the handoff owns it. This proves the lease
		// is shared (not a handoff-only guard) and covers the newly-wrapped fork /
		// clearContext / navigateTree paths alongside compact / new / switch / branch.
		const attempts: Array<[string, () => Promise<unknown>]> = [
			["compact", () => session.compact()],
			["newSession", () => session.newSession()],
			["switchSession", () => session.switchSession(path.join(tempDir.path(), "other.session"))],
			["branch", () => session.branch("missing-entry")],
			["clearContext", () => session.clearContext()],
			["fork", () => session.fork()],
			["navigateTree", () => session.navigateTree("missing-target")],
		];
		for (const [name, run] of attempts) {
			let caught: unknown;
			try {
				await run();
			} catch (error) {
				caught = error;
			}
			expect(caught, `${name} should reject while a handoff owns the lease`).toBeInstanceOf(Error);
			expect((caught as { code?: string }).code).toBe("busy");
			expect(String((caught as Error).message)).toMatch(/while a handoff transition is in progress/i);
		}

		// No competing transition mutated the session: still no successor/handoff entry.
		expect(
			sessionManager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "handoff"),
		).toHaveLength(0);

		gate.resolve();
		await handoffPromise;
	});

	it("rejects a handoff before mutation while a non-handoff transition owns the lease (compact → handoff)", async () => {
		session.settings.set("compaction.keepRecentTokens", 1);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "large response" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 4000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 4100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		sessionManager.appendMessage({ role: "user", content: "u".repeat(8000), timestamp: Date.now() });
		sessionManager.appendMessage(assistant);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);

		const branch = sessionManager.getBranch();
		const firstKeptEntryId = branch[branch.length - 1]!.id;
		const gate = Promise.withResolvers<void>();
		// Deferred compaction call: compact() has already acquired the shared lease and
		// awaits here, so the lease is held deterministically without any timing race.
		vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
			await gate.promise;
			return {
				summary: "compacted",
				shortSummary: "short",
				firstKeptEntryId,
				tokensBefore: 4100,
				details: {},
			};
		});

		const compactPromise = session.compact();
		await Bun.sleep(5); // compact acquires the lease, then suspends on the deferred call

		let caught: unknown;
		try {
			await session.handoff();
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as { code?: string }).code).toBe("busy");
		expect(String((caught as Error).message)).toMatch(/while a compact transition is in progress/i);
		// Reverse-direction symmetry: handoff is rejected at its own lease acquisition,
		// before any session mutation — no compaction entry was appended yet.
		expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);

		gate.resolve();
		await compactPromise.catch(() => {});
	});

	it("finishes a Codex handoff after a model switch and applies the new model to the successor", async () => {
		const codexModel = getBundledModel("openai-codex", "gpt-6.3-astra");
		const nextModel = getBundledModel("openai", "gpt-4o");
		if (!codexModel || !nextModel) throw new Error("Expected bundled Codex and OpenAI models");
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		authStorage.setRuntimeApiKey("openai", "test-key");
		session.agent.setModel(codexModel);

		let codexStateClosed = false;
		session.providerSessionState.set("openai-codex-responses", {
			close: () => {
				codexStateClosed = true;
			},
		} satisfies ProviderSessionState);

		const handoffText = "## Goal\nContinue after model switch";
		const handoffStarted = Promise.withResolvers<void>();
		const modelSwitchFinished = Promise.withResolvers<void>();
		let handoffModelId: string | undefined;
		let stateAliveWhenGenerationSettled = false;
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async (_messages, model, _apiKey, _options) => {
			handoffModelId = model.id;
			handoffStarted.resolve();
			await modelSwitchFinished.promise;
			stateAliveWhenGenerationSettled = !codexStateClosed;
			if (codexStateClosed) {
				throw new Error("Handoff generation failed: Codex websocket transport error: websocket closed (1000)");
			}
			return handoffText;
		});

		const previousSessionId = session.sessionId;
		const handoffPromise = session.handoff();
		await handoffStarted.promise;
		await session.setModel(nextModel, "default", { cause: "user-selection" });
		modelSwitchFinished.resolve();

		const result = await handoffPromise;
		expect(result?.document).toBe(handoffText);
		expect(handoffModelId).toBe(codexModel.id);
		expect(stateAliveWhenGenerationSettled).toBe(true);
		expect(codexStateClosed).toBe(true);
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(session.model?.provider).toBe(nextModel.provider);
		expect(session.model?.id).toBe(nextModel.id);
		expect(sessionManager.buildSessionContext().models.default).toBe(`${nextModel.provider}/${nextModel.id}`);
	});

	it("keeps the new model on the current session when a handoff is cancelled after switching", async () => {
		const codexModel = getBundledModel("openai-codex", "gpt-6.3-astra");
		const nextModel = getBundledModel("openai", "gpt-4o");
		if (!codexModel || !nextModel) throw new Error("Expected bundled Codex and OpenAI models");
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		authStorage.setRuntimeApiKey("openai", "test-key");
		session.agent.setModel(codexModel);

		let codexStateClosed = false;
		session.providerSessionState.set("openai-codex-responses", {
			close: () => {
				codexStateClosed = true;
			},
		} satisfies ProviderSessionState);

		const handoffStarted = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(
			async (_messages, _model, _apiKey, _options, signal) => {
				handoffStarted.resolve();
				await waitForAbort(signal!);
				return "unreachable";
			},
		);

		const previousSessionId = session.sessionId;
		const handoffPromise = session.handoff();
		await handoffStarted.promise;
		await session.setModel(nextModel, "default", { cause: "user-selection" });
		session.abortHandoff();

		await expect(handoffPromise).rejects.toThrow(/Handoff cancelled/);
		expect(session.sessionId).toBe(previousSessionId);
		expect(session.model?.provider).toBe(nextModel.provider);
		expect(session.model?.id).toBe(nextModel.id);
		expect(sessionManager.buildSessionContext().models.default).toBe(`${nextModel.provider}/${nextModel.id}`);
		expect(codexStateClosed).toBe(true);
	});

	it("keeps a Codex compaction provider state alive across a model switch", async () => {
		session.settings.set("compaction.keepRecentTokens", 1);
		const codexModel = getBundledModel("openai-codex", "gpt-6.3-astra");
		const nextModel = getBundledModel("openai", "gpt-4o");
		if (!codexModel || !nextModel) throw new Error("Expected bundled Codex and OpenAI models");
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		authStorage.setRuntimeApiKey("openai", "test-key");
		session.agent.setModel(codexModel);

		const assistant: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "large response" }],
			api: codexModel.api,
			provider: codexModel.provider,
			model: codexModel.id,
			stopReason: "stop",
			usage: {
				input: 4000,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 4100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		sessionManager.appendMessage({ role: "user", content: "u".repeat(8000), timestamp: Date.now() });
		sessionManager.appendMessage(assistant);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);

		const branch = sessionManager.getBranch();
		const firstKeptEntryId = branch[branch.length - 1]!.id;
		let codexStateClosed = false;
		session.providerSessionState.set("openai-codex-responses", {
			close: () => {
				codexStateClosed = true;
			},
		} satisfies ProviderSessionState);
		const compactionStarted = Promise.withResolvers<void>();
		const modelSwitchFinished = Promise.withResolvers<void>();
		let stateAliveWhenCompactionSettled = false;
		vi.spyOn(compactionModule, "compact").mockImplementation(async () => {
			compactionStarted.resolve();
			await modelSwitchFinished.promise;
			stateAliveWhenCompactionSettled = !codexStateClosed;
			if (codexStateClosed) {
				throw new Error("Codex websocket transport error: websocket closed (1000)");
			}
			return {
				summary: "compacted",
				shortSummary: "short",
				firstKeptEntryId,
				tokensBefore: 4100,
				details: {},
			};
		});

		const compactPromise = session.compact();
		await compactionStarted.promise;
		await session.setModel(nextModel, "default", { cause: "user-selection" });
		modelSwitchFinished.resolve();

		await expect(compactPromise).resolves.toBeDefined();
		expect(stateAliveWhenCompactionSettled).toBe(true);
		expect(codexStateClosed).toBe(true);
		expect(session.model?.provider).toBe(nextModel.provider);
		expect(session.model?.id).toBe(nextModel.id);
	});

	it("persists the live model when it changes again after the successor model snapshot", async () => {
		const initialModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const nextModel = getBundledModel("openai", "gpt-4o");
		if (!initialModel || !nextModel) throw new Error("Expected bundled Anthropic and OpenAI models");
		authStorage.setRuntimeApiKey("openai", "test-key");
		session.agent.setModel(initialModel);

		const handoffText = "## Goal\nContinue after a second model switch";
		const handoffStarted = Promise.withResolvers<void>();
		const modelSwitchFinished = Promise.withResolvers<void>();
		vi.spyOn(compactionModule, "generateHandoff").mockImplementation(async () => {
			handoffStarted.resolve();
			await modelSwitchFinished.promise;
			return handoffText;
		});

		// Pause handoff after successor preparation (which snapshots the model)
		// but before commit, so a second selection lands inside the race window.
		const stagingPaused = Promise.withResolvers<void>();
		const stagingRelease = Promise.withResolvers<void>();
		const originalInitializeLocalRoot = internalUrls.initializeLocalRoot;
		vi.spyOn(internalUrls, "initializeLocalRoot").mockImplementationOnce(async options => {
			stagingPaused.resolve();
			await stagingRelease.promise;
			return await originalInitializeLocalRoot(options);
		});

		const previousSessionId = session.sessionId;
		const handoffPromise = session.handoff();
		await handoffStarted.promise;
		await session.setModel(nextModel, "default", { cause: "user-selection" });
		modelSwitchFinished.resolve();
		await stagingPaused.promise;
		await session.setModel(initialModel, "default", { cause: "user-selection" });
		stagingRelease.resolve();

		const result = await handoffPromise;
		expect(result?.document).toBe(handoffText);
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(session.model?.provider).toBe(initialModel.provider);
		expect(session.model?.id).toBe(initialModel.id);
		expect(sessionManager.buildSessionContext().models.default).toBe(`${initialModel.provider}/${initialModel.id}`);
	});
});
