import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type StreamFn, ThinkingLevel } from "@gajae-code/agent-core";
import { type AssistantMessage, bindCredentialToOrigin, Effort, type Model } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as native from "@gajae-code/natives";
import { getSidecarCacheRootDir } from "@gajae-code/utils";
import { YAML } from "bun";
import { AsyncJobManager } from "../src/async";
import * as atomicYamlPatch from "../src/config/atomic-yaml-patch";
import type { ConfiguredModelBindings } from "../src/config/model-bindings-applier";
import {
	isSessionCredentialPinBlocking,
	materializeActiveModelProfileAssignments,
} from "../src/config/model-profile-activation";
import { readDurableModelProfileOwnership } from "../src/config/model-profile-ownership";
import type { ModelProfileDefinition } from "../src/config/model-profiles";
import { ModelRegistry } from "../src/config/model-registry";
import type { ModelSelectorValue } from "../src/config/model-selector-value";
import { Settings } from "../src/config/settings";
import { validateSettingPatch } from "../src/config/settings-schema";
import type { ExtensionAPI, ExtensionContext } from "../src/extensibility/extensions";
import {
	type CriticRunner,
	FRESH_AUDIT_RESTART_MESSAGE_TYPE,
	type FreshAuditVerdict,
	restartFromAuditArtifact,
	runFreshAudit,
} from "../src/fresh-audit";
import { createSdkSurfaceFactory } from "../src/sdk/host/session-runtime";
import {
	createSdkPreferenceControls,
	isSdkPreferenceControlOperation,
	isSdkPreferenceOperation,
	isSdkPreferenceQueryOperation,
	SDK_PREFERENCE_CONTROL_OPERATIONS,
	type SdkModelDefaultsSnapshot,
	SdkPreferenceControls,
	SdkPreferenceError,
} from "../src/sdk/preference-controls";
import { createAgentSession } from "../src/sdk/session";
import { ManagedSessionScopeTestHooks } from "../src/sdk/session-readonly/scope";
import { captureTranscriptDeleteIdentity, deleteSessionTranscript } from "../src/sdk/transcript-delete";
import { AgentSession, type AgentSessionEvent } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { ManagedSessionDeletionInProgressError } from "../src/session/internal/managed-session-delete-barrier";
import {
	ManagedAppendNoSpaceError,
	ManagedAppendRepairUnavailableError,
	ManagedCommittedMutationError,
	ManagedSessionDescendantStore,
} from "../src/session/internal/managed-session-storage";
import { SessionManager, SessionManagerTestHooks } from "../src/session/session-manager";
import { SessionOwnershipTestHooks } from "../src/session/session-ownership";
import { FileSessionStorage, MemorySessionStorage } from "../src/session/session-storage";
import { TaskTool } from "../src/task";
import * as discoveryModule from "../src/task/discovery";
import type { runSubprocess } from "../src/task/executor";
import type { ToolSession } from "../src/tools";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const first: Model = {
	id: "first",
	name: "First",
	provider: "fixture",
	api: "anthropic-messages",
	baseUrl: "https://example.invalid",
	reasoning: true,
	thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.High },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 2048,
};
const second: Model = { ...first, id: "nested/second", name: "Second" };
const profile: ModelProfileDefinition = {
	name: "custom/profile !",
	source: "user",
	requiredProviders: ["fixture"],
	modelMapping: {
		default: "fixture/nested/second:high",
		executor: "fixture/first:low",
		planner: "fixture/nested/second:high",
	},
};
const firstDefaultProfile: ModelProfileDefinition = {
	name: "fixture/first-default-profile",
	source: "user",
	requiredProviders: ["fixture"],
	modelMapping: {
		default: "fixture/first:high",
		executor: "fixture/first:low",
		planner: "fixture/nested/second:high",
	},
};
const secondDefaultProfile: ModelProfileDefinition = {
	name: "fixture/second-default-profile",
	source: "user",
	requiredProviders: ["fixture"],
	modelMapping: {
		default: "fixture/nested/third:high",
		executor: "fixture/nested/third:low",
		planner: "fixture/nested/third:high",
	},
};

interface Fixture {
	root: string;
	cwd: string;
	agentDir: string;
	auth: AuthStorage;
	registry: ModelRegistry;
	settings: Settings;
	session: AgentSession;
	controls: SdkPreferenceControls;
	sessions: AgentSession[];
	sessionDestination?: ReturnType<typeof SessionManager.managedDestination>;
}
const fixtures: Fixture[] = [];
const openedSettings: Settings[] = [];

afterEach(async () => {
	for (const settings of openedSettings.splice(0)) await settings.close();
	for (const fixture of fixtures.splice(0).reverse()) {
		fixture.controls.dispose();
		for (const session of fixture.sessions) await session.dispose();
		await fixture.registry.dispose();
		await fixture.settings.close();
		fixture.auth.close();
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
	vi.restoreAllMocks();
});

async function fixture(
	durable = false,
	fixedProviderSessionId = true,
	streamFn?: StreamFn,
	configuredModelBindings?: ConfiguredModelBindings,
	managed = false,
): Promise<Fixture> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "gjc-sdk-preferences-"));
	const cwd = path.join(root, "workspace");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd, { recursive: true });
	const auth = await AuthStorage.create(path.join(agentDir, "auth.db"));
	if (configuredModelBindings)
		await Bun.write(path.join(agentDir, "models.yml"), YAML.stringify({ modelBindings: configuredModelBindings }));
	const registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"));
	vi.spyOn(registry, "getAvailable").mockReturnValue([first, second]);
	vi.spyOn(registry, "getAll").mockReturnValue([first, second]);
	vi.spyOn(registry, "getApiKey").mockResolvedValue("fixture-key");
	vi.spyOn(registry, "getApiKeyForProvider").mockResolvedValue("fixture-key");
	vi.spyOn(registry, "isKnownProvider").mockReturnValue(true);
	vi.spyOn(registry, "getModelProfiles").mockReturnValue(new Map([[profile.name, profile]]));
	vi.spyOn(registry, "getModelProfile").mockImplementation(name => (name === profile.name ? profile : undefined));
	vi.spyOn(registry, "getError").mockReturnValue(undefined);
	if (durable)
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({
				compaction: { enabled: true },
				task: { agentModelOverrides: { executor: ["fixture/first:low"] } },
			}),
		);
	const settings = durable
		? await Settings.loadForScope({ cwd, agentDir })
		: Settings.isolated({
				"compaction.enabled": true,
				"task.agentModelOverrides": { executor: ["fixture/first:low"] },
			});
	if (configuredModelBindings) registry.applyConfiguredModelBindings(settings);
	const sessionDestination = durable && managed ? SessionManager.managedDestination(cwd, agentDir) : undefined;
	const manager = durable
		? SessionManager.create(cwd, sessionDestination ?? path.join(root, "sessions"))
		: SessionManager.inMemory(cwd);
	manager.appendMessage({ role: "user", content: "fixture transcript", timestamp: 1 });
	if (durable) await manager.ensureOnDisk();
	const session = createSession(settings, registry, manager, fixedProviderSessionId, streamFn);
	const result: Fixture = {
		root,
		cwd,
		agentDir,
		auth,
		registry,
		settings,
		session,
		controls: createSdkPreferenceControls(session),
		sessions: [session],
		sessionDestination,
	};
	fixtures.push(result);
	return result;
}

function createSession(
	settings: Settings,
	registry: ModelRegistry,
	manager: SessionManager,
	fixedProviderSessionId = true,
	streamFn?: StreamFn,
): AgentSession {
	return new AgentSession({
		agent: new Agent({
			getApiKey: () => "fixture-key",
			initialState: { model: first, systemPrompt: ["Test"], tools: [] },
			...(streamFn ? { streamFn } : {}),
		}),
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		thinkingLevel: Effort.Low,
		providerSessionId: fixedProviderSessionId ? "stable-sdk-fixture-id" : undefined,
	});
}

async function globalConfig(f: Fixture): Promise<Record<string, unknown>> {
	return YAML.parse(await Bun.file(path.join(f.agentDir, "config.yml")).text()) as Record<string, unknown>;
}

function successfulStream(model: Model): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message = {
			...createAssistantMessage("ok"),
			api: model.api,
			provider: model.provider,
			model: model.id,
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
}

function failingStream(model: Model): AssistantMessageEventStream {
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
			errorMessage: "upstream server failure",
			errorStatus: 500,
			transportFailure: { kind: "transport", status: 500 },
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
	});
	return stream;
}

function installProfiles(f: Fixture, ...definitions: ModelProfileDefinition[]): void {
	const profiles = new Map<string, ModelProfileDefinition>([
		[profile.name, profile],
		...definitions.map(definition => [definition.name, definition] as const),
	]);
	vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(profiles);
	vi.spyOn(f.registry, "getModelProfile").mockImplementation(name => profiles.get(name));
}

function managedIdentityFromStore(store: ManagedSessionDescendantStore, relativePath: string) {
	const bounded = store.captureBoundedAppendExpectation(relativePath);
	if (!bounded) throw new Error("Expected a managed transcript identity");
	return {
		dev: BigInt(bounded.dev),
		ino: BigInt(bounded.ino),
		nlink: BigInt(bounded.nlink),
		size: Number(bounded.size),
		mtimeNs: BigInt(bounded.mtimeNs),
		ctimeNs: BigInt(bounded.ctimeNs),
		sha256: bounded.sha256,
	};
}

function snapshotManagedSidecarFiles(f: Fixture): Map<string, string> {
	const destination = f.sessionDestination;
	if (destination?.kind !== "managed") throw new Error("Expected a managed destination");
	const root = getSidecarCacheRootDir(destination.securityContext.profileAgentDir);
	const snapshot = new Map<string, string>();
	const visit = (directory: string): void => {
		if (!fsSync.existsSync(directory)) return;
		for (const entry of fsSync.readdirSync(directory, { withFileTypes: true })) {
			const candidate = path.join(directory, entry.name);
			if (entry.isDirectory()) visit(candidate);
			else if (entry.isFile()) {
				snapshot.set(path.relative(root, candidate), fsSync.readFileSync(candidate).toString("base64"));
			}
		}
	};
	visit(root);
	return snapshot;
}

async function assertColdManagedReselectionRejected(
	f: Fixture,
	sessionFile: string,
	expectedTranscript: string,
): Promise<void> {
	const sidecarsBefore = snapshotManagedSidecarFiles(f);
	const inoBefore = fsSync.statSync(sessionFile).ino;
	await expect(
		f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		}),
	).rejects.toMatchObject({ code: "preference_failed" });
	expect(await Bun.file(sessionFile).text()).toBe(expectedTranscript);
	expect(fsSync.statSync(sessionFile).ino).toBe(inoBefore);
	expect(snapshotManagedSidecarFiles(f)).toEqual(sidecarsBefore);
	expect(f.session.model).toBe(first);
	expect(f.session.getSessionDefaultModelSelector() ?? "").not.toContain("fixture/nested/second");
	expect(
		f.session.sessionManager
			.getBranch()
			.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
	).toBe(false);
}

/** Append a compaction boundary and retire the transcript prefix so selections use the cold path. */
async function activateCold(f: Fixture): Promise<void> {
	const manager = f.session.sessionManager;
	const coldOldId = manager.appendMessage({ role: "user", content: "cold-old", timestamp: 2 });
	manager.appendMessage({ role: "user", content: "cold-kept", timestamp: 3 });
	manager.appendCompaction("cold summary", undefined, coldOldId, 1_000);
	await manager.flush();
	manager.setSessionMemoryMode("enabled");
	expect(manager.getSessionMemoryStats()).toMatchObject({
		sidecarEnabled: true,
		coldRetirementActive: true,
		sidecarIneligible: false,
	});
}

async function reopenSession(f: Fixture, sessionFile: string) {
	const settings = await Settings.loadForScope({ cwd: f.cwd, agentDir: f.agentDir });
	openedSettings.push(settings);
	const manager = await SessionManager.open(sessionFile, f.sessionDestination);
	const { session } = await createAgentSession({
		cwd: f.cwd,
		agentDir: f.agentDir,
		authStorage: f.auth,
		modelRegistry: f.registry,
		settings,
		sessionManager: manager,
		disableExtensionDiscovery: true,
		extensions: [],
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		toolNames: [],
		rules: [],
		workspaceTree: { rootPath: f.cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		deferOptionalModelRefresh: true,
		sdkHostModeSupported: false,
	});
	return { session, manager, settings };
}

async function preparePreservedProfileRestoreFixture(f: Fixture): Promise<Model> {
	const third: Model = { ...first, id: "nested/third", name: "Third" };
	installProfiles(f, firstDefaultProfile, secondDefaultProfile);
	vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
	vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
	await f.controls.selectProfile({ name: firstDefaultProfile.name, scope: "global" });
	await f.controls.selectModel({
		provider: "fixture",
		modelId: "nested/second",
		scope: "session",
		preserveGlobalProfile: true,
	});
	return third;
}

function modelSelectorList(value: string | string[] | undefined): string[] {
	if (value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

async function dispatchSdkExecutorModel(f: Fixture): Promise<string | string[] | undefined> {
	const previousManager = AsyncJobManager.instance();
	const manager = new AsyncJobManager({ maxRunningJobs: 4, onJobComplete: async () => {} });
	AsyncJobManager.setInstance(manager);
	try {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "executor",
					description: "executor",
					systemPrompt: "executor",
					source: "bundled",
				},
			],
			projectAgentsDir: null,
		});
		const captured: Array<string | string[] | undefined> = [];
		const stub: typeof runSubprocess = async options => {
			captured.push(options.modelOverride);
			return {
				index: options.index,
				id: options.id,
				agent: options.agent.name,
				agentSource: options.agent.source,
				task: options.task,
				assignment: options.assignment,
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 1,
				modelOverride: options.modelOverride,
			} as never;
		};
		const toolSession = {
			cwd: f.cwd,
			hasUI: false,
			settings: f.settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getActiveModelString: () => f.session.getSessionDefaultModelSelector?.(),
			getAgentModelOverrides: () => f.session.getAgentModelOverrides(),
			hasSessionAgentModelOverride: (role: string) => f.session.hasSessionAgentModelOverride(role),
			getActiveModelProfile: () => f.session.getActiveModelProfile(),
			modelRegistry: f.registry,
		} as unknown as ToolSession;
		const tool = await TaskTool.create(toolSession, { runSubprocess: stub });
		await tool.execute("executor-dispatch", {
			agent: "executor",
			tasks: [{ id: "impl", description: "implement", assignment: "implement the change" }],
		} as never);
		await manager.waitForAll();
		if (captured.length === 0) throw new Error("SDK executor dispatch did not invoke subprocess");
		return captured[0];
	} finally {
		AsyncJobManager.setInstance(previousManager);
	}
}

