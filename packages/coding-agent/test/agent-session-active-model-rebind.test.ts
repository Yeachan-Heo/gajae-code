import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool, CompactionCancelledError } from "@gajae-code/agent-core";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@gajae-code/ai";
import { Effort, IMAGE_ONLY_CHAT_MESSAGE, streamSimple } from "@gajae-code/ai";
import { unregisterCustomApis } from "@gajae-code/ai/api-registry";
import { createMockModel, type MockResponse } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { unregisterOAuthProviders } from "@gajae-code/ai/utils/oauth";
import { hookFetch, withTimeout } from "@gajae-code/utils";
import * as z from "zod/v4";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionEvent,
	ExtensionFactory,
} from "../src/extensibility/extensions/types";
import { initializeExtensions } from "../src/modes/runtime-init";
import { createAgentSession } from "../src/sdk";
import { SDK_BROKER_AUTOSTART_ENV } from "../src/sdk/broker/ensure";
import { createNotificationsExtension } from "../src/sdk/bus";
import { SdkClient } from "../src/sdk/client";
import { type ControlSurface, dispatchControl } from "../src/sdk/host/control";
import { createBtwAskHandler } from "../src/sdk/host/control/btw-ask";
import { createSdkRunCapability } from "../src/sdk/host/sdk-run-capability";
import { createSdkSessionRuntimeExtension } from "../src/sdk/host/session-runtime";
import type { SdkFrame } from "../src/sdk/host/types";
import { OPERATIONS } from "../src/sdk/protocol/operation-registry";
import { AgentSession, type AgentSessionConfig, type AgentSessionEvent } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { createProviderSendFreshness } from "../src/session/provider-send-freshness";
import { SessionManager } from "../src/session/session-manager";
import {
	registerTerminalTurnScope,
	type TurnRegistrationKey,
	unregisterTerminalScope,
} from "../src/session/terminal-abort";
import {
	MODEL_UNAVAILABLE_CODE,
	MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
	ModelUnavailableError,
} from "../src/setup/model-onboarding-guidance";
import { EventBus } from "../src/utils/event-bus";
import { routeDiscoveryThroughGlobalFetch } from "./helpers/discovery-through-fetch";
import { providerSse } from "./helpers/managed-empty-stop-harness";
import {
	cleanupFixtureRoots,
	createNotificationFixtureRoot,
	type FixtureRootCleanup,
	isolatedNotificationSettings,
} from "./helpers/notification-settings";
import { testBrokerDiscovery } from "./sdk-test-broker-discovery";

// Sessions here start SDK hosts that register with the broker for their agent
// dir, which autostarts a detached broker that outlives this file. The bus tests
// start their own fixture broker, so run the rest in attach-only mode where
// registration is a logged no-op.
const previousBrokerAutostart = process.env[SDK_BROKER_AUTOSTART_ENV];
beforeAll(() => {
	process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
});
afterAll(() => {
	if (previousBrokerAutostart === undefined) delete process.env[SDK_BROKER_AUTOSTART_ENV];
	else process.env[SDK_BROKER_AUTOSTART_ENV] = previousBrokerAutostart;
});

interface ControlResponse {
	ok?: boolean;
	error?: { code?: string; message?: string };
	result?: Record<string, unknown>;
}

const provider = "rebind-test";
const modelId = "active-model";
const endpointA = "http://127.0.0.1:18001/v1";
const endpointB = "http://127.0.0.1:18002/v1";
const unavailableMessage = `Provider configuration changed. Model ${provider}/${modelId} is no longer available with the current configuration. Choose the model again.`;

async function waitFor(predicate: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(10);
	}
}

interface ProviderEntry {
	id: string;
	baseUrl: string;
	api?: string;
	reasoning?: boolean;
	models?: string[];
	/** Requires a key from an environment variable nobody sets, instead of `auth: none`. */
	missingKey?: boolean;
	contextWindow?: number;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
	streamIdleTimeoutMs?: number;
	contextPromotionTarget?: string;
}

interface SetupOptions {
	diskBacked?: boolean;
	initialProvider?: string;
	initialId?: string;
	responses?: MockResponse[];
	settings?: Record<string, unknown>;
	tools?: AgentTool[];
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
	skills?: AgentSessionConfig["skills"];
	/** Replaces the scripted responses for the requests it answers; `undefined` falls back to them. */
	stream?: (
		model: Model,
		request: number,
		context: Context,
		options?: SimpleStreamOptions,
	) => AssistantMessageEventStream | undefined;
	extensions?: ExtensionFactory[];
	extensionRunner?: AgentSessionConfig["extensionRunner"];
	/** Loads the production notification/SDK bus host into the session's extension runner. */
	busHost?: boolean;
}

