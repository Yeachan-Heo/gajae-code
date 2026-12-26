import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentOptions, type AgentTool } from "@gajae-code/agent-core";
import type { Model, ServiceTier } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai/models";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { streamOpenAICodexResponses } from "@gajae-code/ai/providers/openai-codex-responses";
import * as z from "zod/v4";
import { MockWebSocket, type WsHeaders } from "../../ai/test/helpers/codex-mock-websocket";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { StatusLineComponent } from "../src/modes/components/tool-status-header";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { initTheme, theme } from "../src/modes/theme/theme";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";

const roots: string[] = [];
const sessions: AgentSession[] = [];
const managers: SessionManager[] = [];
const registries: ModelRegistry[] = [];
const authStores: AuthStorage[] = [];
const ORIGINAL_WEBSOCKET = globalThis.WebSocket;

const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });

function codexTestToken(accountId = "acc_test"): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		"utf8",
	).toBase64();
	return `aaa.${payload}.bbb`;
}

afterEach(async () => {
	globalThis.WebSocket = ORIGINAL_WEBSOCKET;
	for (const session of sessions.splice(0)) await session.dispose();
	for (const registry of registries.splice(0)) await registry.dispose();
	for (const manager of managers.splice(0)) await manager.closeStrict();
	for (const auth of authStores.splice(0)) auth.close();
	for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
	resetSettingsForTest();
	vi.restoreAllMocks();
});

beforeAll(async () => {
	await initTheme();
});

beforeEach(async () => {
	await Settings.init({ inMemory: true });
});

function openaiModel(): Model {
	const model = getBundledModel("openai", "gpt-5.2");
	if (!model) throw new Error("Expected bundled OpenAI model");
	return { ...model, compat: { ...model.compat, supportsUltrafastTier: true } };
}

async function fixture(options?: {
	initialTier?: "none" | "ultrafast" | "priority";
	model?: Model;
	streamFn?: AgentOptions["streamFn"];
	settings?: Record<string, unknown>;
	preferWebsockets?: boolean;
	tools?: NonNullable<AgentOptions["initialState"]>["tools"];
}): Promise<{
	session: AgentSession;
	manager: SessionManager;
	settings: Settings;
	file: string;
	cwd: string;
	agentDir: string;
}> {
	const root = await fs.mkdtemp(path.join(import.meta.dirname, ".tmp-live-service-tier-"));
	roots.push(root);
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"todo.reminders": false,
		"startup.networkPrewarm": false,
		serviceTier: options?.initialTier ?? "none",
		...(options?.settings ?? {}),
	});
	const authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	authStores.push(authStorage);
	authStorage.setRuntimeApiKey("openai", "test-key");
	authStorage.setRuntimeApiKey("openai-codex", codexTestToken());
	const modelRegistry = new ModelRegistry(authStorage);
	registries.push(modelRegistry);
	const model = options?.model ?? openaiModel();
	const manager = SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
	managers.push(manager);
	const initialMessage = user("seed");
	manager.appendMessage(initialMessage);
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected fixture transcript");
	const initialSetting = settings.get("serviceTier");
	const initialServiceTier: ServiceTier | undefined =
		initialSetting === "none" ? undefined : (initialSetting as ServiceTier);
	const agent = new Agent({
		initialState: {
			model,
			systemPrompt: ["Test"],
			tools: options?.tools ?? [],
			messages: manager.buildSessionContext().messages,
		},
		serviceTier: initialServiceTier,
		preferWebsockets: options?.preferWebsockets,
		streamFn:
			options?.streamFn ??
			(() => {
				throw new Error("Live service tier fixture must not request a provider");
			}),
	});
	const session = new AgentSession({
		agent,
		agentDir,
		sessionManager: manager,
		settings,
		modelRegistry,
	});
	sessions.push(session);
	await manager.flush();
	return { session, manager, settings, file, cwd, agentDir };
}

function selectorHarness(session: AgentSession, statusLine?: { invalidate(): void }) {
	const invalidate = vi.fn();
	const updateEditorBorderColor = vi.fn();
	const updateEditorTopBorder = vi.fn();
	const requestRender = vi.fn();
	const showError = vi.fn();
	const controller = new SelectorController({
		session,
		isStopped: () => false,
		statusLine: statusLine ?? { invalidate },
		updateEditorBorderColor,
		updateEditorTopBorder,
		ui: { requestRender },
		showError,
	} as unknown as ConstructorParameters<typeof SelectorController>[0]);
	return { controller, showError, invalidate, updateEditorBorderColor, updateEditorTopBorder, requestRender };
}

