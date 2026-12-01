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
import { createMockModel, type MockHandler } from "@gajae-code/ai/providers/mock";
import { TempDir } from "@gajae-code/utils";
import { z } from "zod";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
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
	function buildSession(answers: number, responses?: MockHandler[], tools: AgentTool[] = []) {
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
		const settings = Settings.isolated({ "compaction.enabled": false });
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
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
});
