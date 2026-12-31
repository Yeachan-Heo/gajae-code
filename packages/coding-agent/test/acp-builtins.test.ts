import { describe, expect, it, spyOn } from "bun:test";
import { type AgentMessage, ThinkingLevel } from "@gajae-code/agent-core";
import { type CompactionSettings, resolveThresholdTokens } from "@gajae-code/agent-core/compaction";
import type { CachedUsageReport, CredentialInventoryRecord, Usage } from "@gajae-code/ai";
import { ACP_BUILTIN_SLASH_COMMANDS, executeAcpBuiltinSlashCommand } from "@gajae-code/coding-agent/sdk";
import type { DurableModelProfileOwnership } from "../src/config/model-profile-ownership";
import type { ModelSelectorValue } from "../src/config/model-selector-value";
import { Settings } from "../src/config/settings";
import { createMemoryBackendService } from "../src/memory-backend";
import { setThemeInstance, theme } from "../src/modes/theme/theme";
import type { AgentSession } from "../src/session/agent-session";
import type { SessionManager } from "../src/session/session-manager";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import * as sshConfig from "../src/ssh/config-writer";
import { loadTestTheme } from "./helpers/test-theme";

interface FakeAcpBuiltinSession {
	fastMode: boolean;
	forcedToolChoice: string | undefined;
	isStreaming: boolean;
	sessionFile: string | undefined;
	sessionId: string;
	credentialSessionId: string;
	sessionName: string;
	userModelSelectionMarks: number;
	markUserModelSelection(): void;
	_todoPhases: Array<{ name: string; tasks: Array<{ content: string; status: string }> }>;
	thinkingLevel: ThinkingLevel | undefined;
	memoryBackend: AgentSession["memoryBackend"];
	thinkingLevelCalls: Array<{ thinkingLevel: ThinkingLevel | undefined; persist: boolean | undefined }>;
	toggleFastMode(): boolean;
	setFastMode(enabled: boolean): void;
	isFastModeEnabled(): boolean;
	isFastForProvider(provider?: string): boolean;
	isFastForSubagentProvider(provider?: string): boolean;
	resolveRoleModelWithThinking(role: string): { model?: { provider: string; id: string } };
	getAgentModelOverrides(): Record<string, ModelSelectorValue>;
	setForcedToolChoice(toolName: string): void;
	fetchUsageReports?: () => Promise<unknown>;
	getSessionStats: () => {
		sessionFile: string | undefined;
		sessionId: string;
		userMessages: number;
		assistantMessages: number;
		toolCalls: number;
		toolResults: number;
		totalMessages: number;
		tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
		premiumRequests: number;
		cost: number;
		costBreakdown?: Usage["cost"];
	};
	getAsyncJobSnapshot: (opts?: { recentLimit?: number }) => { running: unknown[]; recent: unknown[] } | null;
	formatSessionAsText: () => string;
	getLastAssistantText: () => string | undefined;
	messages: unknown[];
	modelRegistry: {
		authStorage: AgentSession["modelRegistry"]["authStorage"];
		getApiKey(model: { provider: string; id: string }, sessionId?: string): Promise<string | undefined>;
		resolveCanonicalModel?: (
			canonicalId: string,
			options?: { candidates?: Array<{ provider: string; id: string; contextWindow?: number }> },
		) => { provider: string; id: string; contextWindow?: number } | undefined;
	};
	model:
		| {
				provider: string;
				id: string;
				contextWindow?: number;
				cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
		  }
		| undefined;
	agent: {
		state: {
			tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
		};
	};
	settings: Settings;
	systemPrompt: string[];
	skills: Array<{ name: string; description: string }>;
	newSession(opts?: { drop?: boolean; parentSession?: string }): Promise<boolean>;
	fork(): Promise<boolean>;
	handoff(instr?: string): Promise<{ document: string; savedPath?: string } | undefined>;
	exportToHtml(outputPath?: string): Promise<string>;
	getTodoPhases(): Array<{ name: string; tasks: Array<{ content: string; status: string }> }>;
	setTodoPhases(phases: Array<{ name: string; tasks: Array<{ content: string; status: string }> }>): void;
	refreshBaseSystemPrompt(): Promise<void>;
	refreshSshTool(options?: { activateIfAvailable?: boolean }): Promise<void>;
	getToolByName(name: string): unknown;
	compact(args?: string): Promise<void>;
	getContextUsage(): { tokens?: number; contextWindow: number } | undefined;
	getAutoCompactionThresholdTokens(contextTokens?: number): number;
	getAvailableModels(): Array<{ provider: string; id: string; contextWindow?: number }>;
	getAvailableThinkingLevels(): ThinkingLevel[];
	setModel(model: unknown): Promise<void>;
	setThinkingLevel(thinkingLevel: ThinkingLevel | undefined, persist?: boolean): void;
	setThinkingLevelForControl(thinkingLevel: ThinkingLevel, persist: boolean): Promise<void>;
	setThinkingLevelForSession(thinkingLevel: ThinkingLevel | undefined): Promise<void>;
}

