import { beforeAll, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentOptions, ThinkingLevel } from "@gajae-code/agent-core";
import * as compactionModule from "@gajae-code/agent-core/compaction";
import { type AssistantMessage, Effort, type Model } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import {
	activateModelProfile,
	materializeActiveModelProfileAssignments,
} from "@gajae-code/coding-agent/config/model-profile-activation";
import { ModelRegistry, type ProviderConfigInput } from "@gajae-code/coding-agent/config/model-registry";
import { resolveAgentModelPatterns } from "@gajae-code/coding-agent/config/model-resolver";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { runExtensionSetModel } from "@gajae-code/coding-agent/extensibility/extensions/compact-handler";
import type { ModelSelectorComponent } from "@gajae-code/coding-agent/modes/components/model-selector";
import { EventController } from "@gajae-code/coding-agent/modes/controllers/event-controller";
import { InputController } from "@gajae-code/coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@gajae-code/coding-agent/modes/controllers/selector-controller";
import { setThemeInstance } from "@gajae-code/coding-agent/modes/theme/theme";
import * as canonicalSdk from "@gajae-code/coding-agent/sdk";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { runSubprocessOnce } from "@gajae-code/coding-agent/task/executor";
import { TempDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { createMainRootStub } from "./helpers/main-root-stub";
import { loadTestTheme } from "./helpers/test-theme";

const PRIMARY = "openai-codex/gpt-6.3-astra";
const FALLBACK = "openai-codex/gpt-6.2-astra";
const BIDI_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

beforeAll(async () => {
	setThemeInstance(await loadTestTheme());
});

function rateLimitStream(model: Model): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage & { transportFailure: { kind: "transport"; status: number } } = {
			role: "assistant",
			content: [{ type: "text", text: "rate limited attempt" }],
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
			errorMessage: "rate limit exceeded",
			errorStatus: 429,
			timestamp: Date.now(),
			transportFailure: { kind: "transport", status: 429 },
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "rate limited attempt", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

function successfulStream(model: Model): AssistantMessageEventStream {
	return createMockModel({ responses: [{ content: ["fallback accepted"] }] }).stream(model, {
		systemPrompt: [],
		messages: [],
		tools: [],
	});
}

interface FixtureOptions {
	profileMapping?: Record<string, unknown>;
	extraProfiles?: Record<string, Record<string, unknown>>;
	settings?: Record<string, unknown>;
	runtimeOverrides?: Record<string, unknown>;
	activate?: boolean;
	streamFn?: AgentOptions["streamFn"];
	persistDefault?: boolean;
	persistent?: boolean;
}

interface Fixture {
	dir: TempDir;
	agentDir: string;
	auth: AuthStorage;
	settings: Settings;
	registry: ModelRegistry;
	session: AgentSession;
	primary: Model;
	fallback: Model;
	dispose: () => Promise<void>;
}

async function createFixture(options: FixtureOptions = {}): Promise<Fixture> {
	const dir = TempDir.createSync("@model-selector-live-");
	const agentDir = dir.path();
	await Bun.write(
		path.join(agentDir, "models.yml"),
		YAML.stringify({
			profiles: {
				"cdx-pro": {
					required_providers: ["openai-codex"],
					model_mapping: {
						default: `${PRIMARY}:medium`,
						executor: `${PRIMARY}:low`,
						...options.profileMapping,
					},
				},
				...(options.extraProfiles ?? {}),
			},
		}),
	);
	const auth = await AuthStorage.create(path.join(agentDir, "auth.db"));
	auth.setRuntimeApiKey("openai-codex", "test-key");
	const settings = Settings.isolated({
		defaultThinkingLevel: ThinkingLevel.Low,
		...(options.settings ?? {}),
	} as never);
	for (const [key, value] of Object.entries(options.runtimeOverrides ?? {})) {
		settings.override(key as never, value as never);
	}
	const registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"), settings, {
		agentDir,
		automaticRefresh: false,
	});
	await registry.refresh("offline", "session-live");
	const primary = registry.find("openai-codex", "gpt-6.3-astra");
	const fallback = registry.find("openai-codex", "gpt-6.2-astra");
	if (!primary || !fallback) throw new Error("expected openai-codex fixture models");
	const agent = new Agent({
		initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [], thinkingLevel: Effort.Low },
		streamFn:
			options.streamFn ??
			(() => {
				throw new Error("no provider calls");
			}),
	});
	const sessionManager = options.persistent ? SessionManager.create(agentDir, agentDir) : SessionManager.inMemory();
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: registry,
		thinkingLevel: ThinkingLevel.Low,
	});
	if (options.activate !== false) {
		await session.withSdkControlMutation(() =>
			activateModelProfile(
				{ session, settings, modelRegistry: registry, profileName: "cdx-pro" },
				{ persistDefault: options.persistDefault ?? true },
			),
		);
	}
	const dispose = async () => {
		await session.dispose();
		registry.dispose();
		auth.close();
		dir.removeSync();
	};
	return { dir, agentDir, auth, settings, registry, session, primary, fallback, dispose };
}

