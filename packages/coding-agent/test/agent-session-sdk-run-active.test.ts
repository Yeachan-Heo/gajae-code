/**
 * `AgentSession.isSdkRunActive` reports whether the run in progress carries a remote client's
 * message received through the session's SDK endpoint. A message an extension queues while a
 * remote run unwinds inherits that run's SDK correlation token; promoted as a run of its own after
 * the remote run ended, it is not remote input.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel, type MockHandler, type MockResponse } from "@gajae-code/ai/providers/mock";
import { TempDir } from "@gajae-code/utils";
import { z } from "zod";
import { ModelRegistry } from "../src/config/model-registry";
import { type SettingPath, Settings } from "../src/config/settings";
import { TtsrManager } from "../src/export/ttsr";
import { createSdkRunCapability } from "../src/sdk/host/sdk-run-capability";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

describe("isSdkRunActive", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-sdk-run-active-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
	});

	/**
	 * A session whose model answers each call in order (`responses`, or `answers` plain answers),
	 * recording `isSdkRunActive` at every run start and every turn start.
	 */
	function buildSession(
		answers: number,
		responses?: MockHandler[],
		tools: AgentTool[] = [],
		settingsOverrides: Partial<Record<SettingPath, unknown>> = {},
		ttsrManager?: TtsrManager,
	) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({
			responses: responses ?? Array.from({ length: answers }, (_, index) => ({ content: [`answer ${index}`] })),
		});
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({ "compaction.enabled": false, ...settingsOverrides });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			ttsrManager,
		});
		const atRunStart: boolean[] = [];
		const atTurnStart: boolean[] = [];
		created.subscribe(event => {
			if (event.type === "agent_start") atRunStart.push(created.isSdkRunActive);
			if (event.type === "turn_start") atTurnStart.push(created.isSdkRunActive);
		});
		return { agent, session: created, mock, atRunStart, atTurnStart };
	}

	it("turns true when a remote steer joins a run the embedding started, from the turn it opens", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Waits for the test",
			parameters: z.object({}),
			async execute() {
				toolStarted.resolve();
				await gate.promise;
				return { content: [{ type: "text", text: "waited" }] };
			},
		};
		const built = buildSession(
			0,
			[{ content: [{ type: "toolCall", name: "wait", arguments: {} }] }, { content: ["done"] }],
			[tool],
		);
		session = built.session;
		const own = session.prompt("own prompt");
		await toolStarted.promise;
		await session.sendUserMessage("remote steer", {
			deliverAs: "steer",
			sdkRunCapability: createSdkRunCapability("remote-steer"),
		});
		gate.resolve();
		await own;
		await session.waitForIdle();
		expect(built.atRunStart).toEqual([false]);
		expect(built.atTurnStart).toEqual([false, true]);
	});

	it("is true for a run a remote prompt started and false for one the embedding started", async () => {
		const built = buildSession(2);
		session = built.session;
		// As the SDK endpoint submits a remote client's prompt.
		await session.sendUserMessage("remote prompt", { sdkRunCapability: createSdkRunCapability("remote-run") });
		await session.waitForIdle();
		await session.prompt("own prompt");
		await session.waitForIdle();
		expect(built.atRunStart).toEqual([true, false]);
	});

	it("is false for an extension message queued while a remote run unwinds and promoted as its own run", async () => {
		const built = buildSession(2);
		session = built.session;
		const current = session;
		let queued: Promise<void> | undefined;
		// A raw Agent subscriber runs before the session's own listener, inside the remote run's
		// unwind: the session still reports streaming, so the message is queued with that run's token.
		built.agent.subscribe(event => {
			if (event.type !== "agent_end" || queued) return;
			queued = current.sendCustomMessage(
				{ customType: "extension-note", content: "extension follow-up", display: true },
				{ triggerTurn: true, origin: "external" },
			);
		});
		await session.sendUserMessage("remote prompt", { sdkRunCapability: createSdkRunCapability("remote-unwind") });
		await queued;
		await session.waitForIdle();
		expect(built.mock.calls).toHaveLength(2);
		expect(built.atRunStart).toEqual([true, false]);
	});

	it("stays true through the auto-retry of a remote run that takes an extension follow-up", async () => {
		// Each model call records whether the run making it reads as remote.
		const atCall: boolean[] = [];
		const current = () => session!;
		const record =
			(response: MockResponse): MockHandler =>
			() => {
				atCall.push(current().isSdkRunActive);
				return response;
			};
		const built = buildSession(
			0,
			[
				record({ throw: "503 service unavailable: overloaded_error retry-after-ms=5" }),
				record({ content: ["retried answer"] }),
				record({ content: ["after the follow-up"] }),
			],
			[],
			{ "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000 },
		);
		session = built.session;
		let queued: Promise<void> | undefined;
		// While the remote run streams, an extension queues a follow-up: it inherits the run's token.
		built.agent.subscribe(event => {
			if (event.type !== "turn_start" || queued) return;
			queued = current().sendCustomMessage(
				{ customType: "extension-note", content: "extension follow-up", display: true },
				{ triggerTurn: true, origin: "external" },
			);
		});
		const retried = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_end") retried.resolve();
		});
		await session.sendUserMessage("remote prompt", { sdkRunCapability: createSdkRunCapability("remote-retry") });
		await queued;
		await retried.promise;
		await session.waitForIdle();
		// The failed attempt, its retry and the turn that takes the extension follow-up are all the
		// remote run's: each reads as remote.
		expect(atCall).toEqual([true, true, true]);
	});

	for (const route of ["ordinary retry", "fallback-chain retry"] as const)
		it(`keeps the embedding's own run remote through an ${route} after a remote steer joined it`, async () => {
			await steeredRetry(route);
		});

	async function steeredRetry(route: "ordinary retry" | "fallback-chain retry"): Promise<void> {
		const atCall: boolean[] = [];
		const current = () => session!;
		const record =
			(response: MockResponse): MockHandler =>
			() => {
				atCall.push(current().isSdkRunActive);
				return response;
			};
		const toolStarted = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Waits for the test",
			parameters: z.object({}),
			async execute() {
				toolStarted.resolve();
				await gate.promise;
				return { content: [{ type: "text", text: "waited" }] };
			},
		};
		const built = buildSession(
			0,
			[
				record({ content: [{ type: "toolCall", name: "wait", arguments: {} }] }),
				// The turn the steer opens fails with a retryable provider error.
				record({ throw: "503 service unavailable: overloaded_error retry-after-ms=5" }),
				record({ content: ["retried answer"] }),
				record({ content: ["local answer"] }),
			],
			[tool],
			{
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 5_000,
				...(route === "fallback-chain retry" ? { "fallback.maxAttempts": 2 } : {}),
			},
		);
		session = built.session;
		if (route === "fallback-chain retry") {
			// A managed fallback chain: the failed attempt is retried on the next model.
			const primary = getBundledModel("anthropic", "claude-sonnet-4-5");
			const fallback = getBundledModel("openai", "gpt-4o-mini");
			if (!primary || !fallback) throw new Error("Expected bundled test models");
			authStorage.setRuntimeApiKey("openai", "openai-test-key");
			session.setConfiguredModelChain(
				"default",
				[`${primary.provider}/${primary.id}`, `${fallback.provider}/${fallback.id}`],
				"test",
			);
		}
		const retried = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_end") retried.resolve();
		});
		// The embedding's own run (no SDK token); a remote client steers into it while the tool runs.
		const own = session.prompt("own prompt");
		await toolStarted.promise;
		await session.sendUserMessage("remote steer", {
			deliverAs: "steer",
			sdkRunCapability: createSdkRunCapability("remote-steer-retry"),
		});
		gate.resolve();
		await own;
		await retried.promise;
		await session.waitForIdle();
		// The failed turn and its retry carry the steer's remote input; nothing is queued any more.
		expect(atCall).toEqual([false, true, true]);
		expect(session.isSdkRunActive).toBe(false);
		// The logical run ended: the embedding's next run is local.
		await session.prompt("local prompt");
		await session.waitForIdle();
		expect(atCall).toEqual([false, true, true, false]);
	}

	it("keeps the embedding's own run remote through a TTSR resume after a remote steer joined it", async () => {
		const atCall: boolean[] = [];
		const current = () => session!;
		const record =
			(response: MockResponse): MockHandler =>
			() => {
				atCall.push(current().isSdkRunActive);
				return response;
			};
		const toolStarted = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Waits for the test",
			parameters: z.object({}),
			async execute() {
				toolStarted.resolve();
				await gate.promise;
				return { content: [{ type: "text", text: "waited" }] };
			},
		};
		const ttsrManager = new TtsrManager({ interruptMode: "always", contextMode: "keep" });
		ttsrManager.addRule({
			name: "no-danger",
			path: "/tmp/no-danger.md",
			content: "Never pass --danger.",
			condition: ["--danger"],
			scope: ["text"],
			repeatMode: "once",
			_source: { provider: "test", providerName: "test", path: "/tmp/no-danger.md", level: "project" },
		});
		const built = buildSession(
			0,
			[
				record({ content: [{ type: "toolCall", name: "wait", arguments: {} }] }),
				// The turn the steer opens streams text an interrupting rule matches.
				record({ content: ["about to pass --danger"] }),
				record({ content: ["resumed answer"] }),
				record({ content: ["local answer"] }),
			],
			[tool],
			{},
			ttsrManager,
		);
		session = built.session;
		let interrupted = false;
		session.subscribe(event => {
			if (event.type === "ttsr_triggered") interrupted = true;
		});
		// The embedding's own run (no SDK token); a remote client steers into it while the tool runs.
		const own = session.prompt("own prompt");
		await toolStarted.promise;
		await session.sendUserMessage("remote steer", {
			deliverAs: "steer",
			sdkRunCapability: createSdkRunCapability("remote-steer-ttsr"),
		});
		gate.resolve();
		await own;
		await session.waitForIdle();
		expect(interrupted).toBe(true);
		// The interrupted turn and its resume carry the steer's remote input.
		expect(atCall).toEqual([false, true, true]);
		expect(session.isSdkRunActive).toBe(false);
		// The logical run ended: the embedding's next run is local.
		await session.prompt("local prompt");
		await session.waitForIdle();
		expect(atCall).toEqual([false, true, true, false]);
	});

	/** A tool that waits for the test, or for the run to be aborted. */
	function waitingTool() {
		const started = Promise.withResolvers<void>();
		const tool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Waits for the test",
			parameters: z.object({}),
			async execute(_toolCallId, _params, signal) {
				started.resolve();
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await aborted.promise;
				return { content: [{ type: "text", text: "stopped" }] };
			},
		};
		return { tool, started: started.promise };
	}

	it("reads false when cancel-and-submit sends an extension follow-up that inherited a remote run's token", async () => {
		const waiting = waitingTool();
		const built = buildSession(
			0,
			[{ content: [{ type: "toolCall", name: "wait", arguments: {} }] }, { content: ["sent now"] }],
			[waiting.tool],
		);
		session = built.session;
		// A remote run waits in a tool; an extension queues a follow-up meanwhile, inheriting its token.
		const remote = session.sendUserMessage("remote prompt", {
			sdkRunCapability: createSdkRunCapability("remote-cancel"),
		});
		await waiting.started;
		// Queued with a display entry, as the UI queues a custom message while a run streams.
		const tag = session.enqueueCustomMessageDisplay("extension follow-up", "followUp");
		await session.sendCustomMessage(
			{
				customType: "extension-note",
				content: "extension follow-up",
				display: true,
				details: { __pendingDisplayTag: tag },
			},
			{ triggerTurn: true, origin: "external" },
		);
		const entry = session.getQueuedMessageEntries().find(candidate => candidate.text === "extension follow-up");
		if (!entry) throw new Error("Expected the extension follow-up to be queued");
		// The user sends that entry now: it replaces the remote run as a run of its own.
		expect(await session.cancelAndSubmit(entry.text, { queuedEntryId: entry.id })).toEqual({ kind: "submitted" });
		await remote.catch(() => {});
		await session.waitForIdle();
		expect(built.atRunStart).toEqual([true, false]);
	});

	it("reads true when cancel-and-submit sends a remote client's queued follow-up", async () => {
		const waiting = waitingTool();
		const built = buildSession(
			0,
			[{ content: [{ type: "toolCall", name: "wait", arguments: {} }] }, { content: ["sent now"] }],
			[waiting.tool],
		);
		session = built.session;
		// The embedding's own run waits in a tool; a remote client queues a follow-up meanwhile.
		const own = session.prompt("own prompt");
		await waiting.started;
		await session.sendUserMessage("remote follow-up", {
			deliverAs: "followUp",
			sdkRunCapability: createSdkRunCapability("remote-follow-up"),
		});
		const entry = session.getQueuedMessageEntries().find(candidate => candidate.text === "remote follow-up");
		if (!entry) throw new Error("Expected the remote follow-up to be queued");
		expect(await session.cancelAndSubmit(entry.text, { queuedEntryId: entry.id })).toEqual({ kind: "submitted" });
		await own.catch(() => {});
		await session.waitForIdle();
		expect(built.atRunStart).toEqual([false, true]);
	});

	it("reads false for a local run after a remote run and a background delivery", async () => {
		const built = buildSession(3);
		session = built.session;
		await session.sendUserMessage("remote prompt", { sdkRunCapability: createSdkRunCapability("remote-then-idle") });
		await session.waitForIdle();
		// A background result delivered while idle (an async job's), then the embedding's own prompt.
		session.yieldQueue.register<string>("background", {
			build: entries => ({ role: "user", content: entries.join("\n"), timestamp: Date.now() }),
		});
		session.yieldQueue.enqueue("background", "background result");
		await session.waitForIdle();
		await session.prompt("own prompt");
		await session.waitForIdle();
		expect(built.mock.calls).toHaveLength(3);
		expect(built.atRunStart).toEqual([true, false, false]);
		expect(session.isSdkRunActive).toBe(false);
	});
});
