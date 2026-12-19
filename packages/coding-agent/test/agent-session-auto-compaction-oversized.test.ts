import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { SummarizationProviderError } from "@gajae-code/agent-core/compaction";
import { getBundledModel, type Model } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { logger, TempDir } from "@gajae-code/utils";
import { assistantMsg, userMsg } from "./utilities";

describe("AgentSession oversized auto-maintenance guard", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let modelRegistry: ModelRegistry;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-oversized-maintenance-");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model to exist");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey(model.provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		sessionManager = SessionManager.inMemory();
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"retry.enabled": false,
				"todo.reminders": false,
			}),
			modelRegistry,
		});
		session.subscribe(() => {});
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	function appendConversation(seed = "seed"): void {
		for (let i = 0; i < 4; i++) {
			const user = userMsg(`${seed} user ${i}`);
			const assistant = assistantMsg(`${seed} assistant ${i}`);
			session.agent.appendMessage(user);
			sessionManager.appendMessage(user);
			session.agent.appendMessage(assistant);
			sessionManager.appendMessage(assistant);
		}
	}
	function replaceSession(model: Model | undefined, settingsOverrides: Record<string, unknown> = {}): void {
		if (model) authStorage.setRuntimeApiKey(model.provider, "test-key");
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		sessionManager = SessionManager.inMemory();
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"retry.enabled": false,
				"todo.reminders": false,
				...settingsOverrides,
			}),
			modelRegistry,
		});
		session.subscribe(() => {});
	}

	it("skips an unchanged oversized auto-maintenance retry after a context-length failure", async () => {
		appendConversation();
		const events: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") events.push(event);
		});
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockRejectedValue(new Error("prompt is too long: 213462 tokens > 200000 maximum"));

		await session.runIdleCompaction();
		await session.runIdleCompaction();

		// Recovery only tries the active model unless an explicit role fallback is
		// configured. The retry must not start a second attempt with the same
		// unchanged request.
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(events).toHaveLength(2);
		expect(events[0]).toMatchObject({
			errorMessage: expect.stringContaining("prompt is too long"),
			willRetry: false,
		});
		expect(events[0].skipped).toBeUndefined();
		expect(events[1]).toMatchObject({
			skipped: true,
			willRetry: false,
			errorMessage: expect.stringContaining("previous unchanged maintenance request exceeded"),
		});
	});

	it("does not latch the skip when one candidate overflowed but another failed differently", async () => {
		const fallback = getBundledModel("openai-codex", "gpt-5.4-mini");
		if (!fallback) throw new Error("Expected bundled fallback model to exist");
		authStorage.setRuntimeApiKey(fallback.provider, "test-key");
		session.settings.setModelRole("default", `${fallback.provider}/${fallback.id}`);
		appendConversation("multi-candidate");
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockRejectedValueOnce(new Error("prompt is too long: 213462 tokens > 200000 maximum"))
			.mockRejectedValue(new Error("upstream gateway returned 502"));

		await session.runIdleCompaction();
		const callsAfterFirstRun = compactSpy.mock.calls.length;
		await session.runIdleCompaction();

		// The 502 fallback could recover, so the unchanged request is tried again on both candidates.
		expect(callsAfterFirstRun).toBe(2);
		expect(compactSpy).toHaveBeenCalledTimes(4);
	});

	it("withholds every candidate's configured key from the aggregated compaction failure", async () => {
		const fallback = getBundledModel("openai-codex", "gpt-5.4-mini");
		if (!fallback) throw new Error("Expected bundled fallback model to exist");
		authStorage.setRuntimeApiKey("anthropic", "ABCD-EFGH-IJKL-MNOP");
		authStorage.setRuntimeApiKey(fallback.provider, "wxyz-plain-letters");
		session.settings.setModelRole("default", `${fallback.provider}/${fallback.id}`);
		appendConversation("echoed-keys");
		const events: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") events.push(event);
		});
		vi.spyOn(compactionModule, "compact").mockImplementation(async (_preparation, _model, apiKey) => {
			throw new Error(`upstream gateway returned 502\n${apiKey}\nretry later`);
		});

		await session.runIdleCompaction();

		const errorMessage = events.at(-1)?.errorMessage ?? "";
		expect(errorMessage).toContain("2 compaction candidates failed");
		expect(errorMessage).toContain("upstream gateway returned 502 [credential details withheld]");
		for (const secret of ["ABCD", "MNOP", "wxyz", "plain-letters"]) expect(errorMessage).not.toContain(secret);
	});

	it("withholds the failed candidate's key from the fallback substitution notice", async () => {
		const fallback = getBundledModel("openai-codex", "gpt-5.4-mini");
		if (!fallback) throw new Error("Expected bundled fallback model to exist");
		authStorage.setRuntimeApiKey("anthropic", "ABCD-EFGH-IJKL-MNOP");
		authStorage.setRuntimeApiKey(fallback.provider, "fallback-key");
		session.settings.setModelRole("default", `${fallback.provider}/${fallback.id}`);
		appendConversation("notice-key");
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "compaction-recovery" && event.message)
				notices.push(event.message);
		});
		vi.spyOn(compactionModule, "compact").mockImplementation(async (_preparation, _model, apiKey) => {
			throw new Error(`upstream gateway returned 502\n${apiKey}\n\u202Eretry later`);
		});

		await session.runIdleCompaction();

		expect(notices.length).toBeGreaterThan(0);
		for (const notice of notices) {
			for (const secret of ["ABCD", "MNOP"]) expect(notice).not.toContain(secret);
			expect(notice).toContain("upstream gateway returned 502 [credential details withheld]");
		}
	});

	it("latches the skip when every candidate overflowed", async () => {
		const fallback = getBundledModel("openai-codex", "gpt-5.4-mini");
		if (!fallback) throw new Error("Expected bundled fallback model to exist");
		authStorage.setRuntimeApiKey(fallback.provider, "test-key");
		session.settings.setModelRole("default", `${fallback.provider}/${fallback.id}`);
		appendConversation("all-overflow");
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockRejectedValue(new Error("prompt is too long: 213462 tokens > 200000 maximum"));

		await session.runIdleCompaction();
		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(2);
	});

	it("allows a new oversized maintenance attempt after the conversation changes", async () => {
		appendConversation("initial");
		const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("request_too_large"));

		await session.runIdleCompaction();
		await session.runIdleCompaction();

		const user = userMsg("new reduced context boundary");
		session.agent.appendMessage(user);
		sessionManager.appendMessage(user);

		await session.runIdleCompaction();

		expect(compactSpy).toHaveBeenCalledTimes(2);
	});
	it("reports automatic compaction without an active model as a failure event", async () => {
		await session.dispose();
		replaceSession(undefined);
		appendConversation("missing active model");
		const events: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") events.push(event);
		});

		await session.runIdleCompaction();

		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "auto_compaction_end",
			action: "context-full",
			aborted: false,
			willRetry: false,
			errorMessage: expect.stringContaining("No model selected"),
		});
		expect(events[0]?.skipped).toBeUndefined();
	});
	it("does not retry a Kimi Code compaction first-event timeout on the same candidate", async () => {
		const model = getBundledModel("kimi-code", "kimi-k2.5");
		if (!model) throw new Error("Expected bundled Kimi Code model");
		await session.dispose();
		replaceSession(model, {
			"retry.enabled": true,
			"retry.maxRetries": 2,
			"retry.baseDelayMs": 1,
		});
		appendConversation("Kimi compaction timeout");
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation((_preparation, candidate) =>
				Promise.reject(
					new Error(
						candidate.provider === "kimi-code"
							? "Summarization failed: Provider stream timed out while waiting for the first event"
							: "terminal compaction failure",
					),
				),
			);

		await session.runIdleCompaction();

		const matchingCalls = compactSpy.mock.calls.filter(([, candidate]) => candidate.id === model.id);
		expect(matchingCalls).toHaveLength(1);
	});
	it("does not retry exported Alibaba Token Plan compaction timeout wrappers for the same candidate", async () => {
		const responsesModel = getBundledModel("alibaba-token-plan", "qwen3.8-max-preview");
		const completionsModel = getBundledModel("alibaba-token-plan", "deepseek-v4-pro");
		if (!responsesModel || !completionsModel) throw new Error("Expected bundled Alibaba Token Plan models");
		const cases = [
			{
				model: responsesModel,
				timeoutMessage: "Provider stream timed out while waiting for the first event",
				prefix: "Summarization failed",
			},
			{
				model: completionsModel,
				timeoutMessage: "Provider stream timed out while waiting for the first event",
				prefix: "Turn prefix summarization failed",
			},
		] as const;
		await session.dispose();
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const compactSpy = vi.spyOn(compactionModule, "compact");

		for (const testCase of cases) {
			replaceSession(testCase.model, {
				"retry.enabled": true,
				"retry.maxRetries": 2,
				"retry.baseDelayMs": 1,
			});
			appendConversation(`Alibaba ${testCase.model.api}`);
			const events: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
			session.subscribe(event => {
				if (event.type === "auto_compaction_end") events.push(event);
			});
			const wrapper = `${testCase.prefix}: ${testCase.timeoutMessage}`;
			compactSpy.mockClear();
			compactSpy.mockImplementation((_preparation, candidate) =>
				Promise.reject(new Error(candidate.id === testCase.model.id ? wrapper : "terminal compaction failure")),
			);

			await session.runIdleCompaction();

			const matchingCalls = compactSpy.mock.calls.filter(([, candidate]) => candidate.id === testCase.model.id);
			expect(matchingCalls).toHaveLength(1);
			expect(compactSpy.mock.calls.length).toBe(matchingCalls.length);
			expect(waitSpy).not.toHaveBeenCalled();
			expect(events).toHaveLength(1);
			expect(events[0]).toMatchObject({ willRetry: false });
			waitSpy.mockClear();
			if (testCase !== cases.at(-1)) await session.dispose();
		}
	});

	it("keeps cross-API Alibaba compaction timeout wrappers retryable", async () => {
		const model = getBundledModel("alibaba-token-plan", "qwen3.8-max-preview");
		if (!model) throw new Error("Expected bundled Alibaba Token Plan model");
		await session.dispose();
		replaceSession(model, {
			"retry.enabled": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
		});
		appendConversation("cross-API Alibaba compaction retry");
		const wrongApiWrapper =
			"Summarization failed: OpenAI completions stream timed out while waiting for the first event";
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation((_preparation, candidate) =>
				Promise.reject(new Error(candidate.id === model.id ? wrongApiWrapper : "terminal compaction failure")),
			);
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		await session.runIdleCompaction();

		const matchingCalls = compactSpy.mock.calls.filter(([, candidate]) => candidate.id === model.id);
		expect(matchingCalls.length).toBeGreaterThan(1);
		expect(waitSpy).toHaveBeenCalled();
	});
	it("retains auto-compaction retries for unrelated or near-miss timeout wrappers", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled Anthropic test model");
		await session.dispose();
		replaceSession(model, {
			"retry.enabled": true,
			"retry.maxRetries": 1,
			"retry.baseDelayMs": 1,
		});
		appendConversation("unrelated compaction retry");
		const events: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") events.push(event);
		});
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation((_preparation, candidate) =>
				Promise.reject(
					new Error(
						candidate.id === model.id
							? "Summarization failed: Anthropic stream timed out while waiting for the first event"
							: "terminal compaction failure",
					),
				),
			);
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);

		await session.runIdleCompaction();

		const matchingCalls = compactSpy.mock.calls.filter(([, candidate]) => candidate.id === model.id);
		expect(matchingCalls.length).toBeGreaterThan(1);
		expect(waitSpy).toHaveBeenCalled();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ willRetry: false });
	});
	it("logs each failed candidate's structured status and provider diagnostic even when the displayed aggregate masks it", async () => {
		appendConversation("masked candidate failure");
		const events: Extract<AgentSessionEvent, { type: "auto_compaction_end" }>[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") events.push(event);
		});
		// A multi-line provider error: the display scrubber replaces the whole reason
		// with a placeholder, so the log is the only place the cause survives.
		vi.spyOn(compactionModule, "compact").mockRejectedValue(
			new SummarizationProviderError("Summarization", {
				errorMessage:
					'400 {"type":"error","error":{"type":"invalid_request_error","message":"thinking blocks cannot be modified"}}\nrequest-id: req_1',
				errorStatus: 400,
				providerDiagnostic: {
					category: "invalid_request",
					httpStatus: 400,
					code: "invalid_request_error",
					evidence: "structured_code",
				},
			}),
		);
		const warnSpy = vi.spyOn(logger, "warn");

		await session.runIdleCompaction();

		expect(events).toHaveLength(1);
		const candidateLogs = warnSpy.mock.calls.filter(([message]) => message === "Auto-compaction candidate failed");
		expect(candidateLogs).toHaveLength(1);
		expect(candidateLogs[0]![1]).toEqual({
			model: `${session.model!.provider}/${session.model!.id}`,
			category: "provider_error",
			status: 400,
			providerCategory: "invalid_request",
			providerCode: "invalid_request_error",
		});
	});

	it("keeps the structured status when the provider message carries no status", async () => {
		appendConversation("prose-only candidate failure");
		vi.spyOn(compactionModule, "compact").mockRejectedValue(
			new SummarizationProviderError("Summarization", {
				errorMessage: "You have hit your ChatGPT usage limit. Try again later.",
				errorStatus: 429,
			}),
		);
		const warnSpy = vi.spyOn(logger, "warn");

		await session.runIdleCompaction();

		const candidateLogs = warnSpy.mock.calls.filter(([message]) => message === "Auto-compaction candidate failed");
		expect(candidateLogs.length).toBeGreaterThan(0);
		expect(candidateLogs[0]![1]).toMatchObject({ status: 429 });
	});

	it("never logs provider-controlled text from a candidate failure", async () => {
		appendConversation("sensitive candidate failure");
		const apiKey = "sk-ant-api03-echoedEchoedEchoedEchoed";
		// An unknown error-shaped token and a forged diagnostic field must not reach the log.
		const forged = Object.assign(
			new Error(
				`401 {"type":"error","error":{"type":"private_project_name_error","message":"invalid key for customer jane.doe@example.com"}}\nx-api-key: ${apiKey}\nAuthorization: Basic dXNlcjpodW50ZXIy\n{"password":"hunter2"}`,
			),
			{ providerDiagnostic: { category: "auth", code: "private_project_name_error", evidence: "structured_code" } },
		);
		const typed = new SummarizationProviderError("Summarization", {
			errorMessage: forged.message,
			errorStatus: 401,
			providerDiagnostic: { category: "auth", code: "private_project_name_error", evidence: "structured_code" },
		});
		const warnSpy = vi.spyOn(logger, "warn");

		for (const failure of [forged, typed]) {
			vi.spyOn(compactionModule, "compact").mockRejectedValue(failure);
			warnSpy.mockClear();
			appendConversation(`sensitive ${failure.name}`);
			await session.runIdleCompaction();

			const candidateLogs = warnSpy.mock.calls.filter(([message]) => message === "Auto-compaction candidate failed");
			expect(candidateLogs).toHaveLength(1);
			const logged = JSON.stringify(candidateLogs[0]![1]);
			for (const secret of [
				apiKey,
				"dXNlcjpodW50ZXIy",
				"hunter2",
				"jane.doe@example.com",
				"invalid key",
				"private_project_name_error",
			]) {
				expect(logged).not.toContain(secret);
			}
		}
	});
});
