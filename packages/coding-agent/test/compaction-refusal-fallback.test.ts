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
import { CompactionCancelledError } from "@gajae-code/agent-core/compaction";
import type { AssistantMessage, Model, Usage } from "@gajae-code/ai";
import * as ai from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import {
	mintProviderSafetyStop,
	PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
	PROVIDER_SAFETY_STOP_ADAPTER_INVOCATION,
} from "../../ai/src/adapter-internals/provider-safety-stop";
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

	async function createSession(
		order: "codex-first" | "anthropic-first" | "openai-responses-first" = "codex-first",
		configureModels?: (modelsPath: string) => Promise<void>,
	) {
		const codexModel = getBundledModel("openai-codex", "gpt-5.4-mini");
		const anthropicModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		const openAIResponsesModel = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses"> | undefined;
		if (!codexModel || !anthropicModel || !openAIResponsesModel) {
			throw new Error("Expected bundled test models to exist");
		}
		const [currentModel, fallbackModel] =
			order === "codex-first"
				? [codexModel, anthropicModel]
				: order === "openai-responses-first"
					? [openAIResponsesModel, anthropicModel]
					: [anthropicModel, codexModel];

		// Remote compaction stays off so an OpenAI candidate runs the same local
		// summary calls as every other candidate instead of a network request.
		const settings = Settings.isolated({ "compaction.keepRecentTokens": 1, "compaction.remoteEnabled": false });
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
		authStorage.setRuntimeApiKey(codexModel.provider, "codex-token");
		authStorage.setRuntimeApiKey(anthropicModel.provider, "anthropic-token");
		authStorage.setRuntimeApiKey(openAIResponsesModel.provider, "openai-token");
		const modelsPath = path.join(tempDir.path(), "models.yml");
		await configureModels?.(modelsPath);
		modelRegistry = new ModelRegistry(authStorage, modelsPath);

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

		return { currentModel, fallbackModel, settings };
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

	function refusalResponse(
		model: Model,
		errorMessage = REFUSAL_MESSAGE,
		options: { authenticated?: boolean; errorKind?: "provider_safety_stop" } = {},
	): AssistantMessage {
		const response: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: makeUsage(),
			stopReason: "error",
			errorMessage,
			...(options.authenticated === false && options.errorKind === undefined
				? {}
				: { errorKind: "provider_safety_stop" }),
			timestamp: Date.now(),
		};
		if (options.authenticated !== false) {
			mintProviderSafetyStop(
				response,
				"refusal",
				PROVIDER_SAFETY_STOP_ADAPTER_CAPABILITY,
				undefined,
				PROVIDER_SAFETY_STOP_ADAPTER_INVOCATION,
			);
		}
		return response;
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

	it("does not fall back for an unauthenticated custom-provider refusal label", async () => {
		const { currentModel, fallbackModel } = await createSession();
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			if (model.provider === currentModel.provider) {
				return refusalResponse(model, REFUSAL_MESSAGE, { authenticated: false }) as never;
			}
			return summaryResponse(model, "fallback summary") as never;
		});

		const error = await session.compact().catch(err => err);

		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("SummarizationProviderError");
		const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
		expect(providers.filter(provider => provider === fallbackModel.provider)).toHaveLength(0);
	});

	it("does not fall back for an unauthenticated custom-provider safety-stop error kind", async () => {
		const { currentModel, fallbackModel } = await createSession();
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			if (model.provider === currentModel.provider) {
				return refusalResponse(model, REFUSAL_MESSAGE, {
					authenticated: false,
					errorKind: "provider_safety_stop",
				}) as never;
			}
			return summaryResponse(model, "fallback summary") as never;
		});

		const error = await session.compact().catch(err => err);

		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("SummarizationProviderError");
		const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
		expect(providers.filter(provider => provider === fallbackModel.provider)).toHaveLength(0);
	});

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

	it("treats a completed Responses refusal part as a refusal and compacts with the next candidate", async () => {
		const { currentModel, fallbackModel } = await createSession("openai-responses-first");
		const refusalText = "I cannot help with that.";
		const messageItem = {
			type: "message",
			id: "msg_refusal",
			role: "assistant",
			status: "completed",
			content: [{ type: "refusal", refusal: refusalText }],
		};
		const sse = `${[
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { ...messageItem, status: "in_progress", content: [] },
			},
			{
				type: "response.content_part.added",
				output_index: 0,
				item_id: "msg_refusal",
				content_index: 0,
				part: { type: "refusal", refusal: "" },
			},
			{
				type: "response.refusal.delta",
				output_index: 0,
				item_id: "msg_refusal",
				content_index: 0,
				delta: refusalText,
			},
			{ type: "response.output_item.done", output_index: 0, item: messageItem },
			{
				type: "response.completed",
				response: {
					id: "resp_refusal",
					status: "completed",
					output: [messageItem],
					usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
				},
			},
		]
			.map(event => `data: ${JSON.stringify(event)}`)
			.join("\n\n")}\n\n`;
		const previousFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(sse, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			})) as unknown as typeof fetch;
		const originalCompleteSimple = ai.completeSimple;
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async (...args) => {
			const [model] = args;
			if (model.provider === currentModel.provider) return originalCompleteSimple(...args);
			return summaryResponse(model, "fallback summary") as never;
		});
		try {
			const result = await session.compact();

			expect(result.summary).toContain("fallback summary");
			expect(result.summary).not.toContain(refusalText);
			const compactionEntry = session.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			expect(compactionEntry?.type).toBe("compaction");
			if (compactionEntry?.type === "compaction") {
				expect(compactionEntry.summary).toContain("fallback summary");
				expect(compactionEntry.summary).not.toContain(refusalText);
			}
			const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
			expect(providers).toContain(currentModel.provider);
			expect(providers).toContain(fallbackModel.provider);
		} finally {
			globalThis.fetch = previousFetch;
		}
	});

	it("falls back through the ordered default-role chain when the active model refuses", async () => {
		const { currentModel, fallbackModel, settings } = await createSession();
		settings.setModelRole("default", [
			`${currentModel.provider}/${currentModel.id}`,
			`${fallbackModel.provider}/${fallbackModel.id}`,
		]);
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			if (model.provider === currentModel.provider) {
				return refusalResponse(model) as never;
			}
			return summaryResponse(model, "ordered chain fallback summary") as never;
		});

		const result = await session.compact();

		expect(result.summary).toContain("ordered chain fallback summary");
		const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
		expect(providers.filter(provider => provider === currentModel.provider)).toHaveLength(1);
		expect(providers.filter(provider => provider === fallbackModel.provider).length).toBeGreaterThan(0);
	});

	it("redacts the refused candidate's attempted key from the substitution notice", async () => {
		const { currentModel } = await createSession();
		const echoedKey = "ABCD-EFGH-IJKL-MNOP";
		authStorage.setRuntimeApiKey(currentModel.provider, echoedKey);
		const events: Array<{ type: string; source?: string; message?: string }> = [];
		session.subscribe(event => events.push(event as (typeof events)[number]));

		vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			if (model.provider === currentModel.provider) {
				return refusalResponse(model, `Refusal (reasoning_extraction): blocked ${echoedKey}`) as never;
			}
			return summaryResponse(model, "fallback summary") as never;
		});

		await session.compact();

		const substitution = events.find(
			event => event.type === "notice" && event.source === "compaction-recovery" && event.message,
		);
		expect(substitution?.message).toBeDefined();
		expect(substitution?.message).not.toContain(echoedKey);
		expect(substitution?.message).toContain("credential details withheld");
	});

	it("skips a maintenance-ineligible fallback candidate and reaches the next text model", async () => {
		const { currentModel, fallbackModel, settings } = await createSession("codex-first", async modelsPath => {
			await Bun.write(
				modelsPath,
				[
					"providers:",
					"  devin:",
					"    baseUrl: acp://devin-cli",
					"    apiKey: devin-token",
					"    api: devin-acp",
					"    models:",
					"      - id: swe-2-max",
					"        name: SWE-2 Max",
					"        reasoning: false",
					"        contextWindow: 200000",
					"        maxTokens: 32768",
					"        input: [text]",
					"        output: [text]",
				].join("\n"),
			);
		});
		settings.setModelRole("default", ["devin/swe-2-max", `${fallbackModel.provider}/${fallbackModel.id}`]);
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			if (model.api === "devin-acp") {
				throw new Error("agent-level provider rejects maintenance calls");
			}
			if (model.provider === currentModel.provider) {
				return refusalResponse(model) as never;
			}
			return summaryResponse(model, "fallback summary") as never;
		});

		const result = await session.compact();

		expect(result.summary).toContain("fallback summary");
		const apis = completeSpy.mock.calls.map(call => (call[0] as Model).api);
		expect(apis).not.toContain("devin-acp");
		expect(apis.filter(api => api === currentModel.api)).toHaveLength(1);
		expect(completeSpy.mock.calls.some(call => (call[0] as Model).provider === fallbackModel.provider)).toBe(true);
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

	it("surfaces the first refusal when later candidates refuse with a different message", async () => {
		const { currentModel, fallbackModel } = await createSession();
		const firstRefusal = "Refusal (reasoning_extraction): first candidate refused.";
		const laterRefusal = "Refusal (cyber): later candidate refused.";

		vi.spyOn(ai, "completeSimple").mockImplementation(
			async model =>
				refusalResponse(model, model.provider === currentModel.provider ? firstRefusal : laterRefusal) as never,
		);

		const error = await session.compact().catch(err => err);

		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("SummarizationRefusedError");
		const message = (error as Error).message;
		expect(message.startsWith(`Summarization failed: ${firstRefusal}`)).toBe(true);
		expect(message).toContain(`Fallback candidate ${fallbackModel.provider}/${fallbackModel.id} also refused: `);
		expect(message).toContain(laterRefusal);
	});

	it("redacts attempted credentials from every refusal in the exhausted-chain error", async () => {
		const { currentModel, fallbackModel } = await createSession();
		const firstKey = "ABCD-EFGH-IJKL-MNOP";
		const laterKey = "QRST-UVWX-YZ12-3456";
		authStorage.setRuntimeApiKey(currentModel.provider, firstKey);
		authStorage.setRuntimeApiKey(fallbackModel.provider, laterKey);

		vi.spyOn(ai, "completeSimple").mockImplementation(
			async model =>
				refusalResponse(
					model,
					model.provider === currentModel.provider
						? "Refusal (reasoning_extraction): first candidate refused."
						: `Refusal (cyber): blocked ${firstKey} and ${laterKey}`,
				) as never,
		);

		const error = await session.compact().catch(err => err);

		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("SummarizationRefusedError");
		const message = (error as Error).message;
		expect(message).toContain("Refusal (reasoning_extraction)");
		expect(message).toContain(`Fallback candidate ${fallbackModel.provider}/${fallbackModel.id} also refused:`);
		expect(message).not.toContain(firstKey);
		expect(message).not.toContain(laterKey);
	});

	it("propagates the compaction signal into fallback credential resolution and cancels promptly", async () => {
		const { currentModel, fallbackModel } = await createSession();
		const lookupStarted = Promise.withResolvers<AbortSignal | undefined>();
		const originalGetApiKey = modelRegistry.getApiKeyWithCredentialRowId.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getApiKeyWithCredentialRowId").mockImplementation(async (model, sessionId, options) => {
			if (model.provider !== fallbackModel.provider) return originalGetApiKey(model, sessionId, options);
			lookupStarted.resolve(options?.signal);
			const { promise, reject } = Promise.withResolvers<{
				apiKey: string | undefined;
				credentialRowId: number | undefined;
			}>();
			const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
			if (options?.signal?.aborted) {
				abort();
			} else {
				options?.signal?.addEventListener("abort", abort, { once: true });
			}
			return promise;
		});
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			if (model.provider === currentModel.provider) {
				return refusalResponse(model) as never;
			}
			throw new Error("cancelled compaction must not call the fallback provider");
		});

		const compaction = session.compact();
		const lookupSignal = await lookupStarted.promise;
		expect(lookupSignal).toBeDefined();
		expect(lookupSignal?.aborted).toBe(false);
		session.abortCompaction();
		const error = await compaction.catch(err => err);

		expect(error).toBeInstanceOf(CompactionCancelledError);
		expect(completeSpy.mock.calls.map(call => (call[0] as Model).provider)).toEqual([currentModel.provider]);
	});

	it("waits for the refused candidate's concurrent split-turn summary before trying the next candidate", async () => {
		const { currentModel, fallbackModel } = await createSession("anthropic-first");
		const sibling = { settled: false, settle: () => {} };
		let siblingSettledWhenFallbackStarted: boolean | undefined;

		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context, options) => {
			if (model.provider === fallbackModel.provider) {
				siblingSettledWhenFallbackStarted ??= sibling.settled;
				return summaryResponse(model, "fallback summary") as never;
			}
			if (!JSON.stringify(context).includes("This is the PREFIX of a turn")) {
				return refusalResponse(model) as never;
			}
			// The turn-prefix request of the refused candidate is still streaming
			// when the history request is refused; it winds down one timer tick
			// after its request signal aborts.
			const { promise, resolve } = Promise.withResolvers<AssistantMessage>();
			sibling.settle = () => {
				sibling.settled = true;
				resolve({ ...refusalResponse(model), stopReason: "aborted", errorMessage: undefined });
			};
			options?.signal?.addEventListener("abort", () => setTimeout(() => sibling.settle(), 5), { once: true });
			return (await promise) as never;
		});

		try {
			const result = await session.compact();

			expect(result.summary).toContain("fallback summary");
			// Both split-turn summaries of the refused candidate were in flight.
			const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
			expect(providers.filter(provider => provider === currentModel.provider)).toHaveLength(2);
			expect(siblingSettledWhenFallbackStarted).toBe(true);
		} finally {
			sibling.settle();
		}
	});

	it("preserves the refusal when the fallback pin becomes unavailable during compaction", async () => {
		const { currentModel, fallbackModel } = await createSession();
		authStorage.removeRuntimeApiKey(fallbackModel.provider);
		await authStorage.set(fallbackModel.provider, { type: "api_key", key: "anthropic-token" });
		const completeSpy = vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			authStorage.markSessionCredentialUnavailable(session.credentialSessionId, fallbackModel.provider, {
				kind: "id",
				value: "999",
			});
			return refusalResponse(model) as never;
		});

		const error = await session.compact().catch(err => err);
		expect(error.name).toBe("SummarizationRefusedError");
		expect(error.message).toStartWith(`Summarization failed: ${REFUSAL_MESSAGE}`);
		expect(error.message).toContain(`Selected credential for ${fallbackModel.provider}`);
		expect(completeSpy.mock.calls.map(([model]) => model.provider)).toEqual([currentModel.provider]);
		expect(authStorage.hasSessionCredentialUnavailable(fallbackModel.provider, session.credentialSessionId)).toBe(
			true,
		);
	});

	it("keeps the surfaced refusal when a fallback candidate cannot resolve credentials", async () => {
		const { currentModel, fallbackModel } = await createSession();

		// Replace the fallback runtime key with a stored row whose resolver reports no
		// key: the model stays listed as a candidate because auth exists, but
		// credential resolution fails before any LLM call.
		authStorage.removeRuntimeApiKey(fallbackModel.provider);
		await authStorage.set(fallbackModel.provider, { type: "api_key", key: "anthropic-token" });
		const resolveStored = modelRegistry.getApiKeyWithCredentialRowId.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getApiKeyWithCredentialRowId").mockImplementation(async (model, sessionId, options) => {
			if (model.provider === fallbackModel.provider) return { apiKey: undefined, credentialRowId: undefined };
			return resolveStored(model, sessionId, options);
		});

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
		expect((error as Error).message).toContain(
			`Compaction requires usable credentials for ${fallbackModel.provider}/${fallbackModel.id}`,
		);
		const providers = completeSpy.mock.calls.map(call => (call[0] as Model).provider);
		expect(providers.filter(provider => provider === currentModel.provider)).toHaveLength(1);
		expect(providers.filter(provider => provider === fallbackModel.provider)).toHaveLength(0);
	});
});
