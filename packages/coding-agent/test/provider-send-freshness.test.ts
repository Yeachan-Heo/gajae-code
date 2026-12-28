import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Model } from "@gajae-code/ai";
import { streamDevinAcp } from "@gajae-code/ai/providers/devin-acp";
import { hookFetch, markLocalModelRefusal } from "@gajae-code/utils";
import { ModelRegistry } from "../src/config/model-registry";
import { providerFailureFromAgentEnd } from "../src/sdk/host/session-runtime";
import { failedPromptOutcome } from "../src/sdk/prompt-failure";
import { AuthStorage } from "../src/session/auth-storage";
import {
	captureProviderSendCredentialSnapshot,
	createProviderSendFreshness,
	resolveProviderSendCredential,
	sameModelConfiguration,
	sameModelDefinition,
	sameModelDispatchConfiguration,
} from "../src/session/provider-send-freshness";
import { MODEL_UNAVAILABLE_RECOVERY_MESSAGE, ModelUnavailableError } from "../src/setup/model-onboarding-guidance";

const provider = "freshness-test";
const modelId = "fresh-model";

function modelsConfig(baseUrl: string): string {
	return JSON.stringify({
		providers: {
			[provider]: {
				baseUrl,
				api: "openai-responses",
				credential: "store",
				models: [{ id: modelId }],
			},
		},
	});
}

const dispatch = {
	api: "openai-responses" as const,
	url: "https://example.test/v1/responses",
	method: "POST",
	headers: new Headers(),
	body: "{}",
};

