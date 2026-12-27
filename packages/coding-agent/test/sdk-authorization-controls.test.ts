import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import {
	bindCredentialToOrigin,
	getProviderAuthDescriptor,
	registerOAuthProvider,
	unregisterOAuthProviders,
} from "@gajae-code/ai/core";
import * as kiroLoginModule from "@gajae-code/ai/utils/oauth/kiro";
import type { OAuthLoginCallbacks, OAuthPrompt } from "@gajae-code/ai/utils/oauth/types";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import {
	type AuthorizationControlResult,
	AuthorizationControls,
	type AuthorizationFlowState,
	AuthorizationKeyRejectedError,
	type AuthorizationProviderStatus,
	isAuthorizationControlOperation,
} from "@gajae-code/coding-agent/sdk/authorization-controls";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import * as utils from "@gajae-code/utils";
import { hookFetch } from "@gajae-code/utils";
import { type ControlSurface, dispatchControl } from "../src/sdk/host/control";
import { findOperation } from "../src/sdk/protocol/operation-registry";

function flow(result: AuthorizationControlResult): AuthorizationFlowState {
	if (Array.isArray(result) || !("status" in result)) throw new Error("Expected authorization flow");
	return result;
}

function providerStatus(result: AuthorizationControlResult): AuthorizationProviderStatus {
	if (Array.isArray(result) || !("credentialKinds" in result)) throw new Error("Expected provider status");
	return result;
}

async function observe(
	controls: AuthorizationControls,
	id: string,
	predicate: (state: AuthorizationFlowState) => boolean,
): Promise<AuthorizationFlowState> {
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const state = flow(await controls.execute("auth.read", { flowId: id }));
		if (predicate(state)) return state;
		await Bun.sleep(1);
	}
	throw new Error("Authorization flow did not reach expected state");
}

function promptId(state: AuthorizationFlowState): string {
	if (!state.prompt) throw new Error("Expected authorization prompt");
	return state.prompt.id;
}

