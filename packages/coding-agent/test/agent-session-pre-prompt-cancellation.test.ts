import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { Snowflake } from "@gajae-code/utils";
import { PromptPreflightCancelledError } from "../src/session/internal/prompt-ingress-refusal";
import { createAssistantMessage } from "./helpers/agent-session-setup";

describe("AgentSession pre-prompt compaction cancellation", () => {
	let tempDir: string;
	let authStorage: AuthStorage | undefined;
	let modelRegistry: ModelRegistry | undefined;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-pre-prompt-cancel-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		await modelRegistry?.dispose();
		authStorage?.close();
		vi.restoreAllMocks();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("rejects with PromptPreflightCancelledError when the preflight aborts during compaction", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic model");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		});
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		const sessionManager = SessionManager.inMemory();
		const hookEntered = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_compact"),
			hasToolResultMediation: vi.fn().mockReturnValue(false),
			emitBeforeAgentStart: vi.fn().mockResolvedValue({}),
			emit: vi.fn(
				async (event: { type?: string; preparation?: { firstKeptEntryId: string; tokensBefore: number } }) => {
					if (event.type !== "session_before_compact") return undefined;
					hookEntered.resolve();
					await releaseHook.promise;
					return {
						compaction: {
							summary: "compacted summary",
							firstKeptEntryId: event.preparation!.firstKeptEntryId,
							tokensBefore: event.preparation!.tokensBefore,
							details: {},
						},
					};
				},
			),
		};
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": true,
				"compaction.strategy": "context-full",
				"compaction.thresholdTokens": 100,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
			}),
			modelRegistry,
			extensionRunner: extensionRunner as never,
		});
		session.agent.emitExternalEvent({
			type: "message_end",
			message: {
				role: "user",
				content: [{ type: "text", text: "older request" }],
				timestamp: Date.now(),
			},
		});
		session.agent.emitExternalEvent({
			type: "message_end",
			message: createAssistantMessage("older response"),
		});
		await session.awaitSessionSettlement();

		const controller = new AbortController();
		const prompt = session.prompt("new request with enough content to trigger pre-prompt compaction ".repeat(20), {
			preflightSignal: controller.signal,
		});
		try {
			await hookEntered.promise;
			controller.abort();
			releaseHook.resolve();
			await expect(prompt).rejects.toBeInstanceOf(PromptPreflightCancelledError);
		} finally {
			releaseHook.resolve();
			await prompt.catch(() => {});
			await session.abort();
		}
	});
});
