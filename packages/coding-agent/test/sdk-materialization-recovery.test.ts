import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent } from "@gajae-code/agent-core";
import { type Api, type AssistantMessage, Effort, type Model } from "@gajae-code/ai";
import { unregisterCustomApis } from "@gajae-code/ai/api-registry";
import type { AuthCredentialSelector } from "@gajae-code/ai/core";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { AsyncJobManager } from "@gajae-code/coding-agent/async";
import { acquireFileLock, FileLockTestHooks } from "@gajae-code/coding-agent/config/file-lock";
import { materializeActiveModelProfileAssignments } from "@gajae-code/coding-agent/config/model-profile-activation";
import { ModelRegistry, type ProviderConfigInput } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { type AgentRef, AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { type ConfiguredModelChain, SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { readDurableModelProfileOwnership } from "../src/config/model-profile-ownership";
import { normalizeModelSelectorValue } from "../src/config/model-selector-value";
import type { ExtensionFactory } from "../src/extensibility/extensions/types";
import { attachExactMcpControls, getExactMcpControls } from "../src/runtime-mcp/redaction";

const PROVIDER = "materialization-recovery";
const API = "materialization-recovery-api" as Api;
const SOURCE_ID = "sdk-materialization-recovery-test";

const selector = (model: Model<Api>) => `${model.provider}/${model.id}`;

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;
let requestedModels: string[] = [];
let shouldFailModel: (model: Model<Api>) => boolean = () => false;
const sessions: AgentSession[] = [];
const targetSessions: AgentSession[] = [];

function testProviderConfig(baseUrl = "http://127.0.0.1:9/v1"): ProviderConfigInput {
	const models: NonNullable<ProviderConfigInput["models"]> = [
		["old-head", "Old Head"],
		["old-fallback", "Old Fallback"],
		["new-head", "New Head"],
		["new-fallback", "New Fallback"],
	].map(([id, name]) => ({
		id: id!,
		name: name!,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	}));
	return {
		baseUrl,
		api: API,
		apiKey: "test-key",
		models,
		streamSimple: (model, _context, _options) => {
			requestedModels.push(selector(model));
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const failed = shouldFailModel(model);
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: failed ? "discarded" : "recovered" }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: failed ? 0 : 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: failed ? 0 : 1,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: failed ? "error" : "stop",
					...(failed
						? {
								errorMessage: "rate limit exceeded",
								errorStatus: 429,
								transportFailure: { kind: "transport" as const, status: 429 },
							}
						: {}),
					timestamp: Date.now(),
				};
				stream.push({ type: "start", partial: message });
				if (failed) {
					stream.push({ type: "text_delta", contentIndex: 0, delta: "discarded", partial: message });
					stream.push({ type: "error", reason: "error", error: message });
				} else {
					stream.push({ type: "text_start", contentIndex: 0, partial: message });
					stream.push({ type: "text_delta", contentIndex: 0, delta: "recovered", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				}
			});
			return stream;
		},
	};
}

function registerProvider(target: ModelRegistry): void {
	target.registerProvider(PROVIDER, testProviderConfig(), SOURCE_ID);
}

function model(id: string): Model<Api> {
	const found =
		modelRegistry.find(PROVIDER, id) ??
		modelRegistry.getAll().find(candidate => candidate.provider === PROVIDER && candidate.id === id);
	if (!found) throw new Error(`Missing test model ${PROVIDER}/${id}`);
	return found;
}

function registeredModel(provider: string, id: string): Model<Api> {
	const found =
		modelRegistry.find(provider, id) ??
		modelRegistry.getAll().find(candidate => candidate.provider === provider && candidate.id === id);
	if (!found) throw new Error(`Missing test model ${provider}/${id}`);
	return found;
}

function recoverySettings(
	extra: {
		"session.resumeModelBehavior"?: "useCurrentDefault";
		enabledModels?: string[];
		"sessionMemory.mode"?: "off" | "shadow" | "enabled" | "auto";
	} = {},
): Settings {
	return Settings.isolated({
		"compaction.enabled": false,
		"sessionMemory.mode": "off",
		"fallback.maxAttempts": 1,
		"fallback.circuitCooldownMs": 0,
		"retry.baseDelayMs": 1,
		"todo.reminders": false,
		...extra,
	});
}

async function createInterruptedTarget(input: {
	settings: Settings;
	oldModel: Model<Api>;
	oldChain: readonly string[];
	newChain: readonly string[];
	oldOrigin?: string;
	oldIdentity?: string;
	profileName?: string;
	legacyScalarTranscript?: boolean;
	priorSibling?: boolean;
}): Promise<{ file: string; sessionId: string; target: AgentSession }> {
	const manager = SessionManager.create(tempDir.path(), tempDir.path());
	if (input.legacyScalarTranscript) manager.appendModelChange(selector(input.oldModel), "default");
	if (input.priorSibling) {
		const scalar = manager.getLeafId();
		if (!scalar) throw new Error("Missing legacy scalar");
		manager.appendConfiguredModelChain({
			role: "default",
			entries: [selector(model("old-fallback"))],
			origin: "modelRoles",
			explicitHead: true,
		});
		manager.branch(scalar);
		manager.appendMessage({ role: "user", content: "return to scalar", timestamp: Date.now() });
	}
	const target = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: input.oldModel, systemPrompt: ["Test"], tools: [], messages: [] },
		}),
		sessionManager: manager,
		settings: input.settings,
		modelRegistry,
	});
	targetSessions.push(target);
	if (!input.legacyScalarTranscript) await target.setModel(input.oldModel, "default", { cause: "restore" });
	target.agent.appendMessage({ role: "user", content: "saved resume message", timestamp: Date.now() });
	if (!input.legacyScalarTranscript) {
		target.setConfiguredModelChain("default", input.oldChain, input.oldOrigin ?? "modelRoles", input.oldIdentity);
	}
	const file = target.sessionFile;
	if (!file) throw new Error("Expected persisted target session");
	await target.sessionManager.ensureOnDisk();
	await target.sessionManager.flush();

	const previousChain = target.getConfiguredModelChainState("default");
	if (!previousChain) throw new Error("Expected persisted configured default chain");
	const nextDefault = [...input.newChain];
	const profileName = input.profileName ?? "resume-materialization-profile";
	input.settings.override("modelRoles", { default: nextDefault });
	const crashSession = {
		sessionId: target.sessionManager.getSessionId(),
		sessionManager: target.sessionManager,
		model: input.oldModel,
		thinkingLevel: target.thinkingLevel,
		modelRegistry,
		getMaterializableModelProfile: () => profileName,
		getActiveModelProfile: () => profileName,
		getConfiguredModelChain: () => previousChain.entries,
		getConfiguredModelChainState: () => previousChain,
		setConfiguredModelChain: () => {
			throw new Error("simulated crash after durable settings commit");
		},
		dispose: async () => {},
	};
	await expect(
		materializeActiveModelProfileAssignments({
			session: crashSession,
			settings: input.settings,
			assignments: new Map([["default", nextDefault]]),
		}),
	).rejects.toMatchObject({ code: "model_profile_apply_committed" });
	input.settings.clearOverride("modelRoles");
	input.settings.clearOverride("task.agentModelOverrides");
	return { file, sessionId: target.sessionManager.getSessionId(), target };
}

function createTranscriptPathAlias(file: string): { file: string; restoreRealpath: () => void } {
	const directory = path.dirname(file);
	const basename = path.basename(file);
	const variantBasename = basename === basename.toLowerCase() ? basename.toUpperCase() : basename.toLowerCase();
	const variant = path.join(directory, variantBasename);
	if (variant === file) throw new Error("Expected a case-variant transcript path");
	const canonicalFile = fs.realpathSync(file);
	try {
		if (fs.realpathSync(variant) !== canonicalFile) throw new Error("Alias names a different transcript");
		return { file: variant, restoreRealpath: () => {} };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	// Model a case-insensitive spelling without replacing the native lookup used by append locks.
	fs.linkSync(file, variant);
	const originalRealpathSync = fs.realpathSync;
	const realpathSpy = vi.spyOn(fs, "realpathSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
		if (typeof target === "string" && path.resolve(target) === path.resolve(variant)) return canonicalFile;
		return options === undefined ? originalRealpathSync(target) : originalRealpathSync(target, options as never);
	}) as unknown as typeof fs.realpathSync);
	Object.assign(realpathSpy, { native: originalRealpathSync.native });
	return { file: variant, restoreRealpath: () => realpathSpy.mockRestore() };
}

function legacyV1MaterializationReceiptDigest(input: {
	sessionId: string;
	transcriptIdentity: string;
	previousChainEntryId: string | undefined;
	previousChain: {
		entries: readonly string[];
		origin: string;
		identity?: string;
		explicitHead: boolean;
	};
	committedDefaultEntries: readonly string[];
	ownershipVersion: number;
}): number {
	const payload = JSON.stringify([
		"gjc.model-profile.materialization-receipt.v1",
		input.sessionId,
		input.transcriptIdentity,
		input.previousChainEntryId ?? null,
		"default",
		[...input.previousChain.entries],
		input.previousChain.origin,
		input.previousChain.identity ?? null,
		input.previousChain.explicitHead,
		false,
		normalizeModelSelectorValue(input.committedDefaultEntries),
		input.ownershipVersion,
	]);
	return Number.parseInt(createHash("sha256").update(payload).digest("hex").slice(0, 13), 16);
}

function bindLegacyV1MaterializationReceiptDigest(digest: number, defaultRoleGeneration: number): number {
	const payload = JSON.stringify([
		"gjc.model-profile.materialization-receipt-generation.v1",
		digest,
		defaultRoleGeneration,
	]);
	return Number.parseInt(createHash("sha256").update(payload).digest("hex").slice(0, 13), 16);
}

function installLegacyV1MaterializationReceipt(input: {
	settings: Settings;
	target: AgentSession;
	transcriptIdentity: string;
}): void {
	const roleWrites = input.settings.getGlobal("modelProfile.roleWrites") as unknown as
		| { schemaVersion: 1; generations: Record<string, number> }
		| undefined;
	if (!roleWrites) throw new Error("Expected durable role-write ledger");
	const generations = { ...roleWrites.generations };
	const defaultRoleGeneration = generations.$materializationReceiptGeneration;
	if (typeof defaultRoleGeneration !== "number") throw new Error("Expected receipt generation");
	const previousChain = input.target.getConfiguredModelChainState("default");
	if (!previousChain) throw new Error("Expected previous configured default chain");
	const legacyDigest = legacyV1MaterializationReceiptDigest({
		sessionId: input.target.sessionManager.getSessionId(),
		transcriptIdentity: input.transcriptIdentity,
		previousChainEntryId: input.target.sessionManager.getModelProfileMaterializationKey(),
		previousChain,
		committedDefaultEntries: normalizeModelSelectorValue(input.settings.getGlobal("modelRoles")?.default),
		ownershipVersion: readDurableModelProfileOwnership(input.settings).version,
	});
	generations.$materializationReceipt = bindLegacyV1MaterializationReceiptDigest(legacyDigest, defaultRoleGeneration);
	input.settings.set("modelProfile.roleWrites", { schemaVersion: 1, generations } as never);
}

