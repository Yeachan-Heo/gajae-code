import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentTool, ThinkingLevel } from "@gajae-code/agent-core";
import type { Model } from "@gajae-code/ai";
import {
	activateModelProfile,
	materializeActiveModelProfileAssignments,
} from "@gajae-code/coding-agent/config/model-profile-activation";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { CustomTool } from "@gajae-code/coding-agent/extensibility/custom-tools/types";
import { ModelSelectorComponent } from "@gajae-code/coding-agent/modes/components/model-selector";
import { setThemeInstance, theme } from "@gajae-code/coding-agent/modes/theme/theme";
import { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import {
	createAgentSession,
	createEmbeddedAgentSession,
	type EmbeddedAgentSessionResult,
} from "@gajae-code/coding-agent/sdk";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionAppendPersistenceError, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { resolveImageRoleModel } from "@gajae-code/coding-agent/tools/image-gen";
import type { TUI } from "@gajae-code/tui";
import { logger, TempDir } from "@gajae-code/utils";
import { YAML } from "bun";
import * as z from "zod/v4";
import { applyStartupModelProfiles, applyStartupModelProfilesForRoot } from "../src/main";
import { createSdkPreferenceControls, type SdkPreferenceControls } from "../src/sdk/preference-controls";
import { ManagedCommittedMutationError } from "../src/session/internal/managed-session-storage";
import { loadTestTheme } from "./helpers/test-theme";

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
		await Bun.write(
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
  role-only-a:
    required_providers: [anthropic]
    model_mapping:
      executor: anthropic/claude-sonnet-4-6
      planner: anthropic/claude-opus-5-6
      critic: anthropic/claude-opus-5-6
      architect: anthropic/claude-sonnet-4-5
  role-only-b:
    required_providers: [anthropic]
    model_mapping:
      executor: anthropic/claude-opus-5-6
      planner: anthropic/claude-sonnet-4-6
      critic: anthropic/claude-sonnet-4-5
      architect: anthropic/claude-opus-5-6
  default-only:
    required_providers: [anthropic]
    model_mapping:
      default: anthropic/claude-sonnet-4-5
  blocked-default:
    required_providers: [openai]
    model_mapping:
      default: openai/gpt-4o-mini
      executor: openai/gpt-4o-mini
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

	async function cold(
		settings: Settings,
		file?: string,
		mpreset?: string,
		startupModel?: Model,
		registry: ModelRegistry = modelRegistry,
		options?: { toolNames?: string[]; credentialSessionId?: string; customTools?: CustomTool[] },
	) {
		const manager = file ? await SessionManager.open(file) : SessionManager.create(tempDir.path(), tempDir.path());
		const created = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: registry,
			settings,
			...(startupModel ? { model: startupModel } : {}),
			...(options?.credentialSessionId ? { credentialSessionId: options.credentialSessionId } : {}),
			...(options?.customTools ? { customTools: options.customTools } : {}),
			sessionManager: manager,
			agentId: `profile-resume-${crypto.randomUUID()}`,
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
			toolNames: options?.toolNames ?? [],
			skipPythonPreflight: true,
			deferOptionalModelRefresh: true,
		});
		await applyStartupModelProfilesForRoot({
			session: created.session,
			settings,
			modelRegistry: registry,
			parsedArgs: {
				default: undefined,
				model: startupModel ? `${startupModel.provider}/${startupModel.id}` : undefined,
				mpreset,
				thinking: undefined,
			} as never,
			startupModel,
			isInteractive: false,
			hasInteractiveTerminal: false,
			initialMessage: undefined,
			initialMessages: [],
			resumeAction: undefined,
		});
		return created.session;
	}

	async function coldResumeWithDiscoveredTools(settings: Settings, file: string, registry: ModelRegistry) {
		const manager = await SessionManager.open(file);
		const created = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: registry,
			settings,
			sessionManager: manager,
			agentId: `profile-resume-tools-${crypto.randomUUID()}`,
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
			skipPythonPreflight: true,
			deferOptionalModelRefresh: true,
		});
		return created.session;
	}

	async function saveVendorSplitSession(profileName: string, modelsFileName: string) {
		const modelsFile = path.join(tempDir.path(), modelsFileName);
		await Bun.write(
			modelsFile,
			`profiles:
  ${profileName}:
    required_providers: [openai, anthropic]
    model_mapping:
      default: openai/gpt-4o-mini
      executor: openai/gpt-4o-mini
      planner: openai/gpt-4o-mini
`,
		);
		const registry = new ModelRegistry(authStorage, modelsFile);
		const sessionDir = path.join(tempDir.path(), `${profileName}-sessions`);
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		const profileState = {
			version: 1 as const,
			preset: profileName,
			sessionScoped: true,
			presetRoles: {
				defaultSelector: "openai/gpt-4o-mini",
				modelRoles: {},
				agentModelOverrides: {
					executor: "openai/gpt-4o-mini",
					planner: "openai/gpt-4o-mini",
				},
			},
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		};
		savedManager.appendSessionModelProfileState(profileState);
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["openai/gpt-4o-mini"],
			origin: "profile-activation",
			identity: profileName,
			explicitHead: true,
			sessionModelProfileState: profileState,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected saved vendor-split session file");
		await savedManager.close();
		return { registry, sessionFile };
	}

	async function saveFile(session: AgentSession): Promise<string> {
		await session.sessionManager.ensureOnDisk();
		await session.sessionManager.flush();
		const file = session.sessionFile;
		if (!file) throw new Error("Expected persisted session file");
		return file;
	}

	async function openColdSession(
		settings: Settings,
		options: { cwd?: string; agentDir?: string; file?: string; startupModel?: Model } = {},
	): Promise<AgentSession> {
		const cwd = options.cwd ?? tempDir.path();
		const agentDir = options.agentDir ?? tempDir.path();
		const manager = options.file
			? await SessionManager.open(options.file)
			: SessionManager.create(cwd, SessionManager.managedDestination(cwd, agentDir));
		const created = await createAgentSession({
			cwd,
			agentDir,
			authStorage,
			modelRegistry,
			settings,
			...(options.startupModel ? { model: options.startupModel } : {}),
			sessionManager: manager,
			agentId: `profile-regression-${crypto.randomUUID()}`,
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
		return created.session;
	}

	async function applyStartupProfiles(session: AgentSession, settings: Settings, startupModel?: Model) {
		await applyStartupModelProfiles({
			session,
			settings,
			modelRegistry,
			parsedArgs: {
				default: undefined,
				model: startupModel ? `${startupModel.provider}/${startupModel.id}` : undefined,
				mpreset: undefined,
				thinking: undefined,
			} as never,
			startupModel,
			startupThinkingLevel: undefined,
		});
	}

	async function saveStartupOverrideSession(
		settings: Settings,
		model: Model,
		options: { cwd?: string; agentDir?: string } = {},
	): Promise<string> {
		const session = await openColdSession(settings, { ...options, startupModel: model });
		try {
			await applyStartupProfiles(session, settings, model);
			return await saveFile(session);
		} finally {
			await session.dispose();
		}
	}

	async function durableProjectWorkspace(projectDefault: string, globalDefault: string) {
		const root = tempDir.path();
		const cwd = path.join(root, "workspace");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(cwd, ".gjc"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(
			path.join(cwd, ".gjc", "settings.json"),
			JSON.stringify({ modelProfile: { default: projectDefault } }),
		);
		const configPath = path.join(agentDir, "config.yml");
		await Bun.write(
			configPath,
			YAML.stringify({
				compaction: { enabled: false },
				startup: { networkPrewarm: false },
				modelProfile: { default: globalDefault },
			}),
		);
		await Bun.write(path.join(agentDir, "models.yml"), await Bun.file(modelsPath).text());
		return { cwd, agentDir, configPath };
	}

	function captureStderr() {
		const chunks: string[] = [];
		const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		}) as never);
		return { chunks, restore: () => spy.mockRestore() };
	}

	async function embeddedResume(file: string, profileDefault?: string) {
		await Bun.write(
			path.join(tempDir.path(), "config.yml"),
			YAML.stringify({
				...(profileDefault ? { modelProfile: { default: profileDefault } } : {}),
				compaction: { enabled: false },
			}),
		);
		return await createEmbeddedAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			storage: { directory: path.dirname(file), file },
			systemPrompt: ["Test"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
			toolNames: [],
			skipPythonPreflight: true,
		});
	}

	function initialState(profile?: string) {
		const settings = isolatedSettings();
		if (profile) settings.set("modelProfile.default", profile);
		return settings;
	}

	function assertProfileState(
		session: AgentSession,
		settings: Settings,
		expected: {
			preset?: string;
			model?: string;
			executor?: string;
			planner?: string;
			critic?: string;
			global?: string;
		},
	) {
		const roles = settings.get("task.agentModelOverrides") as Record<string, unknown> | undefined;
		expect(session.getActiveModelProfile()).toBe(expected.preset);
		expect(session.model?.id).toBe(expected.model);
		expect(roles?.executor).toBe(expected.executor);
		expect(roles?.planner).toBe(expected.planner);
		expect(roles?.critic).toBe(expected.critic);
		expect(settings.getGlobal("modelProfile.default")).toBe(expected.global);
	}

	const profileA = {
		preset: "session-a",
		model: "claude-sonnet-4-5",
		executor: "anthropic/claude-opus-5-6",
		planner: "anthropic/claude-sonnet-4-6",
		critic: "anthropic/claude-sonnet-4-5",
	};
	const profileB = {
		preset: "session-b",
		model: "claude-sonnet-4-6",
		executor: "anthropic/claude-sonnet-4-5",
		planner: "anthropic/claude-opus-5-6",
		critic: "anthropic/claude-opus-5-6",
	};

	it("matches probe cases 1-3: global preset startup, resume, and global changes", async () => {
		const s1 = initialState("session-b");
		const a = await cold(s1);
		try {
			assertProfileState(a, s1, { ...profileB, global: "session-b" });
			const file = await saveFile(a);
			await a.dispose();
			const s2 = initialState("session-b");
			const b = await cold(s2, file);
			try {
				assertProfileState(b, s2, { ...profileB, global: "session-b" });
			} finally {
				await b.dispose();
				await s2.close();
			}
			const s3 = initialState("session-a");
			const c = await cold(s3, file);
			try {
				assertProfileState(c, s3, { ...profileA, global: "session-a" });
			} finally {
				await c.dispose();
				await s3.close();
			}
		} finally {
			await s1.close();
		}
	});

	it("matches probe cases 4-5: preset picked as default", async () => {
		const s1 = initialState();
		const a = await cold(s1);
		try {
			await activateModelProfile(
				{ session: a, modelRegistry, settings: s1, profileName: "session-a" },
				{ persistDefault: true },
			);
			assertProfileState(a, s1, { ...profileA, global: "session-a" });
			const file = await saveFile(a);
			await a.dispose();
			const s2 = initialState("session-a");
			const b = await cold(s2, file);
			try {
				assertProfileState(b, s2, { ...profileA, global: "session-a" });
			} finally {
				await b.dispose();
				await s2.close();
			}
		} finally {
			await s1.close();
		}
	});

	it("matches probe cases 6-13: two sessions, switch, resume, and /new", async () => {
		const s = initialState("session-b");
		const one = await cold(s);
		await activateModelProfile(
			{ session: one, modelRegistry, settings: s, profileName: "session-a" },
			{ persistDefault: false },
		);
		expect(one.getActiveModelProfile()).toBe("session-a");
		const f1 = await saveFile(one);
		await one.dispose();
		const sr = initialState("session-b");
		const r1 = await cold(sr, f1);
		try {
			assertProfileState(r1, sr, { ...profileA, global: "session-b" });
		} finally {
			await r1.dispose();
			await sr.close();
		}
		const s2 = initialState("session-b");
		const two = await cold(s2);
		try {
			assertProfileState(two, s2, { ...profileB, global: "session-b" });
			const f2 = await saveFile(two);
			await two.switchSession(f1);
			assertProfileState(two, s2, { ...profileA, global: "session-b" });
			await two.switchSession(f2);
			assertProfileState(two, s2, { ...profileB, global: "session-b" });
			await two.switchSession(f1);
			assertProfileState(two, s2, { ...profileA, global: "session-b" });
			await two.newSession();
			assertProfileState(two, s2, { ...profileB, global: "session-b" });
			await saveFile(two);
			await two.switchSession(f1);
			assertProfileState(two, s2, { ...profileA, global: "session-b" });
		} finally {
			await two.dispose();
			await s2.close();
			await s.close();
		}
	});

	it("matches probe cases 14-17: no global preset and two session presets", async () => {
		const s = initialState();
		const one = await cold(s);
		try {
			await activateModelProfile(
				{ session: one, modelRegistry, settings: s, profileName: "session-a" },
				{ persistDefault: false },
			);
			const f1 = await saveFile(one);
			await one.newSession();
			assertProfileState(one, s, { model: "claude-sonnet-5" });
			await activateModelProfile(
				{ session: one, modelRegistry, settings: s, profileName: "session-b" },
				{ persistDefault: false },
			);
			const f2 = await saveFile(one);
			await one.switchSession(f1);
			assertProfileState(one, s, profileA);
			await one.switchSession(f2);
			assertProfileState(one, s, profileB);
			await activateModelProfile(
				{ session: one, modelRegistry, settings: s, profileName: "session-a" },
				{ persistDefault: false },
			);
			await saveFile(one);
			await one.switchSession(f1);
			await one.switchSession(f2);
			assertProfileState(one, s, profileA);
		} finally {
			await one.dispose();
			await s.close();
		}
	});

	it("follows the current global preset when switching to a session that never chose one", async () => {
		const s1 = initialState("session-b");
		const a = await cold(s1);
		const file = await saveFile(a);
		await a.dispose();
		await s1.close();
		const s = initialState("session-b");
		const b = await cold(s);
		try {
			s.set("modelProfile.default", "session-a");
			const c = await cold(s);
			try {
				assertProfileState(c, s, { ...profileA, global: "session-a" });
			} finally {
				await c.dispose();
			}
			await b.switchSession(file);
			assertProfileState(b, s, { ...profileA, global: "session-a" });
		} finally {
			await b.dispose();
			await s.close();
		}
	});

	it("handles a role edit on top of the global preset", async () => {
		const s = initialState("session-b");
		const a = await cold(s);
		const edited = "anthropic/claude-opus-5-6:high";
		await materializeActiveModelProfileAssignments({
			session: a,
			settings: s,
			assignments: new Map([["executor", edited]]),
		});
		expect(s.get("task.agentModelOverrides")?.executor).toBe(edited);
		expect(s.getGlobal("task.agentModelOverrides")).toMatchObject({ executor: edited });
		const file = await saveFile(a);
		await a.dispose();
		const s2 = initialState("session-b");
		s2.set("modelRoles", s.getGlobal("modelRoles")!);
		s2.set("task.agentModelOverrides", s.getGlobal("task.agentModelOverrides")!);
		const b = await cold(s2, file);
		try {
			expect(s2.get("task.agentModelOverrides")?.executor).toBe(edited);
			assertProfileState(b, s2, {
				model: profileB.model,
				executor: edited,
				planner: profileB.planner,
				critic: profileB.critic,
				global: "session-b",
			});
		} finally {
			await b.dispose();
			await s2.close();
			await s.close();
		}
	});

	it("keeps an explicit session selection of the global preset owned across role edits and resume", async () => {
		const s = initialState("session-b");
		s.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const a = await cold(s);
		let aDisposed = false;
		let s2: Settings | undefined;
		try {
			expect(a.getActiveModelProfile()).toBe("session-b");
			expect(a.getSessionModelProfileState()?.sessionScoped).toBe(false);
			const controls = createSdkPreferenceControls(a);
			try {
				const selected = await controls.selectProfile({ name: "session-b", scope: "session" });
				expect(selected).toMatchObject({ scope: "session", applied: true });
			} finally {
				controls.dispose();
			}
			expect(a.getSessionModelProfileState()?.sessionScoped).toBe(true);
			expect(a.isSessionScopedModelProfileSelection()).toBe(true);
			const edited = "anthropic/claude-opus-5-6:high";
			await materializeActiveModelProfileAssignments({
				session: a,
				settings: s,
				assignments: new Map([["executor", edited]]),
			});
			expect(a.getAgentModelOverrides().executor).toBe(edited);
			expect(s.get("task.agentModelOverrides")?.executor).not.toBe(edited);
			expect(s.getGlobal("task.agentModelOverrides")).toEqual({ critic: "anthropic/claude-sonnet-4-6" });
			const file = await saveFile(a);
			await a.dispose();
			aDisposed = true;
			s2 = initialState("session-a");
			const b = await cold(s2, file);
			try {
				expect(b.getActiveModelProfile()).toBe("session-b");
				expect(b.getAgentModelOverrides().executor).toBe(edited);
			} finally {
				await b.dispose();
			}
		} finally {
			if (!aDisposed) await a.dispose();
			if (s2) await s2.close();
			await s.close();
		}
	});

	it("cleans up explicit session-scoped edits to the global preset when resuming into a session that inherits it", async () => {
		const s = initialState("session-b");
		s.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const a = await cold(s);
		try {
			expect(a.getActiveModelProfile()).toBe("session-b");
			expect(a.getSessionModelProfileState()?.sessionScoped).toBe(false);
			const controls = createSdkPreferenceControls(a);
			try {
				const selected = await controls.selectProfile({ name: "session-b", scope: "session" });
				expect(selected).toMatchObject({ scope: "session", applied: true });
			} finally {
				controls.dispose();
			}
			expect(a.getSessionModelProfileState()?.sessionScoped).toBe(true);
			expect(a.isSessionScopedModelProfileSelection()).toBe(true);
			const edited = "anthropic/claude-opus-5-6:high";
			await materializeActiveModelProfileAssignments({
				session: a,
				settings: s,
				assignments: new Map([["executor", edited]]),
			});
			expect(a.getAgentModelOverrides().executor).toBe(edited);
			const targetSettings = initialState("session-b");
			const target = await cold(targetSettings);
			const targetFile = await saveFile(target);
			await target.dispose();
			await targetSettings.close();
			expect(await a.switchSession(targetFile)).toBe(true);
			expect(a.getActiveModelProfile()).toBe("session-b");
			expect(a.isSessionScopedModelProfileSelection()).toBe(false);
			expect(a.model?.id).toBe(profileB.model);
			expect(a.getAgentModelOverrides().executor).toBe(profileB.executor);
			expect(a.getAgentModelOverrides().planner).toBe(profileB.planner);
			expect(a.getAgentModelOverrides().critic).toBe(profileB.critic);
			expect(s.getGlobal("task.agentModelOverrides")).toEqual({ critic: "anthropic/claude-sonnet-4-6" });
		} finally {
			await a.dispose();
			await s.close();
		}
	});

	it("cleans up explicit session-scoped edits to the global preset on a new session", async () => {
		const s = initialState("session-b");
		s.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const a = await cold(s);
		try {
			expect(a.getActiveModelProfile()).toBe("session-b");
			expect(a.getSessionModelProfileState()?.sessionScoped).toBe(false);
			const controls = createSdkPreferenceControls(a);
			try {
				const selected = await controls.selectProfile({ name: "session-b", scope: "session" });
				expect(selected).toMatchObject({ scope: "session", applied: true });
			} finally {
				controls.dispose();
			}
			expect(a.getSessionModelProfileState()?.sessionScoped).toBe(true);
			expect(a.isSessionScopedModelProfileSelection()).toBe(true);
			const edited = "anthropic/claude-opus-5-6:high";
			await materializeActiveModelProfileAssignments({
				session: a,
				settings: s,
				assignments: new Map([["executor", edited]]),
			});
			expect(a.getAgentModelOverrides().executor).toBe(edited);
			expect(await a.newSession()).toBe(true);
			expect(a.getActiveModelProfile()).toBe("session-b");
			expect(a.isSessionScopedModelProfileSelection()).toBe(false);
			expect(a.model?.id).toBe(profileB.model);
			expect(a.getAgentModelOverrides().executor).toBe(profileB.executor);
			expect(a.getAgentModelOverrides().planner).toBe(profileB.planner);
			expect(a.getAgentModelOverrides().critic).toBe(profileB.critic);
			expect(s.getGlobal("task.agentModelOverrides")).toEqual({ critic: "anthropic/claude-sonnet-4-6" });
		} finally {
			await a.dispose();
			await s.close();
		}
	});

	it("restores global role settings set by hand without a preset", async () => {
		const s = initialState();
		s.set("modelRoles", { default: "anthropic/claude-sonnet-4-5" });
		s.set("task.agentModelOverrides", {
			executor: "anthropic/claude-opus-5-6",
			planner: "anthropic/claude-sonnet-4-6",
			critic: "anthropic/claude-sonnet-4-5",
		});
		try {
			const a = await cold(s);
			try {
				assertProfileState(a, s, {
					model: "claude-sonnet-4-5",
					executor: "anthropic/claude-opus-5-6",
					planner: "anthropic/claude-sonnet-4-6",
					critic: "anthropic/claude-sonnet-4-5",
				});
				const file = await saveFile(a);
				await a.dispose();
				const b = await cold(s, file);
				try {
					assertProfileState(b, s, {
						model: "claude-sonnet-4-5",
						executor: "anthropic/claude-opus-5-6",
						planner: "anthropic/claude-sonnet-4-6",
						critic: "anthropic/claude-sonnet-4-5",
					});
				} finally {
					await b.dispose();
				}
			} finally {
				await a.dispose();
			}
		} finally {
			await s.close();
		}
	});

	it("applies --mpreset on resume over a saved session preset", async () => {
		const s = initialState("session-b");
		const a = await cold(s);
		await activateModelProfile(
			{ session: a, modelRegistry, settings: s, profileName: "session-a" },
			{ persistDefault: false },
		);
		const file = await saveFile(a);
		await a.dispose();
		const s2 = initialState("session-b");
		try {
			const b = await cold(s2, file, "session-b");
			try {
				assertProfileState(b, s2, { ...profileB, global: "session-b" });
			} finally {
				await b.dispose();
			}
		} finally {
			await s2.close();
			await s.close();
		}
	});

	it("uses the current global default when resumeModelBehavior is useCurrentDefault", async () => {
		const s = initialState("session-b");
		const a = await cold(s);
		await activateModelProfile(
			{ session: a, modelRegistry, settings: s, profileName: "session-a" },
			{ persistDefault: false },
		);
		const file = await saveFile(a);
		await a.dispose();
		const s2 = initialState("session-b");
		s2.set("session.resumeModelBehavior", "useCurrentDefault");
		try {
			const b = await cold(s2, file);
			try {
				assertProfileState(b, s2, { ...profileB, global: "session-b" });
			} finally {
				await b.dispose();
			}
		} finally {
			await s2.close();
			await s.close();
		}
	});

	it("drops stale same-name session role overrides when useCurrentDefault switches to a changed global preset", async () => {
		const saved = await createSavedSession("session-a");
		const changedPath = path.join(tempDir.path(), "models-changed.yml");
		await Bun.write(
			changedPath,
			`profiles:
  session-a:
    required_providers: [anthropic]
    model_mapping:
      default: anthropic/claude-sonnet-4-6
      executor: anthropic/claude-opus-5-6
      planner: anthropic/claude-sonnet-4-5
      critic: anthropic/claude-opus-5-6
      architect: anthropic/claude-sonnet-4-5
`,
		);
		const changedRegistry = new ModelRegistry(authStorage, changedPath);
		const currentSettings = isolatedSettings();
		currentSettings.set("modelProfile.default", "session-a");
		currentSettings.set("session.resumeModelBehavior", "useCurrentDefault");
		const nextSettings = isolatedSettings();
		nextSettings.set("modelProfile.default", "session-a");
		let current: AgentSession | undefined;
		let next: AgentSession | undefined;
		try {
			current = await cold(currentSettings, undefined, undefined, undefined, changedRegistry);
			expect(current.getActiveModelProfile()).toBe("session-a");
			expect(await current.switchSession(saved.file)).toBe(true);
			expect(current.getActiveModelProfile()).toBe("session-a");
			expect(current.isSessionScopedModelProfileSelection()).toBe(false);
			expect(current.getAgentModelOverrides().critic).toBe("anthropic/claude-opus-5-6");
			await current.setSessionAgentModelSelection("planner", resolveModel("claude-opus-5-6"));
			expect(current.getSessionModelProfileState()?.roleOverrides).toEqual({
				modelRoles: {},
				agentModelOverrides: {},
			});
			const file = await saveFile(current);
			await current.dispose();
			current = undefined;
			next = await cold(nextSettings, file, undefined, undefined, changedRegistry);
			expect(next.getActiveModelProfile()).toBe("session-a");
			expect(next.getAgentModelOverrides().critic).toBe("anthropic/claude-opus-5-6");
			expect(next.getAgentModelOverrides().critic).not.toBe("anthropic/claude-sonnet-4-5:high");
		} finally {
			await current?.dispose();
			await next?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await currentSettings.close();
			await nextSettings.close();
		}
	});

	it("resumes a session file written by v0.24.3 against the current global preset", async () => {
		const fixture = path.join(import.meta.dir, "fixtures", "model-profile-session-v0.24.3.jsonl");
		for (const [profileName, expected] of [
			["session-b", profileB],
			["session-a", profileA],
		] as const) {
			const file = path.join(tempDir.path(), `v0243-${profileName}-${crypto.randomUUID()}.jsonl`);
			await Bun.write(file, Bun.file(fixture));
			const settings = initialState(profileName);
			const resumed = await cold(settings, file);
			try {
				assertProfileState(resumed, settings, { ...expected, global: profileName });
			} finally {
				await resumed.dispose();
				await settings.close();
			}
		}
	});

	it("invalidates stale session-scoped profile state after a newer legacy profile activation", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const before = saved.session.sessionManager.buildSessionContext();
			expect(before.sessionModelProfileState).toMatchObject({ preset: "session-a", sessionScoped: true });
			// Simulate a newer base-version profile activation on the same branch: it appends
			// a profile-activation chain without any sessionModelProfileState payload.
			saved.session.sessionManager.appendConfiguredModelChain({
				role: "default",
				entries: ["anthropic/claude-sonnet-4-6"],
				origin: "profile-activation",
				identity: "session-b",
				explicitHead: true,
				cleared: false,
			});
			await saveFile(saved.session);
			const context = saved.session.sessionManager.buildSessionContext();
			expect(context.sessionModelProfileState).toBeUndefined();
			expect(context.configuredModelChains.default).toMatchObject({
				origin: "profile-activation",
				identity: "session-b",
				entries: ["anthropic/claude-sonnet-4-6"],
			});
			await saved.session.dispose();
			resumed = await cold(settings, saved.file);
			assertProfileState(resumed, settings, profileB);
			expect(resumed.getAgentModelOverrides().critic).not.toBe("anthropic/claude-sonnet-4-5:high");
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-sonnet-4-5");
			expect(resumed.resolveRoleModel("planner")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("invalidates stale session-scoped profile state after a newer same-preset legacy profile activation", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			saved.session.setSessionModelRoleAssignments(new Map([["executor", "anthropic/claude-sonnet-4-6" as const]]));
			const before = saved.session.sessionManager.buildSessionContext();
			expect(before.sessionModelProfileState).toMatchObject({
				preset: "session-a",
				sessionScoped: true,
				roleOverrides: { agentModelOverrides: { executor: "anthropic/claude-sonnet-4-6" } },
			});
			// Simulate a newer base-version activation of the same preset: it appends a
			// profile-activation chain without any refreshed sessionModelProfileState payload.
			saved.session.sessionManager.appendConfiguredModelChain({
				role: "default",
				entries: ["anthropic/claude-sonnet-4-5"],
				origin: "profile-activation",
				identity: "session-a",
				explicitHead: true,
				cleared: false,
			});
			await saveFile(saved.session);
			const context = saved.session.sessionManager.buildSessionContext();
			expect(context.sessionModelProfileState).toBeUndefined();
			await saved.session.dispose();
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("reconciles a later legacy non-default model_change with the saved session role override", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			saved.session.setSessionModelRoleAssignments(new Map([["executor", "anthropic/claude-sonnet-4-6" as const]]));
			// Simulate a base-version user selection for a non-default role on the same branch.
			saved.session.sessionManager.appendModelChange("anthropic/claude-opus-5-6", "executor");
			await saveFile(saved.session);
			const context = saved.session.sessionManager.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.agentModelOverrides.executor).toBeUndefined();
			expect(context.sessionModelProfileState?.roleOverrides.agentModelOverrides.critic).toBe(
				"anthropic/claude-sonnet-4-5:high",
			);
			await saved.session.dispose();
			settings.set("task.agentModelOverrides", { executor: "anthropic/claude-opus-5-6" });
			resumed = await cold(settings, saved.file);
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.getAgentModelOverrides().critic).toBe("anthropic/claude-sonnet-4-5:high");
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("retires a saved ordered selector list after an unpaired legacy model_change selects a different member", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const first = "anthropic/claude-sonnet-4-6";
			const selected = "anthropic/claude-opus-5-6";
			saved.session.setSessionModelRoleAssignments(new Map([["executor", [first, selected]]]));
			// Simulate a base-version selection of the second chain member interrupted between
			// its model_change append and its later model_selection chain append.
			saved.session.sessionManager.appendModelChange(selected, "executor");
			await saveFile(saved.session);
			const context = saved.session.sessionManager.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.agentModelOverrides.executor).toBeUndefined();
			expect(context.configuredModelChains.executor).toMatchObject({
				entries: [selected],
				origin: "legacy_session",
			});
			await saved.session.dispose();
			settings.set("task.agentModelOverrides", { executor: selected });
			resumed = await cold(settings, saved.file);
			expect(resumed.getAgentModelOverrides().executor).toBe(selected);
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("retires a saved ordered selector list after a head default stage and an interrupted same-model legacy role model_change", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const first = "anthropic/claude-sonnet-4-6";
			const selected = "anthropic/claude-opus-5-6";
			saved.session.setSessionModelRoleAssignments(new Map([["executor", [first, selected]]]));
			// Complete a head-native default stage for the same model as the saved override's
			// second member. This writes a state-bearing profile-activation chain plus a
			// default model_change, without a paired role model_change.
			await saved.session.setDefaultModelSelection(resolveModel("claude-opus-5-6"), ThinkingLevel.Off);
			// Simulate a downgraded base-version selection interrupted between its role
			// model_change append and its later role model_selection chain append.
			saved.session.sessionManager.appendModelChange(selected, "executor");
			await saveFile(saved.session);
			const context = saved.session.sessionManager.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.agentModelOverrides.executor).toBeUndefined();
			expect(context.configuredModelChains.executor).toMatchObject({
				entries: [selected],
				origin: "legacy_session",
			});
			await saved.session.dispose();
			settings.set("task.agentModelOverrides", { executor: selected });
			resumed = await cold(settings, saved.file, undefined, undefined, modelRegistry, { toolNames: ["read"] });
			expect(resumed.getAgentModelOverrides().executor).toBe(selected);
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("reconciles a later legacy non-default model_selection chain with the saved session role override", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			saved.session.setSessionModelRoleAssignments(new Map([["executor", "anthropic/claude-sonnet-4-6" as const]]));
			saved.session.sessionManager.appendConfiguredModelChain({
				role: "executor",
				entries: ["anthropic/claude-opus-5-6"],
				origin: "model_selection",
				explicitHead: true,
				cleared: false,
			});
			await saveFile(saved.session);
			const context = saved.session.sessionManager.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.agentModelOverrides.executor).toBeUndefined();
			expect(context.sessionModelProfileState?.roleOverrides.agentModelOverrides.critic).toBe(
				"anthropic/claude-sonnet-4-5:high",
			);
			await saved.session.dispose();
			settings.set("task.agentModelOverrides", { executor: "anthropic/claude-opus-5-6" });
			resumed = await cold(settings, saved.file);
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.getAgentModelOverrides().critic).toBe("anthropic/claude-sonnet-4-5:high");
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("retires stale session-scoped profile state after a later base-version model_selection chain", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const before = saved.session.sessionManager.buildSessionContext();
			expect(before.sessionModelProfileState).toMatchObject({ preset: "session-a", sessionScoped: true });
			// Simulate a newer base-version default model selection on the same branch: it records a
			// model_selection chain that cannot carry head's session-state payload or clear marker.
			saved.session.sessionManager.appendConfiguredModelChain({
				role: "default",
				entries: ["anthropic/claude-sonnet-4-6"],
				origin: "model_selection",
				explicitHead: true,
				cleared: false,
			});
			saved.session.sessionManager.appendModelChange("anthropic/claude-sonnet-4-6", "default");
			await saveFile(saved.session);
			const context = saved.session.sessionManager.buildSessionContext();
			expect(context.sessionModelProfileState).toBeUndefined();
			expect(context.configuredModelChains.default).toMatchObject({
				origin: "model_selection",
				entries: ["anthropic/claude-sonnet-4-6"],
			});
			await saved.session.dispose();
			resumed = await cold(settings, saved.file);
			expect(resumed.model?.id).toBe("claude-sonnet-4-6");
			expect(resumed.getActiveModelProfile()).toBeUndefined();
			expect(resumed.getAgentModelOverrides().critic).not.toBe("anthropic/claude-sonnet-4-5:high");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("preserves valid session profile state explicitly carried by a later model_selection chain", () => {
		const manager = SessionManager.inMemory(tempDir.path());
		const state = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		};
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: "session-a",
			explicitHead: true,
			cleared: false,
		});
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-6"],
			origin: "model_selection",
			explicitHead: true,
			cleared: false,
			sessionModelProfileState: state,
		});
		expect(manager.buildSessionContext().sessionModelProfileState).toEqual(state);
	});

	it("warns when a legacy session's saved preset is missing and no global preset exists", async () => {
		const fixture = path.join(import.meta.dir, "fixtures", "model-profile-session-v0.24.3.jsonl");
		const file = path.join(tempDir.path(), `v0243-missing-${crypto.randomUUID()}.jsonl`);
		await Bun.write(file, Bun.file(fixture));
		const removedPath = path.join(tempDir.path(), "models-missing-legacy.yml");
		await Bun.write(removedPath, "profiles: {}\n");
		const missingRegistry = new ModelRegistry(authStorage, removedPath);
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		try {
			resumed = await cold(settings, file, undefined, undefined, missingRegistry);
			expect(resumed.configWarnings.some(warning => warning.includes("session-b"))).toBe(true);
			expect(resumed.configWarnings.some(warning => warning.includes("is no longer defined"))).toBe(true);
			expect(resumed.configWarnings.some(warning => warning.includes("legacy"))).toBe(true);
			expect(resumed.getConfiguredModelChainState("default")).toMatchObject({
				origin: "profile-activation",
				identity: "session-b",
				entries: ["anthropic/claude-sonnet-4-6"],
			});
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
		} finally {
			await resumed?.dispose();
			await settings.close();
		}
	});

	it("keeps a cleared session role cleared across resume even when global settings set that role", async () => {
		const saved = await createSavedSession("session-a");
		saved.session.setSessionModelRoleAssignments(new Map([["critic", null]]));
		expect(saved.session.getAgentModelOverrides().critic).toEqual([]);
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
			expect(reopened.getAgentModelOverrides().critic).toEqual([]);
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
			expect(source.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
			expect(source.settings.get("modelRoles")?.default).toBeUndefined();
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
				expect(created.session.getAgentModelOverrides()).toMatchObject({
					executor: "anthropic/claude-opus-5-6",
					critic: "anthropic/claude-sonnet-4-5:high",
				});
				expect(settings.get("modelRoles")?.default).toBeUndefined();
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

	it("keeps a restored role-only session preset when embedded resume has a global default", async () => {
		await Bun.write(
			path.join(tempDir.path(), "config.yml"),
			YAML.stringify({ modelProfile: { default: "session-b" }, compaction: { enabled: false } }),
		);
		const sessionDir = path.join(tempDir.path(), "sessions");
		const manager = SessionManager.create(tempDir.path(), sessionDir);
		manager.appendSessionModelProfileState({
			version: 1,
			preset: "session-a",
			sessionScoped: true,
			presetRoles: {
				defaultSelector: "anthropic/claude-sonnet-4-5",
				modelRoles: {},
				agentModelOverrides: {
					executor: "anthropic/claude-opus-5-6",
					architect: "anthropic/claude-opus-5-6",
					planner: "anthropic/claude-sonnet-4-6",
					critic: "anthropic/claude-sonnet-4-5",
				},
			},
			roleOverrides: {
				modelRoles: {},
				agentModelOverrides: { critic: "anthropic/claude-sonnet-4-5:high" },
			},
		});
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected persisted role-only transcript");
		await manager.close();

		const embedded = await createEmbeddedAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			storage: { directory: sessionDir, file },
			systemPrompt: ["Test"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
			toolNames: [],
			skipPythonPreflight: true,
		});
		try {
			expect(embedded.session.getActiveModelProfile()).toBe("session-a");
			expect(embedded.session.getUnavailableModelProfile()).toBeUndefined();
			expect(embedded.session.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	});

	it("does not turn an embedded auto-applied role-only global preset into session ownership", async () => {
		const configPath = path.join(tempDir.path(), "config.yml");
		const writeConfig = (profile: string) =>
			Bun.write(configPath, YAML.stringify({ modelProfile: { default: profile }, compaction: { enabled: false } }));
		await writeConfig("role-only-a");
		const sessionDir = path.join(tempDir.path(), "role-only-sessions");
		const embeddedOptions = {
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			systemPrompt: ["Test"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
			toolNames: [],
			skipPythonPreflight: true,
		};
		const first = await createEmbeddedAgentSession({
			...embeddedOptions,
			storage: { directory: sessionDir },
		});
		let file: string | undefined;
		try {
			expect(first.session.getActiveModelProfile()).toBe("role-only-a");
			expect(first.session.getSessionModelProfileState()).toMatchObject({
				preset: "role-only-a",
				sessionScoped: false,
			});
			expect(first.session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			await first.session.sessionManager.ensureOnDisk();
			await first.session.sessionManager.flush();
			file = first.session.sessionFile;
			if (!file) throw new Error("Expected persisted embedded role-only transcript");
		} finally {
			await first.session.dispose();
			await first.releaseResources();
		}

		await writeConfig("role-only-b");
		const resumeDir = path.join(tempDir.path(), "role-only-resume");
		const manager = SessionManager.create(tempDir.path(), resumeDir);
		manager.appendSessionModelProfileState({
			version: 1,
			preset: "role-only-a",
			sessionScoped: false,
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		});
		await manager.ensureOnDisk();
		await manager.flush();
		const resumeFile = manager.getSessionFile();
		if (!resumeFile) throw new Error("Expected persisted inherited role-only transcript");
		await manager.close();
		const second = await createEmbeddedAgentSession({
			...embeddedOptions,
			storage: { directory: resumeDir, file: resumeFile },
		});
		try {
			expect(second.session.getActiveModelProfile()).toBe("role-only-b");
			expect(second.session.getSessionModelProfileState()).toMatchObject({
				preset: "role-only-b",
				sessionScoped: false,
			});
			expect(second.session.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
		} finally {
			await second.session.dispose();
			await second.releaseResources();
		}
	});

	it("commits role-cycle profile state with the staged default selection", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		const resumedSettings = isolatedSettings();
		let reopened: AgentSession | undefined;
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			await saveFile(session);
			const appendState = vi
				.spyOn(session.sessionManager, "appendSessionModelProfileState")
				.mockImplementation(() => {
					throw new Error("injected split profile-state append");
				});
			const appendChain = vi.spyOn(session.sessionManager, "appendConfiguredModelChain").mockImplementation(() => {
				throw new Error("injected split configured-chain append");
			});
			try {
				await session.setDefaultModelSelection(resolveModel("claude-sonnet-4-6"), ThinkingLevel.Off, {
					roleCycle: { role: "critic", chain: ["anthropic/claude-sonnet-4-6"] },
				});
				expect(appendState).not.toHaveBeenCalled();
				expect(appendChain).not.toHaveBeenCalled();
			} finally {
				appendState.mockRestore();
				appendChain.mockRestore();
			}
			expect(session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(session.getAgentModelOverrides()).toMatchObject({
				critic: "anthropic/claude-sonnet-4-6",
			});
			const chain = session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "configured_model_chain")
				.at(-1);
			expect(chain?.type === "configured_model_chain" ? chain.sessionModelProfileState : undefined).toMatchObject({
				preset: "session-a",
				sessionScoped: true,
				roleOverrides: { agentModelOverrides: { critic: "anthropic/claude-sonnet-4-6" } },
			});
			const file = await saveFile(session);
			await session.dispose();
			reopened = await cold(resumedSettings, file);
			expect(reopened.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(reopened.getAgentModelOverrides().critic).toBe("anthropic/claude-sonnet-4-6");
		} finally {
			await reopened?.dispose();
			await session.dispose();
			await settings.close();
			await resumedSettings.close();
		}
	});

	it("clears a saved DEFAULT-clear marker in the staged session profile state", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		const resumedSettings = isolatedSettings();
		let reopened: AgentSession | undefined;
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			session.setSessionModelRoleAssignments(new Map([["default", null]]));
			await saveFile(session);
			const appendState = vi
				.spyOn(session.sessionManager, "appendSessionModelProfileState")
				.mockImplementation(() => {
					throw new Error("injected split profile-state append");
				});
			try {
				await session.setDefaultModelSelection(resolveModel("claude-sonnet-4-6"), ThinkingLevel.Off);
				expect(appendState).not.toHaveBeenCalled();
			} finally {
				appendState.mockRestore();
			}
			expect(session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(session.getSessionModelProfileState()?.roleOverrides.modelRoles.default).toBeUndefined();
			const file = await saveFile(session);
			await session.dispose();
			reopened = await cold(resumedSettings, file);
			expect(reopened.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(reopened.getSessionModelProfileState()?.roleOverrides.modelRoles.default).toBeUndefined();
		} finally {
			await reopened?.dispose();
			await session.dispose();
			await settings.close();
			await resumedSettings.close();
		}
	});

	it("leaves the session transcript unchanged when staged role selection promotion fails", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		const resumedSettings = isolatedSettings();
		let reopened: AgentSession | undefined;
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			await saveFile(session);
			const beforeModel = session.model?.id;
			const beforeCritic = settings.get("task.agentModelOverrides")?.critic;
			const promote = vi
				.spyOn(session.sessionManager, "promoteDefaultModelSelection")
				.mockReturnValue({ kind: "not_promoted" });
			try {
				await expect(
					session.setDefaultModelSelection(resolveModel("claude-sonnet-4-6"), ThinkingLevel.Off, {
						roleCycle: { role: "critic", chain: ["anthropic/claude-sonnet-4-6"] },
					}),
				).rejects.toThrow("superseded");
				promote.mockRestore();
				expect(session.model?.id).toBe(beforeModel);
				expect(settings.get("task.agentModelOverrides")?.critic).toBe(beforeCritic);
			} finally {
				promote.mockRestore();
			}
			const file = await saveFile(session);
			await session.dispose();
			reopened = await cold(resumedSettings, file);
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(reopened.model?.id).toBe(beforeModel);
			expect(resumedSettings.get("task.agentModelOverrides")?.critic).toBe(beforeCritic);
		} finally {
			await reopened?.dispose();
			await session.dispose();
			await settings.close();
			await resumedSettings.close();
		}
	});

	it("persists SDK role selections and resets across cold resume of a session preset", async () => {
		const saved = await createSavedSession("session-a");
		const controls = createSdkPreferenceControls(saved.session);
		try {
			const applied = await controls.setRole({ role: "executor", modelId: "anthropic/claude-sonnet-4-6" });
			expect(applied.applied).toBe(true);
			expect(saved.session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			await saveFile(saved.session);
			await saved.session.dispose();
		} finally {
			controls.dispose();
		}
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		let later: AgentSession | undefined;
		let laterSettings: Settings | undefined;
		try {
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			const reset = createSdkPreferenceControls(resumed);
			try {
				const cleared = await reset.setRole({ role: "executor", modelId: null });
				expect(cleared.applied).toBe(true);
				expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			} finally {
				reset.dispose();
			}
			const file = await saveFile(resumed);
			await resumed.dispose();
			resumed = undefined;
			laterSettings = isolatedSettings();
			later = await cold(laterSettings, file);
			expect(later.getActiveModelProfile()).toBe("session-a");
			expect(later.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
		} finally {
			await later?.dispose();
			await resumed?.dispose();
			await laterSettings?.close();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("preserves an inherited runtime override when resetting an unmapped role in a session preset", async () => {
		const sonnet = resolveModel("claude-sonnet-4-5");
		const settings = isolatedSettings();
		settings.override("task.agentModelOverrides", { executor: "anthropic/claude-opus-5-6" });
		const session = makeSession(sonnet, settings);
		const controls = createSdkPreferenceControls(session);
		try {
			await session.setModel(sonnet, "default", {
				cause: "restore",
				selector: "anthropic/claude-sonnet-4-5",
				thinkingLevel: ThinkingLevel.Off,
			});
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "default-only" },
				{ persistDefault: false },
			);
			expect(session.getActiveModelProfile()).toBe("default-only");
			expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			const applied = await controls.setRole({ role: "executor", modelId: "anthropic/claude-sonnet-4-6" });
			expect(applied.applied).toBe(true);
			expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			expect(settings.get("task.agentModelOverrides").executor).toBe("anthropic/claude-opus-5-6");
			const cleared = await controls.setRole({ role: "executor", modelId: null });
			expect(cleared.applied).toBe(true);
			expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(settings.get("task.agentModelOverrides").executor).toBe("anthropic/claude-opus-5-6");
		} finally {
			controls.dispose();
			await session.dispose();
			await settings.close();
		}
	});

	it("restores the inherited baseline when resetting an unmapped role replaced by a session-owned edit", async () => {
		const sonnet = resolveModel("claude-sonnet-4-5");
		const settings = isolatedSettings();
		settings.override("task.agentModelOverrides", { executor: "anthropic/claude-opus-5-6" });
		const session = makeSession(sonnet, settings);
		const controls = createSdkPreferenceControls(session);
		try {
			await session.setModel(sonnet, "default", {
				cause: "restore",
				selector: "anthropic/claude-sonnet-4-5",
				thinkingLevel: ThinkingLevel.Off,
			});
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "default-only" },
				{ persistDefault: false },
			);
			expect(
				session.setSessionModelRoleAssignments(new Map([["executor", "anthropic/claude-sonnet-4-6" as const]])),
			).toBe(true);
			expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			const applied = await controls.setRole({ role: "executor", modelId: "anthropic/claude-sonnet-4-5" });
			expect(applied.applied).toBe(true);
			expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-5");
			const cleared = await controls.setRole({ role: "executor", modelId: null });
			expect(cleared.applied).toBe(true);
			expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(settings.get("task.agentModelOverrides").executor).toBe("anthropic/claude-opus-5-6");
		} finally {
			controls.dispose();
			await session.dispose();
			await settings.close();
		}
	});

	it("keeps a committed session role clear when post-commit delegation sync rejects", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		try {
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			// Assign a profile task role, then select a distinct live SDK role value.
			expect(
				resumed.setSessionModelRoleAssignments(new Map([["executor", "anthropic/claude-sonnet-4-6" as const]])),
			).toBe(true);
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			await resumed.setSessionAgentModelSelection("executor", resolveModel("claude-sonnet-4-5"));
			expect(resumed.hasSessionAgentModelOverride("executor")).toBe(true);
			// Clearing removes the override, appends state, then resets Settings to the preset role.
			const sync = vi.spyOn(resumed, "syncEagerDelegation");
			let calls = 0;
			sync.mockImplementation(async () => {
				calls++;
				if (calls === 2) throw new Error("injected post-commit delegation sync failure");
			});
			try {
				await expect(resumed.setSessionAgentModelSelection("executor", null)).rejects.toThrow(
					"injected post-commit delegation sync failure",
				);
			} finally {
				sync.mockRestore();
			}
			expect(calls).toBe(2);
			expect(resumed.hasSessionAgentModelOverride("executor")).toBe(false);
			expect(resumed.getSessionModelProfileState()?.roleOverrides.agentModelOverrides.executor).toBeUndefined();
			expect(settings.get("task.agentModelOverrides").executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("does not admit session role edits after a restored preset is activated globally and the global default reloads", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		let later: AgentSession | undefined;
		let laterSettings: Settings | undefined;
		try {
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.wasSessionProfileRestored()).toBe(true);
			expect(resumed.isSessionScopedModelProfileSelection()).toBe(true);
			await resumed.setDefaultModelProfileForControl("session-a", { persistDefault: true });
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getSessionModelProfileState()?.sessionScoped).toBe(false);
			// Hot-reload global settings so the configured default differs from P while P stays active.
			settings.set("modelProfile.default", "session-b");
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.isSessionScopedModelProfileSelection()).toBe(false);
			const controls = createSdkPreferenceControls(resumed);
			try {
				const applied = await controls.setRole({ role: "executor", modelId: "anthropic/claude-sonnet-4-6" });
				expect(applied.applied).toBe(true);
			} finally {
				controls.dispose();
			}
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			expect(resumed.getSessionModelProfileState()?.sessionScoped).toBe(false);
			expect(resumed.getSessionModelProfileState()?.roleOverrides.agentModelOverrides.executor).toBeUndefined();
			const file = await saveFile(resumed);
			await resumed.dispose();
			resumed = undefined;
			laterSettings = isolatedSettings();
			laterSettings.set("modelProfile.default", "session-b");
			later = await cold(laterSettings, file);
			expect(later.getActiveModelProfile()).toBe("session-b");
			expect(later.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-5");
			expect(later.getSessionModelProfileState()?.roleOverrides.agentModelOverrides.executor).toBeUndefined();
		} finally {
			await later?.dispose();
			await resumed?.dispose();
			await laterSettings?.close();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("shows and edits a cold-resumed session task-role override instead of the shared Settings baseline", async () => {
		const saved = await createSavedSession("session-a");
		const savedControls = createSdkPreferenceControls(saved.session);
		try {
			const applied = await savedControls.setRole({
				role: "executor",
				modelId: "anthropic/claude-sonnet-4-6",
			});
			expect(applied.applied).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
		} finally {
			savedControls.dispose();
		}
		const settings = isolatedSettings();
		settings.set("task.agentModelOverrides", { executor: "anthropic/claude-opus-5-6" });
		const baselineGlobal = structuredClone(settings.getGlobal("task.agentModelOverrides"));
		const restoredSelector = "anthropic/claude-sonnet-4-6";
		const previousTheme = theme;
		let resumed: AgentSession | undefined;
		let selector: ModelSelectorComponent | undefined;
		const commits: Array<{ role: string; chain: readonly string[]; expectedChain: readonly string[] }> = [];
		try {
			setThemeInstance(await loadTestTheme());
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides().executor).toBe(restoredSelector);
			expect(settings.get("task.agentModelOverrides").executor).not.toBe(restoredSelector);
			selector = new ModelSelectorComponent(
				{ requestRender() {}, requestLayoutRender() {} } as unknown as TUI,
				resumed.model,
				settings,
				modelRegistry,
				modelRegistry.getAvailable(resumed.credentialSessionId).map(model => ({ model })),
				() => {},
				() => {},
				{
					rolesFirst: true,
					activeModelProfile: resumed.getActiveModelProfile(),
					currentThinkingLevel: resumed.thinkingLevel,
					getAgentModelOverrides: () => resumed!.getAgentModelOverrides(),
					onProfileRoleChainCommit: async change => {
						commits.push({ role: change.role, chain: change.chain, expectedChain: change.expectedChain });
						if (!resumed!.isSessionScopedModelProfileSelection()) return false;
						return resumed!.setSessionModelRoleAssignments(new Map([[change.role as "executor", change.chain]]));
					},
				},
			);
			for (let i = 0; i < 8; i++) await Bun.sleep(0);
			const rendered = Bun.stripANSI(selector.render(140).join("\n"));
			const executorRow = rendered.split("\n").find(line => line.includes("EXECUTOR"));
			expect(executorRow).toContain(restoredSelector);
			expect(executorRow).not.toContain("anthropic/claude-opus-5-6");
			for (let i = 0; i < 30; i++) {
				const selected = Bun.stripANSI(selector.render(140).join("\n"))
					.split("\n")
					.find(line => line.includes("›"));
				if (selected?.includes("EXECUTOR")) break;
				selector.handleInput("\x1b[B");
			}
			selector.handleInput("\x1b[1;3C");
			await Bun.sleep(0);
			expect(commits).toHaveLength(1);
			expect(commits[0]!.expectedChain).toEqual([restoredSelector]);
			expect(commits[0]!.chain[0]).toStartWith(`${restoredSelector}:`);
			expect(resumed.getSessionModelProfileState()?.roleOverrides.agentModelOverrides.executor).toBe(
				commits[0]!.chain[0],
			);
			expect(resumed.getAgentModelOverrides().executor).toBe(commits[0]!.chain[0]);
			expect(settings.getGlobal("task.agentModelOverrides")).toEqual(baselineGlobal);
		} finally {
			selector?.dispose?.();
			await resumed?.dispose();
			setThemeInstance(previousTheme);
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("retires a live SDK role selection when a session preset role is reassigned", async () => {
		const saved = await createSavedSession("session-a");
		const controls = createSdkPreferenceControls(saved.session);
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		try {
			const applied = await controls.setRole({ role: "executor", modelId: "anthropic/claude-sonnet-4-6" });
			expect(applied.applied).toBe(true);
			expect(saved.session.hasSessionAgentModelOverride("executor")).toBe(true);
			expect(saved.session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			const replacement = "anthropic/claude-opus-5-6:high";
			expect(saved.session.setSessionModelRoleAssignments(new Map([["executor", replacement]]))).toBe(true);
			expect(saved.session.hasSessionAgentModelOverride("executor")).toBe(false);
			expect(saved.session.getAgentModelOverrides().executor).toBe(replacement);
			expect(saved.session.resolveRoleModel("executor")?.id).toBe("claude-opus-5-6");
			await saveFile(saved.session);
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.hasSessionAgentModelOverride("executor")).toBe(false);
			expect(resumed.getAgentModelOverrides().executor).toBe(replacement);
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			controls.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("restores the baseline after an SDK role reset in a resumed session-only preset", async () => {
		const saved = await createSavedSession("session-a");
		const savedControls = createSdkPreferenceControls(saved.session);
		try {
			const applied = await savedControls.setRole({ role: "executor", modelId: "anthropic/claude-sonnet-4-6" });
			expect(applied.applied).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
		} finally {
			savedControls.dispose();
		}
		const other = makeSession(resolveModel("claude-sonnet-4-6"), isolatedSettings());
		const settings = isolatedSettings();
		settings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		let reopened: AgentSession | undefined;
		let reset: SdkPreferenceControls | undefined;
		try {
			await other.setModel(resolveModel("claude-sonnet-4-6"), "default", {
				cause: "user-selection",
				selector: "anthropic/claude-sonnet-4-6",
				thinkingLevel: ThinkingLevel.Off,
			});
			const otherFile = await saveFile(other);
			reopened = await cold(settings, saved.file);
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(reopened.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			reset = createSdkPreferenceControls(reopened);
			const cleared = await reset.setRole({ role: "executor", modelId: null });
			expect(cleared.applied).toBe(true);
			expect(reopened.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			reset.dispose();
			reset = undefined;
			expect(await reopened.switchSession(otherFile)).toBe(true);
			expect(settings.get("task.agentModelOverrides")).toEqual({ critic: "anthropic/claude-sonnet-4-6" });
			expect(reopened.getAgentModelOverrides()).toEqual({ critic: "anthropic/claude-sonnet-4-6" });
		} finally {
			reset?.dispose();
			await reopened?.dispose();
			await other.dispose();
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
			expect(settings.get("task.agentModelOverrides").critic).not.toBe("anthropic/claude-sonnet-4-6:max");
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
				expect(switched.getAgentModelOverrides().critic).toBe("anthropic/claude-sonnet-4-6:max");
				expect(switchSettings.get("modelRoles")?.default).toBeUndefined();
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
		await Bun.write(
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
			expect(reopened.getAgentModelOverrides()).toMatchObject({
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
			expect(reopened.getAgentModelOverrides()).toMatchObject({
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
				expect(switched.getAgentModelOverrides()).toMatchObject({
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

	it("preserves session profile state across clearContext when a default model_selection chain carries it", async () => {
		const saved = await createSavedSession("session-a");
		const resumedSettings = isolatedSettings();
		let resumed: AgentSession | undefined;
		try {
			const state = saved.session.sessionManager.buildSessionContext().sessionModelProfileState;
			expect(state).toMatchObject({ preset: "session-a", sessionScoped: true });
			// Head role selection preserves the default chain origin and embeds the resulting state.
			saved.session.sessionManager.appendConfiguredModelChain({
				role: "default",
				entries: ["anthropic/claude-sonnet-4-6"],
				origin: "model_selection",
				explicitHead: true,
				cleared: false,
				sessionModelProfileState: state,
			});
			await saveFile(saved.session);
			expect(saved.session.sessionManager.buildSessionContext()).toMatchObject({
				configuredModelChains: { default: { origin: "model_selection", entries: ["anthropic/claude-sonnet-4-6"] } },
				sessionModelProfileState: {
					preset: "session-a",
					sessionScoped: true,
					roleOverrides: { agentModelOverrides: { critic: "anthropic/claude-sonnet-4-5:high" } },
				},
			});
			expect(await saved.session.clearContext()).toBe(true);
			const cleared = saved.session.sessionManager.buildSessionContext();
			expect(cleared.sessionModelProfileState?.roleOverrides.agentModelOverrides.critic).toBe(
				"anthropic/claude-sonnet-4-5:high",
			);
			expect(cleared.configuredModelChains.default).toMatchObject({
				origin: "model_selection",
				entries: ["anthropic/claude-sonnet-4-6"],
			});
			const file = await saveFile(saved.session);
			await saved.session.dispose();
			resumed = await cold(resumedSettings, file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getSessionModelProfileState()?.roleOverrides.agentModelOverrides.critic).toBe(
				"anthropic/claude-sonnet-4-5:high",
			);
			expect(resumed.getAgentModelOverrides().critic).toBe("anthropic/claude-sonnet-4-5:high");
			expect(resumed.getConfiguredModelChain("default")).toEqual(["anthropic/claude-sonnet-4-6"]);
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await resumedSettings.close();
		}
	});

	it("keeps a session role edit after clearContext without a new default selection", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		const resumedSettings = isolatedSettings();
		let resumed: AgentSession | undefined;
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			session.setSessionModelRoleAssignments(new Map([["critic", "anthropic/claude-sonnet-4-5:high" as const]]));
			await saveFile(session);
			expect(await session.clearContext()).toBe(true);
			const file = await saveFile(session);
			resumed = await cold(resumedSettings, file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
		} finally {
			await resumed?.dispose();
			await session.dispose();
			await settings.close();
			await resumedSettings.close();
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

	it("composes session-only model choices with a global default preset on startup", async () => {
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
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(reopened.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(settings.get("task.agentModelOverrides")).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
		} finally {
			await reopened?.dispose();
			await session.dispose();
			await sessionSettings.close();
			await settings?.close();
		}
	});

	it("does not carry roles changed in a session preset into a new session", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			session.setSessionModelRoleAssignments(new Map([["executor", "anthropic/claude-sonnet-4-6" as const]]));
			expect(session.getAgentModelOverrides()).toMatchObject({ executor: "anthropic/claude-sonnet-4-6" });
			await saveFile(session);
			expect(await session.newSession()).toBe(true);
			expect(session.getActiveModelProfile()).toBeUndefined();
			for (const role of ["executor", "planner", "critic", "architect"])
				expect(settings.get("task.agentModelOverrides")).not.toHaveProperty(role);
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("restores the previous role value after leaving a resumed session preset", async () => {
		const saved = await createSavedSession("session-a");
		const other = makeSession(resolveModel("claude-sonnet-4-6"), isolatedSettings());
		const settings = isolatedSettings();
		settings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		let reopened: AgentSession | undefined;
		try {
			await other.setModel(resolveModel("claude-sonnet-4-6"), "default", {
				cause: "user-selection",
				selector: "anthropic/claude-sonnet-4-6",
				thinkingLevel: ThinkingLevel.Off,
			});
			const otherFile = await saveFile(other);
			reopened = await cold(settings, saved.file);
			expect(reopened.getAgentModelOverrides()).toMatchObject({
				critic: "anthropic/claude-sonnet-4-5:high",
			});
			expect(await reopened.switchSession(otherFile)).toBe(true);
			expect(settings.get("task.agentModelOverrides")).toEqual({ critic: "anthropic/claude-sonnet-4-6" });
		} finally {
			await reopened?.dispose();
			await other.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("keeps a cleared DEFAULT cleared after resume, and a later choice wins", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		const resumedSettings = isolatedSettings();
		const laterSettings = isolatedSettings();
		let resumed: AgentSession | undefined;
		let later: AgentSession | undefined;
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			session.setSessionModelRoleAssignments(new Map([["default", null]]));
			expect(session.getSessionModelProfileState()?.roleOverrides.modelRoles.default).toBeNull();
			const file = await saveFile(session);
			resumed = await cold(resumedSettings, file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getSessionModelProfileState()?.roleOverrides.modelRoles.default).toBeNull();
			await resumed.setModel(resolveModel("claude-sonnet-4-6"), "default", {
				cause: "user-selection",
				selector: "anthropic/claude-sonnet-4-6",
				thinkingLevel: ThinkingLevel.Off,
			});
			await saveFile(resumed);
			await resumed.dispose();
			resumed = undefined;
			later = await cold(laterSettings, file);
			expect(later.model).toMatchObject({ id: "claude-sonnet-4-6" });
			expect(later.getSessionDefaultModelSelector()).toContain("claude-sonnet-4-6");
			expect(laterSettings.get("modelRoles")?.default).toBeUndefined();
		} finally {
			await later?.dispose();
			await resumed?.dispose();
			await session.dispose();
			await settings.close();
			await resumedSettings.close();
			await laterSettings.close();
		}
	});

	it("applies a cleared rollback chain's null profile state during replay", () => {
		const manager = SessionManager.inMemory(tempDir.path());
		const state = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		};
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: "session-a",
			explicitHead: true,
			cleared: false,
			sessionModelProfileState: state,
		});
		manager.appendConfiguredModelChain({
			role: "default",
			entries: [],
			origin: "rollback",
			explicitHead: true,
			cleared: true,
			sessionModelProfileState: null,
		});
		const context = manager.buildSessionContext();
		expect(context.configuredModelChains.default).toBeUndefined();
		expect(context.sessionModelProfileState).toBeUndefined();
	});

	it("persists a DEFAULT clear with its profile state marker in one chain entry", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			const before = session.sessionManager.getBranch().length;
			session.setSessionModelRoleAssignments(new Map([["default", null]]));
			const appended = session.sessionManager.getBranch().slice(before);
			expect(appended).toHaveLength(1);
			const entry = appended[0];
			expect(entry?.type).toBe("configured_model_chain");
			if (entry?.type !== "configured_model_chain") throw new Error("Expected configured model chain entry");
			expect(entry).toMatchObject({ role: "default", cleared: true });
			expect(entry.sessionModelProfileState).toMatchObject({
				preset: "session-a",
				roleOverrides: { modelRoles: { default: null } },
			});
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("persists a multi-role assignment batch in one state entry", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			const before = session.sessionManager.getBranch().length;
			session.setSessionModelRoleAssignments(
				new Map([
					["critic", "anthropic/claude-sonnet-4-6:max"],
					["executor", "anthropic/claude-sonnet-4-6:high"],
				]),
			);
			const appended = session.sessionManager.getBranch().slice(before);
			expect(appended).toHaveLength(1);
			const entry = appended[0];
			expect(entry?.type).toBe("custom");
			if (entry?.type !== "custom") throw new Error("Expected session profile state entry");
			expect(entry.customType).toBe("session_model_profile_state");
			expect(entry.data).toMatchObject({
				roleOverrides: {
					agentModelOverrides: {
						critic: "anthropic/claude-sonnet-4-6:max",
						executor: "anthropic/claude-sonnet-4-6:high",
					},
				},
			});
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("leaves runtime overrides unchanged when a batch profile-state append fails", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			const beforeRoles = structuredClone(settings.get("task.agentModelOverrides"));
			const beforeDefault = structuredClone(settings.get("modelRoles").default);
			const append = vi.spyOn(session.sessionManager, "appendConfiguredModelChain").mockImplementation(() => {
				throw new Error("injected append failure");
			});
			try {
				expect(() =>
					session.setSessionModelRoleAssignments(
						new Map([
							["default", null],
							["critic", "anthropic/claude-sonnet-4-6:max"],
						]),
					),
				).toThrow("injected append failure");
				expect(settings.get("task.agentModelOverrides")).toEqual(beforeRoles);
				expect(settings.get("modelRoles").default).toEqual(beforeDefault);
			} finally {
				append.mockRestore();
			}
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("keeps a committed session-role selection consistent when the state append is retained", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			const original = session.sessionManager.appendSessionModelProfileState.bind(session.sessionManager);
			const append = vi.spyOn(session.sessionManager, "appendSessionModelProfileState").mockImplementation(state => {
				const id = original(state);
				throw new SessionAppendPersistenceError(
					"current_append",
					id,
					new ManagedCommittedMutationError("append", new Error("committed_outcome_uncertain")),
				);
			});
			try {
				await expect(
					session.setSessionAgentModelSelection("executor", resolveModel("claude-sonnet-4-6")),
				).resolves.toBeUndefined();
				expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
				expect(session.getSessionModelProfileState()?.roleOverrides.agentModelOverrides.executor).toBe(
					"anthropic/claude-sonnet-4-6",
				);
			} finally {
				append.mockRestore();
			}
			const chainOriginal = session.sessionManager.appendSessionModelProfileState.bind(session.sessionManager);
			const retry = vi.spyOn(session.sessionManager, "appendSessionModelProfileState").mockImplementation(state => {
				const id = chainOriginal(state);
				throw new SessionAppendPersistenceError(
					"current_append",
					id,
					new ManagedCommittedMutationError("append", new Error("committed_outcome_uncertain")),
				);
			});
			try {
				expect(
					session.setSessionModelRoleAssignments(new Map([["critic", "anthropic/claude-sonnet-4-6:max"]])),
				).toBe(true);
				expect(session.getAgentModelOverrides().critic).toBe("anthropic/claude-sonnet-4-6:max");
				expect(session.getSessionModelProfileState()?.roleOverrides.agentModelOverrides.critic).toBe(
					"anthropic/claude-sonnet-4-6:max",
				);
			} finally {
				retry.mockRestore();
			}
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("fences use when a session-role append outcome is indeterminate", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			const append = vi.spyOn(session.sessionManager, "appendSessionModelProfileState").mockImplementation(() => {
				throw new SessionAppendPersistenceError(
					"current_append",
					"unknown-entry",
					new ManagedCommittedMutationError("append", new Error("committed_outcome_uncertain")),
				);
			});
			try {
				await expect(
					session.setSessionAgentModelSelection("executor", resolveModel("claude-sonnet-4-6")),
				).rejects.toBeInstanceOf(SessionAppendPersistenceError);
				expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
				await expect(
					session.setSessionAgentModelSelection("planner", resolveModel("claude-sonnet-4-6")),
				).rejects.toThrow();
				expect(append).toHaveBeenCalledTimes(1);
			} finally {
				append.mockRestore();
			}
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("reconciles session profile state embedded in an activation chain and clears it on rollback", () => {
		const manager = SessionManager.inMemory(tempDir.path());
		const state = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		};
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: "session-a",
			explicitHead: true,
			cleared: false,
			sessionModelProfileState: state,
		});
		expect(manager.buildSessionContext().sessionModelProfileState).toEqual(state);
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "rollback",
			explicitHead: true,
			cleared: false,
			sessionModelProfileState: null,
		});
		expect(manager.buildSessionContext().sessionModelProfileState).toBeUndefined();
	});

	it("sanitizes persisted profile names before printing a missing-profile warning", async () => {
		const session = makeSession(resolveModel("claude-sonnet-4-5"), isolatedSettings());
		const crafted = "missing-\u001b[31mred\u001b[0m-profile";
		let resumed: AgentSession | undefined;
		try {
			session.sessionManager.appendCustomEntry("session_model_profile_state", {
				version: 1,
				preset: crafted,
				sessionScoped: true,
				roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
			});
			const file = await saveFile(session);
			resumed = await cold(isolatedSettings(), file);
			expect(resumed.getActiveModelProfile()).toBe(crafted);
			expect(resumed.configWarnings.some(warning => warning.includes("\u001b"))).toBe(false);
			expect(resumed.configWarnings.some(warning => warning.includes("missing-"))).toBe(true);
		} finally {
			await resumed?.dispose();
			await session.dispose();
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
		await Bun.write(removedPath, "profiles: {}\n");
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
			expect(reopened.getAgentModelOverrides()).toMatchObject({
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

	it("records a profile clear when a startup --model override replaces a session-only preset", async () => {
		const saved = await createSavedSession("session-a");
		const override = resolveModel("claude-sonnet-4-6");
		const overrideSettings = isolatedSettings();
		const laterSettings = isolatedSettings();
		let overridden: AgentSession | undefined;
		let later: AgentSession | undefined;
		try {
			overridden = await cold(overrideSettings, saved.file, undefined, override);
			expect(overridden.getActiveModelProfile()).toBeUndefined();
			expect(overridden.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(overridden.getConfiguredModelChainState("default")?.origin).toBe("startup-override");
			expect(overridden.getSessionModelProfileState()?.preset).toBeNull();
			expect(overrideSettings.get("task.agentModelOverrides")).not.toHaveProperty("executor");
			await saveFile(overridden);
			await overridden.dispose();
			overridden = undefined;

			later = await cold(laterSettings, saved.file);
			expect(later.getActiveModelProfile()).toBeUndefined();
			expect(later.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(laterSettings.get("task.agentModelOverrides")).not.toHaveProperty("executor");
			expect(laterSettings.get("task.agentModelOverrides")).not.toHaveProperty("critic");
		} finally {
			await overridden?.dispose();
			await later?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await overrideSettings.close();
			await laterSettings.close();
		}
	});

	it("does not restore a saved session preset when an SDK resume passes an explicit model", async () => {
		const saved = await createSavedSession("session-a");
		const explicitModel = resolveModel("claude-sonnet-4-6");
		const settings = isolatedSettings();
		const manager = await SessionManager.open(saved.file);
		let reopened: AgentSession | undefined;
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				settings,
				model: explicitModel,
				sessionManager: manager,
				agentId: `resume-explicit-model-${crypto.randomUUID()}`,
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
			expect(reopened.getActiveModelProfile()).toBeUndefined();
			expect(reopened.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(settings.get("task.agentModelOverrides")).not.toHaveProperty("executor");
			expect(settings.get("task.agentModelOverrides")).not.toHaveProperty("critic");
		} finally {
			await reopened?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("prefers an inherited active profile over a saved session preset on SDK resume", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		const manager = await SessionManager.open(saved.file);
		let reopened: AgentSession | undefined;
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				settings,
				activeModelProfile: "session-b",
				sessionManager: manager,
				agentId: `resume-inherited-profile-${crypto.randomUUID()}`,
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
			expect(reopened.getActiveModelProfile()).toBe("session-b");
			expect(settings.get("task.agentModelOverrides")).not.toHaveProperty("executor");
			expect(settings.get("task.agentModelOverrides")).not.toHaveProperty("critic");
		} finally {
			await reopened?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("discovers persisted profile role providers before restoring a caller-owned registry profile", async () => {
		const coldProvider = "resume-cold-secondary";
		const coldModel = "cold-role-model";
		const coldSelector = `${coldProvider}/${coldModel}`;
		const profileName = "resume-cold-profile";
		const modelsFile = path.join(tempDir.path(), "models-cold-role.yml");
		await Bun.write(
			modelsFile,
			YAML.stringify({
				providers: {
					[coldProvider]: {
						baseUrl: `https://${coldProvider}.example.test/v1`,
						api: "openai-responses",
						discovery: { type: "openai-models-list" },
						models: [],
					},
				},
				profiles: {
					[profileName]: {
						required_providers: ["anthropic"],
						model_mapping: {
							default: "anthropic/claude-sonnet-4-5",
							executor: coldSelector,
						},
					},
				},
			}),
		);
		authStorage.setRuntimeApiKey(coldProvider, "synthetic-cold-key");
		const registry = new ModelRegistry(authStorage, modelsFile);
		const sessionDir = path.join(tempDir.path(), "cold-role-sessions");
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		savedManager.appendSessionModelProfileState({
			version: 1,
			preset: profileName,
			sessionScoped: true,
			presetRoles: {
				defaultSelector: "anthropic/claude-sonnet-4-5",
				modelRoles: {},
				agentModelOverrides: { executor: coldSelector },
			},
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		});
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: profileName,
			explicitHead: true,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected saved session file");
		await savedManager.close();

		const discoveryCalls: Array<[string, string]> = [];
		const originalRefreshProvider = ModelRegistry.prototype.refreshProvider;
		const discovery = vi.spyOn(ModelRegistry.prototype, "refreshProvider").mockImplementation(async function (
			this: ModelRegistry,
			provider: string,
			strategy = "online-if-uncached",
			id?: string,
		) {
			if (strategy === "offline") return originalRefreshProvider.call(this, provider, strategy, id);
			discoveryCalls.push([provider, strategy]);
			if (provider === coldProvider) {
				this.registerProvider(coldProvider, {
					baseUrl: `https://${coldProvider}.example.test/v1`,
					apiKey: "synthetic-cold-key",
					api: "openai-responses",
					models: [
						{
							id: coldModel,
							name: "Cold Role Model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 128000,
							maxTokens: 8192,
						},
					],
				});
			}
		});
		const settings = isolatedSettings();
		const manager = await SessionManager.open(sessionFile);
		let resumed: AgentSession | undefined;
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry: registry,
				settings,
				sessionManager: manager,
				refreshSavedModelProviders: true,
				agentId: `resume-cold-role-${crypto.randomUUID()}`,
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
			resumed = created.session;
			expect(discoveryCalls.filter(([provider]) => provider === coldProvider)).toEqual([
				[coldProvider, "online-if-uncached"],
			]);
			expect(resumed.getActiveModelProfile()).toBe(profileName);
			expect(resumed.getUnavailableModelProfile()).toBeUndefined();
			expect(resumed.getAgentModelOverrides().executor).toBe(coldSelector);
			expect(resumed.resolveRoleModel("executor")).toMatchObject({ provider: coldProvider, id: coldModel });
		} finally {
			await resumed?.dispose();
			await settings.close();
			discovery.mockRestore();
		}
	});

	it("does not mark a deferred cold-catalog profile miss unavailable", async () => {
		const coldProvider = "resume-deferred-secondary";
		const coldModel = "deferred-role-model";
		const coldSelector = `${coldProvider}/${coldModel}`;
		const profileName = "resume-deferred-profile";
		const modelsFile = path.join(tempDir.path(), "models-deferred-role.yml");
		await Bun.write(
			modelsFile,
			YAML.stringify({
				providers: {
					[coldProvider]: {
						baseUrl: `https://${coldProvider}.example.test/v1`,
						api: "openai-responses",
						discovery: { type: "openai-models-list" },
						models: [],
					},
				},
				profiles: {
					[profileName]: {
						required_providers: ["anthropic"],
						model_mapping: {
							default: "anthropic/claude-sonnet-4-5",
							executor: coldSelector,
						},
					},
				},
			}),
		);
		authStorage.setRuntimeApiKey(coldProvider, "synthetic-deferred-key");
		const registry = new ModelRegistry(authStorage, modelsFile);
		const sessionDir = path.join(tempDir.path(), "deferred-role-sessions");
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		savedManager.appendSessionModelProfileState({
			version: 1,
			preset: profileName,
			sessionScoped: true,
			presetRoles: {
				defaultSelector: "anthropic/claude-sonnet-4-5",
				modelRoles: {},
				agentModelOverrides: { executor: coldSelector },
			},
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		});
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: profileName,
			explicitHead: true,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected saved session file");
		await savedManager.close();

		const settings = isolatedSettings();
		const manager = await SessionManager.open(sessionFile);
		let resumed: AgentSession | undefined;
		try {
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry: registry,
				settings,
				sessionManager: manager,
				agentId: `resume-deferred-role-${crypto.randomUUID()}`,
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
			resumed = created.session;
			expect(resumed.getActiveModelProfile()).toBe(profileName);
			expect(resumed.getUnavailableModelProfile()).toBeUndefined();
			expect(resumed.getAgentModelOverrides().executor).toBe(coldSelector);
			expect(resumed.configWarnings.some(warning => warning.includes("could not be restored live"))).toBe(true);
			expect(resumed.configWarnings.some(warning => warning.includes("is unavailable"))).toBe(false);
		} finally {
			await resumed?.dispose();
			await settings.close();
		}
	});

	it("keeps a resumed session-owned task-role override out of shared Settings", async () => {
		const profileName = "default-only-shared";
		const modelsFile = path.join(tempDir.path(), "models-default-only.yml");
		await Bun.write(
			modelsFile,
			YAML.stringify({
				profiles: {
					[profileName]: {
						required_providers: ["anthropic"],
						model_mapping: { default: "anthropic/claude-sonnet-4-5" },
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsFile);
		const overriddenSelector = "anthropic/claude-sonnet-4-6";
		const sessionDir = path.join(tempDir.path(), "shared-settings-sessions");
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		const profileState = {
			version: 1 as const,
			preset: profileName,
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: {}, agentModelOverrides: { executor: overriddenSelector } },
		};
		savedManager.appendSessionModelProfileState(profileState);
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: profileName,
			explicitHead: true,
			sessionModelProfileState: profileState,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected saved session file");
		await savedManager.close();

		const sharedSettings = isolatedSettings();
		sharedSettings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const baseOptions = {
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: registry,
			settings: sharedSettings,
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
		};
		const sibling = (
			await createAgentSession({
				...baseOptions,
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				agentId: `shared-sibling-${crypto.randomUUID()}`,
			})
		).session;
		let resumed: AgentSession | undefined;
		try {
			expect(sharedSettings.get("task.agentModelOverrides").executor).toBeUndefined();
			expect(sibling.getAgentModelOverrides().executor).toBeUndefined();
			const manager = await SessionManager.open(sessionFile);
			const created = await createAgentSession({
				...baseOptions,
				sessionManager: manager,
				agentId: `shared-resume-${crypto.randomUUID()}`,
			});
			resumed = created.session;
			expect(resumed.getActiveModelProfile()).toBe(profileName);
			expect(resumed.getAgentModelOverrides().executor).toBe(overriddenSelector);
			expect(resumed.resolveRoleModel("executor")).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(sharedSettings.get("task.agentModelOverrides").executor).toBeUndefined();
			expect(sibling.getAgentModelOverrides().executor).toBeUndefined();
			expect(sibling.resolveRoleModel("executor")).toBeUndefined();
			expect(sharedSettings.getGlobal("task.agentModelOverrides")).toEqual({
				critic: "anthropic/claude-sonnet-4-6",
			});
		} finally {
			await resumed?.dispose();
			await sibling.dispose();
			await sharedSettings.close();
		}
	});

	it("clears a resumed task-role override when explicitly reselecting the same preset", async () => {
		const saved = await createSavedSession("session-a");
		const controls = createSdkPreferenceControls(saved.session);
		try {
			const applied = await controls.setRole({ role: "executor", modelId: "anthropic/claude-sonnet-4-6" });
			expect(applied.applied).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
		} finally {
			controls.dispose();
		}
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		try {
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			await resumed.setDefaultModelProfileForControl("session-a");
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("restores session model-role overlays when same-preset reactivation rolls back", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		try {
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(
				resumed.setSessionModelRoleAssignments(
					new Map([
						["image", "anthropic/claude-opus-5-6"],
						["default", null],
					]),
				),
			).toBe(true);
			expect(resumed.getEffectiveModelRole("image")).toBe("anthropic/claude-opus-5-6");
			expect(resumed.getEffectiveModelRole("default")).toEqual([]);
			const append = vi
				.spyOn(resumed.sessionManager, "appendSessionModelProfileState")
				.mockImplementationOnce(() => {
					throw new Error("simulated profile state append failure");
				});
			try {
				await expect(resumed.setDefaultModelProfileForControl("session-a")).rejects.toThrow(
					"simulated profile state append failure",
				);
			} finally {
				append.mockRestore();
			}
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getEffectiveModelRole("image")).toBe("anthropic/claude-opus-5-6");
			expect(resumed.getEffectiveModelRole("default")).toEqual([]);
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("preserves a resumed task-role override when same-preset reactivation rolls back", async () => {
		const saved = await createSavedSession("session-a");
		const controls = createSdkPreferenceControls(saved.session);
		try {
			const applied = await controls.setRole({ role: "executor", modelId: "anthropic/claude-sonnet-4-6" });
			expect(applied.applied).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
		} finally {
			controls.dispose();
		}
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		try {
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			const append = vi
				.spyOn(resumed.sessionManager, "appendSessionModelProfileState")
				.mockImplementationOnce(() => {
					throw new Error("simulated profile state append failure");
				});
			try {
				await expect(resumed.setDefaultModelProfileForControl("session-a")).rejects.toThrow(
					"simulated profile state append failure",
				);
			} finally {
				append.mockRestore();
			}
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-6");
			expect(resumed.resolveRoleModel("executor")?.id).toBe("claude-sonnet-4-6");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("resolves vendor-separated delegation against a session-overlay default", async () => {
		authStorage.setRuntimeApiKey("openai", "test-key");
		const saved = await createSavedSession("session-a");
		await saveFile(saved.session);
		await saved.session.dispose();
		await saved.settings.close();
		const settings = isolatedSettings({ "compaction.enabled": false, "tools.discoveryMode": "all" });
		let resumed: AgentSession | undefined;
		try {
			resumed = await coldResumeWithDiscoveredTools(settings, saved.file, modelRegistry);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getActiveToolNames()).not.toContain("task");
			expect(resumed.systemPrompt.join("\n")).not.toContain("Delegate by default for multi-file changes");
			const openai = modelRegistry.find("openai", "gpt-4o-mini");
			if (!openai) throw new Error("Missing openai/gpt-4o-mini fixture model");
			await resumed.setDefaultModelSelection(openai, undefined);
			expect(resumed.resolveRoleModel("default")).toMatchObject({ provider: "openai", id: "gpt-4o-mini" });
			expect(resumed.getActiveToolNames()).toContain("task");
			expect(resumed.systemPrompt.join("\n")).toContain("Delegate by default for multi-file changes");
		} finally {
			await resumed?.dispose();
			await settings.close();
		}
	});

	it("expands a session-scoped preset's pi/default task alias through the session default overlay", async () => {
		const profileName = "alias-preset";
		const modelsFile = path.join(tempDir.path(), "models-alias-preset.yml");
		await Bun.write(
			modelsFile,
			`profiles:
  ${profileName}:
    required_providers: [anthropic]
    model_mapping:
      default: anthropic/claude-sonnet-4-5
      executor: pi/default
`,
		);
		const registry = new ModelRegistry(authStorage, modelsFile);
		const sessionDir = path.join(tempDir.path(), "alias-preset-sessions");
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		savedManager.appendSessionModelProfileState({
			version: 1,
			preset: profileName,
			sessionScoped: true,
			presetRoles: {
				defaultSelector: "anthropic/claude-sonnet-4-5",
				modelRoles: {},
				agentModelOverrides: { executor: "pi/default" },
			},
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		});
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: profileName,
			explicitHead: true,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected alias-preset session file");
		await savedManager.close();

		const settings = isolatedSettings();
		settings.set("modelRoles", { default: "anthropic/claude-sonnet-4-5" });
		let resumed: AgentSession | undefined;
		const previousTheme = theme;
		let selector: ModelSelectorComponent | undefined;
		try {
			setThemeInstance(await loadTestTheme());
			const manager = await SessionManager.open(sessionFile);
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry: registry,
				settings,
				sessionManager: manager,
				agentId: `alias-preset-${crypto.randomUUID()}`,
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
			resumed = created.session;
			expect(resumed.getActiveModelProfile()).toBe(profileName);
			expect(resumed.getAgentModelOverrides().executor).toBe("pi/default");
			expect(resumed.getEffectiveModelRole("default")).toBe("anthropic/claude-sonnet-4-5");
			expect(
				resumed.setSessionModelRoleAssignments(new Map([["default", "anthropic/claude-opus-5-6" as const]])),
			).toBe(true);
			expect(settings.getModelRole("default")).toBe("anthropic/claude-sonnet-4-5");
			expect(resumed.getEffectiveModelRole("default")).toBe("anthropic/claude-opus-5-6");
			expect(resumed.resolveRoleModel("executor")).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });

			selector = new ModelSelectorComponent(
				{ requestRender() {}, requestLayoutRender() {} } as unknown as TUI,
				resumed.model,
				settings,
				registry,
				registry.getAvailable(resumed.credentialSessionId).map(model => ({ model })),
				() => {},
				() => {},
				{
					activeModelProfile: resumed.getActiveModelProfile(),
					currentThinkingLevel: resumed.thinkingLevel,
					getAgentModelOverrides: () => resumed!.getAgentModelOverrides(),
					getModelRole: role => resumed!.getEffectiveModelRole(role),
				},
			);
			for (let i = 0; i < 8; i++) await Bun.sleep(0);
			const rendered = Bun.stripANSI(selector.render(150).join("\n"));
			const executorLine = rendered.split("\n").find(line => line.includes("EXECUTOR"));
			expect(executorLine).toContain("claude-opus-5-6");
			expect(executorLine).not.toContain("claude-sonnet-4-5");
		} finally {
			selector?.dispose?.();
			await resumed?.dispose();
			setThemeInstance(previousTheme);
			await settings.close();
		}
	});

	it("activates eager task delegation after replaying cold-resumed role overrides", async () => {
		authStorage.setRuntimeApiKey("openai", "test-key");
		const modelsFile = path.join(tempDir.path(), "models-vendor-split.yml");
		await Bun.write(
			modelsFile,
			`profiles:
  vendor-split:
    required_providers: [openai, anthropic]
    model_mapping:
      default: openai/gpt-4o-mini
      executor: openai/gpt-4o-mini
      planner: openai/gpt-4o-mini
`,
		);
		const registry = new ModelRegistry(authStorage, modelsFile);
		const sessionDir = path.join(tempDir.path(), "vendor-split-live-sessions");
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		const profileState = {
			version: 1 as const,
			preset: "vendor-split",
			sessionScoped: true,
			presetRoles: {
				defaultSelector: "openai/gpt-4o-mini",
				modelRoles: {},
				agentModelOverrides: {
					executor: "openai/gpt-4o-mini",
					planner: "openai/gpt-4o-mini",
				},
			},
			roleOverrides: {
				modelRoles: {},
				agentModelOverrides: { executor: "anthropic/claude-opus-5-6" },
			},
		};
		savedManager.appendSessionModelProfileState(profileState);
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["openai/gpt-4o-mini"],
			origin: "profile-activation",
			identity: "vendor-split",
			explicitHead: true,
			sessionModelProfileState: profileState,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected saved session file");
		await savedManager.close();

		const settings = isolatedSettings({ "compaction.enabled": false, "tools.discoveryMode": "all" });
		let resumed: AgentSession | undefined;
		try {
			resumed = await coldResumeWithDiscoveredTools(settings, sessionFile, registry);
			expect(resumed.getActiveModelProfile()).toBe("vendor-split");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.getActiveToolNames()).toContain("task");
			expect(resumed.systemPrompt.join("\n")).toContain("Delegate by default for multi-file changes");
		} finally {
			await resumed?.dispose();
			await settings.close();
		}
	});

	it("activates eager task delegation when the cold-resumed preset falls back to its role snapshot", async () => {
		authStorage.setRuntimeApiKey("openai", "test-key");
		const modelsFile = path.join(tempDir.path(), "models-vendor-split-edited.yml");
		await Bun.write(
			modelsFile,
			`profiles:
  vendor-split:
    required_providers: [openai, anthropic]
    model_mapping:
      default: openai/gpt-4o-mini
      executor: openai/gpt-4o-mini
      planner: openai/gpt-4o-mini
`,
		);
		const registry = new ModelRegistry(authStorage, modelsFile);
		const sessionDir = path.join(tempDir.path(), "vendor-split-snapshot-sessions");
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		const profileState = {
			version: 1 as const,
			preset: "vendor-split",
			sessionScoped: true,
			presetRoles: {
				defaultSelector: "openai/gpt-4o-mini",
				modelRoles: {},
				agentModelOverrides: {
					executor: "anthropic/claude-opus-5-6",
					planner: "openai/gpt-4o-mini",
				},
			},
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		};
		savedManager.appendSessionModelProfileState(profileState);
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["openai/gpt-4o-mini"],
			origin: "profile-activation",
			identity: "vendor-split",
			explicitHead: true,
			sessionModelProfileState: profileState,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected saved session file");
		await savedManager.close();

		const settings = isolatedSettings({ "compaction.enabled": false, "tools.discoveryMode": "all" });
		let resumed: AgentSession | undefined;
		try {
			resumed = await coldResumeWithDiscoveredTools(settings, sessionFile, registry);
			expect(resumed.getActiveModelProfile()).toBe("vendor-split");
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.configWarnings.some(warning => warning.includes("changed"))).toBe(true);
			expect(resumed.getActiveToolNames()).toContain("task");
			expect(resumed.systemPrompt.join("\n")).toContain("Delegate by default for multi-file changes");
		} finally {
			await resumed?.dispose();
			await settings.close();
		}
	});

	it("masks retained preset-only task bindings absent from a changed session snapshot on switch", async () => {
		const profileName = "vendor-switch";
		const modelsFile = path.join(tempDir.path(), "models-vendor-switch.yml");
		await Bun.write(
			modelsFile,
			`profiles:
  ${profileName}:
    required_providers: [anthropic]
    model_mapping:
      default: anthropic/claude-sonnet-4-5
      executor: anthropic/claude-opus-5-6
      planner: anthropic/claude-opus-5-6
`,
		);
		const registry = new ModelRegistry(authStorage, modelsFile);
		const settings = isolatedSettings();
		settings.set("modelProfile.default", profileName);
		let session: AgentSession | undefined;
		try {
			session = await cold(settings, undefined, undefined, undefined, registry);
			expect(session.getActiveModelProfile()).toBe(profileName);
			expect(session.getAgentModelOverrides().planner).toBe("anthropic/claude-opus-5-6");

			const targetManager = SessionManager.create(
				tempDir.path(),
				path.join(tempDir.path(), "changed-snapshot-switch-target"),
			);
			const oldState = {
				version: 1 as const,
				preset: profileName,
				sessionScoped: true,
				presetRoles: {
					defaultSelector: "anthropic/claude-sonnet-4-5",
					modelRoles: {},
					agentModelOverrides: { executor: "anthropic/claude-sonnet-4-5" },
				},
				roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
			};
			targetManager.appendSessionModelProfileState(oldState);
			targetManager.appendConfiguredModelChain({
				role: "default",
				entries: ["anthropic/claude-sonnet-4-5"],
				origin: "profile-activation",
				identity: profileName,
				explicitHead: true,
				sessionModelProfileState: oldState,
			});
			await targetManager.ensureOnDisk();
			await targetManager.flush();
			const targetFile = targetManager.getSessionFile();
			if (!targetFile) throw new Error("Expected changed-snapshot switch target file");
			await targetManager.close();

			expect(await session.switchSession(targetFile)).toBe(true);
			expect(session.getActiveModelProfile()).toBe(profileName);
			expect(session.configWarnings.some(warning => warning.includes("changed"))).toBe(true);
			expect(session.getAgentModelOverrides().executor).toBe("anthropic/claude-sonnet-4-5");
			expect(session.getAgentModelOverrides().planner ?? []).toEqual([]);
			expect(session.resolveRoleModel("planner")).toBeUndefined();
			expect(settings.get("task.agentModelOverrides")).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-opus-5-6",
			});
			expect(settings.getGlobal("modelProfile.default")).toBe(profileName);
		} finally {
			await session?.dispose();
			await settings.close();
		}
	});

	it("activates eager task delegation after publishing a session-scoped cross-provider role assignment", async () => {
		authStorage.setRuntimeApiKey("openai", "test-key");
		const { registry, sessionFile } = await saveVendorSplitSession(
			"vendor-split-live-edit",
			"models-vendor-split-live-edit.yml",
		);
		const settings = isolatedSettings({ "compaction.enabled": false, "tools.discoveryMode": "all" });
		let resumed: AgentSession | undefined;
		try {
			resumed = await coldResumeWithDiscoveredTools(settings, sessionFile, registry);
			expect(resumed.getActiveModelProfile()).toBe("vendor-split-live-edit");
			expect(resumed.getActiveToolNames()).not.toContain("task");
			expect(resumed.systemPrompt.join("\n")).not.toContain("Delegate by default for multi-file changes");
			const materialized = await materializeActiveModelProfileAssignments({
				session: resumed,
				settings,
				assignments: new Map([["executor", "anthropic/claude-opus-5-6"]]),
			});
			expect(materialized).toBe(true);
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.getActiveToolNames()).toContain("task");
			expect(resumed.systemPrompt.join("\n")).toContain("Delegate by default for multi-file changes");
		} finally {
			await resumed?.dispose();
			await settings.close();
		}
	});

	it("keeps delegation dirty when eager sync fails after a session-scoped role assignment", async () => {
		authStorage.setRuntimeApiKey("openai", "test-key");
		const { registry, sessionFile } = await saveVendorSplitSession(
			"vendor-split-sync-failure",
			"models-vendor-split-sync-failure.yml",
		);
		const settings = isolatedSettings({ "compaction.enabled": false, "tools.discoveryMode": "all" });
		let resumed: AgentSession | undefined;
		try {
			resumed = await coldResumeWithDiscoveredTools(settings, sessionFile, registry);
			const sync = vi
				.spyOn(resumed, "syncEagerDelegation")
				.mockRejectedValueOnce(new Error("injected sync failure"));
			try {
				const materialized = await materializeActiveModelProfileAssignments({
					session: resumed,
					settings,
					assignments: new Map([["executor", "anthropic/claude-opus-5-6"]]),
				});
				expect(materialized).toBe(true);
			} finally {
				sync.mockRestore();
			}
			expect(resumed.getAgentModelOverrides().executor).toBe("anthropic/claude-opus-5-6");
			expect(resumed.getActiveToolNames()).not.toContain("task");
			await expect(resumed.sendUserMessage("probe dirty delegation", { deliverAs: "followUp" })).rejects.toThrow(
				"Session delegation is not ready",
			);
		} finally {
			await resumed?.dispose();
			await settings.close();
		}
	});

	it("retires stale session-scoped state after a committed global activation with interrupted publication", async () => {
		const saved = await createSavedSession("session-a");
		const settings = isolatedSettings();
		let resumed: AgentSession | undefined;
		let recovered: AgentSession | undefined;
		try {
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.wasSessionProfileRestored()).toBe(true);
			const appendChain = vi
				.spyOn(resumed.sessionManager, "appendConfiguredModelChain")
				.mockImplementation(() => "unpublished-configured-model-chain");
			const appendState = vi
				.spyOn(resumed.sessionManager, "appendSessionModelProfileState")
				.mockImplementation(() => "unpublished-session-profile-state");
			try {
				await resumed.setDefaultModelProfileForControl("session-b", { persistDefault: true });
			} finally {
				appendChain.mockRestore();
				appendState.mockRestore();
			}
			expect(settings.getGlobal("modelProfile.default")).toBe("session-b");
			await resumed.dispose();
			resumed = undefined;
			recovered = await cold(settings, saved.file);
			expect(recovered.getActiveModelProfile()).toBe("session-b");
			expect(recovered.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(recovered.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-sonnet-4-5",
				planner: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-opus-5-6",
			});
		} finally {
			await recovered?.dispose();
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("resolves the current global profile roles for an embedded global-owned saved chain", async () => {
		const sessionDir = path.join(tempDir.path(), "embedded-global-role-sessions");
		const manager = SessionManager.create(tempDir.path(), sessionDir);
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: "session-a",
			explicitHead: true,
			cleared: false,
			sessionModelProfileState: {
				version: 1,
				preset: "session-a",
				sessionScoped: false,
				presetRoles: {
					defaultSelector: "anthropic/claude-sonnet-4-5",
					modelRoles: {},
					agentModelOverrides: {
						executor: "anthropic/claude-opus-5-6",
						architect: "anthropic/claude-opus-5-6",
						planner: "anthropic/claude-sonnet-4-6",
						critic: "anthropic/claude-sonnet-4-5",
					},
				},
				roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
			},
		});
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected embedded global profile transcript");
		await manager.close();

		await Bun.write(
			path.join(tempDir.path(), "config.yml"),
			YAML.stringify({ modelProfile: { default: "session-b" }, compaction: { enabled: false } }),
		);
		const embedded = await createEmbeddedAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			storage: { directory: sessionDir, file },
			systemPrompt: ["Test"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
			toolNames: [],
			skipPythonPreflight: true,
		});
		try {
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
			expect(embedded.session.getActiveModelProfile()).toBe("session-b");
			expect(embedded.session.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-sonnet-4-5",
				planner: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-opus-5-6",
			});
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}

		const clearedDir = path.join(tempDir.path(), "embedded-cleared-global-role-sessions");
		const clearedManager = SessionManager.create(tempDir.path(), clearedDir);
		clearedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: "session-a",
			explicitHead: true,
			cleared: false,
			sessionModelProfileState: {
				version: 1,
				preset: "session-a",
				sessionScoped: false,
				roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
			},
		});
		await clearedManager.ensureOnDisk();
		await clearedManager.flush();
		const clearedFile = clearedManager.getSessionFile();
		if (!clearedFile) throw new Error("Expected embedded cleared global profile transcript");
		await clearedManager.close();

		await Bun.write(path.join(tempDir.path(), "config.yml"), YAML.stringify({ compaction: { enabled: false } }));
		const cleared = await createEmbeddedAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			storage: { directory: clearedDir, file: clearedFile },
			systemPrompt: ["Test"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
			toolNames: [],
			skipPythonPreflight: true,
		});
		try {
			expect(cleared.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
			expect(cleared.session.getActiveModelProfile()).toBeUndefined();
			expect(cleared.session.getAgentModelOverrides().executor).toBeUndefined();
			expect(cleared.session.resolveRoleModel("executor")).toBeUndefined();
		} finally {
			await cleared.session.dispose();
			await cleared.releaseResources();
		}
	});

	it("keeps live session-scoped role edits out of Settings shared by sibling sessions", async () => {
		const profileName = "default-only-shared-live";
		const modelsFile = path.join(tempDir.path(), "models-default-only-live.yml");
		await Bun.write(
			modelsFile,
			YAML.stringify({
				profiles: {
					[profileName]: {
						required_providers: ["anthropic"],
						model_mapping: { default: "anthropic/claude-sonnet-4-5" },
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsFile);
		const sessionDir = path.join(tempDir.path(), "shared-settings-live-sessions");
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		savedManager.appendSessionModelProfileState({
			version: 1,
			preset: profileName,
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		});
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: profileName,
			explicitHead: true,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected saved live-edit session file");
		await savedManager.close();

		const sharedSettings = isolatedSettings();
		sharedSettings.set("task.agentModelOverrides", { critic: "anthropic/claude-sonnet-4-6" });
		const baseOptions = {
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: registry,
			settings: sharedSettings,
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
		};
		const sibling = (
			await createAgentSession({
				...baseOptions,
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				agentId: `shared-live-sibling-${crypto.randomUUID()}`,
			})
		).session;
		let resumed: AgentSession | undefined;
		try {
			const manager = await SessionManager.open(sessionFile);
			const created = await createAgentSession({
				...baseOptions,
				sessionManager: manager,
				agentId: `shared-live-resume-${crypto.randomUUID()}`,
			});
			resumed = created.session;
			expect(resumed.getActiveModelProfile()).toBe(profileName);
			const edited = "anthropic/claude-opus-5-6";
			expect(resumed.setSessionModelRoleAssignments(new Map([["executor", edited]] as const))).toBe(true);
			expect(resumed.getAgentModelOverrides().executor).toBe(edited);
			expect(resumed.resolveRoleModel("executor")).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(sharedSettings.get("task.agentModelOverrides").executor).toBeUndefined();
			expect(sibling.getAgentModelOverrides().executor).toBeUndefined();
			expect(sibling.resolveRoleModel("executor")).toBeUndefined();
			expect(sharedSettings.getGlobal("task.agentModelOverrides")).toEqual({
				critic: "anthropic/claude-sonnet-4-6",
			});
		} finally {
			await resumed?.dispose();
			await sibling.dispose();
			await sharedSettings.close();
		}
	});

	it("carries staged session profile state into a replacement default chain", async () => {
		const settings = isolatedSettings();
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings);
		const resumedSettings = isolatedSettings();
		let reopened: AgentSession | undefined;
		try {
			await activateModelProfile(
				{ session, modelRegistry, settings, profileName: "session-a" },
				{ persistDefault: false },
			);
			await session.setDefaultModelSelection(resolveModel("claude-sonnet-4-6"), ThinkingLevel.Off, {
				roleCycle: { role: "critic", chain: ["anthropic/claude-sonnet-4-6"] },
			});
			await session.setDefaultModelSelection(resolveModel("claude-opus-5-6"), ThinkingLevel.Off);
			const defaultChains = session.sessionManager
				.getBranch()
				.filter(
					(entry): entry is Extract<typeof entry, { type: "configured_model_chain" }> =>
						entry.type === "configured_model_chain" && entry.role === "default",
				);
			expect(defaultChains.length).toBeGreaterThanOrEqual(2);
			expect(defaultChains.at(-1)?.sessionModelProfileState).toMatchObject({
				preset: "session-a",
				sessionScoped: true,
				roleOverrides: { agentModelOverrides: { critic: "anthropic/claude-sonnet-4-6" } },
			});
			const file = await saveFile(session);
			await session.dispose();
			reopened = await cold(resumedSettings, file);
			expect(reopened.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(reopened.getActiveModelProfile()).toBe("session-a");
			expect(reopened.getAgentModelOverrides().critic).toBe("anthropic/claude-sonnet-4-6");
		} finally {
			await reopened?.dispose();
			await session.dispose();
			await settings.close();
			await resumedSettings.close();
		}
	});

	it("restores session model-role overrides after a failed session switch", async () => {
		const settings = isolatedSettings();
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "failed-switch-source"));
		manager.appendSessionModelProfileState({
			version: 1,
			preset: "session-a",
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		});
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: "session-a",
			explicitHead: true,
		});
		const session = makeSession(resolveModel("claude-sonnet-4-5"), settings, manager);
		try {
			const restored = await session.restorePersistedSessionModelProfile();
			expect(restored.restored).toBe(true);
			expect(session.getActiveModelProfile()).toBe("session-a");
			expect(session.setSessionModelRoleAssignments(new Map([["default", null]]))).toBe(true);
			expect(session.resolveConfiguredDefaultModel()).toBeUndefined();
			const targetManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "failed-switch-target"));
			targetManager.appendConfiguredModelChain({
				role: "default",
				entries: ["anthropic/missing-switch-target"],
				origin: "profile-activation",
				identity: "session-a",
				explicitHead: true,
			});
			await targetManager.ensureOnDisk();
			await targetManager.flush();
			const targetFile = targetManager.getSessionFile();
			if (!targetFile) throw new Error("Expected failed-switch target session file");
			await targetManager.close();
			expect(await session.switchSession(targetFile)).toBe(false);
			expect(session.getEffectiveModelRole("default")).toEqual([]);
			expect(session.resolveConfiguredDefaultModel()).toBeUndefined();
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("registers generate_image when the restored IMAGE role resolves only through the session credential scope", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		const credentialSessionId = `image-scope-${crypto.randomUUID()}`;
		const sonnet = resolveModel("claude-sonnet-4-5");
		const imageModel = resolveModel("claude-sonnet-4-6");
		const opus = resolveModel("claude-opus-5-6");
		const availability = vi
			.spyOn(modelRegistry, "getAvailable")
			.mockImplementation((sessionId?: string) =>
				sessionId === credentialSessionId ? [sonnet, imageModel, opus] : [sonnet, opus],
			);
		try {
			const selectedImage = "anthropic/claude-sonnet-4-6";
			expect(saved.session.setSessionModelRoleAssignments(new Map([["image", selectedImage]]))).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
			resumed = await cold(settings, saved.file, undefined, undefined, modelRegistry, {
				toolNames: ["read"],
				credentialSessionId,
			});
			expect(resumed.credentialSessionId).toBe(credentialSessionId);
			expect(resumed.getEffectiveModelRole("image")).toBe(selectedImage);
			expect(resumed.resolveRoleModel("image")?.id).toBe("claude-sonnet-4-6");
			expect(resumed.agent.state.tools.some(tool => tool.name === "generate_image")).toBe(true);
			expect(resumed.getActiveToolNames()).toContain("generate_image");
		} finally {
			availability.mockRestore();
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("resolves a restored unqualified canonical IMAGE role with the session sticky variant at execution", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		const credentialSessionId = `image-canonical-scope-${crypto.randomUUID()}`;
		const stickyVariant = resolveModel("claude-opus-5-6");
		const credentialRankedVariant = resolveModel("claude-sonnet-4-6");
		const resolveCanonical = vi.spyOn(modelRegistry, "resolveCanonicalModel");
		const getAvailable = vi.spyOn(modelRegistry, "getAvailable");
		try {
			const selectedImage = "claude-opus-5-6";
			expect(saved.session.setSessionModelRoleAssignments(new Map([["image", selectedImage]]))).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
			resumed = await cold(settings, saved.file, undefined, undefined, modelRegistry, {
				toolNames: ["read"],
				credentialSessionId,
			});
			expect(resumed.credentialSessionId).toBe(credentialSessionId);
			expect(resumed.sessionId).not.toBe(credentialSessionId);
			resolveCanonical.mockImplementation((canonicalId, options) => {
				if (canonicalId !== selectedImage) return undefined;
				return options?.sessionId === resumed!.sessionId ? stickyVariant : credentialRankedVariant;
			});
			const imageTool = resumed.agent.state.tools.find(tool => tool.name === "generate_image");
			expect(imageTool).toBeDefined();
			await expect(imageTool!.execute("image-canonical-call", { subject: "a cat" })).rejects.toMatchObject({
				code: "unsupported_image_provider",
				provider: stickyVariant.provider,
				modelId: stickyVariant.id,
			});
			expect(resolveCanonical).toHaveBeenCalledWith(
				selectedImage,
				expect.objectContaining({ sessionId: resumed.sessionId, credentialSessionId }),
			);
			expect(getAvailable).toHaveBeenCalledWith(credentialSessionId);
		} finally {
			resolveCanonical.mockRestore();
			getAvailable.mockRestore();
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("preserves a completed base-format staged session role cycle on cold resume", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const selectedImage = "anthropic/claude-opus-5-6";
			settings.set("modelRoles", { image: "anthropic/claude-sonnet-4-5" });
			saved.settings.set("modelRoles", { image: "anthropic/claude-sonnet-4-5" });
			const priorState = saved.session.sessionManager.buildSessionContext().sessionModelProfileState;
			if (!priorState) throw new Error("Expected saved session profile state");
			if (Object.hasOwn(priorState.roleOverrides.modelRoles, "image"))
				throw new Error("Expected fixture state to predate the staged image override");
			const baseState = {
				...priorState,
				roleOverrides: {
					...priorState.roleOverrides,
					modelRoles: { ...priorState.roleOverrides.modelRoles, image: selectedImage },
				},
			};
			// Base producer completed role-cycle writes state-bearing chain plus default/role
			// model_change entries without correlation ids. The staged chain introduces the
			// role override relative to the prior persisted state, which is the independent
			// completion evidence the legacy replay requires.
			saved.session.sessionManager.appendConfiguredModelChain({
				role: "default",
				entries: [selectedImage],
				origin: "profile-activation",
				identity: "session-a",
				explicitHead: true,
				cleared: false,
				sessionModelProfileState: baseState,
			});
			saved.session.sessionManager.appendThinkingLevelChange(ThinkingLevel.Off);
			saved.session.sessionManager.appendModelChange(selectedImage, "default");
			saved.session.sessionManager.appendModelChange(selectedImage, "image");
			await saveFile(saved.session);
			const context = saved.session.sessionManager.buildSessionContext();
			expect(context.sessionModelProfileState?.roleOverrides.modelRoles.image).toBe(selectedImage);
			await saved.session.dispose();
			resumed = await cold(settings, saved.file, undefined, undefined, modelRegistry, { toolNames: ["read"] });
			expect(resumed.getEffectiveModelRole("image")).toBe(selectedImage);
			expect(resumed.resolveRoleModel("image")?.id).toBe("claude-opus-5-6");
			expect(resumed.getActiveToolNames()).toContain("generate_image");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("preserves a first base-format staged session role cycle that bootstraps profile state on cold resume", async () => {
		const selectedImage = "anthropic/claude-opus-5-6";
		const settings = isolatedSettings();
		settings.set("modelRoles", { image: "anthropic/claude-sonnet-4-5" });
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		let file = "";
		try {
			manager.appendMessage({ role: "user", content: "before role selection", timestamp: Date.now() });
			const profileState = {
				version: 1 as const,
				preset: "session-a",
				sessionScoped: true,
				presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
				roleOverrides: { modelRoles: { image: selectedImage }, agentModelOverrides: {} },
			};
			// Base producer completed its first role cycle by bootstrapping profile state on the
			// legacy profile-activation chain, then appending default/role model_change entries.
			manager.appendConfiguredModelChain({
				role: "default",
				entries: [selectedImage],
				origin: "profile-activation",
				identity: "session-a",
				explicitHead: true,
				cleared: false,
				sessionModelProfileState: profileState,
			});
			manager.appendThinkingLevelChange(ThinkingLevel.Off);
			manager.appendModelChange(selectedImage, "default");
			manager.appendModelChange(selectedImage, "image");
			await manager.ensureOnDisk();
			await manager.flush();
			file = manager.getSessionFile() ?? "";
			expect(file).not.toBe("");
		} finally {
			await manager.close();
		}
		let resumed: AgentSession | undefined;
		try {
			resumed = await cold(settings, file, undefined, undefined, modelRegistry, { toolNames: ["read"] });
			expect(resumed.getEffectiveModelRole("image")).toBe(selectedImage);
			expect(resumed.resolveRoleModel("image")?.id).toBe("claude-opus-5-6");
		} finally {
			await resumed?.dispose();
			await settings.close();
		}
	});

	it("registers generate_image after restoring a session-only IMAGE role override without a global role", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const selectedImage = "anthropic/claude-opus-5-6";
			expect(saved.settings.getModelRole("image")).toBeUndefined();
			expect(saved.session.setSessionModelRoleAssignments(new Map([["image", selectedImage]]))).toBe(true);
			expect(
				saved.session.sessionManager.buildSessionContext().sessionModelProfileState?.roleOverrides.modelRoles.image,
			).toBe(selectedImage);
			await saveFile(saved.session);
			await saved.session.dispose();
			expect(settings.getModelRole("image")).toBeUndefined();
			resumed = await cold(settings, saved.file, undefined, undefined, modelRegistry, { toolNames: ["read"] });
			expect(resumed.getEffectiveModelRole("image")).toBe(selectedImage);
			expect(resumed.resolveRoleModel("image")?.id).toBe("claude-opus-5-6");
			const imageTool = resumed.agent.state.tools.find(tool => tool.name === "generate_image");
			expect(imageTool).toBeDefined();
			expect(resumed.getActiveToolNames()).toContain("generate_image");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("keeps generate_image inactive after restoring a session-only IMAGE role with an explicit empty tool selection", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const selectedImage = "anthropic/claude-opus-5-6";
			expect(saved.session.setSessionModelRoleAssignments(new Map([["image", selectedImage]]))).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
			resumed = await cold(settings, saved.file);
			expect(resumed.isExplicitEmptyToolSelection()).toBe(true);
			expect(resumed.getEffectiveModelRole("image")).toBe(selectedImage);
			expect(resumed.getActiveToolNames()).not.toContain("generate_image");
			expect(resumed.agent.state.tools.some(tool => tool.name === "generate_image")).toBe(false);
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("preserves a caller-supplied generate_image tool when restoring a session without a resolvable IMAGE role", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const file = await saveFile(saved.session);
			await saved.session.dispose();
			let callerExecuted = false;
			const callerTool: CustomTool = {
				name: "generate_image",
				label: "CallerGenerateImage",
				description: "Caller-owned image tool",
				parameters: z.object({}),
				async execute() {
					callerExecuted = true;
					return { content: [{ type: "text" as const, text: "caller-owned" }], details: undefined };
				},
			};
			resumed = await cold(settings, file, undefined, undefined, modelRegistry, {
				toolNames: ["read"],
				customTools: [callerTool],
			});
			expect(resumed.getEffectiveModelRole("image")).toBeUndefined();
			const imageTool = resumed.agent.state.tools.find(tool => tool.name === "generate_image");
			expect(imageTool).toBeDefined();
			expect(resumed.getActiveToolNames()).toContain("generate_image");
			await imageTool!.execute("caller-image-call", {});
			expect(callerExecuted).toBe(true);
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("removes the factory-registered generate_image tool when a restored session override makes the IMAGE role unresolvable", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		const globalImage = "anthropic/claude-opus-5-6";
		const unresolvedImage = "anthropic/missing-image-model";
		settings.set("modelRoles", { image: globalImage });
		try {
			expect(saved.session.setSessionModelRoleAssignments(new Map([["image", unresolvedImage]]))).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
			resumed = await cold(settings, saved.file, undefined, undefined, modelRegistry, { toolNames: ["read"] });
			expect(resumed.getEffectiveModelRole("image")).toBe(unresolvedImage);
			expect(resumed.resolveRoleModel("image")).toBeUndefined();
			expect(resumed.getActiveToolNames()).not.toContain("generate_image");
			expect(resumed.getAllToolNames()).not.toContain("generate_image");
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("preserves a caller-owned generate_image tool when a factory registration exists and the restored IMAGE role is unresolvable", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		const globalImage = "anthropic/claude-opus-5-6";
		const unresolvedImage = "anthropic/missing-image-model";
		settings.set("modelRoles", { image: globalImage });
		try {
			expect(saved.session.setSessionModelRoleAssignments(new Map([["image", unresolvedImage]]))).toBe(true);
			await saveFile(saved.session);
			await saved.session.dispose();
			let callerExecuted = false;
			const callerTool: CustomTool = {
				name: "generate_image",
				label: "CallerGenerateImage",
				description: "Caller-owned image tool",
				parameters: z.object({}),
				async execute() {
					callerExecuted = true;
					return { content: [{ type: "text" as const, text: "caller-owned" }], details: undefined };
				},
			};
			resumed = await cold(settings, saved.file, undefined, undefined, modelRegistry, {
				toolNames: ["read"],
				customTools: [callerTool],
			});
			expect(resumed.getEffectiveModelRole("image")).toBe(unresolvedImage);
			expect(resumed.resolveRoleModel("image")).toBeUndefined();
			const imageTool = resumed.agent.state.tools.find(tool => tool.name === "generate_image");
			expect(imageTool).toBeDefined();
			expect(resumed.getActiveToolNames()).toContain("generate_image");
			await imageTool!.execute("caller-image-call", {});
			expect(callerExecuted).toBe(true);
		} finally {
			await resumed?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("deactivates and reactivates generate_image across session switches based on the resolvable IMAGE role", async () => {
		const savedImage = await createSavedSession("session-a");
		const savedPlain = await createSavedSession("session-b");
		let resumed: AgentSession | undefined;
		const settings = isolatedSettings();
		try {
			const selectedImage = "anthropic/claude-opus-5-6";
			expect(savedImage.session.setSessionModelRoleAssignments(new Map([["image", selectedImage]]))).toBe(true);
			const imageFile = await saveFile(savedImage.session);
			const plainFile = await saveFile(savedPlain.session);
			resumed = await cold(settings, imageFile, undefined, undefined, modelRegistry, { toolNames: ["read"] });
			expect(resumed.getEffectiveModelRole("image")).toBe(selectedImage);
			expect(resumed.getActiveToolNames()).toContain("generate_image");
			expect(await resumed.switchSession(plainFile)).toBe(true);
			expect(resumed.getEffectiveModelRole("image")).toBeUndefined();
			expect(resumed.getActiveToolNames()).not.toContain("generate_image");
			expect(await resumed.switchSession(imageFile)).toBe(true);
			expect(resumed.getEffectiveModelRole("image")).toBe(selectedImage);
			expect(resumed.getActiveToolNames()).toContain("generate_image");
		} finally {
			await resumed?.dispose();
			await savedImage.session.dispose();
			await savedPlain.session.dispose();
			await savedImage.settings.close();
			await savedPlain.settings.close();
			await settings.close();
		}
	});

	it("does not register generate_image after restoring a session-only IMAGE role in a confined session", async () => {
		const settings = isolatedSettings();
		const manager = SessionManager.inMemory(tempDir.path());
		manager.confineToCwd();
		const imageSelector = "anthropic/claude-opus-5-6";
		const profileState = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: { image: imageSelector }, agentModelOverrides: {} },
		};
		manager.appendSessionModelProfileState(profileState);
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: "session-a",
			explicitHead: true,
			sessionModelProfileState: profileState,
		});
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: resolveModel("claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: manager,
			settings,
			modelRegistry,
			rebuildSystemPrompt: async toolNames => ({ systemPrompt: [`tools:${toolNames.join(",")}`] }),
		});
		try {
			const restored = await session.restorePersistedSessionModelProfile();
			expect(restored.restored).toBe(true);
			expect(session.sessionManager.isFilesystemConfined()).toBe(true);
			expect(session.getEffectiveModelRole("image")).toBe(imageSelector);
			// Role-specific available models are advertised without activating the external image tool.
			expect(session.resolveRoleModel("image")?.id).toBe("claude-opus-5-6");
			expect(session.getActiveToolNames()).not.toContain("generate_image");
			expect(session.getAllToolNames()).not.toContain("generate_image");
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("rolls back a failed image tool publication and retries synchronization", async () => {
		const settings = isolatedSettings();
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "image-sync-retry-source"));
		const imageSelector = "anthropic/claude-opus-5-6";
		const profileState = {
			version: 1 as const,
			preset: "session-a",
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: { image: imageSelector }, agentModelOverrides: {} },
		};
		manager.appendSessionModelProfileState(profileState);
		manager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: "session-a",
			explicitHead: true,
			sessionModelProfileState: profileState,
		});
		let failImagePublication = true;
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: resolveModel("claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: manager,
			settings,
			modelRegistry,
			rebuildSystemPrompt: async toolNames => {
				if (failImagePublication && toolNames.includes("generate_image")) {
					failImagePublication = false;
					throw new Error("injected image tool publication failure");
				}
				return { systemPrompt: [`tools:${toolNames.join(",")}`] };
			},
		});
		try {
			const restored = await session.restorePersistedSessionModelProfile();
			expect(restored.restored).toBe(true);
			expect(session.getEffectiveModelRole("image")).toBe(imageSelector);
			expect(session.getActiveToolNames()).not.toContain("generate_image");
			expect(session.getAllToolNames()).not.toContain("generate_image");
			await session.syncEagerDelegation();
			expect(session.getAllToolNames()).toContain("generate_image");
			expect(session.getActiveToolNames()).toContain("generate_image");
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("lets an explicit tool selection supersede in-flight image tool reconciliation", async () => {
		const settings = isolatedSettings();
		settings.setModelRole("image", "anthropic/claude-opus-5-6");
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read tool",
			parameters: z.object({ value: z.string() }),
			strict: true,
			async execute() {
				return { content: [{ type: "text", text: "read executed" }] };
			},
		};
		const toolRegistry = new Map<string, AgentTool>([["read", readTool]]);
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "image-reconcile-race"));
		const reconcileRebuildStarted = Promise.withResolvers<void>();
		const reconcileRebuildReleased = Promise.withResolvers<void>();
		let imageRebuilds = 0;
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: resolveModel("claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry,
			rebuildSystemPrompt: async toolNames => {
				if (toolNames.includes("generate_image") && ++imageRebuilds === 1) {
					reconcileRebuildStarted.resolve();
					await reconcileRebuildReleased.promise;
				}
				return { systemPrompt: [`tools:${toolNames.join(",")}`] };
			},
		});
		try {
			const reconciliation = session.syncEagerDelegation().catch(error => error);
			await reconcileRebuildStarted.promise;
			await session.setActiveToolsByName(["read"], { persistMCPSelection: false });
			expect(session.getActiveToolNames()).toEqual(["read"]);
			reconcileRebuildReleased.resolve();
			expect(await reconciliation).toBeInstanceOf(Error);
			expect(session.getActiveToolNames()).toEqual(["read"]);
			expect(session.getAllToolNames()).not.toContain("generate_image");
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("preserves generate_image explicitly selected while reconciliation is superseded", async () => {
		const settings = isolatedSettings();
		settings.setModelRole("image", "anthropic/claude-opus-5-6");
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read tool",
			parameters: z.object({ value: z.string() }),
			strict: true,
			async execute() {
				return { content: [{ type: "text", text: "read executed" }] };
			},
		};
		const toolRegistry = new Map<string, AgentTool>([["read", readTool]]);
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "image-reconcile-selected-race"));
		const reconcileRebuildStarted = Promise.withResolvers<void>();
		const reconcileRebuildReleased = Promise.withResolvers<void>();
		let imageRebuilds = 0;
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: resolveModel("claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry,
			rebuildSystemPrompt: async toolNames => {
				if (toolNames.includes("generate_image") && ++imageRebuilds === 1) {
					reconcileRebuildStarted.resolve();
					await reconcileRebuildReleased.promise;
				}
				return { systemPrompt: [`tools:${toolNames.join(",")}`] };
			},
		});
		try {
			const reconciliation = session.syncEagerDelegation().catch(error => error);
			await reconcileRebuildStarted.promise;
			await session.setActiveToolsByName(["read", "generate_image"], { persistMCPSelection: false });
			expect(session.getActiveToolNames()).toEqual(["read", "generate_image"]);
			reconcileRebuildReleased.resolve();
			expect(await reconciliation).toBeInstanceOf(Error);
			expect(session.getActiveToolNames()).toEqual(["read", "generate_image"]);
			expect(session.getAllToolNames()).toContain("generate_image");
			await session.setActiveToolsByName(["generate_image"], { persistMCPSelection: false });
			expect(session.getActiveToolNames()).toEqual(["generate_image"]);
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("does not reactivate generate_image after an explicit active-tool selection excludes it", async () => {
		const settings = isolatedSettings();
		settings.setModelRole("image", "anthropic/claude-opus-5-6");
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read tool",
			parameters: z.object({ value: z.string() }),
			strict: true,
			async execute() {
				return { content: [{ type: "text", text: "read executed" }] };
			},
		};
		const toolRegistry = new Map<string, AgentTool>([["read", readTool]]);
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "image-reconcile-explicit"));
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: resolveModel("claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry,
		});
		try {
			await session.syncEagerDelegation();
			expect(session.getActiveToolNames()).toContain("generate_image");
			await session.setActiveToolsByName(["read"], { persistMCPSelection: false });
			expect(session.getActiveToolNames()).toEqual(["read"]);
			await session.syncEagerDelegation();
			expect(session.getActiveToolNames()).toEqual(["read"]);
			expect(session.getActiveToolNames()).not.toContain("generate_image");
			await session.setActiveToolsByName([], { persistMCPSelection: false });
			expect(session.getActiveToolNames()).toEqual([]);
			await session.syncEagerDelegation();
			expect(session.getActiveToolNames()).toEqual([]);
			expect(session.getAllToolNames()).toContain("generate_image");
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("rebases image tool reconciliation after an internal active-set change during prompt rebuild", async () => {
		const settings = isolatedSettings();
		settings.setModelRole("image", "anthropic/claude-opus-5-6");
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Read tool",
			parameters: z.object({ value: z.string() }),
			strict: true,
			async execute() {
				return { content: [{ type: "text", text: "read executed" }] };
			},
		};
		const toolRegistry = new Map<string, AgentTool>([["read", readTool]]);
		const manager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "image-reconcile-rebase"));
		const reconcileRebuildStarted = Promise.withResolvers<void>();
		const reconcileRebuildReleased = Promise.withResolvers<void>();
		let imageRebuilds = 0;
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: resolveModel("claude-sonnet-4-5"), systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry,
			rebuildSystemPrompt: async toolNames => {
				if (toolNames.includes("generate_image") && ++imageRebuilds === 1) {
					reconcileRebuildStarted.resolve();
					await reconcileRebuildReleased.promise;
				}
				return { systemPrompt: [`tools:${toolNames.join(",")}`] };
			},
		});
		try {
			const reconciliation = session.syncEagerDelegation();
			await reconcileRebuildStarted.promise;
			await session.setActiveToolsByName(["read"], { explicit: false, persistMCPSelection: false });
			expect(session.getActiveToolNames()).toEqual(["read"]);
			reconcileRebuildReleased.resolve();
			await reconciliation;
			expect(session.getActiveToolNames()).toEqual(["read", "generate_image"]);
			expect(session.getAllToolNames()).toContain("generate_image");
		} finally {
			await session.dispose();
			await settings.close();
		}
	});

	it("forwards session-owned IMAGE role overrides to custom tool consumers and the selector baseline", async () => {
		const profileName = "image-probe-session";
		const modelsFile = path.join(tempDir.path(), "models-image-probe.yml");
		await Bun.write(
			modelsFile,
			YAML.stringify({
				profiles: {
					[profileName]: {
						required_providers: ["anthropic"],
						model_mapping: { default: "anthropic/claude-sonnet-4-5" },
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsFile);
		const sessionDir = path.join(tempDir.path(), "image-probe-sessions");
		const savedManager = SessionManager.create(tempDir.path(), sessionDir);
		savedManager.appendSessionModelProfileState({
			version: 1,
			preset: profileName,
			sessionScoped: true,
			presetRoles: { defaultSelector: "anthropic/claude-sonnet-4-5", modelRoles: {}, agentModelOverrides: {} },
			roleOverrides: { modelRoles: {}, agentModelOverrides: {} },
		});
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-sonnet-4-5"],
			origin: "profile-activation",
			identity: profileName,
			explicitHead: true,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const sessionFile = savedManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected image-probe session file");
		await savedManager.close();

		const settings = isolatedSettings();
		const baselineImage = "anthropic/claude-sonnet-4-5";
		const editedImage = "anthropic/claude-opus-5-6";
		settings.set("modelRoles", { image: baselineImage });
		const observed: Array<string | undefined> = [];
		const probeTool: CustomTool = {
			name: "probe_image_role",
			label: "ProbeImageRole",
			description: "Resolve the effective image role model",
			parameters: z.object({}),
			async execute(_toolCallId, _params, _onUpdate, ctx) {
				const model = resolveImageRoleModel(ctx.settings!, registry);
				const resolved = model ? `${model.provider}/${model.id}` : undefined;
				observed.push(resolved);
				return { content: [{ type: "text", text: resolved ?? "none" }], details: undefined };
			},
		};
		let resumed: AgentSession | undefined;
		const previousTheme = theme;
		let selector: ModelSelectorComponent | undefined;
		const commits: Array<{ role: string; expectedChain: readonly string[] }> = [];
		try {
			setThemeInstance(await loadTestTheme());
			const manager = await SessionManager.open(sessionFile);
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry: registry,
				settings,
				sessionManager: manager,
				agentId: `image-probe-${crypto.randomUUID()}`,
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
				customTools: [probeTool],
			});
			resumed = created.session;
			expect(resumed.getActiveModelProfile()).toBe(profileName);
			expect(settings.getModelRole("image")).toBe(baselineImage);
			const probe = resumed.agent.state.tools.find(tool => tool.name === "probe_image_role");
			expect(probe).toBeDefined();
			await probe!.execute("probe-baseline", {}, undefined, undefined);
			expect(observed.at(-1)).toBe(baselineImage);

			expect(resumed.setSessionModelRoleAssignments(new Map([["image", editedImage]]))).toBe(true);
			expect(settings.getModelRole("image")).toBe(baselineImage);
			await probe!.execute("probe-edited", {}, undefined, undefined);
			expect(observed.at(-1)).toBe(editedImage);

			selector = new ModelSelectorComponent(
				{ requestRender() {}, requestLayoutRender() {} } as unknown as TUI,
				resumed.model,
				settings,
				registry,
				registry.getAvailable(resumed.credentialSessionId).map(model => ({ model })),
				() => {},
				() => {},
				{
					rolesFirst: true,
					activeModelProfile: resumed.getActiveModelProfile(),
					currentThinkingLevel: resumed.thinkingLevel,
					getAgentModelOverrides: () => resumed!.getAgentModelOverrides(),
					getModelRole: role => resumed!.getEffectiveModelRole(role),
					onProfileRoleChainCommit: async change => {
						commits.push({ role: change.role, expectedChain: change.expectedChain });
						return resumed!.setSessionModelRoleAssignments(new Map([[change.role as "image", change.chain]]));
					},
				},
			);
			for (let i = 0; i < 8; i++) await Bun.sleep(0);
			const rendered = Bun.stripANSI(selector.render(150).join("\n"));
			const imageRow = rendered.split("\n").find(line => line.includes("IMAGE"));
			expect(imageRow).toContain("claude-opus-5-6");
			expect(imageRow).not.toContain("claude-sonnet-4-5");
			for (let i = 0; i < 30; i++) {
				const selected = Bun.stripANSI(selector.render(150).join("\n"))
					.split("\n")
					.find(line => line.includes("›"));
				if (selected?.includes("IMAGE")) break;
				selector.handleInput("\x1b[B");
			}
			selector.handleInput("\x7f");
			selector.handleInput("\x7f");
			await Bun.sleep(0);
			expect(commits).toHaveLength(1);
			expect(commits[0]!.expectedChain[0]).toStartWith(editedImage);
			expect(settings.getModelRole("image")).toBe(baselineImage);
			await probe!.execute("probe-cleared", {}, undefined, undefined);
			expect(observed.at(-1)).toBeUndefined();
		} finally {
			selector?.dispose?.();
			await resumed?.dispose();
			setThemeInstance(previousTheme);
			await settings.close();
		}
	});

	it("keeps a startup --model choice and installs the global preset roles on cold resume", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = initialState("session-a");
		let first: AgentSession | undefined;
		let second: AgentSession | undefined;
		const s2 = initialState("session-a");
		try {
			first = await cold(s1, undefined, undefined, m);
			expect(first.getActiveModelProfile()).toBe("session-a");
			expect(first.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(first.getConfiguredModelChainState("default")?.origin).toBe("startup-override");
			const file = await saveFile(first);
			await first.dispose();
			first = undefined;
			second = await cold(s2, file);
			expect(second.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(second.getActiveModelProfile()).toBe("session-a");
			expect(second.getConfiguredModelChainState("default")?.origin).toBe("startup-override");
			expect(second.getConfiguredModelChain("default")?.[0]).toStartWith("anthropic/claude-sonnet-4-6");
			expect(s2.get("task.agentModelOverrides")).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				architect: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
			const previousTheme = theme;
			let selector: ModelSelectorComponent | undefined;
			try {
				setThemeInstance(await loadTestTheme());
				selector = new ModelSelectorComponent(
					{ requestRender() {}, requestLayoutRender() {} } as unknown as TUI,
					second.model,
					s2,
					modelRegistry,
					modelRegistry.getAvailable(second.credentialSessionId).map(model => ({ model })),
					() => {},
					() => {},
					{
						rolesFirst: true,
						activeModelProfile: second.getActiveModelProfile(),
						configuredDefaultChain: second.getConfiguredModelChain("default"),
						currentThinkingLevel: second.thinkingLevel,
						getAgentModelOverrides: () => second!.getAgentModelOverrides(),
						getModelRole: role => second!.getEffectiveModelRole(role),
					},
				);
				for (let i = 0; i < 8; i++) await Bun.sleep(0);
				const rendered = Bun.stripANSI(selector.render(160).join("\n"));
				const defaultRow = rendered.split("\n").find(line => line.includes("DEFAULT"));
				expect(defaultRow).toContain("anthropic/claude-sonnet-4-6");
				expect(defaultRow).not.toContain("anthropic/claude-sonnet-4-5");
				expect(rendered).toContain("session-a");
			} finally {
				selector?.dispose?.();
				setThemeInstance(previousTheme);
			}
		} finally {
			await first?.dispose();
			await second?.dispose();
			await s1.close();
			await s2.close();
		}
	});

	it("keeps a startup --model choice and installs the global preset roles on /resume", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = initialState("session-a");
		const s2 = initialState("session-a");
		let first: AgentSession | undefined;
		let source: AgentSession | undefined;
		try {
			first = await cold(s1, undefined, undefined, m);
			const file = await saveFile(first);
			await first.dispose();
			first = undefined;
			source = makeSession(resolveModel("claude-sonnet-4-5"), s2);
			expect(await source.switchSession(file)).toBe(true);
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(source.getActiveModelProfile()).toBe("session-a");
			expect(source.getConfiguredModelChainState("default")?.origin).toBe("startup-override");
			expect(source.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
		} finally {
			await first?.dispose();
			await source?.dispose();
			await s1.close();
			await s2.close();
		}
	});

	it("keeps a startup --model choice and installs the global preset roles in embedded resume", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = initialState("session-a");
		let first: AgentSession | undefined;
		let embedded: EmbeddedAgentSessionResult | undefined;
		try {
			first = await cold(s1, undefined, undefined, m);
			const file = await saveFile(first);
			await first.dispose();
			first = undefined;
			embedded = await embeddedResume(file, "session-a");
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(embedded.session.getActiveModelProfile()).toBe("session-a");
			expect(embedded.session.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
		} finally {
			await first?.dispose();
			await embedded?.session.dispose();
			await embedded?.releaseResources();
			await s1.close();
		}
	});

	it("matches live state when a concrete pick turns the global preset off (pin)", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = initialState("session-a");
		let live: AgentSession | undefined;
		let resumed: AgentSession | undefined;
		try {
			live = await cold(s1);
			expect(live.getActiveModelProfile()).toBe("session-a");
			await live.setModel(m, "default", {
				cause: "user-selection",
				selector: "anthropic/claude-sonnet-4-6",
				thinkingLevel: ThinkingLevel.Off,
			});
			expect(live.getActiveModelProfile()).toBeUndefined();
			expect(live.getSessionModelProfileState()?.preset).toBeNull();
			expect(s1.getGlobal("modelProfile.default")).toBeUndefined();
			const materializedRoles = s1.getGlobal("modelRoles");
			const materializedOverrides = s1.getGlobal("task.agentModelOverrides");
			expect(materializedOverrides).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
			const file = await saveFile(live);
			await live.dispose();
			live = undefined;
			const s2 = isolatedSettings();
			if (materializedRoles) s2.set("modelRoles", materializedRoles);
			if (materializedOverrides) s2.set("task.agentModelOverrides", materializedOverrides);
			try {
				resumed = await cold(s2, file);
				expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
				expect(resumed.getActiveModelProfile()).toBeUndefined();
				expect(resumed.getConfiguredModelChainState("default")?.origin).toBe("model_selection");
				expect(resumed.getSessionModelProfileState()?.preset).toBeNull();
				expect(resumed.getAgentModelOverrides()).toMatchObject({
					executor: "anthropic/claude-opus-5-6",
					planner: "anthropic/claude-sonnet-4-6",
					critic: "anthropic/claude-sonnet-4-5",
				});
			} finally {
				await s2.close();
			}
		} finally {
			await live?.dispose();
			await resumed?.dispose();
			await s1.close();
		}
	});

	it("applies the global preset roles to a session-only model pick on /resume and embedded resume", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const pickSettings = isolatedSettings();
		const picker = makeSession(resolveModel("claude-sonnet-4-5"), pickSettings);
		let source: AgentSession | undefined;
		let embedded: EmbeddedAgentSessionResult | undefined;
		const switchSettings = initialState("session-a");
		try {
			picker.sessionManager.appendModelChange("anthropic/claude-sonnet-4-5", "default");
			await picker.setModel(m, "default", {
				cause: "user-selection",
				selector: "anthropic/claude-sonnet-4-6",
				thinkingLevel: ThinkingLevel.Off,
			});
			const file = await saveFile(picker);
			source = makeSession(resolveModel("claude-sonnet-4-5"), switchSettings);
			expect(await source.switchSession(file)).toBe(true);
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(source.getActiveModelProfile()).toBe("session-a");
			expect(source.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
			await source.dispose();
			source = undefined;
			await picker.dispose();
			embedded = await embeddedResume(file, "session-a");
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(embedded.session.getActiveModelProfile()).toBe("session-a");
			expect(embedded.session.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
		} finally {
			await source?.dispose();
			await embedded?.session.dispose();
			await embedded?.releaseResources();
			await picker.dispose();
			await pickSettings.close();
			await switchSettings.close();
		}
	});

	it("keeps a session preset over the global default on cold resume, /resume, and embedded resume (pin)", async () => {
		const saved = await createSavedSession("session-a");
		let resumed: AgentSession | undefined;
		let source: AgentSession | undefined;
		let embedded: EmbeddedAgentSessionResult | undefined;
		const settings = initialState("session-b");
		try {
			resumed = await cold(settings, saved.file);
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(resumed.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
			expect(settings.getGlobal("modelProfile.default")).toBe("session-b");
			await resumed.dispose();
			resumed = undefined;
			source = makeSession(resolveModel("claude-sonnet-4-6"), initialState("session-b"));
			expect(await source.switchSession(saved.file)).toBe(true);
			expect(source.getActiveModelProfile()).toBe("session-a");
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(source.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
			await source.dispose();
			source = undefined;
			embedded = await embeddedResume(saved.file, "session-b");
			expect(embedded.session.getActiveModelProfile()).toBe("session-a");
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(embedded.session.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
		} finally {
			await resumed?.dispose();
			await source?.dispose();
			await embedded?.session.dispose();
			await embedded?.releaseResources();
			await saved.session.dispose();
			await saved.settings.close();
			await settings.close();
		}
	});

	it("keeps the clear record when --model replaces a session preset and applies global preset roles", async () => {
		const saved = await createSavedSession("session-a");
		const m = resolveModel("claude-sonnet-4-5");
		const s1 = initialState("session-b");
		let overridden: AgentSession | undefined;
		let later: AgentSession | undefined;
		const s2 = initialState("session-b");
		try {
			overridden = await cold(s1, saved.file, undefined, m);
			expect(overridden.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
			expect(overridden.getActiveModelProfile()).toBe("session-b");
			expect(overridden.getConfiguredModelChainState("default")?.origin).toBe("startup-override");
			expect(overridden.getSessionModelProfileState()?.preset).toBeNull();
			expect(overridden.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-sonnet-4-5",
				planner: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-opus-5-6",
			});
			expect(s1.get("task.agentModelOverrides")).not.toHaveProperty("critic", "anthropic/claude-sonnet-4-5:high");
			const file = await saveFile(overridden);
			await overridden.dispose();
			overridden = undefined;
			later = await cold(s2, file);
			expect(later.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
			expect(later.getActiveModelProfile()).toBe("session-b");
			expect(later.getSessionModelProfileState()?.preset).toBeNull();
			expect(later.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-sonnet-4-5",
				planner: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-opus-5-6",
			});
			expect(later.getAgentModelOverrides()).not.toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-sonnet-4-5:high",
			});
		} finally {
			await overridden?.dispose();
			await later?.dispose();
			await saved.session.dispose();
			await saved.settings.close();
			await s1.close();
			await s2.close();
		}
	});

	it("follows a changed global preset for a startup --model session on cold, /resume, and embedded resume", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = initialState("session-a");
		let first: AgentSession | undefined;
		let coldResume: AgentSession | undefined;
		let source: AgentSession | undefined;
		let embedded: EmbeddedAgentSessionResult | undefined;
		const s2 = initialState("session-b");
		const switchSettings = initialState("session-b");
		try {
			first = await cold(s1, undefined, undefined, m);
			const file = await saveFile(first);
			await first.dispose();
			first = undefined;
			coldResume = await cold(s2, file);
			expect(coldResume.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(coldResume.getActiveModelProfile()).toBe("session-b");
			expect(coldResume.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-sonnet-4-5",
				planner: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-opus-5-6",
			});
			await coldResume.dispose();
			coldResume = undefined;
			source = makeSession(resolveModel("claude-sonnet-4-5"), switchSettings);
			expect(await source.switchSession(file)).toBe(true);
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(source.getActiveModelProfile()).toBe("session-b");
			expect(source.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-sonnet-4-5",
				planner: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-opus-5-6",
			});
			await source.dispose();
			source = undefined;
			embedded = await embeddedResume(file, "session-b");
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(embedded.session.getActiveModelProfile()).toBe("session-b");
			expect(embedded.session.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-sonnet-4-5",
				planner: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-opus-5-6",
			});
		} finally {
			await first?.dispose();
			await coldResume?.dispose();
			await source?.dispose();
			await embedded?.session.dispose();
			await embedded?.releaseResources();
			await s1.close();
			await s2.close();
			await switchSettings.close();
		}
	});

	it("keeps --model only with no global preset on cold resume, /resume, and embedded resume (pin)", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = isolatedSettings();
		let first: AgentSession | undefined;
		let coldResume: AgentSession | undefined;
		let source: AgentSession | undefined;
		let embedded: EmbeddedAgentSessionResult | undefined;
		const s2 = isolatedSettings();
		const switchSettings = isolatedSettings();
		try {
			first = await cold(s1, undefined, undefined, m);
			const file = await saveFile(first);
			await first.dispose();
			first = undefined;
			coldResume = await cold(s2, file);
			expect(coldResume.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(coldResume.getActiveModelProfile()).toBeUndefined();
			expect(coldResume.getConfiguredModelChainState("default")?.origin).toBe("startup-override");
			expect(s2.get("task.agentModelOverrides")).not.toHaveProperty("executor");
			await coldResume.dispose();
			coldResume = undefined;
			source = makeSession(resolveModel("claude-sonnet-4-5"), switchSettings);
			expect(await source.switchSession(file)).toBe(true);
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(source.getActiveModelProfile()).toBeUndefined();
			expect(switchSettings.get("task.agentModelOverrides")).not.toHaveProperty("executor");
			await source.dispose();
			source = undefined;
			embedded = await embeddedResume(file);
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(embedded.session.getActiveModelProfile()).toBeUndefined();
			expect(embedded.session.getAgentModelOverrides()).not.toHaveProperty("executor");
		} finally {
			await first?.dispose();
			await coldResume?.dispose();
			await source?.dispose();
			await embedded?.session.dispose();
			await embedded?.releaseResources();
			await s1.close();
			await s2.close();
			await switchSettings.close();
		}
	});

	it("uses the current global preset under useCurrentDefault with a startup --model session (pin)", async () => {
		const m = resolveModel("claude-opus-5-6");
		const s1 = initialState("session-a");
		let first: AgentSession | undefined;
		let resumed: AgentSession | undefined;
		const s2 = initialState("session-b");
		s2.set("session.resumeModelBehavior", "useCurrentDefault");
		try {
			first = await cold(s1, undefined, undefined, m);
			expect(first.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			const file = await saveFile(first);
			await first.dispose();
			first = undefined;
			resumed = await cold(s2, file);
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(resumed.getActiveModelProfile()).toBe("session-b");
			expect(s2.get("task.agentModelOverrides")).toMatchObject({
				executor: "anthropic/claude-sonnet-4-5",
				planner: "anthropic/claude-opus-5-6",
				critic: "anthropic/claude-opus-5-6",
			});
		} finally {
			await first?.dispose();
			await resumed?.dispose();
			await s1.close();
			await s2.close();
		}
	});

	it("keeps the global config unchanged after embedded resume and a session model selection with a project-sourced default", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const m2 = resolveModel("claude-opus-5-6");
		const workspace = await durableProjectWorkspace("session-a", "session-b");
		const s1 = await Settings.loadForScope({ cwd: workspace.cwd, agentDir: workspace.agentDir });
		let file: string;
		try {
			file = await saveStartupOverrideSession(s1, m, workspace);
		} finally {
			await s1.close();
		}
		const before = await Bun.file(workspace.configPath).text();
		let embedded: EmbeddedAgentSessionResult | undefined;
		try {
			embedded = await createEmbeddedAgentSession({
				cwd: workspace.cwd,
				agentDir: workspace.agentDir,
				authStorage,
				storage: { directory: path.dirname(file), file },
				systemPrompt: ["Test"],
				trustedPromptOnly: true,
				disableExtensionDiscovery: true,
				enableMCP: false,
				enableLsp: false,
				slashCommands: [],
				toolNames: [],
				skipPythonPreflight: true,
			});
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(embedded.session.getActiveModelProfile()).toBe("session-a");
			await embedded.session.setModelTemporary(m2, ThinkingLevel.Low, {
				persistAsSessionDefault: true,
				cause: "user-selection",
			});
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(await Bun.file(workspace.configPath).text()).toBe(before);
		} finally {
			await embedded?.session.dispose();
			await embedded?.releaseResources();
		}
	}, 20000);

	it("keeps the global config unchanged after fresh embedded project-default activation and session model selection", async () => {
		const m2 = resolveModel("claude-opus-5-6");
		const workspace = await durableProjectWorkspace("session-a", "session-b");
		const embedded = await createEmbeddedAgentSession({
			cwd: workspace.cwd,
			agentDir: workspace.agentDir,
			authStorage,
			storage: { directory: path.join(tempDir.path(), "fresh-embedded-sessions") },
			systemPrompt: ["Test"],
			trustedPromptOnly: true,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			slashCommands: [],
			toolNames: [],
			skipPythonPreflight: true,
		});
		try {
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
			expect(embedded.session.getActiveModelProfile()).toBe("session-a");
			const before = await Bun.file(workspace.configPath).text();
			await embedded.session.setModelTemporary(m2, ThinkingLevel.Low, {
				persistAsSessionDefault: true,
				cause: "user-selection",
			});
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(await Bun.file(workspace.configPath).text()).toBe(before);
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	}, 20000);

	it("keeps the global config unchanged after startup resume and a session model selection with a project-sourced default (pin)", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const m2 = resolveModel("claude-opus-5-6");
		const workspace = await durableProjectWorkspace("session-a", "session-b");
		const s1 = await Settings.loadForScope({ cwd: workspace.cwd, agentDir: workspace.agentDir });
		let file: string;
		try {
			file = await saveStartupOverrideSession(s1, m, workspace);
		} finally {
			await s1.close();
		}
		const before = await Bun.file(workspace.configPath).text();
		const s2 = await Settings.loadForScope({ cwd: workspace.cwd, agentDir: workspace.agentDir });
		let resumed: AgentSession | undefined;
		try {
			resumed = await openColdSession(s2, { ...workspace, file });
			await applyStartupProfiles(resumed, s2);
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(resumed.getActiveModelProfile()).toBe("session-a");
			expect(resumed.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
			await resumed.setModelTemporary(m2, ThinkingLevel.Low, {
				persistAsSessionDefault: true,
				cause: "user-selection",
			});
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(await Bun.file(workspace.configPath).text()).toBe(before);
		} finally {
			await resumed?.dispose();
			await s2.close();
		}
	}, 20000);

	it("keeps the global config unchanged after /resume and a session model selection with a project-sourced default (pin)", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const m2 = resolveModel("claude-opus-5-6");
		const workspace = await durableProjectWorkspace("session-a", "session-b");
		const s1 = await Settings.loadForScope({ cwd: workspace.cwd, agentDir: workspace.agentDir });
		let file: string;
		try {
			file = await saveStartupOverrideSession(s1, m, workspace);
		} finally {
			await s1.close();
		}
		const before = await Bun.file(workspace.configPath).text();
		const s2 = await Settings.loadForScope({ cwd: workspace.cwd, agentDir: workspace.agentDir });
		let source: AgentSession | undefined;
		try {
			source = await openColdSession(s2, {
				...workspace,
				startupModel: resolveModel("claude-sonnet-4-5"),
			});
			expect(await source.switchSession(file)).toBe(true);
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(source.getActiveModelProfile()).toBe("session-a");
			expect(source.getAgentModelOverrides()).toMatchObject({
				executor: "anthropic/claude-opus-5-6",
				planner: "anthropic/claude-sonnet-4-6",
				critic: "anthropic/claude-sonnet-4-5",
			});
			await source.setModelTemporary(m2, ThinkingLevel.Low, {
				persistAsSessionDefault: true,
				cause: "user-selection",
			});
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			expect(await Bun.file(workspace.configPath).text()).toBe(before);
		} finally {
			await source?.dispose();
			await s2.close();
		}
	}, 20000);

	it("resumes a saved --model session with a warning when the inherited global preset lacks credentials", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = isolatedSettings();
		s1.set("modelProfile.default", "blocked-default");
		const firstStderr = captureStderr();
		let file: string;
		try {
			file = await saveStartupOverrideSession(s1, m);
		} finally {
			firstStderr.restore();
			await s1.close();
		}
		const s2 = isolatedSettings();
		s2.set("modelProfile.default", "blocked-default");
		let resumed: AgentSession | undefined;
		const stderr = captureStderr();
		try {
			resumed = await openColdSession(s2, { file });
			await applyStartupProfiles(resumed, s2);
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(resumed.getActiveModelProfile()).toBeUndefined();
			expect(s2.getOverride("task.agentModelOverrides")).toBeUndefined();
			expect(resumed.getAgentModelOverrides()).not.toHaveProperty("executor");
			expect(stderr.chunks.join("")).toContain('Model profile "blocked-default" requires credentials for: openai');
		} finally {
			stderr.restore();
			await resumed?.dispose();
			await s2.close();
		}
	}, 20000);

	it("keeps missing inherited preset credentials fatal when the saved model chain cannot resolve", async () => {
		const savedManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "unresolved-saved-model"));
		savedManager.appendModelChange("anthropic/claude-removed", "default");
		savedManager.appendConfiguredModelChain({
			role: "default",
			entries: ["anthropic/claude-removed"],
			origin: "startup-override",
			explicitHead: true,
		});
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const file = savedManager.getSessionFile();
		if (!file) throw new Error("Expected persisted session file");
		await savedManager.close();
		const s2 = isolatedSettings();
		s2.set("modelProfile.default", "blocked-default");
		s2.set("modelRoles", { default: "anthropic/claude-opus-5-6" });
		let resumed: AgentSession | undefined;
		const stderr = captureStderr();
		try {
			resumed = await openColdSession(s2, { file });
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-opus-5-6" });
			await expect(applyStartupProfiles(resumed, s2)).rejects.toThrow("requires credentials for: openai");
			expect(stderr.chunks.join("")).toBe("");
		} finally {
			stderr.restore();
			await resumed?.dispose();
			await s2.close();
		}
	}, 20000);

	it("resumes a legacy model-change-only session with a warning when the inherited global preset lacks credentials", async () => {
		const savedManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "legacy-model-change"));
		savedManager.appendModelChange("anthropic/claude-sonnet-4-6", "default");
		savedManager.appendMessage({ role: "user", content: "legacy saved model", timestamp: Date.now() });
		await savedManager.ensureOnDisk();
		await savedManager.flush();
		const file = savedManager.getSessionFile();
		if (!file) throw new Error("Expected persisted session file");
		await savedManager.close();
		const s2 = isolatedSettings();
		s2.set("modelProfile.default", "blocked-default");
		let resumed: AgentSession | undefined;
		const stderr = captureStderr();
		try {
			resumed = await openColdSession(s2, { file });
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			await applyStartupProfiles(resumed, s2);
			expect(resumed.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(resumed.getActiveModelProfile()).toBeUndefined();
			expect(resumed.getAgentModelOverrides()).not.toHaveProperty("executor");
			expect(stderr.chunks.join("")).toContain('Model profile "blocked-default" requires credentials for: openai');
		} finally {
			stderr.restore();
			await resumed?.dispose();
			await s2.close();
		}
	}, 20000);

	it("reports an inherited global preset whose credentials are missing on /resume while keeping the saved model", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = isolatedSettings();
		s1.set("modelProfile.default", "blocked-default");
		const firstStderr = captureStderr();
		let file: string;
		try {
			file = await saveStartupOverrideSession(s1, m);
		} finally {
			firstStderr.restore();
			await s1.close();
		}
		const s2 = isolatedSettings();
		s2.set("modelProfile.default", "blocked-default");
		let source: AgentSession | undefined;
		try {
			source = makeSession(resolveModel("claude-sonnet-4-5"), s2);
			expect(await source.switchSession(file)).toBe(true);
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(source.getActiveModelProfile()).toBeUndefined();
			expect(s2.getOverride("task.agentModelOverrides")).toBeUndefined();
			const warnings = source.configWarnings.join("\n");
			expect(warnings).toContain("Could not apply the default model profile (blocked-default)");
			expect(warnings).toContain("requires credentials for: openai");
		} finally {
			await source?.dispose();
			await s2.close();
		}
	}, 20000);

	it("keeps missing inherited preset credentials fatal on /resume when useCurrentDefault drops the saved chain", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = isolatedSettings();
		s1.set("modelProfile.default", "blocked-default");
		const firstStderr = captureStderr();
		let file: string;
		try {
			file = await saveStartupOverrideSession(s1, m);
		} finally {
			firstStderr.restore();
			await s1.close();
		}
		const s2 = isolatedSettings();
		s2.set("modelProfile.default", "blocked-default");
		s2.set("session.resumeModelBehavior", "useCurrentDefault");
		let source: AgentSession | undefined;
		try {
			source = makeSession(resolveModel("claude-sonnet-4-5"), s2);
			await expect(source.switchSession(file)).rejects.toThrow("requires credentials for: openai");
			expect(source.configWarnings).toEqual([]);
		} finally {
			await source?.dispose();
			await s2.close();
		}
	}, 20000);

	it("keeps missing inherited preset credentials fatal on /resume when the target has no saved model", async () => {
		const targetManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "no-model-target"));
		targetManager.appendMessage({ role: "user", content: "no saved model", timestamp: Date.now() });
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		const file = targetManager.getSessionFile();
		if (!file) throw new Error("Expected persisted session file");
		await targetManager.close();
		const s2 = isolatedSettings();
		s2.set("modelProfile.default", "blocked-default");
		s2.set("modelRoles", { default: "anthropic/claude-opus-5-6" });
		let source: AgentSession | undefined;
		try {
			source = makeSession(resolveModel("claude-sonnet-4-5"), s2);
			await expect(source.switchSession(file)).rejects.toThrow("requires credentials for: openai");
			expect(source.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
			expect(source.configWarnings).toEqual([]);
		} finally {
			await source?.dispose();
			await s2.close();
		}
	}, 20000);

	it("reports an inherited global preset whose credentials are missing on embedded resume while keeping the saved model (pin)", async () => {
		const m = resolveModel("claude-sonnet-4-6");
		const s1 = isolatedSettings();
		s1.set("modelProfile.default", "blocked-default");
		const firstStderr = captureStderr();
		let file: string;
		try {
			file = await saveStartupOverrideSession(s1, m);
		} finally {
			firstStderr.restore();
			await s1.close();
		}
		const embedded = await embeddedResume(file, "blocked-default");
		try {
			expect(embedded.session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-6" });
			expect(embedded.session.getActiveModelProfile()).toBeUndefined();
			expect(embedded.session.getAgentModelOverrides()).not.toHaveProperty("executor");
			expect(embedded.modelProfileWarning).toContain("Could not apply the default model profile (blocked-default)");
			expect(embedded.modelProfileWarning).toContain("requires credentials for: openai");
		} finally {
			await embedded.session.dispose();
			await embedded.releaseResources();
		}
	}, 20000);
});
