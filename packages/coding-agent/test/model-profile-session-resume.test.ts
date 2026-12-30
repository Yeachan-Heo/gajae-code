import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@gajae-code/agent-core";
import type { Model } from "@gajae-code/ai";
import { activateModelProfile } from "@gajae-code/coding-agent/config/model-profile-activation";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { logger, TempDir } from "@gajae-code/utils";
import { applyStartupModelProfilesForRoot } from "../src/main";

describe("session-owned model profile state", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let modelsPath: string;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@gjc-session-profile-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		modelsPath = path.join(tempDir.path(), "models.yml");
		fs.writeFileSync(
			modelsPath,
			`profiles:
  session-a:
    required_providers: [anthropic]
    model_mapping:
      default: anthropic/claude-sonnet-4-5
      executor: anthropic/claude-opus-5-6
      planner: anthropic/claude-sonnet-4-6
      critic: anthropic/claude-sonnet-4-5
      architect: anthropic/claude-opus-5-6
  session-b:
    required_providers: [anthropic]
    model_mapping:
      default: anthropic/claude-sonnet-4-6
      executor: anthropic/claude-sonnet-4-5
      planner: anthropic/claude-opus-5-6
      critic: anthropic/claude-opus-5-6
      architect: anthropic/claude-sonnet-4-5
`,
		);
		modelRegistry = new ModelRegistry(authStorage, modelsPath);
	});

	afterEach(async () => {
		authStorage.close();
		tempDir.removeSync();
	});

	function resolveModel(id: string): Model {
		const model = modelRegistry.find("anthropic", id);
		if (!model) throw new Error(`Missing fixture model: ${id}`);
		return model;
	}

	function isolatedSettings(initial: Parameters<typeof Settings.isolated>[0] = { "compaction.enabled": false }) {
		return Settings.isolated(initial);
	}

	function makeSession(
		model: Model,
		settings: Settings,
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path()),
	): AgentSession {
		return new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings,
			modelRegistry,
		});
	}

	async function createSavedSession(profileName: "session-a" | "session-b") {
		const sonnet = resolveModel("claude-sonnet-4-5");
		const opus = resolveModel("claude-opus-5-6");
		const settings = isolatedSettings();
		settings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		expect(settings.getGlobal("task.agentModelOverrides")).toEqual({ critic: "anthropic/claude-sonnet-4-6" });
		const session = makeSession(sonnet, settings);
		await session.setModel(sonnet, "default", {
			cause: "restore",
			selector: "anthropic/claude-sonnet-4-5",
			thinkingLevel: ThinkingLevel.Off,
		});
		await activateModelProfile(
			{
				session,
				modelRegistry,
				settings,
				profileName,
			},
			{ persistDefault: false },
		);
		session.setSessionModelRoleAssignments(new Map([["critic", "anthropic/claude-sonnet-4-5:high" as const]]));
		await session.setModel(opus, "default", {
			cause: "user-selection",
			selector: "anthropic/claude-opus-5-6",
			thinkingLevel: ThinkingLevel.Low,
		});
		const file = session.sessionFile;
		if (!file) throw new Error("Expected persisted session file");
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		return { session, settings, file, model: opus };
	}

	it("keeps a cleared session role cleared across resume even when global settings set that role", async () => {
		const saved = await createSavedSession("session-a");
		saved.session.setSessionModelRoleAssignments(new Map([["critic", null]]));
		expect(saved.settings.get("task.agentModelOverrides").critic).toEqual([]);
		expect(saved.settings.getGlobal("task.agentModelOverrides")?.critic).toBe("anthropic/claude-sonnet-4-6");
		expect(
			saved.session.sessionManager.buildSessionContext().sessionModelProfileState?.roleOverrides.agentModelOverrides
				.critic,
		).toEqual([]);
		await saved.session.sessionManager.flush();
		const settings = isolatedSettings();
		settings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const opened = await SessionManager.open(saved.file);
		expect(opened.buildSessionContext().sessionModelProfileState?.roleOverrides.agentModelOverrides.critic).toEqual(
			[],
		);
		const reopened = makeSession(resolveModel("claude-sonnet-4-6"), settings);
		try {
			expect(await reopened.switchSession(saved.file)).toBe(true);
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(settings.get("task.agentModelOverrides").critic).toEqual([]);
			expect(reopened.getAgentModelOverrides().critic).toEqual([]);
			expect(settings.getGlobal("task.agentModelOverrides")?.critic).toBe("anthropic/claude-sonnet-4-6");
		} finally {
			await reopened.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("restores a session-only preset and edits across /resume without touching global settings", async () => {
		const saved = await createSavedSession("session-a");
		const sourceSettings = isolatedSettings();
		sourceSettings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const source = makeSession(resolveModel("claude-sonnet-4-6"), sourceSettings);
		try {
			expect(await source.switchSession(saved.file)).toBe(true);
			expect(source.getActiveModelProfile()).toBe("session-a");
			expect(source.settings.get("task.agentModelOverrides")).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
			expect(source.settings.get("modelRoles").default).toContain("anthropic/claude-opus-5-6");
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(source.thinkingLevel).toBe(ThinkingLevel.Low);
			expect(sourceSettings.getGlobal("modelProfile.default")).toBeUndefined();
			expect(sourceSettings.getGlobal("task.agentModelOverrides")).toEqual({
				critic: "anthropic/claude-sonnet-4-6",
			});
			expect(saved.settings.getGlobal("modelProfile.default")).toBeUndefined();
		} finally {
			await source.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await sourceSettings.close();
		}
	});

	it("restores a session-only preset on cold startup", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		settings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const manager = await SessionManager.open(saved.file);
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				settings,
				sessionManager: manager,
				agentId: `resume-cold-${crypto.randomUUID()}`,
				agentRegistry: new AgentRegistry(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			try {
				expect(created.session.getActiveModelProfile()).toBe("session-a");
				expect(created.session.getConfiguredModelChainState("default")?.identity).toBe("session-a");
				expect(settings.get("task.agentModelOverrides")).toMatchObject({
					executor: "anthropic/claude-opus-5-6",
					critic: "anthropic/claude-sonnet-4-5:high",
				});
				expect(settings.get("modelRoles").default).toContain("anthropic/claude-opus-5-6");
				expect(created.session.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
				expect(settings.getGlobal("modelProfile.default")).toBeUndefined();
				expect(settings.getGlobal("task.agentModelOverrides")).toEqual({
					critic: "anthropic/claude-sonnet-4-6",
				});
			} finally {
				await created.session.dispose();
			}
		} finally {
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("persists role and reasoning edits on top of a session preset without leaking globally", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		settings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const manager = await SessionManager.open(saved.file);
		let reopened: AgentSession | undefined;
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				settings,
				sessionManager: manager,
				agentId: `resume-edit-${crypto.randomUUID()}`,
				agentRegistry: new AgentRegistry(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			reopened = created.session;
			const beforeModel = reopened.model;
			const beforeThinking = reopened.thinkingLevel;
			await reopened.setSessionModelRoleAssignments(new Map([["critic", ["anthropic/claude-sonnet-4-6:max"]]]));
			await reopened.setSessionModelRoleAssignments(new Map([["default", ["anthropic/claude-opus-5-6:high"]]]));
			expect(settings.get("task.agentModelOverrides").critic).toBe("anthropic/claude-sonnet-4-6:max");
			expect(reopened.getAgentModelOverrides().critic).toBe("anthropic/claude-sonnet-4-6:max");
			expect(reopened.model).toEqual(beforeModel);
			expect(reopened.thinkingLevel).toBe(beforeThinking);
			await reopened.setThinkingLevelForSession(ThinkingLevel.High);
			expect(settings.getGlobal("task.agentModelOverrides")).toEqual({ critic: "anthropic/claude-sonnet-4-6" });
			expect(settings.getGlobal("modelRoles")).toBeUndefined();
			const file = reopened.sessionFile;
			await reopened.sessionManager.flush();
			expect(file).toBeDefined();

			const switchSettings = isolatedSettings();
			switchSettings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
			const switched = makeSession(resolveModel("claude-sonnet-4-6"), switchSettings);
			try {
				expect(await switched.switchSession(file!)).toBe(true);
				expect(switched.getActiveModelProfile()).toBe("session-a");
				expect(switchSettings.get("task.agentModelOverrides").critic).toBe("anthropic/claude-sonnet-4-6:max");
				expect(switchSettings.get("modelRoles").default).toContain("anthropic/claude-opus-5-6:high");
				expect(switched.thinkingLevel).toBe(ThinkingLevel.High);
				expect(switchSettings.getGlobal("task.agentModelOverrides")).toEqual({
					critic: "anthropic/claude-sonnet-4-6",
				});
				expect(switchSettings.getGlobal("modelRoles")).toBeUndefined();
			} finally {
				await switched.dispose();
				await switchSettings.close();
			}
		} finally {
			await reopened?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("keeps saved session choices when the preset definition was edited", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		const editedPath = path.join(tempDir.path(), "models-edited.yml");
		fs.writeFileSync(
			editedPath,
			`profiles:
  session-a:
    required_providers: [anthropic]
    model_mapping:
      default: anthropic/claude-sonnet-4-6
      executor: anthropic/claude-sonnet-4-6
      planner: anthropic/claude-sonnet-4-5
      critic: anthropic/claude-sonnet-4-6
      architect: anthropic/claude-sonnet-4-5
`,
		);
		const editedRegistry = new ModelRegistry(authStorage, editedPath);
		const manager = await SessionManager.open(saved.file);
		let reopened: AgentSession | undefined;
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry: editedRegistry,
				settings,
				sessionManager: manager,
				agentId: `resume-edited-${crypto.randomUUID()}`,
				agentRegistry: new AgentRegistry(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			reopened = created.session;
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(settings.get("task.agentModelOverrides")).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
			expect(reopened.configWarnings.some(warning => warning.includes("changed"))).toBe(true);
			expect(settings.getGlobal("modelProfile.default")).toBeUndefined();
		} finally {
			await reopened?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("keeps saved session choices and warns when the preset has no usable credentials", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		const unauthenticated = await AuthStorage.create(path.join(tempDir.path(), "empty-auth.db"));
		const unauthenticatedRegistry = new ModelRegistry(unauthenticated, modelsPath);
		const manager = await SessionManager.open(saved.file);
		let reopened: AgentSession | undefined;
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage: unauthenticated,
				modelRegistry: unauthenticatedRegistry,
				settings,
				sessionManager: manager,
				agentId: `resume-noauth-${crypto.randomUUID()}`,
				agentRegistry: new AgentRegistry(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			reopened = created.session;
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(reopened.getUnavailableModelProfile()).toBe("session-a");
			expect(settings.get("task.agentModelOverrides")).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
			expect(reopened.configWarnings.some(warning => warning.includes("unavailable"))).toBe(true);
		} finally {
			await reopened?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
			unauthenticated.close();
		}
	});

	it("preserves session preset state and default chain across clearContext", async () => {
		const saved = await createSavedSession("session-a");
		try {
			await saved.session.clearContext();
			await saved.session.sessionManager.ensureOnDisk();
			await saved.session.sessionManager.flush();
			const settings = isolatedSettings();
			settings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
			const switched = makeSession(resolveModel("claude-sonnet-4-6"), settings);
			try {
				expect(await switched.switchSession(saved.file)).toBe(true);
				expect(switched.getActiveModelProfile()).toBe("session-a");
				expect(settings.get("task.agentModelOverrides")).toMatchObject({
					executor: "anthropic/claude-opus-5-6",
					critic: "anthropic/claude-sonnet-4-5:high",
				});
				expect(switched.getConfiguredModelChain("default")).toEqual(["anthropic/claude-opus-5-6:low"]);
				expect(switched.getConfiguredModelChainState("default")).toMatchObject({
					identity: "session-a",
					origin: "profile-activation",
				});
			} finally {
				await switched.dispose();
				await settings.close();
			}
		} finally {
			await saved.session.dispose();
			await saved.settings.close();
		}
	});

	it("clears the saved session preset after a plain default model replaces a global preset", async () => {
		const sonnet = resolveModel("claude-sonnet-4-5");
		const plain = resolveModel("claude-sonnet-4-6");
		const settings = isolatedSettings();
		const session = makeSession(sonnet, settings);
		try {
			await session.setModel(sonnet, "default", {
				cause: "restore",
				selector: "anthropic/claude-sonnet-4-5",
				thinkingLevel: ThinkingLevel.Off,
			});
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: true },
			);
			session.setSessionModelRoleAssignments(new Map([["critic", "anthropic/claude-sonnet-4-5:high" as const]]));
			await session.setModel(plain, "default", {
				cause: "user-selection",
				selector: "anthropic/claude-sonnet-4-6",
				thinkingLevel: ThinkingLevel.Off,
			});
			const file = session.sessionFile;
			if (!file) throw new Error("Expected persisted session file");
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			const nextSettings = isolatedSettings();
			nextSettings.set("modelProfile.default", "session-b");
			const reopened = makeSession(plain, nextSettings);
			try {
				expect(await reopened.switchSession(file)).toBe(true);
				expect(reopened.getActiveModelProfile()).toBeUndefined();
				expect(reopened.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
				expect(nextSettings.get("task.agentModelOverrides")).not.toHaveProperty("executor");
				expect(nextSettings.get("modelRoles")).not.toHaveProperty("critic");
			} finally {
				await reopened.dispose();
				await nextSettings.close();
			}
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("keeps session-only model choices when startup sees a global default preset", async () => {
		const sonnet = resolveModel("claude-sonnet-4-5");
		const plain = resolveModel("claude-sonnet-4-6");
		const sessionSettings = isolatedSettings();
		const session = makeSession(sonnet, sessionSettings);
		let file: string | undefined;
		let reopened: AgentSession | undefined;
		let settings: Settings | undefined;
		try {
			session.sessionManager.appendModelChange("anthropic/claude-sonnet-4-5", "default");
			await session.setModel(plain, "default", {
				cause: "user-selection",
				selector: "anthropic/claude-sonnet-4-6",
				thinkingLevel: ThinkingLevel.Off,
			});
			file = session.sessionFile;
			if (!file) throw new Error("Expected persisted session file");
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			settings = isolatedSettings();
			settings.set("modelProfile.default", "session-a");
			const manager = await SessionManager.open(file);
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				settings,
				sessionManager: manager,
				agentId: `resume-plain-${crypto.randomUUID()}`,
				agentRegistry: new AgentRegistry(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			reopened = created.session;
			expect(reopened.getConfiguredModelChainState("default")?.origin).toBe("model_selection");
			await applyStartupModelProfilesForRoot({
				session: reopened,
				settings,
				modelRegistry,
				parsedArgs: { default: undefined, model: undefined, mpreset: undefined, thinking: undefined } as never,
				isInteractive: false,
				hasInteractiveTerminal: false,
				initialMessage: undefined,
				initialMessages: [],
				resumeAction: undefined,
			});
			expect(reopened.getActiveModelProfile()).toBeUndefined();
			expect(reopened.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(settings.get("task.agentModelOverrides")).not.toHaveProperty("executor");
		} finally {
			await reopened?.dispose();
			await session.dispose();
			await sessionSettings.close();
			await settings?.close();
		}
	});

	it("logs a warning when a saved session profile state entry is unreadable", async () => {
		const session = makeSession(resolveModel("claude-sonnet-4-5"), isolatedSettings());
		try {
			const file = session.sessionFile;
			if (!file) throw new Error("Expected persisted session file");
			session.sessionManager.appendCustomEntry("session_model_profile_state", {
				version: 99,
				preset: "broken",
			});
			await session.sessionManager.ensureOnDisk();
			await session.sessionManager.flush();
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			try {
				const manager = await SessionManager.open(file);
				manager.buildSessionContext();
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining("session_model_profile_state"),
					expect.anything(),
				);
			} finally {
				warn.mockRestore();
			}
		} finally {
			await session.dispose();
		}
	});

	it("keeps the saved session preset and roles when the preset definition disappears", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		settings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const removedPath = path.join(tempDir.path(), "models-missing.yml");
		fs.writeFileSync(removedPath, "profiles: {}\n");
		const missingRegistry = new ModelRegistry(authStorage, removedPath);
		const manager = await SessionManager.open(saved.file);
		let reopened: AgentSession | undefined;
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry: missingRegistry,
				settings,
				sessionManager: manager,
				agentId: `resume-missing-${crypto.randomUUID()}`,
				agentRegistry: new AgentRegistry(),
				disableExtensionDiscovery: true,
				extensions: [],
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				toolNames: [],
				skipPythonPreflight: true,
				deferOptionalModelRefresh: true,
			});
			reopened = created.session;
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(reopened.getUnavailableModelProfile()).toBe("session-a");
			expect(settings.get("task.agentModelOverrides")).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
			expect(reopened.configWarnings.some(warning => warning.includes("session-a"))).toBe(true);
			expect(settings.getGlobal("modelProfile.default")).toBeUndefined();
		} finally {
			await reopened?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});
});