describe("provider send freshness fence", () => {
	const dirs: string[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(() => {
		for (const auth of authStorages.splice(0)) auth.close();
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	async function setup(): Promise<{ registry: ModelRegistry; modelsPath: string; authStorage: AuthStorage }> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-provider-freshness-"));
		dirs.push(dir);
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(modelsPath, modelsConfig("https://example.test/v1"));
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorages.push(authStorage);
		const registry = new ModelRegistry(authStorage, modelsPath);
		await registry.refresh("offline");
		return { registry, modelsPath, authStorage };
	}

	test("accepts omitted optional fields across catalog reloads but rejects an actual auth change", async () => {
		const { registry } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		const freshness = createProviderSendFreshness(registry, model, undefined)!;
		const current: typeof model = { ...model, isOAuth: undefined, longContextPricing: undefined };
		if (Object.hasOwn(model, "isOAuth")) delete current.isOAuth;
		if (Object.hasOwn(model, "longContextPricing")) delete current.longContextPricing;
		const lookup = vi.spyOn(registry, "getCurrentModelRow").mockReturnValue(current);
		try {
			const finalize = await freshness(dispatch);
			if (typeof finalize !== "function") throw new Error("Missing transport handoff");
			finalize();
			current.isOAuth = true;
			expect(() => finalize()).toThrow(ModelUnavailableError);
			await expect(freshness(dispatch)).rejects.toBeInstanceOf(ModelUnavailableError);
		} finally {
			lookup.mockRestore();
		}
	});

	test("accepts descriptive metadata changes but refuses operational or request/context metadata at handoff", async () => {
		const { registry } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		const descriptive: typeof model = {
			...model,
			cost: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 },
			longContextPricing: { threshold: 100_000, cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } },
			premiumMultiplier: 4,
			priority: 77,
			advertisedCapabilities: true,
		};
		const descriptiveLookup = vi.spyOn(registry, "getCurrentModelRow").mockReturnValue(descriptive);
		try {
			const freshness = createProviderSendFreshness(registry, model, undefined)!;
			const finalize = await freshness(dispatch);
			if (typeof finalize !== "function") throw new Error("Missing transport handoff");
			finalize();
			expect(sameModelConfiguration(registry, model, descriptive)).toBe(true);
			expect(sameModelDefinition(registry, model, descriptive)).toBe(false);
			expect(sameModelDefinition(registry, model, { ...model })).toBe(true);
		} finally {
			descriptiveLookup.mockRestore();
		}

		const localMetadataPatches: Array<Partial<typeof model>> = [
			{ contextWindow: model.contextWindow + 1_000 },
			{ maxTokens: model.maxTokens + 100 },
			{ maxTokensSource: model.maxTokensSource === "configured" ? "discovered" : "configured" },
			{ thinking: { mode: "budget", budget: 12_345 } as unknown as typeof model.thinking },
			{ reasoning: !model.reasoning },
			{ input: model.input.includes("image") ? ["text"] : ["text", "image"] },
			{ output: model.output?.includes("image") ? ["text"] : ["image"] },
			{ name: "Renamed Model" },
			{ contextPromotionTarget: "other-model" },
			{ streamIdleTimeoutMs: 12_345 },
		];
		for (const patch of localMetadataPatches) {
			const changed = { ...model, ...patch } as typeof model;
			const lookup = vi.spyOn(registry, "getCurrentModelRow").mockReturnValue(changed);
			try {
				const freshness = createProviderSendFreshness(registry, model, undefined)!;
				expect(sameModelConfiguration(registry, model, changed)).toBe(false);
				expect(sameModelDispatchConfiguration(registry, model, changed)).toBe(true);
				await expect(freshness(dispatch)).rejects.toBeInstanceOf(ModelUnavailableError);
			} finally {
				lookup.mockRestore();
			}
		}

		const strict = { ...model, headers: { ...(model.headers ?? {}), "x-future": "1" } } as typeof model;
		expect(sameModelConfiguration(registry, model, strict)).toBe(false);
		const unknown = { ...model, futureRequestField: { enabled: true } } as unknown as typeof model;
		expect(sameModelConfiguration(registry, model, unknown)).toBe(false);
	});

	test("waits for a pending commit, then refuses a superseded catalog row", async () => {
		const { registry, modelsPath } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId);
		expect(model).toBeDefined();
		expect(registry.isCatalogModel(model!)).toBe(true);
		const freshness = createProviderSendFreshness(registry, model!, undefined);
		expect(freshness).toBeDefined();
		await freshness!(dispatch);

		fs.writeFileSync(modelsPath, modelsConfig("https://changed.example.test/v1"));
		const gate = Promise.withResolvers<void>();
		const pendingRefresh = registry.refresh("offline", undefined, gate.promise);
		expect(registry.hasPendingSavedModelCommit()).toBe(true);

		let settled = false;
		const verdict = Promise.resolve(freshness!(dispatch)).then(
			() => {
				settled = true;
				return undefined;
			},
			(error: unknown) => {
				settled = true;
				return error;
			},
		);
		await Promise.resolve();
		expect(settled).toBe(false);

		gate.resolve();
		await pendingRefresh;
		const error = (await verdict) as Error;
		expect(error).toBeInstanceOf(ModelUnavailableError);
		expect(error).toMatchObject({ code: "model_unavailable", errorKind: "local_dispatch_refusal" });
		expect(error.message).toContain(`${provider}/${modelId}`);
	});

	test("a send cannot wait on the reload blocked by its own dispatch lease", async () => {
		const { registry } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		const controller = new AbortController();
		const freshness = createProviderSendFreshness(registry, model, undefined, undefined, controller.signal)!;
		const release = registry.reserveModelDispatch();
		if (!release) throw new Error("Expected an admitted dispatch");
		const reload = registry.refresh("offline", undefined, Promise.resolve());
		try {
			expect(registry.hasPendingSavedModelCommit()).toBe(true);
			const verdict = Promise.resolve(freshness(dispatch));
			// A mistaken wait would observe cancellation rather than the local refusal.
			controller.abort();
			await expect(verdict).rejects.toBeInstanceOf(ModelUnavailableError);
		} finally {
			release();
			await reload;
		}
		expect(registry.hasPendingSavedModelCommit()).toBe(false);
	});

	test("a dispatch lease holder does not wait for a commit queued after admission", async () => {
		const { registry } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		const releaseLease = registry.reserveModelDispatch();
		expect(releaseLease).toBeDefined();
		const gate = Promise.withResolvers<void>();
		const pendingRefresh = registry.refresh("offline", undefined, gate.promise);
		expect(registry.hasPendingSavedModelCommit()).toBe(true);
		const freshness = createProviderSendFreshness(registry, model, undefined, undefined, undefined, {
			heldDispatchLease: true,
		})!;
		let settled = false;
		const verdict = Promise.resolve(freshness(dispatch)).then(result => {
			settled = true;
			return result;
		});
		await Promise.resolve();
		expect(settled).toBe(true);
		await verdict;
		gate.resolve();
		releaseLease?.();
		await pendingRefresh;
	});

	test("interrupts a pending saved-model commit wait when the request is aborted", async () => {
		const { registry } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		const controller = new AbortController();
		const abortReason = new Error("request cancelled");
		const freshness = createProviderSendFreshness(registry, model, undefined, undefined, controller.signal)!;

		const gate = Promise.withResolvers<void>();
		const pendingRefresh = registry.refresh("offline", undefined, gate.promise);
		expect(registry.hasPendingSavedModelCommit()).toBe(true);

		let settled = false;
		const verdict = Promise.resolve(freshness(dispatch)).then(
			() => {
				settled = true;
				return undefined;
			},
			(error: unknown) => {
				settled = true;
				return error;
			},
		);
		await Promise.resolve();
		expect(settled).toBe(false);

		controller.abort(abortReason);
		const error = await verdict;
		expect(error).toBe(abortReason);
		expect(settled).toBe(true);

		gate.resolve();
		await pendingRefresh;
	});

	test("refuses a catalog-backed Devin ACP prompt when the row changes during ACP setup", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-provider-freshness-acp-"));
		dirs.push(dir);
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					devin: {
						baseUrl: "acp://devin-cli",
						api: "devin-acp",
						auth: "none",
						models: [{ id: "adaptive" }],
					},
				},
			}),
		);
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorages.push(authStorage);
		const registry = new ModelRegistry(authStorage, modelsPath);
		await registry.refresh("offline");
		const model = registry
			.getAll()
			.find(candidate => candidate.provider === "devin" && candidate.id === "adaptive") as
			| Model<"devin-acp">
			| undefined;
		expect(model).toBeDefined();
		expect(registry.isCatalogModel(model!)).toBe(true);
		const freshness = createProviderSendFreshness(registry, model!, undefined)!;
		const receipt = path.join(dir, "prompt-receipt.json");
		const fixture = path.resolve(import.meta.dir, "../../ai/test/fixtures/devin-acp-agent.ts");

		const result = streamDevinAcp(
			model!,
			{ messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }] },
			{
				devinAcp: { cliPath: process.execPath, cliArgs: [fixture, "slow-session", receipt] },
				providerSessionId: "freshness-acp-conversation",
				onProviderDispatch: freshness,
			},
		).result();

		await Bun.sleep(50);
		fs.writeFileSync(modelsPath, JSON.stringify({ providers: {} }));
		await registry.refresh("offline");

		const message = await result;
		expect(message.stopReason).toBe("error");
		expect(message.errorKind).toBe("local_dispatch_refusal");
		expect(message.errorCode).toBe("model_unavailable");
		expect(fs.existsSync(receipt)).toBe(false);
	});

	test("refuses after a failed saved-model commit", async () => {
		const { registry, modelsPath } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		const freshness = createProviderSendFreshness(registry, model, undefined)!;

		fs.writeFileSync(modelsPath, "{ not valid yaml or json");
		await registry.refresh("offline", undefined, Promise.resolve());
		expect(registry.hasFailedSavedModelCommit()).toBe(true);
		await expect(freshness(dispatch)).rejects.toBeInstanceOf(ModelUnavailableError);
	});

	test("refuses a same-definition credential-only rotation before dispatch", async () => {
		const { registry, authStorage } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		await authStorage.set(provider, { type: "api_key", key: "first-key" });
		const freshness = createProviderSendFreshness(registry, model, undefined)!;
		await freshness(dispatch);

		await authStorage.set(provider, { type: "api_key", key: "rotated-key" });
		await expect(freshness(dispatch)).rejects.toBeInstanceOf(ModelUnavailableError);
	});

	test("captures credential generation before a pending saved-model commit settles", async () => {
		const { registry, authStorage } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		await authStorage.set(provider, { type: "api_key", key: "first-key" });
		await registry.refresh("offline");
		const freshness = createProviderSendFreshness(registry, model, undefined)!;

		const gate = Promise.withResolvers<void>();
		const pendingRefresh = registry.refresh("offline", undefined, gate.promise);
		expect(registry.hasPendingSavedModelCommit()).toBe(true);
		await authStorage.set(provider, { type: "api_key", key: "rotated-key" });

		let settled = false;
		const verdict = Promise.resolve(freshness(dispatch)).then(
			() => {
				settled = true;
				return undefined;
			},
			(error: unknown) => {
				settled = true;
				return error;
			},
		);
		await Promise.resolve();
		expect(settled).toBe(false);
		gate.resolve();
		await pendingRefresh;
		await expect(verdict).resolves.toBeInstanceOf(ModelUnavailableError);
	});

	test("refuses when the row lookup synchronizes a rotated apiKeyEnv after capture", async () => {
		const apiKeyEnv = `GJC_FRESHNESS_ROTATING_KEY_${Date.now()}_${Math.random().toString(36).slice(2)}`;
		const previous = Bun.env[apiKeyEnv];
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-provider-freshness-env-"));
		dirs.push(dir);
		const modelsPath = path.join(dir, "models.yml");
		fs.writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl: "https://example.test/v1",
						api: "openai-responses",
						apiKeyEnv,
						models: [{ id: modelId }],
					},
				},
			}),
		);
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorages.push(authStorage);
		Bun.env[apiKeyEnv] = "first-key";
		try {
			const registry = new ModelRegistry(authStorage, modelsPath);
			await registry.refresh("offline");
			const model = registry
				.getAll()
				.find(candidate => candidate.provider === provider && candidate.id === modelId)!;
			const snapshot = captureProviderSendCredentialSnapshot(registry, model);
			const freshness = createProviderSendFreshness(registry, model, undefined, snapshot)!;
			await freshness(dispatch);

			Bun.env[apiKeyEnv] = "rotated-key";
			await expect(freshness(dispatch)).rejects.toBeInstanceOf(ModelUnavailableError);

			registry.synchronizeProviderCredential(provider);
			expect(captureProviderSendCredentialSnapshot(registry, model).generation).not.toBe(snapshot.generation);
		} finally {
			if (previous === undefined) delete Bun.env[apiKeyEnv];
			else Bun.env[apiKeyEnv] = previous;
		}
	});

	test("refuses a Copilot model dropped from the current account inventory despite allowMissingCredential", async () => {
		const { registry, authStorage } = await setup();
		const scope = "freshness-copilot-inventory";
		await authStorage.set("github-copilot", {
			type: "oauth",
			access: "ghu_freshness_token",
			refresh: "ghu_freshness_refresh",
			expires: Date.now() + 60 * 60 * 1000,
			email: "freshness@example.test",
		});
		const rows = [
			{
				id: "gpt-6-luna",
				supported_endpoints: ["/chat/completions"],
				capabilities: { supports: { reasoning_effort: ["none", "low", "high"] } },
			},
			{
				id: "gpt-6-nova",
				supported_endpoints: ["/chat/completions"],
				capabilities: { supports: { reasoning_effort: ["low", "high"] } },
			},
		];
		using _hook = hookFetch(() => Response.json({ data: rows }));
		await registry.refreshProvider("github-copilot", "online", scope);
		const model = registry
			.getAvailable(scope)
			.find(candidate => candidate.provider === "github-copilot" && candidate.id === "gpt-6-nova")!;
		expect(model).toBeDefined();
		const freshness = createProviderSendFreshness(registry, model, scope)!;
		await freshness(dispatch);

		rows.splice(1, 1);
		await registry.refreshProvider("github-copilot", "offline", scope);
		await registry.refreshProvider("github-copilot", "online", scope);
		expect(
			registry
				.getAvailable(scope)
				.some(candidate => candidate.provider === "github-copilot" && candidate.id === "gpt-6-nova"),
		).toBe(false);
		expect(
			registry
				.getAll(scope)
				.some(candidate => candidate.provider === "github-copilot" && candidate.id === "gpt-6-nova"),
		).toBe(true);
		expect(
			registry.getCurrentModelRow("github-copilot", "gpt-6-nova", scope, { allowMissingCredential: true }),
		).toBeUndefined();
		await expect(freshness(dispatch)).rejects.toBeInstanceOf(ModelUnavailableError);
	});

	test("revalidates synchronously at final dispatch handoff after async approval", async () => {
		const { registry } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		const freshness = createProviderSendFreshness(registry, model, undefined)!;
		const finalize = (await freshness(dispatch)) as (() => void) | undefined;
		expect(typeof finalize).toBe("function");

		const gate = Promise.withResolvers<void>();
		const commit = registry.refresh("offline", undefined, gate.promise);
		expect(registry.hasPendingSavedModelCommit()).toBe(true);
		expect(() => finalize!()).toThrow(ModelUnavailableError);
		gate.resolve();
		await commit;
	});

	test("retries credential resolution on a generation change and keeps the stale snapshot on repeated changes", async () => {
		const { registry, authStorage } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		await authStorage.set(provider, { type: "api_key", key: "first-key" });
		let calls = 0;
		const stable = await resolveProviderSendCredential(registry, model, async () => {
			calls++;
			if (calls === 1) await authStorage.set(provider, { type: "api_key", key: "second-key" });
			return calls === 1 ? "first-key" : "second-key";
		});
		expect(calls).toBe(2);
		expect(stable.value).toBe("second-key");
		const guard = createProviderSendFreshness(registry, model, undefined, stable.credentialSnapshot)!;
		await expect(Promise.resolve(guard(dispatch))).resolves.toBeDefined();

		let rotatingCalls = 0;
		const unstable = await resolveProviderSendCredential(registry, model, async () => {
			rotatingCalls++;
			await authStorage.set(provider, { type: "api_key", key: `rotating-${rotatingCalls}` });
			return `rotating-${rotatingCalls}`;
		});
		expect(rotatingCalls).toBe(2);
		const staleGuard = createProviderSendFreshness(registry, model, undefined, unstable.credentialSnapshot)!;
		await expect(Promise.resolve(staleGuard(dispatch))).rejects.toBeInstanceOf(ModelUnavailableError);
	});

	test("leaves models this registry never published untouched", async () => {
		const { registry } = await setup();
		const model = registry.getAll().find(candidate => candidate.provider === provider && candidate.id === modelId)!;
		const custom = { ...model, id: "custom-model" };
		expect(createProviderSendFreshness(registry, custom, undefined)).toBeUndefined();
	});

	test("classifies only locally marked model_unavailable refusals as agent_runtime", () => {
		const local = {
			role: "assistant",
			content: [],
			api: "openai-responses",
			provider,
			model: modelId,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "Provider configuration changed.",
			errorKind: "local_dispatch_refusal",
			errorCode: "model_unavailable",
			timestamp: 1,
		} as AssistantMessage;
		markLocalModelRefusal(local);

		const published = providerFailureFromAgentEnd({ messages: [local] });
		expect(published).toMatchObject({
			code: "model_unavailable",
			message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
			localRefusal: true,
		});
		const outcome = failedPromptOutcome({
			code: "prompt_failed",
			provenance: "agent_failed",
			providerCode: "model_unavailable",
			localRefusal: true,
			evidence: {},
		});
		expect(outcome.category).toBe("agent_runtime");

		const spoofed = providerFailureFromAgentEnd({ messages: [{ ...local }] });
		expect(spoofed?.code).toBe("provider_rejected");
		const spoofedOutcome = failedPromptOutcome({
			code: "prompt_failed",
			provenance: "agent_failed",
			providerCode: "model_unavailable",
			evidence: {},
		});
		expect(spoofedOutcome.category).toBe("unknown");
	});
});