function modelsText(entries: ProviderEntry[]): string {
	const lines = ["providers:"];
	for (const entry of entries) {
		lines.push(
			`  ${entry.id}:`,
			`    baseUrl: ${entry.baseUrl}`,
			`    api: ${entry.api ?? "openai-completions"}`,
			entry.missingKey ? "    apiKeyEnv: GJC_ACTIVE_MODEL_REBIND_UNSET_KEY" : "    auth: none",
			"    models:",
		);
		for (const id of entry.models ?? [modelId]) {
			lines.push(
				`      - id: ${id}`,
				`        name: ${id}`,
				`        contextWindow: ${entry.contextWindow ?? 32768}`,
				"        maxTokens: 4096",
			);
			if (entry.reasoning)
				lines.push(
					"        reasoning: true",
					"        compat:",
					"          supportsReasoningEffort: true",
					"        thinking:",
					"          mode: effort",
					"          minLevel: low",
					"          maxLevel: high",
				);
			if (entry.cost)
				lines.push(
					"        cost:",
					`          input: ${entry.cost.input}`,
					`          output: ${entry.cost.output}`,
					`          cacheRead: ${entry.cost.cacheRead}`,
					`          cacheWrite: ${entry.cost.cacheWrite}`,
				);
			if (entry.streamIdleTimeoutMs !== undefined)
				lines.push(`        streamIdleTimeoutMs: ${entry.streamIdleTimeoutMs}`);
			if (entry.contextPromotionTarget !== undefined)
				lines.push(`        contextPromotionTarget: ${entry.contextPromotionTarget}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

/** One configured model whose descriptive/request metadata can be changed independently. */
function metadataModelsText(
	baseUrl: string,
	options: {
		name?: string;
		contextWindow?: number;
		maxTokens?: number;
		reasoning?: boolean;
		input?: string[];
		output?: string[];
	} = {},
): string {
	const lines = [
		"providers:",
		`  ${provider}:`,
		`    baseUrl: ${baseUrl}`,
		"    api: openai-completions",
		"    auth: none",
		"    models:",
		`      - id: ${modelId}`,
		`        name: ${options.name ?? modelId}`,
		`        contextWindow: ${options.contextWindow ?? 32768}`,
		`        maxTokens: ${options.maxTokens ?? 4096}`,
	];
	if (options.input) lines.push(`        input: [${options.input.join(", ")}]`);
	if (options.output) lines.push(`        output: [${options.output.join(", ")}]`);
	if (options.reasoning)
		lines.push(
			"        reasoning: true",
			"        thinking:",
			"          mode: effort",
			"          minLevel: low",
			"          maxLevel: high",
		);
	return `${lines.join("\n")}\n`;
}

/** A typed provider context-window overflow, as an OpenAI-compatible endpoint reports it. */
function contextOverflowStream(model: Model): AssistantMessageEventStream {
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
			errorMessage: "",
			errorStatus: 400,
			timestamp: Date.now(),
			transportFailure: { kind: "transport", status: 400, openaiErrorCode: "context_length_exceeded" },
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

function okTextStream(model: Model, text = "ok"): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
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
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

/** A retryable provider outage with a two-attempt provider retry ceiling. */
function providerServiceUnavailableStream(model: Model): AssistantMessageEventStream {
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
			errorMessage: "Provider returned error: service unavailable",
			errorStatus: 503,
			transportFailure: { kind: "transport", status: 503, retryMaxAttempts: 2 },
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

describe("AgentSession active model rebind after a provider configuration change (#8597)", () => {
	let tempDir: string | undefined;
	let session: AgentSession | undefined;
	let registry: ModelRegistry | undefined;
	let auth: AuthStorage | undefined;
	const busRoots: FixtureRootCleanup[] = [];

	async function disposeFixture(): Promise<void> {
		await session?.dispose();
		session = undefined;
		await registry?.dispose();
		registry = undefined;
		auth?.close();
		auth = undefined;
		await cleanupFixtureRoots(busRoots);
		if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}

	afterEach(disposeFixture);

	async function setup(entries: ProviderEntry[], options: SetupOptions = {}) {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-active-model-rebind-"));
		tempDir = root;
		const modelsPath = path.join(root, "models.yml");
		await Bun.write(modelsPath, modelsText(entries));
		auth = await AuthStorage.create(path.join(tempDir, "auth.db"));
		const registrySettings = Settings.isolated();
		const modelRegistry = new ModelRegistry(auth, modelsPath, registrySettings, {
			agentDir: tempDir,
			automaticRefresh: false,
		});
		registry = modelRegistry;
		const initialProvider = options.initialProvider ?? provider;
		const initialId = options.initialId ?? modelId;
		const initial = modelRegistry.find(initialProvider, initialId);
		if (!initial) throw new Error("Expected the configured test model in the registry");
		const requests: Model[] = [];
		const mock = createMockModel({
			responses: options.responses ?? [{ content: ["ok"] }, { content: ["ok"] }, { content: ["ok"] }],
		});
		const agent = new Agent({
			initialState: { model: initial, systemPrompt: ["Test"], tools: options.tools ?? [], messages: [] },
			...(options.transformContext ? { transformContext: options.transformContext } : {}),
			streamFn: (model, context, streamOptions) => {
				requests.push(model);
				return (
					options.stream?.(model, requests.length, context, streamOptions) ??
					mock.stream(model, context, streamOptions)
				);
			},
		});
		const sessionManager = SessionManager.inMemory(root);
		const agentDir = path.join(root, "agent");
		let settings: Settings;
		if (options.busHost) {
			busRoots.push(await createNotificationFixtureRoot(root, agentDir));
			settings = isolatedNotificationSettings(agentDir, {
				"compaction.enabled": false,
				"retry.enabled": false,
				...options.settings,
			});
		} else if (options.diskBacked) {
			await Bun.write(path.join(root, "config.yml"), "compaction:\n  enabled: false\nretry:\n  enabled: false\n");
			settings = await Settings.loadForScope({ cwd: root, agentDir: root });
		} else {
			settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...options.settings });
		}
		let extensionRunner = options.extensionRunner;
		let liveSession: AgentSession | undefined;
		const extensionFactories: ExtensionFactory[] = [...(options.extensions ?? [])];
		if (options.busHost) {
			extensionFactories.push(api => {
				createNotificationsExtension(api, {
					settings,
					terminalAbortSeams: {
						getTerminalRunOwnerForEvent: event => liveSession?.getTerminalRunOwnerForEvent(event),
						getRunOwnerDomain: handle => liveSession?.getRunOwnerDomain(handle),
						getTerminalTurnEpoch: () => liveSession?.getTerminalTurnEpoch(),
						cancelPendingPreflightForTerminalAbort: () => liveSession?.cancelPendingPreflightForTerminalAbort(),
						abortPromptAndWaitWithTerminal: (handle, seamOptions) =>
							liveSession!.abortPromptAndWait(handle, seamOptions),
						pendingToolExecutions: handle => liveSession?.pendingToolExecutions(handle) ?? [],
						getImageAdmissionSession: () => liveSession!,
						waitForRunSettlement: handle =>
							liveSession!.agent.resourceLedger.waitForSettlement(handle, { graceMs: null }),
					},
				});
			});
		}
		if (extensionFactories.length > 0) {
			const runtime = new ExtensionRuntime();
			const extensions = await Promise.all(
				extensionFactories.map((factory, index) =>
					loadExtensionFromFactory(factory, root, new EventBus(), runtime, `rebind-test-${index}`),
				),
			);
			extensionRunner = new ExtensionRunner(
				extensions,
				runtime,
				root,
				sessionManager,
				modelRegistry,
				undefined,
				settings,
			);
		}
		const live = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			...(options.skills ? { skills: options.skills } : {}),
			...(extensionRunner ? { extensionRunner } : {}),
		});
		liveSession = live;
		session = live;
		if (options.busHost) {
			await initializeExtensions(live, {
				reportSendError: () => {},
				reportRuntimeError: () => {},
			});
		}
		const selectionRecords = () =>
			sessionManager
				.getEntries()
				.filter(entry => entry.type === "model_change" || entry.type === "thinking_level_change");
		const reconfigure = async (next: ProviderEntry[]) => {
			await Bun.write(modelsPath, modelsText(next));
			await modelRegistry.refresh("offline");
		};
		return {
			session: live,
			root,
			registry: modelRegistry,
			registrySettings,
			modelsPath,
			initial,
			requests,
			selectionRecords,
			reconfigure,
		};
	}

	for (const timing of [
		"before navigation",
		"during endpoint evidence lookup",
		"after the admission verdict",
	] as const)
		it(`refuses summarized navigation when a held request blocks a save ${timing}`, async () => {
			const started = Promise.withResolvers<void>();
			const releaseStream = Promise.withResolvers<void>();
			const { session, registry, modelsPath } = await setup([{ id: provider, baseUrl: endpointA }], {
				stream: (model, request) => {
					if (request !== 1) return undefined;
					started.resolve();
					const stream = new AssistantMessageEventStream();
					void releaseStream.promise.then(() => {
						queueMicrotask(() => {
							const message: AssistantMessage = {
								role: "assistant",
								content: [{ type: "text", text: "ok" }],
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
								stopReason: "stop",
								timestamp: Date.now(),
							};
							stream.push({ type: "start", partial: message });
							stream.push({ type: "done", reason: "stop", message });
						});
					});
					return stream;
				},
			});
			const rootId = session.sessionManager.appendMessage({
				role: "user",
				content: "root",
				timestamp: Date.now() - 2,
			});
			session.sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: Date.now() - 1 });
			const prompting = session.prompt("hello");
			await started.promise;

			await Bun.write(modelsPath, modelsText([{ id: provider, baseUrl: endpointB }]));
			let committed = false;
			let committing: Promise<void> | undefined;
			const save = () => {
				committing = registry.refresh("offline", undefined, Promise.resolve()).then(() => {
					committed = true;
				});
			};
			using refresh = vi.spyOn(registry, "refreshProvider");
			using evidence = vi.spyOn(registry, "hasCurrentModelEvidence");
			try {
				if (timing === "before navigation") {
					save();
					await Bun.sleep(0);
					expect(registry.find(provider, modelId)?.baseUrl).toBe(endpointA);
				} else if (timing === "after the admission verdict") {
					// The first synchronous verdict is valid. Queue a save before its caller
					// resumes from the await and starts tearing down the running prompt.
					const lookup = registry.getCurrentModelRow.bind(registry);
					vi.spyOn(registry, "getCurrentModelRow").mockImplementationOnce((...args) => {
						const row = lookup(...args);
						queueMicrotask(save);
						return row;
					});
				} else {
					await registry.refresh("offline");
					evidence.mockImplementationOnce(async () => {
						save();
						return false;
					});
				}

				const leafBefore = session.sessionManager.getLeafId();
				const navigating = session.navigateTree(rootId, { summarize: true });
				// The stream stays held until admission has returned. A timeout is not a refusal.
				await expect(withTimeout(navigating, 2_000, "summary admission")).rejects.toThrow("Retry navigation");
				expect(session.isStreaming).toBe(true);
				expect(session.sessionManager.getLeafId()).toBe(leafBefore);
				expect(registry.hasPendingSavedModelCommit()).toBe(true);
				expect(refresh).not.toHaveBeenCalled();
				expect(committed).toBe(false);
			} finally {
				session.abortBranchSummary();
				releaseStream.resolve();
				await prompting;
				await session.waitForIdle();
				await committing;
			}
			expect(committed).toBe(true);
			expect(registry.find(provider, modelId)?.baseUrl).toBe(endpointB);
		});

	it("refuses an overflow compaction summary after the active model is removed without a provider request", async () => {
		let serverHits = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				serverHits++;
				return providerSse(modelId, "ok", 1);
			},
		});
		try {
			const overflowStarted = Promise.withResolvers<void>();
			const releaseOverflow = Promise.withResolvers<void>();
			const baseUrl = `http://127.0.0.1:${server.port}/v1`;
			const { session, reconfigure } = await setup([{ id: provider, baseUrl }], {
				stream: (model, request) => {
					if (request !== 3) return undefined;
					overflowStarted.resolve();
					const stream = new AssistantMessageEventStream();
					void releaseOverflow.promise.then(() => {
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
								errorMessage: "",
								errorStatus: 400,
								timestamp: Date.now(),
								transportFailure: {
									kind: "transport",
									status: 400,
									openaiErrorCode: "context_length_exceeded",
								},
							};
							stream.push({ type: "start", partial: message });
							stream.push({ type: "error", reason: "error", error: message });
						});
					});
					return stream;
				},
				settings: {
					"compaction.enabled": true,
					"compaction.autoContinue": false,
					"compaction.keepRecentTokens": 1,
					"contextPromotion.enabled": false,
					"todo.reminders": false,
				},
			});
			const ended: AgentSessionEvent[] = [];
			session.subscribe(event => ended.push(event));
			await session.prompt("first turn with enough history to summarize after overflow");
			await session.waitForIdle();
			await session.prompt("second turn also large enough to summarize");
			await session.waitForIdle();
			const overflowing = session.prompt("overflowing turn");
			void overflowing.catch(() => undefined);
			await withTimeout(overflowStarted.promise, 5_000, "overflow stream start");
			await reconfigure([{ id: provider, baseUrl, models: ["other-model"] }]);
			releaseOverflow.resolve();
			await session.waitForIdle();
			await overflowing.catch(() => undefined);

			expect(serverHits).toBe(0);
			expect(
				ended.some(
					event =>
						event.type === "auto_compaction_end" &&
						"errorMessage" in event &&
						event.errorMessage?.includes(unavailableMessage),
				),
			).toBe(true);
		} finally {
			server.stop(true);
		}
	});

	it("sends the next request to the changed endpoint without rewriting selection records", async () => {
		const { session, initial, requests, selectionRecords, reconfigure } = await setup([
			{ id: provider, baseUrl: endpointA },
		]);
		await session.setModel(initial, "default");
		const records = selectionRecords();
		const chain = session.getConfiguredModelChain("default");

		await reconfigure([{ id: provider, baseUrl: endpointB }]);
		await session.prompt("hello");

		expect(requests.map(model => model.baseUrl)).toEqual([endpointB]);
		expect(session.model?.baseUrl).toBe(endpointB);
		expect(selectionRecords()).toEqual(records);
		expect(session.getConfiguredModelChain("default")).toEqual(chain);
	});

	it("rebinds an OpenRouter route-suffix alias to the replaced endpoint", async () => {
		const aliasId = "z-ai/glm-4.7-20251222:nitro";
		const { session, initial, requests, reconfigure } = await setup(
			[{ id: "openrouter", baseUrl: endpointA, models: ["z-ai/glm-4.7-20251222"] }],
			{ initialProvider: "openrouter", initialId: aliasId },
		);
		expect(initial).toMatchObject({ provider: "openrouter", id: aliasId, baseUrl: endpointA });
		await session.setModel(initial, "default");

		await reconfigure([{ id: "openrouter", baseUrl: endpointB, models: ["z-ai/glm-4.7-20251222"] }]);
		await session.prompt("hello");

		expect(requests.map(model => model.baseUrl)).toEqual([endpointB]);
		expect(session.model).toMatchObject({ provider: "openrouter", id: aliasId, baseUrl: endpointB });
	});

	it("refuses a pinned-out OpenRouter alias whose source is still registered despite a healthy backup", async () => {
		const aliasId = "z-ai/glm-4.7-20251222:nitro";
		const { session, registry, initial, requests } = await setup(
			[
				{ id: "openrouter", baseUrl: endpointA, models: ["z-ai/glm-4.7-20251222"], missingKey: true },
				{ id: "backup", baseUrl: endpointB },
			],
			{
				initialProvider: "openrouter",
				initialId: aliasId,
				settings: { modelRoles: { default: [`openrouter/${aliasId}`, `backup/${modelId}`] } },
			},
		);
		expect(registry.isResolverAliasModel(initial)).toBe(true);
		registry.authStorage.markSessionCredentialUnavailable(session.credentialSessionId, "openrouter", {
			kind: "id",
			value: "123",
		});

		const available = registry.getAvailable(session.credentialSessionId);
		expect(available.some(model => model.provider === "openrouter")).toBe(false);
		expect(available.some(model => model.provider === "backup" && model.id === modelId)).toBe(true);
		await expect(session.prompt("hello")).rejects.toThrow("Choose the model again.");
		expect(requests).toEqual([]);
	});

	it("fails closed without a request when the model row was removed", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);
		const before = session.sessionManager.getEntries().length;

		await expect(session.prompt("hello")).rejects.toThrow(unavailableMessage);

		expect(requests).toEqual([]);
		expect(session.model?.baseUrl).toBe(endpointA);
		expect(session.sessionManager.getEntries()).toHaveLength(before);
	});

	it("refuses a removed model with terminal escapes using only fixed recovery text", async () => {
		const initialId = "custom-\x1b[2Jmodel";
		const { session, requests, reconfigure } = await setup(
			[{ id: provider, baseUrl: endpointA, models: [JSON.stringify(initialId)] }],
			{ initialId },
		);
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		await expect(session.prompt("hello")).rejects.toMatchObject({
			code: MODEL_UNAVAILABLE_CODE,
			message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
		});
		expect(requests).toEqual([]);
	});

	it("fails closed without a request when the provider's API changed", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await reconfigure([{ id: provider, baseUrl: endpointB, api: "openai-responses" }]);

		await expect(session.prompt("hello")).rejects.toThrow(unavailableMessage);
		expect(requests).toEqual([]);
	});

	it("keeps the same model object when only another provider changed", async () => {
		const { session, initial, requests, reconfigure } = await setup([
			{ id: provider, baseUrl: endpointA },
			{ id: "unrelated", baseUrl: endpointA },
		]);
		await reconfigure([
			{ id: provider, baseUrl: endpointA },
			{ id: "unrelated", baseUrl: endpointB },
		]);
		await session.prompt("hello");

		expect(session.model).toBe(initial);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.baseUrl).toBe(endpointA);
	});

	it("clamps the live thinking level for the new row without appending records", async () => {
		const { session, requests, selectionRecords, reconfigure } = await setup([
			{ id: provider, baseUrl: endpointA, reasoning: true },
		]);
		session.setThinkingLevel(Effort.High);
		expect(session.agent.state.thinkingLevel).toBe(Effort.High);
		const records = selectionRecords();

		await reconfigure([{ id: provider, baseUrl: endpointB }]);
		await session.prompt("hello");

		expect(requests.map(model => model.baseUrl)).toEqual([endpointB]);
		expect(session.model?.reasoning).toBeFalsy();
		expect(session.agent.state.thinkingLevel).toBeUndefined();
		expect(selectionRecords()).toEqual(records);
	});

	it("leaves a model handle that never came from the catalog alone", async () => {
		const { session, initial, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		const handle: Model = { ...initial, baseUrl: "http://127.0.0.1:18003/v1" };
		session.agent.setModel(handle);
		await reconfigure([{ id: provider, baseUrl: endpointB }]);
		await session.prompt("hello");

		expect(session.model).toBe(handle);
		expect(requests.map(model => model.baseUrl)).toEqual(["http://127.0.0.1:18003/v1"]);
	});

	it("returns from abort promptly while a scheduled retry's revalidation waits on discovery, and installs nothing", async () => {
		const { session, registry, initial, requests, reconfigure } = await setup(
			[{ id: provider, baseUrl: endpointA }],
			{
				responses: [{ throw: "boom" }],
			},
		);
		await session.prompt("hello");
		await session.waitForIdle();
		await reconfigure([{ id: provider, baseUrl: endpointB }]);
		const discovering = Promise.withResolvers<void>();
		const discovery = Promise.withResolvers<boolean>();
		registry.hasCurrentModelEvidence = () => {
			discovering.resolve();
			return discovery.promise;
		};

		expect(await session.retry()).toBe(true);
		await discovering.promise;
		const aborted = await Promise.race([session.abort().then(() => "returned"), Bun.sleep(1_000).then(() => "held")]);
		discovery.resolve(true);
		await Bun.sleep(20);

		expect(aborted).toBe("returned");
		expect(session.model).toBe(initial);
		expect(requests).toHaveLength(1);
	});

	it("refreshes discovery online and rebinds to the row it publishes when a replaced row lacks evidence", async () => {
		const refreshedEndpoint = "http://127.0.0.1:18003/v1";
		const { session, registry, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await reconfigure([{ id: provider, baseUrl: endpointB }]);
		const refreshes: Array<[string, string | undefined, string | undefined]> = [];
		registry.hasCurrentModelEvidence = async model => model.baseUrl === refreshedEndpoint;
		registry.refreshProvider = async (providerId, strategy, scope) => {
			refreshes.push([providerId, strategy, scope]);
			await reconfigure([{ id: provider, baseUrl: refreshedEndpoint }]);
		};

		await session.prompt("hello");
		await session.waitForIdle();

		expect(refreshes).toEqual([[provider, "online", session.credentialSessionId]]);
		expect(requests.map(model => model.baseUrl)).toEqual([refreshedEndpoint]);
		expect(session.model?.baseUrl).toBe(refreshedEndpoint);
	});

	it("refuses without a request when online discovery fails to prove a replaced row current", async () => {
		const { session, registry, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await reconfigure([{ id: provider, baseUrl: endpointB }]);
		registry.hasCurrentModelEvidence = async () => false;
		registry.refreshProvider = async () => {
			throw new Error("discovery unavailable");
		};

		await expect(session.prompt("hello")).rejects.toThrow(unavailableMessage);

		expect(requests).toEqual([]);
	});

	it("refuses a branch summary after its active model is removed, without a request", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		const rootId = session.sessionManager.appendMessage({
			role: "user",
			content: "root",
			timestamp: Date.now() - 2,
		});
		session.sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: Date.now() - 1 });
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);
		const entriesBefore = session.sessionManager.getEntries().length;
		const leafBefore = session.sessionManager.getLeafId();

		await expect(session.navigateTree(rootId, { summarize: true })).rejects.toThrow(unavailableMessage);

		expect(requests).toEqual([]);
		expect(session.sessionManager.getEntries()).toHaveLength(entriesBefore);
		expect(session.sessionManager.getLeafId()).toBe(leafBefore);
	});

	it("leaves an in-flight prompt running when a branch summary is refused at admission", async () => {
		const gate = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }], {
			stream: (model, request, context, streamOptions) => {
				if (request !== 1) return undefined;
				const mock = createMockModel({
					responses: [
						async () => {
							started.resolve();
							await gate.promise;
							return { content: ["finished"] };
						},
					],
				});
				return mock.stream(model, context, streamOptions);
			},
		});
		const rootId = session.sessionManager.appendMessage({
			role: "user",
			content: "root",
			timestamp: Date.now() - 3,
		});
		session.sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: Date.now() - 2 });
		const prompting = session.prompt("running");
		await started.promise;
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		await expect(session.navigateTree(rootId, { summarize: true })).rejects.toThrow(unavailableMessage);
		expect(session.isStreaming).toBe(true);

		gate.resolve();
		await prompting;
		await session.waitForIdle();

		expect(requests.map(model => model.baseUrl)).toEqual([endpointA]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "finished" }],
		});
	});

	it("skips active-model validation when a session_before_tree hook supplies the branch summary", async () => {
		const hook: ExtensionFactory = api => {
			api.on("session_before_tree", async () => ({ summary: { summary: "hook summary" } }));
		};
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }], {
			extensions: [hook],
		});
		const rootId = session.sessionManager.appendMessage({
			role: "user",
			content: "root",
			timestamp: Date.now() - 2,
		});
		session.sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: Date.now() - 1 });
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		const result = await session.navigateTree(rootId, { summarize: true });

		expect(result.cancelled).toBe(false);
		expect(result.summaryEntry?.summary).toBe("hook summary");
		expect(requests).toEqual([]);
	});

	describe("at admission against the settled catalog (SDK session, loopback endpoints)", () => {
		const servers: { stop(force?: boolean): void }[] = [];
		afterEach(() => {
			for (const server of servers.splice(0)) server.stop(true);
		});

		/** An OpenAI-compatible endpoint that counts the chat requests it receives. */
		function endpoint() {
			const hits = { count: 0 };
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () => {
					hits.count++;
					return providerSse(modelId, "ok", 1);
				},
			});
			servers.push(server);
			return { url: `http://127.0.0.1:${server.port}/v1`, hits };
		}

		/**
		 * A live SDK session on a catalog row for `baseUrl` (from models.yml, or a runtime-registered
		 * provider). `diskBacked` uses settings loaded from `config.yml` and writes no models.yml.
		 */
		async function sdkSetup(
			baseUrl: string,
			options: {
				runtimeProvider?: string;
				extensions?: ExtensionFactory[];
				diskBacked?: boolean;
				settings?: Record<string, unknown>;
				modelsYaml?: string;
				toolNames?: string[];
				initialProvider?: string;
				initialId?: string;
				setupAuth?: (authStorage: AuthStorage) => Promise<void> | void;
			} = {},
		) {
			const { runtimeProvider } = options;
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-active-model-rebind-sdk-"));
			const modelsPath = path.join(tempDir, "models.yml");
			const configPath = path.join(tempDir, "config.yml");
			auth = await AuthStorage.create(path.join(tempDir, "auth.db"));
			await options.setupAuth?.(auth);
			let sessionSettings: Settings;
			if (options.diskBacked) {
				await Bun.write(configPath, "compaction:\n  enabled: false\nretry:\n  enabled: false\n");
				sessionSettings = await Settings.loadForScope({ cwd: tempDir, agentDir: tempDir });
			} else {
				await Bun.write(modelsPath, options.modelsYaml ?? modelsText([{ id: provider, baseUrl }]));
				sessionSettings = Settings.isolated({
					"compaction.enabled": false,
					"retry.enabled": true,
					"retry.baseDelayMs": 1,
					...options.settings,
				});
			}
			const modelRegistry = new ModelRegistry(auth, modelsPath, sessionSettings, {
				agentDir: tempDir,
				automaticRefresh: false,
			});
			registry = modelRegistry;
			if (runtimeProvider)
				modelRegistry.registerProvider(runtimeProvider, {
					api: "openai-completions",
					baseUrl,
					apiKey: "fixture-only-key",
					models: [
						{
							id: modelId,
							name: modelId,
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 32768,
							maxTokens: 4096,
						},
					],
				});
			const initial = modelRegistry.find(
				options.initialProvider ?? runtimeProvider ?? provider,
				options.initialId ?? modelId,
			);
			if (!initial) throw new Error("Expected the configured test model in the registry");
			const created = await createAgentSession({
				cwd: tempDir,
				agentDir: tempDir,
				model: initial,
				authStorage: auth,
				settings: sessionSettings,
				sessionManager: SessionManager.inMemory(),
				modelRegistry,
				disableExtensionDiscovery: true,
				extensions: options.extensions,
				enableMCP: false,
				enableMcpAutoload: false,
				enableLsp: false,
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
				toolNames: options.toolNames ?? [],
				contextFiles: [],
			});
			session = created.session;
			return { session: created.session, registry: modelRegistry, modelsPath, configPath };
		}

		/** Saves `text` as models.yml and queues its commit reload behind the returned gate. */
		async function holdSave(target: ModelRegistry, modelsPath: string, text: string) {
			await Bun.write(modelsPath, text);
			const gate = Promise.withResolvers<void>();
			const committing = target.refresh("offline", undefined, gate.promise);
			expect(target.hasPendingSavedModelCommit()).toBe(true);
			return { committing, release: () => gate.resolve() };
		}

		/** Queues a held save from inside the next row verdict taken on a settled catalog, as if it landed right then. */
		function saveDuringVerdict(target: ModelRegistry) {
			const queued = Promise.withResolvers<{ committing: Promise<void>; release: () => void }>();
			const lookup = target.getCurrentModelRow.bind(target);
			target.getCurrentModelRow = (...args: Parameters<ModelRegistry["getCurrentModelRow"]>) => {
				if (!target.hasPendingSavedModelCommit()) {
					target.getCurrentModelRow = lookup;
					const gate = Promise.withResolvers<void>();
					const committing = target.refresh("offline", undefined, gate.promise);
					queued.resolve({ committing, release: () => gate.resolve() });
				}
				return lookup(...args);
			};
			return queued.promise;
		}

		/**
		 * Admits `start` behind a held save, then queues each next save while the request waits on the
		 * previous one, `count` saves in all, so each wait ends on another pending save. The last stays held.
		 */
		async function admitThroughSaves(
			target: ModelRegistry,
			modelsPath: string,
			baseUrl: string,
			count: number,
			start: () => Promise<void>,
		) {
			const text = modelsText([{ id: provider, baseUrl }]);
			let last = await holdSave(target, modelsPath, text);
			const admitted = start();
			void admitted.catch(() => undefined);
			await Bun.sleep(50);
			for (let saved = 1; saved < count; saved++) {
				const next = await holdSave(target, modelsPath, text);
				last.release();
				await last.committing;
				await Bun.sleep(20);
				last = next;
			}
			return { admitted, last };
		}

		it("rebinds a branch summary to the endpoint saved while the active prompt settles", async () => {
			const a = endpoint();
			const b = endpoint();
			const started = Promise.withResolvers<void>();
			const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: a.url }], {
				stream: (model, request, context, streamOptions) => {
					if (request !== 1) return undefined;
					const mock = createMockModel({
						responses: [
							async () => {
								started.resolve();
								await new Promise<void>(resolve => {
									const signal = streamOptions?.signal;
									if (!signal || signal.aborted) resolve();
									else signal.addEventListener("abort", () => resolve(), { once: true });
								});
								return { content: [], stopReason: "aborted" };
							},
						],
					});
					return mock.stream(model, context, streamOptions);
				},
			});
			const rootId = session.sessionManager.appendMessage({
				role: "user",
				content: "root",
				timestamp: Date.now() - 2,
			});
			session.sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: Date.now() - 1 });
			const prompting = session.prompt("running").catch(() => undefined);
			await started.promise;
			const cleanupStarted = Promise.withResolvers<void>();
			const releaseCleanup = Promise.withResolvers<void>();
			const abort = session.abort.bind(session);
			session.abort = async options => {
				if (options?.cause === "session_switch") {
					cleanupStarted.resolve();
					await releaseCleanup.promise;
				}
				return abort(options);
			};

			const navigating = session.navigateTree(rootId, { summarize: true });
			await cleanupStarted.promise;
			await reconfigure([{ id: provider, baseUrl: b.url }]);
			releaseCleanup.resolve();
			const result = await navigating;
			await prompting;

			expect(result.cancelled).toBe(false);
			expect(result.summaryEntry?.summary).toContain("ok");
			expect(requests.map(model => model.baseUrl)).toEqual([a.url]);
			expect([a.hits.count, b.hits.count]).toEqual([0, 1]);
			expect(session.model?.baseUrl).toBe(b.url);
		});

		it("refuses a branch summary when the provider configuration commits during its credential lookup", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await setup([{ id: provider, baseUrl: a.url }]);
			const rootId = session.sessionManager.appendMessage({
				role: "user",
				content: "root",
				timestamp: Date.now() - 2,
			});
			session.sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: Date.now() - 1 });

			const lookupStarted = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const getApiKey = registry.getApiKey.bind(registry);
			let gated = false;
			registry.getApiKey = async (model, sessionId, options) => {
				if (!gated) {
					gated = true;
					lookupStarted.resolve();
					await releaseLookup.promise;
				}
				return getApiKey(model, sessionId, options);
			};

			const navigating = session.navigateTree(rootId, { summarize: true });
			await lookupStarted.promise;
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			save.release();
			await save.committing;
			releaseLookup.resolve();

			await expect(navigating).rejects.toMatchObject({
				code: MODEL_UNAVAILABLE_CODE,
				message: unavailableMessage,
			});
			expect([a.hits.count, b.hits.count]).toEqual([0, 0]);
		});

		it("refuses a root prompt whose endpoint is superseded during prompt preparation", async () => {
			const a = endpoint();
			const b = endpoint();
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let gated = false;
			const hook: ExtensionFactory = api => {
				api.on("before_agent_start", async () => {
					if (gated) return;
					gated = true;
					started.resolve();
					await release.promise;
				});
			};
			const { session, registry, modelsPath } = await sdkSetup(a.url, { extensions: [hook] });

			const prompting = session.prompt("hello");
			await started.promise;
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			save.release();
			await save.committing;
			release.resolve();

			await expect(prompting).rejects.toMatchObject({
				code: MODEL_UNAVAILABLE_CODE,
				message: unavailableMessage,
			});
			expect([a.hits.count, b.hits.count]).toEqual([0, 0]);
		});

		it("refuses a root provider request whose endpoint commits after prompt acceptance", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url, { settings: { "retry.enabled": false } });
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const resolveApiKey = session.agent.getApiKey!;
			let gated = false;
			session.agent.getApiKey = async providerId => {
				if (!gated) {
					gated = true;
					started.resolve();
					await release.promise;
				}
				return resolveApiKey(providerId);
			};

			const prompting = session.prompt("hello");
			await started.promise;
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			save.release();
			await save.committing;
			release.resolve();
			await prompting;
			await session.waitForIdle();

			expect([a.hits.count, b.hits.count]).toEqual([0, 0]);
			expect(session.model?.baseUrl).toBe(a.url);
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorCode: MODEL_UNAVAILABLE_CODE,
				errorMessage: unavailableMessage,
			});
		});

		it("waits for a save queued while the prompt's row verdict is taken, then sends to its endpoint", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const first = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: a.url }]));
			const queued = saveDuringVerdict(registry);

			const prompting = session.prompt("hello");
			first.release();
			const second = await queued;
			await Bun.sleep(50);
			expect(a.hits.count).toBe(0);
			await Bun.write(modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			second.release();
			await second.committing;
			await prompting;
			await session.waitForIdle();

			expect(a.hits.count).toBe(0);
			expect(b.hits.count).toBe(1);
		});

		it("holds a /btw while a save queued at its row verdict reloads, then refuses the superseded row", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const scope = session.createBtwConversationScope("Answer the side question.");
			const first = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: a.url }]));
			const queued = saveDuringVerdict(registry);

			const asking = session.runEphemeralTurn({ purpose: "btw", turn: { question: "side?", scope } });
			first.release();
			const second = await queued;
			await Bun.write(modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			second.release();

			await expect(asking).rejects.toThrow(unavailableMessage);
			expect(a.hits.count).toBe(0);
			expect(b.hits.count).toBe(0);
		});

		it("refuses handoff with model_unavailable and its safe recovery message when the active model row was removed", async () => {
			const a = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			await Bun.write(modelsPath, modelsText([{ id: provider, baseUrl: a.url, models: ["other-model"] }]));
			await registry.refresh("offline");

			await expect(session.handoff()).rejects.toMatchObject({
				code: MODEL_UNAVAILABLE_CODE,
				message: unavailableMessage,
			});
			expect(a.hits.count).toBe(2);
		});

		it("admits a manual compaction and handoff after a completed save on the saved endpoint", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			session.settings.set("compaction.keepRecentTokens", 1);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const c = endpoint();
			const saveTo = async (baseUrl: string) => {
				const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl }]));
				save.release();
				await save.committing;
			};

			await saveTo(b.url);
			await session.compact();
			expect([a.hits.count, b.hits.count]).toEqual([2, 1]);
			await saveTo(c.url);
			await session.handoff();
			expect([a.hits.count, b.hits.count, c.hits.count]).toEqual([2, 1, 1]);
		});

		it("rebinds a handoff superseded during credential lookup back to the newly current endpoint", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const saveToB = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			saveToB.release();
			await saveToB.committing;

			const lookupStarted = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const getApiKey = registry.getApiKey.bind(registry);
			let gated = false;
			registry.getApiKey = async (model, sessionId, options) => {
				// Gate the handoff's own post-preflight credential lookup, not the preflight's
				// authenticated-row check, which supplies an abort signal.
				if (!gated && model.baseUrl === b.url && options?.signal === undefined) {
					gated = true;
					lookupStarted.resolve();
					await releaseLookup.promise;
				}
				return getApiKey(model, sessionId, options);
			};

			const handingOff = session.handoff();
			await lookupStarted.promise;
			const saveBack = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: a.url }]));
			releaseLookup.resolve();
			await Bun.sleep(50);
			// The handoff waits on the pending save instead of dispatching the superseded row.
			expect([a.hits.count, b.hits.count]).toEqual([2, 0]);
			saveBack.release();
			await saveBack.committing;

			const result = await handingOff;
			expect(result?.document).toContain("ok");
			expect([a.hits.count, b.hits.count]).toEqual([3, 0]);
			expect(session.model?.baseUrl).toBe(a.url);
		});

		it("refuses handoff with model_unavailable when a save during credential lookup removes the rebound row", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const saveToB = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			saveToB.release();
			await saveToB.committing;

			const lookupStarted = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const getApiKey = registry.getApiKey.bind(registry);
			let gated = false;
			registry.getApiKey = async (model, sessionId, options) => {
				if (!gated && model.baseUrl === b.url && options?.signal === undefined) {
					gated = true;
					lookupStarted.resolve();
					await releaseLookup.promise;
				}
				return getApiKey(model, sessionId, options);
			};

			const handingOff = session.handoff();
			await lookupStarted.promise;
			const saveAway = await holdSave(
				registry,
				modelsPath,
				modelsText([{ id: provider, baseUrl: b.url, models: ["other-model"] }]),
			);
			saveAway.release();
			await saveAway.committing;
			releaseLookup.resolve();

			await expect(handingOff).rejects.toMatchObject({
				code: MODEL_UNAVAILABLE_CODE,
				message: unavailableMessage,
			});
			expect([a.hits.count, b.hits.count]).toEqual([2, 0]);
		});

		it("refuses handoff with model_unavailable when a save during credential lookup fails to reload", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const saveToB = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			saveToB.release();
			await saveToB.committing;

			const lookupStarted = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const getApiKey = registry.getApiKey.bind(registry);
			let gated = false;
			registry.getApiKey = async (model, sessionId, options) => {
				if (!gated && model.baseUrl === b.url && options?.signal === undefined) {
					gated = true;
					lookupStarted.resolve();
					await releaseLookup.promise;
				}
				return getApiKey(model, sessionId, options);
			};

			const handingOff = session.handoff();
			await lookupStarted.promise;
			await Bun.write(modelsPath, "providers:\n  broken: [\n");
			await registry.refresh("offline", undefined, Promise.resolve());
			releaseLookup.resolve();

			await expect(handingOff).rejects.toMatchObject({
				code: MODEL_UNAVAILABLE_CODE,
				message: unavailableMessage,
			});
			expect([a.hits.count, b.hits.count]).toEqual([2, 0]);
		});

		it("lets abort end a prompt that waits on a reloading save, without a request", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));

			let waiting = true;
			const prompting = session.prompt("hello").then(
				() => "resolved",
				() => "rejected",
			);
			void prompting.finally(() => {
				waiting = false;
			});
			await Bun.sleep(50);
			// Admission is held on the reloading save, not refused.
			expect(waiting).toBe(true);
			const aborted = await Promise.race([
				session.abort().then(() => "returned"),
				Bun.sleep(1_000).then(() => "held"),
			]);
			const settled = await Promise.race([prompting, Bun.sleep(1_000).then(() => "held")]);
			save.release();
			await save.committing;

			expect(aborted).toBe("returned");
			expect(settled).not.toBe("held");
			expect([a.hits.count, b.hits.count]).toEqual([0, 0]);
		});

		it("cuts a manual compaction for the context window of the row it rebinds to", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const wide = modelsText([{ id: provider, baseUrl: a.url, contextWindow: 200_000 }]);
			const save = await holdSave(registry, modelsPath, wide);
			save.release();
			await save.committing;
			session.settings.set("compaction.keepRecentTokens", 1);
			for (const text of ["x".repeat(300_000), "y".repeat(300_000), "three"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const entryIds = session.sessionManager.getEntries().map(entry => entry.id);
			const secondLarge = session.sessionManager
				.getEntries()
				.filter(entry => entry.type === "message" && entry.message.role === "user")[1]?.id;
			const narrow = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			narrow.release();
			await narrow.committing;

			const result = await session.compact();

			expect(a.hits.count).toBe(3);
			expect(b.hits.count).toBeGreaterThan(0);
			expect(session.model?.contextWindow).toBe(32768);
			// The 200k window keeps the second large turn; the 32k window must summarize it.
			expect(secondLarge).toBeDefined();
			expect(entryIds.indexOf(result.firstKeptEntryId)).toBeGreaterThan(entryIds.indexOf(secondLarge ?? ""));
		});

		it("waits for a save that is reloading when the prompt is admitted, then sends to the saved endpoint", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));

			let settled = false;
			const prompting = session.prompt("hello").finally(() => {
				settled = true;
			});
			await Bun.sleep(50);
			expect(settled).toBe(false);
			expect(a.hits.count).toBe(0);

			save.release();
			await save.committing;
			await prompting;
			await session.waitForIdle();

			expect(a.hits.count).toBe(0);
			expect(b.hits.count).toBe(1);
			expect(session.model?.baseUrl).toBe(b.url);
		});

		it("refuses a prompt admitted after a save whose reload failed left an equivalent row published", async () => {
			const a = endpoint();
			// A runtime-registered row survives a broken models.yml unchanged: only the failed commit
			// shows that the saved configuration was never applied.
			const { session, registry, modelsPath } = await sdkSetup(a.url, { runtimeProvider: "rebind-runtime" });
			const save = await holdSave(registry, modelsPath, "providers:\n  broken: [\n");

			const prompting = session.prompt("hello");
			save.release();
			await save.committing;
			expect(registry.find("rebind-runtime", modelId)?.baseUrl).toBe(a.url);

			await expect(prompting).rejects.toThrow(unavailableMessage.replace(provider, "rebind-runtime"));
			expect(a.hits.count).toBe(0);
		});

		it("admits again after a failed first save once a configuration reload finds models.yml removed", async () => {
			const a = endpoint();
			const { session, registry, modelsPath, configPath } = await sdkSetup(a.url, {
				runtimeProvider: "rebind-runtime",
				diskBacked: true,
			});
			const save = await holdSave(registry, modelsPath, "providers:\n  broken: [\n");
			save.release();
			await save.committing;
			await fs.rm(modelsPath);

			const reload = await session.reloadConfiguration(
				{
					revision: 1,
					config: { path: configPath, text: await Bun.file(configPath).text(), identity: "config-1" },
					models: { path: modelsPath, text: null, identity: "models-1" },
				},
				new AbortController().signal,
			);
			await session.prompt("hello");
			await session.waitForIdle();

			expect(reload.applied).toBe(true);
			expect(a.hits.count).toBe(1);
		});

		it("takes a final verdict after its third wait: three sequential saves admit on the last endpoint", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const { admitted, last } = await admitThroughSaves(registry, modelsPath, b.url, 3, () =>
				session.prompt("hello"),
			);
			last.release();
			await last.committing;
			await admitted;
			await session.waitForIdle();

			expect([a.hits.count, b.hits.count]).toEqual([0, 1]);
		});

		it("refuses with model_unavailable when a fourth save is still pending after the third wait", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const { admitted, last } = await admitThroughSaves(registry, modelsPath, b.url, 4, () =>
				session.prompt("hello"),
			);

			await expect(admitted).rejects.toMatchObject({ code: "model_unavailable", message: unavailableMessage });
			last.release();
			await last.committing;
			expect([a.hits.count, b.hits.count]).toEqual([0, 0]);
		});

		it("runs a manual compaction a session_before_compact hook completes with no usable active row", async () => {
			const a = endpoint();
			const hook: ExtensionFactory = api => {
				api.on("session_before_compact", async event => ({
					compaction: {
						summary: "hook summary",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			};
			const { session, registry, modelsPath } = await sdkSetup(a.url, { extensions: [hook] });
			session.settings.set("compaction.keepRecentTokens", 1);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const save = await holdSave(
				registry,
				modelsPath,
				modelsText([{ id: provider, baseUrl: a.url, models: ["other-model"] }]),
			);
			save.release();
			await save.committing;

			await expect(session.compact()).resolves.toMatchObject({ summary: "hook summary" });
			expect(a.hits.count).toBe(2);
		});

		it("reports a manual compaction aborted in a hook as cancelled, not as an unavailable model", async () => {
			const a = endpoint();
			let compacting: AgentSession | undefined;
			const hook: ExtensionFactory = api => {
				api.on("session_before_compact", async () => {
					compacting?.abortCompaction();
					return undefined;
				});
			};
			const { session, registry, modelsPath } = await sdkSetup(a.url, { extensions: [hook] });
			compacting = session;
			session.settings.set("compaction.keepRecentTokens", 1);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const save = await holdSave(
				registry,
				modelsPath,
				modelsText([{ id: provider, baseUrl: a.url, models: ["other-model"] }]),
			);
			save.release();
			await save.committing;
			const entries = session.sessionManager.getEntries().length;

			await expect(session.compact()).rejects.toBeInstanceOf(CompactionCancelledError);
			expect(a.hits.count).toBe(2);
			expect(session.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(false);
			expect(session.sessionManager.getEntries()).toHaveLength(entries);
		});

		it("admits a standalone idle compaction after an endpoint save on the saved endpoint", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			session.settings.set("compaction.keepRecentTokens", 1);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			save.release();
			await save.committing;
			const events: AgentSessionEvent[] = [];
			session.subscribe(event => events.push(event));

			await session.runIdleCompaction();

			// The one-token cut splits a turn: both history and turn-prefix summaries go to B.
			expect([a.hits.count, b.hits.count]).toEqual([2, 2]);
			expect(session.model?.baseUrl).toBe(b.url);
			const ended = events.filter(event => event.type === "auto_compaction_end");
			expect(ended).toHaveLength(1);
			expect(ended[0]).toMatchObject({ action: "context-full", aborted: false });
			expect(session.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
		});

		it("refuses a standalone idle compaction after its active model is removed, without a request", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			session.settings.set("compaction.keepRecentTokens", 1);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const save = await holdSave(
				registry,
				modelsPath,
				modelsText([{ id: provider, baseUrl: b.url, models: ["other-model"] }]),
			);
			save.release();
			await save.committing;
			const entries = session.sessionManager.getEntries().length;
			const events: AgentSessionEvent[] = [];
			session.subscribe(event => events.push(event));

			await session.runIdleCompaction();

			expect([a.hits.count, b.hits.count]).toEqual([2, 0]);
			expect(session.model?.baseUrl).toBe(a.url);
			expect(session.sessionManager.getEntries()).toHaveLength(entries);
			const ended = events.filter(event => event.type === "auto_compaction_end");
			expect(ended).toHaveLength(1);
			expect(ended[0]).toMatchObject({
				action: "context-full",
				aborted: false,
				errorMessage: `Auto-compaction failed: ${unavailableMessage}`,
			});
		});

		it("runs a standalone idle compaction a session_before_compact hook completes with no usable active row", async () => {
			const a = endpoint();
			const hook: ExtensionFactory = api => {
				api.on("session_before_compact", async event => ({
					compaction: {
						summary: "hook summary",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			};
			const { session, registry, modelsPath } = await sdkSetup(a.url, { extensions: [hook] });
			session.settings.set("compaction.keepRecentTokens", 1);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const save = await holdSave(
				registry,
				modelsPath,
				modelsText([{ id: provider, baseUrl: a.url, models: ["other-model"] }]),
			);
			save.release();
			await save.committing;
			const events: AgentSessionEvent[] = [];
			session.subscribe(event => events.push(event));

			await session.runIdleCompaction();

			expect(a.hits.count).toBe(2);
			const ended = events.filter(event => event.type === "auto_compaction_end");
			expect(ended).toHaveLength(1);
			expect(ended[0]).toMatchObject({
				action: "context-full",
				aborted: false,
				result: { summary: expect.stringContaining("hook summary") },
			});
			expect(session.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
		});

		it("lets abort end a standalone idle compaction waiting on a reloading save, without a request", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			session.settings.set("compaction.keepRecentTokens", 1);
			for (const text of ["hello", "again"]) {
				await session.prompt(text);
				await session.waitForIdle();
			}
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			const events: AgentSessionEvent[] = [];
			session.subscribe(event => events.push(event));

			let settled = false;
			const running = session.runIdleCompaction().finally(() => {
				settled = true;
			});
			await Bun.sleep(50);
			expect(settled).toBe(false);
			session.abortCompaction();
			const outcome = await Promise.race([running.then(() => "settled"), Bun.sleep(1_000).then(() => "held")]);
			save.release();
			await save.committing;

			expect(outcome).toBe("settled");
			expect([a.hits.count, b.hits.count]).toEqual([2, 0]);
			const ended = events.filter(event => event.type === "auto_compaction_end");
			expect(ended).toHaveLength(1);
			expect(ended[0]).toMatchObject({ action: "context-full", aborted: true });
		});

		it("settles a prompt waiting on a pending save when the registry is disposed, without a request", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));

			const prompting = session.prompt("hello").then(
				() => "sent",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			await Bun.sleep(20);
			void registry.dispose();
			const outcome = await Promise.race([prompting, Bun.sleep(1_000).then(() => "held")]);
			save.release();

			expect(outcome).toBe(unavailableMessage);
			expect(a.hits.count).toBe(0);
			expect(b.hits.count).toBe(0);
		});

		for (const purpose of ["btw", "background"] as const) {
			it(`admits ${purpose} across omitted optional fields but refuses a changed OAuth setting`, async () => {
				const a = endpoint();
				const { session, registry } = await sdkSetup(a.url);
				const model = session.model;
				if (!model) throw new Error("Expected a selected catalog model");
				const ask = () =>
					purpose === "btw"
						? session.runEphemeralTurn({
								purpose,
								turn: {
									question: "side?",
									scope: session.createBtwConversationScope("Answer the side question."),
								},
							})
						: session.runEphemeralTurn({ promptText: "side?", ircRosterClaim: null });
				const rebuilt: Model = { ...model, longContextPricing: undefined };
				if (Object.hasOwn(model, "longContextPricing")) delete rebuilt.longContextPricing;
				const published = registry.isCatalogModel.bind(registry);
				const ownership = vi
					.spyOn(registry, "isCatalogModel")
					.mockImplementation(row => row === rebuilt || published(row));
				const lookup = vi.spyOn(registry, "getCurrentModelRow").mockReturnValue(rebuilt);
				try {
					await expect(ask()).resolves.toMatchObject({ replyText: "ok" });
					lookup.mockReturnValue({ ...rebuilt, isOAuth: !model.isOAuth });
					await expect(ask()).rejects.toThrow(unavailableMessage);
					expect(a.hits.count).toBe(1);
				} finally {
					lookup.mockRestore();
					ownership.mockRestore();
				}
			});
		}

		it("holds a /btw submitted during a save, then refuses its superseded scope model", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const scope = session.createBtwConversationScope("Answer the side question.");
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));

			let settled = false;
			const asking = session.runEphemeralTurn({ purpose: "btw", turn: { question: "side?", scope } }).finally(() => {
				settled = true;
			});
			await Bun.sleep(50);
			expect(settled).toBe(false);
			save.release();
			await save.committing;

			await expect(asking).rejects.toThrow(unavailableMessage);
			expect(a.hits.count).toBe(0);
			expect(b.hits.count).toBe(0);
		});

		it("refuses a /btw turn when the provider configuration commits during its credential lookup", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);
			const scope = session.createBtwConversationScope("Answer the side question.");

			const lookupStarted = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const getApiKey = registry.getApiKey.bind(registry);
			let gated = false;
			registry.getApiKey = async (model, sessionId, options) => {
				if (!gated) {
					gated = true;
					lookupStarted.resolve();
					await releaseLookup.promise;
				}
				return getApiKey(model, sessionId, options);
			};

			const asking = session.runEphemeralTurn({ purpose: "btw", turn: { question: "side?", scope } });
			await lookupStarted.promise;
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			save.release();
			await save.committing;
			releaseLookup.resolve();

			await expect(asking).rejects.toThrow(unavailableMessage);
			expect(a.hits.count).toBe(0);
			expect(b.hits.count).toBe(0);
		});

		it("refuses a background ephemeral turn when the provider configuration commits during its credential lookup", async () => {
			const a = endpoint();
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(a.url);

			const lookupStarted = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const getApiKey = registry.getApiKey.bind(registry);
			let gated = false;
			registry.getApiKey = async (model, sessionId, options) => {
				if (!gated) {
					gated = true;
					lookupStarted.resolve();
					await releaseLookup.promise;
				}
				return getApiKey(model, sessionId, options);
			};

			const asking = session.runEphemeralTurn({ promptText: "side?", ircRosterClaim: null });
			await lookupStarted.promise;
			const save = await holdSave(registry, modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
			save.release();
			await save.committing;
			releaseLookup.resolve();

			await expect(asking).rejects.toThrow(unavailableMessage);
			expect(a.hits.count).toBe(0);
			expect(b.hits.count).toBe(0);
		});

		it("holds a provider-setup catalog commit until an in-flight /btw provider attempt settles", async () => {
			const hits = { count: 0 };
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch() {
					hits.count++;
					started.resolve();
					await release.promise;
					return providerSse(modelId, "side ok", 1);
				},
			});
			servers.push(server);
			const aUrl = `http://127.0.0.1:${server.port}/v1`;
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(aUrl);
			const scope = session.createBtwConversationScope("Answer the side question.");
			const asking = session.runEphemeralTurn({ purpose: "btw", turn: { question: "side?", scope } });
			try {
				await started.promise;
				await Bun.write(modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
				let committed = false;
				const committing = registry.refresh("offline", undefined, Promise.resolve()).then(() => {
					committed = true;
				});
				expect(registry.hasPendingSavedModelCommit()).toBe(true);
				await Bun.sleep(20);
				expect(committed).toBe(false);
				expect(registry.find(provider, modelId)?.baseUrl).toBe(aUrl);
				release.resolve();
				await expect(asking).resolves.toMatchObject({ replyText: "side ok" });
				await committing;
				expect(committed).toBe(true);
				expect(hits.count).toBe(1);
				expect(b.hits.count).toBe(0);
			} finally {
				release.resolve();
				await asking.catch(() => undefined);
			}
		});

		it("holds a provider-setup catalog commit until an in-flight background ephemeral attempt settles", async () => {
			const hits = { count: 0 };
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch() {
					hits.count++;
					started.resolve();
					await release.promise;
					return providerSse(modelId, "ephemeral ok", 1);
				},
			});
			servers.push(server);
			const aUrl = `http://127.0.0.1:${server.port}/v1`;
			const b = endpoint();
			const { session, registry, modelsPath } = await sdkSetup(aUrl);
			const asking = session.runEphemeralTurn({ promptText: "side?", ircRosterClaim: null });
			try {
				await started.promise;
				await Bun.write(modelsPath, modelsText([{ id: provider, baseUrl: b.url }]));
				let committed = false;
				const committing = registry.refresh("offline", undefined, Promise.resolve()).then(() => {
					committed = true;
				});
				expect(registry.hasPendingSavedModelCommit()).toBe(true);
				await Bun.sleep(20);
				expect(committed).toBe(false);
				expect(registry.find(provider, modelId)?.baseUrl).toBe(aUrl);
				release.resolve();
				await expect(asking).resolves.toMatchObject({ replyText: "ephemeral ok" });
				await committing;
				expect(committed).toBe(true);
				expect(hits.count).toBe(1);
				expect(b.hits.count).toBe(0);
			} finally {
				release.resolve();
				await asking.catch(() => undefined);
			}
		});

		describe("metadata-only catalog refresh (#8946)", () => {
			const metadata = { name: "Renamed Model", contextWindow: 65_536, maxTokens: 8_192, reasoning: true };

			it("rebinds a metadata-only row from a completed static refresh before a prompt", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");
				expect(session.model?.contextWindow).toBe(32_768);

				await session.prompt("hello");
				await session.waitForIdle();

				expect(a.hits.count).toBe(1);
				expect(session.model?.name).toBe(metadata.name);
				expect(session.model?.contextWindow).toBe(metadata.contextWindow);
				expect(session.model?.maxTokens).toBe(metadata.maxTokens);
			});

			it("rebinds a metadata-only row before a prompt without discovery evidence", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				registry.hasCurrentModelEvidence = async () => false;
				registry.refreshProvider = async () => {
					throw new Error("discovery unavailable");
				};
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");
				expect(session.model?.contextWindow).toBe(32_768);

				await session.prompt("hello");
				await session.waitForIdle();

				expect(a.hits.count).toBe(1);
				expect(session.model?.name).toBe(metadata.name);
				expect(session.model?.contextWindow).toBe(metadata.contextWindow);
				expect(session.model?.maxTokens).toBe(metadata.maxTokens);
			});

			it("rebinds metadata changed during prompt preparation instead of refusing", async () => {
				const a = endpoint();
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let gated = false;
				const hook: ExtensionFactory = api => {
					api.on("before_agent_start", async () => {
						if (gated) return;
						gated = true;
						started.resolve();
						await release.promise;
					});
				};
				const { session, registry, modelsPath } = await sdkSetup(a.url, { extensions: [hook] });

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");
				release.resolve();
				await prompting;
				await session.waitForIdle();

				expect(a.hits.count).toBe(1);
				expect(session.model?.contextWindow).toBe(metadata.contextWindow);
				expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			});

			it("rebinds metadata changed during credential lookup instead of refusing", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url, { settings: { "retry.enabled": false } });
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");
				release.resolve();
				await prompting;
				await session.waitForIdle();

				expect(a.hits.count).toBe(1);
				expect(session.model?.contextWindow).toBe(metadata.contextWindow);
				expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			});

			it("admits a metadata-only refreshed row for background and /btw turns", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");

				await expect(
					session.runEphemeralTurn({ promptText: "side?", ircRosterClaim: null }),
				).resolves.toMatchObject({ replyText: "ok" });
				expect(a.hits.count).toBe(1);

				const scope = session.createBtwConversationScope("Answer the side question.");
				await expect(
					session.runEphemeralTurn({ purpose: "btw", turn: { question: "side?", scope } }),
				).resolves.toMatchObject({ replyText: "ok" });
				expect(a.hits.count).toBe(2);
			});

			it("rebinds metadata-only state for a /btw scope opened before the refresh", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				const scope = session.createBtwConversationScope("Answer the side question.");
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");

				await expect(
					session.runEphemeralTurn({ purpose: "btw", turn: { question: "side?", scope } }),
				).resolves.toMatchObject({ replyText: "ok" });
				expect(a.hits.count).toBe(1);
				expect(scope.model.contextWindow).toBe(metadata.contextWindow);
			});

			it("summarizes a branch after a metadata-only row refresh without discovery evidence", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				registry.hasCurrentModelEvidence = async () => false;
				registry.refreshProvider = async () => {
					throw new Error("discovery unavailable");
				};
				const rootId = session.sessionManager.appendMessage({
					role: "user",
					content: "root",
					timestamp: Date.now() - 2,
				});
				session.sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: Date.now() - 1 });
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");

				const result = await session.navigateTree(rootId, { summarize: true });
				expect(result.cancelled).toBe(false);
				expect(result.summaryEntry?.summary).toBeTruthy();
				expect(a.hits.count).toBeGreaterThan(0);
			});

			it("re-admits branch summary metadata changed during credential lookup", async () => {
				const a = endpoint();
				const b = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				const rootId = session.sessionManager.appendMessage({
					role: "user",
					content: "root",
					timestamp: Date.now() - 2,
				});
				session.sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: Date.now() - 1 });
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const getApiKey = registry.getApiKey.bind(registry);
				let gated = false;
				registry.getApiKey = async (...args: Parameters<ModelRegistry["getApiKey"]>) => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return getApiKey(...args);
				};

				const navigating = session.navigateTree(rootId, { summarize: true });
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");
				release.resolve();
				const result = await navigating;
				expect(result.cancelled).toBe(false);
				expect(result.summaryEntry?.summary).toBeTruthy();
				expect(a.hits.count).toBeGreaterThan(0);
				expect(b.hits.count).toBe(0);
			});

			it("re-admits background and /btw metadata changed during credential lookup", async () => {
				for (const purpose of ["background", "btw"] as const) {
					const a = endpoint();
					const { session, registry, modelsPath } = await sdkSetup(a.url);
					const scope =
						purpose === "btw" ? session.createBtwConversationScope("Answer the side question.") : undefined;
					const started = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					const getApiKey = registry.getApiKey.bind(registry);
					let gated = false;
					registry.getApiKey = async (...args: Parameters<ModelRegistry["getApiKey"]>) => {
						if (!gated) {
							gated = true;
							started.resolve();
							await release.promise;
						}
						return getApiKey(...args);
					};
					const asking =
						purpose === "btw"
							? session.runEphemeralTurn({ purpose: "btw", turn: { question: "side?", scope: scope! } })
							: session.runEphemeralTurn({ promptText: "side?", ircRosterClaim: null });
					await started.promise;
					await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
					await registry.refresh("offline");
					release.resolve();
					await expect(asking).resolves.toMatchObject({ replyText: "ok" });
					expect(a.hits.count).toBe(1);
					if (scope) expect(scope.model.contextWindow).toBe(metadata.contextWindow);
					// Each pass builds a fresh SDK fixture; release this one before the next overwrites it.
					await disposeFixture();
				}
			});

			it("validates transformed background context against a smaller refreshed contextWindow", async () => {
				const a = endpoint();
				const expandContext: ExtensionFactory = api => {
					api.on("context", async event => ({
						messages: [
							...event.messages,
							{ role: "user" as const, content: "x".repeat(200_000), timestamp: Date.now() },
						],
					}));
				};
				const { session, registry } = await sdkSetup(a.url, { extensions: [expandContext] });
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let shrunk = false;
				const lookup = registry.getCurrentModelRow.bind(registry);
				registry.getCurrentModelRow = (...args: Parameters<ModelRegistry["getCurrentModelRow"]>) => {
					const row = lookup(...args);
					return row && shrunk ? { ...row, contextWindow: 20_000 } : row;
				};
				const getApiKey = registry.getApiKey.bind(registry);
				let credentialCalls = 0;
				let gated = false;
				registry.getApiKey = async (...args: Parameters<ModelRegistry["getApiKey"]>) => {
					credentialCalls++;
					if (!gated && credentialCalls === 2) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return getApiKey(...args);
				};

				const asking = session.runEphemeralTurn({ promptText: "side?", ircRosterClaim: null });
				await started.promise;
				shrunk = true;
				release.resolve();

				await expect(asking).rejects.toBeInstanceOf(ModelUnavailableError);
				expect(a.hits.count).toBe(0);
			});

			it("re-prepares the payload after metadata changes during credential lookup", async () => {
				const bodies: string[] = [];
				const server = Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					async fetch(request) {
						bodies.push(await request.text());
						return providerSse(modelId, "ok", 1);
					},
				});
				servers.push(server);
				const aUrl = `http://127.0.0.1:${server.port}/v1`;
				const { session, registry, modelsPath } = await sdkSetup(aUrl, {
					settings: { "tools.intentTracing": true },
					toolNames: ["read"],
				});
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(aUrl, { name: "deepseek-renamed" }));
				await registry.refresh("offline");
				release.resolve();
				await prompting;
				await session.waitForIdle();

				expect(bodies).toHaveLength(1);
				const payload = JSON.parse(bodies[0]!) as {
					tools?: Array<{ function?: { name?: string; parameters?: { properties?: Record<string, unknown> } } }>;
				};
				const readTool = payload.tools?.find(tool => tool.function?.name === "read");
				expect(readTool?.function?.parameters?.properties).not.toHaveProperty("intent");
			});

			it("keeps the resolved credential header when background metadata changes during credential lookup", async () => {
				const sourceId = "rebind-bg-header";
				const baseUrl = "http://127.0.0.1:9/v1";
				const sent: Array<{
					model: Model;
					apiKey: string | undefined;
					dispatch: SimpleStreamOptions["onProviderDispatch"];
				}> = [];
				const storeModels = `providers:\n  ${provider}:\n    baseUrl: ${baseUrl}\n    api: openai-completions\n    credential: store\n    authHeader: true\n    models:\n      - id: ${modelId}\n        name: ${modelId}\n        contextWindow: 32768\n        maxTokens: 4096\n`;
				const { session, registry } = await sdkSetup(baseUrl, {
					modelsYaml: storeModels,
					setupAuth: async authStorage => {
						await authStorage.set(provider, [
							{ type: "api_key" as const, key: "resolved-bg-key", origin: new URL(baseUrl).origin },
						]);
					},
				});
				try {
					const storedRow = auth!
						.exportSnapshot()
						.credentials.find(
							entry =>
								entry.provider === provider &&
								entry.credential.type === "api_key" &&
								entry.credential.key === "resolved-bg-key",
						);
					if (!storedRow) throw new Error("Expected the stored background credential row");
					auth!.setSessionCredentialSelector(session.credentialSessionId, provider, {
						kind: "id",
						value: String(storedRow.id),
					});
					registry.registerProvider(
						provider,
						{
							api: "rebind-bg-header-api" as Api,
							baseUrl,
							authHeader: true,
							oauth: {
								name: "Rebind Background OAuth",
								login: async () => {
									throw new Error("Fixture OAuth provider is not used");
								},
							},
							streamSimple: (model, _context, options) => {
								sent.push({ model, apiKey: options?.apiKey, dispatch: options?.onProviderDispatch });
								return okTextStream(model);
							},
							models: [
								{
									id: modelId,
									name: modelId,
									reasoning: false,
									input: ["text"],
									cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
									contextWindow: 32768,
									maxTokens: 4096,
								},
							],
						},
						sourceId,
					);
					const initial = registry.find(provider, modelId);
					if (!initial) throw new Error("Expected the runtime catalog row");
					session.agent.setModel(initial);
					expect(await registry.getApiKey(initial, session.credentialSessionId)).toBe("resolved-bg-key");
					const lookup = registry.getCurrentModelRow.bind(registry);
					let metadataChanged = false;
					let removed = false;
					let republished: Model | undefined;
					registry.getCurrentModelRow = (...args: Parameters<ModelRegistry["getCurrentModelRow"]>) => {
						if (removed) return undefined;
						const row = lookup(...args);
						if (!row || !metadataChanged) return row;
						republished ??= { ...row, contextWindow: 65_536, headers: undefined };
						return republished;
					};
					const isCatalogModel = registry.isCatalogModel.bind(registry);
					registry.isCatalogModel = model => model === republished || isCatalogModel(model);
					const started = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					const getApiKey = registry.getApiKey.bind(registry);
					let calls = 0;
					registry.getApiKey = async (...args: Parameters<ModelRegistry["getApiKey"]>) => {
						calls += 1;
						if (calls === 2) {
							started.resolve();
							await release.promise;
						}
						return getApiKey(...args);
					};

					const asking = session.runEphemeralTurn({ promptText: "side?", ircRosterClaim: null });
					await started.promise;
					metadataChanged = true;
					release.resolve();
					await expect(asking).resolves.toMatchObject({ replyText: "ok" });
					expect(sent).toHaveLength(1);
					expect(sent[0]?.apiKey).toBe("resolved-bg-key");
					expect(sent[0]?.model.headers?.Authorization).toBe("Bearer resolved-bg-key");
					expect(sent[0]?.model.contextWindow).toBe(65_536);
					// The re-prepared request is still fenced: a row removed before transport refuses it.
					const dispatch = sent[0]?.dispatch;
					if (!dispatch) throw new Error("Expected the re-prepared request to keep its send fence");
					removed = true;
					await expect(
						(async () => dispatch({ provider, api: "rebind-bg-header-api" } as never))(),
					).rejects.toBeInstanceOf(ModelUnavailableError);
				} finally {
					unregisterCustomApis(sourceId);
					unregisterOAuthProviders(sourceId);
				}
			});

			it("refuses a mid-run metadata refresh that would change the active video tool set", async () => {
				const codexModels = (input: string[]) =>
					`providers:\n  openai-codex:\n    baseUrl: https://chatgpt.com/backend-api/codex\n    api: openai-codex-responses\n    apiKey: fixture-key\n    models:\n      - id: gpt-6.3-astra\n        name: gpt-6.3-astra\n        input: [${input.join(", ")}]\n        contextWindow: 200000\n        maxTokens: 128000\n`;
				const { session, registry, modelsPath } = await sdkSetup("https://chatgpt.com/backend-api/codex", {
					modelsYaml: codexModels(["text", "image"]),
					toolNames: ["video_read"],
					initialProvider: "openai-codex",
					initialId: "gpt-6.3-astra",
				});
				expect(session.model?.input).toEqual(["text", "image"]);
				expect(session.agent.state.tools.map(tool => tool.name)).toContain("video_read");
				const requestedModels: Model[] = [];
				session.agent.streamFn = model => {
					requestedModels.push(model);
					return okTextStream(model);
				};
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, codexModels(["text"]));
				await registry.refresh("offline");
				expect(registry.find("openai-codex", "gpt-6.3-astra")?.input).toEqual(["text"]);
				release.resolve();

				await prompting;
				expect(requestedModels).toHaveLength(0);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage:
						"Provider configuration changed. Model openai-codex/gpt-6.3-astra is no longer available with the current configuration. Choose the model again.",
				});
				expect(session.model?.input).toEqual(["text", "image"]);
				expect(session.agent.state.tools.map(tool => tool.name)).toContain("video_read");
			});

			it("fails closed when a late input rebind would invalidate prepared audio", async () => {
				const codexModels = (input: string[]) =>
					`providers:\n  openai-codex:\n    baseUrl: https://chatgpt.com/backend-api/codex\n    api: openai-codex-responses\n    apiKey: fixture-key\n    models:\n      - id: gpt-6.3-astra\n        name: gpt-6.3-astra\n        input: [${input.join(", ")}]\n        contextWindow: 200000\n        maxTokens: 128000\n`;
				const { session, registry, modelsPath } = await sdkSetup("https://chatgpt.com/backend-api/codex", {
					modelsYaml: codexModels(["text", "image"]),
					toolNames: [],
					initialProvider: "openai-codex",
					initialId: "gpt-6.3-astra",
				});
				expect(session.canReadAudio()).toBe(false);
				const requestedModels: Model[] = [];
				session.agent.streamFn = model => {
					requestedModels.push(model);
					return okTextStream(model);
				};
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("Listen", {
					audioAttachments: [
						{ sourcePath: "/tmp/not-read.wav", sourceIdentity: "fixture-audio", mimeType: "audio/wav" },
					],
				});
				await started.promise;
				await Bun.write(modelsPath, codexModels(["text", "image", "audio"]));
				await registry.refresh("offline");
				expect(registry.find("openai-codex", "gpt-6.3-astra")?.input).toEqual(["text", "image", "audio"]);
				release.resolve();

				await prompting;
				expect(requestedModels).toHaveLength(0);
				expect(session.model?.input).toEqual(["text", "image"]);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage:
						"Provider configuration changed. Model openai-codex/gpt-6.3-astra is no longer available with the current configuration. Choose the model again.",
				});
				const promptMessage = session.agent.state.messages.findLast(message => message.role === "user");
				expect(JSON.stringify(promptMessage?.content)).toContain(
					"audio not attached: native audio input is unavailable for this request",
				);
			});

			it("refuses an image-only output refresh at chat admission", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				await Bun.write(modelsPath, metadataModelsText(a.url, { input: ["text"], output: ["image"] }));
				await registry.refresh("offline");

				await expect(session.prompt("hello")).rejects.toThrow(IMAGE_ONLY_CHAT_MESSAGE);
				expect(a.hits.count).toBe(0);
				expect(session.model?.output).not.toEqual(["image"]);
			});

			it("fails closed when an image-only output refresh arrives during credential lookup", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, { input: ["text"], output: ["image"] }));
				await registry.refresh("offline");
				release.resolve();

				await prompting;
				expect(a.hits.count).toBe(0);
				expect(session.model?.output).not.toEqual(["image"]);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: IMAGE_ONLY_CHAT_MESSAGE,
				});
			});

			it("fails closed when a late contextWindow shrink no longer fits the prepared prompt", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url, {
					settings: { "compaction.enabled": true },
				});
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("x".repeat(8_000));
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, { contextWindow: 1024 }));
				await registry.refresh("offline");
				release.resolve();

				await prompting;
				expect(a.hits.count).toBe(0);
				expect(session.model?.contextWindow).toBe(32_768);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: unavailableMessage,
				});
			});

			it("fails closed when a smaller refreshed contextWindow does not fit the transformed context", async () => {
				const a = endpoint();
				const appendContext: ExtensionFactory = api => {
					api.on("context", async event => ({
						messages: [
							...event.messages,
							{ role: "user" as const, content: "x".repeat(100_000), timestamp: Date.now() },
						],
					}));
				};
				const { session, registry, modelsPath } = await sdkSetup(a.url, { extensions: [appendContext] });
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, { contextWindow: 20_000 }));
				await registry.refresh("offline");
				release.resolve();

				await prompting;
				expect(a.hits.count).toBe(0);
				expect(session.model?.contextWindow).toBe(32_768);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: unavailableMessage,
				});
			});

			it("refuses a smaller refreshed contextWindow when transformed history changes the anchored prefix", async () => {
				const a = endpoint();
				const insertBeforeAnchor: ExtensionFactory = api => {
					api.on("context", async event => {
						const messages = [...event.messages];
						const anchorIndex = messages.findLastIndex(message => message.role === "assistant");
						if (anchorIndex >= 0) {
							messages.splice(anchorIndex, 0, {
								role: "user" as const,
								content: "x".repeat(200_000),
								timestamp: Date.now(),
							});
						}
						return { messages };
					});
				};
				const { session, registry, modelsPath } = await sdkSetup(a.url, { extensions: [insertBeforeAnchor] });
				const currentModel = session.model;
				if (!currentModel) throw new Error("Expected an active model");
				session.agent.appendMessage({
					role: "user",
					content: "earlier",
					timestamp: Date.now() - 20_000,
				});
				session.agent.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "short reply" }],
					api: currentModel.api,
					provider: currentModel.provider,
					model: currentModel.id,
					usage: {
						input: 9_000,
						output: 1_000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 10_000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now() - 10_000,
				});
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, { contextWindow: 30_000 }));
				await registry.refresh("offline");
				release.resolve();

				await prompting;
				expect(a.hits.count).toBe(0);
				expect(session.model?.contextWindow).toBe(32_768);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: unavailableMessage,
				});
			});

			it("fails closed when a prompt-preparation contextWindow shrink does not fit the transformed context", async () => {
				const a = endpoint();
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let gated = false;
				const appendContext: ExtensionFactory = api => {
					api.on("before_agent_start", async () => {
						if (gated) return;
						gated = true;
						started.resolve();
						await release.promise;
					});
					api.on("context", async event => ({
						messages: [
							...event.messages,
							{ role: "user" as const, content: "x".repeat(100_000), timestamp: Date.now() },
						],
					}));
				};
				const { session, registry, modelsPath } = await sdkSetup(a.url, { extensions: [appendContext] });

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, { contextWindow: 20_000 }));
				await registry.refresh("offline");
				release.resolve();

				await prompting;
				expect(a.hits.count).toBe(0);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: unavailableMessage,
				});
			});

			it("adopts a smaller refreshed contextWindow when the prepared prompt still fits", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url, {
					settings: { "compaction.enabled": true },
				});
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, { contextWindow: 30_000 }));
				await registry.refresh("offline");
				release.resolve();

				await prompting;
				expect(a.hits.count).toBe(1);
				expect(session.model?.contextWindow).toBe(30_000);
				expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			});

			it("preserves measured usage when validating a smaller refreshed contextWindow", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				const currentModel = session.model;
				if (!currentModel) throw new Error("Expected an active model");
				session.agent.appendMessage({
					role: "assistant",
					content: [{ type: "text", text: "short reply" }],
					api: currentModel.api,
					provider: currentModel.provider,
					model: currentModel.id,
					usage: {
						input: 30_000,
						output: 1000,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 31_000,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: Date.now() - 10_000,
				});
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, { contextWindow: 25_000 }));
				await registry.refresh("offline");
				release.resolve();

				await prompting;
				expect(a.hits.count).toBe(0);
				expect(session.model?.contextWindow).toBe(32_768);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: unavailableMessage,
				});
			});

			it("does not credit hypothetical pruning when validating a smaller refreshed contextWindow", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url, {
					modelsYaml: metadataModelsText(a.url, { contextWindow: 200_000 }),
					settings: { "compaction.enabled": true },
				});
				const baseTimestamp = Date.now() - 100_000;
				const seeded: AgentMessage[] = [
					{ role: "user", content: "old request", timestamp: baseTimestamp },
					{
						role: "toolResult",
						toolCallId: "old-bash",
						toolName: "bash",
						content: [{ type: "text", text: "x".repeat(170_000) }],
						isError: false,
						timestamp: baseTimestamp + 1,
					},
					{
						role: "toolResult",
						toolCallId: "new-bash",
						toolName: "bash",
						content: [{ type: "text", text: "x".repeat(300_000) }],
						isError: false,
						timestamp: baseTimestamp + 2,
					},
					{ role: "user", content: "recent request", timestamp: baseTimestamp + 3 },
				];
				for (const message of seeded) {
					session.agent.emitExternalEvent({ type: "message_end", message });
				}
				await session.awaitSessionSettlement();
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await Bun.write(modelsPath, metadataModelsText(a.url, { contextWindow: 150_000 }));
				await registry.refresh("offline");
				release.resolve();

				await prompting;
				expect(a.hits.count).toBe(0);
				expect(session.model?.contextWindow).toBe(200_000);
				expect(session.agent.state.messages.at(-1)).toMatchObject({
					role: "assistant",
					stopReason: "error",
					errorMessage: unavailableMessage,
				});
			});

			it("admits manual compaction after a metadata-only refresh without discovery evidence", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				session.settings.set("compaction.keepRecentTokens", 1);
				for (const text of ["hello", "again"]) {
					await session.prompt(text);
					await session.waitForIdle();
				}
				registry.hasCurrentModelEvidence = async () => false;
				registry.refreshProvider = async () => {
					throw new Error("discovery unavailable");
				};
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");
				expect(session.model?.contextWindow).toBe(32_768);

				await session.compact();

				expect(session.model?.contextWindow).toBe(metadata.contextWindow);
				expect(a.hits.count).toBe(3);
				expect(session.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
			});

			it("hands off after a metadata-only refresh without discovery evidence", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				for (const text of ["hello", "again"]) {
					await session.prompt(text);
					await session.waitForIdle();
				}
				registry.hasCurrentModelEvidence = async () => false;
				registry.refreshProvider = async () => {
					throw new Error("discovery unavailable");
				};
				await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
				await registry.refresh("offline");
				expect(session.model?.contextWindow).toBe(32_768);

				await session.handoff();

				expect(session.model?.contextWindow).toBe(metadata.contextWindow);
				expect(a.hits.count).toBe(3);
			});

			it("adopts metadata published by an online discovery refresh during credential lookup", async () => {
				const a = endpoint();
				const { session, registry, modelsPath } = await sdkSetup(a.url);
				let evidenceCalls = 0;
				registry.hasCurrentModelEvidence = async () => {
					evidenceCalls += 1;
					return false;
				};
				const refreshes: Array<[string, string | undefined]> = [];
				registry.refreshProvider = async (providerId, strategy) => {
					refreshes.push([providerId, strategy]);
					await Bun.write(modelsPath, metadataModelsText(a.url, metadata));
					await registry.refresh("offline");
				};
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const resolveApiKey = session.agent.getApiKey!;
				let gated = false;
				session.agent.getApiKey = async providerId => {
					if (!gated) {
						gated = true;
						started.resolve();
						await release.promise;
					}
					return resolveApiKey(providerId);
				};

				const prompting = session.prompt("hello");
				await started.promise;
				await registry.refreshProvider(provider, "online", session.credentialSessionId);
				release.resolve();
				await prompting;
				await session.waitForIdle();

				expect(refreshes).toEqual([[provider, "online"]]);
				expect(evidenceCalls).toBe(0);
				expect(a.hits.count).toBe(1);
				expect(session.model?.contextWindow).toBe(metadata.contextWindow);
			});
		});
	});

	it("keeps the primary model through a metadata-only refresh in a multi-entry default chain", async () => {
		const backup = "backup";
		const { session, registry, requests, reconfigure } = await setup(
			[
				{ id: provider, baseUrl: endpointA },
				{ id: backup, baseUrl: endpointB },
			],
			{ settings: { modelRoles: { default: [`${provider}/${modelId}`, `${backup}/${modelId}`] } } },
		);
		registry.hasCurrentModelEvidence = async () => false;
		registry.refreshProvider = async () => {
			throw new Error("discovery unavailable");
		};
		await reconfigure([
			{ id: provider, baseUrl: endpointA, contextWindow: 65_536 },
			{ id: backup, baseUrl: endpointB },
		]);

		await session.prompt("hello");
		await session.waitForIdle();

		expect(requests).toHaveLength(1);
		expect(requests[0]?.provider).toBe(provider);
		expect(requests[0]?.contextWindow).toBe(65_536);
		expect(session.model?.provider).toBe(provider);
	});

	it("rebinds metadata changed between tool-loop requests of one turn", async () => {
		let onTool: () => Promise<void> = async () => {};
		const reconfigureTool: AgentTool = {
			name: "reconfigure",
			label: "Reconfigure",
			description: "Changes the provider configuration mid-run",
			parameters: z.object({}),
			execute: async () => {
				await onTool();
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }], {
			tools: [reconfigureTool],
			responses: [{ content: [{ type: "toolCall", name: "reconfigure", arguments: {} }] }, { content: ["after"] }],
		});
		onTool = () => reconfigure([{ id: provider, baseUrl: endpointA, contextWindow: 65_536 }]);

		await session.prompt("hello");
		await session.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(requests[0]?.contextWindow).toBe(32_768);
		expect(requests[1]?.contextWindow).toBe(65_536);
		expect(session.model?.contextWindow).toBe(65_536);
	});

	it("adopts ignored metadata refreshed between tool-loop requests of one turn", async () => {
		let onTool: () => Promise<void> = async () => {};
		const reconfigureTool: AgentTool = {
			name: "refresh-ignored-metadata",
			label: "Refresh ignored metadata",
			description: "Changes descriptive metadata mid-run",
			parameters: z.object({}),
			execute: async () => {
				await onTool();
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const initial: ProviderEntry = {
			id: provider,
			baseUrl: endpointA,
			cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
			streamIdleTimeoutMs: 1_000,
		};
		const refreshed: ProviderEntry = {
			id: provider,
			baseUrl: endpointA,
			cost: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
			streamIdleTimeoutMs: 9_000,
		};
		const { session, requests, reconfigure } = await setup([initial], {
			tools: [reconfigureTool],
			responses: [
				{ content: [{ type: "toolCall", name: "refresh-ignored-metadata", arguments: {} }] },
				{ content: ["after"] },
			],
		});
		onTool = () => reconfigure([refreshed]);

		await session.prompt("hello");
		await session.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(requests[0]?.cost.input).toBe(1);
		expect(requests[0]?.streamIdleTimeoutMs).toBe(1_000);
		expect(requests[1]?.cost.input).toBe(10);
		expect(requests[1]?.streamIdleTimeoutMs).toBe(9_000);
		expect(session.model?.cost.input).toBe(10);
		expect(session.model?.streamIdleTimeoutMs).toBe(9_000);
	});

	it("adopts ignored metadata refreshed before a prompt", async () => {
		const { session, requests, reconfigure } = await setup([
			{
				id: provider,
				baseUrl: endpointA,
				cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
				streamIdleTimeoutMs: 1_000,
			},
		]);
		await reconfigure([
			{
				id: provider,
				baseUrl: endpointA,
				cost: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
				streamIdleTimeoutMs: 9_000,
			},
		]);

		await session.prompt("hello");
		await session.waitForIdle();

		expect(requests).toHaveLength(1);
		expect(requests[0]?.cost.input).toBe(10);
		expect(requests[0]?.streamIdleTimeoutMs).toBe(9_000);
		expect(session.model?.cost.input).toBe(10);
		expect(session.model?.streamIdleTimeoutMs).toBe(9_000);
	});

	it("adopts streamIdleTimeoutMs refreshed during context transformation", async () => {
		let refresh: () => Promise<void> = async () => {};
		let refreshed = false;
		const { session, requests, reconfigure } = await setup(
			[{ id: provider, baseUrl: endpointA, streamIdleTimeoutMs: 1_000 }],
			{
				transformContext: async messages => {
					if (!refreshed) {
						refreshed = true;
						await refresh();
					}
					return messages;
				},
			},
		);
		refresh = () => reconfigure([{ id: provider, baseUrl: endpointA, streamIdleTimeoutMs: 9_000 }]);

		await session.prompt("hello");
		await session.waitForIdle();

		expect(requests).toHaveLength(1);
		expect(requests[0]?.streamIdleTimeoutMs).toBe(9_000);
		expect(session.model?.streamIdleTimeoutMs).toBe(9_000);
	});

	it("uses contextPromotionTarget refreshed during context transformation", async () => {
		const targetA = "promotion-a";
		const targetB = "promotion-b";
		const targetId = "larger-model";
		const entries = (target: string): ProviderEntry[] => [
			{ id: provider, baseUrl: endpointA, contextPromotionTarget: `${target}/${targetId}` },
			{ id: targetA, baseUrl: endpointB, contextWindow: 100_000, models: [targetId] },
			{ id: targetB, baseUrl: endpointB, contextWindow: 100_000, models: [targetId] },
		];
		let refresh: () => Promise<void> = async () => {};
		let refreshed = false;
		const { session, requests, reconfigure } = await setup(entries(targetA), {
			settings: { "contextPromotion.enabled": true, "todo.reminders": false },
			stream: (model, request) => (request === 1 ? contextOverflowStream(model) : undefined),
			transformContext: async messages => {
				if (!refreshed) {
					refreshed = true;
					await refresh();
				}
				return messages;
			},
		});
		refresh = () => reconfigure(entries(targetB));

		await session.prompt("hello");
		await waitFor(() => session.model?.provider === targetB, "context promotion to the refreshed target");
		await session.waitForIdle();

		expect(requests[0]?.provider).toBe(provider);
		expect(requests[0]?.contextPromotionTarget).toBe(`${targetB}/${targetId}`);
		expect(session.model?.provider).toBe(targetB);
	});

	it("does not replace a live user model switch with the run model's refreshed row", async () => {
		const otherProvider = "other";
		let onTool: () => Promise<void> = async () => {};
		const switchTool: AgentTool = {
			name: "switch-and-refresh",
			label: "Switch and refresh",
			description: "Switches live state and refreshes the run model's catalog row",
			parameters: z.object({}),
			execute: async () => {
				await onTool();
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const { session, registry, requests, reconfigure } = await setup(
			[
				{ id: provider, baseUrl: endpointA },
				{ id: otherProvider, baseUrl: endpointB },
			],
			{
				tools: [switchTool],
				responses: [
					{ content: [{ type: "toolCall", name: "switch-and-refresh", arguments: {} }] },
					{ content: ["after"] },
				],
			},
		);
		const other = registry.find(otherProvider, modelId);
		if (!other) throw new Error("Expected the other test model in the registry");
		onTool = async () => {
			session.agent.setModel(other);
			await reconfigure([
				{ id: provider, baseUrl: endpointA, contextWindow: 65_536 },
				{ id: otherProvider, baseUrl: endpointB },
			]);
		};

		await session.prompt("hello");
		await session.waitForIdle();

		expect(requests).toHaveLength(2);
		expect(requests[1]?.provider).toBe(provider);
		expect(requests[1]?.contextWindow).toBe(65_536);
		expect(session.model).toBe(other);
	});

	it("rebinds a metadata-only refresh for an openai-responses provider without discovery evidence", async () => {
		const alt = "alt-responses";
		const { session, registry, requests, reconfigure } = await setup(
			[{ id: alt, baseUrl: endpointA, api: "openai-responses" }],
			{ initialProvider: alt },
		);
		registry.hasCurrentModelEvidence = async () => false;
		registry.refreshProvider = async () => {
			throw new Error("discovery unavailable");
		};
		await reconfigure([{ id: alt, baseUrl: endpointA, api: "openai-responses", contextWindow: 65_536 }]);

		await session.prompt("hello");
		await session.waitForIdle();

		expect(requests).toHaveLength(1);
		expect(requests[0]?.contextWindow).toBe(65_536);
	});

	it("rebinds a row the registry issued even when a refresh replaced it before installation", async () => {
		const { session, registry, requests, reconfigure } = await setup(
			[{ id: provider, baseUrl: endpointA, models: ["other-model", modelId] }],
			{ initialId: "other-model" },
		);
		const issued = registry.getAll().find(model => model.provider === provider && model.id === modelId);
		if (!issued) throw new Error("Expected the configured test model in the registry");
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model", modelId] }]);
		expect(registry.getAll()).not.toContain(issued);
		session.agent.setModel(issued);

		await session.prompt("hello");

		expect(requests.map(model => model.baseUrl)).toEqual([endpointB]);
		expect(session.model?.id).toBe(modelId);
		expect(session.model?.baseUrl).toBe(endpointB);
	});

	it("refuses a selected keyless model whose provider was disabled, without a request", async () => {
		const { session, registrySettings, requests } = await setup([{ id: provider, baseUrl: endpointA }]);
		registrySettings.set("disabledProviders", [provider]);

		await expect(session.prompt("hello")).rejects.toThrow(unavailableMessage);
		expect(requests).toEqual([]);
	});

	it("reports the stale model before credential guidance when idle compaction has no available models", async () => {
		const { session, registry, registrySettings, requests } = await setup([{ id: provider, baseUrl: endpointA }], {
			settings: { "compaction.keepRecentTokens": 1 },
		});
		for (const text of ["hello", "again"]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		const scope = session.credentialSessionId;
		const providers = new Set(registry.getAvailable(scope).map(model => model.provider));
		expect(providers.has(provider)).toBe(true);
		registrySettings.set("disabledProviders", [...providers]);
		expect(registry.getAvailable(scope)).toEqual([]);
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => events.push(event));

		await session.runIdleCompaction();

		expect(requests).toHaveLength(2);
		const ended = events.filter(event => event.type === "auto_compaction_end");
		expect(ended).toHaveLength(1);
		expect(ended[0]).toMatchObject({
			action: "context-full",
			aborted: false,
			errorMessage: `Auto-compaction failed: ${unavailableMessage}`,
		});
	});

	it("leaves a disabled active provider to the default chain's healthy fallback on a user turn", async () => {
		const { session, registrySettings, requests } = await setup(
			[
				{ id: provider, baseUrl: endpointA },
				{ id: "backup", baseUrl: endpointB },
			],
			{ settings: { modelRoles: { default: [`${provider}/${modelId}`, `backup/${modelId}`] } } },
		);
		registrySettings.set("disabledProviders", [provider]);

		await session.prompt("hello");

		expect(requests.map(model => `${model.provider}@${model.baseUrl}`)).toEqual([`backup@${endpointB}`]);
		expect(session.model?.provider).toBe("backup");
	});

	it("uses the healthy fallback when the active row was removed from a retained provider", async () => {
		const backup = { id: "backup", baseUrl: endpointB };
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }, backup], {
			settings: { modelRoles: { default: [`${provider}/${modelId}`, `backup/${modelId}`] } },
		});
		auth?.markSessionCredentialUnavailable(session.credentialSessionId, provider, { kind: "id", value: "123" });
		await reconfigure([{ id: provider, baseUrl: endpointA, models: ["other-model"] }, backup]);

		await session.prompt("hello");

		expect(requests.map(model => model.provider)).toEqual(["backup"]);
		expect(session.model?.provider).toBe("backup");
	});

	it("refuses a listed active row whose API changed even with a healthy fallback in the chain", async () => {
		const { session, requests, reconfigure } = await setup(
			[
				{ id: provider, baseUrl: endpointA },
				{ id: "backup", baseUrl: endpointB },
			],
			{ settings: { modelRoles: { default: [`${provider}/${modelId}`, `backup/${modelId}`] } } },
		);
		await reconfigure([
			{ id: provider, baseUrl: endpointB, api: "openai-responses" },
			{ id: "backup", baseUrl: endpointB },
		]);

		await expect(session.prompt("hello")).rejects.toThrow(unavailableMessage);
		expect(requests).toEqual([]);
	});

	it("refuses a pin-blocked active row instead of letting the chain reselect it", async () => {
		const { session, requests, reconfigure } = await setup(
			[
				{ id: provider, baseUrl: endpointA },
				{ id: "backup", baseUrl: endpointB },
			],
			{ settings: { modelRoles: { default: [`${provider}/${modelId}`, `backup/${modelId}`] } } },
		);
		auth?.markSessionCredentialUnavailable(session.credentialSessionId, provider, { kind: "id", value: "123" });
		await reconfigure([
			{ id: provider, baseUrl: endpointB },
			{ id: "backup", baseUrl: endpointB },
		]);

		await expect(session.prompt("hello")).rejects.toThrow(unavailableMessage);
		expect(requests).toEqual([]);
	});

	it("never sends to backup when an unavailable session pin excludes the credential-required active row", async () => {
		const entries = [
			{ id: provider, baseUrl: endpointA, missingKey: true },
			{ id: "backup", baseUrl: endpointB },
		];
		const { session, registry, requests, reconfigure } = await setup(entries, {
			settings: { modelRoles: { default: [`${provider}/${modelId}`, `backup/${modelId}`] } },
		});
		const scope = session.credentialSessionId;
		registry.authStorage.markSessionCredentialUnavailable(scope, provider, { kind: "id", value: "123" });
		await reconfigure(entries);
		const active = (model: Model) => model.provider === provider && model.id === modelId;
		expect(registry.getAll(scope).some(active)).toBe(true);
		expect(registry.authStorage.hasSessionCredentialUnavailable(provider, scope)).toBe(true);
		const available = registry.getAvailable(scope);
		expect(available.some(active)).toBe(false);
		expect(available.some(model => model.provider === "backup" && model.id === modelId)).toBe(true);
		expect(registry.getCurrentModelRow(provider, modelId, scope, { allowMissingCredential: true })).toBeUndefined();

		await expect(session.prompt("hello")).rejects.toThrow(unavailableMessage);
		expect(requests).toEqual([]);
		expect(session.model?.provider).toBe(provider);
	});

	describe("Copilot account-scoped revalidation", () => {
		routeDiscoveryThroughGlobalFetch();

		it.each([
			false,
			true,
		])("dispatches a switched account's fallback only until its inventory excludes that model (reload=%s)", async reload => {
			const copilot = "github-copilot";
			const { session, registry, requests, modelsPath, root } = await setup([{ id: provider, baseUrl: endpointA }], {
				diskBacked: reload,
			});
			const scope = session.credentialSessionId;
			const accounts = ["first", "second"].map(name => ({
				type: "oauth" as const,
				access: `ghu_${name}_token`,
				refresh: `ghu_${name}_refresh`,
				expires: Date.now() + 3_600_000,
				email: `${name}@example.test`,
			}));
			await registry.authStorage.set(copilot, accounts);
			using _hook = hookFetch(input => {
				const url = input instanceof Request ? input.url : String(input);
				if (url !== "https://api.githubcopilot.com/models") throw new Error(`Unexpected URL: ${url}`);
				return Response.json({ data: [{ id: "gpt-6-luna", supported_endpoints: ["/chat/completions"] }] });
			});
			registry.authStorage.switchSessionCredential(copilot, scope, { kind: "email", value: "first@example.test" });
			await registry.refreshProvider(copilot, "online", scope);
			const astra = () =>
				registry.getAvailable(scope).find(row => row.provider === copilot && row.id === "gpt-6-astra");
			expect(astra()).toBeUndefined();
			registry.authStorage.switchSessionCredential(copilot, scope, { kind: "email", value: "second@example.test" });
			const selected = astra();
			if (!selected) throw new Error("Expected the second account's static fallback");
			await session.setModel(selected);
			if (reload) {
				const configPath = path.join(root, "config.yml");
				const text = `${modelsText([{ id: provider, baseUrl: endpointB }])}  github-copilot:\n    modelOverrides:\n      gpt-6-astra:\n        contextWindow: 120123\n`;
				await Bun.write(modelsPath, text);
				const result = await session.reloadConfiguration(
					{
						revision: 1,
						config: { path: configPath, text: await Bun.file(configPath).text(), identity: "config-1" },
						models: { path: modelsPath, text, identity: "models-1" },
					},
					new AbortController().signal,
				);
				expect(result.applied).toBe(true);
				expect(session.model?.contextWindow).toBe(120123);
				expect(registry.isCatalogModel(session.model!)).toBe(true);
			}
			await session.prompt("allowed before discovery");
			expect(requests.map(row => row.id)).toEqual([selected.id]);

			await registry.refreshProvider(copilot, "online", scope);
			expect(astra()).toBeUndefined();
			await expect(session.prompt("excluded after discovery")).rejects.toMatchObject({
				code: MODEL_UNAVAILABLE_CODE,
			});
			expect(requests).toHaveLength(1);
		});
	});

	it("keeps the sign-in error for an unchanged static row that only lacks a credential", async () => {
		const { session, requests } = await setup([{ id: provider, baseUrl: endpointA, missingKey: true }]);

		await expect(session.prompt("hello")).rejects.toThrow(`No credentials found for ${provider}.`);
		expect(requests).toEqual([]);
	});

	it("refuses while the latest provider-setup commit reload failed", async () => {
		// The bundled row survives a broken models.yml unchanged, so only the failed commit shows
		// that the endpoint the user saved was never applied.
		const { session, registry, modelsPath, requests } = await setup([{ id: provider, baseUrl: endpointA }], {
			initialProvider: "anthropic",
			initialId: "claude-sonnet-4-5",
		});
		auth?.setRuntimeApiKey("anthropic", "test-key");
		const before = session.model;
		await Bun.write(modelsPath, `providers:\n  anthropic:\n    baseUrl: ${endpointB}\n  broken: [\n`);
		await registry.refresh("offline", undefined, Promise.resolve());
		await expect(registry.reserveSavedModelRestore("probe")).rejects.toThrow("could not be reloaded");
		const row = registry.getAll().find(model => model.provider === "anthropic" && model.id === "claude-sonnet-4-5");
		expect(row?.baseUrl).toBe(before?.baseUrl);

		await expect(session.prompt("hello")).rejects.toThrow(
			"Provider configuration changed. Model anthropic/claude-sonnet-4-5 is no longer available with the current configuration. Choose the model again.",
		);
		expect(requests).toEqual([]);
	});

	it("admits again once a successful models.yml hot reload supersedes a failed commit", async () => {
		const { session, registry, modelsPath, requests } = await setup([{ id: provider, baseUrl: endpointA }]);
		await Bun.write(modelsPath, "providers:\n  broken: [\n");
		await registry.refresh("offline", undefined, Promise.resolve());
		await expect(session.prompt("hello")).rejects.toThrow(unavailableMessage);

		const text = modelsText([{ id: provider, baseUrl: endpointB }]);
		const reload = await registry.stageModelsConfigReload({ path: modelsPath, text, identity: "corrected" });
		reload.commit();
		reload.finalize();
		await session.prompt("hello");

		expect(requests.map(model => model.baseUrl)).toEqual([endpointB]);
	});

	it("refuses a /btw turn opened after a completed endpoint change instead of sending to the old endpoint", async () => {
		let previousHits = 0;
		const previous = Bun.serve({
			port: 0,
			fetch: () => {
				previousHits++;
				return new Response("unexpected", { status: 500 });
			},
		});
		try {
			const previousEndpoint = `http://127.0.0.1:${previous.port}/v1`;
			const { session, reconfigure } = await setup([{ id: provider, baseUrl: previousEndpoint }]);
			await reconfigure([{ id: provider, baseUrl: endpointB }]);
			const scope = session.createBtwConversationScope("Answer the side question.");

			await expect(session.runEphemeralTurn({ purpose: "btw", turn: { question: "side?", scope } })).rejects.toThrow(
				unavailableMessage,
			);
			expect(previousHits).toBe(0);
		} finally {
			previous.stop(true);
		}
	});

	it("refuses a new ephemeral turn whose captured row a completed change superseded, without rebinding", async () => {
		let previousHits = 0;
		const previous = Bun.serve({
			port: 0,
			fetch: () => {
				previousHits++;
				return new Response("unexpected", { status: 500 });
			},
		});
		try {
			const previousEndpoint = `http://127.0.0.1:${previous.port}/v1`;
			const { session, initial, reconfigure } = await setup([{ id: provider, baseUrl: previousEndpoint }]);
			await reconfigure([{ id: provider, baseUrl: endpointB }]);

			await expect(session.runEphemeralTurn({ promptText: "side?", ircRosterClaim: null })).rejects.toThrow(
				unavailableMessage,
			);
			expect(previousHits).toBe(0);
			expect(session.model).toBe(initial);
		} finally {
			previous.stop(true);
		}
	});

	/** Dispatches `sdkId` against `surface` and checks it publishes the typed, endpoint-free refusal. */
	async function expectControlRefusal(
		sdkId: string,
		surface: Partial<ControlSurface>,
		input: Record<string, string>,
		message = unavailableMessage,
	) {
		const row = OPERATIONS.find(operation => operation.sdkId === sdkId);
		if (!row) throw new Error(`Expected a ${sdkId} operation row`);

		const response = await dispatchControl(surface as ControlSurface, row, {
			id: "req-model-unavailable",
			operation: sdkId,
			input,
		});

		expect(response).toMatchObject({ ok: false, error: { code: "model_unavailable", message } });
		expect(JSON.stringify(response)).not.toContain(endpointA);
		expect(JSON.stringify(response)).not.toContain(endpointB);
	}

	it("publishes the refusal through the SDK turn.prompt control reply", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		await expectControlRefusal(
			"turn.prompt",
			{
				prompt: async (text: string) => {
					await session.prompt(text);
					return { accepted: true };
				},
			},
			{ text: "hello" },
		);
		expect(requests).toEqual([]);
	});

	it("publishes a model-backed compaction's refusal through the SDK compaction.run control reply", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }], {
			settings: { "compaction.keepRecentTokens": 1 },
		});
		for (const text of ["hello", "again"]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		await expectControlRefusal(
			"compaction.run",
			{
				runCompaction: async () => {
					await session.compact();
					return { started: true };
				},
			},
			{},
			MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
		);
		expect(requests).toHaveLength(2);
	});

	it("publishes a skill invocation's refusal through the SDK skill.invoke control reply", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }], {
			skills: [
				{
					name: "fixture-skill",
					description: "Fixture skill",
					filePath: "/tmp/fixture-skill/SKILL.md",
					baseDir: "/tmp/fixture-skill",
					source: "test",
					content: "Fixture skill body",
				},
			],
		});
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		await expectControlRefusal(
			"skill.invoke",
			{
				invokeSkill: async (name: string, args: unknown) => {
					await session.invokeSkill(name, typeof args === "string" ? args : "");
					return { accepted: true };
				},
			},
			{ name: "fixture-skill" },
		);
		expect(requests).toEqual([]);
	});

	it("publishes a /btw refusal through the SDK btw.ask control reply", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await reconfigure([{ id: provider, baseUrl: endpointB }]);

		await expectControlRefusal(
			"btw.ask",
			{
				askBtw: createBtwAskHandler(async (question, contextExchanges, signal) => {
					const scope = session.createBtwConversationScope("Answer the side question.");
					try {
						const { replyText } = await session.runEphemeralTurn({
							purpose: "btw",
							turn: { question, scope },
							contextExchanges,
							signal,
						});
						return replyText;
					} finally {
						session.releaseBtwConversationScope(scope);
					}
				}),
			},
			{ question: "side?" },
			MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
		);
		expect(requests).toEqual([]);
	});

	/**
	 * A session whose next prompt answers with a tool call that removes its model row and crosses the
	 * compaction threshold: the loop stops for a maintenance checkpoint (a prune, no summary request),
	 * and the resume of its still-open run is refused at admission.
	 */
	async function refusedMaintenanceResume(
		options: Pick<SetupOptions, "extensionRunner" | "extensions" | "busHost"> & { thresholdTokens?: number } = {},
	) {
		const { thresholdTokens = 100_000, ...setupOptions } = options;
		const threshold = thresholdTokens;
		let onTool: () => Promise<void> = async () => {};
		const reconfigureTool: AgentTool = {
			name: "reconfigure",
			label: "Reconfigure",
			description: "Changes the provider configuration mid-run",
			parameters: z.object({}),
			execute: async () => {
				await onTool();
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const { session, root, requests, reconfigure } = await setup(
			[{ id: provider, baseUrl: endpointA, contextWindow: 200_000 }],
			{
				tools: [reconfigureTool],
				// The tool-call turn crosses the threshold, so the loop stops for maintenance before its next request.
				responses: [
					{
						content: [{ type: "toolCall", name: "reconfigure", arguments: {} }],
						usage: { input: threshold + 1, totalTokens: threshold + 1 },
					},
					{ content: ["after maintenance"] },
				],
				settings: {
					"compaction.enabled": true,
					"compaction.strategy": "context-full",
					"compaction.thresholdTokens": threshold,
					"compaction.keepRecentTokens": 10,
					"contextPromotion.enabled": false,
					// The refusal is terminal: auto-retry must not resubmit it.
					"retry.enabled": true,
				},
				...setupOptions,
			},
		);
		onTool = () => reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);
		// Old tool outputs that a prune can drop, so maintenance commits without a summary request.
		for (const message of [
			{ role: "user", content: "old request", timestamp: Date.now() },
			...Array.from({ length: 3 }, (_, index) => ({
				role: "toolResult",
				toolCallId: `old-prunable-${index}`,
				toolName: "bash",
				content: [{ type: "text", text: "x".repeat(120_000) }],
				timestamp: Date.now(),
			})),
		])
			session.agent.emitExternalEvent({ type: "message_end", message: message as never });
		await session.awaitSessionSettlement();
		session.agent.emitExternalEvent({
			type: "message_end",
			message: { role: "user", content: "recent request", timestamp: Date.now() } as never,
		});
		await session.awaitSessionSettlement();
		const checkpoints: string[] = [];
		session.agent.subscribe(event => {
			if (event.type === "agent_end" && event.stopReason === "maintenance")
				checkpoints.push(String(event.maintenanceOutcome));
		});
		return { session, root, requests, checkpoints };
	}

	it("ends a maintenance resume's run with one failure terminal when admission refuses its model", async () => {
		const { session, requests, checkpoints } = await refusedMaintenanceResume();
		const agentEnds: Extract<AgentSessionEvent, { type: "agent_end" }>[] = [];
		const retries: AgentSessionEvent[] = [];
		const terminal = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retries.push(event);
			if (event.type !== "agent_end") return;
			agentEnds.push(event);
			terminal.resolve();
		});

		await session.prompt("go", { skipCompactionCheck: true });
		await withTimeout(terminal.promise, 5_000, "refused maintenance resume terminal");
		await session.waitForIdle();

		expect(checkpoints).toEqual(["pruned"]);
		expect(requests).toHaveLength(1);
		expect(agentEnds).toHaveLength(1);
		expect(retries).toEqual([]);
		const failure = agentEnds[0]?.messages.at(-1);
		expect(failure).toMatchObject({ role: "assistant", stopReason: "error", errorMessage: unavailableMessage });
		expect(session.agent.currentManagedLogicalRunId).toBeUndefined();
		expect(session.isStreaming).toBe(false);
	});

	/**
	 * The real SDK runtime extension, observing the session's lifecycle exactly as the extension runner
	 * delivers it. `turnResult` submits one `turn.prompt` and returns its settled `turn.result` and the
	 * broadcast frames.
	 */
	function sdkHost() {
		const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		let ctx: ExtensionContext | undefined;
		const extensionRunner = {
			hasHandlers: (type: string) => handlers.has(type),
			hasToolResultMediation: () => false,
			emitBeforeAgentStart: async () => undefined,
			emit: async (event: ExtensionEvent) => handlers.get(event.type)?.(event, ctx as ExtensionContext),
		} as never;
		const turnResult = async (session: AgentSession) => {
			const responses = new Map<string, ControlResponse>();
			const broadcasts: Record<string, unknown>[] = [];
			let receive: ((connectionId: string, frame: SdkFrame) => void) | undefined;
			const api = {
				on: (event: string, handler: (event: unknown, context: ExtensionContext) => unknown) => {
					handlers.set(event, handler);
				},
				// Delivered like the direct case, with its preflight and run-capability options, so a seeded
				// history reaches the run's maintenance checkpoint instead of a pre-prompt compaction.
				sendUserMessage: async (content: string, options: Parameters<AgentSession["prompt"]>[1]) =>
					session.prompt(content, { ...options, skipCompactionCheck: true }),
			} as unknown as ExtensionAPI;
			createSdkSessionRuntimeExtension(api, {
				agentDir: tempDir ?? "",
				settings: session.settings,
				ensureBrokerImpl: async () => testBrokerDiscovery,
				createTransport: async ({ sessionId, stateRoot, token }) => ({
					sessionId,
					stateRoot,
					token,
					onFrame: handler => {
						receive = handler;
						return () => {
							receive = undefined;
						};
					},
					sendFrame: (_connectionId, frame) => {
						const response = frame as ControlResponse & { id?: unknown };
						if (typeof response.id === "string") responses.set(response.id, response);
						return "written" as const;
					},
					broadcastFrame: frame => {
						broadcasts.push(frame as unknown as Record<string, unknown>);
					},
					start: async () => ({ url: "ws://127.0.0.1:1" }),
					stop: async () => {},
				}),
			});
			ctx = {
				cwd: tempDir,
				sessionManager: session.sessionManager,
				isIdle: () => !session.isStreaming,
				abort: () => session.abort(),
				sdkBindings: () => [],
				onSessionEvent: (listener: (event: AgentSessionEvent) => void) => session.subscribe(listener),
			} as unknown as ExtensionContext;
			let nextId = 0;
			const request = async (frame: Record<string, unknown>): Promise<ControlResponse> => {
				const id = `req-${nextId++}`;
				receive?.("client", { ...frame, id } as unknown as SdkFrame);
				for (let waited = 0; !responses.has(id); waited += 5) {
					if (waited > 5_000) throw new Error(`Timed out waiting for response ${id}`);
					await Bun.sleep(5);
				}
				return responses.get(id) as ControlResponse;
			};
			try {
				await handlers.get("session_start")?.({}, ctx);
				const accepted = await request({
					type: "control_request",
					operation: "turn.prompt",
					input: { text: "go" },
				});
				expect(accepted).toMatchObject({ ok: true });
				const ids = { commandId: accepted.result?.commandId, turnId: accepted.result?.turnId };
				let result: Record<string, unknown> | undefined;
				for (let waited = 0; result?.status !== "failed" && result?.status !== "terminal_ok"; waited += 10) {
					if (waited > 5_000) throw new Error(`SDK prompt did not settle: ${JSON.stringify(result)}`);
					await Bun.sleep(10);
					result = (
						await request({ type: "query_request", query: "turn.result", input: { kind: "prompt", ...ids } })
					).result;
				}
				await session.waitForIdle();
				const lifecycle = broadcasts.filter(frame => frame.kind === "agent_failed" || frame.kind === "agent_end");
				return { result, broadcasts, lifecycle };
			} finally {
				await handlers.get("session_shutdown")?.({}, ctx);
			}
		};
		return { extensionRunner, turnResult };
	}

	it("publishes a refused maintenance resume as model_unavailable with its recovery through the SDK turn result", async () => {
		const host = sdkHost();
		const { session, requests } = await refusedMaintenanceResume({ extensionRunner: host.extensionRunner });
		const { result, broadcasts, lifecycle } = await host.turnResult(session);

		expect(requests).toHaveLength(1);
		// The local refusal is published as itself, with its recovery, never as a provider rejection.
		expect(result).toMatchObject({
			status: "failed",
			error: { code: "model_unavailable", message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE },
			outcome: {
				kind: "failed",
				code: "prompt_failed",
				message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
				provenance: "agent_failed",
				category: "agent_runtime",
				providerCode: "model_unavailable",
			},
		});
		expect(new Set(lifecycle.map(frame => frame.kind))).toEqual(new Set(["agent_failed", "agent_end"]));
		for (const frame of lifecycle)
			expect(frame).toMatchObject({
				payload:
					frame.kind === "agent_failed"
						? { error: { code: "model_unavailable", message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE } }
						: {
								outcome: {
									providerCode: "model_unavailable",
									category: "agent_runtime",
									message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
								},
							},
			});
		expect(JSON.stringify([result, broadcasts])).not.toContain("provider_rejected");
		expect(JSON.stringify(result)).not.toContain(endpointB);
	});

	/** A provider failure that reports the reserved `model_unavailable` spelling is still a provider failure. */
	function expectProviderFailure(
		published: Awaited<ReturnType<ReturnType<typeof sdkHost>["turnResult"]>>,
		code: string,
	) {
		const { result, broadcasts, lifecycle } = published;
		expect(result).toMatchObject({
			status: "failed",
			error: { code },
			outcome: { kind: "failed", code: "prompt_failed", category: "provider_rejected", providerCode: code },
		});
		expect(new Set(lifecycle.map(frame => frame.kind))).toEqual(new Set(["agent_failed", "agent_end"]));
		for (const frame of lifecycle)
			expect(frame).toMatchObject({
				payload:
					frame.kind === "agent_failed"
						? { error: { code } }
						: { outcome: { category: "provider_rejected", providerCode: code } },
			});
		const wire = JSON.stringify([result, broadcasts]);
		expect(wire).not.toContain("Choose the model again");
		expect(wire).not.toContain("agent_runtime");
		expect(wire).not.toContain(MODEL_UNAVAILABLE_CODE);
	}

	it("publishes an HTTP 404 whose body says model_unavailable as a provider rejection, not the local refusal", async () => {
		let hits = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => {
				hits++;
				return Response.json(
					{
						error: {
							message: "The model is unavailable.",
							type: "invalid_request_error",
							code: MODEL_UNAVAILABLE_CODE,
						},
					},
					{ status: 404 },
				);
			},
		});
		try {
			const host = sdkHost();
			const { session, requests } = await setup([{ id: provider, baseUrl: `http://127.0.0.1:${server.port}/v1` }], {
				extensionRunner: host.extensionRunner,
				stream: (
					model,
					_request,
					context,
					streamOptions, // The row needs no key (`auth: none`); the OpenAI client still requires one.
				) => streamSimple(model, context, { ...streamOptions, apiKey: "fixture-only-key" }),
			});
			const published = await host.turnResult(session);

			expect(requests).toHaveLength(1);
			expect(hits).toBeGreaterThan(0);
			const failure = session.agent.state.messages.at(-1) as AssistantMessage | undefined;
			expect(failure).toMatchObject({ stopReason: "error", errorStatus: 404 });
			expect(failure?.transportFailure?.providerCode).toBe(MODEL_UNAVAILABLE_CODE);
			expectProviderFailure(published, "provider_rejected");
		} finally {
			server.stop(true);
		}
	});

	it("publishes a statusless stream error whose own errorCode is model_unavailable as a provider failure", async () => {
		const host = sdkHost();
		const { session, requests } = await setup([{ id: provider, baseUrl: endpointA }], {
			extensionRunner: host.extensionRunner,
			stream: model => {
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
						errorMessage: unavailableMessage,
						errorCode: MODEL_UNAVAILABLE_CODE,
						timestamp: Date.now(),
					};
					stream.push({ type: "start", partial: message });
					stream.push({ type: "error", reason: "error", error: message });
				});
				return stream;
			},
		});
		const published = await host.turnResult(session);

		expect(requests).toHaveLength(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			stopReason: "error",
			errorCode: MODEL_UNAVAILABLE_CODE,
		});
		expectProviderFailure(published, "provider_rejected");
	});

	type BusTerminal = {
		type?: string;
		error?: { code?: string; message?: string };
		outcome?: {
			kind?: string;
			code?: string;
			message?: string;
			provenance?: string;
			category?: string;
			providerCode?: string;
		};
	};

	async function connectBusHost(activeSession: AgentSession, root: string) {
		const endpointFile = path.join(
			root,
			".gjc",
			"state",
			"sdk",
			`${activeSession.sessionManager.getSessionId()}.json`,
		);
		let endpoint: { url: string; token: string } | undefined;
		await waitFor(async () => {
			try {
				const parsed = JSON.parse(await fs.readFile(endpointFile, "utf8")) as { url?: unknown; token?: unknown };
				if (typeof parsed.url !== "string" || typeof parsed.token !== "string") return false;
				endpoint = { url: parsed.url, token: parsed.token };
				return true;
			} catch {
				return false;
			}
		}, "bus endpoint");
		const client = await SdkClient.connect(endpoint!.url, endpoint!.token);
		const frames: Record<string, unknown>[] = [];
		client.onFrame(frame => frames.push(frame));
		return { client, frames };
	}

	const findBusTerminal = (frames: readonly Record<string, unknown>[], commandId: string, turnId: string) =>
		frames.find(
			frame =>
				(frame.type === "agent_failed" || frame.type === "agent_end") &&
				frame.commandId === commandId &&
				frame.turnId === turnId &&
				typeof frame.outcome === "object" &&
				frame.outcome !== null,
		) as BusTerminal | undefined;

	async function waitForBusTerminal(
		frames: readonly Record<string, unknown>[],
		commandId: string,
		turnId: string,
		label: string,
	): Promise<BusTerminal> {
		await waitFor(() => findBusTerminal(frames, commandId, turnId) !== undefined, label);
		return findBusTerminal(frames, commandId, turnId)!;
	}

	function acceptedCorrelation(response: unknown): { commandId: string; turnId: string } {
		const result = (response as { result?: { commandId?: unknown; turnId?: unknown } }).result;
		expect(typeof result?.commandId).toBe("string");
		expect(typeof result?.turnId).toBe("string");
		return { commandId: String(result!.commandId), turnId: String(result!.turnId) };
	}

	it("publishes the bus host's agent_end model refusal with model_unavailable recovery", async () => {
		const { session, root, requests, checkpoints } = await refusedMaintenanceResume({
			busHost: true,
			thresholdTokens: 150_000,
		});
		const { client, frames } = await connectBusHost(session, root);
		try {
			const accepted = await client.control("turn.prompt", { text: "go" });
			expect(accepted).toMatchObject({ ok: true });
			const { commandId, turnId } = acceptedCorrelation(accepted);
			const terminal = await waitForBusTerminal(frames, commandId, turnId, "bus agent_end refusal");
			expect(terminal).toMatchObject({
				type: "agent_failed",
				error: { code: MODEL_UNAVAILABLE_CODE, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE },
				outcome: {
					kind: "failed",
					code: "prompt_failed",
					message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
					provenance: "agent_failed",
					category: "agent_runtime",
					providerCode: MODEL_UNAVAILABLE_CODE,
				},
			});
			const result = await client.query("turn.result", { kind: "prompt", commandId, turnId });
			expect(result).toMatchObject({
				ok: true,
				result: {
					status: "failed",
					error: { code: MODEL_UNAVAILABLE_CODE, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE },
					outcome: {
						kind: "failed",
						code: "prompt_failed",
						message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
						provenance: "agent_failed",
						category: "agent_runtime",
						providerCode: MODEL_UNAVAILABLE_CODE,
					},
				},
			});
			expect(requests).toHaveLength(1);
			expect(checkpoints).toEqual(["pruned"]);
			const wire = JSON.stringify([terminal, result]);
			expect(wire).not.toContain("agent_error");
			expect(wire).not.toContain(endpointB);
		} finally {
			await client.close();
		}
	}, 30_000);

	for (const [label, metadata, expected] of [
		[
			"direct",
			{ errorCode: MODEL_UNAVAILABLE_CODE },
			{ category: "provider_rejected", providerCode: "provider_rejected" },
		],
		[
			"direct with transport classifier",
			{
				errorCode: MODEL_UNAVAILABLE_CODE,
				transportFailure: { kind: "transport", status: 404, providerCode: "invalid_request_error" },
			},
			{ category: "provider_rejected", providerCode: "provider_rejected" },
		],
		[
			"transport with direct classifier",
			{
				errorCode: "invalid_request_error",
				transportFailure: { kind: "transport", status: 404, providerCode: MODEL_UNAVAILABLE_CODE },
			},
			{ category: "provider_rejected", providerCode: "provider_rejected" },
		],
		[
			"model_unavailable direct with server_is_overloaded transport",
			{
				errorCode: MODEL_UNAVAILABLE_CODE,
				transportFailure: { kind: "transport", providerCode: "server_is_overloaded" },
			},
			{ category: "provider_transport", providerCode: "server_is_overloaded" },
		],
		[
			"server_is_overloaded direct with model_unavailable transport",
			{
				errorCode: "server_is_overloaded",
				transportFailure: { kind: "transport", providerCode: MODEL_UNAVAILABLE_CODE },
			},
			{ category: "provider_transport", providerCode: "server_is_overloaded" },
		],
	] as const) {
		it(`keeps a provider error that reports model_unavailable non-local on the bus host's agent_end (${label})`, async () => {
			const { session, root } = await setup([{ id: provider, baseUrl: endpointA }], {
				busHost: true,
				stream: model => {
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
							errorMessage: unavailableMessage,
							...metadata,
							timestamp: Date.now(),
						};
						stream.push({ type: "start", partial: message });
						stream.push({ type: "error", reason: "error", error: message });
					});
					return stream;
				},
			});
			const { client, frames } = await connectBusHost(session, root);
			try {
				const accepted = await client.control("turn.prompt", { text: "go" });
				expect(accepted).toMatchObject({ ok: true });
				const { commandId, turnId } = acceptedCorrelation(accepted);
				const terminal = await waitForBusTerminal(frames, commandId, turnId, "bus provider failure");
				const rejection = {
					error: { code: "provider_rejected" },
					outcome: { kind: "failed", category: expected.category, providerCode: expected.providerCode },
				};
				expect(terminal).toMatchObject(rejection);
				const result = await client.query("turn.result", { kind: "prompt", commandId, turnId });
				expect(result).toMatchObject({ ok: true, result: { status: "failed", ...rejection } });
				const wire = JSON.stringify([terminal, result]);
				expect(wire).not.toContain(MODEL_UNAVAILABLE_CODE);
				expect(wire).not.toContain(MODEL_UNAVAILABLE_RECOVERY_MESSAGE);
				expect(wire).not.toContain("Choose the model again");
			} finally {
				await client.close();
			}
		}, 30_000);
	}

	it("publishes a refused queued follow-up with model_unavailable recovery through the bus host", async () => {
		const { session, root, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }], {
			busHost: true,
		});
		await session.prompt("hello");
		await session.waitForIdle();
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);
		const { client, frames } = await connectBusHost(session, root);
		try {
			const accepted = await client.control("turn.follow_up", { text: "later" });
			expect(accepted).toMatchObject({ ok: true });
			const { commandId, turnId } = acceptedCorrelation(accepted);
			const terminal = await waitForBusTerminal(frames, commandId, turnId, "bus queued refusal");
			expect(terminal).toMatchObject({
				type: "agent_failed",
				error: { code: MODEL_UNAVAILABLE_CODE, message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE },
				outcome: {
					kind: "failed",
					code: "prompt_failed",
					message: MODEL_UNAVAILABLE_RECOVERY_MESSAGE,
					provenance: "agent_failed",
					category: "agent_runtime",
					providerCode: MODEL_UNAVAILABLE_CODE,
				},
			});
			expect(requests).toHaveLength(1);
			const wire = JSON.stringify([terminal, accepted]);
			expect(wire).not.toContain("agent_error");
			expect(wire).not.toContain(endpointB);
			await session.waitForIdle();
		} finally {
			await client.close();
		}
	}, 30_000);

	it("keeps a provider-supplied model_unavailable queued rejection non-local on the bus host", async () => {
		const { session, root } = await setup([{ id: provider, baseUrl: endpointA }], { busHost: true });
		const originalSendUserMessage = session.sendUserMessage;
		const sendOriginal = originalSendUserMessage.bind(session);
		const patchedSendUserMessage = (async (
			content: Parameters<AgentSession["sendUserMessage"]>[0],
			options?: Parameters<AgentSession["sendUserMessage"]>[1],
		): Promise<void> => {
			if (options?.deliverAs === "followUp") {
				await options.onPreflightAcceptCommit?.();
				throw Object.assign(new Error("Provider rejected the request."), { code: MODEL_UNAVAILABLE_CODE });
			}
			return await sendOriginal(content, options);
		}) as AgentSession["sendUserMessage"];
		session.sendUserMessage = patchedSendUserMessage;
		const { client, frames } = await connectBusHost(session, root);
		try {
			const accepted = await client.control("turn.follow_up", { text: "later" });
			expect(accepted).toMatchObject({ ok: true });
			const { commandId, turnId } = acceptedCorrelation(accepted);
			const terminal = await waitForBusTerminal(frames, commandId, turnId, "bus provider queued failure");
			expect(terminal).toMatchObject({
				type: "agent_failed",
				error: { code: "provider_rejected", message: "Prompt submission failed." },
				outcome: {
					kind: "failed",
					code: "prompt_failed",
					message: "Prompt submission failed.",
					provenance: "agent_failed",
					category: "provider_rejected",
					providerCode: "provider_rejected",
				},
			});
			const wire = JSON.stringify([terminal, accepted]);
			expect(wire).not.toContain(MODEL_UNAVAILABLE_CODE);
			expect(wire).not.toContain(MODEL_UNAVAILABLE_RECOVERY_MESSAGE);
			expect(wire).not.toContain("Choose the model again");
		} finally {
			await client.close();
			session.sendUserMessage = originalSendUserMessage;
		}
	}, 30_000);

	it("falls back from a statusless retry-eligible provider model_unavailable error to the healthy backup", async () => {
		const primary = `${provider}/${modelId}`;
		const backup = `backup/${modelId}`;
		const { session, requests } = await setup(
			[
				{ id: provider, baseUrl: endpointA },
				{ id: "backup", baseUrl: endpointB },
			],
			{
				settings: {
					modelRoles: { default: [primary, backup] },
					"fallback.maxAttempts": 1,
				},
				stream: model => {
					if (model.provider !== provider) return undefined;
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
							errorMessage: "Provider returned error: overloaded",
							errorCode: MODEL_UNAVAILABLE_CODE,
							timestamp: Date.now(),
						};
						stream.push({ type: "start", partial: message });
						stream.push({ type: "error", reason: "error", error: message });
					});
					return stream;
				},
			},
		);
		const switches: Extract<AgentSessionEvent, { type: "model_fallback_switched" }>[] = [];
		const retries: Extract<AgentSessionEvent, { type: "auto_retry_start" }>[] = [];
		session.subscribe(event => {
			if (event.type === "model_fallback_switched") switches.push(event);
			if (event.type === "auto_retry_start") retries.push(event);
		});

		await session.prompt("hello");
		await session.waitForIdle();

		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual([primary, backup]);
		expect(switches).toEqual([
			expect.objectContaining({
				from: primary,
				to: backup,
				reason: "server",
				role: "default",
				scope: "session",
				activeIndex: 1,
				chainLength: 2,
				attemptsUsed: 1,
			}),
		]);
		expect(retries).toEqual([expect.objectContaining({ maxAttempts: 1, unbounded: false })]);
		expect(session.model).toMatchObject({ provider: "backup", id: modelId });
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
		});
	});

	it.each([
		"credential lookup",
		"transport handoff",
	] as const)("keeps a refusal at %s off the managed fallback budget before an idle continuation", async stage => {
		const primary = `${provider}/${modelId}`;
		const backup = `backup/${modelId}`;
		const backupEndpoint = "http://127.0.0.1:18003/v1";
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, registry, modelsPath, requests } = await setup(
			[
				{ id: provider, baseUrl: endpointA },
				{ id: "backup", baseUrl: backupEndpoint },
			],
			{
				settings: {
					modelRoles: { default: [primary, backup] },
					"fallback.maxAttempts": 2,
					"retry.baseDelayMs": 1,
					"retry.maxDelayMs": 1,
				},
				stream: model => {
					if (model.provider !== provider) return undefined;
					return providerServiceUnavailableStream(model);
				},
			},
		);
		session.setConfiguredModelChain("default", [primary, backup], "model_selection");
		const nextEndpoint = stage === "transport handoff" ? endpointA : endpointB;
		let tokenIssued = false;
		let sends = 0;
		using _fetch = hookFetch(() => {
			sends++;
			return providerSse(modelId, "unexpected", 1);
		});
		if (stage === "transport handoff") {
			const original = session.agent.streamFn;
			session.agent.streamFn = async (model, context, options) => {
				session.agent.streamFn = original;
				tokenIssued = options?.fallbackAttempt !== undefined;
				const guard = createProviderSendFreshness(registry, model, session.credentialSessionId);
				started.resolve();
				await release.promise;
				return streamSimple(model, context, { ...options, apiKey: "fixture-only-key", onProviderDispatch: guard });
			};
		} else {
			session.agent.getApiKey = async () => {
				started.resolve();
				await release.promise;
				return undefined;
			};
		}
		const first = session.prompt("first turn");
		try {
			await withTimeout(started.promise, 5_000, stage);
			await Bun.write(
				modelsPath,
				modelsText([
					{ id: provider, baseUrl: nextEndpoint },
					{ id: "backup", baseUrl: backupEndpoint },
				]),
			);
			const saved = registry.refresh("offline", undefined, Promise.resolve());
			if (stage === "transport handoff") release.resolve();
			await withTimeout(saved, 5_000, "catalog commit");
		} finally {
			release.resolve();
		}
		await first;
		await session.waitForIdle();

		expect(tokenIssued).toBe(stage === "transport handoff");
		expect(sends).toBe(0);
		expect(requests).toEqual([]);
		expect(session.model?.baseUrl).toBe(endpointA);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorCode: MODEL_UNAVAILABLE_CODE,
		});

		const switches: Extract<AgentSessionEvent, { type: "model_fallback_switched" }>[] = [];
		session.subscribe(event => {
			if (event.type === "model_fallback_switched") switches.push(event);
		});
		// Idle yield delivery revalidates the active model and continues with managed fallback
		// without a new-user-turn budget reset.
		session.yieldQueue.register<string>("idle-probe", {
			build: entries => ({ role: "user", content: entries.join("\n"), timestamp: Date.now() }),
		});
		session.yieldQueue.enqueue("idle-probe", "idle continuation");
		await session.waitForIdle();

		expect(requests.map(model => `${model.provider}/${model.id}@${model.baseUrl}`)).toEqual([
			`${primary}@${nextEndpoint}`,
			`${primary}@${nextEndpoint}`,
			`${backup}@${backupEndpoint}`,
		]);
		expect(switches).toEqual([
			expect.objectContaining({
				from: primary,
				to: backup,
				reason: "server",
				attemptsUsed: 2,
			}),
		]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ type: "text", text: "ok" }],
		});
	});

	it("ends a managed overflow's run with one failure terminal when admission refuses its synthetic successor", async () => {
		let onCompact: () => Promise<void> = async () => {};
		const hook: ExtensionFactory = api => {
			api.on("session_before_compact", async event => {
				await onCompact();
				return {
					compaction: {
						summary: "hook summary",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				};
			});
		};
		const models = [modelId, "backup-model"];
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA, models }], {
			extensions: [hook],
			// The third request, the first of the ephemeral-input turn, overflows the context window.
			stream: (model, request) => (request === 3 ? contextOverflowStream(model) : undefined),
			settings: {
				"compaction.enabled": true,
				"compaction.autoContinue": true,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
				"todo.reminders": false,
				// The refusal is terminal: auto-retry must not resubmit it.
				"retry.enabled": true,
			},
		});
		// A multi-model default chain makes the overflow a managed maintenance outcome that keeps its run open.
		session.setConfiguredModelChain(
			"default",
			models.map(id => `${provider}/${id}`),
			"test",
		);
		for (const text of ["hello", "again"]) {
			await session.prompt(text);
			await session.waitForIdle();
		}
		onCompact = () => reconfigure([{ id: provider, baseUrl: endpointA, models: ["backup-model"] }]);
		const agentEnds: Extract<AgentSessionEvent, { type: "agent_end" }>[] = [];
		const retries: AgentSessionEvent[] = [];
		const switches: AgentSessionEvent[] = [];
		const terminal = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retries.push(event);
			if (event.type === "model_fallback_switched") switches.push(event);
			if (event.type !== "agent_end") return;
			agentEnds.push(event);
			terminal.resolve();
		});

		// Request-scoped input is never durable, so the compaction rebuild leaves the answered turn's
		// assistant as the tail: recovery takes the synthetic auto-continue prompt, not a plain resume.
		const prompting = session.promptCustomMessage(
			{ customType: "volatile-project-context", content: "workspace tree", display: false },
			{ skipCompactionCheck: true },
		);
		void prompting.catch(() => undefined);
		await withTimeout(terminal.promise, 5_000, "refused overflow successor terminal");
		await session.waitForIdle();

		expect(session.sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
		expect(requests).toHaveLength(3);
		expect(agentEnds).toHaveLength(1);
		expect(retries).toEqual([]);
		expect(switches).toEqual([]);
		expect(agentEnds[0]?.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorCode: "model_unavailable",
			errorMessage: unavailableMessage,
		});
		expect(session.agent.currentManagedLogicalRunId).toBeUndefined();
		expect(session.isStreaming).toBe(false);
	});

	it("hands off an accepted queued follow-up when an overflow retry's model becomes unavailable", () =>
		refuseOverflowFollowUp(false));

	it("keeps one managed overflow terminal when a queued-only continuation is refused", () =>
		refuseOverflowFollowUp(true));

	async function refuseOverflowFollowUp(queuedOnly: boolean) {
		let onCompact: () => Promise<void> = async () => {};
		const hook: ExtensionFactory = api => {
			api.on("session_before_compact", async event => {
				await onCompact();
				return {
					compaction: {
						summary: "hook summary",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				};
			});
		};
		const models = [modelId, "backup-model"];
		const overflowStarted = Promise.withResolvers<void>();
		const releaseOverflow = Promise.withResolvers<void>();
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA, models }], {
			extensions: queuedOnly ? [] : [hook],
			stream: (model, request) => {
				if (request !== 2) return undefined;
				overflowStarted.resolve();
				const stream = new AssistantMessageEventStream();
				void releaseOverflow.promise.then(() => {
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
							errorMessage: "",
							errorStatus: 400,
							timestamp: Date.now(),
							transportFailure: { kind: "transport", status: 400, openaiErrorCode: "context_length_exceeded" },
						};
						stream.push({ type: "start", partial: message });
						stream.push({ type: "error", reason: "error", error: message });
					});
				});
				return stream;
			},
			settings: {
				"compaction.enabled": true,
				"compaction.autoContinue": true,
				"compaction.keepRecentTokens": queuedOnly ? 100_000 : 1,
				"contextPromotion.enabled": false,
				"todo.reminders": false,
				"retry.enabled": true,
			},
		});
		session.setConfiguredModelChain(
			"default",
			models.map(id => `${provider}/${id}`),
			"test",
		);
		await session.prompt("hello");
		await session.waitForIdle();
		onCompact = () => reconfigure([{ id: provider, baseUrl: endpointA, models: ["backup-model"] }]);

		const ends: Extract<AgentSessionEvent, { type: "agent_end" }>[] = [];
		using queued = vi.spyOn(session.agent, "continueQueuedMessages");
		session.subscribe(event => {
			if (event.type === "agent_end") ends.push(event);
		});
		const prompting = session.prompt("overflow");
		void prompting.catch(() => undefined);
		await withTimeout(overflowStarted.promise, 5_000, "overflow stream start");
		const submission = await session.submitUserMessage("later", { deliverAs: "followUp", trackSubmission: true });
		try {
			if (queuedOnly) await onCompact();
		} finally {
			releaseOverflow.resolve();
		}

		await expect(
			withTimeout(submission.terminal, 5_000, "refused follow-up terminal after overflow"),
		).resolves.toMatchObject({ submissionId: submission.submissionId, disposition: "removed", reason: "refused" });
		await session.waitForIdle();
		if (queuedOnly) {
			expect(queued).toHaveBeenCalledTimes(1);
			expect(ends).toHaveLength(1);
			// No-op compaction already closed the managed owner before scheduling the queue drain.
			expect(ends[0]?.messages.at(-1)).toMatchObject({
				stopReason: "error",
				transportFailure: { openaiErrorCode: "context_length_exceeded" },
			});
			expect(session.agent.currentManagedLogicalRunId).toBeUndefined();
		}
		expect(requests).toHaveLength(2);
		expect(session.agent.snapshotQueues()).toEqual({ steering: [], followUp: [] });
		expect(session.getQueuedMessageEntries()).toEqual([]);
	}

	it("settles an accepted queued follow-up as refused when its continuation's model is unavailable", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await session.prompt("hello");
		await session.waitForIdle();
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		const submission = await session.submitUserMessage("later", { deliverAs: "followUp", trackSubmission: true });

		await expect(withTimeout(submission.terminal, 5_000, "refused follow-up terminal")).resolves.toMatchObject({
			submissionId: submission.submissionId,
			disposition: "removed",
			reason: "refused",
		});
		await session.waitForIdle();
		expect(requests).toHaveLength(1);
		expect(session.agent.snapshotQueues()).toEqual({ steering: [], followUp: [] });
		expect(session.getQueuedMessageEntries()).toEqual([]);
	});

	it("refuses each queued and deferred follow-up batch once when their continuations' model is unavailable", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await session.prompt("hello");
		await session.waitForIdle();
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		const submissions = [
			await session.submitUserMessage("first", {
				deliverAs: "followUp",
				queuePolicy: "sequential",
				trackSubmission: true,
			}),
			await session.submitUserMessage("second", {
				deliverAs: "followUp",
				queuePolicy: "sequential",
				trackSubmission: true,
			}),
			await session.submitUserMessage("deferred", {
				deliverAs: "followUp",
				trackSubmission: true,
				sdkRunCapability: createSdkRunCapability("refused-deferred-token"),
			} as never),
		];
		// The SDK follow-up is held outside the Agent queue behind the earlier queued input.
		expect(session.getQueuedMessageEntries().map(entry => entry.text)).toContain("deferred");
		expect(JSON.stringify(session.agent.snapshotFollowUp())).not.toContain("deferred");

		for (const submission of submissions) {
			await expect(
				withTimeout(submission.terminal, 5_000, `refused follow-up terminal ${submission.submissionId}`),
			).resolves.toMatchObject({ submissionId: submission.submissionId, disposition: "removed", reason: "refused" });
		}
		await session.waitForIdle();
		expect(requests).toHaveLength(1);
		expect(session.agent.snapshotQueues()).toEqual({ steering: [], followUp: [] });
		expect(session.getQueuedMessageEntries()).toEqual([]);
	});

	it("refuses a deferred SDK follow-up when the consumption hook wholly drops the refused continuation's head batch", async () => {
		const { session, requests, reconfigure } = await setup([{ id: provider, baseUrl: endpointA }]);
		await session.prompt("hello");
		await session.waitForIdle();
		await reconfigure([{ id: provider, baseUrl: endpointB, models: ["other-model"] }]);

		// A scope:"owned" abort denies this owned-completion notification. It arrives while a
		// prompt holds admission, so it is queued and its delivery scheduled. That continuation
		// is refused, but onFollowUpConsumed drops its whole head batch, so it returns without
		// reaching the run loop and no agent_end releases the SDK follow-up deferred behind it.
		const lineageIdHash = "rebind-dropped-lineage";
		const promptAttemptEpoch = 7;
		const registration: TurnRegistrationKey = {
			endpointId: "rebind-dropped-endpoint",
			endpointGeneration: 0,
			lineageIdHash,
			promptAttemptEpoch,
			jobId: "rebind-dropped-job",
			jobGeneration: "job:1",
		};
		const ownedScope = registerTerminalTurnScope({
			lineageIdHash,
			promptAttemptEpoch,
			ownedCompletionPolicy: "disabled",
		});
		if (!ownedScope) throw new Error("Expected the owned terminal scope to register");
		try {
			const admissionHeld = Promise.withResolvers<void>();
			const releaseAdmission = Promise.withResolvers<void>();
			const heldPrompt = session.runWithPromptAdmissionForTests(async () => {
				admissionHeld.resolve();
				await releaseAdmission.promise;
			});
			await admissionHeld.promise;
			await session.sendCustomMessage(
				{
					customType: "async-result",
					content: "DENIED-OWNED-RESULT",
					display: false,
					details: { ownedCompletions: [{ lineageIdHash, promptAttemptEpoch, registration }] },
				},
				{ deliverAs: "followUp" },
			);
			const submission = await session.submitUserMessage("deferred", {
				deliverAs: "followUp",
				trackSubmission: true,
				sdkRunCapability: createSdkRunCapability("dropped-head-deferred-token"),
			} as never);
			// The denied notification heads the Agent queue; the SDK follow-up is held outside it.
			expect(session.agent.snapshotFollowUp().map(message => message.role)).toEqual(["custom"]);
			expect(session.getQueuedMessageEntries().map(entry => entry.text)).toEqual(["deferred"]);
			releaseAdmission.resolve();
			await heldPrompt;

			await expect(
				withTimeout(submission.terminal, 5_000, "refused deferred follow-up terminal"),
			).resolves.toMatchObject({ submissionId: submission.submissionId, disposition: "removed", reason: "refused" });
			await session.waitForIdle();
			expect(requests).toHaveLength(1);
			expect(session.agent.snapshotQueues()).toEqual({ steering: [], followUp: [] });
			expect(session.getQueuedMessageEntries()).toEqual([]);
		} finally {
			unregisterTerminalScope(ownedScope.scopeId);
		}
	});
});
