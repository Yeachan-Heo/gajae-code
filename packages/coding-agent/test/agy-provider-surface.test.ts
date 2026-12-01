import { afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ThinkingLevel } from "@gajae-code/agent-core";
import { Effort } from "@gajae-code/ai";
import { getSupportedEfforts } from "@gajae-code/ai/model-thinking";
import { AGY_ACP_CLI_ENV } from "@gajae-code/ai/providers/antigravity-acp";
import { ModelPresetRegistryPresetsSchema } from "@gajae-code/coding-agent/config/model-preset-registry";
import { kNoAuth, ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { refreshMissingQualifiedModelProviders } from "@gajae-code/coding-agent/config/model-resolver";
import { ModelsConfigSchema } from "@gajae-code/coding-agent/config/models-config-schema";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { ModelSelectorComponent } from "@gajae-code/coding-agent/modes/components/model-selector";
import { setThemeInstance } from "@gajae-code/coding-agent/modes/theme/theme";
import { executeAcpBuiltinSlashCommand } from "@gajae-code/coding-agent/sdk";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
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
			expect(getSupportedEfforts(neon!)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh]);
			expect(await registry.getApiKey(neon!)).toBe(kNoAuth);
		});
	});

	test("supports /model role assignments (default, executor, architect, planner, critic, all) on cold cache with effort levels", async () => {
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

			// 3. `/model all-targets agy/gemini-4-neon:high` binds all role slots together
			await executeAcpBuiltinSlashCommand("/model all-targets agy/gemini-4-neon:high", runtime);
			const allOverrides = settings.get("task.agentModelOverrides") as Record<string, string>;
			expect(settings.getModelRole("default")).toBe("agy/gemini-4-neon:high");
			expect(allOverrides.executor).toBe("agy/gemini-4-neon:high");
			expect(allOverrides.architect).toBe("agy/gemini-4-neon:high");
			expect(allOverrides.planner).toBe("agy/gemini-4-neon:high");
			expect(allOverrides.critic).toBe("agy/gemini-4-neon:high");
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
});