interface SelectorHarness {
	ctx: Record<string, unknown>;
	controller: SelectorController;
	open: () => ModelSelectorComponent;
}

function attachSelector(f: Fixture): SelectorHarness {
	const added: ModelSelectorComponent[] = [];
	const editor = {};
	const restoreComposer = () => {};
	const ui = {
		terminal: { columns: 140, rows: 40 },
		setFocus: () => {},
		requestRender: () => {},
		requestLayoutRender: () => {},
	};
	const editorContainer = {
		clear: () => {},
		detachChild: () => {},
		addChild: (child: unknown) => {
			added.push(child as ModelSelectorComponent);
			return child;
		},
	};
	const ctx: Record<string, unknown> = {
		ui,
		editorContainer,
		editor,
		settings: f.settings,
		session: f.session,
		isInitialized: true,
		statusLine: { invalidate: () => {}, updateSettings: () => {} },
		updateEditorBorderColor: () => {},
		updateEditorTopBorder: () => {},
		showStatus: () => {},
		showError: () => {},
		restoreComposer,
		notifyConfigChanged: async () => {},
		showWarning: () => {},
		mainRoot: createMainRootStub({
			editor,
			editorContainer,
			ui,
			getRestoreComposer: () => restoreComposer,
		}),
	};
	const controller = new SelectorController(ctx as never);
	ctx.refreshModelSelectorConfiguration = () => controller.refreshConfiguration();
	const open = () => {
		controller.showModelSelector();
		const selector = added.at(-1);
		if (!selector) throw new Error("model selector was not mounted");
		return selector;
	};
	return { ctx, controller, open };
}

function strippedLines(selector: ModelSelectorComponent, width = 140): string[] {
	return selector.render(width).map(line => Bun.stripANSI(line));
}

function roleLine(selector: ModelSelectorComponent, label: string, width = 140): string {
	const line = strippedLines(selector, width).find(candidate => candidate.includes(label));
	if (!line) throw new Error(`no ${label} row rendered`);
	return line;
}

async function pressShiftTab(session: AgentSession): Promise<void> {
	const controller = Object.create(InputController.prototype) as InputController;
	Object.defineProperty(controller, "ctx", {
		value: {
			session,
			showStatus: () => {},
			statusLine: { invalidate: () => {} },
			updateEditorBorderColor: () => {},
		},
		configurable: true,
	});
	await controller.cycleThinkingLevel();
}

function subscribeLiveRefresh(ui: SelectorHarness): EventController {
	const eventController = new EventController(ui.ctx as never);
	eventController.subscribeToAgent();
	return eventController;
}

