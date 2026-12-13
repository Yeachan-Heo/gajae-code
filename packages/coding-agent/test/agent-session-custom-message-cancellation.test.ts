import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@gajae-code/agent-core";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { z } from "zod";

describe("custom message steer cancellation (review P2 issue #7321)", () => {
	setDefaultTimeout(60_000);

	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-custom-message-cancel-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		authStorage.close();
		tempDir.removeSync();
	});

	const echoSchema = z.object({ value: z.string() });
	type EchoParams = z.infer<typeof echoSchema>;

	function buildSession(
		responses: Array<{ content: unknown }>,
		tool: AgentTool<typeof echoSchema, EchoParams>,
		settings = Settings.isolated({ "compaction.enabled": false }),
		sessionManager = SessionManager.inMemory(),
	): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model to exist");
		const mock = createMockModel({ responses } as any);
		const agent = new Agent({
			getApiKey: provider => `${provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [tool], messages: [] },
			streamFn: mock.stream,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		return new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
	}

	it("cancels an admitted custom steer when its preflight signal aborts", async () => {
		// When a custom message is admitted as a steer and the preflight signal aborts,
		// the steer should be cancelled and not executed.
		const gate = Promise.withResolvers<void>();
		const toolStarted = Promise.withResolvers<void>();
		const blockingTool: AgentTool<typeof echoSchema, EchoParams> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute() {
				toolStarted.resolve();
				await gate.promise;
				return { content: [{ type: "text", text: "done" }] };
			},
		};

		session = buildSession(
			[
				{ content: [{ type: "toolCall", name: "echo", arguments: { value: "first" } }] },
				{ content: ["first answer"] },
			],
			blockingTool,
		);

		const controller = new AbortController();
		const promptDone = session.prompt("first task");
		await toolStarted.promise;

		// Send a custom message as a steer with a cancellation signal
		const sendDone = session.sendCustomMessage(
			{ customType: "test-custom-steer", content: "this should be cancelled", display: false },
			{ deliverAs: "steer", preflightSignal: controller.signal },
		);

		// Verify the steer was admitted (in steering queue)
		const steeringBefore = session.agent.snapshotSteering();
		expect(steeringBefore.length).toBeGreaterThan(0);

		// Abort the preflight signal
		controller.abort();
		await sendDone;

		// Verify the steer was cancelled (removed from steering queue)
		const steeringAfter = session.agent.snapshotSteering();
		expect(steeringAfter).toHaveLength(0);

		gate.resolve();
		await promptDone;
		await session.waitForIdle();
	});

	it("cancels a custom steer follow-up when its preflight signal aborts before acceptance", async () => {
		// When a custom message is not admitted (session is idle)
		// and becomes a follow-up, and the preflight signal aborts before the follow-up
		// is promoted, the follow-up should be cancelled.
		const blockingTool: AgentTool<typeof echoSchema, EchoParams> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute() {
				return { content: [{ type: "text", text: "simple answer" }] };
			},
		};

		session = buildSession([{ content: ["simple answer"] }], blockingTool);

		const controller = new AbortController();

		// Session is idle, so the steer will not be admitted and becomes a follow-up
		const sendDone = session.sendCustomMessage(
			{ customType: "test-custom-follow-up", content: "this follow-up should be cancelled", display: false },
			{ deliverAs: "steer", preflightSignal: controller.signal },
		);

		// Verify the follow-up was queued (not admitted as a steer since session is idle)
		const followUpBefore = session.agent.snapshotFollowUp();
		expect(followUpBefore.length).toBeGreaterThan(0);

		// Abort the preflight signal
		controller.abort();
		await expect(sendDone).rejects.toMatchObject({ code: "busy" });

		// Verify the follow-up was cancelled (removed from follow-up queue)
		const followUpAfter = session.agent.snapshotFollowUp();
		expect(followUpAfter).toHaveLength(0);
		await session.waitForIdle();
	});

	it("executes admitted custom steer when no preflight signal is provided", async () => {
		// Without a preflight signal, the custom steer should execute normally
		const gate = Promise.withResolvers<void>();
		const toolStarted = Promise.withResolvers<void>();
		const blockingTool: AgentTool<typeof echoSchema, EchoParams> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: echoSchema,
			async execute() {
				toolStarted.resolve();
				await gate.promise;
				return { content: [{ type: "text", text: "done" }] };
			},
		};

		session = buildSession(
			[
				{ content: [{ type: "toolCall", name: "echo", arguments: { value: "first" } }] },
				{ content: ["first answer"] },
			],
			blockingTool,
		);

		const promptDone = session.prompt("first task");
		await toolStarted.promise;

		// Send a custom message as a steer WITHOUT a cancellation signal
		const sendDone = session.sendCustomMessage(
			{ customType: "test-custom-steer", content: "this should NOT be cancelled", display: false },
			{ deliverAs: "steer" },
		);

		// Verify the steer was admitted
		const steeringBefore = session.agent.snapshotSteering();
		expect(steeringBefore.length).toBeGreaterThan(0);

		await sendDone;

		// Since there's no cancellation, the steer should still be in the queue
		gate.resolve();
		await promptDone;
		await session.waitForIdle();
	});
});
