/**
 * Manual compaction walks a candidate chain: the session model, then each
 * role-based fallback. A provider refusal of the summarization call
 * ("Refusal (reasoning_extraction): ..." / provider safety stop) is
 * deterministic for the submitted history, so the chain must move to the next
 * candidate instead of failing compaction on the first refusal (issue #8204).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import type { AssistantMessage, Model, Usage } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { assistantMsg, userMsg } from "./utilities";

const REFUSAL_MESSAGE =
	"Refusal (reasoning_extraction): This request was blocked as it seems to violate the usage policy.";

describe("compaction candidate chain advances on provider refusal (#8204)", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let modelRegistry: ModelRegistry;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-compaction-refusal-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		if (session) {
			await session.dispose();
		}
		authStorage?.close();
		tempDir.removeSync();
	});

	async function createSession() {
		const currentModel = getBundledModel("openai-codex", "gpt-5.4-mini");
		const fallbackModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!currentModel || !fallbackModel) {
			throw new Error("Expected bundled test models to exist");
		}

		const settings = Settings.isolated({ "compaction.keepRecentTokens": 1 });
		settings.setModelRole("default", `${fallbackModel.provider}/${fallbackModel.id}`);

		const agent = new Agent({
			initialState: {
				model: currentModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});

		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey(currentModel.provider, "codex-token");
		authStorage.setRuntimeApiKey(fallbackModel.provider, "anthropic-token");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		session.subscribe(() => {});

		for (const [userText, assistantText] of [
			["first question", "first answer"],
			["second question", "second answer"],
		] as const) {
			const user = userMsg(userText);
			const assistant = assistantMsg(assistantText);
			session.agent.appendMessage(user);
			session.sessionManager.appendMessage(user);
			session.agent.appendMessage(assistant);
			session.sessionManager.appendMessage(assistant);
		}

		return { currentModel, fallbackModel };
	}

	function makeUsage(): Usage {
		return {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
	}

	function refusalResponse(model: Model): AssistantMessage {
		return {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: makeUsage(),
			stopReason: "error",
			errorMessage: REFUSAL_MESSAGE,
			errorKind: "provider_safety_stop",
			timestamp: Date.now(),
		};
	}

	function summaryResponse(model: Model, text: string): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: makeUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}

	it("falls back to the next candidate when the current model refuses the summarization call", async () => {
		const { currentModel, fallbackModel } = await createSession();
		const events: Array<{ type: string; source?: string; message?: string }> = [];
		session.subscribe(event => events.push(event as (typeof events)[number]));

		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			if (model.provider === currentModel.provider) {
				return refusalResponse(model) as never;
			}
			return summaryResponse(model, "fallback summary") as never;
		});

		const result = await session.compact();

		// One refusal on the session model, then the fallback model serves the
		// whole split-turn compaction (history + turn prefix summaries).
		const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
		expect(result.summary).toContain("fallback summary");
		expect(providers[0]).toBe(currentModel.provider);
		expect(providers.filter(provider => provider === currentModel.provider)).toHaveLength(1);
		expect(providers.filter(provider => provider === fallbackModel.provider).length).toBeGreaterThan(0);
		const substitution = events.find(
			event => event.type === "notice" && event.source === "compaction-recovery" && event.message,
		);
		expect(substitution?.message).toContain(
			`Compaction recovery switched model from ${currentModel.provider}/${currentModel.id} to ${fallbackModel.provider}/${fallbackModel.id}`,
		);
		expect(substitution?.message).toContain("Refusal (reasoning_extraction)");
	});

	it("surfaces the refusal after every candidate refused", async () => {
		const { currentModel, fallbackModel } = await createSession();
		const events: Array<{ type: string; source?: string; message?: string }> = [];
		session.subscribe(event => events.push(event as (typeof events)[number]));

		const completeSpy = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(async model => refusalResponse(model) as never);

		const error = await session.compact().catch(err => err);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("Refusal (reasoning_extraction)");
		const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
		expect(providers.filter(provider => provider === currentModel.provider)).toHaveLength(1);
		expect(providers.filter(provider => provider === fallbackModel.provider).length).toBeGreaterThan(0);
		const substitutions = events.filter(event => event.type === "notice" && event.source === "compaction-recovery");
		expect(substitutions).toHaveLength(1);
	});

	it("keeps the surfaced refusal when a fallback candidate cannot resolve credentials", async () => {
		const { currentModel, fallbackModel } = await createSession();

		// Swap the fallback runtime key for a stored credential row, then put
		// that row into quota backoff: the model stays listed as a candidate
		// but credential resolution fails before any LLM call.
		authStorage.removeRuntimeApiKey(fallbackModel.provider);
		await authStorage.set(fallbackModel.provider, { type: "api_key", key: "anthropic-token" });
		await authStorage.invalidateCredentialMatching(fallbackModel.provider, "anthropic-token");

		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			if (model.provider === currentModel.provider) {
				return refusalResponse(model) as never;
			}
			throw new Error("unavailable fallback candidate must not reach the provider");
		});

		const error = await session.compact().catch(err => err);

		// The active model had working credentials and refused the request, so
		// the surfaced failure must still be that refusal, not a credential
		// hint about the fallback that never ran.
		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("SummarizationRefusedError");
		expect((error as Error).message).toContain("Refusal (reasoning_extraction)");
		expect((error as Error).message).toContain(`${fallbackModel.provider}/${fallbackModel.id}`);
		expect((error as Error).message).toContain(`No available stored credential for ${fallbackModel.provider}`);
		const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
		expect(providers.filter(provider => provider === currentModel.provider)).toHaveLength(1);
		expect(providers.filter(provider => provider === fallbackModel.provider)).toHaveLength(0);
	});
});