async function createSdkSessionWithManager(
	manager: SessionManager,
	settings: Settings | undefined,
	options: {
		preferredCredentialSelector?: { provider?: string; selector: AuthCredentialSelector; raw: string };
		extensions?: ExtensionFactory[];
		model?: Model<Api>;
		agentRegistry?: AgentRegistry;
		agentId?: string;
	} = {},
): Promise<AgentSession> {
	const created = await createAgentSession({
		...(options.model ? { model: options.model } : {}),
		...(options.preferredCredentialSelector
			? { preferredCredentialSelector: options.preferredCredentialSelector }
			: {}),
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		authStorage,
		modelRegistry,
		...(settings ? { settings } : {}),
		sessionManager: manager,
		agentId: options.agentId ?? `materialization-recovery-${crypto.randomUUID()}`,
		agentRegistry: options.agentRegistry ?? new AgentRegistry(),
		disableExtensionDiscovery: true,
		extensions: [
			api => {
				api.registerProvider(PROVIDER, testProviderConfig());
			},
			...(options.extensions ?? []),
		],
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
	// SDK startup reloads the static catalog. Install the test transport for the request phase.
	registerProvider(modelRegistry);
	return created.session;
}

async function createSdkColdSession(sessionFile: string, settings: Settings): Promise<AgentSession> {
	const manager = await SessionManager.open(sessionFile);
	return createSdkSessionWithManager(manager, settings);
}

async function openRecoverySwitchSession(settings: Settings, initialModel: Model<Api>): Promise<AgentSession> {
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: initialModel, systemPrompt: ["Test"], tools: [], messages: [] },
		}),
		sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
		settings,
		modelRegistry,
	});
	sessions.push(session);
	return session;
}

function lastAssistantMessage(session: AgentSession): AssistantMessage {
	const last = session.messages.at(-1);
	if (last?.role !== "assistant") throw new Error("Expected a final assistant message");
	return last;
}

async function loadDurableRecoverySettings(): Promise<{ settings: Settings; configPath: string }> {
	const cwd = tempDir.path();
	const agentDir = path.join(cwd, "durable-profile");
	const settings = await Settings.loadForScope({ cwd, agentDir });
	const configPath = settings.getGlobalConfigPath();
	if (!configPath) throw new Error("Expected a durable settings config path");
	return { settings, configPath };
}

function durableConfigLockPath(configPath: string): string {
	let canonicalConfigPath = path.resolve(configPath);
	try {
		canonicalConfigPath = fs.realpathSync(canonicalConfigPath);
	} catch {
		// An absent config keeps the normalized lock path used by the writer.
	}
	return `${canonicalConfigPath}.lock`;
}

async function expectPersistedDefaultChain(sessionFile: string, expected: readonly string[]): Promise<void> {
	const manager = await SessionManager.openReadOnlySnapshot(sessionFile);
	try {
		const entries = manager.getBranch().filter(entry => entry.type === "configured_model_chain");
		expect(entries.at(-1)).toMatchObject({ role: "default", entries: expected });
	} finally {
		await manager.close();
	}
}

async function settleConfigLock(configPath: string): Promise<void> {
	const release = await acquireFileLock(configPath, { retries: 10, retryDelayMs: 10 });
	await release();
}

