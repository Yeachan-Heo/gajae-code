import { afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { Effort } from "@gajae-code/ai";
import { getSupportedEfforts } from "@gajae-code/ai/model-thinking";
import { AGY_ACP_CLI_ENV, AGY_ACP_NEON_CONTEXT_WINDOW } from "@gajae-code/ai/providers/antigravity-acp";
import { ModelPresetRegistryPresetsSchema } from "@gajae-code/coding-agent/config/model-preset-registry";
import { kNoAuth, ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { refreshMissingQualifiedModelProviders } from "@gajae-code/coding-agent/config/model-resolver";
import { ModelsConfigSchema } from "@gajae-code/coding-agent/config/models-config-schema";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { ModelSelectorComponent } from "@gajae-code/coding-agent/modes/components/model-selector";
import { setThemeInstance } from "@gajae-code/coding-agent/modes/theme/theme";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession, executeAcpBuiltinSlashCommand } from "@gajae-code/coding-agent/sdk";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import type { TUI } from "@gajae-code/tui";
import { TempDir } from "@gajae-code/utils";
import { withTempHome } from "./helpers/temp-home";
import { loadTestTheme } from "./helpers/test-theme";

const FIXTURE_AGY_BIN = path.resolve(import.meta.dir, "fixtures/agy");

function normalizeRenderedText(text: string): string {
	return text
		.replace(/\x1b\[[0-9;]*m/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

const tempDirs: TempDir[] = [];
let prevCliEnv: string | undefined;

function createTempDir(prefix: string): TempDir {
	const dir = TempDir.createSync(prefix);
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	if (prevCliEnv === undefined) delete process.env[AGY_ACP_CLI_ENV];
	else process.env[AGY_ACP_CLI_ENV] = prevCliEnv;
	prevCliEnv = undefined;
	for (const dir of tempDirs.splice(0)) {
		dir.removeSync();
	}
});

describe("agy provider surface in coding-agent", () => {
	let themeLoaded = false;

	beforeAll(async () => {
		const theme = await loadTestTheme();
		setThemeInstance(theme);
		themeLoaded = true;
	});

	test("validates antigravity-acp in models.yml and preset schemas", () => {
		const modelsResult = ModelsConfigSchema.safeParse({
			providers: {
				agy: {
					baseUrl: "antigravity-acp://local",
					api: "antigravity-acp",
					models: [{ id: "gemini-4-neon", api: "antigravity-acp" }],
				},
			},
		});
		expect(modelsResult.success).toBe(true);

		const presetResult = ModelPresetRegistryPresetsSchema.safeParse({
			schemaVersion: "1.0.0",
			revision: "20261201",
			presets: [
				{
					id: "agy-neon-high",
					provider: "agy",
					name: "Antigravity Gemini 4 Neon",
					api: "antigravity-acp",
					reasoning: true,
					input: ["text", "image"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1_000_000,
					maxTokens: 65_536,
				},
			],
		});
		expect(presetResult.success).toBe(true);
	});

	test("treats agy as credentialless (kNoAuth) before and after sweep, and refreshes on cold qualified lookup", async () => {
		await withTempHome(async () => {
			prevCliEnv = process.env[AGY_ACP_CLI_ENV];
			process.env[AGY_ACP_CLI_ENV] = FIXTURE_AGY_BIN;
			const dir = createTempDir("@agy-registry-");
			const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));

			expect(registry.getRefreshableProviders()).toContain("agy");
			expect(await registry.getApiKeyForProvider("agy")).toBe(kNoAuth);

			// Cold-cache qualified resolution automatically triggers agy ACP discovery
			const refreshed = await refreshMissingQualifiedModelProviders("agy/gemini-4-neon:high", registry);
			expect(refreshed).toBe(true);

			const available = registry.getAvailable();
			const neon = available.find(model => model.provider === "agy" && model.id === "gemini-4-neon");
			expect(neon).toBeDefined();
			expect(neon?.api).toBe("antigravity-acp");
			expect(neon?.reasoning).toBe(true);
			expect(neon?.contextWindow).toBe(AGY_ACP_NEON_CONTEXT_WINDOW);
			expect(getSupportedEfforts(neon!)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
			expect(await registry.getApiKey(neon!)).toBe(kNoAuth);
		});
	});

	test("keeps discovered agy models when an extension source's providers are cleared", async () => {
		await withTempHome(async () => {
			prevCliEnv = process.env[AGY_ACP_CLI_ENV];
			process.env[AGY_ACP_CLI_ENV] = FIXTURE_AGY_BIN;
			const dir = createTempDir("@agy-source-clear-");
			const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
			const extensionSource = "/extensions/runtime-provider.ts";
			registry.registerProvider(
				"runtime-extension-provider",
				{
					baseUrl: "https://runtime-extension.test/v1",
					apiKey: "RUNTIME_EXTENSION_KEY",
					api: "openai-completions",
					models: [
						{
							id: "runtime-model",
							name: "Runtime Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128_000,
							maxTokens: 8_192,
						},
					],
				},
				extensionSource,
			);
			expect(await refreshMissingQualifiedModelProviders("agy/gemini-4-neon:high", registry)).toBe(true);
			expect(registry.find("agy", "gemini-4-neon")).toBeDefined();
			expect(registry.getActiveProviders().some(provider => provider.provider === "agy")).toBe(true);
			const canonicalBefore = registry.getCanonicalId(registry.find("agy", "gemini-4-neon")!);

			// createAgentSession clears every active extension source before re-registering it,
			// on the registry a subagent shares with its parent.
			registry.clearSourceRegistrations(extensionSource);

			expect(registry.find("runtime-extension-provider", "runtime-model")).toBeUndefined();
			const neon = registry.getAvailable().find(model => model.provider === "agy" && model.id === "gemini-4-neon");
			expect(neon?.api).toBe("antigravity-acp");
			expect(registry.getActiveProviders().some(provider => provider.provider === "agy")).toBe(true);
			expect(registry.getCanonicalId(neon!)).toBe(canonicalBefore);
		});
	});

	test("supports /model role assignments (default, executor, architect, planner, critic, all-role-agents) on cold cache with effort levels", async () => {
		await withTempHome(async () => {
			prevCliEnv = process.env[AGY_ACP_CLI_ENV];
			process.env[AGY_ACP_CLI_ENV] = FIXTURE_AGY_BIN;
			const dir = createTempDir("@agy-roles-");
			const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
			const settings = Settings.isolated();

			// Intentionally start on cold cache (no prior refreshProvider call):
			let activeModel: unknown;
			let activeThinking: ThinkingLevel | undefined = ThinkingLevel.Low;
			const outputs: string[] = [];
			const setModelCalls: Array<{ model: { provider: string; id: string }; role?: string; meta?: unknown }> = [];

			const session = {
				sessionId: "agy-role-test",
				credentialSessionId: "agy-cred-session",
				settings,
				modelRegistry: registry,
				model: activeModel as never,
				thinkingLevel: activeThinking,
				getAvailableModels: () => registry.getAvailable(),
				getAgentModelOverrides: () => settings.get("task.agentModelOverrides") ?? {},
				markUserModelSelection: () => {},
				setModel: vi.fn(
					async (
						model: { provider: string; id: string },
						role?: string,
						meta?: { assignments?: Map<string, string>; thinkingLevel?: unknown },
					) => {
						setModelCalls.push({ model, role, meta });
						activeModel = model;
						const defaultAssignment = meta?.assignments?.get("default");
						if (role === "default" && defaultAssignment) {
							settings.setModelRole("default", defaultAssignment);
						}
						if (meta?.assignments) {
							const nextOverrides = { ...(settings.get("task.agentModelOverrides") ?? {}) } as Record<
								string,
								string
							>;
							for (const [target, val] of meta.assignments.entries()) {
								if (target !== "default") nextOverrides[target] = val;
							}
							settings.set("task.agentModelOverrides", nextOverrides);
						}
					},
				),
				setThinkingLevelForControl: vi.fn(async (level: ThinkingLevel) => {
					activeThinking = level;
				}),
			};

			const runtime = {
				session: session as never,
				sessionManager: { getCwd: () => dir.path() } as never,
				settings,
				cwd: dir.path(),
				output: (text: string) => {
					outputs.push(text);
				},
				refreshCommands: () => {},
				reloadPlugins: async () => {},
				notifyTitleChanged: () => {},
				notifyConfigChanged: () => {},
			};

			// 1. Default role on completely cold cache triggers online discovery automatically
			await executeAcpBuiltinSlashCommand("/model default agy/gemini-4-neon:high", runtime);
			expect(setModelCalls.length).toBe(1);
			expect(setModelCalls[0]?.model.provider).toBe("agy");
			expect(setModelCalls[0]?.model.id).toBe("gemini-4-neon");
			expect(settings.getModelRole("default")).toBe("agy/gemini-4-neon:high");

			// 2. Role subagents (executor, architect, planner, critic)
			await executeAcpBuiltinSlashCommand("/model executor agy/gemini-4-carbon:medium", runtime);
			await executeAcpBuiltinSlashCommand("/model architect agy/gemini-4-neon:xhigh", runtime);
			await executeAcpBuiltinSlashCommand("/model planner agy/gemini-pro-orchestrator-neon", runtime);
			await executeAcpBuiltinSlashCommand("/model critic agy/claude-opus-5-5:high", runtime);

			const overrides = settings.get("task.agentModelOverrides") as Record<string, string>;
			expect(overrides.executor).toBe("agy/gemini-4-carbon:medium");
			expect(overrides.architect).toBe("agy/gemini-4-neon:xhigh");
			expect(overrides.planner).toBe("agy/gemini-pro-orchestrator-neon");
			expect(overrides.critic).toBe("agy/claude-opus-5-5:high");

			// 3. `/model all-role-agents agy/gemini-4-neon:high` updates role agents without touching image
			settings.setModelRole("image", "openai/gpt-image-1");
			await executeAcpBuiltinSlashCommand("/model all-role-agents agy/gemini-4-neon:high", runtime);
			const allOverrides = settings.get("task.agentModelOverrides") as Record<string, string>;
			expect(settings.getModelRole("default")).toBe("agy/gemini-4-neon:high");
			expect(settings.getModelRole("image")).toBe("openai/gpt-image-1");
			expect(allOverrides.executor).toBe("agy/gemini-4-neon:high");
			expect(allOverrides.architect).toBe("agy/gemini-4-neon:high");
			expect(allOverrides.planner).toBe("agy/gemini-4-neon:high");
			expect(allOverrides.critic).toBe("agy/gemini-4-neon:high");
			expect(allOverrides.image).toBeUndefined();
		});
	});

	test("ModelSelectorComponent displays AGY tab and role assignment menu", async () => {
		expect(themeLoaded).toBe(true);
		await withTempHome(async () => {
			prevCliEnv = process.env[AGY_ACP_CLI_ENV];
			process.env[AGY_ACP_CLI_ENV] = FIXTURE_AGY_BIN;
			const dir = createTempDir("@agy-selector-");
			const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
			const modelsYml = path.join(dir.path(), "models.yml");
			fs.writeFileSync(modelsYml, "providers: {}\n");
			const registry = new ModelRegistry(auth, modelsYml);
			await registry.refreshProvider("agy", "online");
			const available = registry.getAvailable().filter(model => model.provider === "agy");
			expect(available.length).toBeGreaterThan(0);

			const neon = available.find(model => model.id === "gemini-4-neon") ?? available[0]!;
			const settings = Settings.isolated({
				modelRoles: { default: "agy/gemini-4-neon:high" },
			});
			const ui = { requestRender: vi.fn(() => {}) } as unknown as TUI;
			const selector = new ModelSelectorComponent(
				ui,
				neon,
				settings,
				registry,
				[{ model: neon }],
				() => {},
				() => {},
			);
			await Bun.sleep(0);
			selector.handleInput("\n");
			const rendered = normalizeRenderedText(selector.render(240).join("\n"));
			expect(rendered).toContain("AGY");
			expect(rendered).toContain("Set as DEFAULT (Default)");
			expect(rendered).toContain("Set as EXECUTOR (Executor)");
			expect(rendered).toContain("Set as ARCHITECT (Architect)");
			expect(rendered).toContain("Set as PLANNER (Planner)");
			expect(rendered).toContain("Set as CRITIC (Critic)");
		});
	});

	test("updates session model contextWindow from runtime usage_update.size unless overridden in models.yml", async () => {
		await withTempHome(async () => {
			prevCliEnv = process.env[AGY_ACP_CLI_ENV];
			process.env[AGY_ACP_CLI_ENV] = FIXTURE_AGY_BIN;

			// 1. Without a models.yml override, runtime usage_update.size updates session.model.contextWindow
			const dirDefault = createTempDir("@agy-ctx-session-default-");
			const authDefault = await AuthStorage.create(path.join(dirDefault.path(), "auth.db"));
			const modelsYmlDefault = path.join(dirDefault.path(), "models.yml");
			fs.writeFileSync(modelsYmlDefault, "providers: {}\n");
			const registryDefault = new ModelRegistry(authDefault, modelsYmlDefault);
			await registryDefault.refreshProvider("agy", "online");
			const neonDefault = registryDefault.find("agy", "gemini-4-neon");
			expect(neonDefault).toBeDefined();
			expect(neonDefault?.contextWindow).toBe(AGY_ACP_NEON_CONTEXT_WINDOW);
			expect(registryDefault.hasContextWindowOverride(neonDefault!)).toBe(false);

			const { session: defaultSession } = await createAgentSession({
				cwd: dirDefault.path(),
				agentDir: dirDefault.path(),
				authStorage: authDefault,
				modelRegistry: registryDefault,
				settings: Settings.isolated({ "bash.autoBackground.enabled": false }),
				agentRegistry: new AgentRegistry(),
				model: neonDefault,
				sessionManager: SessionManager.inMemory(dirDefault.path()),
				disableExtensionDiscovery: true,
				toolNames: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				workspaceTree: {
					rootPath: dirDefault.path(),
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			try {
				await defaultSession.prompt("[usage-size:1000000]");
				expect(defaultSession.model?.contextWindow).toBe(1_000_000);
				expect(defaultSession.getContextUsage()?.contextWindow).toBe(1_000_000);
			} finally {
				await defaultSession.dispose();
				authDefault.close();
			}

			// 2. With an explicit models.yml contextWindow override, runtime usage_update.size does not overwrite it
			const dirOverride = createTempDir("@agy-ctx-session-override-");
			const authOverride = await AuthStorage.create(path.join(dirOverride.path(), "auth.db"));
			const modelsYmlOverride = path.join(dirOverride.path(), "models.yml");
			fs.writeFileSync(
				modelsYmlOverride,
				[
					"providers:",
					"  agy:",
					"    modelOverrides:",
					"      gemini-4-neon:",
					"        contextWindow: 300000",
					"",
				].join("\n"),
			);
			const registryOverride = new ModelRegistry(authOverride, modelsYmlOverride);
			await registryOverride.refreshProvider("agy", "online");
			const neonOverride = registryOverride.find("agy", "gemini-4-neon");
			expect(neonOverride).toBeDefined();
			expect(neonOverride?.contextWindow).toBe(300_000);
			expect(registryOverride.hasContextWindowOverride(neonOverride!)).toBe(true);

			const { session: overrideSession } = await createAgentSession({
				cwd: dirOverride.path(),
				agentDir: dirOverride.path(),
				authStorage: authOverride,
				modelRegistry: registryOverride,
				settings: Settings.isolated({ "bash.autoBackground.enabled": false }),
				agentRegistry: new AgentRegistry(),
				model: neonOverride,
				sessionManager: SessionManager.inMemory(dirOverride.path()),
				disableExtensionDiscovery: true,
				toolNames: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				workspaceTree: {
					rootPath: dirOverride.path(),
					rendered: "",
					truncated: false,
					totalLines: 0,
					agentsMdFiles: [],
				},
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			try {
				await overrideSession.prompt("[usage-size:1000000]");
				expect(overrideSession.model?.contextWindow).toBe(300_000);
				expect(overrideSession.getContextUsage()?.contextWindow).toBe(300_000);
			} finally {
				await overrideSession.dispose();
				authOverride.close();
			}
		});
	});
});