describe("SDK secure-local authorization controls", () => {
	let dir: string;
	let auth: AuthStorage;
	let session: AgentSession;
	let controls: AuthorizationControls;
	const restore: (() => void)[] = [];

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-auth-"));
		auth = await AuthStorage.create(path.join(dir, "auth.db"));
		// The registry resolves trusted endpoint aliases during construction, before the test runs.
		const { $pickCredentialEnv } = utils;
		const pick = spyOn(utils, "$pickCredentialEnv").mockImplementation((...keys) =>
			keys.includes("OPENAI_BASE_URL") ? undefined : $pickCredentialEnv(...keys),
		);
		restore.push(() => pick.mockRestore());
		const registry = new ModelRegistry(auth, path.join(dir, "models.json"), Settings.isolated());
		session = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: registry,
		});
		const refresh = spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
		restore.push(() => refresh.mockRestore());
		controls = new AuthorizationControls(session);
	});

	afterEach(async () => {
		await controls.close();
		await session.dispose();
		for (const cleanup of restore.splice(0).reverse()) cleanup();
		auth.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("runs the actual MiniMax provider callbacks and persists the answered API key", async () => {
		using _fetch = hookFetch(
			() => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
		);
		const login = spyOn(auth, "login");
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "minimax-code", manualCode: true }));
		const waiting = await observe(controls, admitted.id, state => state.status === "waiting");
		expect(waiting.url).toBe("https://platform.minimax.io/subscribe/coding-plan");
		const answer = "sk-sdk-real-minimax-secret";
		const answered = flow(
			await controls.execute("auth.answer", {
				flowId: admitted.id,
				promptId: promptId(waiting),
				value: answer,
			}),
		);
		expect(answered.status).toBe("authorizing");
		expect(answered.prompt).toBeUndefined();
		expect(answered.url).toBeUndefined();
		const stored = await observe(
			controls,
			admitted.id,
			state => state.status === "stored" && state.catalogRefreshed === true,
		);
		expect(stored).toEqual({
			id: admitted.id,
			provider: "minimax-code",
			status: "stored",
			stored: true,
			catalogRefreshed: true,
		});
		expect(login).toHaveBeenCalledTimes(1);
		const baseUrl = session.modelRegistry.getCredentialBaseUrl("minimax-code");
		if (!baseUrl) throw new Error("Expected MiniMax credential destination");
		expect(auth.get("minimax-code")).toEqual(bindCredentialToOrigin({ type: "api_key", key: answer }, baseUrl));
		expect(login.mock.calls[0]?.[2]).toEqual({ manualCode: true, baseUrl });
		expect(JSON.stringify([admitted, waiting, answered, stored, controls])).not.toContain(answer);
		expect(await controls.execute("auth.status", { provider: "minimax-code" })).toMatchObject({
			stored: true,
			configured: true,
			credentialKinds: ["api_key"],
		});
	});

	it("dispatches overlapping starts as busy without replacing or releasing the active provider flow", async () => {
		const release = Promise.withResolvers<void>();
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.onAuth({ url: "https://example.com/private-enrollment" });
			await release.promise;
		});
		restore.push(() => login.mockRestore());
		const surface = { authorizationControl: controls.execute.bind(controls) } as unknown as ControlSurface;
		const row = findOperation("control", "auth.start");
		try {
			const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
			for (const [index, provider] of ["anthropic", "github-copilot"].entries()) {
				const response = await dispatchControl(surface, row, {
					id: `contended-${index}`,
					operation: "auth.start",
					input: { provider },
				});
				expect(response).toEqual({
					id: `contended-${index}`,
					ok: false,
					error: { code: "busy", message: "Authorization is busy" },
				});
				expect(providerStatus(await controls.execute("auth.status", { provider: "anthropic" })).flow).toEqual({
					flowId: admitted.id,
					status: "authorizing",
					providerSettled: false,
				});
			}
			expect(login).toHaveBeenCalledTimes(1);
			await controls.execute("auth.cancel", { flowId: admitted.id });
			const cancelled = await dispatchControl(surface, row, {
				id: "cancelled-unsettled",
				operation: "auth.start",
				input: { provider: "anthropic" },
			});
			expect(cancelled.error).toEqual({ code: "busy", message: "Authorization is busy" });
			expect(login).toHaveBeenCalledTimes(1);
		} finally {
			release.resolve();
		}
	});

	it("keeps starts busy during key storage without forwarding forged dependency error codes or text", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const set = spyOn(auth, "set").mockImplementation(async () => {
			entered.resolve();
			await release.promise;
			throw Object.assign(new Error("private-storage-secret"), { code: "busy", details: "private-detail" });
		});
		restore.push(() => set.mockRestore());
		const surface = { authorizationControl: controls.execute.bind(controls) } as unknown as ControlSurface;
		const pending = dispatchControl(surface, findOperation("control", "auth.apiKey.store"), {
			id: "private-key-write",
			operation: "auth.apiKey.store",
			input: { provider: "anthropic", key: "private-request-key" },
		});
		try {
			await entered.promise;
			const busy = await dispatchControl(surface, findOperation("control", "auth.start"), {
				id: "key-write-contention",
				operation: "auth.start",
				input: { provider: "anthropic" },
			});
			expect(busy.error).toEqual({ code: "busy", message: "Authorization is busy" });
			release.resolve();
			expect(await pending).toEqual({
				id: "private-key-write",
				ok: false,
				error: { code: "internal", message: "Control operation failed." },
			});
			expect(auth.get("anthropic")).toBeUndefined();
		} finally {
			release.resolve();
			await pending;
		}
	});

	it("recovers a discarded start admission through session-wide status without projecting private presentation", async () => {
		expect(providerStatus(await controls.execute("auth.status", { provider: "anthropic" })).flow).toBeUndefined();
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.onAuth({ url: "https://example.com/private-enrollment" });
			await callbacks.onPrompt({ message: "private-provider-prompt" });
		});
		restore.push(() => login.mockRestore());
		// Deliberately discard the admission reply: no flow selector is retained by the caller.
		await controls.execute("auth.start", { provider: "anthropic" });
		await expect(controls.execute("auth.start", { provider: "anthropic" })).rejects.toMatchObject({
			code: "busy",
			message: "Authorization is busy",
		});
		const recovered = providerStatus(await controls.execute("auth.status", { provider: "anthropic" })).flow;
		if (!recovered) throw new Error("Expected retained session flow recovery metadata");
		const waiting = await observe(controls, recovered.flowId, state => state.status === "waiting");
		expect(waiting.url).toBe("https://example.com/private-enrollment");
		expect(waiting.prompt).toBeDefined();
		const status = providerStatus(await controls.execute("auth.status", { provider: "anthropic" }));
		expect(status.flow).toEqual({ flowId: waiting.id, status: "waiting", providerSettled: false });
		expect(JSON.stringify(status)).not.toContain("private-enrollment");
		expect(JSON.stringify(status)).not.toContain("private-provider-prompt");
		expect(JSON.stringify(status)).not.toContain(promptId(waiting));
		expect(
			providerStatus(await controls.execute("auth.status", { provider: "github-copilot" })).flow,
		).toBeUndefined();
		const inventory = await controls.execute("auth.providers.status", {});
		if (!Array.isArray(inventory)) throw new Error("Expected provider inventory");
		expect(inventory.every(provider => !("flow" in provider))).toBe(true);
		expect(flow(await controls.execute("auth.cancel", { flowId: recovered.flowId })).status).toBe("cancelled");
		expect(login).toHaveBeenCalledTimes(1);
	});

	it("reports cancellation separately from provider settlement and retires recovery metadata on supersession", async () => {
		const release = Promise.withResolvers<void>();
		const login = spyOn(auth, "login").mockImplementation(async () => {
			await release.promise;
		});
		restore.push(() => login.mockRestore());
		try {
			await controls.execute("auth.start", { provider: "anthropic" });
			const recovered = providerStatus(await controls.execute("auth.status", { provider: "anthropic" })).flow;
			if (!recovered) throw new Error("Expected retained session flow recovery metadata");
			await controls.execute("auth.cancel", { flowId: recovered.flowId });
			expect(providerStatus(await controls.execute("auth.status", { provider: "anthropic" })).flow).toEqual({
				flowId: recovered.flowId,
				status: "cancelled",
				providerSettled: false,
			});
			await expect(controls.execute("auth.start", { provider: "github-copilot" })).rejects.toMatchObject({
				code: "busy",
				message: "Authorization is busy",
			});
			release.resolve();
			await Bun.sleep(1);
			expect(providerStatus(await controls.execute("auth.status", { provider: "anthropic" })).flow).toEqual({
				flowId: recovered.flowId,
				status: "cancelled",
				providerSettled: true,
			});
			const next = flow(await controls.execute("auth.start", { provider: "github-copilot" }));
			expect(next.id).not.toBe(recovered.flowId);
			expect(providerStatus(await controls.execute("auth.status", { provider: "anthropic" })).flow).toBeUndefined();
		} finally {
			release.resolve();
		}
	});

	it("stores OpenAI keys against the implicit transport origin", async () => {
		using _fetch = hookFetch(() => Response.json({ data: [] }));
		const { readEndpointConfiguration } = utils;
		const read = spyOn(utils, "readEndpointConfiguration").mockImplementation((configuration, key) =>
			key === "OPENAI_BASE_URL" ? undefined : readEndpointConfiguration(configuration, key),
		);
		try {
			const provider = "openai";
			const key = "sdk-openai-fixture";
			expect(await controls.execute("auth.apiKey.store", { provider, key })).toMatchObject({ saved: true });
			expect(auth.get(provider)).toEqual({ type: "api_key", key, origin: "https://api.openai.com" });
			const registry = session.modelRegistry;
			const model = registry.getAll().find(model => model.provider === provider && model.baseUrl === "");
			if (!model) throw new Error("Missing implicit OpenAI model");
			expect(await registry.getApiKey(model)).toBe(key);
			expect((await registry.getApiKeyWithCredentialRowId(model)).apiKey).toBe(key);
			expect(await registry.getApiKey({ ...model, baseUrl: "https://other.example.test" })).not.toBe(key);
		} finally {
			read.mockRestore();
		}
	});

	it("stores literal keys in real storage and returns payload-free provider status", async () => {
		const key = "sdk-api-key-not-public";
		expect(await controls.execute("auth.apiKey.store", { provider: "anthropic", key })).toEqual({
			provider: "anthropic",
			saved: true,
			catalogRefreshed: true,
		});
		expect(auth.get("anthropic")).toEqual({ type: "api_key", key, origin: "https://api.anthropic.com" });
		const listed = await controls.execute("auth.providers.status", {});
		expect(listed).toContainEqual({
			provider: "anthropic",
			displayName: "Anthropic",
			category: "subscription",
			docsUrl: getProviderAuthDescriptor("anthropic").docsUrl,
			methods: getProviderAuthDescriptor("anthropic").methods,
			canEnroll: true,
			canStoreApiKey: true,
			stored: true,
			configured: true,
			credentialKinds: ["api_key"],
		});
		expect(JSON.stringify(listed)).not.toContain(key);
		const persisted = await AuthStorage.create(path.join(dir, "auth.db"));
		try {
			expect(persisted.get("anthropic")).toEqual({ type: "api_key", key, origin: "https://api.anthropic.com" });
		} finally {
			persisted.close();
		}
	});

	it("enrolls a configured custom provider with an empty catalog through public API-key controls", async () => {
		const provider = "sdk-empty-catalog";
		const key = "sdk-empty-catalog-private-key";
		const modelsPath = path.join(dir, "empty-models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: { api: "openai-completions", baseUrl: "https://empty.example/v1", models: [] },
				},
			}),
		);
		const settings = Settings.isolated();
		const registry = new ModelRegistry(auth, modelsPath, settings);
		const customSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(dir),
			settings,
			modelRegistry: registry,
		});
		const customControls = new AuthorizationControls(customSession);
		const refresh = spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
		// An unknown id takes a key and has no sign-in.
		const customDescriptor = {
			displayName: provider,
			category: "api-key" as const,
			methods: { apiKey: { required: true, validates: false, envVars: [] } },
		};
		try {
			expect(registry.getError()).toBeUndefined();
			expect(registry.getConfiguredProviderIds()).toContain(provider);
			expect(
				registry.getAll(customSession.credentialSessionId).filter(model => model.provider === provider),
			).toEqual([]);
			const initial = await customControls.execute("auth.status", { provider });
			expect(initial).toEqual({
				provider,
				...customDescriptor,
				canEnroll: false,
				canStoreApiKey: true,
				stored: false,
				configured: false,
				credentialKinds: [],
			});
			const inventory = await customControls.execute("auth.providers.status", {});
			if (!Array.isArray(inventory) || Array.isArray(initial) || !("canStoreApiKey" in initial))
				throw new Error("Expected provider status inventory");
			expect(inventory).toContainEqual(initial);
			const saved = await customControls.execute("auth.apiKey.store", { provider, key });
			expect(saved).toEqual({ provider, saved: true, catalogRefreshed: true });
			expect(auth.get(provider)).toEqual({ type: "api_key", key, origin: "https://empty.example" });
			const enrolled = await customControls.execute("auth.status", { provider });
			expect(enrolled).toEqual({
				provider,
				...customDescriptor,
				canEnroll: false,
				canStoreApiKey: true,
				stored: true,
				configured: true,
				credentialKinds: ["api_key"],
			});
			const enrolledInventory = await customControls.execute("auth.providers.status", {});
			if (!Array.isArray(enrolledInventory) || Array.isArray(enrolled) || !("canStoreApiKey" in enrolled))
				throw new Error("Expected enrolled provider inventory");
			expect(enrolledInventory).toContainEqual(enrolled);
			expect(JSON.stringify([initial, inventory, saved, enrolled, enrolledInventory])).not.toContain(key);
			expect(registry.getAll(customSession.credentialSessionId).some(model => model.provider === provider)).toBe(
				false,
			);
			expect(refresh).toHaveBeenCalledWith(provider, "online-if-uncached", customSession.credentialSessionId);
		} finally {
			await customControls.close();
			await customSession.dispose();
			refresh.mockRestore();
			await registry.dispose();
			await settings.close();
		}
	});

	it("does not claim saved credentials when storage rejects, but preserves a saved key when refresh fails", async () => {
		const set = spyOn(auth, "set").mockRejectedValue(new Error("credential-bearing storage exception"));
		try {
			await expect(
				controls.execute("auth.apiKey.store", { provider: "anthropic", key: "secret-one" }),
			).rejects.toThrow("Authorization operation failed or is no longer available");
			expect(auth.get("anthropic")).toBeUndefined();
		} finally {
			set.mockRestore();
		}
		const refresh = spyOn(session.modelRegistry, "refreshProvider").mockRejectedValue(
			new Error("secret catalog text"),
		);
		try {
			expect(await controls.execute("auth.apiKey.store", { provider: "anthropic", key: "secret-two" })).toEqual({
				provider: "anthropic",
				saved: true,
				catalogRefreshed: false,
			});
			expect(auth.get("anthropic")).toEqual({
				type: "api_key",
				key: "secret-two",
				origin: "https://api.anthropic.com",
			});
		} finally {
			refresh.mockRestore();
		}
	});

	it("rejects stale prompts, empty/oversized answers and provider exception secrets", async () => {
		let received = "";
		await auth.set("xai", { type: "api_key", key: "secret-stored-xai-key" });
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			received = await callbacks.onPrompt({
				message: "Paste the key that replaces secret-stored-xai-key",
				placeholder: "secret-stored-xai-key",
			});
			throw new Error(received);
		});
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		const waiting = await observe(controls, admitted.id, state => state.status === "waiting");
		// Built-in prompt text passes through with every known secret redacted.
		expect(waiting.prompt).toMatchObject({ message: "Paste the key that replaces [redacted]", kind: "secret" });
		expect(JSON.stringify(waiting)).not.toContain("secret-");
		for (const input of [
			{ flowId: "stale", promptId: promptId(waiting), value: "secret-answer" },
			{ flowId: admitted.id, promptId: "stale", value: "secret-answer" },
			{ flowId: admitted.id, promptId: promptId(waiting), value: "" },
			{ flowId: admitted.id, promptId: promptId(waiting), value: "x".repeat(32_001) },
		])
			await expect(controls.execute("auth.answer", input)).rejects.toThrow("Authorization operation failed");
		expect(received).toBe("");
		await controls.execute("auth.answer", {
			flowId: admitted.id,
			promptId: promptId(waiting),
			value: "secret-answer",
		});
		await expect(
			controls.execute("auth.answer", { flowId: admitted.id, promptId: promptId(waiting), value: "secret-replay" }),
		).rejects.toThrow("Authorization operation failed");
		const failed = await observe(controls, admitted.id, state => state.status === "error");
		expect(received).toBe("secret-answer");
		expect(failed.error).toBe("Authorization failed");
		expect(JSON.stringify(failed)).not.toContain("secret");
	});

	it("holds the concurrency slot through cancellation and reports late persisted credentials honestly", async () => {
		const release = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			signal = callbacks.signal;
			await release.promise;
			await auth.set("anthropic", { type: "api_key", key: "late-secret" });
			settled.resolve();
		});
		restore.push(() => login.mockRestore());
		try {
			const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
			await Bun.sleep(1);
			const cancelled = flow(await controls.execute("auth.cancel", { flowId: admitted.id }));
			expect(cancelled.status).toBe("cancelled");
			expect(signal?.aborted).toBe(true);
			await expect(controls.execute("auth.start", { provider: "anthropic" })).rejects.toMatchObject({
				code: "busy",
				message: "Authorization is busy",
			});
			await expect(
				controls.execute("auth.apiKey.store", { provider: "anthropic", key: "other-secret" }),
			).rejects.toThrow("Authorization operation failed");
			release.resolve();
			await settled.promise;
			const late = await observe(controls, admitted.id, state => state.stored);
			expect(late.status).toBe("cancelled");
			expect(late.url).toBeUndefined();
			expect(JSON.stringify(late)).not.toContain("late-secret");
			await Bun.sleep(1);
			const next = flow(await controls.execute("auth.start", { provider: "anthropic" }));
			expect(next.id).not.toBe(admitted.id);
			await expect(controls.execute("auth.read", { flowId: admitted.id })).rejects.toThrow(
				"Authorization operation failed",
			);
			await observe(controls, next.id, state => state.status === "stored");
		} finally {
			release.resolve();
		}
	});

	it("rejects an outstanding answer on cancellation and removes authorization presentation", async () => {
		let rejected = false;
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.onAuth({ url: "https://example.com/authorize", instructions: "secret-instructions" });
			try {
				await callbacks.onPrompt({ message: "secret-prompt" });
			} catch {
				rejected = true;
				throw new Error("secret-provider-error");
			}
		});
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		const waiting = await observe(controls, admitted.id, state => state.status === "waiting");
		const cancelled = flow(await controls.execute("auth.cancel", { flowId: admitted.id }));
		expect(cancelled).toEqual({ id: admitted.id, provider: "anthropic", status: "cancelled", stored: false });
		await expect(
			controls.execute("auth.answer", { flowId: admitted.id, promptId: promptId(waiting), value: "secret" }),
		).rejects.toThrow("Authorization operation failed");
		await Bun.sleep(1);
		expect(rejected).toBe(true);
	});

	for (const url of [
		"http://example.com/login",
		"javascript:alert(1)",
		"https://username:password@example.com/login",
		"https://example.com/login?access_token=secret",
		"https://example.com/login?code=credential-code",
		"https://example.com/login?id_token_add_organizations=credential-token",
		"https://example.com/login?%2561ccess_token=secret",
		"https://example.com/login#access_token=secret",
		"https://example.com/login?next=%250Aunsafe",
		"https://example.com/\nlogin",
		"https://example.com/login?state=persisted-secret",
		"https://example.com/login?state=persisted%252Dsecret",
	]) {
		it(`rejects unsafe authorization URL ${JSON.stringify(url)}`, async () => {
			await auth.set("anthropic", { type: "api_key", key: "persisted-secret" });
			const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
				callbacks.onAuth({ url });
			});
			restore.push(() => login.mockRestore());
			const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
			const failed = await observe(controls, admitted.id, state => state.status === "error");
			expect(failed.url).toBeUndefined();
			expect(failed.error).toBe("Provider supplied an unsafe authorization URL");
			expect(JSON.stringify(failed)).not.toContain("persisted-secret");
		});
	}

	it("exposes only the narrow ephemeral device challenge and clears it on settlement", async () => {
		const release = Promise.withResolvers<void>();
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.onAuth({ url: "https://github.com/login/device", instructions: "Enter code: ABCD-EFGH" });
			await release.promise;
			await auth.set("github-copilot", {
				type: "oauth",
				access: "secret-access-token",
				refresh: "secret-refresh-token",
				expires: Date.now() + 60_000,
			});
		});
		restore.push(() => login.mockRestore());
		try {
			const admitted = flow(await controls.execute("auth.start", { provider: "github-copilot" }));
			const presented = await observe(controls, admitted.id, state => state.verificationCode !== undefined);
			expect(presented.verificationCode).toBe("ABCD-EFGH");
			release.resolve();
			const stored = await observe(controls, admitted.id, state => state.status === "stored");
			expect(stored.verificationCode).toBeUndefined();
			expect(stored.url).toBeUndefined();
			expect(JSON.stringify([presented, stored])).not.toContain("secret-");
		} finally {
			release.resolve();
		}
	});

	it("answers manual-code callbacks and rejects provider URLs that echo submitted answers", async () => {
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			const manual = (callbacks as OAuthLoginCallbacks).onManualCodeInput;
			if (!manual) throw new Error("Missing manual code callback");
			const value = await manual();
			callbacks.onAuth({ url: `https://example.com/login?state=${encodeURIComponent(value)}` });
		});
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		const waiting = await observe(controls, admitted.id, state => state.status === "waiting");
		await controls.execute("auth.answer", { flowId: admitted.id, promptId: promptId(waiting), value: "secret/code" });
		const failed = await observe(controls, admitted.id, state => state.status === "error");
		expect(failed.error).toBe("Provider supplied an unsafe authorization URL");
		expect(JSON.stringify(failed)).not.toContain("secret");
	});

	it("rejects overlapping callbacks and no-storage provider success", async () => {
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			await Promise.all([callbacks.onPrompt({ message: "First" }), callbacks.onPrompt({ message: "Second" })]);
		});
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		const failed = await observe(controls, admitted.id, state => state.status === "error");
		expect(failed).toMatchObject({ error: "Authorization failed", errorCode: "unknown" });
		await Bun.sleep(1);
		login.mockResolvedValue(undefined);
		const next = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		const noStorage = await observe(controls, next.id, state => state.status === "error");
		expect(noStorage.stored).toBe(false);
		expect(noStorage.error).toBe("Authorization failed");
	});

	it("bounds prompt retention and honors allowEmpty", async () => {
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			const prompt: OAuthPrompt = { message: "Continue", allowEmpty: true };
			for (let index = 0; index < 17; index += 1) await callbacks.onPrompt(prompt);
		});
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		let previous = "";
		for (let index = 0; index < 16; index += 1) {
			const waiting = await observe(
				controls,
				admitted.id,
				state => state.status === "waiting" && state.prompt?.id !== previous,
			);
			previous = promptId(waiting);
			expect(waiting.prompt?.allowEmpty).toBe(true);
			await controls.execute("auth.answer", { flowId: admitted.id, promptId: previous, value: "" });
		}
		const failed = await observe(controls, admitted.id, state => state.status === "error");
		expect(failed).toMatchObject({ error: "Authorization failed", errorCode: "unknown" });
		expect(failed.prompt).toBeUndefined();
	});

	it("accepts ordinary HTTPS PKCE parameters and static console fragments", async () => {
		let index = 0;
		const urls = [
			{
				provider: "anthropic",
				url: "https://example.com/oauth?code=true&response_type=code&code_challenge=public-pkce-challenge&state=public-nonce",
			},
			{ provider: "anthropic", url: "https://example.com/studio/#api-keys" },
			{
				provider: "openai-codex",
				url: "https://example.com/oauth?response_type=code&id_token_add_organizations=true&codex_cli_simplified_flow=true",
			},
		];
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.onAuth({ url: urls[index++]!.url });
			await callbacks.onPrompt({ message: "Paste code" });
		});
		restore.push(() => login.mockRestore());
		for (const { provider, url } of urls) {
			const admitted = flow(await controls.execute("auth.start", { provider }));
			const waiting = await observe(controls, admitted.id, state => state.status === "waiting");
			expect(waiting.url).toBe(url);
			await controls.execute("auth.cancel", { flowId: admitted.id });
			await Bun.sleep(1);
		}
	});

	it("cancels an active provider during actual session disposal", async () => {
		let aborted = false;
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.signal?.addEventListener(
				"abort",
				() => {
					aborted = true;
				},
				{ once: true },
			);
			await callbacks.onPrompt({ message: "Wait" });
		});
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		await observe(controls, admitted.id, state => state.status === "waiting");
		await session.dispose();
		expect(aborted).toBe(true);
		await expect(controls.execute("auth.read", { flowId: admitted.id })).rejects.toThrow(
			"Authorization service is no longer active",
		);
		expect(auth.get("anthropic")).toBeUndefined();
	});

	it("does not return success for a key write that outlives its session identity", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalSet = auth.set.bind(auth);
		const set = spyOn(auth, "set").mockImplementation(async (provider, credential) => {
			entered.resolve();
			await release.promise;
			await originalSet(provider, credential);
		});
		restore.push(() => set.mockRestore());
		const pending = controls.execute("auth.apiKey.store", { provider: "anthropic", key: "late-key" });
		void pending.catch(() => {});
		await entered.promise;
		const identity = spyOn(session.sessionManager, "getSessionId").mockReturnValue("replacement");
		try {
			release.resolve();
			await expect(pending).rejects.toThrow("Authorization operation failed or is no longer available");
			expect(auth.get("anthropic")).toEqual({
				type: "api_key",
				key: "late-key",
				origin: "https://api.anthropic.com",
			});
		} finally {
			identity.mockRestore();
			release.resolve();
		}
	});

	it("fences same-ID identity generation changes, host retirement and session disposal", async () => {
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			await callbacks.onPrompt({ message: "Wait" });
		});
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		const waiting = await observe(controls, admitted.id, state => state.status === "waiting");
		const generation = session.sessionManager.getSessionIdentityGeneration();
		const identity = spyOn(session.sessionManager, "getSessionIdentityGeneration").mockReturnValue(generation + 1);
		try {
			await expect(
				controls.execute("auth.answer", { flowId: admitted.id, promptId: promptId(waiting), value: "secret" }),
			).rejects.toThrow("Authorization service is no longer active");
		} finally {
			identity.mockRestore();
		}
		await expect(controls.execute("auth.status", { provider: "anthropic" })).rejects.toThrow(
			"Authorization service is no longer active",
		);
		const lifetime = new AbortController();
		const retired = new AuthorizationControls(session, { signal: lifetime.signal });
		lifetime.abort();
		await expect(retired.execute("auth.apiKey.store", { provider: "anthropic", key: "secret" })).rejects.toThrow(
			"Authorization service is no longer active",
		);
		await retired.close();
		const disposed = new AuthorizationControls(session);
		await session.dispose();
		await expect(disposed.execute("auth.status", { provider: "anthropic" })).rejects.toThrow(
			"Authorization service is no longer active",
		);
		expect(auth.get("anthropic")).toBeUndefined();
	});

	it("bounds close for an abort-ignoring provider and rejects callbacks after retirement", async () => {
		await controls.close();
		controls = new AuthorizationControls(session, { joinMs: 5 });
		const release = Promise.withResolvers<void>();
		let callbacks: OAuthLoginCallbacks | undefined;
		const login = spyOn(auth, "login").mockImplementation(async (_provider, value) => {
			callbacks = value;
			await release.promise;
		});
		restore.push(() => login.mockRestore());
		try {
			await controls.execute("auth.start", { provider: "anthropic" });
			await Bun.sleep(1);
			await expect(controls.close()).rejects.toThrow("Authorization provider did not stop");
			if (!callbacks) throw new Error("Expected provider callbacks");
			expect(() => callbacks?.onAuth({ url: "https://example.com/login" })).toThrow("Authorization stopped");
			release.resolve();
			await controls.close();
		} finally {
			release.resolve();
		}
	});

	it("expires pending flows and validates literal keys and closed operation names", async () => {
		await controls.close();
		controls = new AuthorizationControls(session, { deadlineMs: 5 });
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			await callbacks.onPrompt({ message: "Wait" });
		});
		restore.push(() => login.mockRestore());
		const admitted = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		const expired = await observe(controls, admitted.id, state => state.status === "error");
		expect(expired.error).toBe("Authorization timed out");
		await Bun.sleep(1);
		expect(providerStatus(await controls.execute("auth.status", { provider: "anthropic" })).flow).toEqual({
			flowId: admitted.id,
			status: "error",
			providerSettled: true,
		});
		for (const key of ["", "!echo credential", " key ", "key\nvalue"]) {
			await expect(controls.execute("auth.apiKey.store", { provider: "anthropic", key })).rejects.toThrow(
				"Authorization operation failed",
			);
		}
		await expect(controls.execute("auth.start", { provider: "opencodex" })).rejects.toThrow(
			"Authorization operation failed",
		);
		await expect(controls.execute("auth.status", { provider: "../../unknown" })).rejects.toThrow(
			"Authorization operation failed",
		);
		await expect(
			controls.execute("auth.status", { provider: "anthropic", key: "unexpected-secret" }),
		).rejects.toThrow("Authorization operation failed");
		expect(isAuthorizationControlOperation("auth.login.arbitrary")).toBe(false);
		expect(isAuthorizationControlOperation("auth.providers")).toBe(false);
		expect(isAuthorizationControlOperation("auth.apiKey.store")).toBe(true);
		expect(auth.get("anthropic")).toBeUndefined();
	});

	it("still refuses providers that models.yml does not configure and keeps custom providers off OAuth enrollment", async () => {
		const configured = "sdk-configured-empty";
		const unconfigured = "sdk-unconfigured-provider";
		const modelsPath = path.join(dir, "configured-models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					[configured]: { api: "openai-completions", baseUrl: "https://configured.example/v1", models: [] },
				},
			}),
		);
		const settings = Settings.isolated();
		const registry = new ModelRegistry(auth, modelsPath, settings);
		const customSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(dir),
			settings,
			modelRegistry: registry,
		});
		const customControls = new AuthorizationControls(customSession);
		const refresh = spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
		const login = spyOn(auth, "login");
		try {
			expect(registry.getError()).toBeUndefined();
			expect(registry.getConfiguredProviderIds()).toContain(configured);
			expect(registry.getConfiguredProviderIds()).not.toContain(unconfigured);
			for (const [operation, input] of [
				["auth.status", { provider: unconfigured }],
				["auth.start", { provider: unconfigured }],
				["auth.apiKey.store", { provider: unconfigured, key: "unconfigured-private-key" }],
				["auth.status", { provider: `${configured}/../${unconfigured}` }],
				["auth.start", { provider: configured }],
			] as const) {
				await expect(customControls.execute(operation, input)).rejects.toThrow(
					"Authorization operation failed or is no longer available",
				);
			}
			expect(login).not.toHaveBeenCalled();
			expect(refresh).not.toHaveBeenCalled();
			expect(auth.get(unconfigured)).toBeUndefined();
			expect(auth.get(configured)).toBeUndefined();
			const inventory = await customControls.execute("auth.providers.status", {});
			if (!Array.isArray(inventory)) throw new Error("Expected provider status inventory");
			expect((inventory as AuthorizationProviderStatus[]).map(status => status.provider)).not.toContain(
				unconfigured,
			);
		} finally {
			await customControls.close();
			await customSession.dispose();
			login.mockRestore();
			refresh.mockRestore();
			await registry.dispose();
			await settings.close();
		}
	});

	it("leaves built-in model selection unchanged and keeps an enrolled empty custom provider unselectable", async () => {
		const provider = "sdk-empty-selection";
		const key = "sdk-empty-selection-private-key";
		const modelsPath = path.join(dir, "selection-models.json");
		const writeModels = (config: { models: { id: string }[]; credential?: "store" }) =>
			Bun.write(
				modelsPath,
				JSON.stringify({
					providers: {
						[provider]: { api: "openai-completions", baseUrl: "https://selection.example/v1", ...config },
					},
				}),
			);
		await writeModels({ models: [] });
		// A stored built-in key gives the available-model comparison real content.
		await auth.set("anthropic", { type: "api_key", key: "sdk-built-in-selection-key" });
		const baselineSettings = Settings.isolated();
		const baseline = new ModelRegistry(auth, path.join(dir, "absent-models.json"), baselineSettings);
		const settings = Settings.isolated();
		const registry = new ModelRegistry(auth, modelsPath, settings);
		const customSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(dir),
			settings,
			modelRegistry: registry,
		});
		const customControls = new AuthorizationControls(customSession);
		const scope = customSession.credentialSessionId;
		const fetched: string[] = [];
		using _fetch = hookFetch(async input => {
			fetched.push(String(input));
			throw new Error("network is disabled in this test");
		});
		const keys = (models: readonly { provider: string; id: string }[]) =>
			models.map(model => `${model.provider}/${model.id}`).sort();
		const builtIn = (models: readonly { provider: string; id: string }[]) =>
			keys(models.filter(model => model.provider !== provider));
		const custom = (models: readonly { provider: string; id: string }[]) =>
			models.filter(model => model.provider === provider);
		try {
			expect(registry.getError()).toBeUndefined();
			const builtInCatalog = builtIn(baseline.getAll(scope));
			const builtInAvailable = builtIn(baseline.getAvailable(scope));
			expect(builtInCatalog.length).toBeGreaterThan(0);
			expect(builtInAvailable.some(model => model.startsWith("anthropic/"))).toBe(true);
			expect(builtIn(registry.getAll(scope))).toEqual(builtInCatalog);
			expect(builtIn(registry.getAvailable(scope))).toEqual(builtInAvailable);
			const selectedBefore = customSession.model;

			expect(await customControls.execute("auth.apiKey.store", { provider, key })).toEqual({
				provider,
				saved: true,
				catalogRefreshed: true,
			});
			expect(registry.getError()).toBeUndefined();
			expect(providerStatus(await customControls.execute("auth.status", { provider }))).toMatchObject({
				stored: true,
				configured: true,
			});
			expect(builtIn(registry.getAll(scope))).toEqual(builtInCatalog);
			expect(builtIn(registry.getAvailable(scope))).toEqual(builtInAvailable);
			expect(keys(customSession.getAvailableModels())).toEqual(keys(registry.getAvailable(scope)));
			expect(custom(registry.getAll(scope))).toEqual([]);
			expect(custom(registry.getAvailable(scope))).toEqual([]);
			expect(custom(customSession.getAvailableModels())).toEqual([]);
			expect(registry.find(provider, "any-model", scope)).toBeUndefined();
			expect(customSession.model).toBe(selectedBefore);
			// The post-store refresh is online-if-uncached; with the network down the catalog is unchanged.
			expect(fetched).toContain("https://selection.example/v1/models");

			// The provider becomes selectable only once its catalog declares a model
			// backed by the key that enrollment stored.
			await writeModels({ models: [{ id: "selection-model" }], credential: "store" });
			await registry.refresh("offline", scope);
			expect(registry.getError()).toBeUndefined();
			expect(keys(custom(registry.getAvailable(scope)))).toEqual([`${provider}/selection-model`]);
			expect(keys(custom(customSession.getAvailableModels()))).toEqual([`${provider}/selection-model`]);
			expect(builtIn(registry.getAll(scope))).toEqual(builtInCatalog);
			expect(builtIn(registry.getAvailable(scope))).toEqual(builtInAvailable);
		} finally {
			await customControls.close();
			await customSession.dispose();
			await registry.dispose();
			await baseline.dispose();
			await settings.close();
			await baselineSettings.close();
		}
	});

	async function settled(provider: string): Promise<void> {
		for (let attempt = 0; attempt < 200; attempt += 1) {
			if (providerStatus(await controls.execute("auth.status", { provider })).flow?.providerSettled !== false)
				return;
			await Bun.sleep(1);
		}
		throw new Error("Authorization flow did not settle");
	}

	it("derives enrollment and key storage from the provider auth catalog", async () => {
		expect(providerStatus(await controls.execute("auth.status", { provider: "openai-codex" }))).toMatchObject({
			displayName: "ChatGPT Plus/Pro (Codex)",
			category: "subscription",
			canEnroll: true,
			canStoreApiKey: false,
		});
		await expect(
			controls.execute("auth.apiKey.store", { provider: "openai-codex", key: "sk-codex-unused" }),
		).rejects.toThrow("Authorization operation failed");
		expect(auth.get("openai-codex")).toBeUndefined();
		expect(providerStatus(await controls.execute("auth.status", { provider: "jetbrains-junie" }))).toMatchObject({
			canEnroll: false,
			canStoreApiKey: true,
		});
		const device = providerStatus(await controls.execute("auth.status", { provider: "openai-codex-device" }));
		expect(device.desktopHidden).toBe(true);
		expect(device.methods.apiKey).toBeUndefined();
	});

	it("keeps status available and reports missing destinations through sign-in and key storage dispatch", async () => {
		const destination = spyOn(session.modelRegistry, "getCredentialBaseUrl").mockReturnValue(undefined);
		const login = spyOn(auth, "login").mockResolvedValue(undefined);
		restore.push(
			() => destination.mockRestore(),
			() => login.mockRestore(),
		);
		const provider = "anthropic";
		expect(providerStatus(await controls.execute("auth.status", { provider })).provider).toBe(provider);
		const surface = { authorizationControl: controls.execute.bind(controls) } as unknown as ControlSurface;
		for (const operation of ["auth.start", "auth.apiKey.store"] as const) {
			const response = await dispatchControl(surface, findOperation("control", operation), {
				id: operation,
				operation,
				input: operation === "auth.start" ? { provider } : { provider, key: "private-request-key" },
			});
			expect(response).toEqual({
				id: operation,
				ok: false,
				error: {
					code: "credential_origin_required",
					message: "Set a single provider address before signing in or saving an API key.",
				},
			});
		}
		expect(login).not.toHaveBeenCalled();
		expect(auth.get(provider)).toBeUndefined();
	});

	it("passes built-in prompt metadata and progress, labels extension prompts, and marks the code fallback", async () => {
		registerOAuthProvider({
			id: "sdk-auth-extension",
			name: "SDK Extension",
			sourceId: "sdk-auth-test",
			login: async () => "unused",
		});
		restore.push(() => unregisterOAuthProviders("sdk-auth-test"));
		const login = spyOn(auth, "login").mockImplementation(async (provider, callbacks) => {
			if (provider === "anthropic") {
				callbacks.onProgress?.("Waiting for the browser callback");
				await callbacks.onManualCodeInput?.();
				return;
			}
			expect(callbacks.onProgress).toBeUndefined();
			await callbacks.onPrompt({ message: "Extension text", placeholder: "ext-placeholder", kind: "email" });
		});
		restore.push(() => login.mockRestore());

		const browser = flow(await controls.execute("auth.start", { provider: "anthropic" }));
		const awaitingCallback = await observe(controls, browser.id, state => state.status === "waiting");
		expect(awaitingCallback.progress).toBe("Waiting for the browser callback");
		expect(awaitingCallback.prompt).toEqual({
			id: promptId(awaitingCallback),
			message: "Paste the authorization code (or full redirect URL)",
			allowEmpty: false,
			kind: "code",
			fallback: true,
		});
		await controls.execute("auth.cancel", { flowId: browser.id });
		await settled("anthropic");

		const manual = flow(await controls.execute("auth.start", { provider: "anthropic", manualCode: true }));
		const pasting = await observe(controls, manual.id, state => state.status === "waiting");
		expect(pasting.prompt?.fallback).toBeUndefined();
		await controls.execute("auth.cancel", { flowId: manual.id });
		await settled("anthropic");

		const baseUrl = "https://extension.example/v1";
		const destination = spyOn(session.modelRegistry, "getCredentialBaseUrl").mockReturnValue(baseUrl);
		restore.push(() => destination.mockRestore());
		const extension = flow(await controls.execute("auth.start", { provider: "sdk-auth-extension" }));
		const extensionPrompt = await observe(controls, extension.id, state => state.status === "waiting");
		expect(login.mock.calls[2]?.[2]).toEqual({ manualCode: false, baseUrl });
		expect(extensionPrompt.prompt).toEqual({
			id: promptId(extensionPrompt),
			message: "Enter the authorization answer supplied by the provider",
			allowEmpty: false,
			kind: "email",
		});
		expect(extensionPrompt.progress).toBeUndefined();
		await controls.execute("auth.cancel", { flowId: extension.id });
	});

	it("reports the catalog key page in provider status", async () => {
		expect(await controls.execute("auth.status", { provider: "groq" })).toMatchObject({
			docsUrl: "https://console.groq.com/keys",
		});
	});

	for (const provider of ["google-antigravity", "google-gemini-cli"]) {
		it(`allows only cleanup of stored ${provider} credentials`, async () => {
			await auth.set(provider, { type: "oauth", access: "secret", refresh: "token", expires: Date.now() + 60000 });
			const inventory = async () =>
				(await controls.execute("auth.providers.status", {})) as AuthorizationProviderStatus[];
			expect((await inventory()).find(row => row.provider === provider)).toMatchObject({
				methods: {},
				canStoreApiKey: false,
				canEnroll: false,
				configured: false,
				stored: true,
			});
			await expect(controls.execute("auth.apiKey.store", { provider, key: "replacement" })).rejects.toThrow();
			await expect(controls.execute("auth.start", { provider })).rejects.toThrow();
			const accounts = (await controls.execute("auth.accounts.list", { provider })) as { id: string }[];
			expect(accounts).toHaveLength(1);
			await controls.execute("auth.accounts.remove", { provider, accountId: accounts[0].id });
			expect(auth.listCredentialInventory(provider)).toHaveLength(0);
			expect((await inventory()).some(row => row.provider === provider)).toBe(false);
			await expect(controls.execute("auth.accounts.list", { provider })).rejects.toThrow();
		});
	}

	it("lists and admits catalog providers that have no models yet", async () => {
		const listed = (await controls.execute("auth.providers.status", {})) as AuthorizationProviderStatus[];
		for (const provider of ["devin", "llama.cpp", "omlx", "rapid-mlx"])
			expect(listed.map(status => status.provider)).toContain(provider);
		expect(providerStatus(await controls.execute("auth.status", { provider: "omlx" }))).toMatchObject({
			category: "local",
			canEnroll: false,
			canStoreApiKey: true,
			methods: { keyless: true },
		});
		expect(providerStatus(await controls.execute("auth.status", { provider: "devin" }))).toMatchObject({
			canEnroll: false,
			canStoreApiKey: false,
		});
	});

	it("completes a GitHub Enterprise device flow and passes only the device code as instructions", async () => {
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			// An unknown kind is treated as a secret; the enterprise domain prompt declares url.
			await callbacks.onPrompt({ message: "Unknown kind", kind: "mystery" as OAuthPrompt["kind"] });
			const domain = await callbacks.onPrompt({ message: "GitHub Enterprise URL/domain", kind: "url" });
			callbacks.onAuth({ url: `https://${domain}/login/device`, instructions: "Enter code: ABCD-1234" });
			await callbacks.onPrompt({ message: "Hold", kind: "text" });
		});
		restore.push(() => login.mockRestore());
		const started = flow(await controls.execute("auth.start", { provider: "github-copilot" }));
		const unknownKind = await observe(controls, started.id, state => state.status === "waiting");
		expect(unknownKind.prompt?.kind).toBe("secret");
		await controls.execute("auth.answer", { flowId: started.id, promptId: promptId(unknownKind), value: "x" });
		const enterprise = await observe(
			controls,
			started.id,
			state => state.status === "waiting" && state.prompt?.id !== unknownKind.prompt?.id,
		);
		expect(enterprise.prompt?.kind).toBe("url");
		await controls.execute("auth.answer", {
			flowId: started.id,
			promptId: promptId(enterprise),
			value: "company.ghe.com",
		});
		const device = await observe(controls, started.id, state => state.url !== undefined);
		expect(device).toMatchObject({
			status: "waiting",
			url: "https://company.ghe.com/login/device",
			verificationCode: "ABCD-1234",
			instructions: "Enter code: ABCD-1234",
		});
		expect(device.errorCode).toBeUndefined();
		await controls.execute("auth.cancel", { flowId: started.id });
	});

	it("withholds device-flow instruction text that is not just the code", async () => {
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			callbacks.onAuth({ url: "https://github.com/login/device", instructions: "Visit the page and sign in" });
			await callbacks.onPrompt({ message: "Hold", kind: "text" });
		});
		restore.push(() => login.mockRestore());
		const started = flow(await controls.execute("auth.start", { provider: "kiro" }));
		const waiting = await observe(controls, started.id, state => state.status === "waiting");
		expect(waiting.instructions).toBeUndefined();
		expect(waiting.verificationCode).toBeUndefined();
		await controls.execute("auth.cancel", { flowId: started.id });
	});

	it("keeps enrollment for an extension that signs in under a built-in key-only id", async () => {
		expect(providerStatus(await controls.execute("auth.status", { provider: "groq" })).canEnroll).toBe(false);
		registerOAuthProvider({ id: "groq", name: "Groq SSO", sourceId: "sdk-auth-test", login: async () => "unused" });
		registerOAuthProvider({
			id: "sdk-auth-named",
			name: `Line one\nline two ${"x".repeat(300)}`,
			sourceId: "sdk-auth-test",
			login: async () => "unused",
		});
		restore.push(() => unregisterOAuthProviders("sdk-auth-test"));
		const named = providerStatus(await controls.execute("auth.status", { provider: "sdk-auth-named" }));
		expect(named.displayName.startsWith("Line one line two")).toBe(true);
		expect(named.displayName.length).toBeLessThanOrEqual(120);
		expect(providerStatus(await controls.execute("auth.status", { provider: "groq" }))).toMatchObject({
			canEnroll: true,
			canStoreApiKey: true,
			methods: { signIn: { kind: "browser", manualCodeFallback: true }, apiKey: { replacesSignIn: true } },
		});
	});

	it("keeps a no-loopback provider's own paste prompt instead of the generic fallback", async () => {
		const login = spyOn(auth, "login").mockImplementation(async (_provider, callbacks) => {
			expect(callbacks.onManualCodeInput).toBeUndefined();
			await callbacks.onPrompt({ message: "Paste the full zcode://oauth/callback URL", kind: "code" });
		});
		restore.push(() => login.mockRestore());
		const started = flow(await controls.execute("auth.start", { provider: "glm-zcode" }));
		const waiting = await observe(controls, started.id, state => state.status === "waiting");
		expect(waiting.prompt).toEqual({
			id: promptId(waiting),
			message: "Paste the full zcode://oauth/callback URL",
			allowEmpty: false,
			kind: "code",
		});
		await controls.execute("auth.cancel", { flowId: started.id });
	});

	it("reports failures as fixed error codes and completes keyless providers without a credential", async () => {
		const failures = [
			["deepseek API key validation failed: 401 secret-upstream-body", "invalid_key"],
			["deepseek API key validation failed: request failed (fetch failed secret-host)", "network"],
			["OAuth authorization was declined by user secret-detail", "cancelled"],
			["access_denied secret-detail", "provider_rejected"],
			// A refused token exchange is the provider declining the sign-in, not a bad key.
			["Token exchange failed: 401 Unauthorized secret-detail", "provider_rejected"],
		] as const;
		for (const [message, errorCode] of failures) {
			const login = spyOn(auth, "login").mockRejectedValue(new Error(message));
			try {
				const started = flow(await controls.execute("auth.start", { provider: "anthropic" }));
				const failed = await observe(controls, started.id, state => state.status === "error");
				expect(failed.errorCode).toBe(errorCode);
				expect(JSON.stringify(failed)).not.toContain("secret");
				await settled("anthropic");
			} finally {
				login.mockRestore();
			}
		}
		const login = spyOn(auth, "login").mockResolvedValue(undefined);
		restore.push(() => login.mockRestore());
		const keyless = flow(await controls.execute("auth.start", { provider: "ollama" }));
		expect(await observe(controls, keyless.id, state => state.status !== "authorizing")).toMatchObject({
			status: "stored",
			stored: false,
		});
	});

	it("validates a key against the provider before replacing stored credentials", async () => {
		await auth.set("deepseek", { type: "api_key", key: "sk-deepseek-previous" });
		const surface = { authorizationControl: controls.execute.bind(controls) } as unknown as ControlSurface;
		const row = findOperation("control", "auth.apiKey.store");
		{
			using _fetch = hookFetch(() => new Response("unauthorized sk-deepseek-rejected", { status: 401 }));
			const response = await dispatchControl(surface, row, {
				id: "rejected-key",
				operation: "auth.apiKey.store",
				input: { provider: "deepseek", key: "sk-deepseek-rejected" },
			});
			expect(response).toEqual({
				id: "rejected-key",
				ok: false,
				error: { code: "invalid_key", message: "The provider rejected the API key" },
			});
		}
		{
			using _fetch = hookFetch(() => {
				throw new Error("connect ECONNREFUSED");
			});
			await expect(
				controls.execute("auth.apiKey.store", { provider: "deepseek", key: "sk-deepseek-offline" }),
			).rejects.toMatchObject({ code: "network", message: "Could not reach the provider" });
		}
		for (const response of [
			() => new Response("rate limited sk-deepseek-busy", { status: 429 }),
			() => new Response("upstream down", { status: 503 }),
			() => new Response("<html>login portal</html>", { status: 200 }),
		]) {
			using _fetch = hookFetch(response);
			await expect(
				controls.execute("auth.apiKey.store", { provider: "deepseek", key: "sk-deepseek-busy" }),
			).rejects.toMatchObject({
				code: "provider_unavailable",
				message: "The provider could not check the key right now",
			});
		}
		expect(auth.get("deepseek")).toEqual({ type: "api_key", key: "sk-deepseek-previous" });
		{
			using _fetch = hookFetch(() => Response.json({ data: [{ id: "deepseek-chat" }] }));
			expect(
				await controls.execute("auth.apiKey.store", { provider: "deepseek", key: "sk-deepseek-accepted" }),
			).toEqual({ provider: "deepseek", saved: true, catalogRefreshed: true });
		}
		expect(auth.get("deepseek")).toEqual({
			type: "api_key",
			key: "sk-deepseek-accepted",
			origin: "https://api.deepseek.com",
		});
	});

	it("stores a Kiro API key bound to the API host when OAuth was effective", async () => {
		const savedEnv = {
			KIRO_BASE_URL: process.env.KIRO_BASE_URL,
			KIRO_REGION: process.env.KIRO_REGION,
			KIRO_API_REGION: process.env.KIRO_API_REGION,
			KIRO_API_KEY: process.env.KIRO_API_KEY,
		};
		delete process.env.KIRO_BASE_URL;
		delete process.env.KIRO_API_KEY;
		process.env.KIRO_REGION = "us-east-1";
		process.env.KIRO_API_REGION = "us-east-1";
		try {
			await auth.set("kiro", [
				{
					type: "oauth",
					access: "social-access",
					refresh: "social-refresh",
					expires: Date.now() + 3_600_000,
					origin: "https://codewhisperer.us-east-1.amazonaws.com",
				},
			]);
			expect(auth.getEffectiveCredentialType("kiro")).toBe("oauth");
			const model = session.modelRegistry.find("kiro", "auto");
			if (!model) throw new Error("Expected a bundled Kiro model");
			await controls.execute("auth.apiKey.store", { provider: "kiro", key: "ksk_sdk_api_key" });
			expect(auth.get("kiro")).toEqual({
				type: "api_key",
				key: "ksk_sdk_api_key",
				origin: "https://q.us-east-1.amazonaws.com",
			});
			await expect(session.modelRegistry.getApiKey(model)).resolves.toBe("ksk_sdk_api_key");
		} finally {
			for (const [name, value] of Object.entries(savedEnv)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	it("stores a Kiro API key when the loaded OAuth catalog uses CodeWhisperer hosts", async () => {
		const savedEnv = {
			KIRO_BASE_URL: process.env.KIRO_BASE_URL,
			KIRO_REGION: process.env.KIRO_REGION,
			KIRO_API_REGION: process.env.KIRO_API_REGION,
			KIRO_API_KEY: process.env.KIRO_API_KEY,
		};
		delete process.env.KIRO_BASE_URL;
		delete process.env.KIRO_API_KEY;
		process.env.KIRO_REGION = "us-east-1";
		process.env.KIRO_API_REGION = "us-east-1";
		const oauthOrigin = "https://codewhisperer.us-east-1.amazonaws.com";
		const apiOrigin = "https://q.us-east-1.amazonaws.com";
		const modelsPath = path.join(dir, "kiro-oauth-models.json");
		await Bun.write(
			modelsPath,
			JSON.stringify({
				providers: {
					kiro: {
						baseUrl: `${apiOrigin}/`,
						api: "kiro-codewhisperer-stream",
						credential: "store",
						models: [{ id: "auto", baseUrl: `${oauthOrigin}/` }],
					},
				},
			}),
		);
		await auth.set("kiro", {
			type: "oauth",
			access: "social-access",
			refresh: "social-refresh",
			expires: Date.now() + 3_600_000,
			origin: oauthOrigin,
		});
		const settings = Settings.isolated();
		const registry = new ModelRegistry(auth, modelsPath, settings);
		const kiroSession = new AgentSession({
			agent: new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(dir),
			settings,
			modelRegistry: registry,
		});
		const kiroControls = new AuthorizationControls(kiroSession);
		const refresh = spyOn(registry, "refreshProvider").mockResolvedValue(undefined);
		try {
			expect(registry.getError()).toBeUndefined();
			await kiroControls.execute("auth.apiKey.store", { provider: "kiro", key: "ksk_oauth_catalog_key" });
			expect(auth.get("kiro")).toEqual({ type: "api_key", key: "ksk_oauth_catalog_key", origin: apiOrigin });
		} finally {
			refresh.mockRestore();
			await kiroControls.close();
			await kiroSession.dispose();
			await registry.dispose();
			await settings.close();
			for (const [name, value] of Object.entries(savedEnv)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	it("binds a first-time split-region Kiro OAuth login to the OAuth endpoint and resolves it at runtime", async () => {
		const savedEnv = {
			KIRO_BASE_URL: process.env.KIRO_BASE_URL,
			KIRO_REGION: process.env.KIRO_REGION,
			KIRO_API_REGION: process.env.KIRO_API_REGION,
			KIRO_API_KEY: process.env.KIRO_API_KEY,
		};
		delete process.env.KIRO_BASE_URL;
		delete process.env.KIRO_API_KEY;
		process.env.KIRO_REGION = "ap-northeast-1";
		process.env.KIRO_API_REGION = "eu-west-3";
		const loginKiro = spyOn(kiroLoginModule, "loginKiro").mockImplementation(async options => {
			options.onAuth("https://device.sso.ap-northeast-1.amazonaws.com/", "Enter code: SPLIT-CODE");
			return { access: "split-access", refresh: "split-refresh", expires: Date.now() + 3_600_000 };
		});
		restore.push(() => loginKiro.mockRestore());
		try {
			const started = flow(await controls.execute("auth.start", { provider: "kiro" }));
			await observe(controls, started.id, state => state.status === "stored");
			expect(auth.get("kiro")).toMatchObject({
				type: "oauth",
				access: "split-access",
				origin: "https://codewhisperer.ap-northeast-1.amazonaws.com",
			});
			expect(auth.getEffectiveCredentialType("kiro")).toBe("oauth");
			const model = session.modelRegistry.find("kiro", "auto");
			if (!model) throw new Error("Expected a bundled Kiro model");
			const resolved = await session.modelRegistry.getApiKey(model);
			expect(JSON.parse(resolved!)).toMatchObject({ token: "split-access" });
		} finally {
			for (const [name, value] of Object.entries(savedEnv)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		}
	});

	it("refuses a key no request header can carry as invalid_key, but not a check cut short by retirement", async () => {
		await auth.set("deepseek", { type: "api_key", key: "sk-deepseek-previous" });
		let fetches = 0;
		{
			using _fetch = hookFetch(() => {
				fetches += 1;
				return Response.json({ data: [{ id: "deepseek-chat" }] });
			});
			for (const key of ["sk-deepseek-\u200bbad", "sk-deepseek-한글", "sk-deepseek-\u0085bad"]) {
				const refused = controls.execute("auth.apiKey.store", { provider: "deepseek", key });
				await expect(refused).rejects.toBeInstanceOf(AuthorizationKeyRejectedError);
				await expect(refused).rejects.toMatchObject({
					code: "invalid_key",
					message: "The provider rejected the API key",
				});
			}
			const surface = { authorizationControl: controls.execute.bind(controls) } as unknown as ControlSurface;
			expect(
				await dispatchControl(surface, findOperation("control", "auth.apiKey.store"), {
					id: "malformed-key",
					operation: "auth.apiKey.store",
					input: { provider: "deepseek", key: "sk-deepseek-\u200bbad" },
				}),
			).toEqual({
				id: "malformed-key",
				ok: false,
				error: { code: "invalid_key", message: "The provider rejected the API key" },
			});
		}
		expect(fetches).toBe(0);
		expect(auth.get("deepseek")).toEqual({ type: "api_key", key: "sk-deepseek-previous" });

		const lifetime = new AbortController();
		const retiring = new AuthorizationControls(session, { signal: lifetime.signal });
		try {
			using _fetch = hookFetch(async () => {
				fetches += 1;
				lifetime.abort();
				throw new Error("connect ECONNREFUSED");
			});
			const cut = retiring.execute("auth.apiKey.store", { provider: "deepseek", key: "sk-deepseek-next" });
			await expect(cut).rejects.toThrow("Authorization operation failed or is no longer available");
			await expect(cut).rejects.not.toBeInstanceOf(AuthorizationKeyRejectedError);
		} finally {
			await retiring.close();
		}
		expect(fetches).toBe(1);
		expect(auth.get("deepseek")).toEqual({ type: "api_key", key: "sk-deepseek-previous" });
	});
});