describe("model selector Roles live default display", () => {
	test("custom preset + Shift+Tab shows live high while retaining saved preset medium", async () => {
		const f = await createFixture();
		try {
			await pressShiftTab(f.session);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const defaultRow = roleLine(selector, "DEFAULT");
			expect(defaultRow).toContain("openai-codex/gpt-6.3-astra (high, preset: medium)");
			expect(defaultRow).toContain("[metered API]");
			expect(roleLine(selector, "EXECUTOR")).toContain("openai-codex/gpt-6.3-astra (low)");
			expect(roleLine(selector, "ARCHITECT")).toContain("Auto · inherits default");
			expect(renderAll(selector)).toContain("cdx-pro");
			expect(f.session.getConfiguredModelChain("default")).toEqual([`${PRIMARY}:medium`]);
			expect(f.settings.getGlobal("defaultThinkingLevel")).not.toBe(ThinkingLevel.High);
		} finally {
			await f.dispose();
		}
	});

	test("an open selector refreshes through the session thinking event", async () => {
		const f = await createFixture();
		try {
			const ui = attachSelector(f);
			subscribeLiveRefresh(ui);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("openai-codex/gpt-6.3-astra (medium)");
			await pressShiftTab(f.session);
			await Bun.sleep(20);
			expect(roleLine(selector, "DEFAULT")).toContain("openai-codex/gpt-6.3-astra (high, preset: medium)");
		} finally {
			await f.dispose();
		}
	});

	test("an open selector refreshes after an extension model change at the same effort", async () => {
		const f = await createFixture();
		try {
			const ui = attachSelector(f);
			subscribeLiveRefresh(ui);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("openai-codex/gpt-6.3-astra (medium)");
			expect(await runExtensionSetModel(f.session, f.fallback)).toBe(true);
			await Bun.sleep(20);
			expect(f.session.model?.id).toBe("gpt-6.2-astra");
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.Medium);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.2-astra");
		} finally {
			await f.dispose();
		}
	});

	test("an open selector refreshes after a temporary control model change at the same effort", async () => {
		const f = await createFixture();
		try {
			const ui = attachSelector(f);
			subscribeLiveRefresh(ui);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("openai-codex/gpt-6.3-astra (medium)");
			const changed = await f.session.withSdkControlMutation(() =>
				f.session.setModelTemporaryForControl(f.fallback, undefined, ThinkingLevel.Medium),
			);
			expect(changed).toBe(true);
			await Bun.sleep(20);
			expect(f.session.model?.id).toBe("gpt-6.2-astra");
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.Medium);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.2-astra");
		} finally {
			await f.dispose();
		}
	});

	test("temporary selection is labelled temporary, even when it matches a fallback tail", async () => {
		const f = await createFixture({
			profileMapping: { default: [`${PRIMARY}:medium`, `${FALLBACK}:low`] },
		});
		try {
			await f.session.setModelTemporary(f.fallback, ThinkingLevel.High);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const defaultRow = roleLine(selector, "DEFAULT");
			expect(defaultRow).toContain("gpt-6.2-astra (high, temporary");
			expect(defaultRow).toContain("preset: openai-codex/gpt-6.3-astra (medium)");
			expect(defaultRow).not.toContain("fallback");
		} finally {
			await f.dispose();
		}
	});

	test("active automatic fallback is labelled fallback and refreshes while open", async () => {
		const f = await createFixture({
			profileMapping: { default: [`${PRIMARY}:medium`, `${FALLBACK}:low`] },
			settings: {
				"compaction.enabled": false,
				"fallback.maxAttempts": 1,
				"retry.baseDelayMs": 1,
			},
			streamFn: (model, _context, modelOptions) => {
				expect(modelOptions?.fallbackManaged).toBe(true);
				return model.id === "gpt-6.3-astra" ? rateLimitStream(model) : successfulStream(model);
			},
		});
		try {
			const ui = attachSelector(f);
			subscribeLiveRefresh(ui);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("openai-codex/gpt-6.3-astra (medium)");
			await f.session.prompt("trigger fallback");
			await f.session.waitForIdle();
			await Bun.sleep(20);
			expect(f.session.model?.id).toBe("gpt-6.2-astra");
			const activeRow = roleLine(selector, "DEFAULT");
			expect(activeRow).toContain("gpt-6.2-astra (low, fallback");
			expect(activeRow).toContain("preset: openai-codex/gpt-6.3-astra (medium)");
		} finally {
			await f.dispose();
		}
	});

	test("editing another role after Shift+Tab materializes saved preset medium, not live high", async () => {
		const f = await createFixture();
		try {
			await pressShiftTab(f.session);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			const materialized = await materializeActiveModelProfileAssignments({
				session: f.session,
				settings: f.settings,
				assignments: new Map([["executor", `${FALLBACK}:medium`]]),
			});
			expect(materialized).toBe(true);
			const globalRoles = f.settings.getGlobal("modelRoles") as Record<string, unknown>;
			const overrides = f.settings.getGlobal("task.agentModelOverrides") as Record<string, unknown>;
			expect(globalRoles.default).toBe(`${PRIMARY}:medium`);
			expect(overrides.executor).toBe(`${FALLBACK}:medium`);
			expect(JSON.stringify(globalRoles)).not.toContain(":high");
			const modelsYaml = await Bun.file(path.join(f.agentDir, "models.yml")).text();
			expect(modelsYaml).toContain("default: openai-codex/gpt-6.3-astra:medium");
		} finally {
			await f.dispose();
		}
	});

	test("global settings edit while open updates the saved annotation without changing live level", async () => {
		const f = await createFixture({ activate: false });
		try {
			f.settings.set("modelRoles", { default: `${PRIMARY}:low` });
			f.session.setThinkingLevel(ThinkingLevel.High);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			const ui = attachSelector(f);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.3-astra (high, saved: low)");
			f.settings.set("modelRoles", { default: `${PRIMARY}:medium` });
			ui.controller.refreshConfiguration();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.3-astra (high, saved: medium)");
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
		} finally {
			await f.dispose();
		}
	});

	test("profile switch and re-activation recompute saved preset and live values", async () => {
		const f = await createFixture();
		try {
			await pressShiftTab(f.session);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			const ui = attachSelector(f);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("(high, preset: medium)");
			await f.session.withSdkControlMutation(() =>
				activateModelProfile(
					{ session: f.session, settings: f.settings, modelRegistry: f.registry, profileName: "cdx-pro" },
					{ persistDefault: true },
				),
			);
			ui.controller.refreshConfiguration();
			await Bun.sleep(10);
			const reactivated = roleLine(selector, "DEFAULT");
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.Medium);
			expect(reactivated).toContain("gpt-6.3-astra (medium)");
			expect(reactivated).not.toContain("preset:");
			expect(f.session.getConfiguredModelChain("default")).toEqual([`${PRIMARY}:medium`]);
		} finally {
			await f.dispose();
		}
	});

	test("session-only custom preset activation shows live level without persisting the preset default", async () => {
		const f = await createFixture({ persistDefault: false });
		try {
			expect(f.session.getActiveModelProfile?.()).toBe("cdx-pro");
			expect(f.settings.getGlobal("modelProfile.default")).not.toBe("cdx-pro");
			await pressShiftTab(f.session);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("openai-codex/gpt-6.3-astra (high, preset: medium)");
		} finally {
			await f.dispose();
		}
	});

	test("built-in preset shows live thinking against its saved mapping", async () => {
		const f = await createFixture({ activate: false });
		try {
			await f.session.withSdkControlMutation(() =>
				activateModelProfile(
					{ session: f.session, settings: f.settings, modelRegistry: f.registry, profileName: "codex-eco" },
					{ persistDefault: false },
				),
			);
			expect(f.session.getActiveModelProfile?.()).toBe("codex-eco");
			f.session.setThinkingLevel(ThinkingLevel.High);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const defaultRow = roleLine(selector, "DEFAULT");
			expect(defaultRow).toContain("openai-codex/gpt-6-luna (high, preset: low)");
		} finally {
			await f.dispose();
		}
	});

	test("switching the active preset mid-session recomputes the saved default", async () => {
		const f = await createFixture({
			extraProfiles: {
				"alt-pro": {
					required_providers: ["openai-codex"],
					model_mapping: { default: `${FALLBACK}:low` },
				},
			},
		});
		try {
			await pressShiftTab(f.session);
			const ui = attachSelector(f);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.3-astra (high, preset: medium)");
			await f.session.withSdkControlMutation(() =>
				activateModelProfile(
					{ session: f.session, settings: f.settings, modelRegistry: f.registry, profileName: "alt-pro" },
					{ persistDefault: true },
				),
			);
			ui.controller.refreshConfiguration();
			await Bun.sleep(10);
			const switched = roleLine(selector, "DEFAULT");
			expect(switched).toContain("gpt-6.2-astra (low)");
			expect(switched).not.toContain("preset:");
			f.session.setThinkingLevel(ThinkingLevel.High);
			ui.controller.refreshConfiguration();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.2-astra (high, preset: low)");
		} finally {
			await f.dispose();
		}
	});

	test("SDK control thinking mutation refreshes an open selector and stays out of the preset", async () => {
		const f = await createFixture();
		try {
			const ui = attachSelector(f);
			subscribeLiveRefresh(ui);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("openai-codex/gpt-6.3-astra (medium)");
			await f.session.withSdkControlMutation(() => f.session.setThinkingLevelForControl(ThinkingLevel.High, false));
			await Bun.sleep(20);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.3-astra (high, preset: medium)");
			expect(f.session.getConfiguredModelChain("default")).toEqual([`${PRIMARY}:medium`]);
		} finally {
			await f.dispose();
		}
	});

	test("starting a new session does not carry the previous live Shift+Tab level", async () => {
		const f = await createFixture();
		try {
			await pressShiftTab(f.session);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			await f.session.newSession();
			await Bun.sleep(20);
			expect(f.session.thinkingLevel).not.toBe(ThinkingLevel.High);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const defaultRow = roleLine(selector, "DEFAULT");
			expect(defaultRow).toContain("gpt-6.3-astra (medium");
			expect(defaultRow).not.toContain("high");
		} finally {
			await f.dispose();
		}
	});

	test("resuming a persisted session keeps live high separate from the saved preset medium", async () => {
		const f = await createFixture({ persistent: true });
		try {
			await pressShiftTab(f.session);
			await f.session.sessionManager.ensureOnDisk();
			await f.session.sessionManager.flush();
			const file = f.session.sessionFile;
			if (!file) throw new Error("expected persisted session file");
			expect(await f.session.switchSession(file)).toBe(true);
			await Bun.sleep(20);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const defaultRow = roleLine(selector, "DEFAULT");
			expect(defaultRow).toContain("gpt-6.3-astra (high");
			if (f.session.getActiveModelProfile?.() === "cdx-pro") {
				expect(defaultRow).toContain("preset: medium");
			}
		} finally {
			await f.dispose();
		}
	});

	test("picking another model for DEFAULT updates Roles display without stale live fields", async () => {
		const f = await createFixture();
		try {
			await pressShiftTab(f.session);
			const ui = attachSelector(f);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.3-astra (high, preset: medium)");
			await f.session.setModel(f.fallback, "default", { thinkingLevel: ThinkingLevel.Medium });
			ui.controller.refreshConfiguration();
			await Bun.sleep(10);
			const switched = roleLine(selector, "DEFAULT");
			expect(switched).toContain("gpt-6.2-astra (medium");
			expect(switched).not.toContain("gpt-6.3-astra");
			expect(switched).not.toContain("high");
		} finally {
			await f.dispose();
		}
	});

	test("project-style runtime role override is shown as the saved default difference", async () => {
		const f = await createFixture({
			activate: false,
			runtimeOverrides: { modelRoles: { default: `${PRIMARY}:low` } },
		});
		try {
			f.session.setThinkingLevel(ThinkingLevel.High);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const defaultRow = roleLine(selector, "DEFAULT");
			expect(defaultRow).toContain("gpt-6.3-astra (high, saved: low)");
			expect(f.settings.getGlobal("modelRoles")).toBeUndefined();
		} finally {
			await f.dispose();
		}
	});

	test("subagent launch resolution matches each role binding and inherited roles ignore live high", async () => {
		const f = await createFixture({
			profileMapping: {
				architect: `${FALLBACK}:medium`,
				planner: `${FALLBACK}:high`,
				critic: `${PRIMARY}:xhigh`,
			},
		});
		const original = canonicalSdk.createAgentSession;
		const spy = vi.spyOn(canonicalSdk, "createAgentSession");
		try {
			await pressShiftTab(f.session);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			const taskOverrides = f.settings.get("task.agentModelOverrides");
			f.settings.override("task.agentModelOverrides", { ...taskOverrides, reviewer: `${FALLBACK}:medium` });
			const created: Array<{ model?: string; thinking?: ThinkingLevel }> = [];
			spy.mockImplementation(async (options: unknown) => {
				const result = await original(options as never);
				created.push({
					model: result.session.model ? `${result.session.model.provider}/${result.session.model.id}` : undefined,
					thinking: result.session.thinkingLevel,
				});
				return result;
			});
			const parentActiveModelPattern = `${f.session.model!.provider}/${f.session.model!.id}`;
			const overrides = f.session.getAgentModelOverrides();
			const cases = [
				{ name: "executor", override: overrides.executor, model: PRIMARY, thinking: ThinkingLevel.Low },
				{ name: "architect", override: overrides.architect, model: FALLBACK, thinking: ThinkingLevel.Medium },
				{ name: "planner", override: overrides.planner, model: FALLBACK, thinking: ThinkingLevel.High },
				{ name: "critic", override: overrides.critic, model: PRIMARY, thinking: ThinkingLevel.XHigh },
				{ name: "reviewer", override: overrides.reviewer, model: FALLBACK, thinking: ThinkingLevel.Medium },
			];
			for (const [index, roleCase] of cases.entries()) {
				const patterns = resolveAgentModelPatterns({
					settingsOverride: roleCase.override,
					agentModel: undefined,
					settings: f.settings,
					activeModelPattern: parentActiveModelPattern,
				});
				const result = await runSubprocessOnce({
					cwd: f.dir.path(),
					agent: {
						name: roleCase.name,
						description: roleCase.name,
						systemPrompt: roleCase.name,
						source: "bundled",
					},
					task: "resolve role model",
					index,
					id: `role-resolution-${roleCase.name}`,
					modelOverride: patterns,
					parentActiveModelPattern,
					parentActiveModelProfile: "cdx-pro",
					preflightProbe: true,
					settings: f.settings,
					authStorage: f.auth,
					modelRegistry: f.registry,
					agentDir: f.agentDir,
					enableLsp: false,
				});
				if (!result.preflightProbeAccepted) throw new Error(`probe rejected for ${roleCase.name}`);
				const child = created.at(-1);
				expect(child?.model).toBe(roleCase.model);
				expect(child?.thinking).toBe(roleCase.thinking);
			}
			const inheritedPatterns = resolveAgentModelPatterns({
				settingsOverride: undefined,
				agentModel: undefined,
				settings: f.settings,
				activeModelPattern: parentActiveModelPattern,
			});
			expect(inheritedPatterns).toEqual([PRIMARY]);
			const inherited = await runSubprocessOnce({
				cwd: f.dir.path(),
				agent: { name: "inherited-role", description: "inherited", systemPrompt: "inherited", source: "bundled" },
				task: "resolve inherited role model",
				index: cases.length,
				id: "role-resolution-inherited",
				modelOverride: inheritedPatterns,
				parentActiveModelPattern,
				parentActiveModelProfile: "cdx-pro",
				preflightProbe: true,
				settings: f.settings,
				authStorage: f.auth,
				modelRegistry: f.registry,
				agentDir: f.agentDir,
				enableLsp: false,
			});
			expect(inherited.preflightProbeAccepted).toBe(true);
			const inheritedChild = created.at(-1);
			expect(inheritedChild?.model).toBe(PRIMARY);
			expect(inheritedChild?.thinking).not.toBe(ThinkingLevel.High);
			expect(inheritedChild?.thinking).toBe(f.settings.get("defaultThinkingLevel"));
		} finally {
			spy.mockRestore();
			await f.dispose();
		}
	}, 30000);

	test("pressing Alt+Right in Roles advances the saved DEFAULT effort without changing live thinking", async () => {
		const f = await createFixture();
		try {
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("openai-codex/gpt-6.3-astra (medium)");
			selector.handleInput("\x1b[1;3C");
			await Bun.sleep(20);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.Medium);
			expect(f.session.getConfiguredModelChain("default")).toEqual([`${PRIMARY}:high`]);
			const row = roleLine(selector, "DEFAULT");
			expect(row).toContain("openai-codex/gpt-6.3-astra (medium, saved: high)");
			expect(row).not.toContain("preset:");
		} finally {
			await f.dispose();
		}
	});

	test("editing the active preset mapping updates display only to what the live session applies", async () => {
		const f = await createFixture();
		try {
			await Bun.write(
				path.join(f.agentDir, "models.yml"),
				YAML.stringify({
					profiles: {
						"cdx-pro": {
							required_providers: ["openai-codex"],
							model_mapping: { default: `${PRIMARY}:low`, executor: `${PRIMARY}:low` },
						},
					},
				}),
			);
			await f.registry.refresh("offline", f.session.credentialSessionId);
			const resolvedBefore = f.session.resolveRoleModelWithThinking("default");
			const selectorBefore = attachSelector(f).open();
			await Bun.sleep(10);
			const rowBefore = roleLine(selectorBefore, "DEFAULT");
			expect(rowBefore).toContain("gpt-6.3-astra (medium)");
			expect(rowBefore).not.toContain("preset:");
			expect(resolvedBefore.model?.id).toBe("gpt-6.3-astra");
			await f.session.withSdkControlMutation(() =>
				activateModelProfile(
					{ session: f.session, settings: f.settings, modelRegistry: f.registry, profileName: "cdx-pro" },
					{ persistDefault: true },
				),
			);
			const selectorAfter = attachSelector(f).open();
			await Bun.sleep(10);
			const rowAfter = roleLine(selectorAfter, "DEFAULT");
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.Low);
			expect(f.session.getConfiguredModelChain("default")).toEqual([`${PRIMARY}:low`]);
			expect(rowAfter).toContain("gpt-6.3-astra (low)");
			expect(rowAfter).not.toContain("preset:");
		} finally {
			await f.dispose();
		}
	});

	test("startup --thinking override keeps live level separate from active preset default", async () => {
		const f = await createFixture();
		try {
			await f.session.setModelTemporary(f.primary, ThinkingLevel.High, { cause: "startup-override" });
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const row = roleLine(selector, "DEFAULT");
			expect(row).toContain("gpt-6.3-astra (high, preset: medium)");
			expect(f.session.getConfiguredModelChain("default")).toEqual([`${PRIMARY}:medium`]);
		} finally {
			await f.dispose();
		}
	});

	test("explicit startup model and thinking override saves the startup chain without preset annotation", async () => {
		const f = await createFixture();
		try {
			await f.session.setModelTemporary(f.fallback, ThinkingLevel.High, {
				persistAsSessionDefault: true,
				cause: "startup-override",
			});
			f.session.setConfiguredModelChain("default", [`${FALLBACK}:high`], "startup-override", undefined, true);
			expect(f.session.getConfiguredModelChainState("default")?.origin).toBe("startup-override");
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const row = roleLine(selector, "DEFAULT");
			expect(row).toContain("gpt-6.2-astra (high)");
			expect(row).not.toContain("preset:");
			expect(row).not.toContain("temporary");
		} finally {
			await f.dispose();
		}
	});

	test("SDK session-scope model selection materializes saved binding and shows live level", async () => {
		const f = await createFixture();
		try {
			await f.session.withSdkControlMutation(() =>
				f.session.setModelTemporary(f.fallback, undefined, {
					persistAsSessionDefault: true,
					cause: "user-selection",
				}),
			);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const row = roleLine(selector, "DEFAULT");
			expect(row).toContain("gpt-6.2-astra");
			expect(f.session.getConfiguredModelChain("default")).toEqual([expect.stringContaining("gpt-6.2-astra")]);
		} finally {
			await f.dispose();
		}
	});

	test("compaction keeps live thinking and the Roles display unchanged", async () => {
		const f = await createFixture({
			settings: {
				"compaction.enabled": true,
				"compaction.thresholdTokens": 1,
				"compaction.keepRecentTokens": 1,
			},
		});
		const spy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary: "compacted summary",
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		try {
			await pressShiftTab(f.session);
			f.session.sessionManager.appendMessage({
				role: "user",
				content: "history before compaction",
				timestamp: Date.now(),
			});
			f.session.sessionManager.appendMessage({
				role: "user",
				content: "second history entry",
				timestamp: Date.now() + 1,
			});
			const ui = attachSelector(f);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.3-astra (high, preset: medium)");
			await f.session.compact();
			ui.controller.refreshConfiguration();
			await Bun.sleep(10);
			expect(f.session.thinkingLevel).toBe(ThinkingLevel.High);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.3-astra (high, preset: medium)");
		} finally {
			spy.mockRestore();
			await f.dispose();
		}
	});

	test("tree navigation keeps display aligned with the live model and thinking", async () => {
		const f = await createFixture();
		try {
			f.session.setThinkingLevel(ThinkingLevel.High);
			const highLeaf = f.session.sessionManager.getLeafId();
			if (!highLeaf) throw new Error("expected a session leaf after thinking change");
			await f.session.setModel(f.fallback, "default", { thinkingLevel: ThinkingLevel.Medium });
			const ui = attachSelector(f);
			const selector = ui.open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.2-astra (medium");
			const navigation = await f.session.navigateTree(highLeaf, { summarize: false });
			expect(navigation.cancelled).toBe(false);
			ui.controller.refreshConfiguration();
			await Bun.sleep(10);
			const row = roleLine(selector, "DEFAULT");
			expect(row).toContain(
				`${f.session.model?.id} (${f.session.thinkingLevel}, temporary, saved: ${PRIMARY} (medium))`,
			);
		} finally {
			await f.dispose();
		}
	});

	test("image and custom roles render saved bindings alongside live default", async () => {
		const f = await createFixture();
		try {
			await pressShiftTab(f.session);
			f.settings.override("modelRoles", { reviewer: `${FALLBACK}:medium` });
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			expect(roleLine(selector, "DEFAULT")).toContain("gpt-6.3-astra (high, preset: medium)");
			expect(roleLine(selector, "EXECUTOR")).toContain("gpt-6.3-astra (low)");
			expect(roleLine(selector, "reviewer")).toContain("gpt-6.2-astra (medium)");
			expect(roleLine(selector, "IMAGE")).toContain("Auto · inherits default");
		} finally {
			await f.dispose();
		}
	});

	test("provider-controlled bidi controls are stripped from DEFAULT and role labels", async () => {
		const f = await createFixture();
		try {
			const bidiProvider = "evil\u202Eprov";
			const bidiId = "gpt-\u202Emodel";
			f.registry.registerProvider(bidiProvider, {
				baseUrl: "https://example.invalid/v1",
				api: "openai-completions",
				apiKey: "sk-evil-test",
				models: [
					{
						id: bidiId,
						name: "Evil Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128_000,
						maxTokens: 16_384,
					},
				],
			});
			const bidiModel = f.registry.find(bidiProvider, bidiId);
			if (!bidiModel) throw new Error("expected bidi fixture model");
			await f.session.setModelTemporary(bidiModel, ThinkingLevel.Medium);
			f.settings.override("modelRoles", { reviewer: `${bidiProvider}/${bidiId}:low` });
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const defaultRow = roleLine(selector, "DEFAULT");
			expect(defaultRow).toContain("evilprov/gpt-model");
			expect(defaultRow).toContain("temporary");
			expect(defaultRow).not.toMatch(BIDI_RE);
			const reviewerRow = roleLine(selector, "reviewer");
			const reviewerBinding = reviewerRow.slice(reviewerRow.lastIndexOf("│") + 1);
			expect(reviewerBinding).toContain("evilprov/gpt-model");
			expect(reviewerBinding).not.toMatch(BIDI_RE);
		} finally {
			await f.dispose();
		}
	});

	test("bidi controls in a saved DEFAULT selector are stripped from the status details", async () => {
		const f = await createFixture({ activate: false });
		try {
			const bidiProvider = "evil\u202Eprov";
			const bidiId = "gpt-\u202Emodel";
			f.registry.registerProvider(bidiProvider, {
				baseUrl: "https://example.invalid/v1",
				api: "openai-completions",
				apiKey: "sk-evil-test",
				models: [
					{
						id: bidiId,
						name: "Evil Model",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128_000,
						maxTokens: 16_384,
					},
				],
			});
			f.settings.set("modelRoles", { default: `${bidiProvider}/${bidiId}:low` });
			await f.session.setModelTemporary(f.fallback, ThinkingLevel.Medium);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const defaultRow = roleLine(selector, "DEFAULT");
			expect(defaultRow).toContain("gpt-6.2-astra");
			expect(defaultRow).toContain("temporary");
			expect(defaultRow).toContain("saved: evilprov/gpt-model");
			expect(defaultRow).not.toMatch(BIDI_RE);
		} finally {
			await f.dispose();
		}
	});

	test("catalog refresh resolves a previously unavailable saved default model", async () => {
		const f = await createFixture({ activate: false });
		try {
			f.settings.set("modelRoles", { default: "late-provider/late-model:medium" });
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			const unavailableRow = roleLine(selector, "DEFAULT");
			expect(unavailableRow).toContain("saved: late-provider/late-model:medium (unavailable)");

			const lateModel: NonNullable<ProviderConfigInput["models"]>[number] = {
				id: "late-model",
				name: "Late Model",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 16_384,
			};
			f.registry.registerProvider("late-provider", {
				baseUrl: "https://example.invalid/v1",
				api: "openai-completions",
				apiKey: "sk-late-test",
				models: [lateModel],
			});
			await Bun.sleep(10);
			const resolvedRow = roleLine(selector, "DEFAULT");
			expect(resolvedRow).toContain("saved: late-provider/late-model (medium)");
			expect(resolvedRow).not.toContain("unavailable");
		} finally {
			await f.dispose();
		}
	});

	test("narrow render does not overflow the terminal width", async () => {
		const f = await createFixture();
		try {
			await pressShiftTab(f.session);
			const selector = attachSelector(f).open();
			await Bun.sleep(10);
			for (const width of [80, 100]) {
				const lines = selector.render(width);
				for (const line of lines) {
					expect(Bun.stringWidth(Bun.stripANSI(line))).toBeLessThanOrEqual(width);
				}
			}
		} finally {
			await f.dispose();
		}
	});
});

function renderAll(selector: ModelSelectorComponent): string {
	return strippedLines(selector).join("\n");
}
