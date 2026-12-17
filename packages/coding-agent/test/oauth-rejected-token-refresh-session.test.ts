import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentOptions } from "@gajae-code/agent-core";
import { type AssistantMessage, getBundledModel, type Model, type OAuthCredentials } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as oauth from "@gajae-code/ai/utils/oauth";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { streamAnthropic } from "../../ai/src/providers/anthropic";
import { streamGoogleInteractions } from "../../ai/src/providers/google-interactions";
import { streamKiroCodeWhisperer } from "../../ai/src/providers/kiro-codewhisperer";
import { streamOpenAICompletions } from "../../ai/src/providers/openai-completions";
import { streamOpenAIResponses } from "../../ai/src/providers/openai-responses";
import { streamPiNative } from "../../ai/src/providers/pi-native-client";

const PROVIDER = "anthropic";
const HOUR_MS = 3_600_000;

const TOKEN_EXPIRED = { status: 401, providerCode: "token_expired" } as const;
const FORBIDDEN = { status: 403, providerCode: "forbidden" } as const;

const selector = (model: Model) => `${model.provider}/${model.id}`;

function rejectedTokenStream(
	model: Model,
	failure: { status: number; providerCode: string } = TOKEN_EXPIRED,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: `${failure.status} ${failure.providerCode}: the provider rejected the access token`,
			errorStatus: failure.status,
			timestamp: Date.now(),
			transportFailure: { kind: "transport", ...failure },
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

function successfulStream(model: Model): AssistantMessageEventStream {
	return createMockModel({ responses: [{ content: ["accepted"] }] }).stream(model, {
		systemPrompt: [],
		messages: [],
		tools: [],
	});
}

function lastAssistant(session: AgentSession): AssistantMessage | undefined {
	return session.agent.state.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
}

/**
 * A provider can reject an OAuth access token before its recorded expiry
 * (server-side revocation or a shortened lifetime). Expiry-driven refresh never
 * fires for such a token, so the session must force one refresh of the row and
 * replay the content-free request on the new token within the same prompt.
 */
describe("AgentSession refreshes an OAuth access token the provider rejected early", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	let sentKeys: string[];
	let acceptedKeys: Set<string>;
	let model: Model;
	let failure: { status: number; providerCode: string };

	beforeEach(async () => {
		tempDir = TempDir.createSync("@oauth-rejected-token-refresh-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel(PROVIDER, "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected bundled test model");
		model = bundled;
		sentKeys = [];
		acceptedKeys = new Set();
		failure = TOKEN_EXPIRED;
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		vi.spyOn(oauth, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			return credential ? { apiKey: credential.access, newCredentials: credential } : null;
		});
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	function createSession(fallback?: Model, afterResolution?: () => Promise<void>): AgentSession {
		const agent = new Agent({
			getApiKey: async provider => {
				if (!session) throw new Error("Session not initialized");
				const key = await modelRegistry.getApiKeyForProvider(provider, session.credentialSessionId);
				await afterResolution?.();
				return key;
			},
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: ((requestModel, _context, options) => {
				const key = String(options?.apiKey);
				sentKeys.push(key);
				return acceptedKeys.has(key) || requestModel.provider !== PROVIDER
					? successfulStream(requestModel)
					: rejectedTokenStream(requestModel, failure);
			}) satisfies AgentOptions["streamFn"],
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 1 });
		if (fallback) settings.set("modelRoles", { default: [selector(model), selector(fallback)] });
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		return session;
	}

	async function storeOAuthRow(access: string): Promise<number> {
		await authStorage.set(PROVIDER, [
			{
				type: "oauth",
				access,
				refresh: `${access}-refresh`,
				// Still well inside its lifetime: only a provider rejection can trigger refresh.
				expires: Date.now() + HOUR_MS,
				accountId: "account-1",
			},
		]);
		const rowId = authStorage.listCredentialInventory(PROVIDER)[0]?.id;
		if (rowId === undefined) throw new Error("Expected a stored OAuth row");
		return rowId;
	}

	it("honors retry opt-out when a rejected token could be refreshed", async () => {
		await storeOAuthRow("stale-access");
		acceptedKeys.add("fresh-access");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockResolvedValue({
			access: "fresh-access",
			refresh: "fresh-refresh",
			expires: Date.now() + HOUR_MS,
		});
		const current = createSession();
		current.settings.set("retry.enabled", false);
		await current.prompt("hello");
		await current.waitForIdle();
		expect(sentKeys).toEqual(["stale-access"]);
		expect(lastAssistant(current)?.stopReason).toBe("error");
		expect(refresh).not.toHaveBeenCalled();
	});

	it("does not refresh local OAuth for a forwarded gateway 401 with explicit Authorization", async () => {
		const rowId = await storeOAuthRow("local-access");
		model = { ...model, transport: "pi-native", headers: { Authorization: "Bearer gateway-key" } };
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		const current = createSession();
		const sentAuthorization: string[] = [];
		current.agent.streamFn = (requestModel, context, options) =>
			streamPiNative(requestModel, context, {
				...options,
				fetch: async (_url, init) => {
					sentAuthorization.push(new Headers(init?.headers).get("authorization") ?? "");
					const message = await rejectedTokenStream(requestModel).result();
					return new Response(`data: ${JSON.stringify({ type: "error", reason: "error", error: message })}\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
			});
		await current.prompt("hello");
		await current.waitForIdle();
		expect(sentAuthorization).toEqual(["Bearer gateway-key"]);
		expect(lastAssistant(current)?.transportFailure?.status).toBe(401);
		expect(refresh).not.toHaveBeenCalled();
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId)).toBe(true);
	});

	it.each([
		"model",
		"request",
	])("does not refresh displaced Google OAuth during managed fallback (%s)", async override => {
		const google = getBundledModel<"google-interactions">("google-ai-ultra", "gemini-4-hydrogen");
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!google || !fallback) throw new Error("Expected bundled models");
		model = { ...google, headers: override === "model" ? { aUtHoRiZaTiOn: "Bearer caller" } : undefined };
		authStorage.setRuntimeApiKey("openai", "fallback-key");
		await authStorage.set("google-ai-ultra", [
			{ type: "oauth", access: "local-google", refresh: "google-refresh", expires: Date.now() + HOUR_MS },
		]);
		const rowId = authStorage.listCredentialInventory("google-ai-ultra")[0]!.id;
		const provider = oauth.getOAuthProvider("google-ai-ultra");
		if (!provider?.refreshToken) throw new Error("Expected Google OAuth provider");
		const refresh = vi.spyOn(provider, "refreshToken").mockRejectedValue(new Error("invalid_grant"));
		const current = createSession(fallback);
		const sentAuthorization: string[] = [];
		current.agent.streamFn = (requestModel, context, options) => {
			if (requestModel.provider !== "google-ai-ultra") return successfulStream(requestModel);
			return streamGoogleInteractions(
				{ ...requestModel, headers: model.headers } as Model<"google-interactions">,
				context,
				{
					...options,
					headers: override === "request" ? { AUTHORIZATION: "Bearer caller" } : undefined,
					fetch: async (_url, init) => {
						sentAuthorization.push(new Headers(init?.headers).get("authorization") ?? "");
						return new Response("", { status: 401 });
					},
				},
			);
		};
		await current.prompt("hello");
		await current.waitForIdle();
		expect(sentAuthorization).toEqual(["Bearer caller"]);
		expect(refresh).not.toHaveBeenCalled();
		expect(authStorage.isCredentialAvailable("google-ai-ultra", rowId)).toBe(true);
	});

	it.each([
		"model",
		"request",
	])("does not refresh displaced Copilot OAuth during managed fallback (%s)", async override => {
		const copilot = getBundledModel<"anthropic-messages">("github-copilot", "claude-haiku-4.5");
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!copilot || !fallback) throw new Error("Expected bundled models");
		model = {
			...copilot,
			headers:
				override === "model" ? { ...(copilot.headers ?? {}), Authorization: "Bearer caller" } : copilot.headers,
		};
		authStorage.setRuntimeApiKey("openai", "fallback-key");
		await authStorage.set("github-copilot", [
			{
				type: "oauth",
				access: "local-copilot",
				refresh: "copilot-refresh",
				expires: Date.now() + HOUR_MS,
			},
		]);
		const rowId = authStorage.listCredentialInventory("github-copilot")[0]?.id;
		if (rowId === undefined) throw new Error("Expected a stored OAuth row");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		const current = createSession(fallback);
		const sentAuthorization: string[] = [];
		current.agent.streamFn = (requestModel, context, options) => {
			if (requestModel.provider !== "github-copilot") return successfulStream(requestModel);
			const dispatchedModel =
				override === "model"
					? {
							...requestModel,
							headers: { ...(requestModel.headers ?? {}), Authorization: "Bearer caller" },
						}
					: requestModel;
			return streamAnthropic(dispatchedModel as Model<"anthropic-messages">, context, {
				...options,
				...(override === "request" ? { headers: { Authorization: "Bearer caller" } } : {}),
				fetch: async (_url, init) => {
					sentAuthorization.push(new Headers(init?.headers).get("authorization") ?? "");
					return new Response(
						JSON.stringify({ error: { type: "authentication_error", message: "Unauthorized" } }),
						{ status: 401, headers: { "Content-Type": "application/json" } },
					);
				},
			});
		};
		await current.prompt("hello");
		await current.waitForIdle();
		expect(sentAuthorization).toEqual(["Bearer caller"]);
		expect(refresh).not.toHaveBeenCalled();
		expect(authStorage.isCredentialAvailable("github-copilot", rowId)).toBe(true);
	});

	it.each([
		"model",
		"request",
	])("does not refresh displaced OpenAI Completions OAuth during managed fallback (%s)", async override => {
		const xai = getBundledModel<"openai-completions">("xai", "grok-2");
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!xai || !fallback) throw new Error("Expected bundled models");
		model = xai;
		authStorage.setRuntimeApiKey("openai", "fallback-key");
		await authStorage.set("xai", [
			{ type: "oauth", access: "local-xai", refresh: "xai-refresh", expires: Date.now() + HOUR_MS },
		]);
		const rowId = authStorage.listCredentialInventory("xai")[0]?.id;
		if (rowId === undefined) throw new Error("Expected a stored OAuth row");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		const current = createSession(fallback);
		const sentAuthorization: string[] = [];
		current.agent.streamFn = (requestModel, context, options) => {
			if (requestModel.provider !== "xai") return successfulStream(requestModel);
			const dispatchedModel =
				override === "model"
					? {
							...requestModel,
							headers: { ...(requestModel.headers ?? {}), Authorization: "Bearer caller" },
						}
					: requestModel;
			return streamOpenAICompletions(dispatchedModel as Model<"openai-completions">, context, {
				...options,
				...(override === "request" ? { headers: { Authorization: "Bearer caller" } } : {}),
				fetch: async (_url, init) => {
					sentAuthorization.push(new Headers(init?.headers).get("authorization") ?? "");
					return new Response(
						JSON.stringify({ error: { type: "authentication_error", message: "Unauthorized" } }),
						{ status: 401, headers: { "Content-Type": "application/json" } },
					);
				},
			});
		};
		await current.prompt("hello");
		await current.waitForIdle();
		expect(sentAuthorization).toEqual(["Bearer caller"]);
		expect(refresh).not.toHaveBeenCalled();
		expect(authStorage.isCredentialAvailable("xai", rowId)).toBe(true);
	});

	it.each([
		"model",
		"request",
	])("does not refresh displaced OpenAI Responses OAuth during managed fallback (%s)", async override => {
		const openai = getBundledModel<"openai-responses">("openai", "gpt-4o");
		const fallback = getBundledModel("xai", "grok-2");
		if (!openai || !fallback) throw new Error("Expected bundled models");
		model = openai;
		authStorage.setRuntimeApiKey("xai", "fallback-key");
		await authStorage.set("openai", [
			{ type: "oauth", access: "local-openai", refresh: "openai-refresh", expires: Date.now() + HOUR_MS },
		]);
		const rowId = authStorage.listCredentialInventory("openai")[0]?.id;
		if (rowId === undefined) throw new Error("Expected a stored OAuth row");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		const current = createSession(fallback);
		const sentAuthorization: string[] = [];
		current.agent.streamFn = (requestModel, context, options) => {
			if (requestModel.provider !== "openai") return successfulStream(requestModel);
			const dispatchedModel =
				override === "model"
					? {
							...requestModel,
							headers: { ...(requestModel.headers ?? {}), Authorization: "Bearer caller" },
						}
					: requestModel;
			return streamOpenAIResponses(dispatchedModel as Model<"openai-responses">, context, {
				...options,
				...(override === "request" ? { headers: { Authorization: "Bearer caller" } } : {}),
				fetch: async (_url, init) => {
					sentAuthorization.push(new Headers(init?.headers).get("authorization") ?? "");
					return new Response(
						JSON.stringify({ error: { type: "authentication_error", message: "Unauthorized" } }),
						{ status: 401, headers: { "Content-Type": "application/json" } },
					);
				},
			});
		};
		await current.prompt("hello");
		await current.waitForIdle();
		expect(sentAuthorization).toEqual(["Bearer caller"]);
		expect(refresh).not.toHaveBeenCalled();
		expect(authStorage.isCredentialAvailable("openai", rowId)).toBe(true);
	});

	it("does not refresh displaced Kiro OAuth during managed fallback", async () => {
		const kiro = getBundledModel("kiro", "auto");
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!kiro || !fallback) throw new Error("Expected bundled models");
		model = kiro;
		authStorage.setRuntimeApiKey("openai", "fallback-key");
		await authStorage.set("kiro", [
			{ type: "oauth", access: "local-kiro", refresh: "kiro-refresh", expires: Date.now() + HOUR_MS },
		]);
		const rowId = authStorage.listCredentialInventory("kiro")[0]?.id;
		if (rowId === undefined) throw new Error("Expected a stored OAuth row");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockRejectedValue(new Error("invalid_grant"));
		const current = createSession(fallback);
		const sentAuthorization: string[] = [];
		current.agent.streamFn = (requestModel, context, options) => {
			if (requestModel.provider !== "kiro") return successfulStream(requestModel);
			return streamKiroCodeWhisperer(requestModel as Model<"kiro-codewhisperer-stream">, context, {
				...options,
				headers: { Authorization: "Bearer caller" },
				fetch: async (_url, init) => {
					sentAuthorization.push(new Headers(init?.headers).get("authorization") ?? "");
					return new Response("Unauthorized", { status: 401 });
				},
			});
		};
		await current.prompt("hello");
		await current.waitForIdle();
		expect(sentAuthorization).toEqual(["Bearer caller"]);
		expect(refresh).not.toHaveBeenCalled();
		expect(authStorage.isCredentialAvailable("kiro", rowId)).toBe(true);
	});

	it("refreshes a Google AI Ultra early 401 before advancing managed fallback", async () => {
		const google = getBundledModel<"google-interactions">("google-ai-ultra", "gemini-4-hydrogen");
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!google || !fallback) throw new Error("Expected bundled models");
		model = google;
		authStorage.setRuntimeApiKey("openai", "fallback-key");
		await authStorage.set("google-ai-ultra", [
			{ type: "oauth", access: "early-google", refresh: "google-refresh", expires: Date.now() + HOUR_MS },
		]);
		const provider = oauth.getOAuthProvider("google-ai-ultra");
		if (!provider?.refreshToken) throw new Error("Expected Google OAuth provider");
		const refresh = vi
			.spyOn(provider, "refreshToken")
			.mockResolvedValue({ access: "fresh-google", refresh: "rotated-google", expires: Date.now() + HOUR_MS });
		const current = createSession(fallback);
		current.agent.streamFn = (requestModel, context, options) => {
			sentKeys.push(String(options?.apiKey));
			if (options?.apiKey !== "early-google") return successfulStream(requestModel);
			return streamGoogleInteractions(google, context, {
				...options,
				fetch: async () => new Response("", { status: 401 }),
			});
		};
		await current.prompt("hello");
		await current.waitForIdle();
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(sentKeys).toEqual(["early-google", "fresh-google"]);
		expect(lastAssistant(current)?.stopReason).not.toBe("error");
	});

	it.each([false, true])("settles abort during shared refresh (managed fallback: %s)", async managed => {
		await storeOAuthRow("stale-access");
		const fallback = managed ? getBundledModel("openai", "gpt-4o-mini") : undefined;
		if (managed && !fallback) throw new Error("Expected bundled fallback model");
		if (managed) authStorage.setRuntimeApiKey("openai", "openai-key");
		const started = Promise.withResolvers<void>();
		const pending = Promise.withResolvers<OAuthCredentials>();
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockImplementation(() => {
			started.resolve();
			return pending.promise;
		});
		const current = createSession(fallback);
		const prompt = current.prompt("hello");
		await started.promise;
		try {
			const aborted = current.abort().then(() => true);
			expect(await Promise.race([aborted, Bun.sleep(250).then(() => false)])).toBe(true);
			expect(sentKeys).toEqual(["stale-access"]);
			expect(refresh).toHaveBeenCalledTimes(1);
		} finally {
			pending.resolve({ access: "fresh-access", refresh: "fresh-refresh", expires: Date.now() + HOUR_MS });
			await prompt;
			await current.waitForIdle();
		}
		expect(sentKeys).toEqual(["stale-access"]);
	});

	it("refreshes the row once and replays the request on the fresh token", async () => {
		const rowId = await storeOAuthRow("stale-access");
		acceptedKeys.add("fresh-access");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockResolvedValue({
			access: "fresh-access",
			refresh: "fresh-refresh",
			expires: Date.now() + HOUR_MS,
			accountId: "account-1",
		});
		const current = createSession();

		await current.prompt("hello");
		await current.waitForIdle();

		expect(refresh).toHaveBeenCalledTimes(1);
		expect(sentKeys).toEqual(["stale-access", "fresh-access"]);
		expect(lastAssistant(current)?.stopReason).not.toBe("error");
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId)).toBe(true);
		await expect(modelRegistry.getApiKeyForProvider(PROVIDER, current.credentialSessionId)).resolves.toBe(
			"fresh-access",
		);
	});

	it("refreshes the replacement token after an earlier successful prompt", async () => {
		const rowId = await storeOAuthRow("token-a");
		acceptedKeys.add("token-a");
		acceptedKeys.add("token-c");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockResolvedValue({
			access: "token-c",
			refresh: "token-c-refresh",
			expires: Date.now() + HOUR_MS,
			accountId: "account-1",
		});
		const current = createSession();
		await current.prompt("first");
		await current.waitForIdle();
		expect(await storeOAuthRow("token-b")).toBe(rowId);
		await current.prompt("second");
		await current.waitForIdle();
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(sentKeys).toEqual(["token-a", "token-b", "token-c"]);
		expect(lastAssistant(current)?.stopReason).not.toBe("error");
	});

	it.each([false, true])("rejects post-resolution rotation and recovers (managed fallback: %s)", async managed => {
		const rowId = await storeOAuthRow("token-a");
		const fallback = managed ? getBundledModel("openai", "gpt-4o-mini") : undefined;
		if (managed && !fallback) throw new Error("Expected bundled fallback model");
		if (managed) authStorage.setRuntimeApiKey("openai", "openai-key");
		if (managed) acceptedKeys.add("token-b");
		acceptedKeys.add("token-c");
		let generation = 0;
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockImplementation(async () => {
			const access = generation++ === 0 ? "token-b" : "token-c";
			return { access, refresh: `${access}-refresh`, expires: Date.now() + HOUR_MS, accountId: "account-1" };
		});
		let rotate = true;
		const current = createSession(fallback, async () => {
			if (!rotate) return;
			rotate = false;
			await authStorage.forceRefreshCredentialById(rowId);
		});
		await current.prompt("first");
		await current.waitForIdle();
		// Only the deliberate rotation ran; rejection of A must not refresh B.
		expect(sentKeys).toEqual(managed ? ["token-a", "token-b"] : ["token-a"]);
		expect(refresh).toHaveBeenCalledTimes(1);
		const sentBeforeSecondPrompt = sentKeys.length;
		acceptedKeys.delete("token-b");
		await current.prompt("second");
		await current.waitForIdle();
		expect(refresh).toHaveBeenCalledTimes(2);
		expect(sentKeys.slice(sentBeforeSecondPrompt)).toEqual(["token-b", "token-c"]);
		expect(lastAssistant(current)?.stopReason).not.toBe("error");
	});

	it("disables the row when the refresh fails with invalid_grant and does not replay", async () => {
		const rowId = await storeOAuthRow("stale-access");
		const refresh = vi
			.spyOn(oauth, "refreshOAuthToken")
			.mockRejectedValue(new Error("400 invalid_grant: refresh token has been revoked"));
		const current = createSession();

		await current.prompt("hello");
		await current.waitForIdle();

		expect(refresh).toHaveBeenCalledTimes(1);
		expect(sentKeys).toEqual(["stale-access"]);
		expect(lastAssistant(current)?.stopReason).toBe("error");
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId)).toBe(false);
		// The provider now has no usable login: callers report missing credentials
		// instead of resending the rejected token.
		await expect(modelRegistry.getApiKeyForProvider(PROVIDER, current.credentialSessionId)).resolves.toBeUndefined();
	});

	it("does not refresh again when the fresh token is also rejected in the same prompt", async () => {
		const rowId = await storeOAuthRow("stale-access");
		let generation = 0;
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockImplementation(async () => {
			generation++;
			return {
				access: `fresh-access-${generation}`,
				refresh: `fresh-refresh-${generation}`,
				expires: Date.now() + HOUR_MS,
				accountId: "account-1",
			};
		});
		const current = createSession();

		await current.prompt("hello");
		await current.waitForIdle();

		expect(refresh).toHaveBeenCalledTimes(1);
		expect(sentKeys).toEqual(["stale-access", "fresh-access-1"]);
		expect(lastAssistant(current)?.stopReason).toBe("error");

		// The once-per-row budget is per prompt: the next prompt may refresh again.
		acceptedKeys.add("fresh-access-2");
		const sentBeforeSecondPrompt = sentKeys.length;
		await current.prompt("again");
		await current.waitForIdle();

		expect(refresh).toHaveBeenCalledTimes(2);
		expect(sentKeys.slice(sentBeforeSecondPrompt)).toEqual(["fresh-access-1", "fresh-access-2"]);
		expect(lastAssistant(current)?.stopReason).not.toBe("error");
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId)).toBe(true);
	});

	it("leaves an API-key row untouched on the same 401", async () => {
		await authStorage.set(PROVIDER, [{ type: "api_key", key: "static-api-key" }]);
		const rowId = authStorage.listCredentialInventory(PROVIDER)[0]?.id;
		if (rowId === undefined) throw new Error("Expected a stored API-key row");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken");
		const refreshRejected = vi.spyOn(authStorage, "refreshRejectedOAuthCredential");
		const current = createSession();

		await current.prompt("hello");
		await current.waitForIdle();

		expect(refresh).not.toHaveBeenCalled();
		expect(refreshRejected).not.toHaveBeenCalled();
		expect(sentKeys).toEqual(["static-api-key"]);
		expect(lastAssistant(current)?.stopReason).toBe("error");
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId)).toBe(true);
	});

	it("replays on the refreshed row instead of advancing a managed fallback chain", async () => {
		const fallback = getBundledModel("openai", "gpt-4o-mini");
		if (!fallback) throw new Error("Expected bundled fallback model");
		authStorage.setRuntimeApiKey("openai", "openai-key");
		await storeOAuthRow("stale-access");
		acceptedKeys.add("fresh-access");
		const refresh = vi.spyOn(oauth, "refreshOAuthToken").mockResolvedValue({
			access: "fresh-access",
			refresh: "fresh-refresh",
			expires: Date.now() + HOUR_MS,
			accountId: "account-1",
		});
		const current = createSession(fallback);

		await current.prompt("hello");
		await current.waitForIdle();

		expect(refresh).toHaveBeenCalledTimes(1);
		// No request reached the fallback model's key: the chain stayed on the refreshed row.
		expect(sentKeys).toEqual(["stale-access", "fresh-access"]);
		expect(current.model?.provider).toBe(PROVIDER);
		expect(lastAssistant(current)?.stopReason).not.toBe("error");
	});

	it("never refreshes on a terminal forbidden", async () => {
		const rowId = await storeOAuthRow("stale-access");
		failure = FORBIDDEN;
		const refresh = vi.spyOn(oauth, "refreshOAuthToken");
		const current = createSession();

		await current.prompt("hello");
		await current.waitForIdle();

		expect(refresh).not.toHaveBeenCalled();
		expect(sentKeys).toEqual(["stale-access"]);
		expect(lastAssistant(current)?.stopReason).toBe("error");
		expect(authStorage.isCredentialAvailable(PROVIDER, rowId)).toBe(true);
	});
});