function createRuntime() {
	const output: string[] = [];
	const settings = Settings.isolated();
	let credentialInventory: CredentialInventoryRecord[] = [];
	const cachedUsage = new Map<number, CachedUsageReport | undefined>();
	const activeCredentialRows = new Map<string, number>();
	const authStorage = {
		listCredentialInventory: () => credentialInventory,
		listCredentialRemovalTargets: () => [],
		getGeneration: () => 0,
		getCachedCredentialHealth: () => ({ status: "unknown", reason: null }),
		getCachedUsageReport: (_provider: string, credentialId: number) => cachedUsage.get(credentialId),
		getUsageAccessDenial: () => undefined,
		getSessionCredentialRowId: (provider: string, sessionId?: string) =>
			activeCredentialRows.get(`${sessionId ?? ""}\u0000${provider}`),
		hasRuntimeApiKey: () => false,
		hasConfigApiKey: () => false,
		getEffectiveCredentialType: () => undefined,
		peekCachedCredentialHealthForSource: () => ({ status: "unknown", reason: null }),
		recordCredentialHealthForSource: () => {},
	} as unknown as AgentSession["modelRegistry"]["authStorage"];
	const session: FakeAcpBuiltinSession = {
		memoryBackend: createMemoryBackendService(settings),
		fastMode: false,
		forcedToolChoice: undefined as string | undefined,
		isStreaming: false,
		sessionFile: undefined,
		sessionId: "fake-session-id",
		credentialSessionId: "fake-credential-session-id",
		sessionName: "Fake Session",
		userModelSelectionMarks: 0,
		markUserModelSelection() {
			this.userModelSelectionMarks += 1;
		},
		_todoPhases: [],
		thinkingLevel: ThinkingLevel.Low,
		thinkingLevelCalls: [],
		toggleFastMode() {
			this.fastMode = !this.fastMode;
			return this.fastMode;
		},
		setFastMode(enabled: boolean) {
			this.fastMode = enabled;
		},
		isFastModeEnabled() {
			return this.fastMode;
		},
		isFastForProvider(_provider?: string) {
			return false;
		},
		isFastForSubagentProvider(_provider?: string) {
			return false;
		},
		resolveRoleModelWithThinking(_role: string): { model?: { provider: string; id: string } } {
			return { model: undefined };
		},
		setForcedToolChoice(toolName: string) {
			this.forcedToolChoice = toolName;
		},
		async newSession(_opts?: { drop?: boolean; parentSession?: string }) {
			return true;
		},
		async fork() {
			return true;
		},
		async handoff(_instr?: string) {
			return undefined;
		},
		async exportToHtml(outputPath?: string) {
			return outputPath ?? "/tmp/exported-session.html";
		},
		getTodoPhases() {
			return this._todoPhases;
		},
		setTodoPhases(phases) {
			this._todoPhases = phases;
		},
		async refreshBaseSystemPrompt() {},
		// Mirrors AgentSession: the effective selector map merges this session's
		// `task.agentModelOverrides` with its live session-owned selections.
		getAgentModelOverrides() {
			return structuredClone(this.settings.get("task.agentModelOverrides") ?? {});
		},
		getAsyncJobSnapshot: () => null,
		getSessionStats: () => ({
			sessionFile: undefined,
			sessionId: "fake-session-id",
			userMessages: 0,
			assistantMessages: 0,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 0,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			premiumRequests: 0,
			cost: 0,
		}),
		formatSessionAsText: () => "",
		getLastAssistantText: () => undefined,
		messages: [],
		modelRegistry: {
			authStorage,
			async getApiKey(_model: { provider: string; id: string }, _sessionId?: string) {
				return "test-api-key";
			},
		},
		model: undefined,
		agent: { state: { tools: [] } },
		settings,
		systemPrompt: [],
		skills: [],
		getToolByName: (_name: string) => undefined,
		async compact(_args?: string) {},
		getContextUsage: () => undefined,
		getAutoCompactionThresholdTokens(
			this: { model?: { contextWindow?: number }; settings: Settings },
			contextTokens?: number,
		) {
			const contextWindow = this.model?.contextWindow ?? 0;
			if (contextWindow <= 0) return 0;
			return resolveThresholdTokens(
				contextWindow,
				this.settings.getGroup("compaction") as CompactionSettings,
				0,
				contextTokens,
			);
		},
		getAvailableModels: () => [] as Array<{ provider: string; id: string; contextWindow?: number }>,
		getAvailableThinkingLevels: () => [ThinkingLevel.Low, ThinkingLevel.Medium, ThinkingLevel.High],
		async setModel(_model: unknown) {},
		setThinkingLevel(thinkingLevel: ThinkingLevel | undefined, persist?: boolean) {
			this.thinkingLevel = thinkingLevel;
			this.thinkingLevelCalls.push({ thinkingLevel, persist });
		},
		// The real controls publish before applying; the fake applies through the
		// overridable setter so tests can observe the requested level.
		async setThinkingLevelForControl(thinkingLevel: ThinkingLevel, persist: boolean) {
			this.setThinkingLevel(thinkingLevel, persist);
		},
		async setThinkingLevelForSession(thinkingLevel: ThinkingLevel | undefined) {
			this.setThinkingLevel(thinkingLevel);
		},
		async refreshSshTool(_options?: { activateIfAvailable?: boolean }) {},
	};
	const fakeSessionManager = {
		_sessionFile: undefined as string | undefined,
		_cwd: "/tmp/project",
		_entries: [] as { type: string }[],
		_customEntries: [] as Array<{ customType: string; data: unknown }>,
		_movedTo: undefined as string | undefined,
		_flushed: false,
		_sessionName: undefined as string | undefined,
		_starred: false,
		isPersisted(): boolean {
			return true;
		},
		getSessionId(): string {
			return "fake-session-id";
		},
		getSessionFile(): string | undefined {
			return this._sessionFile;
		},
		getEntries(): { type: string }[] {
			return this._entries;
		},
		getBranch(): { type: string }[] {
			return this._entries;
		},
		appendCustomEntry(customType: string, data?: unknown): string {
			this._customEntries.push({ customType, data });
			return "fake-entry-id";
		},
		async flush() {
			this._flushed = true;
		},
		async moveTo(newCwd: string) {
			this._cwd = newCwd;
			this._movedTo = newCwd;
		},
		getCwd(): string {
			return this._cwd;
		},
		buildSessionContext() {
			return {
				messages: [] as AgentMessage[],
				thinkingLevel: "off",
				models: {},
				injectedTtsrRules: [],
				selectedMCPToolNames: [],
				hasPersistedMCPToolSelection: false,
				mode: "none",
			};
		},
		getUsageStatistics() {
			return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 0 };
		},
		async setSessionName(name: string, _source: string): Promise<boolean> {
			this._sessionName = name;
			return true;
		},
		async setSessionStarred(starred: boolean): Promise<boolean> {
			if (this._starred === starred) return false;
			this._starred = starred;
			return true;
		},
	};
	const typedSession = Object.assign(session, {
		sessionManager: fakeSessionManager as unknown as SessionManager,
		setSessionName: (name: string, source: "auto" | "user") => fakeSessionManager.setSessionName(name, source),
	}) as unknown as AgentSession & FakeAcpBuiltinSession;
	return {
		output,
		session,
		fakeSessionManager,
		setAccountInventory(
			inventory: typeof credentialInventory,
			usageByCredentialId: ReadonlyMap<number, CachedUsageReport>,
			activeRows: ReadonlyMap<string, number> = new Map(),
		): void {
			credentialInventory = inventory;
			cachedUsage.clear();
			for (const [credentialId, usage] of usageByCredentialId) cachedUsage.set(credentialId, usage);
			activeCredentialRows.clear();
			for (const [scopeAndProvider, credentialId] of activeRows)
				activeCredentialRows.set(scopeAndProvider, credentialId);
		},
		runtime: {
			session: typedSession,
			sessionManager: fakeSessionManager as unknown as SessionManager,
			settings,
			cwd: "/tmp/project",
			output: (text: string) => {
				output.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
			notifyTitleChanged: undefined as (() => Promise<void> | void) | undefined,
			notifyConfigChanged: undefined as (() => Promise<void> | void) | undefined,
		},
	};
}

// Fresh isolated settings carry no persisted owner, so /model must commit against the inherited v0 owner it observed.
const INHERITED_OWNERSHIP_V0: DurableModelProfileOwnership = {
	schemaVersion: 1,
	version: 0,
	marker: { kind: "inherit" },
};