describe("SDK preference controls", () => {
	it("retains canonical profile labels, grouping and role selectors without refreshing catalogs", async () => {
		const f = await fixture();
		const definition: ModelProfileDefinition = { ...profile, displayName: "Desktop Profile", providerGroup: "CODEX" };
		vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(new Map([[profile.name, definition]]));
		await f.auth.set("fixture", { type: "api_key", key: "fixture-profile-secret" });
		const refresh = vi.spyOn(f.registry, "refresh");
		const [entry] = await f.controls.readProfiles();
		expect(entry).toMatchObject({
			id: profile.name,
			displayName: "Desktop Profile",
			providerGroup: "CODEX",
			providerGroupRank: expect.any(Number),
			source: "configured",
			available: true,
		});
		expect(entry?.roles).toContainEqual({ role: "executor", model: "fixture/first:low" });
		expect(JSON.stringify(entry)).not.toContain("fixture-profile-secret");
		expect(refresh).not.toHaveBeenCalled();
		f.controls.dispose();
		await expect(f.controls.readProfiles()).rejects.toThrow(SdkPreferenceError);
	});
	it("reports configured, unconfigured and partially configured providers' profiles as before", async () => {
		const f = await fixture();
		const other: Model = { ...first, id: "other-model", name: "Other", provider: "fixture-other" };
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, other]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, other]);
		// Only `fixture` has a credential; `fixture-other` has none.
		await f.auth.set("fixture", { type: "api_key", key: "fixture-profile-secret" });
		vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async provider =>
			provider === "fixture" ? "fixture-profile-secret" : undefined,
		);
		const definitions: ModelProfileDefinition[] = [
			{
				name: "configured",
				source: "user",
				requiredProviders: ["fixture"],
				modelMapping: { default: "fixture/first" },
			},
			{
				name: "unconfigured",
				source: "user",
				requiredProviders: ["fixture-other"],
				modelMapping: { default: "fixture-other/other-model" },
			},
			{
				name: "partial",
				source: "user",
				requiredProviders: ["fixture", "fixture-other"],
				modelMapping: { default: "fixture/first", executor: "fixture-other/other-model" },
			},
			{
				name: "partial-alternative",
				source: "user",
				requiredProviders: ["fixture", "fixture-other"],
				alternativeProviderGroups: [["fixture", "fixture-other"]],
				modelMapping: { default: "fixture/first" },
			},
			{
				name: "roles-only",
				source: "user",
				requiredProviders: ["fixture"],
				modelMapping: { executor: "fixture/first:low" },
			},
		];
		vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(
			new Map(definitions.map(definition => [definition.name, definition])),
		);
		const rows = await f.controls.readProfiles();
		expect(rows.map(row => [row.id, row.available])).toEqual([
			["configured", true],
			["partial", false],
			["partial-alternative", true],
			["roles-only", true],
			["unconfigured", false],
		]);
		expect(rows.find(row => row.id === "partial")?.roles).toContainEqual({
			role: "executor",
			model: "fixture-other/other-model",
		});
	});
	it("reads profile availability without changing the session's model, profile or roles", async () => {
		const f = await fixture();
		const other: Model = { ...first, id: "other-model", name: "Other", provider: "fixture-other" };
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, other]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, other]);
		// Only `fixture` has a credential.
		await f.auth.set("fixture", { type: "api_key", key: "fixture-key" });
		vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(
			new Map<string, ModelProfileDefinition>([
				// A bare selector and a chain whose first entry has no credential.
				[
					"bare",
					{ name: "bare", source: "user", requiredProviders: ["fixture"], modelMapping: { default: "first" } },
				],
				[
					"chain",
					{
						name: "chain",
						source: "user",
						requiredProviders: ["fixture"],
						modelMapping: { default: ["fixture-other/other-model", "fixture/first"] },
					},
				],
			]),
		);
		const clear = vi.spyOn(f.registry, "clearCanonicalVariant");
		const before = {
			model: f.session.model,
			thinking: f.session.thinkingLevel,
			profile: f.session.getActiveModelProfile(),
			roles: f.controls.readRoles(),
		};
		const rows = await f.controls.readProfiles();
		expect(rows.map(row => [row.id, row.available])).toEqual([
			["bare", true],
			["chain", true],
		]);
		expect(clear).not.toHaveBeenCalled();
		expect({
			model: f.session.model,
			thinking: f.session.thinkingLevel,
			profile: f.session.getActiveModelProfile(),
			roles: f.controls.readRoles(),
		}).toEqual(before);
	});
	it("lists a profile as unavailable while its provider's only key is tied to another address", async () => {
		const f = await fixture();
		const keyed: ModelProfileDefinition = {
			name: "keyed",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: "fixture/first" },
		};
		vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(new Map([[keyed.name, keyed]]));
		vi.spyOn(f.registry, "getCredentialBaseUrl").mockReturnValue(first.baseUrl);
		// Resolve credentials through the real registry, not the fixture's stub.
		(f.registry.getApiKeyForProvider as unknown as { mockRestore(): void }).mockRestore();
		const sessionId = f.session.credentialSessionId;
		const key = { type: "api_key" as const, key: "fixture-key" };

		await f.auth.set("fixture", [bindCredentialToOrigin(key, "https://elsewhere.example.invalid")]);
		expect((await f.controls.readProfiles()).map(row => [row.id, row.available])).toEqual([["keyed", false]]);
		// The resolving lookup the managed list uses refuses the same key.
		expect(await f.registry.getApiKeyForProvider("fixture", sessionId)).toBeUndefined();

		// One row must be both usable and at this address: a usable key elsewhere does not lend its
		// usability to a command-backed key here that never resolved.
		await f.auth.set("fixture", [
			bindCredentialToOrigin(key, "https://elsewhere.example.invalid"),
			bindCredentialToOrigin({ type: "api_key" as const, key: "!never-resolved" }, first.baseUrl),
		]);
		expect((await f.controls.readProfiles()).map(row => [row.id, row.available])).toEqual([["keyed", false]]);

		await f.auth.set("fixture", [bindCredentialToOrigin(key, first.baseUrl)]);
		expect((await f.controls.readProfiles()).map(row => [row.id, row.available])).toEqual([["keyed", true]]);
		expect(await f.registry.getApiKeyForProvider("fixture", sessionId)).toBe("fixture-key");
	});
	it("lists a profile as unavailable while the session's pinned credential is unavailable, whatever else is stored", async () => {
		const f = await fixture();
		const keyed: ModelProfileDefinition = {
			name: "keyed",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: "fixture/first" },
		};
		vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(new Map([[keyed.name, keyed]]));
		vi.spyOn(f.registry, "getCredentialBaseUrl").mockReturnValue(first.baseUrl);
		// Resolve credentials through the real registry, not the fixture's stub.
		(f.registry.getApiKeyForProvider as unknown as { mockRestore(): void }).mockRestore();
		const sessionId = f.session.credentialSessionId;
		const available = async () => (await f.controls.readProfiles()).map(row => [row.id, row.available]);
		const resolved = () => f.registry.getApiKeyForProvider("fixture", sessionId).catch(() => undefined);

		// The account the session was pinned to is gone; another usable key for the provider remains.
		await f.auth.set("fixture", [bindCredentialToOrigin({ type: "api_key", key: "other-key" }, first.baseUrl)]);
		expect(await available()).toEqual([["keyed", true]]);
		f.auth.markSessionCredentialUnavailable(sessionId, "fixture", { kind: "email", value: "pinned@example.com" });

		// The remaining key is usable, but it cannot stand in for the pin: activation refuses it.
		expect(f.registry.hasUsableAuthForProvider("fixture", sessionId, { baseUrl: first.baseUrl })).toBe(true);
		expect(isSessionCredentialPinBlocking(f.registry, "fixture", sessionId)).toBe(true);
		expect(await available()).toEqual([["keyed", false]]);
		expect(await resolved()).toBeUndefined();

		// A runtime key is resolved before the pin, for the read as for activation.
		f.auth.setRuntimeApiKey("fixture", "runtime-key");
		expect(isSessionCredentialPinBlocking(f.registry, "fixture", sessionId)).toBe(false);
		expect(await available()).toEqual([["keyed", true]]);
		expect(await resolved()).toBe("runtime-key");
	});
	it("does not move a bare model name to another provider while the pinned one is unavailable", async () => {
		const f = await fixture();
		const twin: Model = { ...first, provider: "twin", baseUrl: "https://twin.example.invalid/v1" };
		const bare: ModelProfileDefinition = {
			name: "bare",
			source: "user",
			requiredProviders: [],
			modelMapping: { default: first.id },
		};
		vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(new Map([[bare.name, bare]]));
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, twin]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, twin]);
		vi.spyOn(f.registry, "lookupAliasExists").mockReturnValue(true);
		vi.spyOn(f.registry, "getCredentialBaseUrl").mockImplementation(provider =>
			provider === "twin" ? twin.baseUrl : first.baseUrl,
		);
		const sessionId = f.session.credentialSessionId;
		const available = async () => (await f.controls.readProfiles()).map(row => [row.id, row.available]);
		await f.auth.set("fixture", [bindCredentialToOrigin({ type: "api_key", key: "fixture-key" }, first.baseUrl)]);
		await f.auth.set("twin", [bindCredentialToOrigin({ type: "api_key", key: "twin-key" }, twin.baseUrl)]);
		expect(await available()).toEqual([["bare", true]]);

		// Activation skips the entry whose provider is blocked by the pin; it does not retry the same
		// model on the other signed-in provider.
		f.auth.markSessionCredentialUnavailable(sessionId, "fixture", { kind: "email", value: "pinned@example.com" });
		expect(f.registry.hasUsableAuthForProvider("twin", sessionId, { baseUrl: twin.baseUrl })).toBe(true);
		expect(await available()).toEqual([["bare", false]]);
	});
	it("reads profile availability without resolving, refreshing or pinning any credential", async () => {
		const f = await fixture();
		// Two API keys and two expired OAuth logins: resolving either would pick, pin or refresh one.
		await f.auth.set("fixture", [
			{ type: "api_key", key: "fixture-key-one" },
			{ type: "api_key", key: "fixture-key-two" },
		]);
		await f.auth.set("fixture-oauth", [
			{ type: "oauth", access: "expired-a", refresh: "refresh-a", expires: 1, accountId: "account-a" },
			{ type: "oauth", access: "expired-b", refresh: "refresh-b", expires: 1, accountId: "account-b" },
		]);
		const both: ModelProfileDefinition = {
			name: "both",
			source: "user",
			requiredProviders: ["fixture", "fixture-oauth"],
			modelMapping: { default: "fixture/first" },
		};
		// A role named without a provider reads a credential through the activation role check.
		const keyed: ModelProfileDefinition = {
			...both,
			name: "keyed",
			requiredProviders: ["fixture"],
			modelMapping: { default: "fixture/first", executor: "first" },
		};
		const profiles = vi
			.spyOn(f.registry, "getModelProfiles")
			.mockReturnValue(new Map([both, keyed].map(definition => [definition.name, definition])));
		// Resolve credentials through the real registry, not the fixture's stub.
		(f.registry.getApiKeyForProvider as unknown as { mockRestore(): void }).mockRestore();
		const sessionId = f.session.credentialSessionId;
		const authFiles = async () => {
			const names = (await fs.readdir(f.agentDir)).filter(name => name.startsWith("auth.db")).sort();
			return Promise.all(
				names.map(async name => [
					name,
					Buffer.from(await Bun.file(path.join(f.agentDir, name)).arrayBuffer()).toString("base64"),
				]),
			);
		};
		const resolving = [
			vi.spyOn(f.auth, "getApiKey"),
			vi.spyOn(f.auth, "getApiKeyWithCredentialRowId"),
			vi.spyOn(f.auth, "peekApiKey"),
		];
		const before = await authFiles();
		expect(before.length).toBeGreaterThan(0);

		const rows = await f.controls.readProfiles();
		expect(rows.map(row => [row.id, row.available])).toEqual([
			["both", true],
			["keyed", true],
		]);
		for (const spy of resolving) expect(spy).not.toHaveBeenCalled();
		expect(f.auth.getSessionCredentialType("fixture", sessionId)).toBeUndefined();
		expect(f.auth.getSessionCredentialType("fixture-oauth", sessionId)).toBeUndefined();
		expect(await authFiles()).toEqual(before);

		// The resolving lookup the managed list uses does pin a credential, so the checks above can see one.
		profiles.mockReturnValue(new Map([[keyed.name, keyed]]));
		const ctx = {
			cwd: f.cwd,
			workflowGate: undefined,
			sdkBindings: () => [],
			sessionManager: f.session.sessionManager,
			getGoalState: () => undefined,
			modelRegistry: f.registry,
			settings: f.settings,
			credentialSessionId: sessionId,
		} as unknown as ExtensionContext;
		await createSdkSurfaceFactory({ ctx, id: f.session.sessionId, api: {} as ExtensionAPI, settings: f.settings })
			.query.getModelProfiles!();
		expect(f.auth.getSessionCredentialType("fixture", sessionId)).toBe("api_key");
	});
	it("decides profile availability the way the managed models.profiles.list query does", async () => {
		const f = await fixture();
		// The provider is authenticated, but the profile's default model is not in the catalog:
		// a provider-only check would offer it, and selecting it would then fail.
		const unresolvable: ModelProfileDefinition = {
			name: "unresolvable",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: "fixture/absent" },
		};
		vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(
			new Map([
				[profile.name, profile],
				[unresolvable.name, unresolvable],
			]),
		);
		await f.auth.set("fixture", { type: "api_key", key: "fixture-profile-secret" });
		const ctx = {
			cwd: f.cwd,
			workflowGate: undefined,
			sdkBindings: () => [],
			sessionManager: f.session.sessionManager,
			getGoalState: () => undefined,
			modelRegistry: f.registry,
			settings: f.settings,
			credentialSessionId: f.session.credentialSessionId,
		} as unknown as ExtensionContext;
		const managed = (await createSdkSurfaceFactory({
			ctx,
			id: f.session.sessionId,
			api: {} as ExtensionAPI,
			settings: f.settings,
		}).query.getModelProfiles!()) as Array<{ id: string; available: boolean }>;
		const inProcess = await f.controls.readProfiles();
		const availability = (rows: Array<{ id: string; available: boolean }>) =>
			Object.fromEntries(rows.map(row => [row.id, row.available]));
		expect(availability(inProcess)).toEqual({ [profile.name]: true, [unresolvable.name]: false });
		expect(availability(inProcess)).toEqual(availability(managed));
	});
	it("publishes a closed query/control allowlist without changing model.set", async () => {
		const f = await fixture();
		expect(isSdkPreferenceOperation("model.roles.get")).toBe(true);
		expect(isSdkPreferenceQueryOperation("model.roles.get")).toBe(true);
		expect(isSdkPreferenceControlOperation("model.roles.get")).toBe(false);
		expect(SDK_PREFERENCE_CONTROL_OPERATIONS.every(isSdkPreferenceControlOperation)).toBe(true);
		for (const operation of ["model.set", "config.patch", "model.role.delete", "toString"])
			expect(isSdkPreferenceOperation(operation)).toBe(false);
		await expect(f.controls.handle("model.roles.get", { extra: true })).rejects.toMatchObject({
			code: "invalid_input",
		});
		await expect(f.controls.handle("model.set" as "model.select", {})).rejects.toMatchObject({
			code: "invalid_input",
		});
		expect(await f.controls.handle("model.roles.get", {})).toEqual(f.controls.readRoles());
		expect(isSdkPreferenceControlOperation("model.defaults.write")).toBe(true);
		expect(isSdkPreferenceQueryOperation("model.defaults.write")).toBe(false);
	});

	it("reads global model defaults alongside task role selections", async () => {
		const f = await fixture(true);
		const defaults = f.controls.readRoles().defaults;
		expect(defaults.cycleOrder).toEqual(["default"]);
		expect(defaults.compactionThreshold).toBe(-1);
		expect(defaults.roles.map(role => `${role.target}:${role.role}`)).toEqual(
			expect.arrayContaining([
				"modelRoles:default",
				"modelRoles:image",
				"task.agentModelOverrides:executor",
				"task.agentModelOverrides:planner",
				"task.agentModelOverrides:critic",
				"task.agentModelOverrides:architect",
			]),
		);
		expect(defaults.roles.find(role => role.target === "modelRoles" && role.role === "default")).toMatchObject({
			global: [],
			configured: null,
			source: "default",
		});
		expect(
			defaults.roles.find(role => role.target === "task.agentModelOverrides" && role.role === "executor"),
		).toMatchObject({
			global: ["fixture/first:low"],
			configured: ["fixture/first:low"],
			effective: { provider: "fixture", modelId: "first", thinkingLevel: Effort.Low },
			source: "global",
		});
	});

	it("reads session model-role overlays in default snapshots", async () => {
		const f = await fixture();
		f.settings.setGlobalModelRole("default", "fixture/nested/second:high");
		f.settings.setGlobalModelRole("image", "fixture/first:low");
		const pick = await f.controls.selectProfile({ name: profile.name, scope: "session" });
		expect(pick).toMatchObject({ scope: "session", applied: true });
		const roleDefault = (defaults: SdkModelDefaultsSnapshot, role: string) =>
			defaults.roles.find(entry => entry.target === "modelRoles" && entry.role === role);
		expect(roleDefault(f.controls.readRoles().defaults, "default")).toMatchObject({
			configured: "fixture/nested/second:high",
			effective: { provider: "fixture", modelId: "nested/second", thinkingLevel: Effort.High },
		});
		expect(roleDefault(f.controls.readRoles().defaults, "image")).toMatchObject({
			configured: "fixture/first:low",
			effective: { provider: "fixture", modelId: "first", thinkingLevel: Effort.Low },
		});
		expect(
			f.session.setSessionModelRoleAssignments(
				new Map([
					["default", "fixture/first:low"],
					["image", "fixture/nested/second:high"],
				]),
			),
		).toBe(true);
		const edited = f.controls.readRoles().defaults;
		expect(roleDefault(edited, "default")).toMatchObject({
			configured: "fixture/first:low",
			effective: { provider: "fixture", modelId: "first", thinkingLevel: Effort.Low },
		});
		expect(roleDefault(edited, "image")).toMatchObject({
			configured: "fixture/nested/second:high",
			effective: { provider: "fixture", modelId: "nested/second", thinkingLevel: Effort.High },
		});
		expect(
			f.session.setSessionModelRoleAssignments(
				new Map([
					["default", null],
					["image", null],
				]),
			),
		).toBe(true);
		const cleared = f.controls.readRoles().defaults;
		expect(roleDefault(cleared, "default")?.configured).toEqual([]);
		expect(roleDefault(cleared, "image")?.configured).toEqual([]);
	});

	it("atomically writes global role defaults, retry chains, cycle order, and compaction limits", async () => {
		const f = await fixture(true);
		const result = await f.controls.writeModelDefaults({
			roles: [
				{
					target: "modelRoles",
					role: "default",
					chain: ["fixture/first:high", "fixture/nested/second:medium"],
				},
				{ target: "modelRoles", role: "reviewer", chain: ["fixture/first:low"] },
				{ target: "task.agentModelOverrides", role: "executor", chain: ["fixture/nested/second:high"] },
			],
			cycleOrder: ["default", "reviewer"],
			compactionThreshold: 100_000,
		});
		expect(result).toMatchObject({
			scope: "global",
			durability: "persisted",
			applied: true,
			application: "settings",
			paths: ["modelRoles", "task.agentModelOverrides", "cycleOrder", "compaction.thresholdTokens"],
		});
		expect(await globalConfig(f)).toMatchObject({
			modelRoles: {
				default: ["fixture/first:high", "fixture/nested/second:medium"],
				reviewer: "fixture/first:low",
			},
			task: { agentModelOverrides: { executor: "fixture/nested/second:high" } },
			cycleOrder: ["default", "reviewer"],
			compaction: { enabled: true, thresholdTokens: 100_000 },
		});
		expect(f.settings.getGlobal("modelRoles")).toEqual({
			default: ["fixture/first:high", "fixture/nested/second:medium"],
			reviewer: "fixture/first:low",
		});
		expect(result.defaults?.cycleOrder).toEqual(["default", "reviewer"]);
		expect(result.defaults?.compactionThreshold).toBe(100_000);
		expect(
			result.defaults?.roles.find(role => role.target === "modelRoles" && role.role === "default"),
		).toMatchObject({
			global: ["fixture/first:high", "fixture/nested/second:medium"],
			configured: ["fixture/first:high", "fixture/nested/second:medium"],
			source: "global",
		});
		expect(
			result.defaults?.roles.find(role => role.target === "modelRoles" && role.role === "reviewer"),
		).toMatchObject({
			global: ["fixture/first:low"],
			configured: "fixture/first:low",
			source: "global",
		});
		expect(
			result.defaults?.roles.find(role => role.target === "task.agentModelOverrides" && role.role === "executor"),
		).toMatchObject({
			global: ["fixture/nested/second:high"],
			configured: "fixture/nested/second:high",
			source: "global",
		});
	});

	it("clears global role defaults and resets cycle and compaction controls", async () => {
		const f = await fixture(true);
		await f.controls.writeModelDefaults({
			roles: [
				{ target: "modelRoles", role: "default", chain: ["fixture/first:high"] },
				{ target: "modelRoles", role: "reviewer", chain: ["fixture/first:low"] },
			],
			cycleOrder: ["default", "reviewer"],
			compactionThreshold: 50_000,
		});
		const result = await f.controls.writeModelDefaults({
			roles: [
				{ target: "modelRoles", role: "default", chain: null },
				{ target: "modelRoles", role: "reviewer", chain: null },
				{ target: "task.agentModelOverrides", role: "executor", chain: null },
			],
			cycleOrder: [],
			compactionThreshold: -1,
		});
		expect(result.applied).toBe(true);
		expect(f.settings.getGlobal("modelRoles")).toEqual({});
		expect(f.settings.getGlobal("task.agentModelOverrides")).toEqual({});
		expect(f.settings.getGlobal("cycleOrder")).toEqual([]);
		expect(f.settings.getGlobal("compaction.thresholdTokens")).toBe(-1);
	});

	it("rejects invalid or unsupported model defaults writes before mutation", async () => {
		const f = await fixture(true);
		const image: Model = { ...first, id: "image", name: "Image", output: ["image"] };
		const textImage: Model = { ...first, id: "text-image", name: "Text Image", output: ["text", "image"] };
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, image, textImage]);
		const mutate = vi.spyOn(f.session, "withSdkControlMutation");
		const inputs: Record<string, unknown>[] = [
			{},
			{ extra: true },
			{ roles: [] },
			{ roles: [{ target: "modelRoles", role: "default", chain: [] }] },
			{ roles: [{ target: "modelRoles", role: "default", chain: ["fixture/missing"] }] },
			{ roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first:bogus"] }] },
			{ roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first:inherit"] }] },
			{ roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first:high", "fixture/first:low"] }] },
			{ roles: [{ target: "modelRoles", role: "default", chain: ["fixture/image"] }] },
			{ roles: [{ target: "modelRoles", role: "image", chain: ["fixture/first"] }] },
			{ roles: [{ target: "modelRoles", role: "Bad", chain: ["fixture/first"] }] },
			{ roles: [{ target: "modelRoles", role: "toString", chain: ["fixture/first"] }] },
			{ roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"], extra: true }] },
			{ roles: [{ target: "task.agentModelOverrides", role: "default", chain: ["fixture/first"] }] },
			{ roles: [{ target: "task.agentModelOverrides", role: "image", chain: ["fixture/first"] }] },
			{ roles: [{ target: "bogus", role: "default", chain: ["fixture/first"] }] },
			{ cycleOrder: ["default", "default"] },
			{ cycleOrder: ["image"] },
			{ cycleOrder: ["missing"] },
			{ compactionThreshold: -2 },
			{ compactionThreshold: 1.5 },
			{ compactionThreshold: "1000" },
		];
		for (const input of inputs)
			await expect(f.controls.handle("model.defaults.write", input)).rejects.toMatchObject({
				code: "invalid_input",
			});
		expect(mutate).not.toHaveBeenCalled();
		const imageResult = await f.controls.writeModelDefaults({
			roles: [
				{ target: "modelRoles", role: "image", chain: ["fixture/image:high"] },
				{ target: "modelRoles", role: "default", chain: ["fixture/text-image:high"] },
			],
		});
		expect(imageResult.applied).toBe(true);
		expect(f.settings.getGlobal("modelRoles")).toMatchObject({
			image: "fixture/image:high",
			default: "fixture/text-image:high",
		});
	});

	it("accepts first-party OpenAI Responses image models for the image role", async () => {
		const f = await fixture(true);
		const hosted: Model = {
			...first,
			id: "gpt-5.5",
			name: "GPT-5.5",
			provider: "openai",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
			output: ["text"],
		};
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, hosted]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, hosted]);
		const result = await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "image", chain: ["openai/gpt-5.5"] }],
		});
		expect(result.applied).toBe(true);
		expect(f.settings.getGlobal("modelRoles")?.image).toBe("openai/gpt-5.5");
	});

	it("requires durable persistence for model defaults writes", async () => {
		const f = await fixture();
		const mutate = vi.spyOn(f.session, "withSdkControlMutation");
		await expect(
			f.controls.writeModelDefaults({
				roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
			}),
		).rejects.toMatchObject({ code: "persistence_unavailable" });
		expect(mutate).not.toHaveBeenCalled();
	});

	it("delegates every task-role selection and clear to the private session-owned layer", async () => {
		const f = await fixture();
		const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(sibling);
		const setRole = vi.spyOn(f.session, "setSessionAgentModelSelection");
		const readOverrides = vi.spyOn(f.session, "getAgentModelOverrides");
		const global = structuredClone(f.settings.getGlobal("task.agentModelOverrides"));
		const before = f.controls.readRoles().roles.find(role => role.role === "executor");
		expect(before).toMatchObject({
			configured: ["fixture/first:low"],
			source: "global",
			canClear: false,
			effective: { provider: "fixture", modelId: "first", thinkingLevel: Effort.Low },
		});
		for (const role of ["executor", "planner", "critic", "architect"] as const) {
			const selected = await f.controls.setRole({ role, modelId: "fixture/nested/second" });
			expect(setRole).toHaveBeenLastCalledWith(role, second);
			expect(selected).toMatchObject({ role, scope: "session", durability: "session", applied: true });
			expect(selected.roles.find(item => item.role === role)).toMatchObject({
				source: "session",
				canClear: true,
				configured: "fixture/nested/second",
				effective: { modelId: "nested/second" },
			});
		}
		expect(readOverrides).toHaveBeenCalled();
		expect(f.settings.getGlobal("task.agentModelOverrides")).toEqual(global);
		expect(sibling.resolveRoleModel("executor")?.id).toBe("first");
		expect(f.session.model).toBe(first);
		f.settings.override("task.agentModelOverrides", { executor: "fixture/first:high" });
		const cleared = await f.controls.setRole({ role: "executor", modelId: null });
		expect(setRole).toHaveBeenLastCalledWith("executor", null);
		expect(cleared.roles.find(role => role.role === "executor")).toMatchObject({
			configured: "fixture/first:high",
			source: "runtime",
			canClear: false,
			effective: { modelId: "first", thinkingLevel: Effort.High },
		});
		cleared.roles[0].configured = "changed";
		expect(f.controls.readRoles().roles[0].configured).toBe("fixture/first:high");
	});

	it("validates exact fields, role/model identities, JSON boundaries and secrets before mutation", async () => {
		const f = await fixture();
		const mutate = vi.spyOn(f.session, "withSdkControlMutation");
		for (const input of [
			{ role: "image", modelId: null },
			{ role: "default", modelId: "fixture/first" },
			{ role: "executor", modelId: "first" },
			{ role: "executor", modelId: "fixture/missing" },
			{ role: "executor", modelId: null, scope: "global" },
		])
			await expect(f.controls.handle("model.role.set", input)).rejects.toMatchObject({ code: "invalid_input" });
		for (const input of [
			{ provider: "fixture", modelId: "first" },
			{ provider: "fixture", modelId: "first", scope: "project" },
			{ provider: "fixture", modelId: "first", scope: "session", ownerId: "forged" },
		])
			await expect(f.controls.handle("model.select", input)).rejects.toMatchObject({ code: "invalid_input" });
		for (const patch of [
			{ unknown: true },
			{ "compaction.enabled": "no" },
			{ temperature: Number.NaN },
			{ "modelProfile.default": profile.name },
			{ "modelProfile.ownership": { version: 1 } },
			{ legacyFallbackTails: { default: ["fixture/first"] } },
			{ modelRoles: { default: "fixture/first" } },
			{ "task.agentModelOverrides": { critic: "fixture/first" } },
			{ "notifications.telegram.enabled": true },
			JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>,
		])
			await expect(f.controls.patchConfig({ scope: "session", patch })).rejects.toBeInstanceOf(SdkPreferenceError);
		for (const patch of [
			{ "auth.apiKey": "hidden" },
			{ modelTags: { tag: { authorization: "hidden" } } },
			{ shellPath: "https://user:password@example.invalid/shell" },
		])
			await expect(f.controls.patchConfig({ scope: "session", patch })).rejects.toMatchObject({
				code: "secret_field_forbidden",
			});
		const accessor = Object.defineProperty({}, "scope", {
			enumerable: true,
			get: () => {
				throw new Error("must not execute");
			},
		});
		await expect(f.controls.handle("config.write", accessor)).rejects.toMatchObject({ code: "invalid_input" });
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		await expect(f.controls.patchConfig({ scope: "session", patch: cyclic })).rejects.toMatchObject({
			code: "invalid_input",
		});
		expect(mutate).not.toHaveBeenCalled();
		expect(f.session.hasSessionAgentModelOverride("executor")).toBe(false);
	});

	it("refuses session ownership settings at every scope and writes nothing", async () => {
		const f = await fixture(true);
		const before = await globalConfig(f);
		for (const patch of [
			{ "session.ownership.mode": "off" },
			{ "session.ownership.mode": "enforce" },
			{ "session.ownership.refuseNonInteractive": false },
			{ "session.ownership": { mode: "off" } },
		]) {
			expect(validateSettingPatch(patch)).toEqual([
				{
					path: Object.keys(patch)[0]!,
					detail:
						"Session ownership settings need operator consent: use gjc config set or the config file, not config.patch.",
				},
			]);
			for (const scope of ["global", "project", "session"] as const)
				await expect(f.controls.patchConfig({ scope, patch })).rejects.toBeInstanceOf(SdkPreferenceError);
		}
		expect(await globalConfig(f)).toEqual(before);
		expect(f.settings.getGlobal("session.ownership.mode")).toBeUndefined();
	});

	it("requires writable durable storage only for explicit durable selections/writes", async () => {
		const f = await fixture();
		await expect(
			f.controls.selectModel({ provider: "fixture", modelId: "first", scope: "global" }),
		).rejects.toMatchObject({ code: "persistence_unavailable" });
		await expect(f.controls.selectProfile({ name: profile.name, scope: "global" })).rejects.toMatchObject({
			code: "persistence_unavailable",
		});
		for (const scope of ["global", "project"] as const)
			await expect(f.controls.patchConfig({ scope, patch: { "compaction.enabled": false } })).rejects.toMatchObject({
				code: "persistence_unavailable",
			});
		const outcome = await f.controls.patchConfig({ scope: "session", patch: { "compaction.enabled": false } });
		expect(outcome).toMatchObject({
			scope: "session",
			durability: "session",
			applied: true,
			application: "settings",
		});
		expect(f.settings.get("compaction.enabled")).toBe(false);
		expect(f.settings.getGlobal("compaction.enabled")).toBe(true);
	});

	for (const durable of [false, true])
		it(`retires session config before initializing a new identity (${durable ? "durable" : "memory"})`, async () => {
			const f = await fixture(durable, false);
			const originalId = f.session.sessionId;
			expect(originalId).toBe(f.session.sessionManager.getSessionId());
			const originalTemperature = f.settings.get("temperature");
			const before = durable ? await globalConfig(f) : undefined;
			await f.controls.patchConfig({
				scope: "session",
				patch: { temperature: 0.9, "compaction.enabled": false },
			});
			let cleanupTemperature: number | undefined;
			const unregister = f.session.registerToolSessionTransitionCleanup(() => {
				cleanupTemperature = f.settings.get("temperature");
			});
			try {
				expect(await f.session.newSession()).toBe(true);
			} finally {
				unregister();
			}
			expect(f.session.sessionId).not.toBe(originalId);
			expect(f.session.sessionId).toBe(f.session.sessionManager.getSessionId());
			expect(cleanupTemperature).toBe(originalTemperature);
			expect(f.settings.hasOverride("temperature")).toBe(false);
			expect(f.settings.hasOverride("compaction.enabled")).toBe(false);
			expect(f.settings.get("temperature")).toBe(originalTemperature);
			expect(f.settings.get("compaction.enabled")).toBe(true);
			expect(() => f.controls.readRoles()).toThrow(expect.objectContaining({ code: "stale_preferences" }));
			if (durable) {
				if (before === undefined) throw new Error("Durable fixture did not capture its original configuration.");
				expect(await globalConfig(f)).toEqual(before);
			}
			const successor = createSdkPreferenceControls(f.session);
			try {
				await successor.patchConfig({ scope: "session", patch: { temperature: 0.6 } });
				expect(f.settings.getOverride("temperature")).toBe(0.6);
			} finally {
				successor.dispose();
			}
			expect(f.settings.hasOverride("temperature")).toBe(false);
		});

	it("restores prior overrides across a real fork transition", async () => {
		const f = await fixture(true, false);
		const originalId = f.session.sessionId;
		expect(originalId).toBe(f.session.sessionManager.getSessionId());
		f.settings.override("temperature", 0.2);
		await f.controls.patchConfig({
			scope: "session",
			patch: { temperature: 0.9, "compaction.enabled": false },
		});
		expect(await f.session.fork()).toBe(true);
		expect(f.session.sessionId).not.toBe(originalId);
		expect(f.session.sessionId).toBe(f.session.sessionManager.getSessionId());
		expect(f.settings.getOverride("temperature")).toBe(0.2);
		expect(f.settings.hasOverride("compaction.enabled")).toBe(false);
		expect(() => f.controls.readRoles()).toThrow(expect.objectContaining({ code: "stale_preferences" }));
	});

	it("restores session overrides when the real AgentSession is disposed", async () => {
		const f = await fixture();
		f.settings.override("temperature", 0.2);
		await f.controls.patchConfig({
			scope: "session",
			patch: { temperature: 0.8, "compaction.enabled": false },
		});
		await f.session.dispose();
		expect(f.settings.getOverride("temperature")).toBe(0.2);
		expect(f.settings.hasOverride("compaction.enabled")).toBe(false);
	});

	it("restores the first prior override after repeated owned writes, not the last SDK value", async () => {
		const f = await fixture();
		f.settings.override("temperature", 0.2);
		f.settings.override("compaction.enabled", true);
		await f.controls.patchConfig({
			scope: "session",
			patch: { temperature: 0.7, "compaction.enabled": false },
		});
		await f.controls.patchConfig({ scope: "session", patch: { temperature: 0.9 } });
		f.settings.override("topP", 0.4);
		f.controls.dispose();
		f.controls.dispose();
		expect(f.settings.getOverride("temperature")).toBe(0.2);
		expect(f.settings.hasOverride("compaction.enabled")).toBe(true);
		expect(f.settings.getOverride("compaction.enabled")).toBe(true);
		expect(f.settings.getOverride("topP")).toBe(0.4);
	});

	it("preserves an explicitly present undefined runtime override", async () => {
		const f = await fixture();
		f.settings.override("browser.screenshotDir", undefined);
		await f.controls.patchConfig({
			scope: "session",
			patch: { "browser.screenshotDir": path.join(f.root, "screenshots") },
		});
		f.controls.dispose();
		expect(f.settings.hasOverride("browser.screenshotDir")).toBe(true);
		expect(f.settings.getOverride("browser.screenshotDir")).toBeUndefined();
	});

	for (const foreign of ["different-value", "same-value", "remove"] as const)
		it(`preserves a newer foreign ${foreign} mutation while restoring other owned paths`, async () => {
			const f = await fixture();
			f.settings.override("temperature", 0.2);
			await f.controls.patchConfig({
				scope: "session",
				patch: { temperature: 0.8, "compaction.enabled": false },
			});
			const ownedRevision = f.settings.getOverrideRevision("temperature");
			if (foreign === "remove") f.settings.clearOverride("temperature");
			else f.settings.override("temperature", foreign === "same-value" ? 0.8 : 0.4);
			const foreignRevision = f.settings.getOverrideRevision("temperature");
			expect(foreignRevision).not.toBe(ownedRevision);
			await f.session.newSession();
			expect(f.settings.getOverrideRevision("temperature")).toBe(foreignRevision);
			expect(f.settings.hasOverride("temperature")).toBe(foreign !== "remove");
			expect(f.settings.getOverride("temperature")).toBe(
				foreign === "remove" ? undefined : foreign === "same-value" ? 0.8 : 0.4,
			);
			expect(f.settings.hasOverride("compaction.enabled")).toBe(false);
		});

	it("transfers an intact path baseline to recreated controls without resurrecting retired writes", async () => {
		const f = await fixture();
		f.settings.override("temperature", 0.2);
		await f.controls.patchConfig({ scope: "session", patch: { temperature: 0.7 } });
		const replacement = createSdkPreferenceControls(f.session);
		try {
			await replacement.patchConfig({ scope: "session", patch: { temperature: 0.9 } });
			f.controls.dispose();
			expect(f.settings.getOverride("temperature")).toBe(0.9);
		} finally {
			replacement.dispose();
		}
		expect(f.settings.getOverride("temperature")).toBe(0.2);
	});

	it("shares path ownership across live sessions using the same Settings instance", async () => {
		const f = await fixture();
		f.settings.override("temperature", 0.2);
		await f.controls.patchConfig({ scope: "session", patch: { temperature: 0.7 } });
		const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(sibling);
		const siblingControls = createSdkPreferenceControls(sibling);
		try {
			await siblingControls.patchConfig({ scope: "session", patch: { temperature: 0.9 } });
			await f.session.newSession();
			expect(f.settings.getOverride("temperature")).toBe(0.9);
		} finally {
			siblingControls.dispose();
		}
		expect(f.settings.getOverride("temperature")).toBe(0.2);
	});

	for (const foreign of ["same-value", "remove"] as const)
		it(`captures a new baseline after foreign ${foreign} intent breaks shared ownership`, async () => {
			const f = await fixture();
			f.settings.override("temperature", 0.2);
			await f.controls.patchConfig({ scope: "session", patch: { temperature: 0.7 } });
			if (foreign === "remove") f.settings.clearOverride("temperature");
			else f.settings.override("temperature", 0.7);
			const replacement = createSdkPreferenceControls(f.session);
			try {
				await replacement.patchConfig({ scope: "session", patch: { temperature: 0.9 } });
				f.controls.dispose();
				expect(f.settings.getOverride("temperature")).toBe(0.9);
			} finally {
				replacement.dispose();
			}
			expect(f.settings.hasOverride("temperature")).toBe(foreign !== "remove");
			expect(f.settings.getOverride("temperature")).toBe(foreign === "remove" ? undefined : 0.7);
		});

	it("restores an installed override when a settings listener synchronously retires its service", async () => {
		const f = await fixture();
		f.settings.override("temperature", 0.2);
		const cleanup = f.settings.onChanged(settingPath => {
			if (settingPath === "temperature") f.controls.dispose();
		});
		try {
			const outcome = await f.controls.patchConfig({ scope: "session", patch: { temperature: 0.8 } });
			expect(outcome).toMatchObject({ applied: false, application: "committed-unapplied", settings: [] });
			expect(f.settings.getOverride("temperature")).toBe(0.2);
		} finally {
			cleanup();
		}
	});

	it("preserves a same-value foreign write made reentrantly during SDK publication", async () => {
		const f = await fixture();
		f.settings.override("temperature", 0.2);
		let changed = false;
		let foreignRevision: symbol | undefined;
		const cleanup = f.settings.onChanged(settingPath => {
			if (settingPath !== "temperature" || changed) return;
			changed = true;
			f.settings.override("temperature", 0.8);
			foreignRevision = f.settings.getOverrideRevision("temperature");
			f.controls.dispose();
		});
		try {
			await f.controls.patchConfig({ scope: "session", patch: { temperature: 0.8 } });
			expect(changed).toBe(true);
			expect(f.settings.getOverride("temperature")).toBe(0.8);
			expect(f.settings.getOverrideRevision("temperature")).toBe(foreignRevision);
		} finally {
			cleanup();
		}
	});

	for (const rollback of ["failed-commit", "explicit"] as const)
		for (const foreign of ["none", "different-value", "same-value", "remove"] as const)
			it(`restores ownership after ${rollback} reload rollback and respects ${foreign} later intent`, async () => {
				const f = await fixture(true);
				f.settings.override("temperature", 0.2);
				await f.controls.patchConfig({ scope: "session", patch: { temperature: 0.8 } });
				const ownedRevision = f.settings.getOverrideRevision("temperature");
				const configPath = path.join(f.agentDir, "config.yml");
				const text = YAML.stringify({ ...(await globalConfig(f)), compaction: { enabled: false } });
				await Bun.write(configPath, text);
				const candidate = await f.settings.stageGlobalConfigReload({ path: configPath, text, identity: text });
				let tentativeRevision: symbol | undefined;
				const commit = () => {
					expect(f.settings.get("compaction.enabled")).toBe(false);
					f.settings.override("temperature", 0.4);
					tentativeRevision = f.settings.getOverrideRevision("temperature");
					expect(tentativeRevision).not.toBe(ownedRevision);
					if (rollback === "failed-commit") throw new Error("reload commit rejected");
				};
				if (rollback === "failed-commit")
					expect(() => f.settings.publishGlobalConfigReload(candidate, commit)).toThrow("reload commit rejected");
				else {
					const publication = f.settings.publishGlobalConfigReload(candidate, commit);
					expect(f.settings.getOverride("temperature")).toBe(0.4);
					publication.rollback();
					publication.finalize();
				}
				expect(f.settings.get("compaction.enabled")).toBe(true);
				expect(f.settings.getOverride("temperature")).toBe(0.8);
				expect(f.settings.getOverrideRevision("temperature")).toBe(ownedRevision);
				if (foreign === "remove") f.settings.clearOverride("temperature");
				else if (foreign !== "none") f.settings.override("temperature", foreign === "same-value" ? 0.8 : 0.6);
				const foreignRevision = f.settings.getOverrideRevision("temperature");
				if (foreign !== "none") {
					expect(foreignRevision).not.toBe(ownedRevision);
					expect(foreignRevision).not.toBe(tentativeRevision);
				}
				f.controls.dispose();
				expect(f.settings.hasOverride("temperature")).toBe(foreign !== "remove");
				expect(f.settings.getOverride("temperature")).toBe(
					foreign === "none" ? 0.2 : foreign === "remove" ? undefined : foreign === "same-value" ? 0.8 : 0.6,
				);
				if (foreign !== "none") expect(f.settings.getOverrideRevision("temperature")).toBe(foreignRevision);
				expect(await Bun.file(configPath).text()).toBe(text);
			});

	it("retirement leaves newer global and project writes intact", async () => {
		const f = await fixture(true);
		await f.controls.patchConfig({ scope: "session", patch: { temperature: 0.9 } });
		await f.controls.patchConfig({ scope: "global", patch: { temperature: 0.4 } });
		await f.controls.patchConfig({ scope: "project", patch: { temperature: 0.6 } });
		const before = await globalConfig(f);
		const projectPath = path.join(f.cwd, ".gjc", "config.yml");
		const projectBefore = await Bun.file(projectPath).text();
		f.controls.dispose();
		expect(f.settings.hasOverride("temperature")).toBe(false);
		expect(f.settings.get("temperature")).toBe(0.4);
		expect(await globalConfig(f)).toEqual(before);
		expect(await Bun.file(projectPath).text()).toBe(projectBefore);
		const next = await Settings.loadForScope({ cwd: f.cwd, agentDir: f.agentDir });
		openedSettings.push(next);
		expect(next.get("temperature")).toBe(0.6);
	});

	it("uses canonical session and global model transactions with real persistence", async () => {
		const f = await fixture(true);
		const temporary = vi.spyOn(f.session, "setModelTemporary");
		const durable = vi.spyOn(f.session, "setDefaultModelSelection");
		const before = await globalConfig(f);
		const sessionPick = await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
		});
		expect(sessionPick).toMatchObject({ scope: "session", durability: "session", applied: true });
		expect(temporary).toHaveBeenCalledWith(
			second,
			undefined,
			expect.objectContaining({ persistAsSessionDefault: true, cause: "user-selection" }),
		);
		expect(durable).not.toHaveBeenCalled();
		expect(f.session.model).toBe(second);
		expect(await globalConfig(f)).toEqual(before);
		const globalPick = await f.controls.selectModel({ provider: "fixture", modelId: "first", scope: "global" });
		expect(globalPick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(durable).toHaveBeenCalledWith(
			first,
			undefined,
			expect.objectContaining({ onBeforeMutation: expect.any(Function) }),
		);
		expect((await globalConfig(f)).modelRoles).toMatchObject({ default: expect.stringContaining("fixture/first") });
		expect(f.session.model).toBe(first);
		expect(f.session.getConfiguredModelChain("default")?.[0]).toContain("fixture/first");
	});

	it("rejects preserveGlobalProfile outside session scope and with invalid values", async () => {
		const f = await fixture(true);
		const before = await globalConfig(f);
		const invalidInputs = [
			{ provider: "fixture", modelId: "nested/second", scope: "global", preserveGlobalProfile: true },
			{ provider: "fixture", modelId: "nested/second", scope: "global", preserveGlobalProfile: false },
			{ provider: "fixture", modelId: "nested/second", scope: "session", preserveGlobalProfile: "true" },
			{
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
				extra: true,
			},
		];
		for (const input of invalidInputs)
			await expect(f.controls.selectModel(input as never)).rejects.toMatchObject({ code: "invalid_input" });
		expect(await globalConfig(f)).toEqual(before);
		expect(f.session.model).toBe(first);
	});

	it("keeps the shared global profile and roles while resuming a different session-local model", async () => {
		const f = await fixture(true);
		const firstProfile = firstDefaultProfile;
		installProfiles(f, firstProfile);
		await f.controls.patchConfig({ scope: "global", patch: { defaultThinkingLevel: Effort.High } });
		const profilePick = await f.controls.selectProfile({ name: firstProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(f.session.getActiveModelProfile()).toBe(firstProfile.name);
		expect(f.session.model).toBe(first);
		const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(sibling);
		sibling.setActiveModelProfile(firstProfile.name, true);
		const readSibling = () => ({
			model: sibling.model,
			profile: sibling.getActiveModelProfile(),
			overrides: sibling.getAgentModelOverrides(),
			executor: sibling.resolveRoleModelWithThinking("executor"),
			planner: sibling.resolveRoleModelWithThinking("planner"),
			default: sibling.resolveRoleModelWithThinking("default"),
			defaultSelector: sibling.getSessionDefaultModelSelector(),
		});
		const siblingBefore = readSibling();
		expect(siblingBefore.executor).toMatchObject({ model: first, thinkingLevel: Effort.Low });
		expect(siblingBefore.planner).toMatchObject({ model: second, thinkingLevel: Effort.High });
		expect(siblingBefore.overrides).toMatchObject({
			executor: "fixture/first:low",
			planner: "fixture/nested/second:high",
		});
		await f.session.sessionManager.flush();
		const configPath = path.join(f.agentDir, "config.yml");
		const configText = await Bun.file(configPath).text();
		const ownership = readDurableModelProfileOwnership(f.settings);
		const globalBefore = await globalConfig(f);
		const runtimeBefore = {
			profile: f.settings.get("modelProfile.default"),
			modelRoles: f.settings.getOverride("modelRoles"),
			agentModelOverrides: f.settings.getOverride("task.agentModelOverrides"),
			thinking: f.settings.getOverride("defaultThinkingLevel"),
			globalModelRoles: f.settings.getGlobal("modelRoles"),
			globalAgentOverrides: f.settings.getGlobal("task.agentModelOverrides"),
			globalThinking: f.settings.getGlobal("defaultThinkingLevel"),
		};
		expect(runtimeBefore.profile).toBe(firstProfile.name);
		expect(runtimeBefore.agentModelOverrides).toMatchObject({
			executor: "fixture/first:low",
			planner: "fixture/nested/second:high",
		});
		expect(runtimeBefore.globalThinking).toBe(Effort.High);
		const temporary = vi.spyOn(f.session, "setModelTemporary");
		const usage = f.settings.getStorage();
		if (!usage) throw new Error("Expected shared model usage storage");
		const usageBefore = usage.getModelUsageOrder();
		using recordUsage = vi.spyOn(usage, "recordModelUsage");
		const canonicalRevision = f.session.getUserCanonicalVariantSelection().revision;
		const result = await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(result).toMatchObject({ scope: "session", durability: "session", applied: true });
		expect(result).not.toHaveProperty("committedVersion");
		expect(temporary).toHaveBeenCalledWith(
			second,
			undefined,
			expect.objectContaining({
				persistAsSessionDefault: true,
				cause: "user-selection",
				preserveGlobalProfile: true,
			}),
		);
		expect(f.session.model).toBe(second);
		expect(f.session.getActiveModelProfile()).toBe(firstProfile.name);
		expect(f.session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			entries: [expect.stringContaining("fixture/nested/second")],
			origin: "model_selection",
		});
		const branch = f.session.sessionManager.getBranch();
		expect(branch.findLastIndex(entry => entry.type === "configured_model_chain")).toBeLessThan(
			branch.findLastIndex(entry => entry.type === "model_change" && (entry.role ?? "default") === "default"),
		);
		expect(f.session.getUserCanonicalVariantSelection().revision).toBeGreaterThan(canonicalRevision);
		expect(recordUsage).not.toHaveBeenCalled();
		expect(usage.getModelUsageOrder()).toEqual(usageBefore);
		await f.session.sessionManager.flush();
		expect(await Bun.file(configPath).text()).toBe(configText);
		expect(await globalConfig(f)).toEqual(globalBefore);
		expect(readDurableModelProfileOwnership(f.settings)).toEqual(ownership);
		expect({
			profile: f.settings.get("modelProfile.default"),
			modelRoles: f.settings.getOverride("modelRoles"),
			agentModelOverrides: f.settings.getOverride("task.agentModelOverrides"),
			thinking: f.settings.getOverride("defaultThinkingLevel"),
			globalModelRoles: f.settings.getGlobal("modelRoles"),
			globalAgentOverrides: f.settings.getGlobal("task.agentModelOverrides"),
			globalThinking: f.settings.getGlobal("defaultThinkingLevel"),
		}).toEqual(runtimeBefore);
		expect(readSibling()).toEqual(siblingBefore);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.newSession();
		expect(f.session.model).toBe(first);
		expect(f.session.getActiveModelProfile()).toBe(firstProfile.name);
		expect(f.session.getSessionDefaultModelSelector()).toContain("fixture/first");
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: first,
			thinkingLevel: Effort.Low,
		});
		expect(f.session.resolveRoleModelWithThinking("planner")).toMatchObject({
			model: second,
			thinkingLevel: Effort.High,
		});
		expect({
			profile: f.settings.get("modelProfile.default"),
			modelRoles: f.settings.getOverride("modelRoles"),
			agentModelOverrides: f.settings.getOverride("task.agentModelOverrides"),
			thinking: f.settings.getOverride("defaultThinkingLevel"),
			globalModelRoles: f.settings.getGlobal("modelRoles"),
			globalAgentOverrides: f.settings.getGlobal("task.agentModelOverrides"),
			globalThinking: f.settings.getGlobal("defaultThinkingLevel"),
		}).toEqual(runtimeBefore);
		expect(readSibling()).toEqual(siblingBefore);
		expect(await Bun.file(configPath).text()).toBe(configText);
		expect(await globalConfig(f)).toEqual(globalBefore);
		expect(readDurableModelProfileOwnership(f.settings)).toEqual(ownership);
		const { session, manager: reopenedManager, settings: reopenedSettings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(second);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
			expect(session.getConfiguredModelChainState("default")).toMatchObject({
				entries: [expect.stringContaining("fixture/nested/second")],
				origin: "model_selection",
			});
			expect(reopenedSettings.get("modelProfile.default")).toBe(firstProfile.name);
			expect(readDurableModelProfileOwnership(reopenedSettings)).toEqual(ownership);
			expect(reopenedSettings.getGlobal("modelRoles")).toEqual(runtimeBefore.globalModelRoles);
			expect(reopenedSettings.getGlobal("task.agentModelOverrides")).toEqual(runtimeBefore.globalAgentOverrides);
			expect(reopenedSettings.getGlobal("defaultThinkingLevel")).toBe(runtimeBefore.globalThinking);
			expect(await Bun.file(configPath).text()).toBe(configText);
		} finally {
			await session.dispose();
			await reopenedManager.close();
			await reopenedSettings.close();
		}
	});

	it("restores the durable global profile and roles after a preserved pick on a bare SDK session starts a new session", async () => {
		const f = await fixture(true);
		const firstProfile = firstDefaultProfile;
		installProfiles(f, firstProfile);
		const profilePick = await f.controls.selectProfile({ name: firstProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		await f.settings.flush();
		const bareSettings = await Settings.loadForScope({ cwd: f.cwd, agentDir: f.agentDir });
		openedSettings.push(bareSettings);
		const bareSession = createSession(bareSettings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(bareSession);
		const controls = createSdkPreferenceControls(bareSession);
		try {
			expect(bareSession.getActiveModelProfile()).toBeUndefined();
			const result = await controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
			expect(result).toMatchObject({ scope: "session", durability: "session", applied: true });
			expect(bareSession.model).toBe(second);
			await bareSession.newSession();
			expect(bareSession.model).toBe(first);
			expect(bareSession.getActiveModelProfile()).toBe(firstProfile.name);
			expect(bareSession.getSessionDefaultModelSelector()).toContain("fixture/first");
			expect(bareSession.resolveRoleModelWithThinking("executor")).toMatchObject({
				model: first,
				thinkingLevel: Effort.Low,
			});
			expect(bareSession.resolveRoleModelWithThinking("planner")).toMatchObject({
				model: second,
				thinkingLevel: Effort.High,
			});
			expect(bareSettings.get("modelProfile.default")).toBe(firstProfile.name);
		} finally {
			controls.dispose();
		}
	});

	it("restores the durable global profile after reopening a preserved pick and starting a new session", async () => {
		const f = await fixture(true);
		const firstProfile = firstDefaultProfile;
		installProfiles(f, firstProfile);
		const profilePick = await f.controls.selectProfile({ name: firstProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		const result = await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(result).toMatchObject({ scope: "session", durability: "session", applied: true });
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const { session, manager: reopenedManager, settings: reopenedSettings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(second);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
			expect(session.getConfiguredModelChainState("default")).toMatchObject({
				entries: [expect.stringContaining("fixture/nested/second")],
				origin: "model_selection",
			});
			await session.newSession();
			expect(session.model).toBe(first);
			expect(session.getActiveModelProfile()).toBe(firstProfile.name);
			expect(session.getSessionDefaultModelSelector()).toContain("fixture/first");
			expect(session.resolveRoleModelWithThinking("executor")).toMatchObject({
				model: first,
				thinkingLevel: Effort.Low,
			});
			expect(session.resolveRoleModelWithThinking("planner")).toMatchObject({
				model: second,
				thinkingLevel: Effort.High,
			});
			expect(reopenedSettings.get("modelProfile.default")).toBe(firstProfile.name);
		} finally {
			await session.dispose();
			await reopenedManager.close();
			await reopenedSettings.close();
		}
	});

	for (const source of ["profile", "second chain entry", "unsuffixed default"] as const) {
		it(`persists the restored thinking choice from the ${source} across direct reopen`, async () => {
			const f = await fixture(true);
			if (source === "profile") {
				installProfiles(f, firstDefaultProfile);
				await f.controls.selectProfile({ name: firstDefaultProfile.name, scope: "global" });
			} else {
				const chain =
					source === "second chain entry"
						? ["fixture/nested/second:medium", "fixture/first:high"]
						: ["fixture/first"];
				await f.controls.writeModelDefaults({ roles: [{ target: "modelRoles", role: "default", chain }] });
			}
			await f.controls.patchConfig({ scope: "global", patch: { defaultThinkingLevel: Effort.Low } });
			await f.controls.selectModel({
				provider: "fixture",
				modelId: second.id,
				scope: "session",
				preserveGlobalProfile: true,
			});
			if (source === "second chain entry") {
				vi.spyOn(f.registry, "getAvailable").mockReturnValue([first]);
				vi.spyOn(f.registry, "getAll").mockReturnValue([first]);
			}
			await expect(f.session.newSession()).resolves.toBe(true);
			const inherited = source === "unsuffixed default";
			const expected = inherited ? Effort.Low : Effort.High;
			expect(f.session.model).toBe(first);
			expect(f.session.thinkingLevel).toBe(expected);
			expect(f.settings.getGlobal("defaultThinkingLevel")).toBe(Effort.Low);
			const change = f.session.sessionManager.getBranch().findLast(entry => entry.type === "thinking_level_change");
			expect(change?.thinkingLevel).toBe(inherited ? ThinkingLevel.Inherit : Effort.High);
			await f.session.sessionManager.ensureOnDisk();
			await f.session.sessionManager.flush();
			const file = f.session.sessionFile;
			if (!file) throw new Error("Expected durable successor session file");
			const { session, manager, settings } = await reopenSession(f, file);
			try {
				expect(session.model).toBe(first);
				expect(manager.getSessionId()).toBe(f.session.sessionManager.getSessionId());
				expect(session.thinkingLevel).toBe(expected);
			} finally {
				await session.dispose();
				await manager.close();
				await settings.close();
			}
		});
	}

	it("restores the Settings default on direct reopen after a preserved pick starts a new session", async () => {
		const f = await fixture(true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		const pick = await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(pick).toMatchObject({ scope: "session", durability: "session", applied: true });
		expect(f.session.model).toBe(second);
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			entries: [expect.stringContaining("fixture/nested/second")],
			origin: "model_selection",
			identity: "session-local-preserved-global-profile",
		});
		await f.session.newSession();
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).toBe("fixture/first");
		const successorEntries = f.session.getConfiguredModelChainState("default")?.entries ?? [];
		expect(successorEntries.some(entry => entry.includes("fixture/nested/second"))).toBe(false);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable successor session file");
		await f.session.sessionManager.ensureOnDisk();
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(first);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/first");
			const entries = session.getConfiguredModelChainState("default")?.entries ?? [];
			expect(entries.some(entry => entry.includes("fixture/nested/second"))).toBe(false);
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("records a preserved selection's thinking change once in the staged publication", async () => {
		const f = await fixture(true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.setModelTemporary(second, Effort.High, {
			persistAsSessionDefault: true,
			cause: "user-selection",
			preserveGlobalProfile: true,
		});
		expect(f.session.model).toBe(second);
		expect(f.session.thinkingLevel).toBe(Effort.High);
		const branch = f.session.sessionManager.getBranch();
		expect(
			branch.filter(entry => entry.type === "thinking_level_change" && entry.thinkingLevel === Effort.High),
		).toHaveLength(1);
		expect(
			branch.filter(
				entry =>
					entry.type === "configured_model_chain" && entry.identity === "session-local-preserved-global-profile",
			),
		).toHaveLength(1);
		expect(
			branch.filter(
				entry =>
					entry.type === "model_change" && entry.role === "default" && entry.model === "fixture/nested/second",
			),
		).toHaveLength(1);
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(second);
			expect(session.thinkingLevel).toBe(Effort.High);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("keeps the explicit transcript unchanged when the staged selection write stops after its marker", async () => {
		const f = await fixture(true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const originalWriteSync = fsSync.writeSync;
		let wroteMarker = false;
		const writeSpy = vi.spyOn(fsSync, "writeSync").mockImplementation(((...args: unknown[]) => {
			const [fd, buffer, ...rest] = args;
			const text =
				typeof buffer === "string"
					? buffer
					: Buffer.from(
							(buffer as Uint8Array).buffer,
							(buffer as Uint8Array).byteOffset,
							(buffer as Uint8Array).byteLength,
						).toString("utf8");
			if (text.includes('"identity":"session-local-preserved-global-profile"')) {
				wroteMarker = true;
				return (originalWriteSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
			}
			if (wroteMarker) {
				const error = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
				error.code = "ENOSPC";
				throw error;
			}
			return (originalWriteSync as (...args: unknown[]) => number)(fd, buffer, ...rest);
		}) as unknown as typeof fsSync.writeSync);
		try {
			await expect(
				f.controls.selectModel({
					provider: "fixture",
					modelId: "nested/second",
					scope: "session",
					preserveGlobalProfile: true,
				}),
			).rejects.toMatchObject({ code: "preference_failed" });
		} finally {
			writeSpy.mockRestore();
		}
		expect(wroteMarker).toBe(true);
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(f.session.getConfiguredModelChainState("default")?.entries ?? []).not.toContainEqual(
			expect.stringContaining("fixture/nested/second"),
		);
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(first);
			expect(session.getSessionDefaultModelSelector() ?? "").not.toContain("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("rejects a managed capacity pre-check without changing live, resident, or resumed state", async () => {
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(() => {
				throw new Error("content_too_large");
			});
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(() => {
				throw new Error("content_too_large");
			});
		try {
			await expect(
				f.controls.selectModel({
					provider: "fixture",
					modelId: "nested/second",
					scope: "session",
					preserveGlobalProfile: true,
				}),
			).rejects.toMatchObject({ code: "preference_failed" });
		} finally {
			appendSpy.mockRestore();
			replaceSpy.mockRestore();
		}
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(f.session.getConfiguredModelChainState("default")?.entries ?? []).not.toContainEqual(
			expect.stringContaining("fixture/nested/second"),
		);
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		await f.session.sessionManager.flush();
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(first);
			expect(session.getSessionDefaultModelSelector() ?? "").not.toContain("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("reports a managed committed-outcome uncertainty and restores the previous resume model", async () => {
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const originalAppend = ManagedSessionDescendantStore.prototype.appendExpectedSync;
		const originalReplace = ManagedSessionDescendantStore.prototype.replaceExpectedIdentitySync;
		let failed = false;
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalAppend>
			) {
				const receipt = originalAppend.apply(this, args);
				if (!failed) {
					failed = true;
					throw new ManagedCommittedMutationError(
						"append",
						new ManagedAppendNoSpaceError(managedIdentityFromStore(this, args[0])),
					);
				}
				return receipt;
			});
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalReplace>
			) {
				const receipt = originalReplace.apply(this, args);
				if (!failed) {
					failed = true;
					throw new ManagedCommittedMutationError(
						"replace",
						new ManagedAppendNoSpaceError(managedIdentityFromStore(this, args[0])),
					);
				}
				return receipt;
			});
		let result: Awaited<ReturnType<SdkPreferenceControls["selectModel"]>>;
		try {
			result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
		} finally {
			appendSpy.mockRestore();
			replaceSpy.mockRestore();
		}
		expect(failed).toBe(true);
		expect(result).toMatchObject({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			durability: "unknown",
			applied: false,
			application: "recovery-required",
		});
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(f.session.getConfiguredModelChainState("default")?.entries ?? []).not.toContainEqual(
			expect.stringContaining("fixture/nested/second"),
		);
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		await f.session.sessionManager.flush();
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(first);
			expect(session.getSessionDefaultModelSelector() ?? "").not.toContain("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("does not retarget a pending default selection to a prepared successor", async () => {
		const f = await fixture(true);
		const owner = f.session.sessionManager;
		owner.resetLeaf();
		const successor = await owner.prepareNewSession();
		const pending = owner.stageDefaultModelSelection("fixture/nested/second", undefined);
		owner.commitPreparedNewSession(successor);
		await expect(pending).rejects.toThrow("Default model selection target changed before staging");
		expect(owner.getLeafId()).toBeNull();
	});

	it("does not retarget a pending default selection to a reset root", async () => {
		const f = await fixture(true);
		const owner = f.session.sessionManager;
		owner.appendMessage({ role: "user", content: "before reset", timestamp: 2 });
		await owner.flush();
		const pending = owner.stageDefaultModelSelection("fixture/nested/second", undefined);
		owner.resetLeaf();
		await expect(pending).rejects.toThrow("Default model selection target changed before staging");
		expect(owner.getLeafId()).toBeNull();
	});

	it.skipIf(process.platform === "win32")("refuses a cold promotion when a rewrite queues after staging", async () => {
		const f = await fixture(true);
		await activateCold(f);
		const owner = f.session.sessionManager;
		const stage = await owner.stageDefaultModelSelection("fixture/nested/second", undefined);
		const rewrite = owner.rewriteEntries();
		try {
			// No await: the queue changed, but the resident revisions and inode have not.
			expect(stage.boundedCold).toBe(true);
			expect(owner.promoteDefaultModelSelection(stage)).toEqual({ kind: "not_promoted" });
		} finally {
			await Promise.all([rewrite, owner.discardDefaultModelSelectionStage(stage)]);
		}
	});

	it
		.skipIf(process.platform === "win32")
		.each(["directory fsync", "queued rewrite and directory fsync", "detached predecessor mutation"] as const)(
		"reports a cold file preserved selection as committed-unapplied after %s failure",
		async failure => {
			const f = await fixture(true);
			await f.controls.writeModelDefaults({
				roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
			});
			await activateCold(f);
			const sessionFile = f.session.sessionFile;
			if (!sessionFile) throw new Error("Expected durable session file");
			const directory = fsSync.statSync(path.dirname(sessionFile), { bigint: true });
			const owner = f.session.sessionManager;
			using discard = vi.spyOn(owner, "discardDefaultModelSelectionStage");
			const originalStage = owner.stageDefaultModelSelection.bind(owner);
			using stage = vi.spyOn(owner, "stageDefaultModelSelection");
			let rewritePrepared = false;
			if (failure === "queued rewrite and directory fsync") {
				stage.mockImplementationOnce(async (...args) => {
					const prepared = Promise.withResolvers<void>();
					const release = Promise.withResolvers<void>();
					const previous = SessionManagerTestHooks.beforeRewriteFence;
					SessionManagerTestHooks.beforeRewriteFence = async () => {
						rewritePrepared = true;
						prepared.resolve();
						await release.promise;
					};
					const rewrite = owner.rewriteEntries();
					const timeout = setTimeout(() => prepared.reject(new Error("Rewrite did not prepare")), 2_000);
					try {
						await Promise.race([prepared.promise, rewrite]);
						// Start staging while the rewrite has temporarily hydrated the cold
						// view. It must snapshot the new inode after retirement, not before.
						const staging = originalStage(...args);
						release.resolve();
						return await staging;
					} finally {
						clearTimeout(timeout);
						SessionManagerTestHooks.beforeRewriteFence = previous;
						release.resolve();
						await rewrite;
					}
				});
			}
			const before = await Bun.file(sessionFile).text();
			let detached: string | undefined;
			const realExactReplace = native.exactReplacePath;
			const realFsyncSync = fsSync.fsyncSync;
			let replaced = false;
			let failedDirectoryFsync = false;
			const replaceSpy = vi.spyOn(native, "exactReplacePath").mockImplementation((source, target, from, to) => {
				if (target === sessionFile && failure === "detached predecessor mutation") {
					// An existing writer holds the predecessor open across the exchange.
					const fd = fsSync.openSync(target, "a");
					try {
						fsSync.renameSync(target, `${source}.previous`);
						fsSync.renameSync(source, target);
						fsSync.renameSync(`${source}.previous`, source);
						fsSync.writeSync(fd, "foreign suffix\n");
					} finally {
						fsSync.closeSync(fd);
					}
					detached = source;
					replaced = true;
					return { ok: false, code: "identity_mismatch", detachedPath: source, retainedUnknownPath: target };
				}
				const outcome = realExactReplace(source, target, from, to);
				if (target === sessionFile && outcome.ok) replaced = true;
				return outcome;
			});
			const fsyncSpy = vi.spyOn(fsSync, "fsyncSync").mockImplementation((fd: number) => {
				if (replaced && !failedDirectoryFsync && failure !== "detached predecessor mutation") {
					const stat = fsSync.fstatSync(fd, { bigint: true });
					if (stat.isDirectory() && stat.dev === directory.dev && stat.ino === directory.ino) {
						failedDirectoryFsync = true;
						throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
					}
				}
				return realFsyncSync(fd);
			});
			const result = await f.controls
				.selectModel({
					provider: "fixture",
					modelId: "nested/second",
					scope: "session",
					preserveGlobalProfile: true,
				})
				.finally(() => {
					fsyncSpy.mockRestore();
					replaceSpy.mockRestore();
				});
			expect(replaced).toBe(true);
			if (failure === "queued rewrite and directory fsync") expect(rewritePrepared).toBe(true);
			if (failure === "detached predecessor mutation") {
				expect(failedDirectoryFsync).toBe(false);
				if (!detached) throw new Error("Expected the detached predecessor");
				expect(await Bun.file(detached).text()).toBe(`${before}foreign suffix\n`);
				expect(await Bun.file(sessionFile).text()).not.toContain("foreign suffix");
			} else expect(failedDirectoryFsync).toBe(true);
			expect(discard).not.toHaveBeenCalled();
			expect(result).toMatchObject({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				durability: "session",
				applied: false,
				application: "committed-unapplied",
			});
			expect(result).not.toHaveProperty("committedVersion");
			expect(f.session.sessionLifecycle.disposed).toBe(true);
			const { session, manager, settings } = await reopenSession(f, sessionFile);
			try {
				expect(session.model).toBe(second);
				expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
			} finally {
				await session.dispose();
				await manager.close();
				await settings.close();
			}
		},
	);

	it.each([
		"switch",
		"prepared fork",
		"prepared branch",
		"fork",
		"branch",
	] as const)("binds preserved selections to the verified explicit successor after %s", async operation => {
		const f = await fixture(true);
		const owner = f.session.sessionManager;
		const source = owner.getSessionFile();
		const leaf = owner.getLeafId();
		if (!source || !leaf) throw new Error("Expected durable session with a leaf");
		const before = await Bun.file(source).text();
		if (operation === "switch") {
			const copy = path.join(path.dirname(source), "switch.jsonl");
			await fs.copyFile(source, copy);
			await owner.setSessionFile(copy);
		} else if (operation === "fork") await owner.fork();
		else if (operation === "branch") owner.createBranchedSession(leaf);
		else {
			const prepared =
				operation === "prepared fork" ? await owner.prepareFork() : await owner.prepareBranchedSession(leaf);
			if (!prepared) throw new Error("Expected prepared successor");
			owner.commitPreparedNewSession(prepared);
		}
		const file = owner.getSessionFile();
		if (!file || file === source) throw new Error("Expected a different transcript");
		const stage = () =>
			owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
				appendTemporaryModelChange: false,
				appendThinkingLevel: true,
				configuredDefaultChain: ["fixture/nested/second"],
				preserveGlobalProfile: true,
			});
		expect(owner.promoteDefaultModelSelection(await stage())).toEqual({ kind: "promoted" });
		const published = await Bun.file(file).text();
		expect(published).toContain('"model":"fixture/nested/second"');
		const peer = '{"type":"model_change","id":"peer","parentId":null,"role":"default","model":"fixture/first"}\n';
		await fs.appendFile(file, peer);
		await expect(stage()).rejects.toThrow("session_transcript_changed_before_repair");
		expect(await Bun.file(file).text()).toBe(published + peer);
		expect(await Bun.file(source).text()).toBe(before);
	});

	it("does not adopt a peer append between fork preparation and commit", async () => {
		const f = await fixture(true);
		const owner = f.session.sessionManager;
		const prepared = await owner.prepareFork();
		if (!prepared?.sessionFile) throw new Error("Expected a published fork");
		await fs.appendFile(prepared.sessionFile, '{"type":"custom","id":"peer","customType":"external"}\n');
		const changed = await Bun.file(prepared.sessionFile).text();
		owner.commitPreparedNewSession(prepared);
		await expect(
			owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
				appendThinkingLevel: true,
				preserveGlobalProfile: true,
			}),
		).rejects.toThrow("session_transcript_changed_before_repair");
		expect(await Bun.file(prepared.sessionFile).text()).toBe(changed);
	});

	it("restores the plain transcript baseline with a captured state snapshot", async () => {
		const storage = new MemorySessionStorage();
		const f = await fixture(false);
		const owner = SessionManager.create(f.cwd, path.join(f.root, "sessions"), storage);
		try {
			owner.appendMessage({ role: "user", content: "before snapshot", timestamp: 1 });
			await owner.ensureOnDisk();
			const source = owner.getSessionFile();
			if (!source) throw new Error("Expected durable session file");
			const snapshot = owner.captureState();
			const successor = path.join(path.dirname(source), "successor.jsonl");
			storage.writeTextSync(successor, storage.readTextSync(source));
			await owner.setSessionFile(successor);
			owner.restoreState(snapshot);
			expect(owner.getSessionFile()).toBe(source);
			const stage = () =>
				owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
					appendTemporaryModelChange: false,
					appendThinkingLevel: true,
					configuredDefaultChain: ["fixture/nested/second"],
					preserveGlobalProfile: true,
				});
			expect(owner.promoteDefaultModelSelection(await stage())).toEqual({ kind: "promoted" });
		} finally {
			await owner.close();
		}
	});

	function deleteManagedFixtureTranscript(owner: SessionManager, file: string) {
		return deleteSessionTranscript(file, {
			expectedSessionId: owner.getSessionId(),
			expectedIdentity: captureTranscriptDeleteIdentity(file),
			managed: true,
			owner: { surface: "sdk" },
		});
	}

	it.each(["success", "failure"] as const)("releases the temporary cold rollback owner on %s", async outcome => {
		if (process.platform === "win32") return;
		const f = await fixture(true, true, undefined, undefined, true);
		await activateCold(f);
		const owner = f.session.sessionManager;
		const file = owner.getSessionFile()!;
		const snapshot = await owner.captureRollbackState();
		expect(snapshot.coldRestoreFile).toBe(file);
		if (outcome === "failure") {
			const previous = SessionManagerTestHooks.beforeColdRollbackCommit;
			SessionManagerTestHooks.beforeColdRollbackCommit = () => {
				throw new Error("injected rollback refusal");
			};
			try {
				await expect(owner.restoreRollbackState(snapshot)).rejects.toThrow("injected rollback refusal");
			} finally {
				SessionManagerTestHooks.beforeColdRollbackCommit = previous;
			}
		} else await owner.restoreRollbackState(snapshot);
		expect(await owner.closeStrict()).toEqual({ kind: "closed" });
		expect((await deleteManagedFixtureTranscript(owner, file)).transcriptCommitted).toBe(true);
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it.each(["hot", "cold"] as const)("blocks %s managed selection during verified deletion", async mode => {
		if (mode === "cold" && process.platform === "win32") return;
		const previousMode = SessionOwnershipTestHooks.mode;
		const previousRelease = ManagedSessionScopeTestHooks.beforeManagedLockRelease;
		SessionOwnershipTestHooks.mode = "off";
		try {
			const f = await fixture(true, true, undefined, undefined, true);
			const owner = f.session.sessionManager;
			if (mode === "cold") await activateCold(f);
			else owner.setSessionMemoryMode("off");
			const file = owner.getSessionFile()!;
			const before = await Bun.file(file).text();
			const leaf = owner.getLeafId();
			const stage = await owner.stageDefaultModelSelection("fixture/nested/second", Effort.High);
			expect(stage.boundedCold).toBe(mode === "cold");
			let result: ReturnType<typeof owner.promoteDefaultModelSelection> | undefined;
			ManagedSessionScopeTestHooks.beforeManagedLockRelease = async () => {
				result ??= owner.promoteDefaultModelSelection(stage);
			};
			try {
				await expect(deleteManagedFixtureTranscript(owner, file)).rejects.toThrow("live session manager");
			} finally {
				ManagedSessionScopeTestHooks.beforeManagedLockRelease = previousRelease;
			}
			expect(result).toMatchObject({
				kind: "not_promoted",
				error: expect.any(ManagedSessionDeletionInProgressError),
			});
			expect(await Bun.file(file).text()).toBe(before);
			expect(owner.getLeafId()).toBe(leaf);
			expect(f.session.model).toBe(first);
			expect(owner.hasUncertainTranscriptWrite()).toBe(false);
			expect(owner.getLatchedPersistenceFailure()).toBeUndefined();
			expect(owner.promoteDefaultModelSelection(stage)).toEqual({ kind: "promoted" });
			expect(await Bun.file(file).text()).toContain('"model":"fixture/nested/second"');
		} finally {
			SessionOwnershipTestHooks.mode = previousMode;
		}
	});

	it("restores the plain transcript baseline with a cold rollback snapshot", async () => {
		const f = await fixture(true);
		await activateCold(f);
		const owner = f.session.sessionManager;
		const source = owner.getSessionFile();
		if (!source) throw new Error("Expected durable session file");
		const snapshot = await owner.captureRollbackState();
		if (!snapshot.coldRestoreFile) throw new Error("Expected a cold rollback snapshot");
		const successor = path.join(path.dirname(source), "cold-successor.jsonl");
		await fs.copyFile(source, successor);
		await owner.setSessionFile(successor);
		await owner.restoreRollbackState(snapshot);
		expect(owner.getSessionFile()).toBe(source);
		const stage = () =>
			owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
				appendTemporaryModelChange: false,
				appendThinkingLevel: true,
				configuredDefaultChain: ["fixture/nested/second"],
				preserveGlobalProfile: true,
			});
		expect(owner.promoteDefaultModelSelection(await stage())).toEqual({ kind: "promoted" });
	});

	it("refuses a preserved selection after a peer edit between snapshot capture and restore", async () => {
		const storage = new MemorySessionStorage();
		const f = await fixture(false);
		const owner = SessionManager.create(f.cwd, path.join(f.root, "sessions"), storage);
		try {
			owner.appendMessage({ role: "user", content: "before snapshot", timestamp: 1 });
			await owner.ensureOnDisk();
			const source = owner.getSessionFile();
			if (!source) throw new Error("Expected durable session file");
			const snapshot = owner.captureState();
			const successor = path.join(path.dirname(source), "successor.jsonl");
			storage.writeTextSync(successor, storage.readTextSync(source));
			await owner.setSessionFile(successor);
			const peer = '{"type":"custom","id":"peer","customType":"external"}\n';
			storage.writeTextSync(source, storage.readTextSync(source) + peer);
			owner.restoreState(snapshot);
			await expect(
				owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
					appendTemporaryModelChange: false,
					appendThinkingLevel: true,
					configuredDefaultChain: ["fixture/nested/second"],
					preserveGlobalProfile: true,
				}),
			).rejects.toThrow("session_transcript_changed_before_repair");
			expect(storage.readTextSync(source).endsWith(peer)).toBe(true);
		} finally {
			await owner.close();
		}
	});

	it("rejects a same-tick same-size peer change after an ordinary memory append", async () => {
		const storage = new MemorySessionStorage();
		const f = await fixture(false);
		const owner = SessionManager.create(f.cwd, path.join(f.root, "sessions"), storage);
		try {
			owner.appendMessage({ role: "user", content: "before selection", timestamp: 1 });
			await owner.ensureOnDisk();
			const file = owner.getSessionFile()!;
			using _clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
			owner.appendMessage({ role: "user", content: "ordinary append", timestamp: 2 });
			await owner.flush();
			const after = storage.readTextSync(file);
			expect(after).toContain("ordinary append");
			const peer = after.replace("ordinary append", "external append");
			storage.writeTextSync(file, peer);
			await expect(
				owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
					appendThinkingLevel: true,
					preserveGlobalProfile: true,
				}),
			).rejects.toThrow("session_transcript_changed_before_repair");
			expect(storage.readTextSync(file)).toBe(peer);
		} finally {
			await owner.close();
		}
	});

	it("requires exact publication for preserved selections on non-cold custom storage", async () => {
		const storage = new MemorySessionStorage();
		const f = await fixture(false);
		const owner = SessionManager.create(f.cwd, path.join(f.root, "sessions"), storage);
		try {
			owner.appendMessage({ role: "user", content: "before selection", timestamp: 1 });
			await owner.ensureOnDisk();
			const file = owner.getSessionFile();
			if (!file) throw new Error("Expected durable session file");
			const stage = () =>
				owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
					appendTemporaryModelChange: false,
					appendThinkingLevel: true,
					configuredDefaultChain: ["fixture/nested/second"],
					preserveGlobalProfile: true,
				});
			{
				using exact = vi.spyOn(storage, "replaceExactSync");
				expect(owner.promoteDefaultModelSelection(await stage())).toEqual({ kind: "promoted" });
				expect(exact).toHaveBeenCalledTimes(1);
			}
			owner.appendMessage({ role: "user", content: "ordinary append", timestamp: 2 });
			expect(owner.promoteDefaultModelSelection(await stage())).toEqual({ kind: "promoted" });
			owner.appendMessage({ role: "user", content: "after selection", timestamp: 3 });
			expect(owner.promoteDefaultModelSelection(await stage())).toEqual({ kind: "promoted" });
			const published = storage.readTextSync(file);
			expect(published).toContain('"model":"fixture/nested/second"');
			expect(published).toContain("ordinary append");
			expect(published).toContain("after selection");
			Object.defineProperty(storage, "replaceExactSync", { value: undefined, configurable: true });
			await expect(stage()).rejects.toThrow("Safe preserved model selection publication is unavailable");
			expect(storage.readTextSync(file)).toBe(published);
			Reflect.deleteProperty(storage, "replaceExactSync");
			const changed = `${published}{"type":"custom","id":"peer","customType":"external"}\n`;
			storage.writeTextSync(file, changed);
			await expect(stage()).rejects.toThrow("session_transcript_changed_before_repair");
			expect(storage.readTextSync(file)).toBe(changed);
		} finally {
			await owner.close();
		}
	});

	for (const mode of ["hot", "cold"] as const) {
		it.each([
			["append", "before"],
			["replace", "before"],
			["append", "after"],
			["replace", "after"],
		] as const)(`refuses a ${mode} preserved selection after a peer %s %s staging`, async (mutation, timing) => {
			const f = await fixture(true);
			if (mode === "cold") await activateCold(f);
			const owner = f.session.sessionManager;
			const file = f.session.sessionFile;
			if (!file) throw new Error("Expected durable session file");
			const before = await Bun.file(file).text();
			const peer = `${JSON.stringify({
				type: "model_change",
				id: "peer",
				parentId: owner.getLeafId(),
				model: "fixture/first",
				role: "default",
				timestamp: new Date().toISOString(),
			})}\n`;
			const mutate = async () => {
				if (mutation === "append") await fs.appendFile(file, peer);
				else {
					// Identical bytes must not authorize writing to a different inode.
					await fs.copyFile(file, `${file}.peer`);
					await fs.rename(`${file}.peer`, file);
				}
			};
			const original = owner.stageDefaultModelSelection.bind(owner);
			using stage = vi.spyOn(owner, "stageDefaultModelSelection").mockImplementationOnce(async (...args) => {
				if (timing === "before") await mutate();
				const selection = await original(...args);
				if (timing === "after") await mutate();
				return selection;
			});
			using promote = vi.spyOn(owner, "promoteDefaultModelSelection");
			SessionManagerTestHooks.forceColdSelectionAppend = true;
			try {
				await expect(
					f.session.setModelTemporary(second, Effort.High, {
						persistAsSessionDefault: true,
						cause: "user-selection",
						preserveGlobalProfile: true,
					}),
				).rejects.toThrow(
					timing === "before"
						? "session_transcript_changed_before_repair"
						: "Preserved model selection was superseded before session promotion",
				);
			} finally {
				delete SessionManagerTestHooks.forceColdSelectionAppend;
			}
			expect(stage).toHaveBeenCalledTimes(1);
			expect(promote).toHaveBeenCalledTimes(timing === "before" ? 0 : 1);
			expect(f.session.model).toBe(first);
			// A pre-stage swap may also invalidate the already-open ordinary writer.
			if (timing === "after") await owner.flush();
			expect(await Bun.file(file).text()).toBe(mutation === "append" ? before + peer : before);
		});

		it(`does not adopt a peer suffix after the ${mode} selection writer releases its lock`, async () => {
			const f = await fixture(true);
			if (mode === "cold") await activateCold(f);
			const owner = f.session.sessionManager;
			const file = f.session.sessionFile;
			if (!file) throw new Error("Expected durable session file");
			const original = FileSessionStorage.prototype.openWriter;
			const peer = '{"type":"model_change","id":"peer","parentId":null,"role":"default","model":"fixture/first"}\n';
			let injected = false;
			using open = vi.spyOn(FileSessionStorage.prototype, "openWriter").mockImplementation(function (
				this: FileSessionStorage,
				...args: Parameters<typeof original>
			) {
				const writer = original.apply(this, args);
				if (args[0] === file && args[1]?.expectedFirstAppend) {
					const close = writer.closeSync.bind(writer);
					writer.closeSync = () => {
						close();
						fsSync.appendFileSync(file, peer);
						injected = true;
					};
				}
				return writer;
			});
			const stage = () =>
				owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
					appendTemporaryModelChange: false,
					appendThinkingLevel: true,
					configuredDefaultChain: ["fixture/nested/second"],
					preserveGlobalProfile: true,
				});
			SessionManagerTestHooks.forceColdSelectionAppend = true;
			try {
				expect(owner.promoteDefaultModelSelection(await stage())).toEqual({ kind: "promoted" });
				expect(open).toHaveBeenCalled();
				expect(injected).toBe(true);
				const after = await Bun.file(file).text();
				expect(after.endsWith(peer)).toBe(true);
				await expect(stage()).rejects.toThrow("session_transcript_changed_before_repair");
				expect(await Bun.file(file).text()).toBe(after);
			} finally {
				delete SessionManagerTestHooks.forceColdSelectionAppend;
			}
		});

		it(`blocks rewrites after uncertain ${mode} preserved selection fsync`, async () => {
			const f = await fixture(true);
			await f.controls.writeModelDefaults({
				roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
			});
			if (mode === "cold") await activateCold(f);
			const owner = f.session.sessionManager;
			const file = f.session.sessionFile;
			if (!file) throw new Error("Expected durable session file");
			const before = await Bun.file(file).text();
			const original = FileSessionStorage.prototype.openWriter;
			let failed = false;
			using open = vi.spyOn(FileSessionStorage.prototype, "openWriter").mockImplementation(function (
				this: FileSessionStorage,
				...args: Parameters<typeof original>
			) {
				const writer = original.apply(this, args);
				if (args[0] === file && args[1]?.expectedFirstAppend) {
					writer.fsyncSync = () => {
						failed = true;
						throw new Error("injected selection fsync failure");
					};
				}
				return writer;
			});
			SessionManagerTestHooks.forceColdSelectionAppend = true;
			const result = await f.controls
				.selectModel({
					provider: "fixture",
					modelId: "nested/second",
					scope: "session",
					preserveGlobalProfile: true,
				})
				.finally(() => {
					delete SessionManagerTestHooks.forceColdSelectionAppend;
				});
			expect(open).toHaveBeenCalled();
			expect(failed).toBe(true);
			expect(owner.hasUncertainTranscriptWrite()).toBe(true);
			expect(result).toMatchObject({ durability: "unknown", applied: false, application: "recovery-required" });
			expect(f.session.model).toBe(first);
			const after = await Bun.file(file).text();
			expect(after.startsWith(before)).toBe(true);
			expect(after.slice(before.length)).toContain('"model":"fixture/nested/second"');
			await expect(owner.flush()).rejects.toThrow("session_transcript_repair_unavailable:identity_unavailable");
			expect(await Bun.file(file).text()).toBe(after);
			await owner.recoverPersistenceFailure();
		});

		it(`does not report uncertainty when a ${mode} preserved selection append fails before writing`, async () => {
			const f = await fixture(true);
			if (mode === "cold") await activateCold(f);
			const owner = f.session.sessionManager;
			const file = f.session.sessionFile;
			if (!file) throw new Error("Expected durable session file");
			const before = await Bun.file(file).text();
			const original = FileSessionStorage.prototype.openWriter;
			using spyOpen = vi.spyOn(FileSessionStorage.prototype, "openWriter").mockImplementation(function (
				this: FileSessionStorage,
				...args: Parameters<typeof original>
			) {
				const writer = original.apply(this, args);
				if (args[0] === file && args[1]?.expectedFirstAppend) {
					writer.writeLineSync = () => {
						throw new Error("injected selection pre-write refusal");
					};
				}
				return writer;
			});
			SessionManagerTestHooks.forceColdSelectionAppend = true;
			try {
				const stage = await owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
					appendTemporaryModelChange: false,
					appendThinkingLevel: true,
					configuredDefaultChain: ["fixture/nested/second:high"],
					preserveGlobalProfile: true,
				});
				expect(owner.promoteDefaultModelSelection(stage)).toMatchObject({ kind: "not_promoted" });
			} finally {
				delete SessionManagerTestHooks.forceColdSelectionAppend;
			}
			expect(spyOpen).toHaveBeenCalled();
			expect(owner.hasUncertainTranscriptWrite()).toBe(false);
			expect(await Bun.file(file).text()).toBe(before);
		});
	}

	it("reports uncertainty when a failed preserved selection append left bytes behind", async () => {
		const f = await fixture(true);
		const owner = f.session.sessionManager;
		const file = f.session.sessionFile;
		if (!file) throw new Error("Expected durable session file");
		const before = await Bun.file(file).text();
		const original = FileSessionStorage.prototype.openWriter;
		using _open = vi.spyOn(FileSessionStorage.prototype, "openWriter").mockImplementation(function (
			this: FileSessionStorage,
			...args: Parameters<typeof original>
		) {
			const writer = original.apply(this, args);
			if (args[0] === file && args[1]?.expectedFirstAppend) {
				writer.writeLineSync = line => {
					fsSync.appendFileSync(file, line);
					throw new Error("injected selection failure after writing");
				};
				// The writer falls back to its base stat when it cannot stat the descriptor.
				writer.failedWriteStat = writer.failedWriteBaseStat;
			}
			return writer;
		});
		SessionManagerTestHooks.forceColdSelectionAppend = true;
		try {
			const stage = await owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
				appendTemporaryModelChange: false,
				appendThinkingLevel: true,
				configuredDefaultChain: ["fixture/nested/second:high"],
				preserveGlobalProfile: true,
			});
			expect(owner.promoteDefaultModelSelection(stage)).toMatchObject({ kind: "unknown" });
		} finally {
			delete SessionManagerTestHooks.forceColdSelectionAppend;
		}
		expect((await Bun.file(file).text()).slice(before.length)).toContain('"model":"fixture/nested/second"');
		expect(owner.hasUncertainTranscriptWrite()).toBe(true);
		await owner.recoverPersistenceFailure();
	});

	it("keeps prior handoff uncertainty across a preserved selection explicit append", async () => {
		const f = await fixture(true);
		const owner = f.session.sessionManager;
		const file = f.session.sessionFile;
		if (!file) throw new Error("Expected durable session file");
		const before = await Bun.file(file).text();
		owner.noteUncertainTranscriptWriteForTests();
		expect(owner.hasUncertainTranscriptWrite()).toBe(true);
		SessionManagerTestHooks.forceColdSelectionAppend = true;
		try {
			const stage = await owner.stageDefaultModelSelection("fixture/nested/second", Effort.High, {
				appendTemporaryModelChange: false,
				appendThinkingLevel: true,
				configuredDefaultChain: ["fixture/nested/second:high"],
				preserveGlobalProfile: true,
			});
			expect(owner.promoteDefaultModelSelection(stage)).toEqual({ kind: "promoted" });
		} finally {
			delete SessionManagerTestHooks.forceColdSelectionAppend;
		}
		expect(owner.hasUncertainTranscriptWrite()).toBe(true);
		const after = await Bun.file(file).text();
		expect(after.startsWith(before)).toBe(true);
		expect(after.slice(before.length)).toContain('"model":"fixture/nested/second"');
	});

	it("appends a preserved cold selection without detaching the Windows transcript", async () => {
		const f = await fixture(true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await activateCold(f);
		const file = f.session.sessionFile;
		if (!file) throw new Error("Expected durable session file");
		const owner = f.session.sessionManager;
		const before = await Bun.file(file).text();
		const inode = (await fs.stat(file, { bigint: true })).ino;
		using replace = vi.spyOn(FileSessionStorage.prototype, "replaceExactSync");
		using open = vi.spyOn(FileSessionStorage.prototype, "openWriter");
		SessionManagerTestHooks.forceColdSelectionAppend = true;
		const result = await f.controls
			.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			})
			.finally(() => {
				delete SessionManagerTestHooks.forceColdSelectionAppend;
			});
		expect(result).toMatchObject({ scope: "session", durability: "session", applied: true });
		expect(replace.mock.calls.some(([, destination]) => destination === file)).toBe(false);
		expect(open).toHaveBeenCalledWith(
			file,
			expect.objectContaining({
				flags: "a",
				appendLock: expect.any(Function),
				expectedFirstAppend: expect.objectContaining({
					size: Buffer.byteLength(before),
					sha256: new Bun.CryptoHasher("sha256").update(before).digest("hex"),
				}),
			}),
		);
		expect((await fs.stat(file, { bigint: true })).ino).toBe(inode);
		expect(owner.getSessionMemoryStats().coldRetirementActive).toBe(true);
		owner.appendMessage({ role: "user", content: "after cold selection", timestamp: Date.now() });
		await owner.flush();
		const transcript = await Bun.file(file).text();
		expect(transcript.startsWith(before)).toBe(true);
		expect(transcript.slice(before.length)).toContain('"identity":"session-local-preserved-global-profile"');
		expect(transcript).toContain("after cold selection");
		const { session, manager, settings } = await reopenSession(f, file);
		try {
			expect(session.model).toBe(second);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	async function tearColdManagedMessage() {
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await activateCold(f);
		const owner = f.session.sessionManager;
		const file = owner.getSessionFile()!;
		const before = await Bun.file(file).text();
		const prototype = ManagedSessionDescendantStore.prototype;
		const append = prototype.appendExpectedIdentitySync;
		using _shortWrite = vi.spyOn(prototype, "appendExpectedIdentitySync").mockImplementationOnce(function (
			this: ManagedSessionDescendantStore,
			...args
		) {
			const [relativePath, bytes, expected, purpose] = args;
			append.call(this, relativePath, bytes.subarray(0, 8), expected, purpose);
			throw new ManagedCommittedMutationError(
				"append",
				new ManagedAppendNoSpaceError(managedIdentityFromStore(this, relativePath)),
			);
		});
		const content = "recover this torn message";
		expect((await owner.appendMessageDurably({ role: "user", content, timestamp: 4 })).kind).toBe("unknown");
		expect(owner.getLatchedPersistenceFailure()).toBeUndefined();
		expect(owner.hasUncertainTranscriptWrite()).toBe(true);
		const torn = await Bun.file(file).text();
		expect(torn.startsWith(before)).toBe(true);
		expect(torn.length - before.length).toBe(8);
		return { f, owner, file, content, torn };
	}

	it("repairs a cold managed message before accounting for the next assistant append", async () => {
		if (process.platform === "win32") return;
		const { f, owner, file } = await tearColdManagedMessage();
		const firstId = owner.getLeafId();
		const assistant = createAssistantMessage("after short write");
		const result = await owner.appendMessageDurably({
			...assistant,
			usage: { ...assistant.usage, input: 5, output: 7, totalTokens: 12 },
		});
		if (result.kind !== "committed") throw new Error("Expected a committed assistant message");
		expect(owner.hasUncertainTranscriptWrite()).toBe(false);
		expect(owner.getUsageStatistics()).toMatchObject({ input: 5, output: 7 });
		expect(owner.getSessionMemoryStats().coldRetirementActive).toBe(true);
		const marker = [...snapshotManagedSidecarFiles(f)].find(([name]) =>
			name.endsWith(".session-memory.spill.commit"),
		);
		if (!marker) throw new Error("Expected a managed sidecar commit");
		const commit = JSON.parse(Buffer.from(marker[1], "base64").toString("utf8"));
		expect(commit.transcriptSize).toBe((await fs.stat(file)).size);
		expect(commit.leafId).toBe(result.id);
		expect(await owner.closeStrict()).toEqual({ kind: "closed" });
		const reopened = await SessionManager.open(file, f.sessionDestination);
		try {
			const branch = reopened.getBranch();
			expect(branch.filter(entry => entry.id === firstId)).toHaveLength(1);
			expect(branch.at(-1)?.parentId).toBe(firstId);
			expect(branch.filter(entry => entry.id === result.id)).toHaveLength(1);
			expect(reopened.getUsageStatistics()).toMatchObject({ input: 5, output: 7 });
		} finally {
			await reopened.close();
		}
	});

	it("does not admit a follow-up append when the preceding cold repair fails", async () => {
		if (process.platform === "win32") return;
		const { owner, file, content, torn } = await tearColdManagedMessage();
		const leaf = owner.getLeafId();
		using repair = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementationOnce(() => {
				throw Object.assign(new Error("disk still full"), { code: "ENOSPC" });
			});
		const result = await owner.appendMessageDurably(createAssistantMessage("must not be admitted"));
		expect(result.kind).toBe("not_committed");
		expect(repair).toHaveBeenCalledTimes(1);
		expect(owner.getLeafId()).toBe(leaf);
		expect(owner.hasUncertainTranscriptWrite()).toBe(true);
		expect(await Bun.file(file).text()).toBe(torn);
		await owner.flush();
		const repaired = await Bun.file(file).text();
		expect(repaired).toContain(content);
		expect(repaired).not.toContain("must not be admitted");
	});

	it("refuses a cold managed selection until strict close repairs a torn message", async () => {
		if (process.platform === "win32") return;
		const { f, owner, file, content, torn } = await tearColdManagedMessage();
		await expect(
			f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			}),
		).rejects.toMatchObject({ code: "preference_failed" });
		expect(f.session.model).toBe(first);
		expect(await Bun.file(file).text()).toBe(torn);
		expect(owner.hasUncertainTranscriptWrite()).toBe(true);
		expect(await owner.closeStrict()).toEqual({ kind: "closed" });
		expect(owner.hasUncertainTranscriptWrite()).toBe(false);
		const repaired = await Bun.file(file).text();
		const records = repaired
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(records.filter(entry => entry.message?.content === content)).toHaveLength(1);
		expect(repaired).toContain("cold-old");
		expect(repaired).not.toContain("fixture/nested/second");
	});

	it("keeps a cold managed preserved selection and the following message after direct reopen", async () => {
		if (process.platform === "win32") return;
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await activateCold(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const originalAppend = ManagedSessionDescendantStore.prototype.appendExpectedSync;
		const originalReplace = ManagedSessionDescendantStore.prototype.replaceExpectedIdentitySync;
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalAppend>
			) {
				return originalAppend.apply(this, args);
			});
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalReplace>
			) {
				return originalReplace.apply(this, args);
			});
		let result: Awaited<ReturnType<SdkPreferenceControls["selectModel"]>>;
		try {
			result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
			expect(appendSpy).toHaveBeenCalledTimes(1);
			expect(replaceSpy).not.toHaveBeenCalled();
			expect(f.session.sessionManager.getSessionMemoryStats()).toMatchObject({
				coldRetirementActive: true,
			});
			expect(f.session.model).toBe(second);
			f.session.sessionManager.appendMessage({
				role: "user",
				content: "after cold selection",
				timestamp: Date.now(),
			});
			await f.session.sessionManager.flush();
		} finally {
			appendSpy.mockRestore();
			replaceSpy.mockRestore();
		}
		expect(result).toMatchObject({ scope: "session", durability: "session", applied: true });
		const transcript = await Bun.file(sessionFile).text();
		expect(transcript).toContain("after cold selection");
		expect(transcript).toContain('"identity":"session-local-preserved-global-profile"');
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(second);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
			expect(JSON.stringify(session.sessionManager.getEntries())).toContain("cold-old");
			expect(
				session.sessionManager
					.getBranch()
					.some(
						entry =>
							entry.type === "message" &&
							entry.message.role === "user" &&
							entry.message.content === "after cold selection",
					),
			).toBe(true);
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it.each([
		["an interruption after the marker line with post-write identity", "partial", true],
		["a full write with post-write identity", "full", true],
		["an uncertain write without post-write identity", "full", false],
	] as const)("restores the cold managed previous prefix after %s", async (_label, write, withIdentity) => {
		if (process.platform === "win32") return;
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await activateCold(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const originalAppend = ManagedSessionDescendantStore.prototype.appendExpectedSync;
		let failed = false;
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalAppend>
			) {
				if (failed) return originalAppend.apply(this, args);
				failed = true;
				const [relativePath, bytes, expected] = args;
				let markerCut = bytes.byteLength - 1;
				while (markerCut > 0 && bytes[markerCut - 1] !== 0x0a) markerCut--;
				const written = write === "partial" && markerCut > 0 ? bytes.subarray(0, markerCut) : bytes;
				if (withIdentity) originalAppend.call(this, relativePath, written, expected);
				else fsSync.appendFileSync(sessionFile, written);
				throw new ManagedCommittedMutationError(
					"append",
					withIdentity
						? new ManagedAppendNoSpaceError(managedIdentityFromStore(this, relativePath))
						: new ManagedAppendRepairUnavailableError(),
				);
			});
		const previousEagerLimit = SessionManagerTestHooks.eagerHydrationMaxBytesOverride;
		SessionManagerTestHooks.eagerHydrationMaxBytesOverride = 1;
		try {
			await expect(
				f.controls.selectModel({
					provider: "fixture",
					modelId: "nested/second",
					scope: "session",
					preserveGlobalProfile: true,
				}),
			).rejects.toMatchObject({ code: "preference_failed" });
		} finally {
			SessionManagerTestHooks.eagerHydrationMaxBytesOverride = previousEagerLimit;
			appendSpy.mockRestore();
		}
		expect(failed).toBe(true);
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(f.session.getConfiguredModelChainState("default")?.entries ?? []).not.toContainEqual(
			expect.stringContaining("fixture/nested/second"),
		);
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		expect(f.session.sessionManager.getSessionMemoryStats()).toMatchObject({
			sidecarEnabled: true,
			coldRetirementActive: true,
		});
		await f.session.sessionManager.flush();
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		expect(f.session.model).toBe(first);
		expect(f.session.sessionManager.getSessionMemoryStats()).toMatchObject({
			sidecarEnabled: true,
			coldRetirementActive: true,
		});
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(first);
			expect(session.getSessionDefaultModelSelector() ?? "").not.toContain("fixture/nested/second");
			expect(JSON.stringify(session.sessionManager.getEntries())).toContain("cold-old");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("classifies a post-replacement managed identity lookup failure as an uncertain commit", async () => {
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const originalReplace = ManagedSessionDescendantStore.prototype.replaceExpectedIdentitySync;
		const originalDescriptor = ManagedSessionDescendantStore.prototype.descriptorExpected;
		let replaced = false;
		let lookupFailed = false;
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalReplace>
			) {
				const result = originalReplace.apply(this, args);
				replaced = true;
				return result;
			});
		const descriptorSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "descriptorExpected")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalDescriptor>
			) {
				if (replaced && !lookupFailed) {
					lookupFailed = true;
					throw new Error("post_replace_descriptor_unavailable");
				}
				return originalDescriptor.apply(this, args);
			});
		let result: Awaited<ReturnType<SdkPreferenceControls["selectModel"]>>;
		try {
			result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
		} finally {
			replaceSpy.mockRestore();
			descriptorSpy.mockRestore();
		}
		expect(lookupFailed).toBe(true);
		expect(result).toMatchObject({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			durability: "unknown",
			applied: false,
			application: "recovery-required",
		});
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		await f.session.sessionManager.flush();
		expect(await Bun.file(sessionFile).text()).toBe(beforeTranscript);
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(first);
			expect(session.getSessionDefaultModelSelector() ?? "").not.toContain("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("keeps a post-replacement marker lookup failure from becoming an ordinary selection failure", async () => {
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const originalReplace = ManagedSessionDescendantStore.prototype.replaceExpectedIdentitySync;
		const originalDescriptor = ManagedSessionDescendantStore.prototype.descriptorExpected;
		let replaced = false;
		let descriptorReadsAfterReplace = 0;
		let markerLookupFailed = false;
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalReplace>
			) {
				const result = originalReplace.apply(this, args);
				replaced = true;
				return result;
			});
		const descriptorSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "descriptorExpected")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalDescriptor>
			) {
				if (replaced) {
					descriptorReadsAfterReplace++;
					if (descriptorReadsAfterReplace === 3) {
						markerLookupFailed = true;
						throw new Error("post_replace_marker_descriptor_unavailable");
					}
				}
				return originalDescriptor.apply(this, args);
			});
		let result: Awaited<ReturnType<SdkPreferenceControls["selectModel"]>>;
		try {
			result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
		} finally {
			replaceSpy.mockRestore();
			descriptorSpy.mockRestore();
		}
		expect(markerLookupFailed).toBe(true);
		expect(result).toMatchObject({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			durability: "session",
			applied: true,
		});
		expect(f.session.model).toBe(second);
		expect(f.session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
		const transcript = await Bun.file(sessionFile).text();
		expect(transcript).toContain('"identity":"session-local-preserved-global-profile"');
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(second);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("preserves another writer's suffix when a cold managed append outcome is uncertain without identity", async () => {
		if (process.platform === "win32") return;
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await activateCold(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const originalAppend = ManagedSessionDescendantStore.prototype.appendExpectedSync;
		let failed = false;
		let selectionText = "";
		let peerLine = "";
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalAppend>
			) {
				if (failed) return originalAppend.apply(this, args);
				failed = true;
				const [, bytes] = args;
				selectionText = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
				fsSync.appendFileSync(sessionFile, bytes);
				const lastEntry = JSON.parse(selectionText.trimEnd().split("\n").at(-1)!) as { id: string };
				peerLine = `${JSON.stringify({
					type: "message",
					id: "peer-message-after-uncertain",
					parentId: lastEntry.id,
					timestamp: new Date().toISOString(),
					message: { role: "user", content: "peer message after uncertain", timestamp: 4 },
				})}\n`;
				fsSync.appendFileSync(sessionFile, peerLine, "utf8");
				throw new ManagedCommittedMutationError("append", new ManagedAppendRepairUnavailableError());
			});
		let result: Awaited<ReturnType<SdkPreferenceControls["selectModel"]>>;
		try {
			result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
		} finally {
			appendSpy.mockRestore();
		}
		expect(failed).toBe(true);
		expect(result).toMatchObject({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			durability: "unknown",
			applied: false,
			application: "recovery-required",
		});
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		const afterFailure = await Bun.file(sessionFile).text();
		expect(afterFailure).toBe(`${beforeTranscript}${selectionText}${peerLine}`);
		expect(afterFailure).toContain("peer message after uncertain");
		await assertColdManagedReselectionRejected(f, sessionFile, afterFailure);
		expect(f.session.sessionManager.getLatchedPersistenceFailure()?.message).toContain(
			"session_transcript_repair_unavailable:identity_unavailable",
		);
		await expect(f.session.sessionManager.flush()).rejects.toThrow(
			"session_transcript_repair_unavailable:identity_unavailable",
		);
		expect(await Bun.file(sessionFile).text()).toBe(afterFailure);
		expect(() =>
			f.session.sessionManager.appendMessage({ role: "user", content: "after failure", timestamp: 5 }),
		).toThrow("session_transcript_repair_unavailable:identity_unavailable");
		expect(await Bun.file(sessionFile).text()).toBe(afterFailure);
		expect(f.session.sessionManager.getSessionMemoryStats()).toMatchObject({
			sidecarEnabled: true,
			coldRetirementActive: true,
		});
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(JSON.stringify(session.sessionManager.getEntries())).toContain("peer message after uncertain");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
		await f.session.sessionManager.recoverPersistenceFailure();
	});

	it("keeps a cold managed recovery replacement failure as an unrecoverable stop", async () => {
		if (process.platform === "win32") return;
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await activateCold(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const originalAppend = ManagedSessionDescendantStore.prototype.appendExpectedSync;
		let failed = false;
		let selectionText = "";
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalAppend>
			) {
				if (failed) return originalAppend.apply(this, args);
				failed = true;
				const [relativePath, bytes, expected] = args;
				selectionText = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
				originalAppend.call(this, relativePath, bytes, expected);
				throw new ManagedCommittedMutationError(
					"append",
					new ManagedAppendNoSpaceError(managedIdentityFromStore(this, relativePath)),
				);
			});
		const replaceSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "replaceExpectedIdentitySync")
			.mockImplementation(() => {
				throw new Error("no_space");
			});
		let result: Awaited<ReturnType<SdkPreferenceControls["selectModel"]>>;
		try {
			result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
		} finally {
			appendSpy.mockRestore();
			replaceSpy.mockRestore();
		}
		expect(failed).toBe(true);
		expect(result).toMatchObject({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			durability: "unknown",
			applied: false,
			application: "recovery-required",
		});
		const afterFailure = await Bun.file(sessionFile).text();
		expect(afterFailure).toBe(`${beforeTranscript}${selectionText}`);
		await assertColdManagedReselectionRejected(f, sessionFile, afterFailure);
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		expect(f.session.sessionManager.getLatchedPersistenceFailure()?.message).toContain(
			"session_transcript_repair_unavailable:identity_unavailable",
		);
		await expect(f.session.sessionManager.flush()).rejects.toThrow(
			"session_transcript_repair_unavailable:identity_unavailable",
		);
		expect(await Bun.file(sessionFile).text()).toBe(afterFailure);
		expect(() =>
			f.session.sessionManager.appendMessage({ role: "user", content: "after failed recovery", timestamp: 5 }),
		).toThrow("session_transcript_repair_unavailable:identity_unavailable");
		expect(await Bun.file(sessionFile).text()).toBe(afterFailure);
		expect(f.session.sessionManager.getSessionMemoryStats()).toMatchObject({
			sidecarEnabled: true,
			coldRetirementActive: true,
		});
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(second);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
		await f.session.sessionManager.recoverPersistenceFailure();
	});

	it.each([
		["with post-write identity", true],
		["without post-write identity", false],
	] as const)("preserves a shorter different suffix after a cold managed uncertain append %s", async (_label, withIdentity) => {
		if (process.platform === "win32") return;
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await activateCold(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const lastLine = beforeTranscript.trimEnd().split("\n").at(-1);
		if (!lastLine) throw new Error("Expected transcript entries");
		const parentId = (JSON.parse(lastLine) as { id?: unknown }).id;
		if (typeof parentId !== "string") throw new Error("Expected leaf entry id");
		const shortLine = `${JSON.stringify({
			type: "message",
			id: "short-peer-message",
			parentId,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: "short peer", timestamp: 4 },
		})}\n`;
		const originalAppend = ManagedSessionDescendantStore.prototype.appendExpectedSync;
		let failed = false;
		let selectionText = "";
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalAppend>
			) {
				if (failed) return originalAppend.apply(this, args);
				failed = true;
				const [relativePath, bytes] = args;
				selectionText = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
				fsSync.appendFileSync(sessionFile, Buffer.from(shortLine, "utf8"));
				throw new ManagedCommittedMutationError(
					"append",
					withIdentity
						? new ManagedAppendNoSpaceError(managedIdentityFromStore(this, relativePath))
						: new ManagedAppendRepairUnavailableError(),
				);
			});
		let result: Awaited<ReturnType<SdkPreferenceControls["selectModel"]>>;
		try {
			result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
		} finally {
			appendSpy.mockRestore();
		}
		expect(failed).toBe(true);
		expect(Buffer.byteLength(shortLine)).toBeLessThan(Buffer.byteLength(selectionText));
		expect(result).toMatchObject({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			durability: "unknown",
			applied: false,
			application: "recovery-required",
		});
		const afterFailure = await Bun.file(sessionFile).text();
		expect(afterFailure).toBe(`${beforeTranscript}${shortLine}`);
		expect(afterFailure).not.toContain("fixture/nested/second");
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		expect(f.session.sessionManager.getLatchedPersistenceFailure()?.message).toContain(
			"session_transcript_repair_unavailable:identity_unavailable",
		);
		await expect(f.session.sessionManager.flush()).rejects.toThrow(
			"session_transcript_repair_unavailable:identity_unavailable",
		);
		expect(await Bun.file(sessionFile).text()).toBe(afterFailure);
		expect(() =>
			f.session.sessionManager.appendMessage({ role: "user", content: "after short suffix", timestamp: 5 }),
		).toThrow("session_transcript_repair_unavailable:identity_unavailable");
		expect(await Bun.file(sessionFile).text()).toBe(afterFailure);
		expect(f.session.sessionManager.getSessionMemoryStats()).toMatchObject({
			sidecarEnabled: true,
			coldRetirementActive: true,
		});
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(first);
			expect(session.getSessionDefaultModelSelector() ?? "").not.toContain("fixture/nested/second");
			expect(JSON.stringify(session.sessionManager.getEntries())).toContain("short peer");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
		await f.session.sessionManager.recoverPersistenceFailure();
	});

	it("preserves a same-byte replacement in another inode after a receipt-less cold managed uncertain append", async () => {
		if (process.platform === "win32") return;
		const f = await fixture(true, true, undefined, undefined, true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await activateCold(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		const beforeTranscript = await Bun.file(sessionFile).text();
		const beforeIno = fsSync.statSync(sessionFile).ino;
		const originalAppend = ManagedSessionDescendantStore.prototype.appendExpectedSync;
		let failed = false;
		let selectionText = "";
		let replacedIno = beforeIno;
		const appendSpy = vi
			.spyOn(ManagedSessionDescendantStore.prototype, "appendExpectedSync")
			.mockImplementation(function (
				this: ManagedSessionDescendantStore,
				...args: Parameters<typeof originalAppend>
			) {
				if (failed) return originalAppend.apply(this, args);
				failed = true;
				const [, bytes] = args;
				selectionText = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
				fsSync.appendFileSync(sessionFile, bytes);
				const replacedPath = `${sessionFile}.peer-replaced`;
				fsSync.writeFileSync(replacedPath, fsSync.readFileSync(sessionFile));
				fsSync.renameSync(replacedPath, sessionFile);
				replacedIno = fsSync.statSync(sessionFile).ino;
				throw new ManagedCommittedMutationError("append", new ManagedAppendRepairUnavailableError());
			});
		let result: Awaited<ReturnType<SdkPreferenceControls["selectModel"]>>;
		try {
			result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
		} finally {
			appendSpy.mockRestore();
		}
		expect(failed).toBe(true);
		expect(replacedIno).not.toBe(beforeIno);
		expect(result).toMatchObject({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			durability: "unknown",
			applied: false,
			application: "recovery-required",
		});
		const afterFailure = await Bun.file(sessionFile).text();
		expect(afterFailure).toBe(`${beforeTranscript}${selectionText}`);
		expect(fsSync.statSync(sessionFile).ino).toBe(replacedIno);
		expect(f.session.model).toBe(first);
		expect(f.session.getSessionDefaultModelSelector()).not.toBe("fixture/nested/second");
		expect(f.session.sessionManager.getLatchedPersistenceFailure()?.message).toContain(
			"session_transcript_repair_unavailable:identity_unavailable",
		);
		await expect(f.session.sessionManager.flush()).rejects.toThrow(
			"session_transcript_repair_unavailable:identity_unavailable",
		);
		expect(await Bun.file(sessionFile).text()).toBe(afterFailure);
		expect(fsSync.statSync(sessionFile).ino).toBe(replacedIno);
		expect(() =>
			f.session.sessionManager.appendMessage({ role: "user", content: "after replaced inode", timestamp: 5 }),
		).toThrow("session_transcript_repair_unavailable:identity_unavailable");
		expect(await Bun.file(sessionFile).text()).toBe(afterFailure);
		expect(fsSync.statSync(sessionFile).ino).toBe(replacedIno);
		expect(f.session.sessionManager.getSessionMemoryStats()).toMatchObject({
			sidecarEnabled: true,
			coldRetirementActive: true,
		});
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(second);
			expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
		await f.session.sessionManager.recoverPersistenceFailure();
	});

	it("keeps project-sourced profile provenance across reopen restore and does not materialize its roles globally", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const globalProfile = firstDefaultProfile;
		const projectProfile: ModelProfileDefinition = {
			name: "fixture/project-default-profile",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/nested/third:high",
				executor: "fixture/nested/third:low",
				planner: "fixture/nested/third:high",
			},
		};
		installProfiles(f, globalProfile, projectProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await f.controls.selectProfile({ name: globalProfile.name, scope: "global" });
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		await fs.mkdir(path.join(f.cwd, ".gjc"), { recursive: true });
		await Bun.write(
			path.join(f.cwd, ".gjc", "config.yml"),
			YAML.stringify({ modelProfile: { default: projectProfile.name } }),
		);
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(settings.get("modelProfile.default")).toBe(projectProfile.name);
			expect(settings.getGlobal("modelProfile.default")).toBe(globalProfile.name);
			await session.newSession();
			expect(session.model).toBe(third);
			expect(session.getActiveModelProfile()).toBe(projectProfile.name);
			expect(session.getMaterializableModelProfile()).toBeUndefined();
			const globalBefore = await globalConfig(f);
			const ownershipBefore = readDurableModelProfileOwnership(settings);
			const controls = createSdkPreferenceControls(session);
			try {
				const selected = await controls.selectModel({
					provider: "fixture",
					modelId: "nested/third",
					scope: "session",
				});
				expect(selected).toMatchObject({ scope: "session", durability: "session", applied: true });
				const role = await controls.setRole({ role: "executor", modelId: "fixture/nested/second" });
				expect(role).toMatchObject({ role: "executor", scope: "session", durability: "session", applied: true });
			} finally {
				controls.dispose();
			}
			expect(await globalConfig(f)).toEqual(globalBefore);
			expect(readDurableModelProfileOwnership(settings)).toEqual(ownershipBefore);
			expect(settings.getGlobal("modelProfile.default")).toBe(globalProfile.name);
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("keeps the effective proxy default and roles when a preserved pick starts a new session under proxyMode always", async () => {
		const f = await fixture(true);
		const direct: Model = {
			...first,
			id: "grok-4.3",
			name: "Grok",
			provider: "xai",
			thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
		};
		const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
		const proxyProfile: ModelProfileDefinition = {
			name: "proxy-grok",
			source: "builtin",
			requiredProviders: ["xai"],
			modelMapping: {
				default: "xai/grok-4.3:medium",
				executor: "xai/grok-4.3:high",
			},
		};
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, direct, proxied]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, direct, proxied]);
		vi.spyOn(f.registry, "getModelProfiles").mockReturnValue(new Map([[proxyProfile.name, proxyProfile]]));
		vi.spyOn(f.registry, "getModelProfile").mockImplementation(name =>
			name === proxyProfile.name ? proxyProfile : undefined,
		);
		vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
		f.settings.set("modelProfile.proxyProvider", "litellm");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(f.session.model).toMatchObject({ provider: "litellm", id: "xai/grok-4.3" });
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			entries: ["litellm/xai/grok-4.3:medium"],
			origin: "profile-activation",
		});
		const result = await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(result).toMatchObject({ scope: "session", durability: "session", applied: true });
		expect(f.session.model).toBe(second);
		await f.session.newSession();
		expect(f.session.model).toMatchObject({ provider: "litellm", id: "xai/grok-4.3" });
		expect(f.session.getActiveModelProfile()).toBe(proxyProfile.name);
		expect(f.session.getSessionDefaultModelSelector()).toContain("litellm/xai/grok-4.3");
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: proxied,
			thinkingLevel: Effort.High,
		});
	});

	it("restores a multi-candidate profile default chain by skipping an open-circuit head after a preserved pick", async () => {
		for (const mode of ["live", "reopen"] as const) {
			const f = await fixture(true);
			const third: Model = { ...first, id: "nested/third", name: "Third" };
			const chainProfile: ModelProfileDefinition = {
				name: "fixture/chain-default-profile",
				source: "user",
				requiredProviders: ["fixture"],
				modelMapping: {
					default: ["fixture/first", "fixture/nested/second"],
					executor: "fixture/first:low",
					planner: "fixture/nested/second:high",
				},
			};
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
			installProfiles(f, chainProfile);
			f.registry.openSelectorCircuit("fixture/first", 600_000, 600_000);
			const profilePick = await f.controls.selectProfile({ name: chainProfile.name, scope: "global" });
			expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
			expect(f.session.model).toBe(second);
			expect(f.session.getDefaultFallbackRuntimeState().controller.activeIndex).toBe(1);
			const result = await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/third",
				scope: "session",
				preserveGlobalProfile: true,
			});
			expect(result).toMatchObject({ scope: "session", durability: "session", applied: true });
			expect(f.session.model).toBe(third);

			let session = f.session;
			let reopenedSession: AgentSession | undefined;
			let reopenedManager: SessionManager | undefined;
			let reopenedSettings: Settings | undefined;
			try {
				if (mode === "reopen") {
					const sessionFile = f.session.sessionFile;
					if (!sessionFile) throw new Error("Expected durable session file");
					await f.session.sessionManager.flush();
					const reopened = await reopenSession(f, sessionFile);
					reopenedSession = reopened.session;
					reopenedManager = reopened.manager;
					reopenedSettings = reopened.settings;
					session = reopened.session;
					expect(session.model).toBe(third);
				}

				await session.newSession();
				expect(session.model).toBe(second);
				expect(session.getActiveModelProfile()).toBe(chainProfile.name);
				expect(session.getConfiguredModelChainState("default")).toMatchObject({
					entries: ["fixture/first", "fixture/nested/second"],
					origin: "profile-activation",
					identity: chainProfile.name,
				});
				expect(session.getDefaultFallbackRuntimeState().controller.activeIndex).toBe(1);
				expect(session.getSessionDefaultModelSelector()).toBe("fixture/nested/second");
			} finally {
				await reopenedSession?.dispose();
				await reopenedManager?.close();
				await reopenedSettings?.close();
			}
		}
	});

	it("does not publish stale profile roles when a sibling changes the global profile during restore", async () => {
		const f = await fixture(true);
		const third = await preparePreservedProfileRestoreFixture(f);
		const sessionFile = f.session.sessionFile!;
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { promise: started, resolve: entered } = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered();
				await gate;
			}
			return "fixture-key";
		});
		let sibling: AgentSession | undefined;
		let siblingOverrides: Record<string, ModelSelectorValue> | undefined;
		try {
			const transition = session.newSession();
			await started;
			sibling = createSession(settings, f.registry, SessionManager.inMemory(f.cwd));
			const siblingControls = createSdkPreferenceControls(sibling);
			try {
				await siblingControls.selectProfile({ name: secondDefaultProfile.name, scope: "global" });
				siblingOverrides = structuredClone(settings.getOverride("task.agentModelOverrides"));
				expect(siblingOverrides).toMatchObject({ executor: expect.stringContaining("fixture/nested/third") });
			} finally {
				siblingControls.dispose();
			}
			release();
			await transition;
			expect(session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			expect(session.resolveRoleModelWithThinking("executor")).toMatchObject({ model: third });
			expect(structuredClone(settings.getOverride("task.agentModelOverrides"))).toEqual(siblingOverrides);
		} finally {
			release();
			await sibling?.dispose();
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("preserves a sibling's session-scoped task routes published during preserved-profile preparation", async () => {
		const f = await fixture(true);
		await preparePreservedProfileRestoreFixture(f);
		const sessionFile = f.session.sessionFile!;
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { promise: started, resolve: entered } = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered();
				await gate;
			}
			return "fixture-key";
		});
		let sibling: AgentSession | undefined;
		let siblingControls: SdkPreferenceControls | undefined;
		try {
			const transition = session.newSession();
			await started;
			sibling = createSession(settings, f.registry, SessionManager.inMemory(f.cwd));
			siblingControls = createSdkPreferenceControls(sibling);
			await expect(
				siblingControls.selectProfile({ name: secondDefaultProfile.name, scope: "session" }),
			).resolves.toMatchObject({ scope: "session", durability: "session", applied: true });
			const siblingModelRoles = structuredClone(settings.getOverride("modelRoles"));
			const siblingAgentOverrides = structuredClone(settings.getOverride("task.agentModelOverrides"));
			const siblingModelRolesRevision = settings.getOverrideRevision("modelRoles");
			const siblingAgentOverridesRevision = settings.getOverrideRevision("task.agentModelOverrides");
			expect(siblingAgentOverrides?.executor).toBe("fixture/nested/third:low");
			release();
			await expect(transition).resolves.toBe(true);
			expect(structuredClone(settings.getOverride("modelRoles"))).toEqual(siblingModelRoles);
			expect(structuredClone(settings.getOverride("task.agentModelOverrides"))).toEqual(siblingAgentOverrides);
			expect(settings.getOverrideRevision("modelRoles")).toBe(siblingModelRolesRevision);
			expect(settings.getOverrideRevision("task.agentModelOverrides")).toBe(siblingAgentOverridesRevision);
			expect(sibling.getActiveModelProfile()).toBe(secondDefaultProfile.name);
			expect(sibling.resolveRoleModelWithThinking("executor")).toMatchObject({
				model: { provider: "fixture", id: "nested/third" },
				thinkingLevel: Effort.Low,
			});
			expect(modelSelectorList(await dispatchSdkExecutorModel({ ...f, session: sibling, settings }))).toEqual([
				"fixture/nested/third:low",
			]);
		} finally {
			release();
			siblingControls?.dispose();
			await sibling?.dispose();
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	for (const withPlanner of [false, true]) {
		it(`rechecks a sibling's default-only write during blocked restore ${withPlanner ? "with a planner profile" : "without a profile"}`, async () => {
			const f = await fixture(true);
			const third: Model = { ...first, id: "nested/third", name: "Third" };
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
			await f.controls.writeModelDefaults({
				roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
			});
			if (withPlanner) {
				const planner = { ...firstDefaultProfile, modelMapping: { planner: "fixture/nested/second:high" } };
				installProfiles(f, planner);
				await f.controls.selectProfile({ name: planner.name, scope: "global" });
			}
			await f.controls.selectModel({
				provider: "fixture",
				modelId: second.id,
				scope: "session",
				preserveGlobalProfile: true,
			});
			expect(f.session.model).toBe(second);
			const ownership = readDurableModelProfileOwnership(f.settings);
			const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
			f.sessions.push(sibling);
			const controls = createSdkPreferenceControls(sibling);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let blocked = false;
			vi.spyOn(f.registry, "getApiKey").mockImplementation(async model => {
				if (!blocked && model.id === first.id) {
					blocked = true;
					entered.resolve();
					await release.promise;
				}
				return "fixture-key";
			});
			const transition = f.session.newSession();
			try {
				await Promise.race([entered.promise, transition]);
				expect(blocked).toBe(true);
				const write = await controls.writeModelDefaults({
					roles: [{ target: "modelRoles", role: "default", chain: ["fixture/nested/third"] }],
				});
				expect(write).toMatchObject({ applied: true, durability: "persisted" });
				expect(readDurableModelProfileOwnership(f.settings)).toEqual(ownership);
			} finally {
				release.resolve();
				controls.dispose();
				await transition;
			}
			expect(f.session.model).toBe(third);
			if (withPlanner) expect(f.session.getAgentModelOverrides().planner).toBe("fixture/nested/second:high");
			const changes = f.session.sessionManager.getBranch().filter(entry => entry.type === "model_change");
			expect(changes.map(entry => entry.model)).toEqual(["fixture/nested/third"]);
			await f.session.sessionManager.ensureOnDisk();
			await f.session.sessionManager.flush();
			const file = f.session.sessionFile;
			if (!file) throw new Error("Expected durable successor session file");
			const { session, manager, settings } = await reopenSession(f, file);
			try {
				expect(session.model).toBe(third);
			} finally {
				await session.dispose();
				await manager.close();
				await settings.close();
			}
		});
	}

	it("re-resolves the current profile when a sibling changes it during default model resolution", async () => {
		const f = await fixture(true);
		const third = await preparePreservedProfileRestoreFixture(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { promise: started, resolve: entered } = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(f.registry, "getApiKey").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered();
				await gate;
			}
			return "fixture-key";
		});
		let sibling: AgentSession | undefined;
		let siblingOverrides: Record<string, ModelSelectorValue> | undefined;
		try {
			const transition = session.newSession();
			await started;
			expect(structuredClone(settings.getOverride("task.agentModelOverrides"))).toMatchObject({
				planner: expect.stringContaining("fixture/nested/second"),
			});
			sibling = createSession(settings, f.registry, SessionManager.inMemory(f.cwd));
			const siblingControls = createSdkPreferenceControls(sibling);
			try {
				await siblingControls.selectProfile({ name: secondDefaultProfile.name, scope: "global" });
				siblingOverrides = structuredClone(settings.getOverride("task.agentModelOverrides"));
				expect(siblingOverrides).toMatchObject({ executor: expect.stringContaining("fixture/nested/third") });
			} finally {
				siblingControls.dispose();
			}
			release();
			await transition;
			expect(session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			expect(session.getActiveModelProfile()).toBe(secondDefaultProfile.name);
			expect(session.getConfiguredModelChainState("default")).toMatchObject({
				origin: "profile-activation",
				identity: secondDefaultProfile.name,
			});
			expect(session.resolveRoleModelWithThinking("executor")).toMatchObject({ model: third });
			expect(structuredClone(settings.getOverride("task.agentModelOverrides"))).toEqual(siblingOverrides);
		} finally {
			release();
			await sibling?.dispose();
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("revalidates ownership for an already-active profile during preserved restore", async () => {
		const f = await fixture(true);
		await preparePreservedProfileRestoreFixture(f);
		expect(f.session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { promise: started, resolve: entered } = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(f.registry, "getApiKey").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered();
				await gate;
			}
			return "fixture-key";
		});
		let sibling: AgentSession | undefined;
		try {
			const transition = f.session.newSession();
			await started;
			sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
			const siblingControls = createSdkPreferenceControls(sibling);
			try {
				await siblingControls.selectProfile({ name: secondDefaultProfile.name, scope: "global" });
			} finally {
				siblingControls.dispose();
			}
			release();
			await transition;
			expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			expect(f.session.getActiveModelProfile()).toBe(secondDefaultProfile.name);
			expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
				origin: "profile-activation",
				identity: secondDefaultProfile.name,
			});
		} finally {
			release();
			await sibling?.dispose();
		}
	});

	it("releases a stale local profile without clearing a sibling's concrete global overrides", async () => {
		const f = await fixture(true);
		const third = await preparePreservedProfileRestoreFixture(f);
		expect(f.session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { promise: started, resolve: entered } = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(f.registry, "getApiKey").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered();
				await gate;
			}
			return "fixture-key";
		});
		let sibling: AgentSession | undefined;
		let siblingTaskOverrides: Record<string, ModelSelectorValue> | undefined;
		try {
			const transition = f.session.newSession();
			await started;
			sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
			const siblingControls = createSdkPreferenceControls(sibling);
			try {
				await siblingControls.selectModel({ provider: "fixture", modelId: "nested/third", scope: "global" });
				siblingTaskOverrides = structuredClone(f.settings.getOverride("task.agentModelOverrides"));
			} finally {
				siblingControls.dispose();
			}
			release();
			await transition;
			expect(f.session.model).toBe(third);
			expect(f.session.getActiveModelProfile()).toBeUndefined();
			expect(f.session.getConfiguredModelChainState("default")).not.toMatchObject({
				origin: "profile-activation",
				identity: firstDefaultProfile.name,
			});
			expect(structuredClone(f.settings.getOverride("task.agentModelOverrides"))).toEqual(siblingTaskOverrides);
			expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({ model: first });
		} finally {
			release();
			await sibling?.dispose();
		}
	});

	it("rejects preserved restore when profile ownership keeps changing across retries", async () => {
		const f = await fixture(true);
		await f.auth.set("fixture", { type: "api_key", key: "fixture-key" });
		const third = await preparePreservedProfileRestoreFixture(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		const sibling = createSession(settings, f.registry, SessionManager.inMemory(f.cwd));
		const siblingControls = createSdkPreferenceControls(sibling);
		let mutations = 0;
		let mutating = false;
		vi.spyOn(f.registry, "getApiKey").mockImplementation(async () => {
			if (!mutating && mutations < 4) {
				mutating = true;
				const next = mutations % 2 === 0 ? secondDefaultProfile.name : firstDefaultProfile.name;
				mutations += 1;
				try {
					await siblingControls.selectProfile({ name: next, scope: "global" });
				} finally {
					mutating = false;
				}
			}
			return "fixture-key";
		});
		try {
			const previousSessionId = session.sessionId;
			expect(session.model).toBe(second);
			await expect(session.newSession()).rejects.toThrow("ownership changed repeatedly");
			expect(mutations).toBe(4);
			const failedSessionId = session.sessionId;
			expect(failedSessionId).not.toBe(previousSessionId);
			expect(session.model).toBe(second);
			expect(session.sessionManager.getBranch().some(entry => entry.type === "model_change")).toBe(false);
			expect(session.getActiveModelProfile()).toBeUndefined();
			await expect(session.prompt("blocked until restored")).rejects.toMatchObject({ code: "busy" });
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([]);
			const unavailableSessionId = session.sessionId;
			await expect(session.newSession()).rejects.toThrow("No usable model");
			expect(session.sessionId).not.toBe(unavailableSessionId);
			expect(session.sessionManager.getBranch().some(entry => entry.type === "model_change")).toBe(false);
			expect(session.getActiveModelProfile()).toBeUndefined();
			await expect(session.prompt("blocked while no model resolves")).rejects.toMatchObject({ code: "busy" });
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
			const requests: Model[] = [];
			session.agent.streamFn = model => {
				requests.push(model);
				return successfulStream(model);
			};
			await expect(session.newSession()).resolves.toBe(true);
			expect(session.sessionId).not.toBe(failedSessionId);
			expect(session.sessionId).not.toBe(unavailableSessionId);
			expect(session.model).toBe(first);
			expect(session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
			expect(session.getConfiguredModelChainState("default")).toMatchObject({
				origin: "profile-activation",
				identity: firstDefaultProfile.name,
			});
			expect(
				session.sessionManager
					.getBranch()
					.filter(entry => entry.type === "model_change")
					.at(-1),
			).toMatchObject({ type: "model_change", model: "fixture/first" });
			requests.length = 0;
			await session.prompt("first request after restore");
			await session.waitForIdle();
			expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
		} finally {
			siblingControls.dispose();
			await sibling.dispose();
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("clears a pending successor model restore only after a different session commits", async () => {
		const f = await fixture(true);
		await f.auth.set("fixture", { type: "api_key", key: "fixture-key" });
		const third = await preparePreservedProfileRestoreFixture(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		const targetManager = SessionManager.create(f.cwd, path.join(f.root, "target-sessions"));
		targetManager.appendMessage({ role: "user", content: "target transcript", timestamp: 1 });
		targetManager.appendModelChange("fixture/nested/third", "default");
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		const targetSessionFile = targetManager.getSessionFile();
		if (!targetSessionFile) throw new Error("Expected target session file");
		await targetManager.close();
		try {
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([]);
			await expect(session.newSession()).rejects.toThrow("No usable model");
			const pendingSessionId = session.sessionId;
			await expect(session.prompt("blocked while pending")).rejects.toMatchObject({ code: "busy" });

			await expect(session.switchSession(targetSessionFile)).resolves.toBe(false);
			expect(session.sessionId).toBe(pendingSessionId);
			await expect(session.prompt("still blocked after failed switch")).rejects.toMatchObject({ code: "busy" });

			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
			const requests: Model[] = [];
			session.agent.streamFn = model => {
				requests.push(model);
				return successfulStream(model);
			};
			await expect(session.switchSession(targetSessionFile)).resolves.toBe(true);
			expect(session.sessionId).not.toBe(pendingSessionId);
			expect(session.model).toBe(third);
			requests.length = 0;
			await session.prompt("admitted after switch");
			await session.waitForIdle();
			expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("rejects a live preserved restore when the catalog empties before starting a new session", async () => {
		const f = await fixture(true);
		await f.auth.set("fixture", { type: "api_key", key: "fixture-key" });
		const third = await preparePreservedProfileRestoreFixture(f);
		expect(f.session.model).toBe(second);
		expect(f.session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([]);
		await expect(f.session.newSession()).rejects.toThrow("No usable model");
		expect(f.session.model).toBe(second);
		expect(f.session.sessionManager.getBranch().some(entry => entry.type === "model_change")).toBe(false);
		await expect(f.session.prompt("blocked while pending")).rejects.toMatchObject({ code: "busy" });

		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toBe(first);
		expect(f.session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
		expect(
			f.session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "model_change")
				.at(-1),
		).toMatchObject({ type: "model_change", model: "fixture/first" });
		await f.session.prompt("first request after live restore");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
	});

	it("keeps role-only global bindings across consecutive switches after restoring a preserved pick", async () => {
		const f = await fixture(true);
		await f.auth.set("fixture", { type: "api_key", key: "fixture-key" });
		const roleOnly: ModelProfileDefinition = {
			name: "fixture/role-only",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { planner: "fixture/nested/second:high" },
		};
		installProfiles(f, roleOnly);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await f.controls.selectProfile({ name: roleOnly.name, scope: "global" });
		const ownership = readDurableModelProfileOwnership(f.settings);
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(f.session.model).toBe(second);
		const successors: string[] = [];
		for (let i = 0; i < 2; i++) {
			await expect(f.session.newSession()).resolves.toBe(true);
			expect(f.session.model).toBe(first);
			expect(f.session.getConfiguredModelChainState("default")?.identity).toBeUndefined();
			f.session.sessionManager.appendMessage({ role: "user", content: `successor ${i}`, timestamp: i + 2 });
			await f.session.sessionManager.ensureOnDisk();
			await f.session.sessionManager.flush();
			const file = f.session.sessionFile;
			if (!file) throw new Error("Expected durable successor session file");
			successors.push(file);
		}
		await f.session.reload();
		expect(f.session.getActivatedModelProfile()).toBe(roleOnly.name);
		for (const file of successors) {
			expect(f.session.sessionFile).not.toBe(file);
			await expect(f.session.switchSession(file)).resolves.toBe(true);
			expect(f.session.model).toBe(first);
			expect(f.session.getActivatedModelProfile()).toBe(roleOnly.name);
			expect(f.session.resolveRoleModelWithThinking("planner")).toMatchObject({
				model: second,
				thinkingLevel: Effort.High,
			});
			expect(f.session.getAgentModelOverrides().planner).toBe("fixture/nested/second:high");
			expect(readDurableModelProfileOwnership(f.settings)).toEqual(ownership);
		}
	});

	it("retries preserved profile restoration after a successful fallback and a failed cross-file switch", async () => {
		const f = await fixture(true);
		await f.auth.set("fixture", { type: "api_key", key: "fixture-key" });
		const third = await preparePreservedProfileRestoreFixture(f);
		expect(f.session.model).toBe(second);
		// The profile is listed, but its definition is temporarily unavailable.
		const unavailable = vi.spyOn(f.registry, "getModelProfile").mockReturnValue(undefined);
		f.settings.setGlobalModelRole("default", "fixture/nested/third");
		await f.settings.flush();
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([third]);
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toBe(third);
		expect(f.session.getConfiguredModelChainState("default")?.identity).toBeUndefined();
		const sourceFile = f.session.sessionFile;
		const sourceId = f.session.sessionManager.getSessionId();

		const targetManager = SessionManager.create(f.cwd, path.join(f.root, "target-sessions"));
		targetManager.appendMessage({ role: "user", content: "target transcript", timestamp: 1 });
		targetManager.appendConfiguredModelChain({
			role: "default",
			entries: ["fixture/nested/second"],
			origin: "model_selection",
			explicitHead: true,
		});
		targetManager.appendModelChange("fixture/nested/second", "default");
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		const targetFile = targetManager.getSessionFile();
		if (!targetFile) throw new Error("Expected target session file");
		await targetManager.close();
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([]);
		await expect(f.session.switchSession(targetFile)).resolves.toBe(false);
		expect(f.session.sessionFile).toBe(sourceFile);
		expect(f.session.sessionManager.getSessionId()).toBe(sourceId);
		expect(f.session.model).toBe(third);

		unavailable.mockRestore();
		installProfiles(f, firstDefaultProfile, secondDefaultProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toBe(first);
		expect(f.session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			origin: "profile-activation",
			identity: firstDefaultProfile.name,
		});
	});

	it("does not clear a pending restore onto a model-less target with the stale session model", async () => {
		const f = await fixture(true);
		await f.auth.set("fixture", { type: "api_key", key: "fixture-key" });
		const third = await preparePreservedProfileRestoreFixture(f);
		const targetManager = SessionManager.create(f.cwd, path.join(f.root, "model-less-target-sessions"));
		targetManager.appendMessage({ role: "user", content: "target transcript", timestamp: 1 });
		await targetManager.ensureOnDisk();
		await targetManager.flush();
		const targetSessionFile = targetManager.getSessionFile();
		if (!targetSessionFile) throw new Error("Expected target session file");
		await targetManager.close();

		vi.spyOn(f.registry, "getAvailable").mockReturnValue([]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([]);
		await expect(f.session.newSession()).rejects.toThrow("No usable model");
		const pendingSessionFile = f.session.sessionFile;
		expect(f.session.model).toBe(second);
		await expect(f.session.prompt("blocked while pending")).rejects.toMatchObject({ code: "busy" });

		await expect(f.session.switchSession(targetSessionFile)).resolves.toBe(false);
		expect(f.session.sessionFile).toBe(pendingSessionFile);
		expect(f.session.model).toBe(second);
		await expect(f.session.prompt("still blocked after failed switch")).rejects.toMatchObject({ code: "busy" });

		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await expect(f.session.switchSession(targetSessionFile)).resolves.toBe(false);
		expect(f.session.sessionFile).toBe(pendingSessionFile);
		expect(f.session.model).toBe(second);
		await expect(f.session.prompt("blocked after model-less switch")).rejects.toMatchObject({ code: "busy" });

		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toBe(first);
		await f.session.prompt("admitted after restore");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
	});

	it("keeps the successor blocked when a tool transition cleanup fails after adoption", async () => {
		const f = await fixture(true);
		await preparePreservedProfileRestoreFixture(f);
		const previousSessionId = f.session.sessionManager.getSessionId();
		const providerSessionId = f.session.sessionId;
		let cleanupAttempts = 0;
		const unregister = f.session.registerToolSessionTransitionCleanup(() => {
			cleanupAttempts += 1;
			if (cleanupAttempts === 1) throw new Error("post-adoption cleanup failed once");
		});
		try {
			await expect(f.session.newSession()).rejects.toThrow("Tool session transition cleanup failed");
			expect(cleanupAttempts).toBe(1);
			expect(f.session.sessionManager.getSessionId()).not.toBe(previousSessionId);
			expect(f.session.sessionId).toBe(providerSessionId);
			const requests: Model[] = [];
			f.session.agent.streamFn = model => {
				requests.push(model);
				return successfulStream(model);
			};
			await expect(f.session.prompt("blocked after cleanup failure")).rejects.toMatchObject({ code: "busy" });
			await expect(f.session.newSession()).resolves.toBe(true);
			expect(f.session.model).toBe(first);
			expect(f.session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
			requests.length = 0;
			await f.session.prompt("admitted after cleanup recovery");
			await f.session.waitForIdle();
			expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
		} finally {
			unregister();
		}
	});

	it("keeps a sibling's same-valued role override when a stale restore rolls back", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const firstProfile: ModelProfileDefinition = {
			name: "fixture/same-roles-a",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/first:high",
				executor: "fixture/first:low",
				planner: "fixture/nested/third:high",
			},
		};
		const secondProfile: ModelProfileDefinition = {
			name: "fixture/same-roles-b",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/nested/second:high",
				executor: "fixture/first:low",
				planner: "fixture/nested/third:high",
			},
		};
		installProfiles(f, firstProfile, secondProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await f.controls.selectProfile({ name: firstProfile.name, scope: "global" });
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		const originalSyncEagerDelegation = session.syncEagerDelegation.bind(session);
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { promise: started, resolve: entered } = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(session, "syncEagerDelegation").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered();
				await gate;
			}
			await originalSyncEagerDelegation();
		});
		let sibling: AgentSession | undefined;
		let siblingOverrides: Record<string, ModelSelectorValue> | undefined;
		try {
			const transition = session.newSession();
			await started;
			sibling = createSession(settings, f.registry, SessionManager.inMemory(f.cwd));
			const siblingControls = createSdkPreferenceControls(sibling);
			try {
				await siblingControls.selectProfile({ name: secondProfile.name, scope: "global" });
				siblingOverrides = structuredClone(settings.getOverride("task.agentModelOverrides"));
				expect(siblingOverrides).toMatchObject({ planner: expect.stringContaining("fixture/nested/third") });
			} finally {
				siblingControls.dispose();
			}
			release();
			await transition;
			expect(session.model).toMatchObject({ provider: "fixture", id: "nested/second" });
			expect(session.getActiveModelProfile()).toBe(secondProfile.name);
			expect(session.getConfiguredModelChainState("default")).toMatchObject({
				origin: "profile-activation",
				identity: secondProfile.name,
			});
			expect(structuredClone(settings.getOverride("task.agentModelOverrides"))).toEqual(siblingOverrides);
		} finally {
			release();
			await sibling?.dispose();
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("retires an unchanged profile role override after a disjoint sibling profile publication", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const sourceProfile: ModelProfileDefinition = {
			name: "fixture/disjoint-role-source",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: "fixture/first:high", executor: "fixture/nested/second:low" },
		};
		const siblingProfile: ModelProfileDefinition = {
			name: "fixture/disjoint-role-sibling",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: "fixture/nested/third:high" },
		};
		installProfiles(f, sourceProfile, siblingProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await f.controls.selectProfile({ name: sourceProfile.name, scope: "global" });
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor).toContain("fixture/nested/second");
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(sibling);
		const siblingControls = createSdkPreferenceControls(sibling);
		try {
			await siblingControls.selectProfile({ name: siblingProfile.name, scope: "global" });
		} finally {
			siblingControls.dispose();
		}
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor).toContain("fixture/nested/second");
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor ?? "").not.toContain("fixture/nested/second");
		expect(sibling.resolveRoleModelWithThinking("executor").model).not.toMatchObject({
			provider: "fixture",
			id: "nested/second",
		});
	});

	it("preserves a sibling preset's same-valued role over a different configured binding during new-session cleanup delay and failure", async () => {
		for (const outcome of ["delayed", "failed"] as const) {
			const f = await fixture(true, true, undefined, {
				agentModelOverrides: { planner: "fixture/nested/third:high" },
			});
			const third: Model = { ...first, id: "nested/third", name: "Third" };
			const sourceProfile: ModelProfileDefinition = {
				name: "fixture/same-role-source",
				source: "user",
				requiredProviders: ["fixture"],
				modelMapping: {
					default: "fixture/first:high",
					executor: "fixture/first:low",
					planner: "fixture/nested/second:high",
				},
			};
			const siblingProfile: ModelProfileDefinition = {
				name: "fixture/same-role-sibling",
				source: "user",
				requiredProviders: ["fixture"],
				modelMapping: {
					default: "fixture/nested/third:high",
					executor: "fixture/first:low",
					planner: "fixture/nested/second:high",
				},
			};
			installProfiles(f, sourceProfile, siblingProfile);
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
			expect(f.settings.getOverride("task.agentModelOverrides")?.planner).toContain("fixture/nested/third");
			await f.controls.selectProfile({ name: sourceProfile.name, scope: "global" });
			expect(f.settings.getOverride("task.agentModelOverrides")?.planner).toContain("fixture/nested/second");
			await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/second",
				scope: "session",
				preserveGlobalProfile: true,
			});
			const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
			f.sessions.push(sibling);
			const siblingControls = createSdkPreferenceControls(sibling);
			try {
				await siblingControls.selectProfile({ name: siblingProfile.name, scope: "global" });
			} finally {
				siblingControls.dispose();
			}
			const readSiblingRole = () => ({
				override: structuredClone(f.settings.getOverride("task.agentModelOverrides")),
				planner: sibling.resolveRoleModelWithThinking("planner"),
			});
			const expectedSiblingRole = {
				override: { planner: expect.stringContaining("fixture/nested/second") },
				planner: { model: second, thinkingLevel: Effort.High },
			};
			expect(readSiblingRole()).toMatchObject(expectedSiblingRole);
			if (outcome === "delayed") {
				const { promise: gate, resolve: release } = Promise.withResolvers<void>();
				const { promise: started, resolve: entered } = Promise.withResolvers<void>();
				let blocked = false;
				vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async () => {
					if (!blocked) {
						blocked = true;
						entered();
						await gate;
					}
					return "fixture-key";
				});
				const transition = f.session.newSession();
				try {
					await started;
					expect(readSiblingRole()).toMatchObject(expectedSiblingRole);
				} finally {
					release();
				}
				await expect(transition).resolves.toBe(true);
				expect(readSiblingRole()).toMatchObject(expectedSiblingRole);
			} else {
				const available = vi.spyOn(f.registry, "getAvailable").mockReturnValue([]);
				const all = vi.spyOn(f.registry, "getAll").mockReturnValue([]);
				await expect(f.session.newSession()).rejects.toThrow(/No usable model/);
				expect(readSiblingRole().override).toMatchObject(expectedSiblingRole.override);
				available.mockReturnValue([first, second, third]);
				all.mockReturnValue([first, second, third]);
				expect(readSiblingRole()).toMatchObject(expectedSiblingRole);
			}
		}
	});

	it("restores role ownership tokens after a failed profile rollback so session-only roles do not leak", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const firstProfile: ModelProfileDefinition = {
			name: "fixture/rollback-owner-a",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/first:high",
				executor: "fixture/nested/second:low",
			},
		};
		const secondProfile: ModelProfileDefinition = {
			name: "fixture/rollback-owner-b",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/nested/third:high",
				executor: "fixture/first:high",
			},
		};
		installProfiles(f, firstProfile, secondProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await expect(f.controls.selectProfile({ name: firstProfile.name, scope: "session" })).resolves.toMatchObject({
			scope: "session",
			durability: "session",
			applied: true,
		});
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor).toBe("fixture/nested/second:low");
		const finish = vi
			.spyOn(f.session, "finishPreparedProfileModelSelection")
			.mockRejectedValueOnce(new Error("strict refresh failed"));
		await expect(f.controls.selectProfile({ name: secondProfile.name, scope: "session" })).rejects.toThrow();
		finish.mockRestore();
		expect(f.session.getActiveModelProfile()).toBe(firstProfile.name);
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor).toBe("fixture/nested/second:low");
		f.session.clearSessionOnlyModelProfileState();
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor ?? "").not.toBe("fixture/nested/second:low");
		expect(f.session.getAgentModelOverrides().executor).toEqual(["fixture/first:low"]);
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: first,
			thinkingLevel: Effort.Low,
		});
	});

	it("does not claim a sibling's same-valued role revision published during recovered profile activation", async () => {
		const f = await fixture(true);
		await preparePreservedProfileRestoreFixture(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		const originalSyncEagerDelegation = session.syncEagerDelegation.bind(session);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(session, "syncEagerDelegation").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered.resolve();
				await release.promise;
			}
			await originalSyncEagerDelegation();
		});
		let sibling: AgentSession | undefined;
		let siblingControls: SdkPreferenceControls | undefined;
		let originalPlannerRevision: symbol | undefined;
		let siblingPlannerRevision: symbol | undefined;
		try {
			const transition = session.newSession();
			try {
				await entered.promise;
				const temporary = structuredClone(settings.getOverride("task.agentModelOverrides")) ?? {};
				expect(temporary.planner).toBe("fixture/nested/second:high");
				originalPlannerRevision = settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
				expect(originalPlannerRevision).toBeDefined();
				settings.override("task.agentModelOverrides", temporary, Symbol("sibling-same-role"), {
					claimedKeys: ["planner"],
				});
				siblingPlannerRevision = settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
				expect(siblingPlannerRevision).toBeDefined();
				expect(siblingPlannerRevision).not.toBe(originalPlannerRevision);
			} finally {
				release.resolve();
			}
			await expect(transition).resolves.toBe(true);
			expect(session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
			expect(settings.getOverride("task.agentModelOverrides")?.planner).toBe("fixture/nested/second:high");
			expect(
				session.getProfileInstalledOverrideState().installedAgentModelOverrideEntryRevisions?.get("planner"),
			).toBe(originalPlannerRevision);
			const successorProfile: ModelProfileDefinition = {
				name: "fixture/successor-default-only",
				source: "user",
				requiredProviders: ["fixture"],
				modelMapping: { default: "fixture/nested/third:high" },
			};
			installProfiles(f, firstDefaultProfile, secondDefaultProfile, successorProfile);
			sibling = createSession(settings, f.registry, SessionManager.inMemory(f.cwd));
			f.sessions.push(sibling);
			siblingControls = createSdkPreferenceControls(sibling);
			await expect(
				siblingControls.selectProfile({ name: successorProfile.name, scope: "global" }),
			).resolves.toMatchObject({ applied: true });
			expect(settings.getOverride("task.agentModelOverrides")?.planner).toBe("fixture/nested/second:high");
			session.clearSessionOnlyModelProfileState();
			expect(settings.getOverride("task.agentModelOverrides")?.planner).toBe("fixture/nested/second:high");
			expect(settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(siblingPlannerRevision);
			expect(sibling.resolveRoleModelWithThinking("planner")).toMatchObject({
				model: second,
				thinkingLevel: Effort.High,
			});
		} finally {
			release.resolve();
			siblingControls?.dispose();
			await sibling?.dispose();
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it.each([
		"planner",
		"empty",
		"clear",
	] as const)("preserves a sibling %s publication when recovered profile activation is cancelled", async change => {
		const f = await fixture(true);
		await preparePreservedProfileRestoreFixture(f);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		const originalSyncEagerDelegation = session.syncEagerDelegation.bind(session);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let blocked = false;
		vi.spyOn(session, "syncEagerDelegation").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered.resolve();
				await release.promise;
			}
			await originalSyncEagerDelegation();
		});
		const siblingRevision = Symbol("sibling");
		let clearRevision: symbol | undefined;
		if (change === "clear") settings.override("task.agentModelOverrides", {});
		let temporaryExecutorRevision: symbol | undefined;
		let originalPlannerRevision: symbol | undefined;
		let siblingPlannerRevision: symbol | undefined;
		try {
			const transition = session.newSession();
			try {
				await entered.promise;
				const temporary = structuredClone(settings.getOverride("task.agentModelOverrides")) ?? {};
				expect(temporary.executor).toBe("fixture/first:low");
				expect(temporary.planner).toBe("fixture/nested/second:high");
				temporaryExecutorRevision = settings.getOverrideEntryRevision("task.agentModelOverrides", "executor");
				expect(temporaryExecutorRevision).toBeDefined();
				originalPlannerRevision = settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
				expect(originalPlannerRevision).toBeDefined();
				if (change === "clear") {
					settings.clearOverride("task.agentModelOverrides");
					clearRevision = settings.getOverrideRevision("task.agentModelOverrides");
					expect(clearRevision).toBeDefined();
				} else if (change === "empty") settings.override("task.agentModelOverrides", {}, siblingRevision);
				else {
					settings.override("task.agentModelOverrides", temporary, siblingRevision, {
						claimedKeys: ["planner"],
					});
					siblingPlannerRevision = settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
					expect(siblingPlannerRevision).toBeDefined();
					expect(siblingPlannerRevision).not.toBe(originalPlannerRevision);
					expect(settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBe(
						temporaryExecutorRevision,
					);
				}
				settings.setGlobalModelRole("default", "fixture/first");
				settings.unset("modelProfile.ownership");
				settings.unset("modelProfile.default");
				await settings.flush();
			} finally {
				release.resolve();
			}
			await expect(transition).resolves.toBe(true);
			if (change !== "planner") {
				expect(settings.hasOverride("task.agentModelOverrides")).toBe(change === "empty");
				expect(settings.getOverrideRevision("task.agentModelOverrides")).toBe(
					change === "empty" ? siblingRevision : clearRevision,
				);
				expect(settings.getOverride("task.agentModelOverrides")).toEqual(change === "empty" ? {} : undefined);
				return;
			}
			expect(settings.getOverride("task.agentModelOverrides")).toEqual({
				planner: "fixture/nested/second:high",
			});
			expect(settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(siblingPlannerRevision);
			expect(settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBeUndefined();
		} finally {
			release.resolve();
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("restores the prior executor ownership token after a failed same-valued profile rollback", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const firstProfile: ModelProfileDefinition = {
			name: "fixture/same-value-rollback-a",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/first:high",
				executor: "fixture/nested/second:low",
			},
		};
		const secondProfile: ModelProfileDefinition = {
			name: "fixture/same-value-rollback-b",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/nested/third:high",
				executor: "fixture/nested/second:low",
			},
		};
		installProfiles(f, firstProfile, secondProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await expect(f.controls.selectProfile({ name: firstProfile.name, scope: "session" })).resolves.toMatchObject({
			scope: "session",
			durability: "session",
			applied: true,
		});
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor).toBe("fixture/nested/second:low");
		const previousModelRoles = structuredClone(f.settings.getOverride("modelRoles"));
		const previousAgentOverrides = structuredClone(f.settings.getOverride("task.agentModelOverrides"));
		const previousModelRoleEntryRevisions = new Map<string, symbol | undefined>(
			Object.keys(previousModelRoles ?? {}).map(
				role => [role, f.settings.getOverrideEntryRevision("modelRoles", role)] as const,
			),
		);
		const previousExecutorRevision = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor");
		expect(previousExecutorRevision).toBeDefined();
		const finish = vi
			.spyOn(f.session, "finishPreparedProfileModelSelection")
			.mockRejectedValueOnce(new Error("strict refresh failed"));
		await expect(f.controls.selectProfile({ name: secondProfile.name, scope: "session" })).rejects.toThrow(
			"The preference operation could not be completed.",
		);
		expect(finish).toHaveBeenCalledTimes(1);
		finish.mockRestore();
		expect(f.session.getActiveModelProfile()).toBe(firstProfile.name);
		expect(f.settings.getOverride("modelRoles")).toEqual(previousModelRoles);
		expect(f.settings.getOverride("task.agentModelOverrides")).toEqual(previousAgentOverrides);
		for (const [role, revision] of previousModelRoleEntryRevisions) {
			expect(f.settings.getOverrideEntryRevision("modelRoles", role)).toBe(revision);
		}
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBe(
			previousExecutorRevision,
		);
		f.session.clearSessionOnlyModelProfileState();
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor).toBeUndefined();
		expect(f.session.getAgentModelOverrides().executor).toEqual(["fixture/first:low"]);
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: first,
			thinkingLevel: Effort.Low,
		});
	});

	it("preserves a sibling's same-key role republish made during a strict profile failure", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const firstProfile: ModelProfileDefinition = {
			name: "fixture/strict-sibling-a",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/first:high",
				executor: "fixture/nested/second:low",
				planner: "fixture/nested/second:high",
			},
		};
		const secondProfile: ModelProfileDefinition = {
			name: "fixture/strict-sibling-b",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/nested/third:high",
				executor: "fixture/nested/third:high",
				planner: "fixture/nested/third:high",
			},
		};
		installProfiles(f, firstProfile, secondProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await expect(f.controls.selectProfile({ name: firstProfile.name, scope: "session" })).resolves.toMatchObject({
			applied: true,
		});
		const previousPlannerRevision = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
		expect(previousPlannerRevision).toBeDefined();
		expect(f.settings.getOverride("task.agentModelOverrides")?.planner).toBe("fixture/nested/second:high");
		let siblingExecutorRevision: symbol | undefined;
		const finish = vi.spyOn(f.session, "finishPreparedProfileModelSelection").mockImplementationOnce(async () => {
			const temporary = structuredClone(f.settings.getOverride("task.agentModelOverrides")) ?? {};
			expect(temporary.executor).toBe("fixture/nested/third:high");
			expect(temporary.planner).toBe("fixture/nested/third:high");
			f.settings.override("task.agentModelOverrides", temporary, Symbol("sibling-strict-failure"), {
				claimedKeys: ["executor"],
			});
			siblingExecutorRevision = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor");
			expect(siblingExecutorRevision).toBeDefined();
			throw new Error("strict refresh failed");
		});
		await expect(f.controls.selectProfile({ name: secondProfile.name, scope: "session" })).rejects.toThrow(
			"The preference operation could not be completed.",
		);
		expect(finish).toHaveBeenCalledTimes(1);
		finish.mockRestore();
		expect(f.session.getActiveModelProfile()).toBe(firstProfile.name);
		expect(f.settings.getOverride("task.agentModelOverrides")?.executor).toBe("fixture/nested/third:high");
		expect(f.settings.getOverride("task.agentModelOverrides")?.planner).toBe("fixture/nested/second:high");
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBe(siblingExecutorRevision);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(previousPlannerRevision);
		expect(f.session.model?.id).toBe("first");
	});

	it("does not claim a role republished by a synchronous settings listener during profile activation", async () => {
		const f = await fixture(true);
		const listenerProfile: ModelProfileDefinition = {
			name: "fixture/listener-republish",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/first:high",
				executor: "fixture/nested/second:low",
				planner: "fixture/nested/second:high",
			},
		};
		installProfiles(f, listenerProfile);
		let triggered = false;
		let originalExecutorRevision: symbol | undefined;
		let originalPlannerRevision: symbol | undefined;
		let siblingExecutorRevision: symbol | undefined;
		const cleanup = f.settings.onChanged(settingPath => {
			if (settingPath !== "task.agentModelOverrides" || triggered) return;
			triggered = true;
			originalExecutorRevision = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor");
			originalPlannerRevision = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
			const current = structuredClone(f.settings.getOverride("task.agentModelOverrides")) ?? {};
			f.settings.override("task.agentModelOverrides", current, Symbol("listener-same-value"), {
				claimedKeys: ["executor"],
			});
			siblingExecutorRevision = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor");
		});
		try {
			await expect(
				f.controls.selectProfile({ name: listenerProfile.name, scope: "session" }),
			).resolves.toMatchObject({ applied: true });
			expect(triggered).toBe(true);
			expect(originalExecutorRevision).toBeDefined();
			expect(originalPlannerRevision).toBeDefined();
			expect(siblingExecutorRevision).toBeDefined();
			expect(siblingExecutorRevision).not.toBe(originalExecutorRevision);
			const installed = f.session.getProfileInstalledOverrideState();
			expect(installed.installedAgentModelOverrideEntryRevisions?.get("executor")).toBe(originalExecutorRevision);
			expect(installed.installedAgentModelOverrideEntryRevisions?.get("planner")).toBe(originalPlannerRevision);
			expect(f.settings.getOverride("task.agentModelOverrides")).toEqual({
				executor: "fixture/nested/second:low",
				planner: "fixture/nested/second:high",
			});
			f.session.clearSessionOnlyModelProfileState();
			expect(f.settings.getOverride("task.agentModelOverrides")).toEqual({
				executor: "fixture/nested/second:low",
			});
			expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBe(
				siblingExecutorRevision,
			);
			expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBeUndefined();
		} finally {
			cleanup();
		}
	});

	it("keeps sibling role entry tokens when session cleanup removes a profile-installed key", async () => {
		const f = await fixture(true);
		const cleanupProfile: ModelProfileDefinition = {
			name: "fixture/cleanup-preserves-other-keys",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture/first:high",
				executor: "fixture/nested/second:low",
			},
		};
		const reviewerSelector = "fixture/nested/second:high";
		const plannerSelector = "fixture/nested/second:high";
		f.settings.override("modelRoles", { reviewer: reviewerSelector }, Symbol("sibling-reviewer"), {
			claimedKeys: ["reviewer"],
		});
		f.settings.override("task.agentModelOverrides", { planner: plannerSelector }, Symbol("sibling-planner"), {
			claimedKeys: ["planner"],
		});
		const reviewerRevision = f.settings.getOverrideEntryRevision("modelRoles", "reviewer");
		const plannerRevision = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
		expect(reviewerRevision).toBeDefined();
		expect(plannerRevision).toBeDefined();
		installProfiles(f, cleanupProfile);
		await expect(f.controls.selectProfile({ name: cleanupProfile.name, scope: "session" })).resolves.toMatchObject({
			applied: true,
		});
		expect(f.settings.getOverride("modelRoles")).toEqual({ reviewer: reviewerSelector });
		expect(f.session.model?.id).toBe("first");
		expect(f.settings.getOverride("task.agentModelOverrides")).toMatchObject({
			planner: plannerSelector,
			executor: "fixture/nested/second:low",
		});
		expect(f.settings.getOverrideEntryRevision("modelRoles", "reviewer")).toBe(reviewerRevision);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(plannerRevision);
		f.session.clearSessionOnlyModelProfileState();
		expect(f.settings.getOverride("modelRoles")).toEqual({ reviewer: reviewerSelector });
		expect(f.settings.getOverride("task.agentModelOverrides")).toEqual({ planner: plannerSelector });
		expect(f.settings.getOverrideEntryRevision("modelRoles", "reviewer")).toBe(reviewerRevision);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(plannerRevision);
	});

	it("preserves profile role entry tokens across a configured binding reapplication", async () => {
		const f = await fixture(true, true, undefined, { modelRoles: { default: "fixture/first:high" } });
		await expect(f.controls.selectProfile({ name: profile.name, scope: "session" })).resolves.toMatchObject({
			profileId: profile.name,
			scope: "session",
			applied: true,
		});
		const plannerRevision = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
		expect(plannerRevision).toBeDefined();
		expect(f.settings.getOverride("task.agentModelOverrides")?.planner).toBe("fixture/nested/second:high");
		f.registry.applyConfiguredModelBindings(f.settings);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(plannerRevision);
		expect(f.settings.getOverride("task.agentModelOverrides")?.planner).toBe("fixture/nested/second:high");
		await f.session.newSession();
		expect(f.session.getActiveModelProfile()).toBeUndefined();
		expect(f.settings.getOverride("task.agentModelOverrides")?.planner).toBeUndefined();
		expect(f.session.getAgentModelOverrides().planner).toBeUndefined();
		expect(f.settings.getOverride("modelRoles")).toMatchObject({ default: "fixture/first:high" });
	});

	it("reports a preserved session selection as committed-unapplied when post-promotion refresh fails", async () => {
		const f = await fixture();
		vi.spyOn(f.session.agent, "setModel").mockImplementationOnce(() => {
			throw new Error("post-promotion failure");
		});
		const result = await f.controls.selectModel({
			provider: "fixture",
			modelId: second.id,
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(result).toMatchObject({
			scope: "session",
			durability: "session",
			applied: false,
			application: "committed-unapplied",
		});
		expect(result).not.toHaveProperty("committedVersion");
		expect(f.session.sessionLifecycle.disposed).toBe(true);
	});

	it("completes a fresh-audit restart after a preserved pick and restores the global profile, seed and admission", async () => {
		const f = await fixture(true);
		await preparePreservedProfileRestoreFixture(f);
		const previousSessionId = f.session.sessionManager.getSessionId();
		const verdict: FreshAuditVerdict = {
			verdict: "OKAY",
			goal: "Restore the preserved global profile after an audit restart",
			premise_assessment: "The preserved pick is session-local and the global profile remains configured.",
			hidden_assumptions: [],
			goal_mismatches: [],
			alternative_strategy: "Keep the global profile and restore it on the successor.",
			repeats_prior_audit: false,
			evidence_refs: ["user:1"],
		};
		const runCritic: CriticRunner = async options => ({
			index: options.index,
			id: options.id,
			agent: options.agent.name,
			agentSource: options.agent.source,
			task: options.task,
			exitCode: 0,
			output: JSON.stringify(verdict),
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
		});
		const audit = await runFreshAudit(f.session, { runCritic });
		await f.session.sessionManager.flush();
		const result = await restartFromAuditArtifact(f.session, audit.artifact);
		expect(result?.previousSessionId).toBe(previousSessionId);
		expect(f.session.sessionManager.getSessionId()).not.toBe(previousSessionId);
		expect(f.session.model).toMatchObject({ provider: "fixture", id: "first" });
		expect(f.session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
		expect(f.session.getSessionDefaultModelSelector()).toContain("fixture/first");
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			origin: "profile-activation",
			identity: firstDefaultProfile.name,
		});
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: first,
			thinkingLevel: Effort.Low,
		});
		expect(f.session.resolveRoleModelWithThinking("planner")).toMatchObject({
			model: second,
			thinkingLevel: Effort.High,
		});
		expect(
			f.session.sessionManager
				.getBranchForFidelity()
				.find(entry => entry.type === "custom_message" && entry.customType === FRESH_AUDIT_RESTART_MESSAGE_TYPE),
		).toMatchObject({
			type: "custom_message",
			customType: FRESH_AUDIT_RESTART_MESSAGE_TYPE,
			display: true,
			attribution: "user",
		});
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await f.session.prompt("request after audit restart");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
	}, 30_000);

	it("retains profile default fallback candidates when restoration uses the Settings default", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const chainProfile: ModelProfileDefinition = {
			name: "fixture/chain-default-profile",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: ["fixture/first", "fixture/nested/second"], executor: "fixture/first:low" },
		};
		installProfiles(f, chainProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await f.controls.selectProfile({ name: chainProfile.name, scope: "global" });
		f.settings.setGlobalModelRole("default", "fixture/nested/third");
		await f.settings.flush();
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/third",
			scope: "session",
			preserveGlobalProfile: true,
		});
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([third]);
		await f.session.newSession();
		expect(f.session.model).toBe(third);
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			entries: ["fixture/first", "fixture/nested/second"],
			origin: "profile-activation",
			identity: chainProfile.name,
		});
	});

	it("executes the Settings default on the first request and reconsiders recovered profile candidates", async () => {
		const requests: Model[] = [];
		const f = await fixture(true, true, model => {
			requests.push(model);
			return successfulStream(model);
		});
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const chainProfile: ModelProfileDefinition = {
			name: "fixture/chain-default-profile",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: ["fixture/first", "fixture/nested/second"], executor: "fixture/first:low" },
		};
		installProfiles(f, chainProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await f.controls.selectProfile({ name: chainProfile.name, scope: "global" });
		f.settings.setGlobalModelRole("default", "fixture/nested/third");
		await f.settings.flush();
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/third",
			scope: "session",
			preserveGlobalProfile: true,
		});
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([third]);
		await f.session.newSession();
		expect(f.session.model).toBe(third);
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			entries: ["fixture/first", "fixture/nested/second"],
			origin: "profile-activation",
			identity: chainProfile.name,
		});
		const runtimeFallback = f.session.getDefaultFallbackRuntimeState();
		expect(runtimeFallback.chain.entries).toEqual(["fixture/first", "fixture/nested/second", "fixture/nested/third"]);
		expect(runtimeFallback.controller.activeIndex).toBe(2);
		await f.session.prompt("first request");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		requests.length = 0;
		await f.session.prompt("second request");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
		expect(f.session.model).toBe(first);
	});

	it("honors sticky fallback and avoids duplicate resolution switches for preserved profile candidates", async () => {
		const requests: Model[] = [];
		const f = await fixture(true, true, model => {
			requests.push(model);
			return model.id === "first" ? failingStream(model) : successfulStream(model);
		});
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const chainProfile: ModelProfileDefinition = {
			name: "fixture/single-chain-profile",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: ["fixture/first"], executor: "fixture/first:low" },
		};
		installProfiles(f, chainProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await f.controls.selectProfile({ name: chainProfile.name, scope: "global" });
		f.settings.setGlobalModelRole("default", "fixture/nested/third");
		f.settings.set("fallback.maxAttempts", 1);
		f.settings.set("fallback.circuitCooldownMs", 0);
		f.settings.set("retry.baseDelayMs", 1);
		await f.settings.flush();
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/third",
			scope: "session",
			preserveGlobalProfile: true,
		});
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([third]);
		const switches: Array<Extract<AgentSessionEvent, { type: "model_fallback_switched" }>> = [];
		f.session.subscribe(event => {
			if (event.type === "model_fallback_switched") switches.push(event);
		});
		await f.session.newSession();
		expect(f.session.model).toBe(third);
		expect(f.session.getDefaultFallbackRuntimeState().chain.entries).toEqual([
			"fixture/first",
			"fixture/nested/third",
		]);
		expect(switches).toEqual([]);
		switches.length = 0;
		await f.session.prompt("unavailable one");
		await f.session.waitForIdle();
		await f.session.prompt("unavailable two");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual([
			"fixture/nested/third",
			"fixture/nested/third",
		]);
		expect(switches).toEqual([]);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		requests.length = 0;
		await f.session.prompt("profile candidate fails");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first", "fixture/nested/third"]);
		expect(f.session.model).toBe(third);
		expect(switches).toEqual([expect.objectContaining({ from: "fixture/first", to: "fixture/nested/third" })]);
		f.settings.set("retry.fallbackRevertPolicy", "never");
		const switchCount = switches.length;
		requests.length = 0;
		await f.session.prompt("sticky settings fallback");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
		expect(switches).toHaveLength(switchCount);
		expect(f.session.model).toBe(third);
	});

	it("reconsiders unavailable preserved candidates even after a sibling candidate fails a request", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const chainProfile: ModelProfileDefinition = {
			name: "fixture/two-candidate-profile",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: ["fixture/first", "fixture/nested/second"],
				executor: "fixture/first:low",
			},
		};
		installProfiles(f, chainProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await f.controls.selectProfile({ name: chainProfile.name, scope: "global" });
		f.settings.setGlobalModelRole("default", "fixture/nested/third");
		await f.settings.flush();
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/third",
			scope: "session",
			preserveGlobalProfile: true,
		});
		f.settings.set("fallback.maxAttempts", 1);
		f.settings.set("fallback.circuitCooldownMs", 0);
		f.settings.set("retry.baseDelayMs", 1);
		await f.settings.flush();
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([third]);
		await f.session.newSession();
		expect(f.session.model).toBe(third);
		expect(f.session.getDefaultFallbackRuntimeState().chain.entries).toEqual([
			"fixture/first",
			"fixture/nested/second",
			"fixture/nested/third",
		]);
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return model.id === "nested/second" ? failingStream(model) : successfulStream(model);
		};
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([second, third]);
		await f.session.prompt("select second profile candidate");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual([
			"fixture/nested/second",
			"fixture/nested/third",
		]);
		expect(f.session.model).toBe(third);
		requests.length = 0;
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third]);
		await f.session.prompt("reconsider unavailable first candidate");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
		expect(f.session.model).toBe(first);
	});

	it("skips a catalog-present Settings default whose credential fails and reports the recovery switch", async () => {
		const f = await fixture(true);
		const alt: Model = { ...first, id: "alt", name: "Alt", provider: "fixture-alt" };
		const third: Model = { ...first, id: "nested/third", name: "Third", provider: "fixture-blocked" };
		const chainProfile: ModelProfileDefinition = {
			name: "fixture/auth-failing-default-profile",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: {
				default: "fixture-alt/alt",
				executor: "fixture/first:low",
				planner: "fixture/first:low",
			},
		};
		installProfiles(f, chainProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, alt, third]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, alt, third]);
		await f.controls.selectProfile({ name: chainProfile.name, scope: "global" });
		f.settings.setGlobalModelRole("default", "fixture-blocked/nested/third");
		await f.settings.flush();
		await f.controls.selectModel({
			provider: "fixture-blocked",
			modelId: "nested/third",
			scope: "session",
			preserveGlobalProfile: true,
		});
		vi.spyOn(f.registry, "getApiKey").mockImplementation(async model =>
			model.provider === "fixture" ? "fixture-key" : undefined,
		);
		vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async provider =>
			provider === "fixture" ? "fixture-key" : undefined,
		);
		const switches: Array<Extract<AgentSessionEvent, { type: "model_fallback_switched" }>> = [];
		f.session.subscribe(event => {
			if (event.type === "model_fallback_switched") switches.push(event);
		});
		const switchesBeforeRestore = switches.length;
		await f.session.newSession();
		expect(f.session.model).toBe(first);
		const runtime = f.session.getDefaultFallbackRuntimeState();
		expect(runtime.chain.entries[runtime.controller.activeIndex]).toContain("fixture/first");
		const restoreSwitches = switches.slice(switchesBeforeRestore);
		expect(restoreSwitches.at(-1)).toMatchObject({
			type: "model_fallback_switched",
			to: expect.stringContaining("fixture/first"),
			activeIndex: runtime.controller.activeIndex,
		});
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await f.session.prompt("first request after authenticated fallback");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
	});

	it("does not resolve raw profile providers after required proxy validation fails during restore", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const direct: Model = {
			...first,
			id: "grok-4.3",
			name: "Grok",
			provider: "xai",
			thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
		};
		const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
		const proxyProfile: ModelProfileDefinition = {
			name: "proxy-grok",
			source: "builtin",
			requiredProviders: ["xai"],
			modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
		};
		installProfiles(f, proxyProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third, direct, proxied]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third, direct, proxied]);
		vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
		f.settings.set("modelProfile.proxyProvider", "litellm");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/third",
			scope: "session",
			preserveGlobalProfile: true,
		});
		f.settings.setGlobalModelRole("default", "fixture/nested/third");
		f.settings.set("modelProfile.proxyProvider", "missing-proxy");
		await f.settings.flush();
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			await session.newSession();
			expect(session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			expect(session.getConfiguredModelChainState("default")?.entries ?? []).not.toContain("xai/grok-4.3:medium");
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("revalidates the current required proxy policy during live preserved restore", async () => {
		for (const proxyCase of [
			{ provider: "missing-proxy", configured: ["litellm"], unauthenticated: undefined },
			{ provider: "openrouter", configured: ["litellm", "openrouter"], unauthenticated: "openrouter" },
		] as const) {
			const f = await fixture(true);
			const third: Model = { ...first, id: "nested/third", name: "Third" };
			const direct: Model = {
				...first,
				id: "grok-4.3",
				name: "Grok",
				provider: "xai",
				thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
			};
			const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
			const proxyProfile: ModelProfileDefinition = {
				name: "proxy-grok",
				source: "builtin",
				requiredProviders: ["xai"],
				modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
			};
			installProfiles(f, proxyProfile);
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third, direct, proxied]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third, direct, proxied]);
			vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue([...proxyCase.configured]);
			f.settings.set("modelProfile.proxyProvider", "litellm");
			f.settings.set("modelProfile.proxyMode", "always");
			await f.settings.flush();
			const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
			expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
			await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/third",
				scope: "session",
				preserveGlobalProfile: true,
			});
			f.settings.setGlobalModelRole("default", "fixture/nested/third");
			f.settings.set("modelProfile.proxyProvider", proxyCase.provider);
			await f.settings.flush();
			if (proxyCase.unauthenticated) {
				vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async provider =>
					provider === proxyCase.unauthenticated ? undefined : "fixture-key",
				);
			}
			const requests: Model[] = [];
			f.session.agent.streamFn = model => {
				requests.push(model);
				return successfulStream(model);
			};
			await f.session.newSession();
			expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			const entries = f.session.getConfiguredModelChainState("default")?.entries ?? [];
			expect(entries).not.toContain("xai/grok-4.3:medium");
			expect(entries).not.toContain("litellm/xai/grok-4.3:medium");
			await f.session.prompt("request after live proxy revalidation");
			await f.session.waitForIdle();
			expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
		}
	});

	it("republishes proxied default chain and task roles when a preserved restore changes an active built-in profile to a valid required proxy", async () => {
		const f = await fixture(true);
		const direct: Model = {
			...first,
			id: "grok-4.3",
			name: "Grok",
			provider: "xai",
			thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
		};
		const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
		const proxyProfile: ModelProfileDefinition = {
			name: "proxy-grok",
			source: "builtin",
			requiredProviders: ["xai"],
			modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
		};
		installProfiles(f, proxyProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, direct, proxied]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, direct, proxied]);
		const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(f.session.model).toMatchObject({ provider: "xai", id: "grok-4.3" });
		expect(f.session.getAgentModelOverrides().executor).toBe("xai/grok-4.3:high");
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: direct,
			thinkingLevel: Effort.High,
		});
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(f.session.model).toBe(second);
		vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
		f.settings.set("modelProfile.proxyProvider", "litellm");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toMatchObject({ provider: "litellm", id: "xai/grok-4.3" });
		expect(f.session.getActiveModelProfile()).toBe(proxyProfile.name);
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			entries: ["litellm/xai/grok-4.3:medium"],
			origin: "profile-activation",
		});
		expect(f.session.getAgentModelOverrides().executor).toBe("litellm/xai/grok-4.3:high");
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: proxied,
			thinkingLevel: Effort.High,
		});
		await f.session.prompt("request after proxy policy change");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["litellm/xai/grok-4.3"]);
	});

	it("uses the replacement required proxy for both the default request and task executor when the proxy changes during restore", async () => {
		const f = await fixture(true);
		const direct: Model = {
			...first,
			id: "grok-4.3",
			name: "Grok",
			provider: "xai",
			thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
		};
		const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
		const replacement: Model = { ...proxied, name: "OpenRouter Grok", provider: "openrouter" };
		const proxyProfile: ModelProfileDefinition = {
			name: "proxy-grok",
			source: "builtin",
			requiredProviders: ["xai"],
			modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
		};
		installProfiles(f, proxyProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, direct, proxied, replacement]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, direct, proxied, replacement]);
		const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(f.session.model).toMatchObject({ provider: "xai", id: "grok-4.3" });
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(f.session.model).toBe(second);
		vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm", "openrouter"]);
		f.settings.set("modelProfile.proxyProvider", "litellm");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalSyncEagerDelegation = f.session.syncEagerDelegation.bind(f.session);
		let blocked = false;
		vi.spyOn(f.session, "syncEagerDelegation").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered.resolve();
				await release.promise;
			}
			await originalSyncEagerDelegation();
		});
		const transition = f.session.newSession();
		try {
			await entered.promise;
			f.settings.set("modelProfile.proxyProvider", "openrouter");
			await f.settings.flush();
		} finally {
			release.resolve();
		}
		await expect(transition).resolves.toBe(true);
		expect(f.session.model).toMatchObject({ provider: "openrouter", id: "xai/grok-4.3" });
		expect(f.session.getActiveModelProfile()).toBe(proxyProfile.name);
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			entries: ["openrouter/xai/grok-4.3:medium"],
			origin: "profile-activation",
		});
		expect(f.session.getAgentModelOverrides().executor).toBe("openrouter/xai/grok-4.3:high");
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: replacement,
			thinkingLevel: Effort.High,
		});
		await f.session.prompt("request after proxy changed during restore");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["openrouter/xai/grok-4.3"]);
	});

	async function recoverBareProxySibling() {
		const f = await fixture(true);
		const direct: Model = { ...first, id: "grok-4.3", provider: "xai" };
		const proxied: Model = { ...direct, id: "xai/grok-4.3", provider: "litellm" };
		const proxyProfile: ModelProfileDefinition = {
			name: "proxy-grok",
			source: "builtin",
			requiredProviders: ["xai"],
			modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
		};
		installProfiles(f, proxyProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, direct, proxied]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, direct, proxied]);
		await f.controls.writeModelDefaults({
			roles: [{ target: "task.agentModelOverrides", role: "executor", chain: null }],
		});
		f.settings.override("task.agentModelOverrides", { planner: "fixture/nested/second:high" }, Symbol("planner"), {
			claimedKeys: ["planner"],
		});
		await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
		expect(f.session.getAgentModelOverrides().executor).toBe("xai/grok-4.3:high");
		const shared = structuredClone(f.settings.getOverride("task.agentModelOverrides"));
		const revision = f.settings.getOverrideRevision("task.agentModelOverrides");
		const executor = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor");
		const planner = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
		expect(executor).toBeDefined();
		expect(planner).toBeDefined();
		const session = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(session);
		await preserveSecond(session);
		expect(session.getProfileInstalledOverrideState().agentModelOverrides.size).toBe(0);
		f.settings.setGlobalModelRole("default", "fixture/first");
		vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
		f.settings.set("modelProfile.proxyProvider", "missing-proxy");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		await expect(session.newSession()).resolves.toBe(true);
		expect(session.model).toBe(first);
		expect(session.getAgentModelOverrides().executor).toBeUndefined();
		expect(session.resolveRoleModelWithThinking("executor").model).toBeUndefined();
		expect(modelSelectorList(await dispatchSdkExecutorModel({ ...f, session }))).toEqual(["fixture/first"]);
		expect(session.getAgentModelOverrides().planner).toBe("fixture/nested/second:high");
		expect(f.settings.getOverride("task.agentModelOverrides")).toEqual(shared);
		expect(f.settings.getOverrideRevision("task.agentModelOverrides")).toBe(revision);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBe(executor);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(planner);
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: direct,
			thinkingLevel: Effort.High,
		});
		expect(modelSelectorList(await dispatchSdkExecutorModel(f))).toEqual(["xai/grok-4.3:high"]);
		f.settings.set("modelProfile.proxyProvider", "litellm");
		f.settings.set("defaultThinkingLevel", Effort.Low);
		await f.settings.flush();
		await expect(session.newSession()).resolves.toBe(true);
		expect(session.model).toMatchObject({ provider: "litellm", id: proxied.id });
		expect(session.thinkingLevel).toBe(Effort.Medium);
		expect(
			session.sessionManager.getBranch().findLast(entry => entry.type === "thinking_level_change")?.thinkingLevel,
		).toBe(Effort.Medium);
		expect(modelSelectorList(await dispatchSdkExecutorModel({ ...f, session }))).toEqual([
			"litellm/xai/grok-4.3:high",
		]);
		return { f, session, planner };
	}

	async function preserveSecond(session: AgentSession) {
		const controls = createSdkPreferenceControls(session);
		try {
			await controls.selectModel({
				provider: "fixture",
				modelId: second.id,
				scope: "session",
				preserveGlobalProfile: true,
			});
			expect(session.model).toBe(second);
		} finally {
			controls.dispose();
		}
	}

	async function failRequiredProxyRestore(f: Fixture, session: AgentSession) {
		f.settings.set("modelProfile.proxyProvider", "missing-proxy");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		await expect(session.newSession()).resolves.toBe(true);
		expect(session.model).toBe(first);
		expect(modelSelectorList(await dispatchSdkExecutorModel({ ...f, session }))).toEqual(["fixture/first"]);
		expect(session.getAgentModelOverrides().executor).toBeUndefined();
		expect(session.resolveRoleModelWithThinking("executor").model).toBeUndefined();
		expect(session.getAgentModelOverrides().planner).toBe("fixture/nested/second:high");
	}

	it("isolates a bare sibling's failed required proxy restore and task dispatch from the profile publisher", async () => {
		const { f, session, planner } = await recoverBareProxySibling();
		await preserveSecond(session);
		await failRequiredProxyRestore(f, session);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(planner);
		expect(modelSelectorList(await dispatchSdkExecutorModel(f))).toEqual(["xai/grok-4.3:high"]);
	});

	async function checkSiblingPublication(f: Fixture, session: AgentSession) {
		const shared = structuredClone(f.settings.getOverride("task.agentModelOverrides"));
		expect(shared?.executor).toBe("xai/grok-4.3:high");
		const revision = f.settings.getOverrideRevision("task.agentModelOverrides");
		const executor = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor");
		const planner = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
		expect(executor).toBeDefined();
		expect(planner).toBeDefined();
		await failRequiredProxyRestore(f, session);
		expect(f.settings.getOverride("task.agentModelOverrides")).toEqual(shared);
		expect(f.settings.getOverrideRevision("task.agentModelOverrides")).toBe(revision);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBe(executor);
		expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(planner);
	}

	it("excludes a sibling's direct republication of the same profile after a proxied install", async () => {
		const { f, session } = await recoverBareProxySibling();
		await preserveSecond(session);
		const publisher = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(publisher);
		await preserveSecond(publisher);
		f.settings.set("modelProfile.proxyMode", "fallback");
		await f.settings.flush();
		await expect(publisher.newSession()).resolves.toBe(true);
		await checkSiblingPublication(f, session);
		expect(modelSelectorList(await dispatchSdkExecutorModel({ ...f, session: publisher }))).toEqual([
			"xai/grok-4.3:high",
		]);
	});

	it("excludes a sibling's temporary direct publication while syncEagerDelegation is pending", async () => {
		const { f } = await recoverBareProxySibling();
		const session = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(session);
		await preserveSecond(session);
		expect(session.getProfileInstalledOverrideState().agentModelOverrides.size).toBe(0);
		const publisher = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(publisher);
		await preserveSecond(publisher);
		f.settings.set("modelProfile.proxyMode", "fallback");
		await f.settings.flush();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sync = publisher.syncEagerDelegation.bind(publisher);
		vi.spyOn(publisher, "syncEagerDelegation").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			await sync();
		});
		const transition = publisher.newSession();
		try {
			await expect(Promise.race([entered.promise, transition])).resolves.toBeUndefined();
			await checkSiblingPublication(f, session);
		} finally {
			release.resolve();
			await expect(transition).resolves.toBe(true);
		}
	});

	it("falls back to the independent default without leaving direct task roles after required proxy validation fails during restore", async () => {
		for (const proxyCase of [
			{ provider: "missing-proxy", configured: ["litellm"], unauthenticated: undefined },
			{ provider: "openrouter", configured: ["litellm", "openrouter"], unauthenticated: "openrouter" },
		] as const) {
			const f = await fixture(true);
			const direct: Model = {
				...first,
				id: "grok-4.3",
				name: "Grok",
				provider: "xai",
				thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
			};
			const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
			const third: Model = { ...first, id: "nested/third", name: "Third" };
			const proxyProfile: ModelProfileDefinition = {
				name: "proxy-grok",
				source: "builtin",
				requiredProviders: ["xai"],
				modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
			};
			installProfiles(f, proxyProfile);
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third, direct, proxied]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third, direct, proxied]);
			const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
			expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
			expect(f.session.model).toMatchObject({ provider: "xai", id: "grok-4.3" });
			expect(f.session.getAgentModelOverrides().executor).toBe("xai/grok-4.3:high");
			await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/third",
				scope: "session",
				preserveGlobalProfile: true,
			});
			expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			f.settings.setGlobalModelRole("default", "fixture/nested/third");
			const siblingRevision = Symbol("sibling-planner-override");
			f.settings.override(
				"task.agentModelOverrides",
				{
					...f.settings.getOverride("task.agentModelOverrides"),
					planner: "fixture/nested/second:high",
				},
				siblingRevision,
			);
			vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue([...proxyCase.configured]);
			f.settings.set("modelProfile.proxyProvider", proxyCase.provider);
			f.settings.set("modelProfile.proxyMode", "always");
			await f.settings.flush();
			if (proxyCase.unauthenticated) {
				vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async provider =>
					provider === proxyCase.unauthenticated ? undefined : "fixture-key",
				);
			}
			const requests: Model[] = [];
			f.session.agent.streamFn = model => {
				requests.push(model);
				return successfulStream(model);
			};
			await expect(f.session.newSession()).resolves.toBe(true);
			expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			const entries = f.session.getConfiguredModelChainState("default")?.entries ?? [];
			expect(entries).not.toContain("xai/grok-4.3:medium");
			expect(entries).not.toContain("litellm/xai/grok-4.3:medium");
			expect(f.session.getAgentModelOverrides().executor).toEqual(["fixture/first:low"]);
			expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
				model: first,
				thinkingLevel: Effort.Low,
			});
			expect(f.session.getAgentModelOverrides().planner).toBe("fixture/nested/second:high");
			expect(f.session.resolveRoleModelWithThinking("planner")).toMatchObject({
				model: second,
				thinkingLevel: Effort.High,
			});
			await f.session.prompt("request after invalid proxy fallback");
			await f.session.waitForIdle();
			expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
		}
	});

	it("does not keep the previous direct executor when a valid required proxy becomes invalid during restore", async () => {
		for (const proxyCase of [
			{ provider: "missing-proxy", configured: ["litellm"], unauthenticated: undefined },
			{ provider: "openrouter", configured: ["litellm", "openrouter"], unauthenticated: "openrouter" },
		] as const) {
			const f = await fixture(true);
			const third: Model = { ...first, id: "nested/third", name: "Third" };
			const direct: Model = {
				...first,
				id: "grok-4.3",
				name: "Grok",
				provider: "xai",
				thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
			};
			const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
			const proxyProfile: ModelProfileDefinition = {
				name: "proxy-grok",
				source: "builtin",
				requiredProviders: ["xai"],
				modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
			};
			installProfiles(f, proxyProfile);
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third, direct, proxied]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third, direct, proxied]);
			const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
			expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
			expect(f.session.model).toMatchObject({ provider: "xai", id: "grok-4.3" });
			expect(f.session.getAgentModelOverrides().executor).toBe("xai/grok-4.3:high");
			await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/third",
				scope: "session",
				preserveGlobalProfile: true,
			});
			expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			f.settings.setGlobalModelRole("default", "fixture/nested/third");
			const configuredProviders = vi
				.spyOn(f.registry, "getConfiguredProviderIds")
				.mockReturnValue([...proxyCase.configured]);
			if (proxyCase.unauthenticated) {
				vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async provider =>
					provider === proxyCase.unauthenticated ? undefined : "fixture-key",
				);
			}
			f.settings.set("modelProfile.proxyProvider", "litellm");
			f.settings.set("modelProfile.proxyMode", "always");
			await f.settings.flush();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const originalSyncEagerDelegation = f.session.syncEagerDelegation.bind(f.session);
			let blocked = false;
			vi.spyOn(f.session, "syncEagerDelegation").mockImplementation(async () => {
				if (!blocked) {
					blocked = true;
					entered.resolve();
					await release.promise;
				}
				await originalSyncEagerDelegation();
			});
			const transition = f.session.newSession();
			try {
				await entered.promise;
				f.settings.set("modelProfile.proxyProvider", proxyCase.provider);
				await f.settings.flush();
			} finally {
				release.resolve();
			}
			await expect(transition).resolves.toBe(true);
			expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			const entries = f.session.getConfiguredModelChainState("default")?.entries ?? [];
			expect(entries).not.toContain("xai/grok-4.3:medium");
			expect(entries).not.toContain("litellm/xai/grok-4.3:medium");
			expect(f.settings.getOverride("task.agentModelOverrides")?.executor).not.toBe("xai/grok-4.3:high");
			expect(f.settings.get("task.agentModelOverrides").executor).toEqual(["fixture/first:low"]);
			expect(f.session.getAgentModelOverrides().executor).toEqual(["fixture/first:low"]);
			expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
				model: first,
				thinkingLevel: Effort.Low,
			});
			const requests: Model[] = [];
			f.session.agent.streamFn = model => {
				requests.push(model);
				return successfulStream(model);
			};
			await f.session.prompt("request after valid proxy became invalid during restore");
			await f.session.waitForIdle();
			expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
			configuredProviders.mockReturnValue(["litellm"]);
			f.settings.set("modelProfile.proxyProvider", "litellm");
			f.settings.set("modelProfile.proxyMode", "always");
			await f.settings.flush();
			await expect(f.session.newSession()).resolves.toBe(true);
			expect(f.session.model).toMatchObject({ provider: "litellm", id: "xai/grok-4.3" });
			expect(f.session.getActiveModelProfile()).toBe(proxyProfile.name);
			expect(f.session.getAgentModelOverrides().executor).toBe("litellm/xai/grok-4.3:high");
			expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
				model: proxied,
				thinkingLevel: Effort.High,
			});
		}
	});

	it("keeps a sibling's same-valued executor override when failed restore cleanup does not own the shared revision", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const direct: Model = {
			...first,
			id: "grok-4.3",
			name: "Grok",
			provider: "xai",
			thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
		};
		const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
		const proxyProfile: ModelProfileDefinition = {
			name: "proxy-grok",
			source: "builtin",
			requiredProviders: ["xai"],
			modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
		};
		installProfiles(f, proxyProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third, direct, proxied]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third, direct, proxied]);
		const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(f.session.getAgentModelOverrides().executor).toBe("xai/grok-4.3:high");
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/third",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
		f.settings.setGlobalModelRole("default", "fixture/nested/third");
		const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(sibling);
		const siblingRevision = Symbol("sibling-same-executor-override");
		f.settings.override(
			"task.agentModelOverrides",
			{
				...f.settings.getOverride("task.agentModelOverrides"),
				executor: "xai/grok-4.3:high",
			},
			siblingRevision,
		);
		const siblingOverride = structuredClone(f.settings.getOverride("task.agentModelOverrides"));
		expect(f.settings.getOverrideRevision("task.agentModelOverrides")).toBe(siblingRevision);
		expect(sibling.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: direct,
			thinkingLevel: Effort.High,
		});
		const configuredProviders = vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
		f.settings.set("modelProfile.proxyProvider", "missing-proxy");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
		const entries = f.session.getConfiguredModelChainState("default")?.entries ?? [];
		expect(entries).not.toContain("xai/grok-4.3:medium");
		expect(entries).not.toContain("litellm/xai/grok-4.3:medium");
		expect(structuredClone(f.settings.getOverride("task.agentModelOverrides"))).toEqual(siblingOverride);
		expect(f.settings.getOverrideRevision("task.agentModelOverrides")).toBe(siblingRevision);
		expect(sibling.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: direct,
			thinkingLevel: Effort.High,
		});
		expect(f.session.getAgentModelOverrides().executor).toEqual(["fixture/first:low"]);
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: first,
			thinkingLevel: Effort.Low,
		});
		await f.session.prompt("request after failed restore with sibling executor override");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
		configuredProviders.mockReturnValue(["litellm"]);
		f.settings.set("modelProfile.proxyProvider", "litellm");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toMatchObject({ provider: "litellm", id: "xai/grok-4.3" });
		expect(f.session.getActiveModelProfile()).toBe(proxyProfile.name);
		expect(f.session.getAgentModelOverrides().executor).toBe("litellm/xai/grok-4.3:high");
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: proxied,
			thinkingLevel: Effort.High,
		});
	});

	it("keeps a sibling's pre-publication executor revision when a valid proxy becomes invalid during restore", async () => {
		const f = await fixture(true);
		const third: Model = { ...first, id: "nested/third", name: "Third" };
		const direct: Model = {
			...first,
			id: "grok-4.3",
			name: "Grok",
			provider: "xai",
			thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
		};
		const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
		const proxyProfile: ModelProfileDefinition = {
			name: "proxy-grok",
			source: "builtin",
			requiredProviders: ["xai"],
			modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
		};
		installProfiles(f, proxyProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third, direct, proxied]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third, direct, proxied]);
		const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(f.session.getAgentModelOverrides().executor).toBe("xai/grok-4.3:high");
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/third",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
		f.settings.setGlobalModelRole("default", "fixture/nested/third");
		const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
		f.sessions.push(sibling);
		const siblingRevision = Symbol("sibling-same-executor-override");
		f.settings.override(
			"task.agentModelOverrides",
			{
				...f.settings.getOverride("task.agentModelOverrides"),
				executor: "xai/grok-4.3:high",
			},
			siblingRevision,
		);
		const siblingOverride = structuredClone(f.settings.getOverride("task.agentModelOverrides"));
		expect(f.settings.getOverrideRevision("task.agentModelOverrides")).toBe(siblingRevision);
		expect(sibling.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: direct,
			thinkingLevel: Effort.High,
		});
		vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
		f.settings.set("modelProfile.proxyProvider", "litellm");
		f.settings.set("modelProfile.proxyMode", "always");
		await f.settings.flush();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const originalSyncEagerDelegation = f.session.syncEagerDelegation.bind(f.session);
		let blocked = false;
		vi.spyOn(f.session, "syncEagerDelegation").mockImplementation(async () => {
			if (!blocked) {
				blocked = true;
				entered.resolve();
				await release.promise;
			}
			await originalSyncEagerDelegation();
		});
		const transition = f.session.newSession();
		try {
			await entered.promise;
			f.settings.set("modelProfile.proxyProvider", "missing-proxy");
			await f.settings.flush();
		} finally {
			release.resolve();
		}
		await expect(transition).resolves.toBe(true);
		expect(structuredClone(f.settings.getOverride("task.agentModelOverrides"))).toEqual(siblingOverride);
		expect(f.settings.getOverrideRevision("task.agentModelOverrides")).toBe(siblingRevision);
		expect(sibling.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: direct,
			thinkingLevel: Effort.High,
		});
		expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
		const entries = f.session.getConfiguredModelChainState("default")?.entries ?? [];
		expect(entries).not.toContain("xai/grok-4.3:medium");
		expect(entries).not.toContain("litellm/xai/grok-4.3:medium");
		expect(f.session.getAgentModelOverrides().executor).toEqual(["fixture/first:low"]);
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: first,
			thinkingLevel: Effort.Low,
		});
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await f.session.prompt("request after pre-publication sibling override");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
		expect(modelSelectorList(await dispatchSdkExecutorModel(f))).toEqual(["fixture/first:low"]);
	});

	it("excludes a cancelled temporary proxy executor when a sibling rewrites it during restore", async () => {
		for (const { siblingCase, resumeMode } of [
			{ siblingCase: "added-role", resumeMode: "installed" },
			{ siblingCase: "same-selector", resumeMode: "installed" },
			{ siblingCase: "added-role", resumeMode: "direct-sdk-resume" },
			{ siblingCase: "same-selector", resumeMode: "direct-sdk-resume" },
			{ siblingCase: "same-selector", resumeMode: "shared-uninstalled" },
		] as const) {
			const f = await fixture(true);
			const third: Model = { ...first, id: "nested/third", name: "Third" };
			const direct: Model = {
				...first,
				id: "grok-4.3",
				name: "Grok",
				provider: "xai",
				thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
			};
			const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
			const proxyProfile: ModelProfileDefinition = {
				name: "proxy-grok",
				source: "builtin",
				requiredProviders: ["xai"],
				modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
			};
			installProfiles(f, proxyProfile);
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, third, direct, proxied]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, third, direct, proxied]);
			const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
			expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
			expect(f.session.getAgentModelOverrides().executor).toBe("xai/grok-4.3:high");
			await f.controls.selectModel({
				provider: "fixture",
				modelId: "nested/third",
				scope: "session",
				preserveGlobalProfile: true,
			});
			expect(f.session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
			f.settings.setGlobalModelRole("default", "fixture/nested/third");
			vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
			f.settings.set("modelProfile.proxyProvider", "litellm");
			f.settings.set("modelProfile.proxyMode", "always");
			await f.settings.flush();
			let session = f.session;
			let settings = f.settings;
			let reopened: { session: AgentSession; manager: SessionManager; settings: Settings } | undefined;
			if (resumeMode === "direct-sdk-resume") {
				const sessionFile = f.session.sessionFile;
				if (!sessionFile) throw new Error("Expected durable session file");
				await f.auth.set("fixture", { type: "api_key", key: "fixture-key" });
				await f.session.sessionManager.flush();
				reopened = await reopenSession(f, sessionFile);
				session = reopened.session;
				settings = reopened.settings;
				const installedState = session.getProfileInstalledOverrideState();
				expect(installedState.modelRoles.size).toBe(0);
				expect(installedState.agentModelOverrides.size).toBe(0);
				expect(installedState.modelRolesOverrideRevision).toBeUndefined();
				expect(installedState.agentModelOverridesOverrideRevision).toBeUndefined();
				expect(settings.getOverride("task.agentModelOverrides")).toBeUndefined();
			} else if (resumeMode === "shared-uninstalled") {
				session = createSession(settings, f.registry, SessionManager.inMemory(f.cwd));
				f.sessions.push(session);
				await preserveSecond(session);
				expect(session.getProfileInstalledOverrideState().agentModelOverrides.size).toBe(0);
				expect(settings.getOverride("task.agentModelOverrides")?.executor).toBe("xai/grok-4.3:high");
			}
			try {
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const originalSyncEagerDelegation = session.syncEagerDelegation.bind(session);
				let blocked = false;
				vi.spyOn(session, "syncEagerDelegation").mockImplementation(async () => {
					if (!blocked) {
						blocked = true;
						entered.resolve();
						await release.promise;
					}
					await originalSyncEagerDelegation();
				});
				const transition = session.newSession();
				let siblingRevision: symbol;
				let siblingExecutor: symbol | undefined;
				let siblingOverride: Record<string, ModelSelectorValue>;
				try {
					await expect(Promise.race([entered.promise, transition])).resolves.toBeUndefined();
					const temporaryOverride: Record<string, ModelSelectorValue> =
						structuredClone(settings.getOverride("task.agentModelOverrides")) ?? {};
					expect(temporaryOverride.executor).toBe("litellm/xai/grok-4.3:high");
					siblingRevision = Symbol(`sibling-p1-${siblingCase}-${resumeMode}`);
					siblingOverride =
						siblingCase === "added-role"
							? { ...temporaryOverride, planner: "fixture/nested/second:high" }
							: temporaryOverride;
					siblingExecutor = settings
						.override("task.agentModelOverrides", siblingOverride, siblingRevision)
						.entryRevisions.get("executor");
					settings.set("modelProfile.proxyProvider", "missing-proxy");
					await settings.flush();
				} finally {
					release.resolve();
				}
				await expect(transition).resolves.toBe(true);
				expect(structuredClone(settings.getOverride("task.agentModelOverrides"))).toEqual(siblingOverride);
				expect(settings.getOverrideRevision("task.agentModelOverrides")).toBe(siblingRevision);
				expect(settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBe(siblingExecutor);
				if (resumeMode === "shared-uninstalled") {
					expect(modelSelectorList(await dispatchSdkExecutorModel({ ...f, session }))).toEqual([
						"fixture/nested/third",
					]);
				}
				const sibling = createSession(settings, f.registry, SessionManager.inMemory(f.cwd));
				f.sessions.push(sibling);
				expect(sibling.resolveRoleModelWithThinking("executor")).toMatchObject({
					model: proxied,
					thinkingLevel: Effort.High,
				});
				if (siblingCase === "added-role") {
					expect(sibling.resolveRoleModelWithThinking("planner")).toMatchObject({
						model: second,
						thinkingLevel: Effort.High,
					});
				}
				expect(session.model).toMatchObject({ provider: "fixture", id: "nested/third" });
				const entries = session.getConfiguredModelChainState("default")?.entries ?? [];
				expect(entries).not.toContain("xai/grok-4.3:medium");
				expect(entries).not.toContain("litellm/xai/grok-4.3:medium");
				if (resumeMode === "installed") {
					expect(session.getAgentModelOverrides().executor).toEqual(["fixture/first:low"]);
					expect(session.resolveRoleModelWithThinking("executor")).toMatchObject({
						model: first,
						thinkingLevel: Effort.Low,
					});
				} else {
					expect(session.getAgentModelOverrides().executor).toBeUndefined();
					expect(session.resolveRoleModelWithThinking("executor").model).toBeUndefined();
				}
				if (siblingCase === "added-role") {
					expect(session.getAgentModelOverrides().planner).toBe("fixture/nested/second:high");
				}
				const requests: Model[] = [];
				session.agent.streamFn = model => {
					requests.push(model);
					return successfulStream(model);
				};
				await session.prompt(`request after sibling ${siblingCase} rewrite during ${resumeMode} restore`);
				await session.waitForIdle();
				expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/nested/third"]);
				expect(modelSelectorList(await dispatchSdkExecutorModel({ ...f, session, settings }))).toEqual(
					resumeMode === "installed" ? ["fixture/first:low"] : ["fixture/nested/third"],
				);
			} finally {
				await reopened?.session.dispose();
				await reopened?.manager.close();
				await reopened?.settings.close();
			}
		}
	});

	it("republishes proxied task roles when fallback mode loses direct provider auth during preserved restore", async () => {
		const f = await fixture(true);
		const direct: Model = {
			...first,
			id: "grok-4.3",
			name: "Grok",
			provider: "xai",
			thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
		};
		const proxied: Model = { ...direct, id: "xai/grok-4.3", name: "Proxied Grok", provider: "litellm" };
		const proxyProfile: ModelProfileDefinition = {
			name: "proxy-grok",
			source: "builtin",
			requiredProviders: ["xai"],
			modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
		};
		installProfiles(f, proxyProfile);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, direct, proxied]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, direct, proxied]);
		vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
		f.settings.set("modelProfile.proxyProvider", "litellm");
		f.settings.set("modelProfile.proxyMode", "fallback");
		await f.settings.flush();
		const profilePick = await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
		expect(profilePick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(f.session.model).toMatchObject({ provider: "xai", id: "grok-4.3" });
		expect(f.session.getAgentModelOverrides().executor).toBe("xai/grok-4.3:high");
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: direct,
			thinkingLevel: Effort.High,
		});
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		expect(f.session.model).toBe(second);
		vi.spyOn(f.registry, "getApiKeyForProvider").mockImplementation(async provider =>
			provider === "xai" ? undefined : "fixture-key",
		);
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toMatchObject({ provider: "litellm", id: "xai/grok-4.3" });
		expect(f.session.getActiveModelProfile()).toBe(proxyProfile.name);
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			entries: ["litellm/xai/grok-4.3:medium"],
			origin: "profile-activation",
		});
		expect(f.session.getAgentModelOverrides().executor).toBe("litellm/xai/grok-4.3:high");
		expect(f.session.resolveRoleModelWithThinking("executor")).toMatchObject({
			model: proxied,
			thinkingLevel: Effort.High,
		});
		await f.session.prompt("request after fallback proxy auth change");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["litellm/xai/grok-4.3"]);
	});

	it("clears a profile-activation chain whose profile is named like the preserved marker", async () => {
		const f = await fixture(true);
		const markerProfile: ModelProfileDefinition = {
			name: "session-local-preserved-global-profile",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: "fixture/first:high", executor: "fixture/first:low" },
		};
		installProfiles(f, markerProfile);
		await f.controls.selectProfile({ name: markerProfile.name, scope: "session" });
		expect(f.session.getConfiguredModelChainState("default")).toMatchObject({
			origin: "profile-activation",
			identity: markerProfile.name,
		});
		f.settings.override("modelProfile.default", profile.name);
		f.session.clearSessionOnlyModelProfileState();
		expect(f.session.sessionManager.getBranch().at(-1)).toMatchObject({
			type: "configured_model_chain",
			role: "default",
			origin: "user-selection",
			cleared: true,
		});
		expect(f.session.getConfiguredModelChainState("default")).not.toMatchObject({
			origin: "profile-activation",
			identity: markerProfile.name,
		});
		expect(f.session.getActiveModelProfile()).toBeUndefined();
	});

	it("restores a preserved pick from a persisted chain prefix without a model_change mirror", async () => {
		const f = await fixture(true);
		installProfiles(f, firstDefaultProfile);
		await f.controls.selectProfile({ name: firstDefaultProfile.name, scope: "global" });
		await f.controls.selectModel({
			provider: "fixture",
			modelId: "nested/second",
			scope: "session",
			preserveGlobalProfile: true,
		});
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const lines = (await Bun.file(sessionFile).text()).split("\n").filter(Boolean);
		let chainIndex = -1;
		for (let index = 0; index < lines.length; index += 1) {
			const entry = JSON.parse(lines[index]!) as {
				type?: string;
				role?: string;
				origin?: string;
				identity?: string;
			};
			if (
				entry.type === "configured_model_chain" &&
				entry.role === "default" &&
				entry.origin === "model_selection" &&
				entry.identity === "session-local-preserved-global-profile"
			)
				chainIndex = index;
		}
		if (chainIndex < 0) throw new Error("Expected a preserved default chain entry");
		const prefixFile = `${sessionFile}.prefix.jsonl`;
		await Bun.write(prefixFile, `${lines.slice(0, chainIndex + 1).join("\n")}\n`);
		const { session, manager, settings } = await reopenSession(f, prefixFile);
		try {
			expect(session.model).toBe(second);
			expect(session.getConfiguredModelChainState("default")).toMatchObject({
				origin: "model_selection",
				identity: "session-local-preserved-global-profile",
				preserveGlobalProfile: true,
			});
			await session.newSession();
			expect(session.model).toBe(first);
			expect(session.getActiveModelProfile()).toBe(firstDefaultProfile.name);
			expect(session.getConfiguredModelChainState("default")).toMatchObject({
				origin: "profile-activation",
				identity: firstDefaultProfile.name,
			});
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	it("replays only the previous or the new model and thinking pair for every prefix of a preserved selection", async () => {
		const f = await fixture(true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await f.controls.patchConfig({ scope: "global", patch: { defaultThinkingLevel: Effort.Low } });
		await f.session.setThinkingLevelForControl(Effort.Low, false);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const baseLines = (await Bun.file(sessionFile).text()).split("\n").filter(Boolean);
		await f.session.setModelTemporary(second, Effort.High, {
			persistAsSessionDefault: true,
			cause: "user-selection",
			preserveGlobalProfile: true,
		});
		expect(f.session.model).toBe(second);
		expect(f.session.thinkingLevel).toBe(Effort.High);
		await f.session.sessionManager.flush();
		const lines = (await Bun.file(sessionFile).text()).split("\n").filter(Boolean);
		const stagedLines = lines.slice(baseLines.length);
		expect(stagedLines.map(line => (JSON.parse(line) as { type?: string }).type).sort()).toEqual([
			"configured_model_chain",
			"model_change",
			"thinking_level_change",
		]);
		const oldPair = { model: "fixture/first", thinkingLevel: Effort.Low };
		const newPair = { model: "fixture/nested/second", thinkingLevel: Effort.High };
		const prefixFile = `${sessionFile}.prefix.jsonl`;
		const reopenPair = async (content: string) => {
			await Bun.write(prefixFile, content);
			const { session, manager, settings } = await reopenSession(f, prefixFile);
			try {
				const pair = {
					model: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
					thinkingLevel: session.thinkingLevel,
				};
				const matches = (expected: typeof oldPair) =>
					pair.model === expected.model && pair.thinkingLevel === expected.thinkingLevel;
				expect(matches(oldPair) || matches(newPair)).toBe(true);
				return {
					outcome: matches(newPair) ? "new" : "old",
					scope: session.getThinkingScopeForControl(),
				};
			} finally {
				await session.dispose();
				await manager.close();
				await settings.close();
			}
		};
		for (let cut = 0; cut <= stagedLines.length; cut += 1) {
			const { outcome, scope } = await reopenPair(`${[...baseLines, ...stagedLines.slice(0, cut)].join("\n")}\n`);
			expect(outcome).toBe(cut === 0 ? "old" : "new");
			expect(scope).toBe(cut === 0 ? "session" : "global config");
		}
	});

	it("restores the preserved effort when it matches the live level and the global default later changes", async () => {
		const f = await fixture(true);
		await f.controls.writeModelDefaults({
			roles: [{ target: "modelRoles", role: "default", chain: ["fixture/first"] }],
		});
		await f.controls.patchConfig({ scope: "global", patch: { defaultThinkingLevel: Effort.Low } });
		await f.session.setThinkingLevelForControl(ThinkingLevel.Inherit, false);
		expect(f.session.thinkingLevel).toBe(Effort.Low);
		await f.session.setModelTemporary(second, Effort.Low, {
			persistAsSessionDefault: true,
			cause: "user-selection",
			preserveGlobalProfile: true,
		});
		expect(f.session.thinkingLevel).toBe(Effort.Low);
		const sessionFile = f.session.sessionFile;
		if (!sessionFile) throw new Error("Expected durable session file");
		await f.session.sessionManager.flush();
		const preservedChain = (await Bun.file(sessionFile).text())
			.split("\n")
			.filter(Boolean)
			.map(line => JSON.parse(line) as { type?: string; identity?: string; selectionThinkingLevel?: string | null })
			.filter(
				entry =>
					entry.type === "configured_model_chain" && entry.identity === "session-local-preserved-global-profile",
			);
		expect(preservedChain.at(-1)?.selectionThinkingLevel).toBe(Effort.Low);
		await f.controls.patchConfig({ scope: "global", patch: { defaultThinkingLevel: Effort.High } });
		const { session, manager, settings } = await reopenSession(f, sessionFile);
		try {
			expect(session.model).toBe(second);
			expect(session.thinkingLevel).toBe(Effort.Low);
		} finally {
			await session.dispose();
			await manager.close();
			await settings.close();
		}
	});

	for (const reset of [false, true])
		it(`restores inherited thinking instead of Off after ${reset ? "resetting Low" : "an unset selection"}`, async () => {
			const f = await fixture(true);
			const alwaysOn: Model = {
				...first,
				id: "claude-opus-5-5",
				name: "Always On Opus",
				thinking: { mode: "effort", minLevel: Effort.Low, maxLevel: Effort.XHigh },
			};
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, alwaysOn]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, alwaysOn]);
			f.settings.set("defaultThinkingLevel", Effort.High);
			await f.settings.flush();
			const manager = SessionManager.create(f.cwd, path.join(f.root, "thinking-sessions"));
			manager.appendMessage({ role: "user", content: "fixture transcript", timestamp: 1 });
			await manager.ensureOnDisk();
			const session = new AgentSession({
				agent: new Agent({
					getApiKey: () => "fixture-key",
					initialState: { model: first, systemPrompt: ["Test"], tools: [] },
				}),
				sessionManager: manager,
				settings: f.settings,
				modelRegistry: f.registry,
				providerSessionId: "stable-sdk-fixture-id",
			});
			f.sessions.push(session);
			expect(session.thinkingLevel).toBeUndefined();
			if (reset) {
				await session.setThinkingLevelForControl(ThinkingLevel.Low, false);
				expect(session.thinkingLevel).toBe(Effort.Low);
			}
			await session.setModelTemporary(alwaysOn, reset ? ThinkingLevel.Inherit : undefined, {
				persistAsSessionDefault: true,
				cause: "user-selection",
				preserveGlobalProfile: true,
			});
			expect(session.thinkingLevel).toBeUndefined();
			const chainEntry = manager.getBranch().findLast(entry => entry.type === "configured_model_chain");
			expect(chainEntry).toMatchObject({
				identity: "session-local-preserved-global-profile",
				entries: ["fixture/claude-opus-5-5"],
			});
			if (reset) {
				expect(chainEntry?.selectionThinkingLevel).toBe(ThinkingLevel.Inherit);
				expect(manager.getBranch().findLast(entry => entry.type === "thinking_level_change")?.thinkingLevel).toBe(
					ThinkingLevel.Inherit,
				);
			} else {
				expect(chainEntry !== undefined && "selectionThinkingLevel" in chainEntry).toBe(false);
			}
			const sessionFile = session.sessionFile;
			if (!sessionFile) throw new Error("Expected durable session file");
			await manager.flush();
			const reopened = await reopenSession(f, sessionFile);
			try {
				expect(reopened.session.model).toMatchObject({ provider: "fixture", id: "claude-opus-5-5" });
				expect(reopened.session.thinkingLevel).toBe(Effort.High);
			} finally {
				await reopened.session.dispose();
				await reopened.manager.close();
				await reopened.settings.close();
			}
		});

	it("does not interpret a legacy model_selection identity as preservation on reopen", async () => {
		const f = await fixture(true);
		installProfiles(f, firstDefaultProfile);
		await f.controls.selectProfile({ name: firstDefaultProfile.name, scope: "global" });
		const manager = f.session.sessionManager;
		const selection = await manager.stageDefaultModelSelection("fixture/nested/second", Effort.Low, {
			appendThinkingLevel: true,
			appendTemporaryModelChange: false,
			configuredDefaultChain: ["fixture/nested/second"],
			configuredDefaultChainIdentity: "session-local-preserved-global-profile",
		});
		expect(manager.promoteDefaultModelSelection(selection).kind).toBe("promoted");
		await manager.flush();
		const file = f.session.sessionFile;
		if (!file) throw new Error("Expected a persisted ordinary selection");
		const reopened = await reopenSession(f, file);
		try {
			expect(reopened.session.model).toBe(second);
			expect(reopened.session.getConfiguredModelChainState("default")?.preserveGlobalProfile).toBeUndefined();
			await reopened.session.newSession();
			expect(reopened.session.model).toBe(second);
		} finally {
			await reopened.session.dispose();
			await reopened.manager.close();
			await reopened.settings.close();
		}
	});

	it("does not treat a profile named like the preserved marker as a preserved pick", async () => {
		const f = await fixture(true);
		const markerProfile: ModelProfileDefinition = {
			name: "session-local-preserved-global-profile",
			source: "user",
			requiredProviders: ["fixture"],
			modelMapping: { default: "fixture/first:high", executor: "fixture/first:low" },
		};
		installProfiles(f, markerProfile);
		await f.controls.selectProfile({ name: markerProfile.name, scope: "global" });
		await f.session.setModelTemporary(second, undefined, { cause: "temporary-operation" });
		await f.session.newSession();
		expect(f.session.model).toBe(second);
	});

	it("activates exact profile identities session-locally, then persists through native ownership", async () => {
		const f = await fixture(true);
		const activate = vi.spyOn(f.session, "setDefaultModelProfileForControl");
		await f.controls.setRole({ role: "critic", modelId: "fixture/nested/second" });
		const sessionPick = await f.controls.selectProfile({ name: profile.name, scope: "session" });
		expect(sessionPick).toMatchObject({
			profileId: profile.name,
			scope: "session",
			durability: "session",
			applied: true,
		});
		expect(activate).toHaveBeenLastCalledWith(profile.name, expect.objectContaining({ persistDefault: false }));
		expect(f.session.hasSessionAgentModelOverride("critic")).toBe(false);
		expect(f.controls.readRoles().roles.find(role => role.role === "planner")).toMatchObject({
			source: "profile",
			configured: "fixture/nested/second:high",
			effective: { modelId: "nested/second", thinkingLevel: Effort.High },
		});
		expect(f.settings.getGlobal("modelProfile.default")).toBeUndefined();
		const globalPick = await f.controls.selectProfile({ name: profile.name, scope: "global" });
		expect(globalPick).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(activate).toHaveBeenLastCalledWith(profile.name, expect.objectContaining({ persistDefault: true }));
		expect((await globalConfig(f)).modelProfile).toMatchObject({
			default: profile.name,
			ownership: { version: 1, marker: { kind: "profile", profile: profile.name } },
		});
		const concrete = await f.controls.selectModel({ provider: "fixture", modelId: "first", scope: "session" });
		expect(concrete).toMatchObject({ scope: "session", durability: "persisted", applied: true, committedVersion: 2 });
		expect(readDurableModelProfileOwnership(f.settings).marker).toEqual({ kind: "cleared" });
	});

	it("restores the pre-profile model after a session-only profile when the catalog drops that model", async () => {
		const f = await fixture(true);
		const sessionPick = await f.controls.selectProfile({ name: profile.name, scope: "session" });
		expect(sessionPick).toMatchObject({ scope: "session", durability: "session", applied: true });
		expect(f.session.model).toBe(second);
		expect(f.session.getActiveModelProfile()).toBe(profile.name);
		vi.spyOn(f.registry, "getAvailable").mockReturnValue([second]);
		vi.spyOn(f.registry, "getAll").mockReturnValue([second]);
		const requests: Model[] = [];
		f.session.agent.streamFn = model => {
			requests.push(model);
			return successfulStream(model);
		};
		await expect(f.session.newSession()).resolves.toBe(true);
		expect(f.session.model).toBe(first);
		expect(f.session.getActiveModelProfile()).toBeUndefined();
		expect(
			f.session.sessionManager
				.getBranch()
				.filter(entry => entry.type === "model_change")
				.at(-1),
		).toMatchObject({ type: "model_change", model: "fixture/first" });
		expect(
			f.session.sessionManager
				.getBranch()
				.some(entry => entry.type === "model_change" && entry.model === "fixture/nested/second"),
		).toBe(false);
		await f.session.prompt("first request after session-only profile");
		await f.session.waitForIdle();
		expect(requests.map(model => `${model.provider}/${model.id}`)).toEqual(["fixture/first"]);
	});

	for (const selection of ["model", "profile-owned-model", "profile"] as const)
		it(`reports ${selection} post-exchange persistence ambiguity without claiming rollback`, async () => {
			const f = await fixture(true);
			if (selection === "profile-owned-model")
				await f.controls.selectProfile({ name: profile.name, scope: "global" });
			const before = await globalConfig(f);
			const beforeModel = f.session.model;
			const beforeProfile = f.session.getActiveModelProfile();
			const modelId = selection === "profile-owned-model" ? first.id : second.id;
			const apply = atomicYamlPatch.applyAtomicYamlPatchesWithCurrent;
			let retainedPath: string | undefined;
			let nativeFailure: unknown;
			const writer = vi
				.spyOn(atomicYamlPatch, "applyAtomicYamlPatchesWithCurrent")
				.mockImplementationOnce(async (configPath, build, options) => {
					try {
						return await apply(configPath, build, {
							...options,
							exactReplace: async (sourcePath, destinationPath) => {
								// The atomic writer's established exchange seam: publish the
								// successor and retain the predecessor for native recovery.
								const predecessorPath = `${sourcePath}.predecessor`;
								await fs.rename(destinationPath, predecessorPath);
								await fs.rename(sourcePath, destinationPath);
								await fs.rename(predecessorPath, sourcePath);
								retainedPath = sourcePath;
								return {
									ok: false,
									code: "identity_mismatch",
									detachedPath: sourcePath,
									retainedUnknownPath: destinationPath,
								};
							},
						});
					} catch (error) {
						nativeFailure = error;
						throw error;
					}
				});
			try {
				const result =
					selection === "profile"
						? await f.controls.selectProfile({ name: profile.name, scope: "global" })
						: await f.controls.selectModel({ provider: first.provider, modelId, scope: "global" });
				expect(result).toEqual({
					...(selection === "profile" ? { profileId: profile.name } : { provider: first.provider, modelId }),
					scope: "global",
					durability: "unknown",
					applied: false,
					application: "recovery-required",
					failure: { code: "preference_failed", message: "The preference write outcome could not be confirmed." },
				});
				expect(writer).toHaveBeenCalledTimes(1);
				expect(nativeFailure).toBeInstanceOf(atomicYamlPatch.AtomicYamlReplaceError);
				expect(nativeFailure).toMatchObject({ preserveTempPath: true });
				expect(retainedPath).toBeDefined();
				if (!retainedPath) throw new Error("Atomic exchange did not retain its predecessor.");
				expect(YAML.parse(await Bun.file(retainedPath).text())).toEqual(before);
				const successor = await globalConfig(f);
				expect(successor).not.toEqual(before);
				if (selection === "profile") {
					expect(successor.modelProfile).toMatchObject({
						default: profile.name,
						ownership: { version: 1, marker: { kind: "profile", profile: profile.name } },
					});
					expect(readDurableModelProfileOwnership(f.settings)).toMatchObject({
						version: 1,
						marker: { kind: "profile", profile: profile.name },
					});
				} else {
					expect(successor.modelRoles).toMatchObject({ default: expect.stringContaining(`fixture/${modelId}`) });
					expect(readDurableModelProfileOwnership(f.settings)).toMatchObject(
						selection === "profile-owned-model"
							? { version: 2, marker: { kind: "cleared" } }
							: { version: 0, marker: { kind: "inherit" } },
					);
				}
				expect(successor.modelRoles).toEqual(f.settings.getGlobal("modelRoles"));
				expect(f.session.model).toBe(beforeModel);
				expect(f.session.getActiveModelProfile()).toBe(beforeProfile);
				expect(JSON.stringify(result)).not.toContain(f.root);
				expect(JSON.stringify(result)).not.toContain("identity_mismatch");
			} finally {
				writer.mockRestore();
			}
		});

	for (const selection of ["model", "profile"] as const)
		it(`does not classify ${selection} pre-exchange replacement refusal as unknown durability`, async () => {
			const f = await fixture(true);
			const before = await globalConfig(f);
			const apply = atomicYamlPatch.applyAtomicYamlPatchesWithCurrent;
			let nativeFailure: unknown;
			const writer = vi
				.spyOn(atomicYamlPatch, "applyAtomicYamlPatchesWithCurrent")
				.mockImplementationOnce(async (configPath, build, options) => {
					try {
						return await apply(configPath, build, {
							...options,
							exactReplace: async () => ({ ok: false, code: "atomic_unavailable" }),
						});
					} catch (error) {
						nativeFailure = error;
						throw error;
					}
				});
			try {
				const pending =
					selection === "profile"
						? f.controls.selectProfile({ name: profile.name, scope: "global" })
						: f.controls.selectModel({ provider: first.provider, modelId: second.id, scope: "global" });
				await expect(pending).rejects.toBeInstanceOf(SdkPreferenceError);
				await expect(pending).rejects.toMatchObject({ code: "preference_failed" });
				expect(nativeFailure).toBeInstanceOf(atomicYamlPatch.AtomicYamlReplaceError);
				expect(nativeFailure).toMatchObject({ preserveTempPath: false });
				expect(await globalConfig(f)).toEqual(before);
				expect((await fs.readdir(f.agentDir)).filter(entry => entry.endsWith(".tmp"))).toEqual([]);
				expect(f.session.model).toBe(first);
				expect(f.session.getActiveModelProfile()).toBeUndefined();
			} finally {
				writer.mockRestore();
			}
		});

	for (const selection of ["model", "profile"] as const)
		it(`keeps ${selection} definite precommit validation failures distinct from indeterminate writes`, async () => {
			const f = await fixture(true);
			const invalid = {
				...(await globalConfig(f)),
				modelProfile: { ownership: { schemaVersion: 1, version: -1, marker: { kind: "inherit" } } },
			};
			await Bun.write(path.join(f.agentDir, "config.yml"), YAML.stringify(invalid));
			const pending =
				selection === "profile"
					? f.controls.selectProfile({ name: profile.name, scope: "global" })
					: f.controls.selectModel({ provider: first.provider, modelId: second.id, scope: "global" });
			await expect(pending).rejects.toBeInstanceOf(SdkPreferenceError);
			await expect(pending).rejects.toMatchObject({
				code: "preference_failed",
				message: "The preference operation could not be completed.",
			});
			expect(await globalConfig(f)).toEqual(invalid);
			expect((await fs.readdir(f.agentDir)).filter(entry => entry.endsWith(".tmp"))).toEqual([]);
			expect(f.session.model).toBe(first);
			expect(f.session.getActiveModelProfile()).toBeUndefined();
		});

	it("refreshes a missing qualified profile catalog once and rejects newer selection intent", async () => {
		const f = await fixture();
		vi.spyOn(f.registry, "getAll").mockReturnValue([first]);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const refresh = vi.spyOn(f.registry, "refresh").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
		});
		const activate = vi.spyOn(f.session, "setDefaultModelProfileForControl");
		const pending = f.controls.selectProfile({ name: profile.name, scope: "session" });
		await entered.promise;
		f.session.markUserModelSelection();
		release.resolve();
		await expect(pending).rejects.toMatchObject({ code: "preference_busy" });
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(activate).not.toHaveBeenCalled();
		expect(f.session.getActiveModelProfile()).toBeUndefined();
	});

	it("commits a global model selection beneath a session-scoped profile", async () => {
		const f = await fixture(true);
		installProfiles(f, firstDefaultProfile);
		const selected = await f.controls.selectProfile({ name: firstDefaultProfile.name, scope: "session" });
		expect(selected).toMatchObject({ scope: "session", durability: "session", applied: true });
		expect(f.session.isSessionScopedModelProfileSelection()).toBe(true);
		const result = await f.controls.selectModel({ provider: first.provider, modelId: second.id, scope: "global" });
		expect(result).toMatchObject({ scope: "global", durability: "persisted", applied: true });
		expect(await globalConfig(f)).toMatchObject({
			modelRoles: { default: expect.stringContaining(`fixture/${second.id}`) },
		});
		expect(f.settings.getGlobal("modelRoles")?.default).toContain(`fixture/${second.id}`);
		expect(f.session.model).toMatchObject({ provider: first.provider, id: second.id });
	});

	it("persists global config atomically and project config without simulating live application", async () => {
		const f = await fixture(true);
		const commit = vi.spyOn(f.settings, "commitAtomicBatchWithCurrent");
		const global = await f.controls.patchConfig({
			scope: "global",
			patch: { "compaction.enabled": false, temperature: 0.4 },
		});
		expect(commit).toHaveBeenCalledTimes(1);
		expect(global).toMatchObject({
			scope: "global",
			durability: "persisted",
			applied: true,
			application: "settings",
		});
		expect(await globalConfig(f)).toMatchObject({ compaction: { enabled: false }, temperature: 0.4 });
		expect(f.settings.get("temperature")).toBe(0.4);
		const project = await f.controls.patchConfig({ scope: "project", patch: { temperature: 0.8 } });
		expect(project).toMatchObject({
			scope: "project",
			durability: "persisted",
			applied: false,
			application: "next-session",
		});
		expect(YAML.parse(await Bun.file(path.join(f.cwd, ".gjc", "config.yml")).text())).toEqual({ temperature: 0.8 });
		expect(f.settings.get("temperature")).toBe(0.4);
		expect(f.settings.getOverride("temperature")).toBeUndefined();
		const next = await Settings.loadForScope({ cwd: f.cwd, agentDir: f.agentDir });
		openedSettings.push(next);
		expect(next.get("temperature")).toBe(0.8);
		expect(next.getResolutionSnapshot().temperature.origin).toBe("project");
		expect(global.settings.map(item => item.path)).toEqual(
			expect.arrayContaining(["compaction.enabled", "temperature"]),
		);
	});

	it("lets the canonical atomic writer create the absent project config directory", async () => {
		const f = await fixture(true);
		const directory = path.join(f.cwd, ".gjc");
		await fs.rm(directory, { recursive: true, force: true });
		await expect(fs.lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
		const result = await f.controls.patchConfig({ scope: "project", patch: { temperature: 0.7 } });
		expect(result).toMatchObject({ durability: "persisted", applied: false, application: "next-session" });
		expect((await fs.lstat(directory)).isDirectory()).toBe(true);
		expect(YAML.parse(await Bun.file(path.join(directory, "config.yml")).text())).toEqual({ temperature: 0.7 });
	});

	it.each([
		"directory-file",
		"directory-link",
		"dangling-directory-link",
		"config-link",
	])("refuses unsafe project configuration entries before writing (%s)", async kind => {
		const f = await fixture(true);
		const directory = path.join(f.cwd, ".gjc");
		const outside = path.join(f.root, "outside");
		await fs.rm(directory, { recursive: true, force: true });
		await fs.mkdir(outside);
		const target = path.join(outside, "config.yml");
		await Bun.write(target, "temperature: 0.2\n");
		if (kind === "directory-file") await Bun.write(directory, "not a directory");
		else if (kind === "directory-link") await fs.symlink(outside, directory, "dir");
		else if (kind === "dangling-directory-link") await fs.symlink(path.join(outside, "absent"), directory, "dir");
		else {
			await fs.mkdir(directory);
			await fs.symlink(target, path.join(directory, "config.yml"));
		}
		await expect(f.controls.patchConfig({ scope: "project", patch: { temperature: 0.9 } })).rejects.toMatchObject({
			code: "invalid_input",
		});
		expect(await Bun.file(target).text()).toBe("temperature: 0.2\n");
		expect(await fs.readdir(outside)).toEqual(["config.yml"]);
	});

	it("refuses scopes ignored by Settings and project targets that alias global storage", async () => {
		const f = await fixture(true);
		await expect(
			f.controls.patchConfig({ scope: "project", patch: { "crashReport.upstream": false } }),
		).rejects.toMatchObject({ code: "invalid_input" });
		await fs.rm(path.join(f.cwd, ".gjc"), { recursive: true, force: true });
		await fs.symlink(f.agentDir, path.join(f.cwd, ".gjc"), "dir");
		const before = await globalConfig(f);
		await expect(f.controls.patchConfig({ scope: "project", patch: { temperature: 0.9 } })).rejects.toMatchObject({
			code: "invalid_input",
		});
		expect(await globalConfig(f)).toEqual(before);
	});

	it("snapshots inputs and serializes service calls through existing session admission", async () => {
		const f = await fixture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(f.session, "waitForIdle").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
		});
		const input = { scope: "session" as const, patch: { "compaction.enabled": false } };
		const pending = f.controls.patchConfig(input);
		await entered.promise;
		input.patch["compaction.enabled"] = true;
		await expect(f.controls.setRole({ role: "critic", modelId: null })).rejects.toMatchObject({
			code: "preference_busy",
		});
		expect(f.settings.get("compaction.enabled")).toBe(true);
		release.resolve();
		await pending;
		expect(f.settings.get("compaction.enabled")).toBe(false);
	});

	it("fences queued mutations when a successor commits and permanently retires A-B-A identities", async () => {
		const f = await fixture(true);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(f.session, "waitForIdle").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
		});
		const pending = f.controls.patchConfig({ scope: "global", patch: { "compaction.enabled": false } });
		await entered.promise;
		await f.session.newSession();
		release.resolve();
		await expect(pending).rejects.toBeInstanceOf(SdkPreferenceError);
		expect((await globalConfig(f)).compaction).toEqual({ enabled: true });
		expect(() => f.controls.readRoles()).toThrow(expect.objectContaining({ code: "stale_preferences" }));
		f.session.sessionManager.appendMessage({ role: "user", content: "successor", timestamp: 2 });
		await f.session.sessionManager.ensureOnDisk();
		const current = new SdkPreferenceControls(f.session);
		try {
			const original = f.session.sessionFile!;
			await f.session.sessionManager.flush();
			const copy = path.join(f.root, "copy.jsonl");
			await fs.copyFile(original, copy);
			await f.session.sessionManager.setSessionFile(copy);
			await f.session.sessionManager.setSessionFile(original);
			expect(() => current.readRoles()).toThrow(expect.objectContaining({ code: "stale_preferences" }));
		} finally {
			current.dispose();
		}
	});

	it("rejects transient transition reads without permanently retiring an unchanged identity", async () => {
		const f = await fixture();
		const lifecycle = f.session.sessionLifecycle;
		await f.session.withMcpControlAdmission(lifecycle.generation, async () => {
			expect(f.session.sessionLifecycle.transitioning).toBe(true);
			expect(() => f.controls.readRoles()).toThrow(expect.objectContaining({ code: "preference_busy" }));
			await expect(
				f.controls.patchConfig({ scope: "session", patch: { "compaction.enabled": false } }),
			).rejects.toMatchObject({ code: "preference_busy" });
		});
		expect(f.session.sessionLifecycle).toMatchObject({ generation: lifecycle.generation, transitioning: false });
		expect(f.settings.get("compaction.enabled")).toBe(true);
		expect(f.controls.readRoles().roles.find(role => role.role === "executor")?.source).toBe("global");
	});

	it("does not resume stale role intent after a newer selection during model resolution", async () => {
		const f = await fixture();
		const select = vi.spyOn(f.session, "setSessionAgentModelSelection");
		const pending = f.controls.setRole({ role: "critic", modelId: "fixture/nested/second" });
		f.session.markUserModelSelection();
		await expect(pending).rejects.toMatchObject({ code: "preference_busy" });
		expect(select).not.toHaveBeenCalled();
	});

	it("retains committed profile outcomes and redacts the failed application cause", async () => {
		const f = await fixture(true);
		const activate = f.session.setDefaultModelProfileForControl.bind(f.session);
		vi.spyOn(f.session, "setDefaultModelProfileForControl").mockImplementation((name, options) =>
			activate(name, {
				...options,
				onAfterActivation: () => {
					throw new Error("secret failed endpoint https://user:password@example.invalid");
				},
			}),
		);
		const result = await f.controls.selectProfile({ name: profile.name, scope: "global" });
		expect(result).toMatchObject({
			scope: "global",
			durability: "persisted",
			applied: false,
			application: "committed-unapplied",
			committedVersion: 1,
		});
		expect((await globalConfig(f)).modelProfile).toMatchObject({ default: profile.name });
		expect(JSON.stringify(result)).not.toContain("password");
		expect(JSON.stringify(result)).not.toContain("endpoint");
	});

	it("returns the native default-selection recovery outcome rather than claiming rollback or success", async () => {
		const f = await fixture(true);
		vi.spyOn(f.session.sessionManager, "promoteDefaultModelSelection").mockReturnValue({
			kind: "not_promoted",
			error: new Error("private storage failure"),
		});
		const result = await f.controls.selectModel({ provider: "fixture", modelId: "nested/second", scope: "global" });
		expect(result).toMatchObject({
			applied: false,
			application: "recovery-required",
			recovery: { rollback: { disposition: "restored" } },
		});
		expect(JSON.stringify(result)).not.toContain("private storage");
		expect(f.session.model).toBe(first);
	});

	it("reports a config commit as persisted-but-unapplied when publication retires its requester", async () => {
		const f = await fixture(true);
		const cleanup = f.settings.onChanged(settingPath => {
			if (settingPath === "compaction.enabled") f.controls.dispose();
		});
		try {
			const result = await f.controls.patchConfig({ scope: "global", patch: { "compaction.enabled": false } });
			expect(result).toMatchObject({
				durability: "persisted",
				applied: false,
				application: "committed-unapplied",
				settings: [],
			});
			expect((await globalConfig(f)).compaction).toEqual({ enabled: false });
		} finally {
			cleanup();
		}
	});

	it("does not mistake an unconfirmed post-commit failure for an uncommitted write", async () => {
		const f = await fixture(true);
		const commit = f.settings.commitAtomicBatchWithCurrent.bind(f.settings);
		vi.spyOn(f.settings, "commitAtomicBatchWithCurrent").mockImplementationOnce(async build => {
			const receipt = await commit(build);
			receipt.discard();
			throw new Error("private post-commit publication failure");
		});
		const result = await f.controls.patchConfig({ scope: "global", patch: { temperature: 0.6 } });
		expect(result).toMatchObject({ durability: "unknown", applied: false, application: "recovery-required" });
		expect((await globalConfig(f)).temperature).toBe(0.6);
		expect(JSON.stringify(result)).not.toContain("private post-commit");
	});

	it("does not expose arbitrary persistence failures", async () => {
		const f = await fixture(true);
		vi.spyOn(f.settings, "commitAtomicBatchWithCurrent").mockRejectedValueOnce(
			new Error("/private/path credential=hidden"),
		);
		const result = await f.controls.patchConfig({ scope: "global", patch: { temperature: 0.5 } });
		expect(result).toMatchObject({
			durability: "unknown",
			applied: false,
			application: "recovery-required",
			failure: { code: "preference_failed", message: "The preference write outcome could not be confirmed." },
		});
		expect(JSON.stringify(result)).not.toContain("private/path");
		expect(JSON.stringify(result)).not.toContain("hidden");
		expect((await globalConfig(f)).temperature).toBeUndefined();
	});

	describe("role override ownership", () => {
		async function profileWithSibling(): Promise<{ f: Fixture; sibling: AgentSession }> {
			const f = await fixture(true);
			installProfiles(f, firstDefaultProfile);
			await f.controls.selectProfile({ name: firstDefaultProfile.name, scope: "global" });
			const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
			f.sessions.push(sibling);
			return { f, sibling };
		}

		it("keeps sibling role tokens while materializing profile assignments", async () => {
			const { f, sibling } = await profileWithSibling();
			sibling.settings.overrideModelRoles({ image: "fixture/first:low" });
			const agentOverrides = {
				...(f.settings.getOverride("task.agentModelOverrides") ?? {}),
				architect: "fixture/first:low",
			};
			f.settings.override("task.agentModelOverrides", agentOverrides, Symbol("sibling-agent"), {
				claimedKeys: ["architect"],
			});
			const image = f.settings.getOverrideEntryRevision("modelRoles", "image");
			const architect = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "architect");
			expect(image).toBeDefined();
			expect(architect).toBeDefined();
			expect(
				await materializeActiveModelProfileAssignments({
					session: f.session,
					settings: f.settings,
					assignments: new Map([
						["default", "fixture/first:low"],
						["executor", "fixture/nested/second:high"],
					]),
				}),
			).toBe(true);
			expect(f.settings.getOverrideEntryRevision("modelRoles", "image")).toBe(image);
			expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "architect")).toBe(architect);
		});

		it("keeps sibling role tokens when a concrete selection consumes profile overrides", async () => {
			const { f, sibling } = await profileWithSibling();
			sibling.settings.overrideModelRoles({ image: "fixture/first:low" });
			const agentOverrides = {
				...(f.settings.getOverride("task.agentModelOverrides") ?? {}),
				architect: "fixture/first:low",
			};
			f.settings.override("task.agentModelOverrides", agentOverrides, Symbol("sibling-agent"), {
				claimedKeys: ["architect"],
			});
			const image = f.settings.getOverrideEntryRevision("modelRoles", "image");
			const architect = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "architect");
			await f.session.setModel(second, "default", { thinkingLevel: Effort.High });
			expect(f.settings.getOverrideEntryRevision("modelRoles", "image")).toBe(image);
			expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "architect")).toBe(architect);
		});

		it("keeps sibling role tokens when a default selection republishes the role map", async () => {
			const f = await fixture(true);
			const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
			f.sessions.push(sibling);
			sibling.settings.overrideModelRoles({
				default: "fixture/first:low",
				image: "fixture/first:low",
			});
			const image = f.settings.getOverrideEntryRevision("modelRoles", "image");
			expect(image).toBeDefined();
			await f.session.setModel(second, "default", { thinkingLevel: Effort.High });
			expect(f.settings.getOverrideEntryRevision("modelRoles", "image")).toBe(image);
		});

		it("keeps sibling role tokens when requested assignments update another role", async () => {
			const f = await fixture(true);
			const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
			f.sessions.push(sibling);
			f.settings.override("task.agentModelOverrides", { architect: "fixture/first:low" }, Symbol("sibling-agent"), {
				claimedKeys: ["architect"],
			});
			const architect = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "architect");
			expect(architect).toBeDefined();
			await f.session.setModel(second, "default", {
				thinkingLevel: Effort.High,
				assignments: new Map([["executor", "fixture/first:low"]]),
			});
			expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "architect")).toBe(architect);
		});

		it("keeps sibling role tokens when configured bindings are force reapplied", async () => {
			const f = await fixture(true, true, undefined, {
				modelRoles: { default: "fixture/first:low" },
				agentModelOverrides: { architect: "fixture/first:low" },
			});
			const sibling = createSession(f.settings, f.registry, SessionManager.inMemory(f.cwd));
			f.sessions.push(sibling);
			sibling.settings.overrideModelRoles({ image: "fixture/nested/second:high" });
			f.settings.override(
				"task.agentModelOverrides",
				{ ...(f.settings.getOverride("task.agentModelOverrides") ?? {}), planner: "fixture/nested/second:high" },
				Symbol("sibling-agent"),
				{ claimedKeys: ["planner"] },
			);
			const image = f.settings.getOverrideEntryRevision("modelRoles", "image");
			const planner = f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner");
			expect(image).toBeDefined();
			expect(planner).toBeDefined();
			f.registry.reapplyConfiguredModelBindings(f.settings);
			expect(f.settings.getOverrideEntryRevision("modelRoles", "image")).toBe(image);
			expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(planner);
			expect(f.settings.getOverride("modelRoles")?.default).toBe("fixture/first:low");
			expect(f.settings.getOverride("task.agentModelOverrides")?.architect).toBe("fixture/first:low");
		});
		it("does not resurrect an omitted configured agent binding over a sibling whole-map write during cancelled restore", async () => {
			const f = await fixture(true, true, undefined, {
				agentModelOverrides: { architect: "fixture/first:low" },
			});
			const direct: Model = { ...first, id: "grok-4.3", name: "Grok", provider: "xai" };
			const proxied: Model = {
				...direct,
				id: "xai/grok-4.3",
				name: "Proxied Grok",
				provider: "litellm",
			};
			const proxyProfile: ModelProfileDefinition = {
				name: "proxy-grok",
				source: "builtin",
				requiredProviders: ["xai"],
				modelMapping: { default: "xai/grok-4.3:medium", executor: "xai/grok-4.3:high" },
			};
			installProfiles(f, proxyProfile);
			vi.spyOn(f.registry, "getAvailable").mockReturnValue([first, second, direct, proxied]);
			vi.spyOn(f.registry, "getAll").mockReturnValue([first, second, direct, proxied]);
			await f.controls.selectProfile({ name: proxyProfile.name, scope: "global" });
			f.registry.reapplyConfiguredModelBindings(f.settings);
			expect(f.settings.getOverride("task.agentModelOverrides")?.architect).toBe("fixture/first:low");
			await f.controls.selectModel({
				provider: "fixture",
				modelId: second.id,
				scope: "session",
				preserveGlobalProfile: true,
			});
			vi.spyOn(f.registry, "getConfiguredProviderIds").mockReturnValue(["litellm"]);
			f.settings.set("modelProfile.proxyProvider", "litellm");
			f.settings.set("modelProfile.proxyMode", "always");
			await f.settings.flush();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const originalSync = f.session.syncEagerDelegation.bind(f.session);
			let blocked = false;
			vi.spyOn(f.session, "syncEagerDelegation").mockImplementation(async () => {
				if (!blocked) {
					blocked = true;
					entered.resolve();
					await release.promise;
				}
				await originalSync();
			});
			const transition = f.session.newSession();
			const siblingOverride: Record<string, ModelSelectorValue> = {
				planner: "fixture/nested/second:high",
			};
			const siblingRevision = Symbol("sibling-whole-map");
			let siblingPlanner: symbol | undefined;
			try {
				await expect(Promise.race([entered.promise, transition])).resolves.toBeUndefined();
				const temporary = structuredClone(f.settings.getOverride("task.agentModelOverrides")) ?? {};
				expect(temporary).not.toHaveProperty("architect");
				expect(temporary.executor).toBeDefined();
				siblingPlanner = f.settings
					.override("task.agentModelOverrides", siblingOverride, siblingRevision)
					.entryRevisions.get("planner");
				f.settings.set("modelProfile.proxyProvider", "missing-proxy");
				await f.settings.flush();
			} finally {
				release.resolve();
			}
			await expect(transition).resolves.toBe(true);
			expect(structuredClone(f.settings.getOverride("task.agentModelOverrides"))).toEqual(siblingOverride);
			expect(f.settings.getOverrideRevision("task.agentModelOverrides")).toBe(siblingRevision);
			expect(f.settings.getOverrideEntryRevision("task.agentModelOverrides", "planner")).toBe(siblingPlanner);
			expect(f.settings.getOverride("task.agentModelOverrides")).not.toHaveProperty("architect");
		});
	});
});