describe("SDK model-profile materialization recovery", () => {
	beforeEach(async () => {
		tempDir = TempDir.createSync("@sdk-materialization-recovery-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.setRuntimeApiKey(PROVIDER, "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		requestedModels = [];
		shouldFailModel = () => false;
		registerProvider(modelRegistry);
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	});

	afterEach(async () => {
		FileLockTestHooks.afterParentMkdir = undefined;
		FileLockTestHooks.afterLockDirectoryRetired = undefined;
		while (sessions.length > 0) await sessions.pop()?.dispose();
		while (targetSessions.length > 0) await targetSessions.pop()?.dispose();
		unregisterCustomApis(SOURCE_ID);
		vi.restoreAllMocks();
		authStorage.close();
		tempDir.removeSync();
	});

	it("does not repair a receiptless interrupted materialization without session-bound evidence", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const newChain = [selector(model("new-head")), selector(model("new-fallback"))];
		const settings = recoverySettings();
		const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
		// A pre-receipt writer leaves the durable default advanced but without any
		// session-bound receipt; recovery must not infer the interruption.
		const ledger = settings.getGlobal("modelProfile.roleWrites") as unknown as {
			generations: Record<string, number>;
		};
		const generations = { ...ledger.generations };
		delete generations.$materializationReceipt;
		delete generations.$materializationReceiptGeneration;
		settings.set("modelProfile.roleWrites", { schemaVersion: 1, generations } as never);

		const opened = await createSdkColdSession(target.file, settings);
		sessions.push(opened);

		expect(opened.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(opened.model?.id).toBe(oldHead.id);
	});

	it("does not repair a copied session file with the same id and pre-chain contents", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const newChain = [selector(model("new-head")), selector(model("new-fallback"))];
		const settings = recoverySettings();
		const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
		const copyFile = path.join(tempDir.path(), "copied-session.jsonl");
		fs.copyFileSync(target.file, copyFile);

		const opened = await createSdkColdSession(copyFile, settings);
		sessions.push(opened);

		expect(opened.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(opened.model?.id).toBe(oldHead.id);
	});

	it("recovers a base-produced v1 receipt through direct resume with a case-variant transcript path", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const newChain = [selector(newHead), selector(newFallback)];
		const settings = recoverySettings();
		const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
		const alias = createTranscriptPathAlias(target.file);
		try {
			const probe = await SessionManager.open(alias.file);
			let legacyTranscriptIdentity: string | undefined;
			try {
				legacyTranscriptIdentity = probe.getModelProfileMaterializationTranscriptIdentity();
			} finally {
				await probe.close();
			}
			if (!legacyTranscriptIdentity) throw new Error("Expected legacy transcript identity");
			installLegacyV1MaterializationReceipt({
				settings,
				target: target.target,
				transcriptIdentity: legacyTranscriptIdentity,
			});

			// The base receipt stored no spelling. Reopening without the exact alias
			// cannot infer it, even though the file itself is the original.
			const before = await Bun.file(target.file).text();
			const otherSpelling = await createSdkColdSession(target.file, settings);
			try {
				expect(otherSpelling.getConfiguredModelChain("default")).toEqual(oldChain);
				expect(otherSpelling.model?.id).toBe(oldHead.id);
			} finally {
				await otherSpelling.dispose();
			}
			expect(await Bun.file(target.file).text()).toBe(before);

			const copiedFile = path.join(tempDir.path(), `copied-legacy-${path.basename(target.file)}`);
			fs.copyFileSync(target.file, copiedFile);
			const copiedBefore = await Bun.file(copiedFile).text();
			const copied = await createSdkColdSession(copiedFile, settings);
			try {
				expect(copied.model?.id).toBe(oldHead.id);
				expect(copied.getConfiguredModelChain("default")).toEqual(oldChain);
				expect(await Bun.file(copiedFile).text()).toBe(copiedBefore);
			} finally {
				await copied.dispose();
			}

			const opened = await createSdkColdSession(alias.file, settings);
			sessions.push(opened);
			expect(opened.model?.id).toBe(newHead.id);
			expect(opened.getConfiguredModelChain("default")).toEqual(newChain);
			await expectPersistedDefaultChain(target.file, newChain);
		} finally {
			alias.restoreRealpath();
		}
	});

	for (const resumeModelBehavior of [undefined, "useCurrentDefault"] as const) {
		it(`uses the selected successor's effort after provider reconciliation (${resumeModelBehavior ?? "keepSessionModel"})`, async () => {
			const oldHead = model("old-head");
			const oldChain = [selector(oldHead)];
			const newChain = [`${selector(model("new-head"))}:low`, `${selector(model("new-fallback"))}:high`];
			const settings = recoverySettings(
				resumeModelBehavior ? { "session.resumeModelBehavior": resumeModelBehavior } : {},
			);
			const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
			const config = testProviderConfig();
			const opened = await createSdkSessionWithManager(await SessionManager.open(target.file), settings, {
				extensions: [
					api => {
						api.registerProvider(PROVIDER, {
							...config,
							models: config.models
								?.filter(entry => entry.id !== "new-head")
								.map(entry => ({
									...entry,
									reasoning: true,
									thinking: {
										minLevel: Effort.Minimal,
										maxLevel: Effort.High,
										mode: "effort",
										defaultLevel: Effort.Low,
									},
								})),
						});
					},
				],
			});
			sessions.push(opened);
			expect(opened.model?.id).toBe("new-fallback");
			expect(opened.thinkingLevel).toBe(Effort.High);
		});

		it(`rebinds receipt recovery to a reconciled extension model registration (${resumeModelBehavior ?? "keepSessionModel"})`, async () => {
			const oldHead = model("old-head");
			const newHead = model("new-head");
			const oldChain = [selector(oldHead)];
			const newChain = [selector(newHead)];
			const settings = recoverySettings(
				resumeModelBehavior ? { "session.resumeModelBehavior": resumeModelBehavior } : {},
			);
			const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
			const reconciledBaseUrl = "http://127.0.0.1:10/v1";
			const opened = await createSdkSessionWithManager(await SessionManager.open(target.file), settings, {
				extensions: [
					api => {
						api.registerProvider(PROVIDER, testProviderConfig(reconciledBaseUrl));
					},
				],
			});
			sessions.push(opened);

			expect(opened.model?.id).toBe(newHead.id);
			expect(opened.model?.baseUrl).toBe(reconciledBaseUrl);
			expect(opened.getConfiguredModelChain("default")).toEqual(newChain);
		});
	}

	it("does not revive a completed recovery when a branch returns to its exact predecessor", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const newChain = [selector(model("new-head"))];
		const settings = recoverySettings();
		const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
		const predecessor = target.target.sessionManager.getLeafId();
		if (!predecessor) throw new Error("Missing predecessor");
		const recovered = await createSdkColdSession(target.file, settings);
		sessions.push(recovered);
		expect(recovered.getConfiguredModelChain("default")).toEqual(newChain);
		const manager = recovered.sessionManager;
		manager.branch(predecessor);
		manager.appendMessage({ role: "user", content: "continue the old branch", timestamp: Date.now() });
		await manager.flush();
		await recovered.dispose();
		sessions.pop();
		const reopened = await createSdkColdSession(target.file, settings);
		sessions.push(reopened);
		expect(reopened.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(reopened.model?.id).toBe(oldHead.id);
	});

	for (const priorSibling of [false, true]) {
		it(`keeps the legacy scalar on the first request after rewinding a completed multi-chain recovery (sibling: ${priorSibling})`, async () => {
			const oldHead = model("old-head");
			const oldChain = [selector(oldHead)];
			const newChain = [selector(model("new-head")), selector(model("new-fallback"))];
			const settings = recoverySettings();
			const target = await createInterruptedTarget({
				settings,
				oldModel: oldHead,
				oldChain,
				newChain,
				legacyScalarTranscript: true,
				priorSibling,
			});
			const predecessor = target.target.sessionManager.getLeafId();
			if (!predecessor) throw new Error("Missing legacy predecessor");
			const recovered = await createSdkColdSession(target.file, settings);
			sessions.push(recovered);
			expect(recovered.getConfiguredModelChain("default")).toEqual(newChain);
			const manager = recovered.sessionManager;
			manager.branch(predecessor);
			manager.appendMessage({ role: "user", content: "rewind legacy", timestamp: Date.now() });
			await manager.flush();
			await recovered.dispose();
			sessions.pop();
			const reopened = await createSdkColdSession(target.file, settings);
			sessions.push(reopened);
			requestedModels = [];
			await reopened.prompt("continue legacy");
			await reopened.waitForIdle();
			expect(requestedModels).toEqual(oldChain);
			expect(reopened.sessionManager.getBranch().filter(entry => entry.type === "configured_model_chain")).toEqual(
				[],
			);
		});
	}
	it("runs the recovered multi-chain on the first request for SDK cold open and switch", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];
		shouldFailModel = candidate => candidate.id !== newFallback.id;

		const coldSettings = recoverySettings();
		const coldTarget = await createInterruptedTarget({
			settings: coldSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const cold = await createSdkColdSession(coldTarget.file, coldSettings);
		sessions.push(cold);
		expect(cold.model?.id).toBe(newHead.id);
		expect(cold.getConfiguredModelChain("default")).toEqual(newChain);
		expect(cold.getActiveModelProfile()).toBeUndefined();

		requestedModels = [];
		await cold.prompt("first recovered request");
		await cold.waitForIdle();
		expect(requestedModels).toEqual([selector(newHead), selector(newFallback)]);
		expect(cold.model?.id).toBe(newFallback.id);
		expect(lastAssistantMessage(cold)).toMatchObject({
			content: [{ type: "text", text: "recovered" }],
			stopReason: "stop",
		});

		const switchSettings = recoverySettings();
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		expect(await switching.switchSession(switchTarget.file)).toBe(true);
		expect(switching.model?.id).toBe(newHead.id);
		expect(switching.getConfiguredModelChain("default")).toEqual(newChain);
		expect(switching.getActiveModelProfile()).toBeUndefined();

		requestedModels = [];
		await switching.prompt("first recovered request");
		await switching.waitForIdle();
		expect(requestedModels).toEqual([selector(newHead), selector(newFallback)]);
		expect(switching.model?.id).toBe(newFallback.id);
		expect(lastAssistantMessage(switching)).toMatchObject({
			content: [{ type: "text", text: "recovered" }],
			stopReason: "stop",
		});
	});

	it("does not recover materialization evidence into a copied transcript with the same session id", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];

		const coldSettings = recoverySettings();
		const coldTarget = await createInterruptedTarget({
			settings: coldSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const copiedFile = path.join(tempDir.path(), `copied-${path.basename(coldTarget.file)}`);
		fs.copyFileSync(coldTarget.file, copiedFile);
		const copiedBefore = await Bun.file(copiedFile).text();
		const sourceManager = await SessionManager.open(coldTarget.file);
		const copiedManager = await SessionManager.open(copiedFile);
		expect(copiedManager.getSessionId()).toBe(sourceManager.getSessionId());
		await sourceManager.close();

		const copied = await createSdkSessionWithManager(copiedManager, coldSettings);
		sessions.push(copied);
		expect(copied.model?.id).toBe(oldHead.id);
		expect(copied.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(await Bun.file(copiedFile).text()).toBe(copiedBefore);

		const switchSettings = recoverySettings();
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const switchedCopy = path.join(tempDir.path(), `switched-${path.basename(switchTarget.file)}`);
		fs.copyFileSync(switchTarget.file, switchedCopy);
		const switchedBefore = await Bun.file(switchedCopy).text();
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		expect(await switching.switchSession(switchedCopy)).toBe(true);
		expect(switching.model?.id).toBe(oldHead.id);
		expect(switching.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(await Bun.file(switchedCopy).text()).toBe(switchedBefore);
	});
	it("caches cold-sidecar default-chain history scans across message appends and invalidates on chain appends", async () => {
		const writer = SessionManager.create(tempDir.path(), tempDir.path());
		writer.appendModelChange(selector(model("old-head")), "default");
		let keptId = "";
		for (let index = 0; index < 24; index++) {
			keptId = writer.appendMessage({
				role: "user",
				content: `cold history ${index} ${"x".repeat(512)}`,
				timestamp: Date.now() + index,
			});
		}
		writer.appendMessage({ role: "user", content: "retained cold tail", timestamp: Date.now() + 100 });
		writer.appendCompaction("cold summary", undefined, keptId, 10_000);
		await writer.ensureOnDisk();
		await writer.flush();
		const file = writer.getSessionFile();
		if (!file) throw new Error("Expected persisted cold transcript");
		await writer.close();
		const manager = await SessionManager.open(
			file,
			SessionManager.explicitDestination(path.dirname(file)),
			undefined,
			"copy-retain",
			"enabled",
		);
		try {
			expect(manager.getSessionMemoryStats().coldRetirementActive).toBe(true);
			const scanCount = () => manager.getObservabilityStatsForTests().modelProfileHistoryScanCount;
			expect(scanCount()).toBe(0);
			const initialKey = manager.getModelProfileMaterializationKey();
			expect(scanCount()).toBe(1);
			manager.appendMessage({ role: "user", content: "ordinary append", timestamp: Date.now() + 200 });
			expect(manager.getModelProfileMaterializationKey()).toBe(initialKey);
			expect(scanCount()).toBe(1);
			const chainId = manager.appendConfiguredModelChain({
				role: "default",
				entries: [selector(model("old-head"))],
				origin: "modelRoles",
				explicitHead: true,
			});
			expect(manager.getModelProfileMaterializationKey()).toBe(chainId);
			expect(scanCount()).toBe(2);
			manager.appendMessage({ role: "user", content: "another ordinary append", timestamp: Date.now() + 300 });
			expect(manager.getModelProfileMaterializationKey()).toBe(chainId);
			expect(scanCount()).toBe(2);
		} finally {
			await manager.close();
		}
	});

	it("does not rescan the cold transcript for pending receipt validation across ordinary turns", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const newChain = [selector(newHead), selector(newFallback)];
		const settings = recoverySettings({ "sessionMemory.mode": "auto" });
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
			legacyScalarTranscript: true,
		});
		let keptId = "";
		for (let index = 0; index < 24; index++) {
			keptId = target.target.sessionManager.appendMessage({
				role: "user",
				content: `pending history ${index} ${"x".repeat(512)}`,
				timestamp: Date.now() + index,
			});
		}
		target.target.sessionManager.appendMessage({
			role: "user",
			content: "pending retained cold tail",
			timestamp: Date.now() + 100,
		});
		target.target.sessionManager.appendCompaction("pending summary", undefined, keptId, 10_000);
		await target.target.sessionManager.flush();

		const manager = await SessionManager.open(
			target.file,
			SessionManager.explicitDestination(path.dirname(target.file)),
			undefined,
			"copy-retain",
			"enabled",
		);
		const session = await createSdkSessionWithManager(manager, settings, { model: oldHead });
		sessions.push(session);
		expect(manager.getSessionMemoryStats().coldRetirementActive).toBe(true);
		expect(session.getConfiguredModelChainState("default")).toMatchObject({
			entries: oldChain,
			origin: "legacy_session",
		});

		await session.prompt("warm pending receipt validation");
		await session.waitForIdle();
		const scansAfterWarmTurn = manager.getObservabilityStatsForTests().modelProfileHistoryScanCount;
		expect(scansAfterWarmTurn).toBe(1);

		await session.prompt("second turn must reuse pending receipt validation");
		await session.waitForIdle();
		session.getDefaultFallbackRuntimeState();
		session.getDefaultFallbackRuntimeState();
		expect(manager.getObservabilityStatsForTests().modelProfileHistoryScanCount).toBe(scansAfterWarmTurn);
		expect(session.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(lastAssistantMessage(session)).toMatchObject({ stopReason: "stop" });
	});

	it("does not revive a cleared profile identity on SDK cold open or switch", async () => {
		const oldHead = model("old-head");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead)];
		const newChain = [selector(newHead), selector(newFallback)];

		const coldSettings = recoverySettings();
		const coldTarget = await createInterruptedTarget({
			settings: coldSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
			oldOrigin: "profile-activation",
			oldIdentity: "codex-medium",
			profileName: "codex-medium",
		});
		const cold = await createSdkColdSession(coldTarget.file, coldSettings);
		sessions.push(cold);
		expect(cold.getActiveModelProfile()).toBeUndefined();
		expect(cold.getConfiguredModelChainState("default")).toMatchObject({
			entries: newChain,
			origin: "modelRoles",
			explicitHead: true,
		});
		expect(cold.getConfiguredModelChainState("default")?.identity).toBeUndefined();

		const switchSettings = recoverySettings();
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
			oldOrigin: "profile-activation",
			oldIdentity: "codex-medium",
			profileName: "codex-medium",
		});
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		expect(await switching.switchSession(switchTarget.file)).toBe(true);
		expect(switching.getActiveModelProfile()).toBeUndefined();
		expect(switching.getConfiguredModelChainState("default")).toMatchObject({
			entries: newChain,
			origin: "modelRoles",
			explicitHead: true,
		});
		expect(switching.getConfiguredModelChainState("default")?.identity).toBeUndefined();
	});

	it("releases a registered profile identity when interrupted materialization keeps the same selector", async () => {
		const oldHead = model("old-head");
		const chain = [selector(oldHead)];
		expect(modelRegistry.getModelProfiles().has("codex-medium")).toBe(true);

		const coldSettings = recoverySettings();
		const coldTarget = await createInterruptedTarget({
			settings: coldSettings,
			oldModel: oldHead,
			oldChain: chain,
			newChain: chain,
			oldOrigin: "profile-activation",
			oldIdentity: "codex-medium",
			profileName: "codex-medium",
		});
		const cold = await createSdkColdSession(coldTarget.file, coldSettings);
		sessions.push(cold);
		expect(cold.getActiveModelProfile()).toBeUndefined();
		expect(cold.getConfiguredModelChainState("default")).toMatchObject({
			entries: chain,
			origin: "modelRoles",
			explicitHead: true,
		});
		expect(cold.getConfiguredModelChainState("default")?.identity).toBeUndefined();

		const switchSettings = recoverySettings();
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: oldHead,
			oldChain: chain,
			newChain: chain,
			oldOrigin: "profile-activation",
			oldIdentity: "codex-medium",
			profileName: "codex-medium",
		});
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		expect(await switching.switchSession(switchTarget.file)).toBe(true);
		expect(switching.getActiveModelProfile()).toBeUndefined();
		expect(switching.getConfiguredModelChainState("default")).toMatchObject({
			entries: chain,
			origin: "modelRoles",
			explicitHead: true,
		});
		expect(switching.getConfiguredModelChainState("default")?.identity).toBeUndefined();
	});

	it("leaves the transcript unchanged when useCurrentDefault selects another provider for an unresolved chain", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const missingChain = ["missing-provider/missing-head", "missing-provider/missing-fallback"];
		await authStorage.set("anthropic", [
			{
				type: "oauth",
				access: "token-test-primary",
				refresh: "refresh-test-primary",
				expires: Date.now() + 60 * 60_000,
				email: "primary@example.test",
			},
		]);
		const preferredRow = authStorage.exportSnapshot().credentials.find(entry => entry.provider === "anthropic");
		if (!preferredRow) throw new Error("Expected an anthropic credential row");

		const settings = recoverySettings({ "session.resumeModelBehavior": "useCurrentDefault" });
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain: missingChain,
		});
		const before = await Bun.file(target.file).text();
		const manager = await SessionManager.open(target.file);
		const cold = await createSdkSessionWithManager(manager, settings, {
			preferredCredentialSelector: {
				selector: { kind: "id", value: String(preferredRow.id) },
				raw: `id:${preferredRow.id}`,
			},
		});
		sessions.push(cold);
		expect(cold.model?.provider).toBe("anthropic");
		expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(await Bun.file(target.file).text()).toBe(before);
	});

	it("leaves the transcript unchanged when useCurrentDefault selects a managed-rejected Cursor head and the fallback is unregistered", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const cursorSelector = "cursor/composer-2.5";
		const newChain = [cursorSelector, "missing-provider/missing-fallback"];
		authStorage.setRuntimeApiKey("cursor", "test-key");

		const settings = recoverySettings({ "session.resumeModelBehavior": "useCurrentDefault" });
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const before = await Bun.file(target.file).text();
		const manager = await SessionManager.open(target.file);
		const cold = await createSdkSessionWithManager(manager, settings);
		sessions.push(cold);
		expect(cold.model?.provider).toBe("cursor");
		expect(cold.model?.id).toBe("composer-2.5");
		expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(await Bun.file(target.file).text()).toBe(before);
	});

	it("skips a managed-rejected Cursor head and installs the actual activeIndex and skips when the fallback succeeds", async () => {
		const oldHead = model("old-head");
		const newHead = model("new-head");
		const oldChain = [selector(oldHead)];
		const cursorSelector = "cursor/composer-2.5";
		const newChain = [cursorSelector, selector(newHead)];
		authStorage.setRuntimeApiKey("cursor", "test-key");

		const settings = recoverySettings({ "session.resumeModelBehavior": "useCurrentDefault" });
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const before = await Bun.file(target.file).text();
		const manager = await SessionManager.openReadOnlySnapshot(target.file);
		try {
			const cold = await createSdkSessionWithManager(manager, settings);
			sessions.push(cold);
			expect(cold.model?.id).toBe(newHead.id);
			expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
			const runtimeState = cold.getDefaultFallbackRuntimeState();
			expect(runtimeState.chain.entries).toEqual(newChain);
			expect(runtimeState.controller.activeIndex).toBe(1);
			expect(runtimeState.controller.skips).toEqual([
				{
					selector: cursorSelector,
					reason: `Cursor model ${cursorSelector} requires provider-side tool execution and cannot be used in a retryable fallback chain`,
				},
			]);
			expect(await Bun.file(target.file).text()).toBe(before);
		} finally {
			await manager.close();
		}
	});

	it("leaves the transcript and chain unchanged when useCurrentDefault resolves an image-only head with an unregistered fallback", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const imageOnly = registeredModel("openai", "gpt-image-2.6-flare");
		const imageOnlySelector = selector(imageOnly);
		const newChain = [imageOnlySelector, "missing-provider/missing-fallback"];
		authStorage.setRuntimeApiKey("openai", "test-key");

		const settings = recoverySettings({ "session.resumeModelBehavior": "useCurrentDefault" });
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const before = await Bun.file(target.file).text();
		const manager = await SessionManager.open(target.file);
		const cold = await createSdkSessionWithManager(manager, settings);
		sessions.push(cold);
		expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(cold.getDefaultFallbackRuntimeState().chain.entries).toEqual(oldChain);
		expect(await Bun.file(target.file).text()).toBe(before);
	});

	it("does not select a singleton image-only default during receipt recovery cold open or first request", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const imageOnly = registeredModel("openai", "gpt-image-2.6-flare");
		const imageOnlySelector = selector(imageOnly);
		authStorage.setRuntimeApiKey("openai", "test-key");

		for (const resumeModelBehavior of [undefined, "useCurrentDefault"] as const) {
			const settings = recoverySettings(
				resumeModelBehavior ? { "session.resumeModelBehavior": resumeModelBehavior } : {},
			);
			const target = await createInterruptedTarget({
				settings,
				oldModel: oldHead,
				oldChain,
				newChain: [imageOnlySelector],
			});
			const before = await Bun.file(target.file).text();
			const cold = await createSdkColdSession(target.file, settings);
			sessions.push(cold);
			expect(cold.model).toBeUndefined();
			expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
			expect(cold.getDefaultFallbackRuntimeState().chain.entries).toEqual(oldChain);
			expect(await Bun.file(target.file).text()).toBe(before);

			requestedModels = [];
			await expect(cold.prompt("first request after singleton image-only recovery")).rejects.toThrow();
			await cold.waitForIdle();
			expect(requestedModels).toEqual([]);
			expect(cold.model).toBeUndefined();
			expect(await Bun.file(target.file).text()).toBe(before);
		}
	});

	it("skips an image-only head and installs the actual activeIndex and image_only_model skip when a chat fallback succeeds", async () => {
		const oldHead = model("old-head");
		const newHead = model("new-head");
		const oldChain = [selector(oldHead)];
		const imageOnly = registeredModel("openai", "gpt-image-2.6-flare");
		const imageOnlySelector = selector(imageOnly);
		const newChain = [imageOnlySelector, selector(newHead)];
		authStorage.setRuntimeApiKey("openai", "test-key");

		const settings = recoverySettings({ "session.resumeModelBehavior": "useCurrentDefault" });
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const before = await Bun.file(target.file).text();
		const manager = await SessionManager.openReadOnlySnapshot(target.file);
		try {
			const cold = await createSdkSessionWithManager(manager, settings);
			sessions.push(cold);
			expect(cold.model?.id).toBe(newHead.id);
			expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
			const runtimeState = cold.getDefaultFallbackRuntimeState();
			expect(runtimeState.chain.entries).toEqual(newChain);
			expect(runtimeState.controller.activeIndex).toBe(1);
			expect(runtimeState.controller.skips).toEqual([
				{
					selector: imageOnlySelector,
					reason: "image_only_model",
				},
			]);
			expect(await Bun.file(target.file).text()).toBe(before);
		} finally {
			await manager.close();
		}

		const requestSettings = recoverySettings({ "session.resumeModelBehavior": "useCurrentDefault" });
		const requestTarget = await createInterruptedTarget({
			settings: requestSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const requestSession = await createSdkColdSession(requestTarget.file, requestSettings);
		sessions.push(requestSession);
		expect(requestSession.model?.id).toBe(newHead.id);

		requestedModels = [];
		await requestSession.prompt("first chat request after skipping image-only head");
		await requestSession.waitForIdle();
		expect(requestedModels).toEqual([selector(newHead)]);
		expect(requestSession.model?.id).toBe(newHead.id);
		expect(lastAssistantMessage(requestSession)).toMatchObject({
			content: [{ type: "text", text: "recovered" }],
			stopReason: "stop",
		});
	});

	it("does not record an unresolved receipt chain from a scalar-only legacy transcript on the first request", async () => {
		const oldHead = model("old-head");
		const oldChain = [selector(oldHead)];
		const imageOnly = registeredModel("openai", "gpt-image-2.6-flare");
		const imageOnlySelector = selector(imageOnly);
		const newChain = [imageOnlySelector, "missing-provider/missing-fallback"];
		authStorage.setRuntimeApiKey("openai", "test-key");

		const settings = recoverySettings({ "session.resumeModelBehavior": "useCurrentDefault" });
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
			legacyScalarTranscript: true,
		});
		expect(target.target.getConfiguredModelChainState("default")).toMatchObject({
			entries: oldChain,
			origin: "legacy_session",
			explicitHead: true,
		});
		const before = await Bun.file(target.file).text();
		expect(before).not.toContain('"type":"configured_model_chain"');

		const cold = await createSdkColdSession(target.file, settings);
		sessions.push(cold);
		expect(cold.getConfiguredModelChainState("default")).toMatchObject({
			entries: oldChain,
			origin: "legacy_session",
			explicitHead: true,
		});
		expect(await Bun.file(target.file).text()).toBe(before);

		requestedModels = [];
		await expect(cold.prompt("first request after failed receipt recovery")).rejects.toThrow();
		await cold.waitForIdle();
		expect(requestedModels).toEqual([]);
		expect(cold.getConfiguredModelChainState("default")).toMatchObject({
			entries: oldChain,
			origin: "legacy_session",
			explicitHead: true,
		});
		expect(await Bun.file(target.file).text()).toBe(before);
	});

	it("skips an image-only head during keepSessionModel receipt recovery and runs the chat fallback", async () => {
		const oldHead = model("old-head");
		const newHead = model("new-head");
		const oldChain = [selector(oldHead)];
		const imageOnly = registeredModel("openai", "gpt-image-2.6-flare");
		const imageOnlySelector = selector(imageOnly);
		const newChain = [imageOnlySelector, selector(newHead)];
		authStorage.setRuntimeApiKey("openai", "test-key");

		const settings = recoverySettings();
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const cold = await createSdkColdSession(target.file, settings);
		sessions.push(cold);
		expect(cold.model?.id).toBe(newHead.id);
		expect(cold.getConfiguredModelChain("default")).toEqual(newChain);

		requestedModels = [];
		await cold.prompt("first chat request after image-only skip");
		await cold.waitForIdle();
		expect(requestedModels).toEqual([selector(newHead)]);
		const runtimeState = cold.getDefaultFallbackRuntimeState();
		expect(runtimeState.controller.activeIndex).toBe(1);
		expect(runtimeState.controller.skips).toEqual([
			{
				selector: imageOnlySelector,
				reason: "image_only_model",
			},
		]);
		expect(lastAssistantMessage(cold)).toMatchObject({
			content: [{ type: "text", text: "recovered" }],
			stopReason: "stop",
		});
	});

	it("keeps the enabledModels allow-list during keepSessionModel receipt recovery", async () => {
		const oldHead = model("old-head");
		const newHead = model("new-head");
		const oldChain = [selector(oldHead)];
		const newChain = [selector(newHead)];
		const settings = recoverySettings({ enabledModels: [selector(oldHead)] });
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const before = await Bun.file(target.file).text();
		const cold = await createSdkColdSession(target.file, settings);
		sessions.push(cold);
		expect(cold.model?.id).not.toBe(newHead.id);
		expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(await Bun.file(target.file).text()).toBe(before);
	});

	it("keeps the enabledModels allow-list on useCurrentDefault recovery and the first request", async () => {
		const oldHead = model("old-head");
		const newHead = model("new-head");
		const oldChain = [selector(oldHead)];
		const newChain = [selector(newHead)];

		const settings = recoverySettings({
			"session.resumeModelBehavior": "useCurrentDefault",
			enabledModels: [selector(oldHead)],
		});
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const before = await Bun.file(target.file).text();
		const manager = await SessionManager.open(target.file);
		const cold = await createSdkSessionWithManager(manager, settings);
		sessions.push(cold);
		expect(cold.model).toBeUndefined();
		expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(cold.getDefaultFallbackRuntimeState().chain.entries).toEqual(oldChain);
		expect(await Bun.file(target.file).text()).toBe(before);

		requestedModels = [];
		await expect(cold.prompt("first request with disallowed chain")).rejects.toThrow();
		await cold.waitForIdle();
		expect(requestedModels).toEqual([]);
		expect(cold.model).toBeUndefined();

		const switchSettings = recoverySettings({
			"session.resumeModelBehavior": "useCurrentDefault",
			enabledModels: [selector(oldHead)],
		});
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const switchBefore = await Bun.file(switchTarget.file).text();
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		expect(await switching.switchSession(switchTarget.file)).toBe(false);
		expect(switching.model?.id).toBe(oldHead.id);
		expect(await Bun.file(switchTarget.file).text()).toBe(switchBefore);
	});

	it("skips an enabledModels-disallowed authenticated head and runs the allowed fallback on the first request", async () => {
		const allowedHead = model("old-head");
		const disallowedHead = model("new-head");
		const oldChain = [selector(allowedHead)];
		const newChain = [selector(disallowedHead), selector(allowedHead)];
		const settings = recoverySettings({
			"session.resumeModelBehavior": "useCurrentDefault",
			enabledModels: [selector(allowedHead)],
		});
		const target = await createInterruptedTarget({
			settings,
			oldModel: allowedHead,
			oldChain,
			newChain,
		});
		const cold = await createSdkColdSession(target.file, settings);
		sessions.push(cold);
		expect(cold.model?.id).toBe(allowedHead.id);

		requestedModels = [];
		await cold.prompt("first allowed fallback request");
		await cold.waitForIdle();
		expect(requestedModels).toEqual([selector(allowedHead)]);
		expect(cold.model?.id).toBe(allowedHead.id);
		const runtimeState = cold.getDefaultFallbackRuntimeState();
		expect(runtimeState.chain.entries).toEqual(newChain);
		expect(runtimeState.controller.activeIndex).toBe(1);
		expect(runtimeState.controller.skips).toEqual([
			{
				selector: selector(disallowedHead),
				reason: "unknown_model",
			},
		]);
		expect(lastAssistantMessage(cold)).toMatchObject({
			content: [{ type: "text", text: "recovered" }],
			stopReason: "stop",
		});
	});

	it("keeps read-only runtime recovery equal to the persisted chain without writing", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];

		const settings = recoverySettings();
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
			oldOrigin: "profile-activation",
			oldIdentity: "codex-medium",
			profileName: "codex-medium",
		});
		const before = await Bun.file(target.file).text();
		const manager = await SessionManager.openReadOnlySnapshot(target.file);
		try {
			const cold = await createSdkSessionWithManager(manager, settings);
			sessions.push(cold);
			expect(cold.model?.id).toBe(newHead.id);
			expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
			expect(cold.getDefaultFallbackRuntimeState().chain.entries).toEqual(newChain);
			expect(cold.getActiveModelProfile()).toBeUndefined();
			expect(await Bun.file(target.file).text()).toBe(before);
		} finally {
			await manager.close();
		}

		const switchSettings = recoverySettings();
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: oldHead,
			oldChain,
			newChain,
			oldOrigin: "profile-activation",
			oldIdentity: "codex-medium",
			profileName: "codex-medium",
		});
		const switchBefore = await Bun.file(switchTarget.file).text();
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		vi.spyOn(switching.sessionManager, "isReadOnlySnapshot").mockReturnValue(true);
		const setConfiguredChain = vi.spyOn(switching, "setConfiguredModelChain");
		expect(await switching.switchSession(switchTarget.file)).toBe(true);
		expect(switching.model?.id).toBe(newHead.id);
		expect(switching.getActiveModelProfile()).toBeUndefined();
		expect(switching.getDefaultFallbackRuntimeState().chain.entries).toEqual(newChain);
		expect(setConfiguredChain).not.toHaveBeenCalled();
		expect(await Bun.file(switchTarget.file).text()).toBe(switchBefore);
	});

	it("leaves the target transcript unchanged when recovered model resolution fails", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const missingChain = ["missing-provider/missing-head", "missing-provider/missing-fallback"];

		const switchSettings = recoverySettings();
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: oldHead,
			oldChain,
			newChain: missingChain,
		});
		const switchBefore = await Bun.file(switchTarget.file).text();
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		expect(await switching.switchSession(switchTarget.file)).toBe(false);
		expect(switching.model?.id).toBe(oldHead.id);
		expect(await Bun.file(switchTarget.file).text()).toBe(switchBefore);

		const coldSettings = recoverySettings();
		const coldTarget = await createInterruptedTarget({
			settings: coldSettings,
			oldModel: oldHead,
			oldChain,
			newChain: missingChain,
		});
		const coldBefore = await Bun.file(coldTarget.file).text();
		try {
			const cold = await createSdkColdSession(coldTarget.file, coldSettings);
			sessions.push(cold);
		} catch {
			// A closed startup failure and a session with no resolved model both leave
			// the transcript untouched.
		}
		expect(await Bun.file(coldTarget.file).text()).toBe(coldBefore);
	});

	for (const externalWrite of [false, true]) {
		it(`checks the durable receipt before SDK publication (external write: ${externalWrite})`, async () => {
			const cwd = tempDir.path();
			const agentDir = path.join(cwd, "profile");
			const settings = await Settings.loadForScope({ cwd, agentDir });
			try {
				const oldHead = model("old-head");
				const oldChain = [selector(oldHead)];
				const newChain = [selector(model("new-head"))];
				const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
				const cached = structuredClone(settings.getGlobal("modelProfile.roleWrites"));
				const targetBefore = await Bun.file(target.file).text();
				let wrote = false;
				const creating = createSdkSessionWithManager(await SessionManager.open(target.file), settings, {
					extensions: [
						async () => {
							if (!externalWrite || wrote) return;
							const writer = Bun.spawn(
								[
									process.execPath,
									"--no-env-file",
									"-e",
									`
							import { Settings } from "./src/config/settings.ts";
							const [cwd, agentDir, selector] = process.argv.slice(1);
							const profile = await Settings.loadForScope({cwd,agentDir});
							try { await profile.setGlobalModelRoleAndFlush("default", selector); }
							finally { await profile.close(); }
						`,
									cwd,
									agentDir,
									newChain[0]!,
								],
								{ cwd: path.resolve(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe" },
							);
							const [exit, err] = await Promise.all([writer.exited, writer.stderr.text()]);
							if (exit !== 0) throw new Error(err);
							wrote = true;
						},
					],
				});
				if (externalWrite) {
					await expect(creating).rejects.toThrow("invalidated by a newer durable default write");
					expect(await Bun.file(target.file).text()).toBe(targetBefore);
				} else {
					const cold = await creating;
					sessions.push(cold);
					expect(cold.getConfiguredModelChain("default")).toEqual(newChain);
				}
				expect(wrote).toBe(externalWrite);
				expect(settings.getGlobal("modelProfile.roleWrites")).toEqual(cached);
			} finally {
				await settings.close();
			}
		});
	}

	it("holds both durable settings writer locks while appending a recovered default chain", async () => {
		const cwd = tempDir.path();
		const projectPath = path.join(cwd, ".gjc", "config.yml");
		await Bun.write(projectPath, "{}\n");
		const projectLockPath = durableConfigLockPath(projectPath);
		const agentDir = path.join(cwd, "profile");
		const settings = await Settings.loadForScope({ cwd, agentDir });
		try {
			const oldHead = model("old-head");
			const oldChain = [selector(oldHead)];
			const newChain = [selector(model("new-head")), selector(model("new-fallback"))];
			const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
			const configPath = settings.getGlobalConfigPath();
			if (!configPath) throw new Error("Expected a durable settings config path");
			let canonicalConfigPath = path.resolve(configPath);
			try {
				canonicalConfigPath = fs.realpathSync(canonicalConfigPath);
			} catch {
				// An absent config keeps the normalized lock path used by the writer.
			}
			const lockPath = `${canonicalConfigPath}.lock`;
			expect(fs.existsSync(lockPath)).toBe(false);

			const validationLockStates: boolean[] = [];
			const originalMaterializationKey = SessionManager.prototype.getModelProfileMaterializationKey;
			const validationSpy = vi
				.spyOn(SessionManager.prototype, "getModelProfileMaterializationKey")
				.mockImplementation(function (this: SessionManager, branch, visitPriorKey) {
					validationLockStates.push(fs.existsSync(lockPath));
					return originalMaterializationKey.call(this, branch, visitPriorKey);
				});
			const appendLockStates: boolean[] = [];
			const originalAppend = SessionManager.prototype.appendConfiguredModelChain;
			const appendSpy = vi
				.spyOn(SessionManager.prototype, "appendConfiguredModelChain")
				.mockImplementation(function (this: SessionManager, chain: ConfiguredModelChain) {
					if (
						chain.role === "default" &&
						chain.entries.length === newChain.length &&
						chain.entries.every((entry, index) => entry === newChain[index])
					) {
						appendLockStates.push(fs.existsSync(lockPath) && fs.existsSync(projectLockPath));
					}
					return originalAppend.call(this, chain);
				});
			try {
				const cold = await createSdkColdSession(target.file, settings);
				sessions.push(cold);
				expect(cold.getConfiguredModelChain("default")).toEqual(newChain);
			} finally {
				appendSpy.mockRestore();
				validationSpy.mockRestore();
			}
			expect(validationLockStates.some(Boolean)).toBe(true);
			expect(appendLockStates.length).toBeGreaterThan(0);
			expect(appendLockStates.every(Boolean)).toBe(true);
			expect(fs.existsSync(lockPath)).toBe(false);
			expect(fs.existsSync(projectLockPath)).toBe(false);
		} finally {
			await settings.close();
		}
	});

	for (const failure of ["corrupt-config", "lock-acquire"] as const) {
		for (const surface of ["startup", "switch"] as const) {
			for (const chainStyle of ["single", "multi"] as const) {
				it(`fails closed without publishing a provisional model when evidence acquisition fails (${failure}, ${surface}, ${chainStyle})`, async () => {
					const oldHead = model("old-head");
					const oldFallback = model("old-fallback");
					const newHead = model("new-head");
					const newFallback = model("new-fallback");
					const oldChain =
						chainStyle === "single" ? [selector(oldHead)] : [selector(oldHead), selector(oldFallback)];
					const newChain =
						chainStyle === "single" ? [selector(newHead)] : [selector(newHead), selector(newFallback)];
					const { settings, configPath } = await loadDurableRecoverySettings();
					let originalConfig: string | undefined;
					try {
						const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
						const lockPath = durableConfigLockPath(configPath);
						originalConfig = await Bun.file(configPath).text();
						const targetBefore = await Bun.file(target.file).text();
						let armed = false;
						const armEvidenceFailure = async (): Promise<void> => {
							if (failure === "corrupt-config") {
								await Bun.write(configPath, "modelRoles: [broken\n");
								return;
							}
							FileLockTestHooks.afterParentMkdir = async candidate => {
								if (candidate === lockPath)
									throw new Error("simulated materialization evidence lock acquisition failure");
							};
						};
						let opened: AgentSession | undefined;
						try {
							if (surface === "startup") {
								const manager = await SessionManager.open(target.file);
								await expect(
									createSdkSessionWithManager(manager, settings, {
										extensions: [
											async () => {
												if (armed) return;
												armed = true;
												await armEvidenceFailure();
											},
										],
									}),
								).rejects.toThrow("could not be validated");
							} else {
								const switching = await openRecoverySwitchSession(settings, oldHead);
								switching.setConfiguredModelChain("default", oldChain, "modelRoles");
								opened = switching;
								const originalGetApiKey = modelRegistry.getApiKey.bind(modelRegistry);
								const getApiKeySpy = vi
									.spyOn(modelRegistry, "getApiKey")
									.mockImplementation(async (candidate, sessionId, options) => {
										const key = await originalGetApiKey(candidate, sessionId, options);
										if (!armed) {
											armed = true;
											await armEvidenceFailure();
										}
										return key;
									});
								try {
									await expect(switching.switchSession(target.file)).rejects.toThrow("could not be validated");
								} finally {
									getApiKeySpy.mockRestore();
								}
							}
						} finally {
							FileLockTestHooks.afterParentMkdir = undefined;
						}
						expect(armed).toBe(true);
						expect(await Bun.file(target.file).text()).toBe(targetBefore);
						if (opened) {
							expect(opened.model?.id).toBe(oldHead.id);
							expect(opened.getConfiguredModelChain("default")).toEqual(oldChain);
							expect(requestedModels).toEqual([]);
							if (originalConfig !== undefined) await Bun.write(configPath, originalConfig);
							requestedModels = [];
							await opened.prompt("usable after failed recovery evidence");
							await opened.waitForIdle();
							expect(requestedModels).toEqual([selector(oldHead)]);
							expect(lastAssistantMessage(opened).stopReason).toBe("stop");
						} else {
							expect(requestedModels).toEqual([]);
						}
					} finally {
						if (originalConfig !== undefined) await Bun.write(configPath, originalConfig);
						await settings.close();
					}
				});
			}
		}
	}

	for (const surface of ["startup", "switch"] as const) {
		it(`keeps the recovered chain recorded when evidence lock release fails after append (${surface})`, async () => {
			const oldHead = model("old-head");
			const oldFallback = model("old-fallback");
			const newHead = model("new-head");
			const newFallback = model("new-fallback");
			const oldChain = [selector(oldHead), selector(oldFallback)];
			const newChain = [selector(newHead), selector(newFallback)];
			const { settings, configPath } = await loadDurableRecoverySettings();
			try {
				const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
				const lockPath = durableConfigLockPath(configPath);
				const targetBefore = await Bun.file(target.file).text();
				let armed = false;
				let releaseFailures = 0;
				const armReleaseFailure = (): void => {
					FileLockTestHooks.afterLockDirectoryRetired = async candidate => {
						if (candidate !== lockPath) return;
						releaseFailures++;
						throw new Error("simulated materialization evidence lock release failure");
					};
				};
				let opened: AgentSession;
				try {
					if (surface === "startup") {
						const manager = await SessionManager.open(target.file);
						opened = await createSdkSessionWithManager(manager, settings, {
							extensions: [
								() => {
									if (armed) return;
									armed = true;
									armReleaseFailure();
								},
							],
						});
						sessions.push(opened);
					} else {
						opened = await openRecoverySwitchSession(settings, oldHead);
						const originalGetApiKey = modelRegistry.getApiKey.bind(modelRegistry);
						const getApiKeySpy = vi
							.spyOn(modelRegistry, "getApiKey")
							.mockImplementation(async (candidate, sessionId, options) => {
								const key = await originalGetApiKey(candidate, sessionId, options);
								if (!armed) {
									armed = true;
									armReleaseFailure();
								}
								return key;
							});
						try {
							expect(await opened.switchSession(target.file)).toBe(true);
						} finally {
							getApiKeySpy.mockRestore();
						}
					}
				} finally {
					FileLockTestHooks.afterLockDirectoryRetired = undefined;
				}
				expect(armed).toBe(true);
				expect(releaseFailures).toBe(1);
				expect(opened.model?.id).toBe(newHead.id);
				expect(opened.getConfiguredModelChain("default")).toEqual(newChain);
				expect(await Bun.file(target.file).text()).not.toBe(targetBefore);
				await expectPersistedDefaultChain(target.file, newChain);
				await settleConfigLock(configPath);
				requestedModels = [];
				await opened.prompt("usable after evidence lock release failure");
				await opened.waitForIdle();
				expect(lastAssistantMessage(opened).stopReason).toBe("stop");
			} finally {
				FileLockTestHooks.afterLockDirectoryRetired = undefined;
				await settings.close();
			}
		});
	}

	it("fails startup instead of using a stale receipt-recovered model when a newer default is written during SDK startup", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];
		const settings = recoverySettings();
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const targetBefore = await Bun.file(target.file).text();
		let raced = false;
		const manager = await SessionManager.open(target.file);
		await expect(
			createSdkSessionWithManager(manager, settings, {
				extensions: [
					async () => {
						if (raced) return;
						raced = true;
						await settings.setGlobalModelRoleAndFlush("default", selector(oldHead));
					},
				],
			}),
		).rejects.toThrow("invalidated by a newer durable default write");
		expect(raced).toBe(true);
		expect(await Bun.file(target.file).text()).toBe(targetBefore);
	});

	it("releases the agent registry entry and owned settings when startup recovery fails closed", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];
		const setupSettings = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
		let target: { file: string; sessionId: string; target: AgentSession };
		try {
			target = await createInterruptedTarget({ settings: setupSettings, oldModel: oldHead, oldChain, newChain });
		} finally {
			await setupSettings.close();
		}
		const liveSession = await createSdkSessionWithManager(
			SessionManager.create(tempDir.path(), tempDir.path()),
			recoverySettings(),
		);
		sessions.push(liveSession);
		const liveAsyncJobManager = AsyncJobManager.instance();
		expect(liveAsyncJobManager).toBeDefined();
		const targetBefore = await Bun.file(target.file).text();
		const agentRegistry = new AgentRegistry();
		const agentId = `cleanup-recovery-${crypto.randomUUID()}`;
		const loadedScopeSettings: Settings[] = [];
		const originalLoadForScope = Settings.loadForScope.bind(Settings);
		vi.spyOn(Settings, "loadForScope").mockImplementation(async options => {
			const loaded = await originalLoadForScope(options);
			if (
				path.resolve(options.cwd) === path.resolve(tempDir.path()) &&
				path.resolve(options.agentDir ?? "") === path.resolve(tempDir.path())
			) {
				loadedScopeSettings.push(loaded);
			}
			return loaded;
		});
		const manager = await SessionManager.open(target.file);
		let raced = false;
		await expect(
			createSdkSessionWithManager(manager, undefined, {
				agentRegistry,
				agentId,
				extensions: [
					async () => {
						if (raced) return;
						raced = true;
						const writer = await Settings.loadForScope({ cwd: tempDir.path(), agentDir: tempDir.path() });
						try {
							await writer.setGlobalModelRoleAndFlush("default", selector(oldHead));
						} finally {
							await writer.close();
						}
					},
				],
			}),
		).rejects.toThrow("invalidated by a newer durable default write");
		expect(raced).toBe(true);
		expect(agentRegistry.get(agentId)).toBeUndefined();
		expect(loadedScopeSettings.length).toBeGreaterThan(0);
		expect(loadedScopeSettings[0]?.getStorage()).toBeNull();
		expect(AsyncJobManager.instance()).toBe(liveAsyncJobManager);
		expect(await Bun.file(target.file).text()).toBe(targetBefore);
	});

	for (const failStartup of [true, false]) {
		it(`preserves a same-ID replacement through ${failStartup ? "failed recovery" : "attachment and disposal"}`, async () => {
			const oldHead = model("old-head");
			const settings = recoverySettings();
			const target = await createInterruptedTarget({
				settings,
				oldModel: oldHead,
				oldChain: [selector(oldHead)],
				newChain: [selector(model("new-head"))],
			});
			const agentRegistry = new AgentRegistry();
			const agentId = `replacement-${crypto.randomUUID()}`;
			let replacement: AgentRef | undefined;
			const unsubscribe = agentRegistry.onChange(event => {
				if (event.type !== "registered" || event.ref.id !== agentId) return;
				unsubscribe();
				replacement = agentRegistry.register({ ...event.ref, displayName: "replacement" });
			});
			const startup = createSdkSessionWithManager(await SessionManager.open(target.file), settings, {
				agentRegistry,
				agentId,
				extensions: [
					async () => {
						if (failStartup) await settings.setGlobalModelRoleAndFlush("default", selector(oldHead));
					},
				],
			});
			if (failStartup) {
				await expect(startup).rejects.toThrow("invalidated by a newer durable default write");
			} else {
				const session = await startup;
				await session.dispose();
				await session.awaitDisposeCompletion();
			}
			expect(replacement).toBeDefined();
			expect(agentRegistry.get(agentId)).toBe(replacement);
			expect(replacement?.session).toBeNull();
		});
	}

	it("keeps a newer async job manager installed while a failed startup disposes", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];
		const settings = recoverySettings();
		const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
		const manager = await SessionManager.open(target.file);
		const newerManager = new AsyncJobManager({ onJobComplete: () => {} });
		let newerInstalled = false;
		const originalDispose = AgentSession.prototype.dispose;
		const disposeSpy = vi.spyOn(AgentSession.prototype, "dispose").mockImplementation(async function (
			this: AgentSession,
		) {
			try {
				await originalDispose.call(this);
			} finally {
				if (!newerInstalled) {
					newerInstalled = true;
					AsyncJobManager.setInstance(newerManager);
				}
			}
		});
		try {
			let raced = false;
			await expect(
				createSdkSessionWithManager(manager, settings, {
					extensions: [
						async () => {
							if (raced) return;
							raced = true;
							await settings.setGlobalModelRoleAndFlush("default", selector(oldHead));
						},
					],
				}),
			).rejects.toThrow("invalidated by a newer durable default write");
			expect(newerInstalled).toBe(true);
			expect(AsyncJobManager.instance()).toBe(newerManager);
		} finally {
			disposeSpy.mockRestore();
			AsyncJobManager.setInstance(undefined);
			await newerManager.dispose({ timeoutMs: 100 });
		}
	});

	for (const installNewer of [false, true] as const) {
		it(`idle release rollback after failed startup ${installNewer ? "preserves a newer owner" : "restores the predecessor"}`, async () => {
			const oldHead = model("old-head");
			const settings = recoverySettings();
			const target = await createInterruptedTarget({
				settings,
				oldModel: oldHead,
				oldChain: [selector(oldHead)],
				newChain: [selector(model("new-head"))],
			});
			const openOwner = async () => {
				const session = await createSdkSessionWithManager(
					SessionManager.create(tempDir.path(), tempDir.path()),
					recoverySettings(),
				);
				sessions.push(session);
				const owner = AsyncJobManager.instance();
				if (!owner) throw new Error("Missing startup manager");
				return owner;
			};
			const predecessor = await openOwner();
			const release = predecessor.beginIdleRelease();
			if (!release) throw new Error("Expected idle predecessor");
			let expected = predecessor;
			try {
				expect(predecessor.hasCapacity()).toBe(false);
				let failedOwner: AsyncJobManager | undefined;
				await expect(
					createSdkSessionWithManager(await SessionManager.open(target.file), settings, {
						extensions: [
							async () => {
								if (failedOwner) return;
								failedOwner = AsyncJobManager.instance();
								await settings.setGlobalModelRoleAndFlush("default", selector(oldHead));
							},
						],
					}),
				).rejects.toThrow("invalidated by a newer durable default write");
				expect(failedOwner).not.toBe(predecessor);
				expect(failedOwner?.isLive()).toBe(false);
				expect(AsyncJobManager.instance()).not.toBe(failedOwner);
				if (installNewer) {
					expected = await openOwner();
					expect(expected).not.toBe(predecessor);
				}
			} finally {
				release.rollback();
			}
			expect(predecessor.hasCapacity()).toBe(true);
			expect(AsyncJobManager.instance()).toBe(expected);
		});
	}

	it("does not restore a terminated previous async job manager after a failed startup", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];
		const settings = recoverySettings();
		const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
		const liveSession = await createSdkSessionWithManager(
			SessionManager.create(tempDir.path(), tempDir.path()),
			recoverySettings(),
		);
		const liveAsyncJobManager = AsyncJobManager.instance();
		expect(liveAsyncJobManager).toBeDefined();
		let liveDisposed = false;
		try {
			const manager = await SessionManager.open(target.file);
			let raced = false;
			await expect(
				createSdkSessionWithManager(manager, settings, {
					extensions: [
						async () => {
							if (raced) return;
							raced = true;
							await liveSession.dispose();
							liveDisposed = true;
							await settings.setGlobalModelRoleAndFlush("default", selector(oldHead));
						},
					],
				}),
			).rejects.toThrow("invalidated by a newer durable default write");
			expect(liveDisposed).toBe(true);
			expect(liveAsyncJobManager?.isLive()).toBe(false);
			expect(AsyncJobManager.instance()).toBeUndefined();
		} finally {
			if (!liveDisposed) await liveSession.dispose();
		}
	});

	it("restores the original live async job manager after sequential nested startup failures", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];
		const liveSession = await createSdkSessionWithManager(
			SessionManager.create(tempDir.path(), tempDir.path()),
			recoverySettings(),
		);
		sessions.push(liveSession);
		const liveAsyncJobManager = AsyncJobManager.instance();
		expect(liveAsyncJobManager).toBeDefined();

		const bSettings = recoverySettings();
		const bTarget = await createInterruptedTarget({ settings: bSettings, oldModel: oldHead, oldChain, newChain });
		const cSettings = recoverySettings();
		const cTarget = await createInterruptedTarget({ settings: cSettings, oldModel: oldHead, oldChain, newChain });
		const bReached = Promise.withResolvers<void>();
		const bRelease = Promise.withResolvers<void>();
		const cReached = Promise.withResolvers<void>();
		const cRelease = Promise.withResolvers<void>();
		let bRaced = false;
		let cRaced = false;
		let bPromise: Promise<AgentSession> | undefined;
		let cPromise: Promise<AgentSession> | undefined;
		try {
			bPromise = createSdkSessionWithManager(await SessionManager.open(bTarget.file), bSettings, {
				extensions: [
					async () => {
						if (bRaced) return;
						bRaced = true;
						bReached.resolve();
						await bRelease.promise;
						await bSettings.setGlobalModelRoleAndFlush("default", selector(oldHead));
					},
				],
			});
			await bReached.promise;
			const bAsyncJobManager = AsyncJobManager.instance();
			expect(bAsyncJobManager).not.toBe(liveAsyncJobManager);

			cPromise = createSdkSessionWithManager(await SessionManager.open(cTarget.file), cSettings, {
				extensions: [
					async () => {
						if (cRaced) return;
						cRaced = true;
						cReached.resolve();
						await cRelease.promise;
						await cSettings.setGlobalModelRoleAndFlush("default", selector(oldHead));
					},
				],
			});
			await cReached.promise;
			expect(AsyncJobManager.instance()).not.toBe(bAsyncJobManager);

			bRelease.resolve();
			await expect(bPromise).rejects.toThrow("invalidated by a newer durable default write");
			expect(bAsyncJobManager?.isLive()).toBe(false);
			cRelease.resolve();
			await expect(cPromise).rejects.toThrow("invalidated by a newer durable default write");
			expect(AsyncJobManager.instance()).toBe(liveAsyncJobManager);
		} finally {
			bRelease.resolve();
			cRelease.resolve();
			await Promise.allSettled([bPromise, cPromise]);
		}
	});

	it("rolls back switchSession instead of using a stale receipt-recovered model when a newer default is written", async () => {
		const oldHead = model("old-head");
		const oldFallback = model("old-fallback");
		const newHead = model("new-head");
		const newFallback = model("new-fallback");
		const oldChain = [selector(oldHead), selector(oldFallback)];
		const newChain = [selector(newHead), selector(newFallback)];
		const settings = recoverySettings();
		const target = await createInterruptedTarget({
			settings,
			oldModel: oldHead,
			oldChain,
			newChain,
		});
		const targetBefore = await Bun.file(target.file).text();
		const switching = await openRecoverySwitchSession(settings, oldHead);
		let raced = false;
		const originalGetApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		const getApiKeySpy = vi
			.spyOn(modelRegistry, "getApiKey")
			.mockImplementation(async (candidate, sessionId, options) => {
				const key = await originalGetApiKey(candidate, sessionId, options);
				if (!raced) {
					raced = true;
					await settings.setGlobalModelRoleAndFlush("default", selector(oldHead));
				}
				return key;
			});
		try {
			await expect(switching.switchSession(target.file)).rejects.toThrow(
				"invalidated by a newer durable default write",
			);
		} finally {
			getApiKeySpy.mockRestore();
		}
		expect(raced).toBe(true);
		expect(switching.model?.id).toBe(oldHead.id);
		expect(await Bun.file(target.file).text()).toBe(targetBefore);
	});

	it("fails closed when profile recovery candidate is excluded by enabledModels during startup and session switch", async () => {
		const oldHead = model("old-head");
		const profileHead = registeredModel("openai", "gpt-5.4");
		const allowedModel = registeredModel("openai", "gpt-5.5");
		const retired = retiredModel();
		const oldChain = [selector(retired)];
		const newChain = ["missing-provider/missing-head", "missing-provider/missing-fallback"];
		const profileName = "policy-enabled-profile";
		authStorage.setRuntimeApiKey("openai", "test-key");
		installRecoveryProfile(profileName, selector(profileHead), ["openai"]);

		const coldSettings = recoverySettings({ enabledModels: [selector(allowedModel)] });
		const coldTarget = await createInterruptedTarget({
			settings: coldSettings,
			oldModel: retired,
			oldChain,
			newChain,
			profileName,
		});
		coldSettings.override("modelProfile.default", profileName);
		const coldBefore = await Bun.file(coldTarget.file).text();
		const cold = await createSdkColdSession(coldTarget.file, coldSettings);
		sessions.push(cold);
		expect(cold.model?.id).not.toBe(profileHead.id);
		expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(await Bun.file(coldTarget.file).text()).toBe(coldBefore);

		const switchSettings = recoverySettings({ enabledModels: [selector(allowedModel)] });
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: retired,
			oldChain,
			newChain,
			profileName,
		});
		switchSettings.override("modelProfile.default", profileName);
		const switchBefore = await Bun.file(switchTarget.file).text();
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		expect(await switching.switchSession(switchTarget.file)).toBe(false);
		expect(switching.model?.id).toBe(oldHead.id);
		expect(await Bun.file(switchTarget.file).text()).toBe(switchBefore);
	});

	it("fails closed when the generic settings fallback resolves a model excluded by enabledModels", async () => {
		const retired = retiredModel();
		const excluded = registeredModel("openai", "gpt-5.4");
		const allowed = registeredModel("openai", "gpt-5.5");
		authStorage.setRuntimeApiKey("openai", "test-key");
		const settings = recoverySettings({ enabledModels: [selector(allowed)] });
		const target = await createInterruptedTarget({
			settings,
			oldModel: retired,
			oldChain: [selector(retired)],
			newChain: [selector(excluded)],
		});

		const cold = await createSdkColdSession(target.file, settings);
		sessions.push(cold);

		// The committed default is outside the enabled set; receipt recovery rejects it and
		// the unfiltered settings fallback must not install it as the first chat model.
		expect(cold.model?.id).not.toBe(excluded.id);
	});

	it("fails closed when late profile recovery resolves an image-only chat candidate", async () => {
		const retired = retiredModel();
		const oldChain = [selector(retired)];
		const newChain = ["missing-provider/missing-head"];
		const profileName = "policy-image-late";
		const imageOnly = registeredModel("openai", "gpt-image-2.6-flare");
		installRecoveryProfile(profileName, selector(imageOnly), ["openai"]);

		const settings = recoverySettings();
		const target = await createInterruptedTarget({
			settings,
			oldModel: retired,
			oldChain,
			newChain,
			profileName,
		});
		settings.override("modelProfile.default", profileName);
		let extensionRan = false;
		const manager = await SessionManager.open(target.file);
		const cold = await createSdkSessionWithManager(manager, settings, {
			extensions: [
				async () => {
					extensionRan = true;
					authStorage.setRuntimeApiKey("openai", "test-key");
				},
			],
		});
		sessions.push(cold);
		expect(extensionRan).toBe(true);
		expect(cold.model?.id).not.toBe(imageOnly.id);
	});

	it("filters image-only profile recovery heads and runs the chat fallback", async () => {
		const retired = retiredModel();
		const chatHead = registeredModel("openai", "gpt-5.4");
		const oldChain = [selector(retired)];
		const newChain = ["missing-provider/missing-head"];
		const profileName = "policy-image-chain";
		const imageOnly = registeredModel("openai", "gpt-image-2.6-flare");
		const imageOnlySelector = selector(imageOnly);
		const chatHeadSelector = selector(chatHead);
		authStorage.setRuntimeApiKey("openai", "test-key");
		installRecoveryProfile(profileName, [imageOnlySelector, chatHeadSelector], ["openai"]);

		const settings = recoverySettings();
		const target = await createInterruptedTarget({
			settings,
			oldModel: retired,
			oldChain,
			newChain,
			profileName,
		});
		settings.override("modelProfile.default", profileName);
		const cold = await createSdkColdSession(target.file, settings);
		sessions.push(cold);
		expect(cold.model?.id).toBe(chatHead.id);
		const runtimeState = cold.getDefaultFallbackRuntimeState();
		expect(runtimeState.chain.entries).toEqual([imageOnlySelector, chatHeadSelector]);
		expect(runtimeState.controller.activeIndex).toBe(1);
		expect(runtimeState.controller.skips).toEqual([{ selector: imageOnlySelector, reason: "image_only_model" }]);
	});

	it("filters enabledModels-disallowed profile recovery heads and runs the allowed fallback", async () => {
		const retired = retiredModel();
		const disallowedHead = registeredModel("openai", "gpt-5.4");
		const allowedHead = registeredModel("openai", "gpt-5.5");
		const oldChain = [selector(retired)];
		const newChain = ["missing-provider/missing-head"];
		const profileName = "policy-enabled-chain";
		const disallowedHeadSelector = selector(disallowedHead);
		const allowedHeadSelector = selector(allowedHead);
		authStorage.setRuntimeApiKey("openai", "test-key");
		installRecoveryProfile(profileName, [disallowedHeadSelector, allowedHeadSelector], ["openai"]);

		const settings = recoverySettings({ enabledModels: [allowedHeadSelector] });
		const target = await createInterruptedTarget({
			settings,
			oldModel: retired,
			oldChain,
			newChain,
			profileName,
		});
		settings.override("modelProfile.default", profileName);
		const cold = await createSdkColdSession(target.file, settings);
		sessions.push(cold);
		expect(cold.model?.id).toBe(allowedHead.id);
		const runtimeState = cold.getDefaultFallbackRuntimeState();
		expect(runtimeState.chain.entries).toEqual([disallowedHeadSelector, allowedHeadSelector]);
		expect(runtimeState.controller.activeIndex).toBe(1);
		expect(runtimeState.controller.skips).toEqual([{ selector: disallowedHeadSelector, reason: "unknown_model" }]);
	});

	it("blocks ambiguous enabledModels profile recovery outside the usage-ordered allow-list during startup and session switch", async () => {
		const oldHead = model("old-head");
		const excludedHead = registeredModel("openai", "gpt-6-sol");
		const preferredModel = registeredModel("openai", "gpt-6.1-sol");
		const retired = retiredModel();
		const oldChain = [selector(retired)];
		const newChain = ["missing-provider/missing-head"];
		const profileName = "policy-ambiguous-profile";
		const preferredSelector = selector(preferredModel);
		authStorage.setRuntimeApiKey("openai", "test-key");
		installRecoveryProfile(profileName, selector(excludedHead), ["openai"]);

		const coldSettings = recoverySettings({ enabledModels: ["sol"] });
		const coldTarget = await createInterruptedTarget({
			settings: coldSettings,
			oldModel: retired,
			oldChain,
			newChain,
			profileName,
		});
		coldSettings.override("modelProfile.default", profileName);
		vi.spyOn(coldSettings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => [preferredSelector],
			recordModelUsage: () => {},
		} as unknown as NonNullable<ReturnType<Settings["getStorage"]>>);
		const coldBefore = await Bun.file(coldTarget.file).text();
		const cold = await createSdkColdSession(coldTarget.file, coldSettings);
		sessions.push(cold);
		expect(cold.model?.id).not.toBe(excludedHead.id);
		expect(cold.getConfiguredModelChain("default")).toEqual(oldChain);
		expect(await Bun.file(coldTarget.file).text()).toBe(coldBefore);

		const switchSettings = recoverySettings({ enabledModels: ["sol"] });
		const switchTarget = await createInterruptedTarget({
			settings: switchSettings,
			oldModel: retired,
			oldChain,
			newChain,
			profileName,
		});
		switchSettings.override("modelProfile.default", profileName);
		vi.spyOn(switchSettings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => [preferredSelector],
			recordModelUsage: () => {},
		} as unknown as NonNullable<ReturnType<Settings["getStorage"]>>);
		const switchBefore = await Bun.file(switchTarget.file).text();
		const switching = await openRecoverySwitchSession(switchSettings, oldHead);
		expect(await switching.switchSession(switchTarget.file)).toBe(false);
		expect(switching.model?.id).toBe(oldHead.id);
		expect(await Bun.file(switchTarget.file).text()).toBe(switchBefore);
	});

	it("blocks ambiguous enabledModels late profile recovery outside the usage-ordered allow-list", async () => {
		const excludedHead = registeredModel("openai", "gpt-6-sol");
		const preferredModel = registeredModel("openai", "gpt-6.1-sol");
		const retired = retiredModel();
		const oldChain = [selector(retired)];
		const newChain = ["missing-provider/missing-head"];
		const profileName = "policy-ambiguous-late";
		const preferredSelector = selector(preferredModel);
		installRecoveryProfile(profileName, selector(excludedHead), ["openai"]);

		const settings = recoverySettings({ enabledModels: ["sol"] });
		const target = await createInterruptedTarget({
			settings,
			oldModel: retired,
			oldChain,
			newChain,
			profileName,
		});
		settings.override("modelProfile.default", profileName);
		vi.spyOn(settings, "getStorage").mockReturnValue({
			getModelUsageOrder: () => [preferredSelector],
			recordModelUsage: () => {},
		} as unknown as NonNullable<ReturnType<Settings["getStorage"]>>);
		let extensionRan = false;
		const manager = await SessionManager.open(target.file);
		const cold = await createSdkSessionWithManager(manager, settings, {
			extensions: [
				async () => {
					extensionRan = true;
					authStorage.setRuntimeApiKey("openai", "test-key");
				},
			],
		});
		sessions.push(cold);
		expect(extensionRan).toBe(true);
		expect(cold.model?.id).not.toBe(excludedHead.id);
	});

	for (const surface of ["startup", "switch"] as const) {
		for (const write of [
			"in-process",
			"external",
			"provider-disabled",
			"project-only",
			"legacy-project",
			"project-native-reenabled",
			"global-during-project-lock",
			"clear-overrides-during-project-lock",
		] as const) {
			const policy = write === "provider-disabled" ? "a provider is disabled" : "enabledModels is narrowed";
			it(`fails closed when ${policy} during ${surface} recovery (${write} write)`, async () => {
				const oldHead = model("old-head");
				const newHead = model("new-head");
				const oldChain = [selector(oldHead)];
				const newChain = [selector(newHead)];
				const initialPolicy = [...oldChain, ...newChain];
				const reenableNative = write === "project-native-reenabled";
				const projectWrite = write === "project-only" || write === "legacy-project" || reenableNative;
				const directWrite = write === "global-during-project-lock";
				const clearOverrides = write === "clear-overrides-during-project-lock";
				const duringProjectLock = directWrite || clearOverrides;
				const rejection =
					write === "provider-disabled"
						? /disabledProviders policy/
						: duringProjectLock
							? /could not be validated|enabledModels policy/
							: /enabledModels policy/;
				const projectPath = path.join(
					tempDir.path(),
					".gjc",
					write === "legacy-project" ? "settings.json" : "config.yml",
				);
				if (projectWrite) {
					const policy = {
						enabledModels: initialPolicy,
						disabledProviders: reenableNative ? ["native"] : undefined,
					};
					await Bun.write(projectPath, JSON.stringify(policy));
				} else if (clearOverrides) {
					await Bun.write(projectPath, JSON.stringify({ enabledModels: oldChain }));
				} else if (directWrite) {
					await Bun.write(projectPath, "{}");
				}
				const { settings, configPath } = await loadDurableRecoverySettings();
				try {
					const target = await createInterruptedTarget({ settings, oldModel: oldHead, oldChain, newChain });
					if (clearOverrides) {
						expect(settings.get("enabledModels")).toEqual(oldChain);
						settings.override("enabledModels", initialPolicy);
						settings.override("disabledProviders", ["native"]);
					} else if (!projectWrite) {
						settings.set("enabledModels", initialPolicy);
					}
					await settings.flushOrThrow();
					expect(settings.get("enabledModels")).toEqual(initialPolicy);
					if (reenableNative || clearOverrides) expect(settings.get("disabledProviders")).toContain("native");
					const configBefore = await Bun.file(configPath).text();
					const targetBefore = await Bun.file(target.file).text();
					let raced = false;
					let projectLockReached = false;
					const narrowEnabledModels = async (): Promise<void> => {
						if (write === "provider-disabled") {
							const global = YAML.parse(configBefore) as Record<string, unknown>;
							await Bun.write(configPath, YAML.stringify({ ...global, disabledProviders: [PROVIDER] }, null, 2));
							return;
						}
						if (duringProjectLock) {
							const projectLock = durableConfigLockPath(projectPath);
							FileLockTestHooks.afterParentMkdir = async candidate => {
								if (candidate !== projectLock || projectLockReached) return;
								projectLockReached = true;
								if (clearOverrides) {
									settings.clearOverride("disabledProviders");
									settings.clearOverride("enabledModels");
									return;
								}
								const global = YAML.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
								fs.writeFileSync(configPath, YAML.stringify({ ...global, enabledModels: oldChain }, null, 2));
							};
							return;
						}
						if (projectWrite) {
							await Bun.write(projectPath, JSON.stringify({ enabledModels: oldChain }));
							return;
						}
						if (write === "in-process") {
							settings.set("enabledModels", [selector(oldHead)]);
							await settings.flushOrThrow();
							return;
						}
						const writer = Bun.spawn(
							[
								process.execPath,
								"--no-env-file",
								"-e",
								`
						import { Settings } from "./src/config/settings.ts";
						const [cwd, agentDir, selector] = process.argv.slice(1);
						const profile = await Settings.loadForScope({cwd,agentDir});
						try { profile.set("enabledModels", [selector]); await profile.flushOrThrow(); }
						finally { await profile.close(); }
					`,
								tempDir.path(),
								path.join(tempDir.path(), "durable-profile"),
								selector(oldHead),
							],
							{ cwd: path.resolve(import.meta.dir, ".."), stdout: "ignore", stderr: "pipe" },
						);
						const [exit, err] = await Promise.all([writer.exited, writer.stderr.text()]);
						if (exit !== 0) throw new Error(err);
					};
					if (surface === "startup") {
						const manager = await SessionManager.open(target.file);
						await expect(
							createSdkSessionWithManager(manager, settings, {
								extensions: [
									async () => {
										if (raced) return;
										raced = true;
										await narrowEnabledModels();
									},
								],
							}),
						).rejects.toThrow(rejection);
					} else {
						const switching = await openRecoverySwitchSession(settings, oldHead);
						const exactGrant = {
							grantSource: "root-interactive-exact-config" as const,
							configPath: path.join(tempDir.path(), "exact-mcp.json"),
						};
						attachExactMcpControls(switching, exactGrant);
						const originalGetApiKey = modelRegistry.getApiKey.bind(modelRegistry);
						const getApiKeySpy = vi
							.spyOn(modelRegistry, "getApiKey")
							.mockImplementation(async (candidate, sessionId, options) => {
								const key = await originalGetApiKey(candidate, sessionId, options);
								if (!raced) {
									raced = true;
									await narrowEnabledModels();
								}
								return key;
							});
						try {
							await expect(switching.switchSession(target.file)).rejects.toThrow(rejection);
						} finally {
							getApiKeySpy.mockRestore();
						}
						expect(switching.model?.id).toBe(oldHead.id);
						expect(getExactMcpControls(switching)).toBe(exactGrant);
					}
					expect(raced).toBe(true);
					expect(await Bun.file(target.file).text()).toBe(targetBefore);
					if (write === "provider-disabled") {
						expect(settings.get("disabledProviders")).not.toContain(PROVIDER);
						expect(YAML.parse(await Bun.file(configPath).text())).toMatchObject({
							disabledProviders: [PROVIDER],
						});
					}
					if (duringProjectLock) expect(projectLockReached).toBe(true);
					if (clearOverrides) {
						expect(settings.get("enabledModels")).toEqual(oldChain);
						expect(settings.get("disabledProviders")).not.toContain("native");
					}
					if (projectWrite || clearOverrides) {
						expect(await Bun.file(configPath).text()).toBe(configBefore);
						expect(await Bun.file(projectPath).json()).toEqual({ enabledModels: oldChain });
					} else if (directWrite) {
						expect(YAML.parse(await Bun.file(configPath).text())).toMatchObject({ enabledModels: oldChain });
					} else {
						expect(await Bun.file(configPath).text()).toContain(selector(oldHead));
					}
				} finally {
					FileLockTestHooks.afterParentMkdir = undefined;
					await settings.close();
				}
			});
		}
	}
});

function retiredModel(): Model<Api> {
	return { ...model("old-head"), id: "retired-head", name: "Retired Head" };
}

function installRecoveryProfile(
	profileName: string,
	defaultSelector: string | readonly string[],
	requiredProviders: readonly string[] = ["openai"],
): void {
	const profile = {
		name: profileName,
		requiredProviders: [...requiredProviders],
		modelMapping: { default: defaultSelector },
		source: "user" as const,
	};
	const originalGetModelProfiles = modelRegistry.getModelProfiles.bind(modelRegistry);
	const originalGetModelProfile = modelRegistry.getModelProfile.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getModelProfiles").mockImplementation(() => {
		const profiles = new Map(originalGetModelProfiles());
		profiles.set(profileName, profile);
		return profiles;
	});
	vi.spyOn(modelRegistry, "getModelProfile").mockImplementation(name =>
		name === profileName ? profile : originalGetModelProfile(name),
	);
}