describe("ACP builtin slash commands", () => {
	it("consumes fast status without returning prompt text", async () => {
		const installed = await loadTestTheme();
		setThemeInstance(installed);
		const { output, runtime } = createRuntime();

		const result = await executeAcpBuiltinSlashCommand("/fast status", runtime);

		expect(result).toEqual({ consumed: true });
		// No model selected and no roles assigned -> multiline report, active row off.
		expect(output).toHaveLength(1);
		expect(output[0]).toContain("Fast 모드 상태");
		expect(output[0]).toContain("현재 모델: off");
		expect(output[0]).not.toContain("Fast mode is");
	});

	it("renders a provider-aware multiline fast status report and never calls isFastModeEnabled", async () => {
		const installed = await loadTestTheme();
		setThemeInstance(installed);
		const { output, runtime } = createRuntime();
		const session = runtime.session as unknown as {
			model: { provider: string; id: string } | undefined;
			isFastForProvider: (provider?: string) => boolean;
			isFastForSubagentProvider: (provider?: string) => boolean;
			resolveRoleModelWithThinking: (role: string) => { model?: { provider: string; id: string } };
			isFastModeEnabled: () => boolean;
		};
		session.model = { provider: "anthropic", id: "claude-sonnet-4-5" };
		session.isFastForProvider = provider => provider === "anthropic";
		// Subagent roles run under task.serviceTier; here it grants no fast mode, so
		// the EXECUTOR row must be off even though its anthropic model would be fast
		// under the main session tier.
		session.isFastForSubagentProvider = () => false;
		session.resolveRoleModelWithThinking = role =>
			role === "executor" ? { model: { provider: "anthropic", id: "claude-opus-4-1" } } : { model: undefined };
		// The status branch must use the provider-aware predicate, never this.
		session.isFastModeEnabled = () => {
			throw new Error("/fast status must not call isFastModeEnabled");
		};

		const result = await executeAcpBuiltinSlashCommand("/fast status", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain(`현재 모델: anthropic/claude-sonnet-4-5 ${theme.icon.fast}`);
		// Subagent role uses the subagent tier -> off despite the anthropic model.
		expect(output[0]).toContain("EXECUTOR: anthropic/claude-opus-4-1 off");
		expect(output[0]).not.toContain(`EXECUTOR: anthropic/claude-opus-4-1 ${theme.icon.fast}`);
		expect(output[0]).not.toContain("Fast mode is");
	});
	it("keeps /fast on/off/toggle output and state changes unchanged", async () => {
		const { output, runtime } = createRuntime();

		await expect(executeAcpBuiltinSlashCommand("/fast on", runtime)).resolves.toEqual({ consumed: true });
		expect(runtime.session.fastMode).toBe(true);
		expect(output).toEqual(["Fast mode enabled."]);

		output.length = 0;
		await expect(executeAcpBuiltinSlashCommand("/fast off", runtime)).resolves.toEqual({ consumed: true });
		expect(runtime.session.fastMode).toBe(false);
		expect(output).toEqual(["Fast mode disabled."]);

		output.length = 0;
		await expect(executeAcpBuiltinSlashCommand("/fast toggle", runtime)).resolves.toEqual({ consumed: true });
		expect(runtime.session.fastMode).toBe(true);
		expect(output).toEqual(["Fast mode enabled."]);
	});

	it("renders provider usage reports when the session can fetch them", async () => {
		const { output, runtime, setAccountInventory } = createRuntime();
		const now = Date.now();
		setAccountInventory(
			[
				{
					id: 1,
					provider: "openai-codex",
					credentialKind: "oauth",
					identityLabel: "user@example.com",
					disabled: false,
					disabledCause: null,
				},
				{
					id: 2,
					provider: "openai-codex",
					credentialKind: "oauth",
					identityLabel: "selected@example.com",
					disabled: false,
					disabledCause: null,
				},
			],
			new Map([
				[
					1,
					{
						report: {
							provider: "openai-codex",
							fetchedAt: now,
							limits: [
								{
									id: "codex-5h",
									label: "5 hours",
									scope: { provider: "openai-codex", tier: "prolite", accountId: "account-1" },
									window: { id: "5h", label: "5 hours", resetsAt: now + 60 * 60 * 1000 },
									amount: { used: 0.24, usedFraction: 0.24, unit: "unknown" },
								},
							],
							metadata: { email: "user@example.com" },
						},
						fetchedAt: now,
						freshUntil: now + 60_000,
						retainUntil: now + 86_400_000,
						freshness: "fresh",
					},
				],
				[
					2,
					{
						report: {
							provider: "openai-codex",
							fetchedAt: now,
							limits: [
								{
									id: "codex-weekly",
									label: "Weekly",
									scope: { provider: "openai-codex", accountId: "account-2" },
									amount: { used: 2, usedFraction: 0.02, unit: "requests" },
								},
							],
							metadata: { email: "selected@example.com" },
						},
						fetchedAt: now,
						freshUntil: now + 60_000,
						retainUntil: now + 86_400_000,
						freshness: "fresh",
					},
				],
			]),
			new Map([["fake-credential-session-id\u0000openai-codex", 2]]),
		);

		const result = await executeAcpBuiltinSlashCommand("/usage", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("openai-codex:stored:1");
		expect(output[0]).toContain("user@example.com");
		expect(output[0]).toContain("5 hours: 0.24 unknown used (76.0% left)");
		expect(output[0]).toContain("openai-codex:stored:2");
		expect(output[0]).toContain("selected@example.com [active]");
		expect(output[0]).toContain("Weekly: 2.00 requests used (98.0% left)");
	});

	it("does not cross-label active accounts between credential sessions or providers", async () => {
		const { output, runtime, session, setAccountInventory } = createRuntime();
		setAccountInventory(
			[
				{
					id: 1,
					provider: "openai-codex",
					credentialKind: "oauth",
					identityLabel: "codex@example.com",
					disabled: false,
					disabledCause: null,
				},
				{
					id: 2,
					provider: "anthropic",
					credentialKind: "oauth",
					identityLabel: "claude@example.com",
					disabled: false,
					disabledCause: null,
				},
			],
			new Map(),
			new Map([
				["other-session\u0000openai-codex", 1],
				["fake-credential-session-id\u0000anthropic", 2],
			]),
		);

		await expect(executeAcpBuiltinSlashCommand("/usage", runtime)).resolves.toEqual({ consumed: true });

		expect(session.credentialSessionId).toBe("fake-credential-session-id");
		expect(output[0]).not.toContain("codex@example.com [active]");
		expect(output[0]).toContain("claude@example.com [active]");
	});

	it("renders the deterministic empty stored-account inventory without probing", async () => {
		const { output, runtime } = createRuntime();
		runtime.session.fetchUsageReports = async () => {
			throw new Error("plain /usage must not probe providers");
		};
		const fetchUsageReports = spyOn(runtime.session, "fetchUsageReports").mockRejectedValue(
			new Error("plain /usage must not probe providers"),
		);

		await expect(executeAcpBuiltinSlashCommand("/usage", runtime)).resolves.toEqual({ consumed: true });

		expect(fetchUsageReports).not.toHaveBeenCalled();
		expect(output[0]).toContain("Accounts (cache only)");
		expect(output[0]).not.toContain(":stored:");
	});

	it("keeps one fallback account identity across multiple quota windows in one report", async () => {
		const { output, runtime, setAccountInventory } = createRuntime();
		const now = Date.now();
		setAccountInventory(
			[
				{
					id: 1,
					provider: "grok-build",
					credentialKind: "oauth",
					identityLabel: "account 1",
					disabled: false,
					disabledCause: null,
				},
			],
			new Map([
				[
					1,
					{
						report: {
							provider: "grok-build",
							fetchedAt: now,
							limits: [
								{
									id: "grok-build:7d",
									label: "SuperGrok monthly credits",
									scope: { provider: "grok-build", windowId: "7d" },
									window: { id: "7d", label: "Monthly credits", resetsAt: now + 20 * 86400_000 },
									amount: { used: 25, usedFraction: 0.25, unit: "percent" },
								},
								{
									id: "grok-build:weekly",
									label: "SuperGrok weekly credits",
									scope: { provider: "grok-build", windowId: "weekly" },
									window: { id: "weekly", label: "Weekly", resetsAt: now + 6 * 86400_000 },
									amount: { used: 6, usedFraction: 0.06, unit: "percent" },
								},
							],
							metadata: {},
						},
						fetchedAt: now,
						freshUntil: now + 60_000,
						retainUntil: now + 86_400_000,
						freshness: "fresh",
					},
				],
			]),
		);

		await expect(executeAcpBuiltinSlashCommand("/usage", runtime)).resolves.toEqual({ consumed: true });

		expect(output[0]?.match(/account 1/g)).toHaveLength(1);
		expect(output[0]).toContain("SuperGrok monthly credits");
		expect(output[0]).toContain("SuperGrok weekly credits");
	});

	it("returns false for unknown commands", async () => {
		const { runtime } = createRuntime();

		const result = await executeAcpBuiltinSlashCommand("/not-a-real-command-xyz", runtime);

		expect(result).toBe(false);
	});

	it("changelog: advertises and renders recent or full changelog output", async () => {
		const advertised = ACP_BUILTIN_SLASH_COMMANDS.find(command => command.name === "changelog");
		expect(advertised?.description).toBe("Show release notes and changelog entries");
		expect(advertised?.input?.hint).toBe("[full|--full]");

		const recent = createRuntime();
		await expect(executeAcpBuiltinSlashCommand("/changelog", recent.runtime)).resolves.toEqual({ consumed: true });
		expect(recent.output[0]).toContain("Recent Changes");
		expect(recent.output[0]).toContain("Use `/changelog --full`");

		const full = createRuntime();
		await expect(executeAcpBuiltinSlashCommand("/changelog --full", full.runtime)).resolves.toEqual({
			consumed: true,
		});
		expect(full.output[0]).toContain("Full Changelog");
		expect(full.output[0]).not.toContain("Use `/changelog --full`");
	});

	// /jobs
	it("jobs: shows informative message when snapshot is null", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/jobs", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("background jobs");
	});

	it("jobs: lists running and recent jobs from snapshot", async () => {
		const { output, runtime } = createRuntime();
		runtime.session.getAsyncJobSnapshot = () => ({
			running: [{ id: "j1", type: "bash", status: "running", label: "npm install", startTime: Date.now() - 5000 }],
			recent: [{ id: "j2", type: "task", status: "completed", label: "build done", startTime: Date.now() - 60_000 }],
			delivery: { queued: 0, delivering: false, pendingJobIds: [], deadLettered: 0 },
		});

		const result = await executeAcpBuiltinSlashCommand("/jobs", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("npm install");
		expect(output[0]).toContain("build done");
		expect(output[0]).toContain("Running Jobs");
		expect(output[0]).toContain("Recent Jobs");
	});

	// /dump
	it("dump: outputs transcript when present", async () => {
		const { output, runtime } = createRuntime();
		runtime.session.formatSessionAsText = () => "Session content here";

		const result = await executeAcpBuiltinSlashCommand("/dump", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toBe("Session content here");
	});

	it("dump: outputs empty-state message when no messages", async () => {
		const { output, runtime } = createRuntime();

		const result = await executeAcpBuiltinSlashCommand("/dump", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("No messages");
	});

	// /model
	it("model: returns current model when set", async () => {
		const { output, runtime } = createRuntime();
		runtime.session.model = { provider: "anthropic", id: "claude-opus-4-5" } as never;

		const result = await executeAcpBuiltinSlashCommand("/model", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("anthropic/claude-opus-4-5");
	});

	it("model: returns no-selection message when undefined", async () => {
		const { output, runtime } = createRuntime();

		const result = await executeAcpBuiltinSlashCommand("/model", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("No model");
	});

	it("model: reports only default plus GJC role-agent assignment targets", async () => {
		const { output, runtime, session } = createRuntime();
		runtime.settings = Settings.isolated({
			cycleOrder: ["smol", "task", "default"],
			modelRoles: {
				default: "anthropic/default-model:medium",
				smol: "anthropic/legacy-smol",
				task: "anthropic/legacy-task",
			},
			"task.agentModelOverrides": {
				executor: "anthropic/executor-model:low",
			},
			modelTags: {
				smol: { name: "Quick", color: "error" },
			},
		});
		// The summary reads role overrides from the session's own settings.
		session.settings = runtime.settings;

		const result = await executeAcpBuiltinSlashCommand("/model", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("DEFAULT (Default): anthropic/default-model:medium");
		expect(output[0]).toContain("EXECUTOR (Executor): anthropic/executor-model:low");
		expect(output[0]).toContain("ARCHITECT (Architect): (unset)");
		expect(output[0]).toContain("PLANNER (Planner): (unset)");
		expect(output[0]).toContain("CRITIC (Critic): (unset)");
		expect(output[0]).not.toContain("SMOL");
		expect(output[0]).not.toContain("TASK");
		expect(output[0]).not.toContain("anthropic/legacy-smol");
		expect(output[0]).not.toContain("anthropic/legacy-task");
		expect(output[0]).not.toContain("Quick");
	});

	it("model: returns model usage message when args cannot resolve", async () => {
		const { output, runtime } = createRuntime();

		const result = await executeAcpBuiltinSlashCommand("/model claude-3-5-sonnet", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Unknown model: claude-3-5-sonnet");
		expect(output[0]).toContain("/model <target> <model[:effort]>");
	});

	it("model: applies known id and emits both title + config change notifications", async () => {
		const { output, runtime, session } = createRuntime();
		const available = [{ provider: "anthropic", id: "claude-3-5-sonnet", contextWindow: 200_000 }];
		session.getAvailableModels = () => available;
		let titleNotified = 0;
		let configNotified = 0;
		runtime.notifyTitleChanged = () => {
			titleNotified++;
		};
		runtime.notifyConfigChanged = () => {
			configNotified++;
		};
		const setModelSpy = spyOn(session, "setModel").mockImplementation(async model => {
			session.model = model as typeof session.model;
		});

		const result = await executeAcpBuiltinSlashCommand("/model claude-3-5-sonnet", runtime);

		expect(result).toEqual({ consumed: true });
		expect(session.model).toBe(available[0]);
		expect(setModelSpy).toHaveBeenCalledWith(available[0], "default", {
			observedOwnership: INHERITED_OWNERSHIP_V0,
			assignments: new Map([["default", "anthropic/claude-3-5-sonnet"]]),
			cause: "user-selection",
			selector: "anthropic/claude-3-5-sonnet",
			thinkingLevel: undefined,
		});
		expect(output[0]).toContain("Default model set to anthropic/claude-3-5-sonnet");
		expect(titleNotified).toBe(1);
		expect(configNotified).toBe(1);
	});

	it("model: applies explicit thinking level to the live default session", async () => {
		const { output, runtime, session } = createRuntime();
		const available = [{ provider: "anthropic", id: "claude-3-5-sonnet", contextWindow: 200_000 }];
		session.getAvailableModels = () => available;
		const setModelSpy = spyOn(session, "setModel").mockResolvedValue(undefined);
		const setThinkingLevelSpy = spyOn(session, "setThinkingLevel");

		const result = await executeAcpBuiltinSlashCommand("/model anthropic/claude-3-5-sonnet:low", runtime);

		expect(result).toEqual({ consumed: true });
		expect(setModelSpy).toHaveBeenCalledWith(available[0], "default", {
			observedOwnership: INHERITED_OWNERSHIP_V0,
			assignments: new Map([["default", "anthropic/claude-3-5-sonnet:low"]]),
			cause: "user-selection",
			selector: "anthropic/claude-3-5-sonnet",
			thinkingLevel: "low",
		});
		expect(setThinkingLevelSpy).toHaveBeenCalledWith("low");
		expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
		expect(session.thinkingLevelCalls).toEqual([{ thinkingLevel: ThinkingLevel.Low, persist: undefined }]);
		expect(output[0]).toContain("Default model set to anthropic/claude-3-5-sonnet:low");
	});

	it("model: applies explicit thinking level from a bare model id", async () => {
		const { output, runtime, session } = createRuntime();
		const available = [{ provider: "anthropic", id: "claude-3-5-sonnet", contextWindow: 200_000 }];
		session.getAvailableModels = () => available;
		const setModelSpy = spyOn(session, "setModel").mockResolvedValue(undefined);
		const setThinkingLevelSpy = spyOn(session, "setThinkingLevel");

		const result = await executeAcpBuiltinSlashCommand("/model claude-3-5-sonnet:low", runtime);

		expect(result).toEqual({ consumed: true });
		expect(setModelSpy).toHaveBeenCalledWith(available[0], "default", {
			observedOwnership: INHERITED_OWNERSHIP_V0,
			assignments: new Map([["default", "anthropic/claude-3-5-sonnet:low"]]),
			cause: "user-selection",
			selector: "anthropic/claude-3-5-sonnet",
			thinkingLevel: "low",
		});
		expect(setThinkingLevelSpy).toHaveBeenCalledWith("low");
		expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
		expect(session.thinkingLevelCalls).toEqual([{ thinkingLevel: ThinkingLevel.Low, persist: undefined }]);
		expect(output[0]).toContain("Default model set to anthropic/claude-3-5-sonnet:low");
	});

	it("model: requires explicit Grok effort for argument-based default assignment", async () => {
		const { output, runtime, session } = createRuntime();
		const grok = {
			provider: "xai",
			id: "grok-4.6",
			reasoning: true,
			contextWindow: 500_000,
			maxTokens: 64_000,
		};
		session.getAvailableModels = () => [grok];
		const modelBefore = session.model;
		const setModelSpy = spyOn(session, "setModel").mockResolvedValue(undefined);

		const result = await executeAcpBuiltinSlashCommand("/model xai/grok-4.6", runtime);

		expect(result).toEqual({ consumed: true });
		expect(setModelSpy).not.toHaveBeenCalled();
		expect(session.model).toBe(modelBefore);
		expect(output[0]).toContain("requires an explicit effort suffix");
		expect(output[0]).toContain("/model <target> <model[:effort]>");
	});

	it("model: requires explicit effort for argument-based reasoning defaults from other providers", async () => {
		const { output, runtime, session } = createRuntime();
		const reasoningModel = {
			provider: "anthropic",
			id: "claude-fable-5",
			reasoning: true,
			contextWindow: 500_000,
			maxTokens: 64_000,
		};
		session.getAvailableModels = () => [reasoningModel];
		const modelBefore = session.model;
		const setModelSpy = spyOn(session, "setModel").mockResolvedValue(undefined);

		const result = await executeAcpBuiltinSlashCommand("/model anthropic/claude-fable-5", runtime);

		expect(result).toEqual({ consumed: true });
		expect(setModelSpy).not.toHaveBeenCalled();
		expect(session.model).toBe(modelBefore);
		expect(output[0]).toContain("requires an explicit effort suffix");
	});

	it("model: accepts explicit effort for argument-based reasoning defaults from other providers", async () => {
		const { output, runtime, session } = createRuntime();
		const reasoningModel = {
			provider: "anthropic",
			id: "claude-fable-5",
			reasoning: true,
			contextWindow: 500_000,
			maxTokens: 64_000,
		};
		session.getAvailableModels = () => [reasoningModel];
		const setModelSpy = spyOn(session, "setModel").mockImplementation(async model => {
			session.model = model as typeof session.model;
		});

		const result = await executeAcpBuiltinSlashCommand("/model anthropic/claude-fable-5:xhigh", runtime);

		expect(result).toEqual({ consumed: true });
		expect(setModelSpy).toHaveBeenCalledWith(reasoningModel, "default", {
			observedOwnership: INHERITED_OWNERSHIP_V0,
			assignments: new Map([["default", "anthropic/claude-fable-5:xhigh"]]),
			cause: "user-selection",
			selector: "anthropic/claude-fable-5",
			thinkingLevel: "xhigh",
		});
		expect(session.model).toBe(reasoningModel);
		expect(output[0]).toContain("Default model set to anthropic/claude-fable-5:xhigh");
	});

	it("model: requires explicit Grok effort for argument-based role assignment", async () => {
		const { output, runtime, session } = createRuntime();
		session.getAvailableModels = () => [
			{
				provider: "xai",
				id: "grok-4.5",
				reasoning: true,
				contextWindow: 500_000,
				maxTokens: 64_000,
			},
		];

		const result = await executeAcpBuiltinSlashCommand("/model executor xai/grok-4.5", runtime);

		expect(result).toEqual({ consumed: true });
		expect(session.userModelSelectionMarks).toBe(0);
		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({});
		expect(output[0]).toContain("requires an explicit effort suffix");
	});

	it("model: does not fence a rejected role selector", async () => {
		const { output, runtime, session } = createRuntime();

		const result = await executeAcpBuiltinSlashCommand("/model executor unknown-selector", runtime);

		expect(result).toEqual({ consumed: true });
		expect(session.userModelSelectionMarks).toBe(0);
		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({});
		expect(output[0]).toContain("Unknown model: unknown-selector");
	});

	it("model: accepts explicit Grok effort for argument-based assignment", async () => {
		const { output, runtime, session } = createRuntime();
		const grok = {
			provider: "xai",
			id: "grok-4.6",
			reasoning: true,
			contextWindow: 500_000,
			maxTokens: 64_000,
		};
		session.getAvailableModels = () => [grok];
		const setModelSpy = spyOn(session, "setModel").mockImplementation(async model => {
			session.model = model as typeof session.model;
		});

		const result = await executeAcpBuiltinSlashCommand("/model xai/grok-4.6:xhigh", runtime);

		expect(result).toEqual({ consumed: true });
		expect(setModelSpy).toHaveBeenCalledWith(grok, "default", {
			observedOwnership: INHERITED_OWNERSHIP_V0,
			assignments: new Map([["default", "xai/grok-4.6:xhigh"]]),
			cause: "user-selection",
			selector: "xai/grok-4.6",
			thinkingLevel: "xhigh",
		});
		expect(session.model).toBe(grok);
		expect(output[0]).toContain("Default model set to xai/grok-4.6:xhigh");
	});

	it("model: assigns a known model to a GJC role-agent target without switching active model", async () => {
		const { output, runtime, session } = createRuntime();
		session.getAvailableModels = () => [{ provider: "anthropic", id: "claude-3-5-sonnet", contextWindow: 200_000 }];
		const modelBefore = session.model;
		const setModelSpy = spyOn(session, "setModel").mockResolvedValue(undefined);
		let marksAtCredentialProbe = 0;
		spyOn(session.modelRegistry, "getApiKey").mockImplementation(async () => {
			marksAtCredentialProbe = session.userModelSelectionMarks;
			return "test-api-key";
		});
		let titleNotified = 0;
		let configNotified = 0;
		runtime.notifyTitleChanged = () => {
			titleNotified++;
		};
		runtime.notifyConfigChanged = () => {
			configNotified++;
		};

		const result = await executeAcpBuiltinSlashCommand("/model executor anthropic/claude-3-5-sonnet:low", runtime);

		expect(result).toEqual({ consumed: true });
		expect(session.userModelSelectionMarks).toBe(1);
		expect(marksAtCredentialProbe).toBe(0);
		expect(setModelSpy).not.toHaveBeenCalled();
		expect(session.model).toBe(modelBefore);
		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({
			executor: "anthropic/claude-3-5-sonnet:low",
		});
		expect(output[0]).toContain("executor agent model set to anthropic/claude-3-5-sonnet:low");
		expect(titleNotified).toBe(0);
		expect(configNotified).toBe(1);
	});

	it("model: preserves existing role-agent thinking when text assignment omits one", async () => {
		const { output, runtime, session } = createRuntime();
		session.getAvailableModels = () => [{ provider: "anthropic", id: "claude-3-5-sonnet", contextWindow: 200_000 }];
		runtime.settings.set("task.agentModelOverrides", {
			executor: "anthropic/old-model:high",
		});

		const result = await executeAcpBuiltinSlashCommand("/model executor claude-3-5-sonnet", runtime);

		expect(result).toEqual({ consumed: true });
		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({
			executor: "anthropic/claude-3-5-sonnet:high",
		});
		expect(output[0]).toContain("executor agent model set to anthropic/claude-3-5-sonnet:high");
	});

	it("model: lets explicit role-agent thinking override preserved thinking", async () => {
		const { runtime, session } = createRuntime();
		session.getAvailableModels = () => [{ provider: "anthropic", id: "claude-3-5-sonnet", contextWindow: 200_000 }];
		runtime.settings.set("task.agentModelOverrides", {
			executor: "anthropic/old-model:high",
		});

		const result = await executeAcpBuiltinSlashCommand("/model executor claude-3-5-sonnet:low", runtime);

		expect(result).toEqual({ consumed: true });
		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({
			executor: "anthropic/claude-3-5-sonnet:low",
		});
	});

	it("model: updates the live role-agent override when a runtime profile is active", async () => {
		const { runtime, session } = createRuntime();
		session.getAvailableModels = () => [{ provider: "anthropic", id: "claude-3-5-sonnet", contextWindow: 200_000 }];
		runtime.settings.set("task.agentModelOverrides", {
			executor: "anthropic/persisted-executor:low",
		});
		runtime.settings.override("task.agentModelOverrides", {
			executor: "anthropic/profile-executor:high",
			planner: "anthropic/profile-planner:low",
		});

		const result = await executeAcpBuiltinSlashCommand("/model planner anthropic/claude-3-5-sonnet:high", runtime);

		expect(result).toEqual({ consumed: true });
		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({
			executor: "anthropic/profile-executor:high",
			planner: "anthropic/claude-3-5-sonnet:high",
		});

		runtime.settings.clearOverride("task.agentModelOverrides");

		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({
			executor: "anthropic/persisted-executor:low",
			planner: "anthropic/claude-3-5-sonnet:high",
		});
	});

	it("model: preserves canonical selectors for text role-agent assignments", async () => {
		const { output, runtime, session } = createRuntime();
		const available = [{ provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 }];
		session.getAvailableModels = () => available;
		session.modelRegistry.resolveCanonicalModel = (canonicalId, options) =>
			canonicalId === "claude-sonnet" ? options?.candidates?.[0] : undefined;

		const result = await executeAcpBuiltinSlashCommand("/model executor claude-sonnet:low", runtime);

		expect(result).toEqual({ consumed: true });
		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({
			executor: "claude-sonnet:low",
		});
		expect(output[0]).toContain("executor agent model set to claude-sonnet:low");
	});

	it("model: TUI args assign a role-agent target instead of reopening the selector", async () => {
		const { runtime, session } = createRuntime();
		session.getAvailableModels = () => [{ provider: "anthropic", id: "claude-3-5-sonnet", contextWindow: 200_000 }];

		const statuses: string[] = [];
		let configNotified = 0;
		const showModelSelector = spyOn({ showModelSelector() {} }, "showModelSelector");
		const ctx = {
			session: runtime.session,
			sessionManager: runtime.sessionManager,
			settings: runtime.settings,
			showStatus: (text: string) => statuses.push(text),
			showError: (_text: string) => {},
			showModelSelector,
			editor: { setText: spyOn({ setText(_text: string) {} }, "setText") },
			statusLine: { invalidate: spyOn({ invalidate() {} }, "invalidate") },
			updateEditorBorderColor: spyOn({ updateEditorBorderColor() {} }, "updateEditorBorderColor"),
			ui: { requestRender: spyOn({ requestRender() {} }, "requestRender") },
			refreshSlashCommandState: async () => {},
			notifyConfigChanged: () => {
				configNotified++;
			},
		};

		const result = await executeBuiltinSlashCommand("/model executor anthropic/claude-3-5-sonnet:low", {
			ctx: ctx as never,
			handleBackgroundCommand: () => {},
		});

		expect(result).toBe(true);
		expect(showModelSelector).not.toHaveBeenCalled();
		expect(runtime.settings.get("task.agentModelOverrides")).toEqual({
			executor: "anthropic/claude-3-5-sonnet:low",
		});
		expect(statuses[0]).toContain("executor agent model set to anthropic/claude-3-5-sonnet:low");
		expect(configNotified).toBe(1);
	});

	it("model: does not emit config change when id is unknown", async () => {
		const { runtime } = createRuntime();
		let configNotified = 0;
		runtime.notifyConfigChanged = () => {
			configNotified++;
		};

		await executeAcpBuiltinSlashCommand("/model nonexistent", runtime);

		expect(configNotified).toBe(0);
	});

	it("effort: advertises ACP command with the exact accepted-value hint and no thinking alias", () => {
		const advertised = ACP_BUILTIN_SLASH_COMMANDS.find(command => command.name === "effort");
		expect(advertised?.description).toBe("Show or set model reasoning effort");
		expect(advertised?.input?.hint).toBe("[inherit|off|minimal|low|medium|high|xhigh|max|persistent]");
		expect(ACP_BUILTIN_SLASH_COMMANDS.some(command => command.name === "thinking")).toBe(false);
	});

	it("effort: bare command reports current, default, accepted values, and supported guidance", async () => {
		const { output, runtime, session } = createRuntime();
		session.thinkingLevel = ThinkingLevel.Medium;
		runtime.settings.set("defaultThinkingLevel", ThinkingLevel.High);
		session.getAvailableThinkingLevels = () => [ThinkingLevel.Low, ThinkingLevel.High];

		const result = await executeAcpBuiltinSlashCommand("/effort", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Current effective effort: medium");
		expect(output[0]).toContain("Configured default effort: high");
		expect(output[0]).toContain("Accepted values: inherit, off, minimal, low, medium, high, xhigh, max, persistent");
		expect(output[0]).toContain("Current-model supported levels: low, high");
	});

	it("effort: inherit applies configured default to the current session without persistence", async () => {
		const { output, runtime, session } = createRuntime();
		runtime.settings.set("defaultThinkingLevel", ThinkingLevel.High);

		const result = await executeAcpBuiltinSlashCommand("/effort inherit", runtime);

		expect(result).toEqual({ consumed: true });
		expect(session.thinkingLevelCalls).toEqual([{ thinkingLevel: ThinkingLevel.High, persist: false }]);
		expect(output[0]).toContain("Reasoning effort set to inherit (high)");
		expect(output[0]).toContain("Effective effort: high");
	});

	it("effort: off and typed efforts set the current session without persistence", async () => {
		const { runtime, session } = createRuntime();

		const offResult = await executeAcpBuiltinSlashCommand("/effort off", runtime);
		const xhighResult = await executeAcpBuiltinSlashCommand("/effort xhigh", runtime);

		expect(offResult).toEqual({ consumed: true });
		expect(xhighResult).toEqual({ consumed: true });
		expect(session.thinkingLevelCalls).toEqual([
			{ thinkingLevel: ThinkingLevel.Off, persist: false },
			{ thinkingLevel: ThinkingLevel.XHigh, persist: false },
		]);
	});

	it("effort: accepts parseable efforts outside current-model guidance and reports requested/effective clamp", async () => {
		const { output, runtime, session } = createRuntime();
		session.getAvailableThinkingLevels = () => [ThinkingLevel.Low];
		session.setThinkingLevel = (thinkingLevel, persist) => {
			session.thinkingLevelCalls.push({ thinkingLevel, persist });
			session.thinkingLevel = ThinkingLevel.Low;
		};

		const result = await executeAcpBuiltinSlashCommand("/effort max", runtime);

		expect(result).toEqual({ consumed: true });
		expect(session.thinkingLevelCalls).toEqual([{ thinkingLevel: ThinkingLevel.Max, persist: false }]);
		expect(output[0]).toContain("Requested max; effective low.");
	});

	it("effort: invalid and malformed inputs consume with usage and do not mutate thinking level", async () => {
		for (const command of ["/effort turbo", "/effort low high"]) {
			const { output, runtime, session } = createRuntime();

			const result = await executeAcpBuiltinSlashCommand(command, runtime);

			expect(result).toEqual({ consumed: true });
			expect(session.thinkingLevelCalls).toEqual([]);
			expect(output[0]).toContain("Usage: /effort [inherit|off|minimal|low|medium|high|xhigh|max|persistent]");
		}
	});

	it("effort: /thinking is not resolved as an effort alias", async () => {
		const { output, runtime } = createRuntime();

		const result = await executeAcpBuiltinSlashCommand("/thinking high", runtime);

		expect(result).toBe(false);
		expect(output).toEqual([]);
	});
	it("effort: TUI bare command opens selector instead of printing status", async () => {
		const { runtime } = createRuntime();
		const statuses: string[] = [];
		const showEffortSelector = spyOn({ showEffortSelector() {} }, "showEffortSelector");
		const ctx = {
			session: runtime.session,
			sessionManager: runtime.sessionManager,
			settings: runtime.settings,
			showStatus: (text: string) => statuses.push(text),
			showError: (_text: string) => {},
			showEffortSelector,
			editor: { setText: spyOn({ setText(_text: string) {} }, "setText") },
			statusLine: { invalidate: spyOn({ invalidate() {} }, "invalidate") },
			updateEditorBorderColor: spyOn({ updateEditorBorderColor() {} }, "updateEditorBorderColor"),
			updateEditorTopBorder: spyOn({ updateEditorTopBorder() {} }, "updateEditorTopBorder"),
			ui: { requestRender: spyOn({ requestRender() {} }, "requestRender") },
			refreshSlashCommandState: async () => {},
		};

		const result = await executeBuiltinSlashCommand("/effort", {
			ctx: ctx as never,
			handleBackgroundCommand: () => {},
		});

		expect(result).toBe(true);
		expect(showEffortSelector).toHaveBeenCalledTimes(1);
		expect(statuses).toEqual([]);
		expect(ctx.editor.setText).toHaveBeenCalledWith("");
	});

	it("effort: TUI args delegate to shared typed handler and do not open selector", async () => {
		const { runtime, session } = createRuntime();
		const statuses: string[] = [];
		const showEffortSelector = spyOn({ showEffortSelector() {} }, "showEffortSelector");
		const ctx = {
			session: runtime.session,
			sessionManager: runtime.sessionManager,
			settings: runtime.settings,
			showStatus: (text: string) => statuses.push(text),
			showError: (_text: string) => {},
			showEffortSelector,
			editor: { setText: spyOn({ setText(_text: string) {} }, "setText") },
			statusLine: { invalidate: spyOn({ invalidate() {} }, "invalidate") },
			updateEditorBorderColor: spyOn({ updateEditorBorderColor() {} }, "updateEditorBorderColor"),
			updateEditorTopBorder: spyOn({ updateEditorTopBorder() {} }, "updateEditorTopBorder"),
			ui: { requestRender: spyOn({ requestRender() {} }, "requestRender") },
			refreshSlashCommandState: async () => {},
		};

		const result = await executeBuiltinSlashCommand("/effort high", {
			ctx: ctx as never,
			handleBackgroundCommand: () => {},
		});

		expect(result).toBe(true);
		expect(showEffortSelector).not.toHaveBeenCalled();
		expect(session.thinkingLevelCalls).toEqual([{ thinkingLevel: ThinkingLevel.High, persist: false }]);
		expect(statuses[0]).toContain("Reasoning effort set to high");
		expect(ctx.statusLine.invalidate).toHaveBeenCalled();
		expect(ctx.updateEditorBorderColor).toHaveBeenCalled();
		expect(ctx.updateEditorTopBorder).toHaveBeenCalled();
		expect(ctx.ui.requestRender).toHaveBeenCalled();
		expect(ctx.editor.setText).toHaveBeenCalledWith("");
	});
	it("does not advertise /copy to ACP clients", () => {
		expect(ACP_BUILTIN_SLASH_COMMANDS.some(command => command.name === "copy")).toBe(false);
	});
	it("does not advertise /extensions to ACP clients", () => {
		expect(ACP_BUILTIN_SLASH_COMMANDS.some(command => command.name === "extensions")).toBe(false);
	});
	it("does not advertise or dispatch /fresh-audit over ACP", async () => {
		expect(ACP_BUILTIN_SLASH_COMMANDS.some(command => command.name === "fresh-audit")).toBe(false);
		const { output, runtime } = createRuntime();
		await expect(executeAcpBuiltinSlashCommand("/fresh-audit", runtime)).resolves.toEqual({ consumed: true });
		expect(output).toEqual(["Slash command /fresh-audit is unavailable over ACP."]);
		output.length = 0;
		await expect(
			executeAcpBuiltinSlashCommand("/fresh-audit check the renderer", runtime, { disabledOnly: true }),
		).resolves.toEqual({ consumed: true });
		expect(output).toEqual(["Slash command /fresh-audit is unavailable over ACP."]);
	});
	// TUI-only and dropped commands fall through as false
	it("TUI-only and dropped commands return false (fall through to model)", async () => {
		const fallthroughCommands = [
			"/login",
			"/logout",
			"/resume",
			"/tree",
			"/branch",
			"/browser",
			"/plan",
			"/share",
			"/hotkeys",
			"/extensions",
			"/agents",
			"/copy",
			"/todo",
			"/force read file.ts",
			"/quit",
			"/btw hi",
			"/new",
			"/drop",
			"/fork",
		];
		for (const cmd of fallthroughCommands) {
			const { runtime } = createRuntime();
			const result = await executeAcpBuiltinSlashCommand(cmd, runtime);
			expect(result).toBe(false);
		}
	});
});

describe("session lifecycle commands", () => {
	it("/session info: reports persisted aggregate cache costs without selected-model repricing", async () => {
		const { output, session, runtime } = createRuntime();
		session.getSessionStats = () => ({
			sessionFile: undefined,
			sessionId: "fake-session-id",
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 2,
			tokens: { input: 2_000, output: 500, cacheRead: 1_000_000, cacheWrite: 40_000, total: 1_042_500 },
			premiumRequests: 0,
			cost: 0.67,
			costBreakdown: { input: 0.52, output: 0, cacheRead: 0.03, cacheWrite: 0.12, total: 0.67 },
		});

		const result = await executeAcpBuiltinSlashCommand("/session info", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Tokens\nInput: 2,000\nOutput: 500\nCache Read: 1,000,000");
		expect(output[0]).toContain("Cost\nTotal: 0.6700");
		expect(output[0]).toContain("Cache Miss Cost\nUncached Input Cost: $0.52");
		expect(output[0]).toContain("Cache Write Cost: $0.12");
		expect(output[0]).not.toContain("Estimated Miss Premium");

		session.model = {
			provider: "test",
			id: "expensive-selected-model",
			cost: { input: 100, output: 15, cacheRead: 0.01, cacheWrite: 100 },
		};
		await expect(executeAcpBuiltinSlashCommand("/session info", runtime)).resolves.toEqual({ consumed: true });
		expect(output[1]).toBe(output[0]);
	});

	it("/session info: does not price material usage when aggregate provenance is absent", async () => {
		const absentBreakdown = createRuntime();
		absentBreakdown.session.getSessionStats = () => ({
			sessionFile: undefined,
			sessionId: "fake-session-id",
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 2,
			tokens: { input: 2_000, output: 500, cacheRead: 1_000_000, cacheWrite: 40_000, total: 1_042_500 },
			premiumRequests: 0,
			cost: 0,
		});
		absentBreakdown.session.model = {
			provider: "test",
			id: "expensive-selected-model",
			cost: { input: 100, output: 100, cacheRead: 0.01, cacheWrite: 100 },
		};

		await expect(executeAcpBuiltinSlashCommand("/session info", absentBreakdown.runtime)).resolves.toEqual({
			consumed: true,
		});
		expect(absentBreakdown.output[0]).toContain("Cache Read: 1,000,000");
		expect(absentBreakdown.output[0]).not.toContain("Cache Miss Cost");
	});

	it("/session info: omits cache miss summary without a complete persisted aggregate breakdown", async () => {
		const unpriced = createRuntime();
		unpriced.session.getSessionStats = () => ({
			sessionFile: undefined,
			sessionId: "fake-session-id",
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 2,
			tokens: { input: 2_000, output: 500, cacheRead: 1_000_000, cacheWrite: 0, total: 1_002_500 },
			premiumRequests: 0,
			cost: 0,
			costBreakdown: { input: 0.52, output: 0, cacheRead: 0.03, cacheWrite: Number.NaN, total: 0.67 },
		});

		await expect(executeAcpBuiltinSlashCommand("/session info", unpriced.runtime)).resolves.toEqual({
			consumed: true,
		});
		expect(unpriced.output[0]).toContain("Cache Read: 1,000,000");
		expect(unpriced.output[0]).not.toContain("Cache Miss Cost");
	});

	it("/session delete: returns in-memory usage when no sessionFile", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/session delete", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("in-memory");
	});

	it("/session delete: refuses while streaming", async () => {
		const { output, session, fakeSessionManager, runtime } = createRuntime();
		session.isStreaming = true;
		fakeSessionManager._sessionFile = "/tmp/session.jsonl";
		const result = await executeAcpBuiltinSlashCommand("/session delete", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("streaming");
	});

	it("/rename: renames and calls notifyTitleChanged on success", async () => {
		const { output, fakeSessionManager, runtime } = createRuntime();
		let notified = false;
		runtime.notifyTitleChanged = async () => {
			notified = true;
		};
		const result = await executeAcpBuiltinSlashCommand("/rename Project Apex", runtime);
		expect(result).toEqual({ consumed: true });
		expect(fakeSessionManager._sessionName).toBe("Project Apex");
		expect(output[0]).toBe("Session renamed to Project Apex.");
		expect(notified).toBe(true);
	});

	it("/rename: outputs precedence message when setSessionName returns false", async () => {
		const { output, fakeSessionManager, runtime } = createRuntime();
		let notified = false;
		runtime.notifyTitleChanged = async () => {
			notified = true;
		};
		fakeSessionManager.setSessionName = async () => false;
		const result = await executeAcpBuiltinSlashCommand("/rename Bar", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("takes precedence");
		expect(notified).toBe(false);
	});

	it("/star and /unstar toggle active-session discovery metadata", async () => {
		const { output, fakeSessionManager, runtime } = createRuntime();
		expect(ACP_BUILTIN_SLASH_COMMANDS.some(command => command.name === "star")).toBe(true);
		expect(ACP_BUILTIN_SLASH_COMMANDS.some(command => command.name === "unstar")).toBe(true);

		expect(await executeAcpBuiltinSlashCommand("/star", runtime)).toEqual({ consumed: true });
		expect(fakeSessionManager._starred).toBe(true);
		expect(output.at(-1)).toBe("Session starred.");

		expect(await executeAcpBuiltinSlashCommand("/unstar", runtime)).toEqual({ consumed: true });
		expect(fakeSessionManager._starred).toBe(false);
		expect(output.at(-1)).toBe("Session unstarred.");
	});

	it("/star rejects ephemeral sessions without changing state", async () => {
		const { output, fakeSessionManager, runtime } = createRuntime();
		fakeSessionManager.isPersisted = () => false;

		expect(await executeAcpBuiltinSlashCommand("/star", runtime)).toEqual({ consumed: true });
		expect(fakeSessionManager._starred).toBe(false);
		expect(output.at(-1)).toBe("Session stars require a persisted session.");
	});

	it("/move: reports moved path via sessionManager.getCwd() and calls notifyTitleChanged", async () => {
		const { output, fakeSessionManager, runtime } = createRuntime();
		let notified = false;
		runtime.notifyTitleChanged = async () => {
			notified = true;
		};
		const result = await executeAcpBuiltinSlashCommand("/move /tmp", runtime);
		expect(result).toEqual({ consumed: true });
		expect(fakeSessionManager._flushed).toBe(true);
		expect(fakeSessionManager._movedTo).toBe("/tmp");
		expect(output[0]).toContain("/tmp");
		expect(notified).toBe(true);
	});

	it("/move: refuses while streaming", async () => {
		const { output, session, runtime } = createRuntime();
		session.isStreaming = true;
		const result = await executeAcpBuiltinSlashCommand("/move /tmp", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("streaming");
	});
});

describe("wave 3 commands", () => {
	// /export
	it("/export: calls exportToHtml with the given arg and outputs the path", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/export /tmp/out.html", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toBe("Session exported to: /tmp/out.html");
	});

	it("/export: uses default path when no arg given", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/export", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Session exported to:");
	});

	it("/export: returns usage on exportToHtml failure", async () => {
		const { output, session, runtime } = createRuntime();
		session.exportToHtml = async () => {
			throw new Error("disk full");
		};
		const result = await executeAcpBuiltinSlashCommand("/export", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Failed to export session: disk full");
	});

	// /move
	it("/move: returns usage when no arg", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/move", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Usage: /move");
	});

	it("/move: returns usage when path does not exist", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/move /no/such/path/xyz", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("does not exist");
	});

	// /memory
	it("/memory unknown: returns usage message", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/memory unknownverb", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Usage: /memory");
	});

	it("/memory view: outputs memory payload (or empty message)", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/memory view", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output.length).toBeGreaterThan(0);
	});

	it("/memory view: local empty payload is explicit and not success-coded", async () => {
		const { output, runtime } = createRuntime();
		runtime.settings.set("memory.backend", "local");

		const result = await executeAcpBuiltinSlashCommand("/memory view", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("no confirmed memory payload");
		expect(output[0]).toContain("Do not claim");
		expect(output[0]).toContain("unless a backend operation or a non-empty memory payload confirms it");
		expect(output[0]).toContain("not confirmed");
	});

	it("/memory (no args): defaults to view", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/memory", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output.length).toBeGreaterThan(0);
	});

	// /compact
	it("/compact: reports Compaction complete. after session.compact resolves", async () => {
		const { output, session, runtime } = createRuntime();
		let compactCalled = false;
		session.compact = async (_args?: string) => {
			compactCalled = true;
		};
		const result = await executeAcpBuiltinSlashCommand("/compact", runtime);
		expect(result).toEqual({ consumed: true });
		expect(compactCalled).toBe(true);
		expect(output[0]).toContain("Compaction complete.");
	});

	// /handoff
	it("/handoff: reports success without a saved path for a manual handoff", async () => {
		// Manual ACP/TUI handoff never passes autoTriggered, so production never
		// returns a savedPath here; only automatic handoff can save to disk.
		const { output, session, runtime } = createRuntime();
		let receivedInstr: string | undefined = "unset";
		session.handoff = async (instr?: string) => {
			receivedInstr = instr;
			return { document: "## Goal\nContinue", savedPath: undefined };
		};
		const result = await executeAcpBuiltinSlashCommand("/handoff preserve failing test", runtime);
		expect(result).toEqual({ consumed: true });
		expect(receivedInstr).toBe("preserve failing test");
		expect(output[0]).toContain("Handoff created");
		expect(output[0]).not.toContain("saved to");
	});

	it("/handoff: surfaces a usage notice when nothing is handed off", async () => {
		const { output, session, runtime } = createRuntime();
		session.handoff = async (_instr?: string) => undefined;
		const result = await executeAcpBuiltinSlashCommand("/handoff", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Handoff not created");
	});

	it("/handoff: surfaces a non-destructive usage notice when handoff throws", async () => {
		const { output, session, runtime } = createRuntime();
		session.handoff = async (_instr?: string) => {
			throw new Error("Cannot hand off while a response is streaming; wait for it to finish or abort it first.");
		};
		const result = await executeAcpBuiltinSlashCommand("/handoff", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Handoff failed");
		expect(output[0]).toContain("current session is unchanged");
	});
});

describe("wave 4 commands", () => {
	// /mcp is intentionally not an ACP builtin in gajae-code. MCP-compatible
	// helpers may remain private, but the default user-facing ACP command surface
	// must fall through instead of advertising or handling /mcp.
	it("/mcp commands fall through to the model for MCP quarantine", async () => {
		const commands = ["/mcp", "/mcp help", "/mcp add", "/mcp reload", "/mcp resources", "/mcp frobnicate"];
		for (const command of commands) {
			const { output, runtime } = createRuntime();
			let refreshCalled = false;
			runtime.refreshCommands = () => {
				refreshCalled = true;
			};
			const result = await executeAcpBuiltinSlashCommand(command, runtime);
			expect(result).toBe(false);
			expect(output).toEqual([]);
			expect(refreshCalled).toBe(false);
		}
	});

	it("/ssh commands remain preserved in ACP", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/ssh", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("list");
		expect(output[0]).toContain("remove");
	});

	it("removed plugin and marketplace commands fall through", async () => {
		const { output, runtime } = createRuntime();

		for (const command of ["/marketplace help", "/marketplace install", "/plugins list", "/reload-plugins"]) {
			const result = await executeAcpBuiltinSlashCommand(command, runtime);
			expect(result).toBe(false);
		}
		expect(output).toEqual([]);
	});
});

describe("wave 5 — adapters and polish", () => {
	// /mcp add stays quarantined from ACP and must not write config through the
	// private MCP helper when submitted as text-mode slash input.
	it("/mcp add falls through without writing MCP config", async () => {
		const mcpModule = await import("../src/runtime-mcp/config-writer");
		const spy = spyOn(mcpModule, "addMCPServer").mockResolvedValue(undefined);
		try {
			const { output, runtime } = createRuntime();
			const result = await executeAcpBuiltinSlashCommand(
				"/mcp add foo --url https://example.com --token X --scope project",
				runtime,
			);
			expect(result).toBe(false);
			expect(output).toEqual([]);
			expect(spy).not.toHaveBeenCalled();
		} finally {
			spy.mockRestore();
		}
	});

	it("/mcp test falls through without producing MCP-specific output", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/mcp test bogus", runtime);
		expect(result).toBe(false);
		expect(output).toEqual([]);
	});

	it("/ssh add remains preserved and calls addSSHHost", async () => {
		const spy = spyOn(sshConfig, "addSSHHost").mockResolvedValue(undefined);
		try {
			const { output, runtime } = createRuntime();
			const result = await executeAcpBuiltinSlashCommand("/ssh add foo --host x --user y --scope user", runtime);
			expect(result).toEqual({ consumed: true });
			expect(output[0]).toContain('Added SSH host "foo" (user).');
			expect(spy).toHaveBeenCalledTimes(1);
			const [configPath, name, hostConfig] = spy.mock.calls[0]!;
			expect(typeof configPath).toBe("string");
			expect(name).toBe("foo");
			expect(hostConfig).toMatchObject({ host: "x", username: "y" });
		} finally {
			spy.mockRestore();
		}
	});

	it("/ssh remove parses quoted host names", async () => {
		const spy = spyOn(sshConfig, "removeSSHHost").mockResolvedValue(undefined);
		try {
			const { output, runtime } = createRuntime();
			const result = await executeAcpBuiltinSlashCommand('/ssh remove "work vm" --scope user', runtime);
			expect(result).toEqual({ consumed: true });
			expect(output[0]).toContain('Removed SSH host "work vm" from user config.');
			expect(spy).toHaveBeenCalledTimes(1);
			const [configPath, name] = spy.mock.calls[0]!;
			expect(typeof configPath).toBe("string");
			expect(name).toBe("work vm");
		} finally {
			spy.mockRestore();
		}
	});

	// /model with unknown id
	it("/model gpt-fake-9000: returns unknown-model message", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/model gpt-fake-9000", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Unknown model");
	});

	// /model with known id (fake registry)
	it("/model known-id: reports model set and triggers notifyTitleChanged", async () => {
		const { output, session, runtime } = createRuntime();
		session.getAvailableModels = () => [{ provider: "anthropic", id: "claude-sonnet-test" }];
		let titleChanged = false;
		runtime.notifyTitleChanged = () => {
			titleChanged = true;
		};
		const result = await executeAcpBuiltinSlashCommand("/model claude-sonnet-test", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Default model set to anthropic/claude-sonnet-test.");
		expect(titleChanged).toBe(true);
	});

	// /usage bar character
	it("/usage: includes bar character when usedFraction is 0.5", async () => {
		const { output, runtime, setAccountInventory } = createRuntime();
		const now = Date.now();
		setAccountInventory(
			[
				{
					id: 1,
					provider: "test-provider",
					credentialKind: "oauth",
					identityLabel: null,
					disabled: false,
					disabledCause: null,
				},
			],
			new Map([
				[
					1,
					{
						report: {
							provider: "test-provider",
							fetchedAt: now,
							limits: [
								{
									id: "test-limit",
									label: "Monthly",
									scope: { provider: "test-provider", tier: "pro", accountId: "acct-1" },
									window: { id: "monthly", label: "monthly", resetsAt: now + 30 * 86400_000 },
									amount: { used: 50, usedFraction: 0.5, unit: "requests" },
								},
							],
							metadata: {},
						},
						fetchedAt: now,
						freshUntil: now + 60_000,
						retainUntil: now + 86_400_000,
						freshness: "fresh",
					},
				],
			]),
		);
		const result = await executeAcpBuiltinSlashCommand("/usage", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Monthly: 50.00 requests used (50.0% left)");
	});

	// /context breakdown
	it("/context: renders active context, history, and last provider usage", async () => {
		const { output, runtime, session, fakeSessionManager } = createRuntime();
		session.model = { provider: "openai", id: "gpt-test", contextWindow: 100_000 };
		session.systemPrompt = [
			[
				"<system>base instructions</system>",
				'<skills><skill name="sample">Skill description</skill></skills>',
				'<rules><rule name="repo">Repo rule</rule></rules>',
			].join("\n"),
			"<project>project context</project>",
		];
		session.skills = [{ name: "sample", description: "Skill description" }];
		session.agent.state.tools = [{ name: "read", description: "Read files", parameters: { type: "object" } }];
		const messages: AgentMessage[] = [
			{ role: "user", content: "older prompt", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "older answer" }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-test",
				usage: {
					input: 1000,
					output: 200,
					cacheRead: 300,
					cacheWrite: 0,
					totalTokens: 1500,
					cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
			{ role: "user", content: "what is the current context?", timestamp: 3 },
		];
		fakeSessionManager.buildSessionContext = () => ({
			messages,
			thinkingLevel: "off",
			models: {},
			injectedTtsrRules: [],
			selectedMCPToolNames: [],
			hasPersistedMCPToolSelection: false,
			mode: "none",
		});
		fakeSessionManager.getBranch = () => [
			{ type: "message", id: "1", parentId: null, timestamp: "t", message: messages[0] },
			{
				type: "compaction",
				id: "2",
				parentId: "1",
				timestamp: "t",
				summary: "summary",
				firstKeptEntryId: "1",
				tokensBefore: 42_000,
			},
			{ type: "message", id: "3", parentId: "2", timestamp: "t", message: messages[1] },
			{ type: "message", id: "4", parentId: "3", timestamp: "t", message: messages[2] },
		];

		const result = await executeAcpBuiltinSlashCommand("/context", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("Context usage");
		expect(output[0]).toContain("Active context breakdown");
		expect(output[0]).toContain("Last user turn");
		expect(output[0]).toContain("Compacted history: summary active");
		expect(output[0]).toContain("Cost: $0.003100");
	});

	// /jobs empty state
	it("/jobs: empty-state output mentions background jobs definition", async () => {
		const { output, runtime } = createRuntime();
		// Return empty snapshot (running=[], recent=[])
		runtime.session.getAsyncJobSnapshot = () => ({
			running: [],
			recent: [],
			delivery: { queued: 0, delivering: false, pendingJobIds: [], deadLettered: 0 },
		});
		const result = await executeAcpBuiltinSlashCommand("/jobs", runtime);
		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("background jobs");
	});

	it("/marketplace discover falls through after marketplace slash deletion", async () => {
		const { output, runtime } = createRuntime();
		const result = await executeAcpBuiltinSlashCommand("/marketplace discover", runtime);
		expect(result).toBe(false);
		expect(output).toEqual([]);
	});

	it("/routing on|off refuses to mutate autorouting in a --models-scoped session", async () => {
		const { output, runtime } = createRuntime();
		(
			runtime.session as unknown as { scopedModels: Array<{ model: { provider: string; id: string } }> }
		).scopedModels = [{ model: { provider: "anthropic", id: "claude-haiku-4-5" } }];

		const result = await executeAcpBuiltinSlashCommand("/routing on", runtime);

		expect(result).toEqual({ consumed: true });
		expect(output[0]).toContain("read-only in a --models-scoped session");
		expect(runtime.settings.get("task.autorouting.enabled")).not.toBe(true);
	});
});