function serviceTierEntries(manager: SessionManager) {
	return manager.getBranch().filter(entry => entry.type === "service_tier_change");
}

describe("live Service Tier setting in the TUI /settings", () => {
	it("applies none -> ultrafast live, records it, survives /new and resume, and refreshes the indicator", async () => {
		const f = await fixture({ initialTier: "none" });
		const statusLine = new StatusLineComponent(f.session);
		statusLine.updateSettings({
			preset: "custom",
			leftSegments: ["model"],
			rightSegments: [],
			showSkillHud: false,
			showHookStatus: false,
		});
		const renderStatus = () => Bun.stripANSI(statusLine.render(120).join("\n"));
		expect(renderStatus()).not.toContain(theme.icon.ultrafast);
		const invalidateSpy = vi.spyOn(statusLine, "invalidate");
		const harness = selectorHarness(f.session, statusLine);

		f.settings.set("serviceTier", "ultrafast");
		await harness.controller.handleSettingChange("serviceTier", "ultrafast");

		expect(f.session.serviceTier).toBe("ultrafast");
		expect(f.session.isUltrafastActive()).toBe(true);
		expect(serviceTierEntries(f.manager).at(-1)).toMatchObject({
			type: "service_tier_change",
			serviceTier: "ultrafast",
		});
		expect(invalidateSpy).toHaveBeenCalledTimes(1);
		expect(harness.updateEditorTopBorder).toHaveBeenCalledTimes(1);
		expect(harness.requestRender).toHaveBeenCalledTimes(1);
		expect(harness.showError).not.toHaveBeenCalled();
		expect(renderStatus()).toContain(theme.icon.ultrafast);

		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.serviceTier).toBe("ultrafast");
		expect(serviceTierEntries(f.manager).at(-1)).toMatchObject({
			type: "service_tier_change",
			serviceTier: "ultrafast",
		});

		await expect(f.session.switchSession(f.file)).resolves.toBe(true);
		expect(f.session.serviceTier).toBe("ultrafast");
		expect(serviceTierEntries(f.manager).at(-1)).toMatchObject({
			type: "service_tier_change",
			serviceTier: "ultrafast",
		});
	});

	it("applies ultrafast -> none live and records the null entry", async () => {
		const f = await fixture({ initialTier: "ultrafast" });
		const statusLine = new StatusLineComponent(f.session);
		statusLine.updateSettings({
			preset: "custom",
			leftSegments: ["model"],
			rightSegments: [],
			showSkillHud: false,
			showHookStatus: false,
		});
		const renderStatus = () => Bun.stripANSI(statusLine.render(120).join("\n"));
		expect(renderStatus()).toContain(theme.icon.ultrafast);
		const harness = selectorHarness(f.session, statusLine);

		f.settings.set("serviceTier", "none");
		await harness.controller.handleSettingChange("serviceTier", "none");

		expect(f.session.serviceTier).toBeUndefined();
		expect(f.session.isUltrafastActive()).toBe(false);
		expect(serviceTierEntries(f.manager).at(-1)).toMatchObject({
			type: "service_tier_change",
			serviceTier: null,
		});
		expect(harness.showError).not.toHaveBeenCalled();
		expect(renderStatus()).not.toContain(theme.icon.ultrafast);
	});

	it("shows a failure to apply instead of swallowing it", async () => {
		const f = await fixture({ initialTier: "none" });
		const harness = selectorHarness(f.session);
		const failure = new Error("session admission closed");
		vi.spyOn(f.session, "setServiceTier").mockRejectedValueOnce(failure);

		await harness.controller.handleSettingChange("serviceTier", "ultrafast");

		expect(harness.showError).toHaveBeenCalledTimes(1);
		expect(harness.showError.mock.calls[0]?.[0]).toContain("session admission closed");
		expect(f.session.serviceTier).toBeUndefined();
	});

	it("sends the selected tier on the next provider request through a fake provider", async () => {
		const mock = createMockModel({ provider: "openai", handler: () => ({ content: ["ok"] }) });
		const f = await fixture({ initialTier: "none", model: mock, streamFn: mock.stream });
		const harness = selectorHarness(f.session);

		await f.session.prompt("first");
		await f.session.waitForIdle();
		expect(mock.calls.at(-1)?.options?.serviceTier).toBeUndefined();

		f.settings.set("serviceTier", "ultrafast");
		await harness.controller.handleSettingChange("serviceTier", "ultrafast");
		await f.session.prompt("second");
		await f.session.waitForIdle();
		expect(mock.calls.at(-1)?.options?.serviceTier).toBe("ultrafast");

		f.settings.set("serviceTier", "none");
		await harness.controller.handleSettingChange("serviceTier", "none");
		await f.session.prompt("third");
		await f.session.waitForIdle();
		expect(mock.calls.at(-1)?.options?.serviceTier).toBeUndefined();
	});

	it("does not alter an in-flight request and applies the change to the next turn", async () => {
		const firstEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const seenTiers: Array<ServiceTier | undefined> = [];
		let calls = 0;
		const mock = createMockModel({
			provider: "openai",
			handler: async () => {
				calls += 1;
				if (calls === 1) {
					firstEntered.resolve();
					await releaseFirst.promise;
				}
				return { content: ["ok"] };
			},
		});
		const f = await fixture({
			initialTier: "none",
			model: mock,
			streamFn: (model, context, options) => {
				seenTiers.push(options?.serviceTier);
				return mock.stream(model, context, options);
			},
		});
		const harness = selectorHarness(f.session);

		const firstPrompt = f.session.prompt("first");
		await firstEntered.promise;
		await harness.controller.handleSettingChange("serviceTier", "ultrafast");
		expect(seenTiers[0]).toBeUndefined();
		releaseFirst.resolve();
		await firstPrompt;
		await f.session.waitForIdle();

		await f.session.prompt("second");
		await f.session.waitForIdle();
		expect(seenTiers[0]).toBeUndefined();
		expect(seenTiers[1]).toBe("ultrafast");
	});

	it("applies a mid-turn change on the next model request of the active turn", async () => {
		const firstRequest = Promise.withResolvers<void>();
		const releaseResponse = Promise.withResolvers<void>();
		const seenTiers: Array<ServiceTier | undefined> = [];
		const mock = createMockModel({
			provider: "openai",
			responses: (async function* () {
				firstRequest.resolve();
				await releaseResponse.promise;
				yield { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
				yield { content: ["done"] };
			})(),
		});
		const probeTool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe tool",
			parameters: z.object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		};
		const f = await fixture({
			initialTier: "none",
			model: mock,
			tools: [probeTool],
			streamFn: (model, context, options) => {
				seenTiers.push(options?.serviceTier);
				return mock.stream(model, context, options);
			},
		});
		const harness = selectorHarness(f.session);

		const turn = f.session.prompt("use the probe");
		await firstRequest.promise;
		f.settings.set("serviceTier", "ultrafast");
		await harness.controller.handleSettingChange("serviceTier", "ultrafast");
		releaseResponse.resolve();
		await turn;
		await f.session.waitForIdle();

		expect(seenTiers).toEqual([undefined, "ultrafast"]);
		await f.session.prompt("next turn");
		await f.session.waitForIdle();
		expect(seenTiers.at(-1)).toBe("ultrafast");
	});

	it("stops sending ultrafast on the next model request when turned off mid-turn", async () => {
		const firstRequest = Promise.withResolvers<void>();
		const releaseResponse = Promise.withResolvers<void>();
		const seenTiers: Array<ServiceTier | undefined> = [];
		const mock = createMockModel({
			provider: "openai",
			responses: (async function* () {
				firstRequest.resolve();
				await releaseResponse.promise;
				yield { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
				yield { content: ["done"] };
			})(),
		});
		const probeTool: AgentTool = {
			name: "probe",
			label: "Probe",
			description: "Probe tool",
			parameters: z.object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		};
		const f = await fixture({
			initialTier: "ultrafast",
			model: mock,
			tools: [probeTool],
			streamFn: (model, context, options) => {
				seenTiers.push(options?.serviceTier);
				return mock.stream(model, context, options);
			},
		});
		const harness = selectorHarness(f.session);

		const turn = f.session.prompt("use the probe");
		await firstRequest.promise;
		f.settings.set("serviceTier", "none");
		await harness.controller.handleSettingChange("serviceTier", "none");
		releaseResponse.resolve();
		await turn;
		await f.session.waitForIdle();

		expect(seenTiers).toEqual(["ultrafast", undefined]);
	});

	it("inherits the live tier for task.serviceTier inherit subagents", async () => {
		const f = await fixture({ initialTier: "none", settings: { "task.serviceTier": "inherit" } });
		const harness = selectorHarness(f.session);

		f.settings.set("serviceTier", "ultrafast");
		await harness.controller.handleSettingChange("serviceTier", "ultrafast");

		expect(f.session.isUltrafastForSubagentProvider("openai", true)).toBe(true);
		expect(f.session.isUltrafastForSubagentProvider("anthropic", false)).toBe(false);
	});

	it("reconnects the Codex websocket in both directions after a /settings tier change", async () => {
		const sockets: MockWebSocket[] = [];
		const requests: Array<{ socketIndex: number; body: Record<string, unknown> }> = [];
		class RecordingCodexWebSocket extends MockWebSocket {
			readonly routingHint: string | undefined;

			constructor(url: string, options?: { headers?: WsHeaders }) {
				super(url, options);
				sockets.push(this);
				this.routingHint = options?.headers?.["x-codex-routing-hint"];
				this.scheduleOpen();
			}

			send(data: string): void {
				const body = JSON.parse(data) as Record<string, unknown>;
				requests.push({ socketIndex: sockets.indexOf(this), body });
				this.emitCodexResponse({
					messageId: `msg_${requests.length}`,
					responseId: `resp_${requests.length}`,
					text: `reply ${requests.length}`,
				});
			}
		}
		globalThis.WebSocket = RecordingCodexWebSocket as unknown as typeof WebSocket;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected SSE fallback"));
		const catalogModel = getBundledModel("openai-codex", "gpt-6.2-sol");
		if (!catalogModel) throw new Error("Expected bundled Codex model");
		const model: Model = {
			...catalogModel,
			baseUrl: "https://chatgpt.com/backend-api",
			preferWebsockets: true,
		};
		const f = await fixture({
			initialTier: "none",
			model,
			preferWebsockets: true,
			streamFn: (requestModel, context, options) =>
				streamOpenAICodexResponses(requestModel as Model<"openai-codex-responses">, context, {
					...options,
					apiKey: codexTestToken(),
				}),
		});
		const harness = selectorHarness(f.session);

		await f.session.prompt("first");
		await f.session.waitForIdle();
		expect(sockets).toHaveLength(1);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.body.service_tier).toBeUndefined();
		expect(requests[0]?.body.previous_response_id).toBeUndefined();
		expect((sockets[0] as RecordingCodexWebSocket).routingHint).toBe("model=gpt-6.2-sol");

		f.settings.set("serviceTier", "ultrafast");
		await harness.controller.handleSettingChange("serviceTier", "ultrafast");
		await f.session.prompt("second");
		await f.session.waitForIdle();
		expect(sockets).toHaveLength(2);
		expect(sockets[0]?.readyState).toBe(MockWebSocket.CLOSED);
		expect((sockets[1] as RecordingCodexWebSocket).routingHint).toBe("model=gpt-6.2-sol;tier=ultrafast");
		expect(requests).toHaveLength(2);
		expect(requests[1]).toMatchObject({ socketIndex: 1, body: { service_tier: "ultrafast" } });
		expect(requests[1]?.body.previous_response_id).toBeUndefined();

		f.settings.set("serviceTier", "none");
		await harness.controller.handleSettingChange("serviceTier", "none");
		await f.session.prompt("third");
		await f.session.waitForIdle();
		expect(sockets).toHaveLength(3);
		expect(sockets[1]?.readyState).toBe(MockWebSocket.CLOSED);
		expect((sockets[2] as RecordingCodexWebSocket).routingHint).toBe("model=gpt-6.2-sol");
		expect(requests).toHaveLength(3);
		expect(requests[2]?.socketIndex).toBe(2);
		expect(requests[2]?.body.service_tier).toBeUndefined();
		expect(requests[2]?.body.previous_response_id).toBeUndefined();
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
