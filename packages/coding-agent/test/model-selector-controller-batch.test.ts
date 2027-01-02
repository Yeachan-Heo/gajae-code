import { beforeAll, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { ThinkingLevel } from "@gajae-code/agent-core";
import type { Model } from "@gajae-code/ai";
import { commitModelAssignments } from "@gajae-code/coding-agent/config/model-profile-activation";
import {
	commitDurableModelProfileOwnership,
	type DurableModelProfileOwnership,
	ModelProfileOwnershipConflictError,
	readDurableModelProfileOwnership,
	readDurableModelProfileOwnershipFromRaw,
} from "@gajae-code/coding-agent/config/model-profile-ownership";
import type { ModelProfileDefinition } from "@gajae-code/coding-agent/config/model-profiles";
import type { GjcModelAssignmentTargetId } from "@gajae-code/coding-agent/config/model-registry";
import {
	formatModelSelectorValue,
	resolveAgentModelPatterns,
	resolveModelOverride,
	resolveModelRoleValue,
} from "@gajae-code/coding-agent/config/model-resolver";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import type { ModelSelectorComponent } from "@gajae-code/coding-agent/modes/components/model-selector";
import { SelectorController } from "@gajae-code/coding-agent/modes/controllers/selector-controller";
import { setThemeInstance } from "@gajae-code/coding-agent/modes/theme/theme";
import { TempDir } from "@gajae-code/utils";
import type {
	AgentSessionProfileInstalledOverrideState,
	ModelSelectionRollbackDurableState,
} from "../src/session/agent-session";
import { createMainRootStub } from "./helpers/main-root-stub";
import { loadTestTheme } from "./helpers/test-theme";

let testTheme = await loadTestTheme();

const model = (provider: string, id: string): Model =>
	({ provider, id, name: id, api: "openai-responses", contextWindow: 1000, maxTokens: 1000 }) as Model;

const selectedModel = model("provider-a", "selected");

function createControllerContext(options: { settings?: Settings } = {}) {
	const settings =
		options.settings ??
		(() => {
			const isolated = Settings.isolated();
			isolated.set("modelRoles", { default: "provider-a/original-default:medium" });
			isolated.set("task.agentModelOverrides", { executor: "provider-a/original-executor:low" });
			isolated.unset("modelProfile.default");
			return isolated;
		})();
	const setModelCalls: Array<{
		model: Model;
		role: string;
		options?: {
			cause?: "user-selection";
			observedOwnership?: DurableModelProfileOwnership;
			assignments?: ReadonlyMap<GjcModelAssignmentTargetId, string>;
			selector?: string;
			thinkingLevel?: ThinkingLevel;
			onMutationStarted?: () => void;
			recordUsage?: boolean;
		};
	}> = [];
	const setModelTemporary = vi.fn(
		async (_model: Model, _thinkingLevel?: ThinkingLevel, options?: { onMutationStarted?: () => void }) => {
			options?.onMutationStarted?.();
		},
	);
	const markUserModelSelection = vi.fn();
	const setDefaultFallbackRuntimeModel = vi.fn();
	let activeModelProfile: string | undefined;
	let profileInstalledOverrideState: AgentSessionProfileInstalledOverrideState = {
		modelRoles: new Map(),
		agentModelOverrides: new Map(),
		installedModelRoles: new Map(),
		installedAgentModelOverrides: new Map(),
		manualModelRoles: new Set(),
		manualAgentModelOverrides: new Set(),
		configuredAgentModelOverrides: new Set(),
		preProfileModel: undefined,
	};

	const session = {
		isAwaitingIdle: false,
		model: model("provider-a", "current") as Model | undefined,
		thinkingLevel: ThinkingLevel.Medium as ThinkingLevel | undefined,
		sessionId: "session-1",
		dispose: vi.fn(async () => {}),
		scopedModels: [],
		modelRegistry: {
			getAvailable: () => [selectedModel],
			refresh: vi.fn(async () => {}),
			getAll: () => [selectedModel],
			hasConfiguredProviderAuth: () => false,
			getError: () => undefined,
			getCanonicalModels: () => [],
			getCanonicalModelSelections: () => [],
			getDiscoverableProviders: () => [],
			getAvailableModelProfileNames: () => [],
			getModelProfiles: () => new Map(),
			getModelProfile: () => undefined,
			resolveCanonicalModel: () => undefined,
			getApiKey: vi.fn(async (_model?: Model, _sessionId?: string): Promise<string | undefined> => "key"),
			getSessionCanonicalVariant: () => undefined,
			restoreSessionCanonicalVariant: vi.fn(),
			clearCanonicalVariant: vi.fn(),
		},
		async setModel(
			nextModel: Model,
			role: string,
			options?: {
				cause?: "user-selection";
				observedOwnership?: DurableModelProfileOwnership;
				assignments?: ReadonlyMap<GjcModelAssignmentTargetId, string>;
				selector?: string;
				thinkingLevel?: ThinkingLevel;
				onMutationStarted?: () => void;
				recordUsage?: boolean;
			},
		) {
			setModelCalls.push({ model: nextModel, role, options });
			options?.onMutationStarted?.();
			const assignments = new Map(options?.assignments);
			assignments.set(
				"default",
				formatModelSelectorValue(
					options?.selector ?? `${nextModel.provider}/${nextModel.id}`,
					options?.thinkingLevel,
				),
			);
			await commitModelAssignments(settings, assignments, options?.observedOwnership);
			this.model = nextModel;
			if (options?.thinkingLevel) this.thinkingLevel = options.thinkingLevel;
			this.markProfileRoleOverrideManual("modelRoles", role);
		},
		markUserModelSelection,
		setModelTemporary,
		recordModelSelectionUsage: vi.fn(),
		beginModelSelectionUsage: () => 1,
		setDefaultFallbackRuntimeModel,
		async restoreModelSelectionForRollback(
			nextModel: Model | undefined,
			thinkingLevel: ThinkingLevel | undefined,
			_durable?: ModelSelectionRollbackDurableState,
		) {
			this.model = nextModel;
			this.thinkingLevel = thinkingLevel;
		},
		getConfiguredModelChain: (): readonly string[] | undefined => undefined,
		getConfiguredModelChainState: ():
			| {
					entries: readonly string[];
					origin: string;
					identity?: string;
					explicitHead: boolean;
			  }
			| undefined => undefined,
		setConfiguredModelChain: vi.fn(),
		getDefaultFallbackRuntimeState: () => ({
			chain: {
				role: "default",
				entries: ["provider-a/original-default:medium"],
				origin: "runtime",
				explicitHead: true,
			},
			controller: {
				activeIndex: 0,
				attemptsUsed: 0,
				totalAttemptsUsed: 0,
				attemptStarted: false,
				restoredEntryIndices: [],
				tried: [],
				skips: [],
				exhaustedForTurn: false,
			},
			exhaustedLastTurn: false,
		}),
		restoreDefaultFallbackRuntimeState: vi.fn(),
		setActiveModelProfile(name: string | undefined) {
			if (name !== activeModelProfile) {
				profileInstalledOverrideState = {
					...profileInstalledOverrideState,
					manualModelRoles: new Set(),
					manualAgentModelOverrides: new Set(),
				};
			}
			activeModelProfile = name;
		},
		recordResumeDefaultModel: vi.fn(),
		getProfileInstalledOverrideState: () => profileInstalledOverrideState,
		restoreProfileInstalledOverrideState: (state: AgentSessionProfileInstalledOverrideState) => {
			profileInstalledOverrideState = state;
		},
		markProfileRoleOverrideManual(path: "modelRoles" | "task.agentModelOverrides", role: string) {
			if (activeModelProfile === undefined) return;
			profileInstalledOverrideState = {
				...profileInstalledOverrideState,
				...(path === "modelRoles"
					? { manualModelRoles: new Set([...profileInstalledOverrideState.manualModelRoles, role]) }
					: {
							manualAgentModelOverrides: new Set([
								...profileInstalledOverrideState.manualAgentModelOverrides,
								role,
							]),
						}),
			};
		},
		sessionManager: {
			buildSessionContext: (): { models: { default: string | undefined } } => ({
				models: { default: "provider-a/original-default:medium" },
			}),
			appendModelChange: vi.fn(),
		},

		setThinkingLevel(thinkingLevel: ThinkingLevel) {
			this.thinkingLevel = thinkingLevel;
		},
		async setThinkingLevelForSession(thinkingLevel: ThinkingLevel) {
			this.thinkingLevel = thinkingLevel;
		},
		getActiveModelProfile: () => activeModelProfile,
		isFastForProvider: () => false,
		isFastForSubagentProvider: () => false,
		isFastModeActive: () => false,
		isUltrafastActive: () => false,
		isUltrafastForProvider: () => false,
		isUltrafastForSubagentProvider: () => false,
	};
	const ctx = {
		ui: {
			setFocus: vi.fn(),
			requestRender: vi.fn(),
			requestLayoutRender: vi.fn(),
			setTemporaryBottomChrome: vi.fn(),
		},
		editorContainer: { clear: vi.fn(), detachChild: vi.fn(), addChild: vi.fn() },
		editor: {},
		settings,
		session,
		statusLine: { invalidate: vi.fn() },
		updateEditorBorderColor: vi.fn(),
		showStatus: vi.fn(),
		showError: vi.fn(),
		notifyConfigChanged: vi.fn(async () => {}),
		restoreComposer: vi.fn(),
	};
	(ctx as unknown as { mainRoot: unknown }).mainRoot = createMainRootStub({
		editor: ctx.editor,
		editorContainer: ctx.editorContainer,
		ui: ctx.ui,
		getRestoreComposer: () => ctx.restoreComposer,
	});
	return {
		ctx,
		settings,
		session,
		setModelCalls,
		setModelTemporary,

		setDefaultFallbackRuntimeModel,
	};
}

async function openSelector(ctx: ReturnType<typeof createControllerContext>["ctx"]): Promise<ModelSelectorComponent> {
	new SelectorController(ctx as never).showModelSelector();
	return ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
}
async function settleSelectorInput(): Promise<void> {
	await Bun.sleep(0);
	await Promise.resolve();
}

async function openReadySelector(ctx: Parameters<typeof openSelector>[0]): Promise<ModelSelectorComponent> {
	const selector = await openSelector(ctx);
	await settleSelectorInput();
	return selector;
}

function selectMenuAction(selector: ModelSelectorComponent, actionIndex: number): void {
	if (Bun.stripANSI(selector.render(110).join("\n")).includes("Models · Roles")) {
		selector.handleInput("\t"); // Presets
		selector.handleInput("\t"); // All models
	}
	selector.handleInput("\n");
	for (let index = 0; index < actionIndex; index += 1) selector.handleInput("\x1b[B");
	selector.handleInput("\n");
}

const UI_KEY = {
	up: "\x1b[A",
	down: "\x1b[B",
	enter: "\n",
	backspace: "\x7f",
	altRight: "\x1b[1;3C",
	shiftDown: "\x1b[1;2B",
} as const;

function selectedRoleLine(selector: ModelSelectorComponent): string {
	return (
		Bun.stripANSI(selector.render(110).join("\n"))
			.split("\n")
			.find(line => line.includes("›")) ?? ""
	);
}

function selectRoleRow(selector: ModelSelectorComponent, label: string): void {
	for (let index = 0; index < 80; index++) {
		if (selectedRoleLine(selector).includes(label)) return;
		selector.handleInput(UI_KEY.down);
	}
	throw new Error(`role row ${label} not reachable`);
}

function selectAddRowForSelectedRole(selector: ModelSelectorComponent): void {
	for (let index = 0; index < 20; index++) {
		const line = selectedRoleLine(selector);
		if (line.includes("+ retry model") || line.includes("+ alternative")) return;
		selector.handleInput(UI_KEY.down);
	}
	throw new Error("add-model row not reachable");
}

async function openAddRetryPicker(selector: ModelSelectorComponent): Promise<void> {
	selectAddRowForSelectedRole(selector);
	selector.handleInput(UI_KEY.enter);
	await settleSelectorInput();
}

describe("SelectorController model batch assignments", () => {
	beforeAll(async () => {
		testTheme = await loadTestTheme();
		setThemeInstance(testTheme);
	});
	test("marks the model selector suffix as temporary bottom chrome until it closes", async () => {
		const { ctx } = createControllerContext();
		const selector = await openReadySelector(ctx);
		expect(ctx.ui.setTemporaryBottomChrome.mock.calls).toEqual([[true]]);
		selector.handleInput("\x1b");
		await settleSelectorInput();
		expect(ctx.ui.setTemporaryBottomChrome.mock.calls).toEqual([[true], [false]]);
	});
	test("all role agents selection writes every role-agent override and leaves DEFAULT unchanged", async () => {
		const { ctx, settings, setModelCalls } = createControllerContext();
		settings.override("task.agentModelOverrides", {
			executor: "provider-a/profile-executor:medium",
			architect: "provider-a/profile-architect:low",
		});
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 6);
		await settleSelectorInput();

		expect(setModelCalls).toEqual([]);
		expect(settings.getModelRole("default")).toBe("provider-a/original-default:medium");
		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: "provider-a/selected",
			architect: "provider-a/selected",
			planner: "provider-a/selected",
			critic: "provider-a/selected",
		});

		settings.clearOverride("task.agentModelOverrides");
		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: "provider-a/selected",
			architect: "provider-a/selected",
			planner: "provider-a/selected",
			critic: "provider-a/selected",
		});
		expect(ctx.showStatus).toHaveBeenCalledWith(
			"Role-agent models set to provider-a/selected for EXECUTOR, ARCHITECT, PLANNER, CRITIC.",
		);
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("all targets selection writes DEFAULT plus every role-agent override", async () => {
		const { ctx, settings, setModelCalls } = createControllerContext();
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 7);
		await settleSelectorInput();

		expect(setModelCalls).toEqual([
			{
				model: selectedModel,
				role: "default",
				options: {
					cause: "user-selection",
					observedOwnership: { schemaVersion: 1, version: 0, marker: { kind: "inherit" } },
					onMutationStarted: expect.any(Function),
					recordUsage: false,
					selector: "provider-a/selected",
					thinkingLevel: ThinkingLevel.Inherit,
					assignments: new Map([
						["default", "provider-a/selected"],
						["executor", "provider-a/selected"],
						["architect", "provider-a/selected"],
						["planner", "provider-a/selected"],
						["critic", "provider-a/selected"],
						["image", "provider-a/selected"],
					]),
				},
			},
		]);
		expect(settings.getModelRole("default")).toBe("provider-a/selected");
		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: "provider-a/selected",
			architect: "provider-a/selected",
			planner: "provider-a/selected",
			critic: "provider-a/selected",
		});
		expect(ctx.showStatus).toHaveBeenCalledWith(
			"All model targets set to provider-a/selected for DEFAULT, EXECUTOR, ARCHITECT, PLANNER, CRITIC, IMAGE.",
		);
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("a DEFAULT pick during a running turn closes the selector before the turn ends (#8162)", async () => {
		const { ctx, session } = createControllerContext();
		const turnEnded = Promise.withResolvers<void>();
		const originalSetModel = session.setModel.bind(session);
		session.isAwaitingIdle = true;
		session.setModel = async (nextModel, role, options) => {
			await turnEnded.promise;
			await originalSetModel(nextModel, role, options);
		};
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 0);
		await settleSelectorInput();

		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
		expect(ctx.showStatus).toHaveBeenCalledWith("Default model change queued until the agent is idle.");

		session.isAwaitingIdle = false;
		turnEnded.resolve();
		await settleSelectorInput();
		await settleSelectorInput();

		expect(session.model).toBe(selectedModel);
		expect(ctx.showStatus).toHaveBeenCalledWith("Default model: provider-a/selected");
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("a second DEFAULT pick while one is queued is refused instead of conflicting", async () => {
		const { ctx, session, setModelCalls } = createControllerContext();
		const turnEnded = Promise.withResolvers<void>();
		const originalSetModel = session.setModel.bind(session);
		session.isAwaitingIdle = true;
		session.setModel = async (nextModel, role, options) => {
			await turnEnded.promise;
			await originalSetModel(nextModel, role, options);
		};
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		await settleSelectorInput();
		selectMenuAction(ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent, 0);
		await settleSelectorInput();
		controller.showModelSelector();
		await settleSelectorInput();
		selectMenuAction(ctx.editorContainer.addChild.mock.calls[1]?.[0] as ModelSelectorComponent, 0);
		await settleSelectorInput();

		expect(ctx.restoreComposer).toHaveBeenCalledTimes(2);
		session.isAwaitingIdle = false;
		turnEnded.resolve();
		for (let attempt = 0; attempt < 10; attempt++) await settleSelectorInput();

		expect(ctx.showStatus).toHaveBeenCalledWith(
			"A default model change is already queued until the agent is idle; pick again after it applies.",
		);
		expect(setModelCalls).toHaveLength(1);
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(session.dispose).not.toHaveBeenCalled();
		expect(session.model).toBe(selectedModel);
	});

	test("a replaced selector's late done does not close the newer selector", async () => {
		const { ctx } = createControllerContext();
		const controller = new SelectorController(ctx as never);
		let staleDone: (() => void) | undefined;
		controller.showSelector(done => {
			staleDone = done;
			return { component: {} as never, focus: {} as never };
		});
		controller.showModelSelector();
		await settleSelectorInput();

		staleDone?.();

		expect(ctx.restoreComposer).not.toHaveBeenCalled();
	});

	test("failed default assignment restores profile-installed manual ownership", async () => {
		const { ctx, session } = createControllerContext();
		session.setModel = async (nextModel, role, options) => {
			options?.onMutationStarted?.();
			session.model = nextModel;
			session.markProfileRoleOverrideManual("modelRoles", role);
			throw new Error("post-selection synchronization failed");
		};
		const selector = await openReadySelector(ctx);
		session.setActiveModelProfile("profile-a");

		selectMenuAction(selector, 0);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("post-selection synchronization failed"));
		expect(session.getActiveModelProfile()).toBe("profile-a");
		expect(session.getProfileInstalledOverrideState().manualModelRoles).toEqual(new Set());
	});

	test("failed assignment never restores a stale projection over a newer committed owner", async () => {
		const { ctx, settings, session } = createControllerContext();
		await commitDurableModelProfileOwnership(settings, { kind: "profile", profile: "profile-a" });
		session.setActiveModelProfile("profile-a");
		const restoreModel = vi.spyOn(session, "restoreModelSelectionForRollback");
		session.setModel = async (_nextModel, _role, options) => {
			options?.onMutationStarted?.();
			await commitDurableModelProfileOwnership(settings, { kind: "profile", profile: "profile-b" }, [
				{ path: "modelRoles", op: "set", value: { default: "provider-b/winner" } },
			]);
			throw new Error("selection superseded after durable publication");
		};
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 0);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(
			expect.stringContaining("selection superseded after durable publication"),
		);
		expect(readDurableModelProfileOwnership(settings)).toMatchObject({
			version: 2,
			marker: { kind: "profile", profile: "profile-b" },
		});
		expect(settings.getGlobal("modelProfile.default")).toBe("profile-b");
		expect(settings.getGlobal("modelRoles")).toEqual({ default: "provider-b/winner" });
		expect(restoreModel).not.toHaveBeenCalled();
		expect(session.dispose).toHaveBeenCalledTimes(1);
	});

	test("credential preflight cannot consume or restore a newer profile owner's state", async () => {
		const { ctx, settings, session } = createControllerContext();
		const owner = await commitDurableModelProfileOwnership(settings, { kind: "profile", profile: "profile-a" });
		session.setActiveModelProfile("profile-a");
		const started = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		session.modelRegistry.getApiKey.mockImplementationOnce(() => {
			started.resolve();
			return credential.promise;
		});
		const restoreModel = vi.spyOn(session, "restoreModelSelectionForRollback");
		session.setModel = async (_nextModel, _role, options) => {
			expect(options?.observedOwnership).toEqual(owner);
			options?.onMutationStarted?.();
			const winner = readDurableModelProfileOwnership(settings);
			throw new ModelProfileOwnershipConflictError(owner.version, winner.version, winner.marker);
		};
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 0);
		await started.promise;
		await commitDurableModelProfileOwnership(settings, { kind: "profile", profile: "profile-b" }, [
			{ path: "modelRoles", op: "set", value: { default: "provider-b/winner" } },
		]);
		session.setActiveModelProfile("profile-b");
		const winnerModel = model("provider-b", "winner");
		session.model = winnerModel;
		credential.resolve("key");
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("changed concurrently"));
		expect(readDurableModelProfileOwnership(settings)).toMatchObject({
			version: 2,
			marker: { kind: "profile", profile: "profile-b" },
		});
		expect(settings.getGlobal("modelRoles")).toEqual({ default: "provider-b/winner" });
		expect(session.model).toBe(winnerModel);
		expect(session.getActiveModelProfile()).toBe("profile-b");
		expect(restoreModel).not.toHaveBeenCalled();
		expect(session.dispose).toHaveBeenCalledTimes(1);
	});

	test("role-only preflight cannot overwrite a new owner in an initially unprofiled session", async () => {
		const { ctx, settings, session } = createControllerContext();
		const started = Promise.withResolvers<void>();
		const credential = Promise.withResolvers<string>();
		session.modelRegistry.getApiKey.mockImplementationOnce(() => {
			started.resolve();
			return credential.promise;
		});
		const selector = await openReadySelector(ctx);
		selectMenuAction(selector, 1);
		await started.promise;
		const winner = await commitDurableModelProfileOwnership(settings, { kind: "profile", profile: "profile-b" }, [
			{ path: "task.agentModelOverrides", op: "set", value: { architect: "provider-b/winner" } },
		]);
		credential.resolve("key");
		await settleSelectorInput();
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("changed concurrently"));
		expect(readDurableModelProfileOwnership(settings)).toEqual(winner);
		expect(settings.getGlobal("task.agentModelOverrides")).toEqual({ architect: "provider-b/winner" });
	});

	test("rollback checks the disk owner even when its Settings snapshot is stale", async () => {
		const temp = TempDir.createSync("profile-selector-rollback-");
		const agentDir = path.join(temp.path(), "agent");
		const settings = await Settings.loadForScope({ cwd: temp.path(), agentDir });
		await commitDurableModelProfileOwnership(settings, { kind: "profile", profile: "profile-a" });
		const writer = await Settings.loadForScope({ cwd: temp.path(), agentDir });
		try {
			const { ctx, session } = createControllerContext();
			ctx.settings = settings;
			session.setActiveModelProfile("profile-a");
			const restoreModel = vi.spyOn(session, "restoreModelSelectionForRollback");
			const reported = Promise.withResolvers<void>();
			ctx.showError.mockImplementation(() => reported.resolve());
			session.setModel = async (_nextModel, _role, options) => {
				options?.onMutationStarted?.();
				await commitDurableModelProfileOwnership(writer, { kind: "profile", profile: "profile-b" }, [
					{ path: "modelRoles", op: "set", value: { default: "provider-b/winner" } },
				]);
				expect(readDurableModelProfileOwnership(settings).marker).toEqual({
					kind: "profile",
					profile: "profile-a",
				});
				throw new Error("another process committed profile-b");
			};
			const selector = await openReadySelector(ctx);
			selectMenuAction(selector, 0);
			await reported.promise;

			const raw = Bun.YAML.parse(await Bun.file(path.join(agentDir, "config.yml")).text()) as Record<
				string,
				unknown
			>;
			expect(readDurableModelProfileOwnershipFromRaw(raw)).toMatchObject({
				version: 2,
				marker: { kind: "profile", profile: "profile-b" },
			});
			expect((raw.modelRoles as Record<string, unknown>).default).toBe("provider-b/winner");
			expect(restoreModel).not.toHaveBeenCalled();
			expect(session.dispose).toHaveBeenCalledTimes(1);
		} finally {
			await writer.close();
			await settings.close();
			temp.removeSync();
		}
	});

	test("rolls back all targets when a later role setting write fails", async () => {
		const { ctx, settings, session } = createControllerContext();
		const originalModel = session.model;
		vi.spyOn(settings, "commitAtomicBatchWithCurrent").mockRejectedValueOnce(new Error("role write failed"));
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 7);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("role write failed"));
		expect(session.model).toBe(originalModel);
		expect(settings.get("modelRoles")).toEqual({ default: "provider-a/original-default:medium" });
		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: "provider-a/original-executor:low",
		});
	});

	test("assignment failure rollback preserves sibling role tokens and replacement ownership", async () => {
		const settings = Settings.isolated();
		const defaultToken = Symbol("default");
		const imageToken = Symbol("sibling-image");
		const executorToken = Symbol("executor");
		const architectToken = Symbol("sibling-architect");
		settings.override(
			"modelRoles",
			{ default: "provider-a/original-default:medium", image: "provider-a/original-image" },
			Symbol("roles"),
			{
				claimedKeys: ["default", "image"],
				claimOmissions: true,
				entryRevisions: new Map([
					["default", defaultToken],
					["image", imageToken],
				]),
			},
		);
		settings.override(
			"task.agentModelOverrides",
			{ executor: "provider-a/original-executor:low", architect: "provider-a/original-architect" },
			Symbol("agent-roles"),
			{
				claimedKeys: ["executor", "architect"],
				claimOmissions: true,
				entryRevisions: new Map([
					["executor", executorToken],
					["architect", architectToken],
				]),
			},
		);
		const rolesReplacement = settings.getOverrideReplacementRevision("modelRoles");
		const agentsReplacement = settings.getOverrideReplacementRevision("task.agentModelOverrides");
		const { ctx } = createControllerContext({ settings });
		vi.spyOn(settings, "commitAtomicBatchWithCurrent").mockRejectedValueOnce(new Error("role write failed"));
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 7);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("role write failed"));
		expect(settings.getOverrideEntryRevision("modelRoles", "default")).toBe(defaultToken);
		expect(settings.getOverrideEntryRevision("modelRoles", "image")).toBe(imageToken);
		expect(settings.getOverrideEntryRevision("task.agentModelOverrides", "executor")).toBe(executorToken);
		expect(settings.getOverrideEntryRevision("task.agentModelOverrides", "architect")).toBe(architectToken);
		expect(settings.getOverrideReplacementRevision("modelRoles")).toBe(rolesReplacement);
		expect(settings.getOverrideReplacementRevision("task.agentModelOverrides")).toBe(agentsReplacement);
	});

	test("restores a model-less session when all-target assignment fails", async () => {
		const { ctx, settings, session } = createControllerContext();
		session.model = undefined;
		vi.spyOn(settings, "commitAtomicBatchWithCurrent").mockRejectedValueOnce(new Error("role write failed"));
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 7);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("role write failed"));
		expect(session.model).toBeUndefined();
	});

	test("role-only assignment failure restores profile-owned default state without rewriting the live model", async () => {
		const { ctx, settings, session } = createControllerContext();
		const restoreModel = vi.spyOn(session, "restoreModelSelectionForRollback");
		vi.spyOn(settings, "commitAtomicBatchWithCurrent").mockRejectedValueOnce(new Error("role write failed"));
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 6);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("role write failed"));
		expect(restoreModel).not.toHaveBeenCalled();
		expect(session.setConfiguredModelChain).toHaveBeenCalledTimes(1);
		expect(session.restoreDefaultFallbackRuntimeState).toHaveBeenCalledTimes(1);
		expect(session.recordResumeDefaultModel).not.toHaveBeenCalled();
	});

	test("default API-key preflight failure bypasses rollback side effects", async () => {
		const { ctx, session } = createControllerContext();
		const restoreModel = vi.spyOn(session, "restoreModelSelectionForRollback");
		session.modelRegistry.getApiKey.mockResolvedValue(undefined);
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 0);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("No API key"));
		expect(restoreModel).not.toHaveBeenCalled();
		expect(session.sessionManager.appendModelChange).not.toHaveBeenCalled();
	});
	test("second credential check failure preserves the original auth error without compensation", async () => {
		const { ctx, session } = createControllerContext();
		const restoreModel = vi.spyOn(session, "restoreModelSelectionForRollback");
		session.modelRegistry.getApiKey.mockResolvedValueOnce("key").mockResolvedValueOnce(undefined);
		session.setModel = async nextModel => {
			const apiKey = await session.modelRegistry.getApiKey(nextModel, session.sessionId);
			if (!apiKey) throw new Error(`No API key for ${nextModel.provider}/${nextModel.id}`);
		};
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 0);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("No API key"));
		expect(restoreModel).not.toHaveBeenCalled();
		expect(session.setConfiguredModelChain).not.toHaveBeenCalled();
		expect(session.recordResumeDefaultModel).not.toHaveBeenCalled();
	});
	test("post-mutation default failure restores an absent resume selector explicitly", async () => {
		const { ctx, session } = createControllerContext();
		const previousModel = session.model;
		session.sessionManager.buildSessionContext = () => ({ models: { default: undefined } });
		session.setModel = async (nextModel, _role, options) => {
			options?.onMutationStarted?.();
			session.model = nextModel;
			throw new Error("post-mutation failure");
		};
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 0);
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("post-mutation failure"));
		expect(session.recordResumeDefaultModel).toHaveBeenCalledWith(undefined);
		expect(session.model).toBe(previousModel);
	});
	test("individual DEFAULT assignment stays open until cancel", async () => {
		const { ctx, settings } = createControllerContext();
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 0);
		await settleSelectorInput();

		expect(settings.getModelRole("default")).toBe("provider-a/selected");
		expect(ctx.restoreComposer).not.toHaveBeenCalled();

		selector.handleInput("\x1b");
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});
	test("serializes consecutive named role assignments on the mounted selector", async () => {
		const { ctx, settings, session } = createControllerContext();
		const firstGate = Promise.withResolvers<string>();
		const secondGate = Promise.withResolvers<string>();
		session.modelRegistry.getApiKey
			.mockImplementationOnce(async () => await firstGate.promise)
			.mockImplementationOnce(async () => await secondGate.promise);
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 1);
		expect(session.modelRegistry.getApiKey).toHaveBeenCalledTimes(1);
		firstGate.resolve("key");
		await settleSelectorInput();

		selectMenuAction(selector, 2);
		expect(session.modelRegistry.getApiKey).toHaveBeenCalledTimes(2);
		secondGate.resolve("key");
		await settleSelectorInput();

		expect(settings.get("task.agentModelOverrides")).toMatchObject({
			executor: "provider-a/selected",
			architect: "provider-a/selected",
		});
		expect(ctx.restoreComposer).not.toHaveBeenCalled();
	});
	test("suppresses pending menu input and defers repeated cancel once through successful assignment", async () => {
		const { ctx, settings, session } = createControllerContext();
		const gate = Promise.withResolvers<string>();
		session.modelRegistry.getApiKey.mockImplementation(async () => await gate.promise);
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 1);
		selector.handleInput("\n");
		selector.handleInput("\x1b");
		selector.handleInput("\x1b");
		expect(session.modelRegistry.getApiKey).toHaveBeenCalledTimes(1);

		gate.resolve("key");
		await settleSelectorInput();

		expect(settings.get("task.agentModelOverrides")).toMatchObject({ executor: "provider-a/selected" });
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});
	test("reports rejected and missing-key tracked assignments before one deferred restore", async () => {
		for (const apiKeyResult of [
			async (): Promise<string | undefined> => {
				throw new Error("credential rejected");
			},
			async (): Promise<string | undefined> => undefined,
		]) {
			const { ctx, session } = createControllerContext();
			const order: string[] = [];
			ctx.showError.mockImplementation(() => order.push("error"));
			ctx.ui.requestRender.mockImplementation(() => order.push("render"));
			ctx.restoreComposer.mockImplementation(() => order.push("restore"));
			session.modelRegistry.getApiKey.mockImplementation(async () => await apiKeyResult());
			const selector = await openReadySelector(ctx);
			const refreshRoleAssignments = selector.refreshRoleAssignments.bind(selector);
			vi.spyOn(selector, "refreshRoleAssignments").mockImplementation(options => {
				order.push("refresh");
				refreshRoleAssignments(options);
			});
			order.length = 0;

			selectMenuAction(selector, 1);
			selector.handleInput("\x1b");
			selector.handleInput("\x1b");
			await settleSelectorInput();

			expect(ctx.showError).toHaveBeenCalledTimes(1);
			expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
			const errorIndex = order.indexOf("error");
			const refreshIndex = order.indexOf("refresh");
			const restoreIndex = order.indexOf("restore");
			const refreshRenderIndex = order.indexOf("render", refreshIndex);
			expect(errorIndex).toBeLessThan(refreshIndex);
			expect(refreshIndex).toBeLessThan(refreshRenderIndex);
			expect(refreshRenderIndex).toBeLessThan(restoreIndex);
		}
	});
	test("refreshes tracked assignment truth after failure and permits retry", async () => {
		const { ctx, settings, session } = createControllerContext();
		const failure = Promise.withResolvers<string>();
		const success = Promise.withResolvers<string>();
		session.modelRegistry.getApiKey
			.mockImplementationOnce(async () => await failure.promise)
			.mockImplementationOnce(async () => await success.promise);
		const selector = await openReadySelector(ctx);

		selectMenuAction(selector, 1);
		failure.reject(new Error("credential rejected"));
		await settleSelectorInput();
		expect(ctx.showError).toHaveBeenCalledTimes(1);
		expect(session.markUserModelSelection).not.toHaveBeenCalled();
		expect(settings.get("task.agentModelOverrides")).toMatchObject({ executor: "provider-a/original-executor:low" });

		selectMenuAction(selector, 1);
		success.resolve("key");
		await settleSelectorInput();

		expect(session.modelRegistry.getApiKey).toHaveBeenCalledTimes(2);
		expect(settings.get("task.agentModelOverrides")).toMatchObject({ executor: "provider-a/selected" });
	});

	test("does not fence a temporary selection rejected before mutation", async () => {
		const { ctx, session, setModelTemporary } = createControllerContext();
		setModelTemporary.mockRejectedValueOnce(new Error("No API key for provider-a/selected"));
		const selector = await openSelector(ctx);

		await selector.__testSelectAssignment({
			model: selectedModel,
			role: null,
			thinkingLevel: ThinkingLevel.Low,
			selector: "provider-a/selected:low",
		});
		await settleSelectorInput();

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("No API key"));
		expect(session.markUserModelSelection).not.toHaveBeenCalled();
	});

	test("temporary selection replaces the live fallback chain with the selected model", async () => {
		const { ctx, settings, session, setModelTemporary, setDefaultFallbackRuntimeModel } = createControllerContext();
		const selector = await openSelector(ctx);

		await selector.__testSelectAssignment({
			model: selectedModel,
			role: null,
			thinkingLevel: ThinkingLevel.Low,
			selector: "provider-a/selected:low",
		});

		expect(setModelTemporary).toHaveBeenCalledWith(selectedModel, ThinkingLevel.Low, {
			cause: "temporary-operation",
			onMutationStarted: expect.any(Function),
			reason: "other",
		});
		expect(session.markUserModelSelection).toHaveBeenCalledTimes(1);
		expect(setDefaultFallbackRuntimeModel).toHaveBeenCalledWith("provider-a/selected:low");
		expect(settings.getModelRole("default")).toBe("provider-a/original-default:medium");
	});

	test("DEFAULT assignment persists its explicit effort for session restart resolution", async () => {
		const { ctx, settings, setModelCalls } = createControllerContext();
		const selector = await openSelector(ctx);

		await selector.__testSelectAssignment({
			model: selectedModel,
			role: "default",
			thinkingLevel: ThinkingLevel.High,
			selector: "provider-a/selected",
		});

		expect(setModelCalls).toEqual([
			{
				model: selectedModel,
				role: "default",
				options: {
					cause: "user-selection",
					observedOwnership: { schemaVersion: 1, version: 0, marker: { kind: "inherit" } },
					onMutationStarted: expect.any(Function),
					recordUsage: false,
					selector: "provider-a/selected",
					thinkingLevel: ThinkingLevel.High,
				},
			},
		]);
		expect(settings.getModelRole("default")).toBe("provider-a/selected:high");
		const restarted = resolveModelRoleValue(settings.getModelRole("default"), [selectedModel]);
		expect(restarted.model).toBe(selectedModel);
		expect(restarted.thinkingLevel).toBe(ThinkingLevel.High);
		expect(restarted.explicitThinkingLevel).toBe(true);
	});

	test("relies on AgentSession to replace the prior temporary provider-session scope", async () => {
		const { ctx, setModelTemporary } = createControllerContext();
		const selector = await openSelector(ctx);

		await selector.__testSelectAssignment({
			model: selectedModel,
			role: null,
			thinkingLevel: ThinkingLevel.Low,
			selector: "provider-a/selected:low",
		});
		await selector.__testSelectAssignment({
			model: model("provider-a", "replacement"),
			role: null,
			thinkingLevel: ThinkingLevel.High,
			selector: "provider-a/replacement:high",
		});

		expect(setModelTemporary).toHaveBeenCalledTimes(2);
	});
	test("role assignment replaces active profile override immediately and persists the explicit selection", async () => {
		const { ctx, settings, session } = createControllerContext();
		let marksAtCredentialProbe = 0;
		session.modelRegistry.getApiKey.mockImplementation(async () => {
			marksAtCredentialProbe = session.markUserModelSelection.mock.calls.length;
			return "key";
		});
		settings.override("task.agentModelOverrides", {
			executor: "provider-a/profile-executor:medium",
			architect: "provider-a/profile-architect:low",
		});
		const selector = await openSelector(ctx);

		await selector.__testSelectAssignment({
			model: selectedModel,
			role: "architect",
			thinkingLevel: ThinkingLevel.High,
			selector: "provider-a/selected:high",
		});

		expect(session.markUserModelSelection).toHaveBeenCalledTimes(1);
		expect(marksAtCredentialProbe).toBe(0);
		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: "provider-a/profile-executor:medium",
			architect: "provider-a/selected:high",
		});

		const modelPatterns = resolveAgentModelPatterns({
			settingsOverride: settings.get("task.agentModelOverrides").architect,
			agentModel: "provider-a/profile-architect:low",
			settings,
		});
		const resolved = resolveModelOverride(modelPatterns, ctx.session.modelRegistry, settings);
		expect(resolved.model).toBe(selectedModel);
		expect(resolved.thinkingLevel).toBe(ThinkingLevel.High);
		expect(resolved.explicitThinkingLevel).toBe(true);

		settings.clearOverride("task.agentModelOverrides");
		expect(settings.get("task.agentModelOverrides")).toEqual({
			executor: "provider-a/original-executor:low",
			architect: "provider-a/selected:high",
		});
	});

	test("all-targets pick while a DEFAULT pick is queued is refused", async () => {
		const { ctx, session, setModelCalls } = createControllerContext();
		const turnEnded = Promise.withResolvers<void>();
		const originalSetModel = session.setModel.bind(session);
		session.isAwaitingIdle = true;
		session.setModel = async (nextModel, role, options) => {
			await turnEnded.promise;
			await originalSetModel(nextModel, role, options);
		};
		const controller = new SelectorController(ctx as never);
		// First pick: single DEFAULT
		controller.showModelSelector();
		await settleSelectorInput();
		selectMenuAction(ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent, 0);
		// Don't await, so the first pick is blocked on setModel waiting for turnEnded

		// Second pick: try to pick all-targets including DEFAULT (should be refused)
		controller.showModelSelector();
		await settleSelectorInput();
		// Select "all targets" (index 7 in the menu)
		selectMenuAction(ctx.editorContainer.addChild.mock.calls[1]?.[0] as ModelSelectorComponent, 7);
		await settleSelectorInput();

		// Second pick should be refused with status message
		expect(ctx.showStatus).toHaveBeenCalledWith(
			"A default model change is already queued until the agent is idle; pick again after it applies.",
		);
		// First pick hasn't completed yet, so setModel should not have been called for the second pick
		expect(setModelCalls).toHaveLength(0);
		// Now let the first pick complete
		session.isAwaitingIdle = false;
		turnEnded.resolve();
		for (let attempt = 0; attempt < 10; attempt++) await settleSelectorInput();

		// First pick should complete
		expect(setModelCalls).toHaveLength(1);
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(session.dispose).not.toHaveBeenCalled();
		expect(session.model).toBe(selectedModel);
	});

	test("second single DEFAULT pick with slow getApiKey is refused", async () => {
		const { ctx, session, setModelCalls } = createControllerContext();
		const getApiKeyGate = Promise.withResolvers<string>();
		session.modelRegistry.getApiKey.mockImplementation(async () => {
			return getApiKeyGate.promise;
		});
		const controller = new SelectorController(ctx as never);
		// First pick: starts and blocks on getApiKey
		controller.showModelSelector();
		await settleSelectorInput();
		const firstSelector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		selectMenuAction(firstSelector, 0);
		// Don't await, so it's blocked on getApiKey

		// Second pick: should be refused immediately because guard is already claimed
		controller.showModelSelector();
		await settleSelectorInput();
		selectMenuAction(ctx.editorContainer.addChild.mock.calls[1]?.[0] as ModelSelectorComponent, 0);
		await settleSelectorInput();

		// Verify second pick was refused
		expect(ctx.showStatus).toHaveBeenCalledWith(
			"A default model change is already queued until the agent is idle; pick again after it applies.",
		);
		// First pick hasn't completed yet because getApiKey is still pending
		expect(setModelCalls).toHaveLength(0);
		// Resolve the first pick's getApiKey
		getApiKeyGate.resolve("key");
		for (let attempt = 0; attempt < 10; attempt++) await settleSelectorInput();
		// First pick should complete now
		expect(setModelCalls).toHaveLength(1);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	test("a multi-role pick including DEFAULT during a running turn closes the selector before the turn ends", async () => {
		const { ctx, session } = createControllerContext();
		const turnEnded = Promise.withResolvers<void>();
		const originalSetModel = session.setModel.bind(session);
		session.isAwaitingIdle = true;
		session.setModel = async (nextModel, role, options) => {
			await turnEnded.promise;
			await originalSetModel(nextModel, role, options);
		};
		const controller = new SelectorController(ctx as never);
		controller.showModelSelector();
		await settleSelectorInput();
		const selector = ctx.editorContainer.addChild.mock.calls[0]?.[0] as ModelSelectorComponent;
		// Select "all targets" (index 7 in the menu) which includes default
		selectMenuAction(selector, 7);
		await settleSelectorInput();

		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
		expect(ctx.showStatus).toHaveBeenCalledWith("Default model change queued until the agent is idle.");

		session.isAwaitingIdle = false;
		turnEnded.resolve();
		await settleSelectorInput();
		await settleSelectorInput();

		expect(session.model).toBe(selectedModel);
		// After completion, should show the final status with all roles
		expect(ctx.showStatus).toHaveBeenCalledWith(
			"All model targets set to provider-a/selected for DEFAULT, EXECUTOR, ARCHITECT, PLANNER, CRITIC, IMAGE.",
		);
		expect(ctx.restoreComposer).toHaveBeenCalledTimes(1);
	});

	test("profile-owned role chain edits persist through the active profile path", async () => {
		const { ctx, settings, session } = createControllerContext();
		const nextModel = model("provider-a", "next");
		session.modelRegistry.getAvailable = () => [selectedModel, nextModel];
		session.modelRegistry.getAll = () => [selectedModel, nextModel];
		const profile: ModelProfileDefinition = {
			name: "profile-a",
			displayName: "Profile Alpha",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/original-default:medium", executor: "provider-a/selected" },
			source: "user",
		};
		(session.modelRegistry as unknown as { getModelProfile: () => ModelProfileDefinition }).getModelProfile = () =>
			profile;
		(
			session.modelRegistry as unknown as { getModelProfiles: () => Map<string, ModelProfileDefinition> }
		).getModelProfiles = () => new Map([[profile.name, profile]]);
		session.setActiveModelProfile("profile-a");
		settings.override("task.agentModelOverrides", { executor: "provider-a/selected" });
		const selector = await openReadySelector(ctx);

		selectRoleRow(selector, "EXECUTOR");
		await openAddRetryPicker(selector);
		for (const char of "next") selector.handleInput(char);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(settings.get("task.agentModelOverrides")?.executor).toEqual(["provider-a/selected", "provider-a/next"]);
		expect(settings.getGlobal("task.agentModelOverrides")?.executor).toEqual([
			"provider-a/selected",
			"provider-a/next",
		]);

		selector.handleInput(UI_KEY.up);
		selector.handleInput(UI_KEY.backspace);
		selector.handleInput(UI_KEY.backspace);
		await settleSelectorInput();
		await settleSelectorInput();
		expect(settings.get("task.agentModelOverrides")?.executor).toBeUndefined();
		expect(settings.getGlobal("task.agentModelOverrides")?.executor).toBeUndefined();
	});

	test("session-only profile role-chain edits fall back to role-only save under another durable owner", async () => {
		const { ctx, settings, session } = createControllerContext();
		const nextModel = model("provider-a", "next");
		session.modelRegistry.getAvailable = () => [selectedModel, nextModel];
		session.modelRegistry.getAll = () => [selectedModel, nextModel];
		const profile: ModelProfileDefinition = {
			name: "profile-a",
			displayName: "Profile Alpha",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/original-default:medium", executor: "provider-a/selected" },
			source: "user",
		};
		(session.modelRegistry as unknown as { getModelProfile: () => ModelProfileDefinition }).getModelProfile = () =>
			profile;
		(
			session.modelRegistry as unknown as { getModelProfiles: () => Map<string, ModelProfileDefinition> }
		).getModelProfiles = () => new Map([[profile.name, profile]]);
		const owner = await commitDurableModelProfileOwnership(settings, {
			kind: "profile",
			profile: "profile-b",
		});
		(session as unknown as { getActivatedModelProfile: () => string | undefined }).getActivatedModelProfile = () =>
			"profile-a";
		session.setActiveModelProfile("profile-a");
		settings.override("task.agentModelOverrides", { executor: "provider-a/selected" });
		const selector = await openReadySelector(ctx);

		selectRoleRow(selector, "EXECUTOR");
		await openAddRetryPicker(selector);
		for (const char of "next") selector.handleInput(char);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();

		expect(ctx.showError).not.toHaveBeenCalled();
		expect(settings.getGlobal("task.agentModelOverrides")?.executor).toEqual([
			"provider-a/selected",
			"provider-a/next",
		]);
		expect(readDurableModelProfileOwnership(settings)).toEqual(owner);
	});

	test("profile-owned role chain edits reject a stale newer global reload", async () => {
		const { ctx, settings, session } = createControllerContext();
		const nextModel = model("provider-a", "next");
		session.modelRegistry.getAvailable = () => [selectedModel, nextModel];
		session.modelRegistry.getAll = () => [selectedModel, nextModel];
		const profile: ModelProfileDefinition = {
			name: "profile-a",
			displayName: "Profile Alpha",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/original-default:medium", executor: "provider-a/selected" },
			source: "user",
		};
		(session.modelRegistry as unknown as { getModelProfile: () => ModelProfileDefinition }).getModelProfile = () =>
			profile;
		session.setActiveModelProfile("profile-a");
		settings.override("task.agentModelOverrides", { executor: "provider-a/selected" });
		const selector = await openReadySelector(ctx);

		selectRoleRow(selector, "EXECUTOR");
		await openAddRetryPicker(selector);
		settings.set("task.agentModelOverrides", { executor: "provider-a/newer" });
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(settings.getGlobal("task.agentModelOverrides")?.executor).toBe("provider-a/newer");
		expect(settings.get("task.agentModelOverrides")?.executor).toBe("provider-a/selected");
	});

	test("editing global default fallback refreshes a global-owned session chain", async () => {
		const { ctx, session } = createControllerContext();
		const selector = await openReadySelector(ctx);
		await openAddRetryPicker(selector);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.setConfiguredModelChain).toHaveBeenCalledWith(
			"default",
			["provider-a/original-default:medium", "provider-a/selected"],
			"modelRoles",
		);
	});

	test("editing DEFAULT fallback with a legacy bare session head keeps the configured thinking suffix", async () => {
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = model("provider-a", "original-default") as Model;
		session.thinkingLevel = ThinkingLevel.High;
		session.getConfiguredModelChain = () => ["provider-a/original-default"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/original-default"],
			origin: "legacy_session",
			explicitHead: true,
		});
		const selector = await openReadySelector(ctx);
		await openAddRetryPicker(selector);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.setConfiguredModelChain).toHaveBeenCalledWith(
			"default",
			["provider-a/original-default:high", "provider-a/selected"],
			"modelRoles",
		);
	});

	test("editing DEFAULT prefers exact catalog model ids over thinking-suffix stripping", async () => {
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/original-default:high" });
		session.modelRegistry.getAll = () =>
			[model("provider-a", "original-default"), model("provider-a", "original-default:high")] as never;
		session.getConfiguredModelChain = () => ["provider-a/original-default"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/original-default"],
			origin: "legacy_session",
			explicitHead: true,
		});
		const selector = await openReadySelector(ctx);
		await openAddRetryPicker(selector);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.setConfiguredModelChain).toHaveBeenCalledWith(
			"default",
			["provider-a/original-default", "provider-a/selected"],
			"modelRoles",
		);
	});

	test("editing DEFAULT keeps colon-suffixed model ids out of thinking suffix normalization", async () => {
		const { ctx, session } = createControllerContext();
		session.getConfiguredModelChain = () => ["provider-a/original-default:extended"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/original-default:extended"],
			origin: "legacy_session",
			explicitHead: true,
		});
		const selector = await openReadySelector(ctx);
		await openAddRetryPicker(selector);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.setConfiguredModelChain).toHaveBeenCalledWith(
			"default",
			["provider-a/original-default:extended", "provider-a/selected"],
			"modelRoles",
		);
	});

	test("clearing the displayed DEFAULT primary clears the saved session default", async () => {
		const { ctx, session } = createControllerContext();
		session.getConfiguredModelChain = () => ["provider-a/original-default:medium"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/original-default:medium"],
			origin: "legacy_session",
			explicitHead: true,
		});
		const selector = await openReadySelector(ctx);
		selector.handleInput(UI_KEY.backspace);
		selector.handleInput(UI_KEY.backspace);
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.recordResumeDefaultModel).toHaveBeenCalledWith(undefined);
		expect(session.setConfiguredModelChain).toHaveBeenCalledWith("default", [], "modelRoles");
	});

	test("editing DEFAULT fallback refreshes the session chain with a project profile default configured", async () => {
		const dir = TempDir.createSync("@model-default-project-profile-");
		try {
			await Bun.write(
				`${dir.path()}/.cursor/settings.json`,
				JSON.stringify({ modelProfile: { default: "profile-a" } }),
			);
			await Bun.write(
				`${dir.path()}/config.yml`,
				Bun.YAML.stringify({
					modelRoles: { default: "provider-a/original-default:medium" },
					task: { agentModelOverrides: { executor: "provider-a/original-executor:low" } },
				}),
			);
			const settings = await Settings.loadForScope({ agentDir: dir.path(), cwd: dir.path() });
			expect(settings.get("modelProfile.default")).toBe("profile-a");
			const { ctx, session } = createControllerContext({ settings });
			session.getConfiguredModelChain = () => ["provider-a/original-default:medium"];
			session.getConfiguredModelChainState = () => ({
				entries: ["provider-a/original-default:medium"],
				origin: "legacy_session",
				explicitHead: true,
			});
			const selector = await openReadySelector(ctx);
			await openAddRetryPicker(selector);
			selector.handleInput("\n");
			for (let i = 0; i < 50 && session.setConfiguredModelChain.mock.calls.length === 0; i++) {
				await Bun.sleep(10);
			}
			expect(session.setConfiguredModelChain).toHaveBeenCalledWith(
				"default",
				["provider-a/original-default:medium", "provider-a/selected"],
				"modelRoles",
			);
		} finally {
			dir.removeSync();
		}
	});

	test("clearing a project-shadowed startup-override DEFAULT keeps the saved resume default", async () => {
		const dir = TempDir.createSync("@model-default-project-clear-");
		try {
			await Bun.write(
				`${dir.path()}/.cursor/settings.json`,
				JSON.stringify({ modelRoles: { default: "provider-a/project-default:high" } }),
			);
			await Bun.write(
				`${dir.path()}/config.yml`,
				Bun.YAML.stringify({
					modelRoles: { default: "provider-a/original-default:medium" },
					task: { agentModelOverrides: { executor: "provider-a/original-executor:low" } },
				}),
			);
			const settings = await Settings.loadForScope({ agentDir: dir.path(), cwd: dir.path() });
			const initialGlobalDefault = settings.getGlobal("modelRoles")?.default;
			const { ctx, session } = createControllerContext({ settings });
			session.getConfiguredModelChain = () => ["provider-a/startup-default:medium"];
			session.getConfiguredModelChainState = () => ({
				entries: ["provider-a/startup-default:medium"],
				origin: "startup-override",
				explicitHead: true,
			});
			const selector = await openReadySelector(ctx);
			selector.handleInput(UI_KEY.backspace);
			selector.handleInput(UI_KEY.backspace);
			await Bun.sleep(50);
			expect(session.recordResumeDefaultModel).not.toHaveBeenCalled();
			expect(session.setConfiguredModelChain).not.toHaveBeenCalled();
			expect(settings.getGlobal("modelRoles")?.default).toEqual(initialGlobalDefault);
			const rendered = Bun.stripANSI(selector.render(150).join("\n"));
			expect(rendered).toContain("provider-a/startup-default");
		} finally {
			dir.removeSync();
		}
	});

	test("clearing DEFAULT clears the saved session default even when profile materialization handles it", async () => {
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelProfile.default", "old-profile");
		session.getConfiguredModelChain = () => ["provider-a/original-default:medium"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/original-default:medium"],
			origin: "legacy_session",
			explicitHead: true,
		});
		const selector = await openReadySelector(ctx);
		selector.handleInput(UI_KEY.backspace);
		selector.handleInput(UI_KEY.backspace);
		for (let i = 0; i < 50 && session.recordResumeDefaultModel.mock.calls.length === 0; i++) {
			await Bun.sleep(10);
		}
		expect(session.recordResumeDefaultModel).toHaveBeenCalledWith(undefined);
	});

	test("CLI runtime default override keeps a startup-override DEFAULT editable", async () => {
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		settings.overrideModelRoles({ default: "provider-a/original-default:medium" });
		session.getConfiguredModelChain = () => ["provider-a/original-default:medium"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/original-default:medium"],
			origin: "startup-override",
			explicitHead: true,
		});
		const selector = await openReadySelector(ctx);
		await openAddRetryPicker(selector);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.setConfiguredModelChain).toHaveBeenCalledWith(
			"default",
			["provider-a/original-default:medium", "provider-a/selected"],
			"modelRoles",
		);
	});

	test("editing DEFAULT fallback from a startup-override session updates the displayed session chain", async () => {
		const { ctx, settings, session } = createControllerContext();
		settings.set("modelRoles", { default: "provider-a/alternate:low" });
		session.model = model("provider-a", "original-default") as Model;
		session.thinkingLevel = ThinkingLevel.High;
		session.getConfiguredModelChain = () => ["provider-a/original-default"];
		session.getConfiguredModelChainState = () => ({
			entries: ["provider-a/original-default"],
			origin: "startup-override",
			explicitHead: true,
		});
		const selector = await openReadySelector(ctx);
		await openAddRetryPicker(selector);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.setConfiguredModelChain).toHaveBeenCalledWith(
			"default",
			["provider-a/original-default:high", "provider-a/selected"],
			"modelRoles",
		);
	});

	test("editing global default preserves an active profile session chain", async () => {
		const { ctx, session } = createControllerContext();
		session.setActiveModelProfile("profile-a");
		(
			session as unknown as {
				getConfiguredModelChainState: () => {
					entries: string[];
					origin: string;
					identity: string;
					explicitHead: boolean;
				};
			}
		).getConfiguredModelChainState = () => ({
			entries: ["provider-a/profile-chain"],
			origin: "profile-activation",
			identity: "profile-a",
			explicitHead: true,
		});
		const selector = await openReadySelector(ctx);
		await openAddRetryPicker(selector);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.setConfiguredModelChain).not.toHaveBeenCalled();
	});

	test("resumed session-only profile default edit synchronizes the configured fallback chain", async () => {
		const { ctx, settings, session } = createControllerContext();
		const nextModel = model("provider-a", "next");
		session.modelRegistry.getAvailable = () => [selectedModel, nextModel];
		session.modelRegistry.getAll = () => [selectedModel, nextModel];
		const profile: ModelProfileDefinition = {
			name: "profile-a",
			displayName: "Profile Alpha",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/original-default:medium" },
			source: "user",
		};
		(session.modelRegistry as unknown as { getModelProfile: () => ModelProfileDefinition }).getModelProfile = () =>
			profile;
		(
			session.modelRegistry as unknown as { getModelProfiles: () => Map<string, ModelProfileDefinition> }
		).getModelProfiles = () => new Map([[profile.name, profile]]);
		session.setActiveModelProfile("profile-a");
		const chainState = {
			entries: ["provider-a/original-default:medium"],
			origin: "profile-activation",
			identity: "profile-a",
			explicitHead: true,
		};
		session.getConfiguredModelChainState = () => chainState;
		session.getConfiguredModelChain = () => chainState.entries;
		const selector = await openReadySelector(ctx);
		await openAddRetryPicker(selector);
		for (const char of "next") selector.handleInput(char);
		selector.handleInput("\n");
		await settleSelectorInput();
		await settleSelectorInput();
		expect(session.setConfiguredModelChain).toHaveBeenCalledWith(
			"default",
			["provider-a/original-default:medium", "provider-a/next"],
			"profile-activation",
			"profile-a",
			true,
		);
		expect(settings.getGlobal("modelRoles")?.default).toEqual([
			"provider-a/original-default:medium",
			"provider-a/next",
		]);
	});

	test("editing global default preserves a project-owned session default chain", async () => {
		const dir = TempDir.createSync("@model-default-project-chain-");
		try {
			await Bun.write(
				`${dir.path()}/.cursor/settings.json`,
				JSON.stringify({ modelRoles: { default: "provider-a/project-default:high" } }),
			);
			await Bun.write(
				`${dir.path()}/config.yml`,
				Bun.YAML.stringify({
					modelRoles: { default: "provider-a/original-default:medium" },
					task: { agentModelOverrides: { executor: "provider-a/original-executor:low" } },
				}),
			);
			const settings = await Settings.loadForScope({ agentDir: dir.path(), cwd: dir.path() });
			expect(settings.getModelRole("default")).toBe("provider-a/project-default:high");
			const initialGlobalDefault = settings.getGlobal("modelRoles")?.default;
			const { ctx, session } = createControllerContext({ settings });
			session.getConfiguredModelChain = () => ["provider-a/project-default:high"];
			session.getConfiguredModelChainState = () => ({
				entries: ["provider-a/project-default:high"],
				origin: "legacy_session",
				explicitHead: true,
			});
			const selector = await openReadySelector(ctx);
			await openAddRetryPicker(selector);
			selector.handleInput("\n");
			await Bun.sleep(50);
			expect(session.setConfiguredModelChain).not.toHaveBeenCalled();
			expect(settings.getGlobal("modelRoles")?.default).toEqual(initialGlobalDefault);
			const rendered = Bun.stripANSI(selector.render(150).join("\n"));
			expect(rendered).toContain("provider-a/project-default");
			expect(rendered).toContain("Project default is read-only in /model");
		} finally {
			dir.removeSync();
		}
	});

	test("active profile that does not own DEFAULT cannot write a project default globally", async () => {
		const dir = TempDir.createSync("@model-default-profile-unowned-");
		try {
			await Bun.write(
				`${dir.path()}/.cursor/settings.json`,
				JSON.stringify({ modelRoles: { default: "provider-a/project-default:high" } }),
			);
			await Bun.write(
				`${dir.path()}/config.yml`,
				Bun.YAML.stringify({
					modelRoles: { default: "provider-a/original-default:medium" },
					task: { agentModelOverrides: { executor: "provider-a/original-executor:low" } },
				}),
			);
			const settings = await Settings.loadForScope({ agentDir: dir.path(), cwd: dir.path() });
			const initialGlobalDefault = settings.getGlobal("modelRoles")?.default;
			const { ctx, session } = createControllerContext({ settings });
			const profile: ModelProfileDefinition = {
				name: "profile-no-default",
				displayName: "Profile No Default",
				requiredProviders: ["provider-a"],
				modelMapping: { executor: "provider-a/selected" },
				source: "user",
			};
			(session.modelRegistry as unknown as { getModelProfile: () => ModelProfileDefinition }).getModelProfile = () =>
				profile;
			(
				session.modelRegistry as unknown as { getModelProfiles: () => Map<string, ModelProfileDefinition> }
			).getModelProfiles = () => new Map([[profile.name, profile]]);
			(session as unknown as { getActivatedModelProfile: () => string | undefined }).getActivatedModelProfile = () =>
				profile.name;
			session.setActiveModelProfile(profile.name);
			session.getConfiguredModelChain = () => ["provider-a/project-default:high"];
			session.getConfiguredModelChainState = () => ({
				entries: ["provider-a/project-default:high"],
				origin: "profile-activation",
				identity: profile.name,
				explicitHead: true,
			});
			const selector = await openReadySelector(ctx);
			await openAddRetryPicker(selector);
			selector.handleInput("\n");
			await Bun.sleep(50);
			expect(session.setConfiguredModelChain).not.toHaveBeenCalled();
			expect(settings.getGlobal("modelRoles")?.default).toEqual(initialGlobalDefault);
			const rendered = Bun.stripANSI(selector.render(150).join("\n"));
			expect(rendered).toContain("Project default is read-only in /model");
		} finally {
			dir.removeSync();
		}
	});

	test("active profile without an owned default chain cannot write the project default globally", async () => {
		const dir = TempDir.createSync("@model-default-profile-fallback-");
		try {
			await Bun.write(
				`${dir.path()}/.cursor/settings.json`,
				JSON.stringify({ modelRoles: { default: "provider-a/project-default:high" } }),
			);
			await Bun.write(
				`${dir.path()}/config.yml`,
				Bun.YAML.stringify({
					modelRoles: { default: "provider-a/original-default:medium" },
					task: { agentModelOverrides: { executor: "provider-a/original-executor:low" } },
				}),
			);
			const settings = await Settings.loadForScope({ agentDir: dir.path(), cwd: dir.path() });
			const initialGlobalDefault = settings.getGlobal("modelRoles")?.default;
			const { ctx, session } = createControllerContext({ settings });
			const profile: ModelProfileDefinition = {
				name: "profile-fallback-default",
				displayName: "Profile Fallback Default",
				requiredProviders: ["provider-a"],
				modelMapping: { executor: "provider-a/selected" },
				source: "user",
			};
			(session.modelRegistry as unknown as { getModelProfile: () => ModelProfileDefinition }).getModelProfile = () =>
				profile;
			(
				session.modelRegistry as unknown as { getModelProfiles: () => Map<string, ModelProfileDefinition> }
			).getModelProfiles = () => new Map([[profile.name, profile]]);
			(session as unknown as { getActivatedModelProfile: () => string | undefined }).getActivatedModelProfile = () =>
				profile.name;
			session.setActiveModelProfile(profile.name);
			session.getConfiguredModelChain = () => undefined;
			const selector = await openReadySelector(ctx);
			await openAddRetryPicker(selector);
			selector.handleInput("\n");
			await Bun.sleep(50);
			expect(session.setConfiguredModelChain).not.toHaveBeenCalled();
			expect(settings.getGlobal("modelRoles")?.default).toEqual(initialGlobalDefault);
			const rendered = Bun.stripANSI(selector.render(150).join("\n"));
			expect(rendered).toContain("Project default is read-only in /model");
		} finally {
			dir.removeSync();
		}
	});

	test("project-shadowed DEFAULT allows cycle-order controls while blocking retry-chain edits", async () => {
		const dir = TempDir.createSync("@model-default-project-cycle-");
		try {
			await Bun.write(
				`${dir.path()}/.cursor/settings.json`,
				JSON.stringify({ modelRoles: { default: "provider-a/project-default:high" } }),
			);
			await Bun.write(
				`${dir.path()}/config.yml`,
				Bun.YAML.stringify({
					modelRoles: { default: "provider-a/original-default:medium" },
					cycleOrder: ["default", "executor"],
					task: { agentModelOverrides: { executor: "provider-a/original-executor:low" } },
				}),
			);
			const settings = await Settings.loadForScope({ agentDir: dir.path(), cwd: dir.path() });
			const initialGlobalDefault = settings.getGlobal("modelRoles")?.default;
			const { ctx, session } = createControllerContext({ settings });
			session.getConfiguredModelChain = () => ["provider-a/project-default:high", "provider-a/alternate:low"];
			session.getConfiguredModelChainState = () => ({
				entries: ["provider-a/project-default:high", "provider-a/alternate:low"],
				origin: "legacy_session",
				explicitHead: true,
			});
			const selector = await openReadySelector(ctx);
			selector.handleInput(UI_KEY.shiftDown);
			for (let i = 0; i < 50 && settings.getGlobal("cycleOrder")?.[0] !== "executor"; i++) {
				await Bun.sleep(10);
			}
			expect(settings.getGlobal("cycleOrder")).toEqual(["executor", "default"]);
			expect(settings.getGlobal("modelRoles")?.default).toEqual(initialGlobalDefault);

			selector.handleInput("\x1b[B");
			selector.handleInput(UI_KEY.altRight);
			await Bun.sleep(50);
			expect(settings.getGlobal("modelRoles")?.default).toEqual(initialGlobalDefault);
			expect(session.setConfiguredModelChain).not.toHaveBeenCalled();
			const rendered = Bun.stripANSI(selector.render(150).join("\n"));
			expect(rendered).toContain("Project default is read-only in /model");
		} finally {
			dir.removeSync();
		}
	});

	test("project-shadowed DEFAULT stays read-only without a saved session default chain", async () => {
		const dir = TempDir.createSync("@model-default-project-no-chain-");
		try {
			await Bun.write(
				`${dir.path()}/.cursor/settings.json`,
				JSON.stringify({ modelRoles: { default: "provider-a/project-default:high" } }),
			);
			await Bun.write(
				`${dir.path()}/config.yml`,
				Bun.YAML.stringify({
					modelRoles: { default: "provider-a/original-default:medium" },
					cycleOrder: ["default", "executor"],
					task: { agentModelOverrides: { executor: "provider-a/original-executor:low" } },
				}),
			);
			const settings = await Settings.loadForScope({ agentDir: dir.path(), cwd: dir.path() });
			const initialGlobalDefault = settings.getGlobal("modelRoles")?.default;
			const { ctx, session } = createControllerContext({ settings });
			const selector = await openReadySelector(ctx);
			selector.handleInput(UI_KEY.shiftDown);
			for (let i = 0; i < 50 && settings.getGlobal("cycleOrder")?.[0] !== "executor"; i++) {
				await Bun.sleep(10);
			}
			expect(settings.getGlobal("cycleOrder")).toEqual(["executor", "default"]);
			expect(settings.getGlobal("modelRoles")?.default).toEqual(initialGlobalDefault);

			selectAddRowForSelectedRole(selector);
			selector.handleInput(UI_KEY.enter);
			await Bun.sleep(50);
			expect(settings.getGlobal("modelRoles")?.default).toEqual(initialGlobalDefault);
			expect(session.setConfiguredModelChain).not.toHaveBeenCalled();
			const rendered = Bun.stripANSI(selector.render(150).join("\n"));
			expect(rendered).toContain("Project default is read-only in /model");
		} finally {
			dir.removeSync();
		}
	});

	test("session-scoped edits of an unmapped role avoid global persistence", async () => {
		const { ctx, settings, session } = createControllerContext();
		const imageSelector = "provider-a/image-model";
		settings.set("modelRoles", { default: "provider-a/original-default:medium", image: imageSelector });
		const profile: ModelProfileDefinition = {
			name: "profile-a",
			displayName: "Profile Alpha",
			requiredProviders: ["provider-a"],
			modelMapping: { default: "provider-a/original-default:medium" },
			source: "user",
		};
		(session.modelRegistry as unknown as { getModelProfile: () => ModelProfileDefinition }).getModelProfile = () =>
			profile;
		(
			session.modelRegistry as unknown as { getModelProfiles: () => Map<string, ModelProfileDefinition> }
		).getModelProfiles = () => new Map([[profile.name, profile]]);
		session.setActiveModelProfile("profile-a");
		const scopedAssignments: Array<Map<string, unknown>> = [];
		(
			session as unknown as {
				isSessionScopedModelProfileSelection: () => boolean;
				setSessionModelRoleAssignments: (assignments: Map<string, unknown>) => boolean;
			}
		).isSessionScopedModelProfileSelection = () => true;
		(
			session as unknown as {
				setSessionModelRoleAssignments: (assignments: Map<string, unknown>) => boolean;
			}
		).setSessionModelRoleAssignments = assignments => {
			scopedAssignments.push(assignments);
			return true;
		};
		const selector = await openReadySelector(ctx);
		selectRoleRow(selector, "IMAGE");
		selector.handleInput(UI_KEY.backspace);
		selector.handleInput(UI_KEY.backspace);
		await settleSelectorInput();
		await settleSelectorInput();
		expect(scopedAssignments.length).toBeGreaterThan(0);
		expect(scopedAssignments[0]?.has("image")).toBe(true);
		expect(settings.getGlobal("modelRoles")?.image).toBe(imageSelector);
		expect(settings.get("modelRoles")?.image).toBe(imageSelector);
	});

	test("session-scoped edits avoid global persistence after the preset definition disappears", async () => {
		const { ctx, settings, session } = createControllerContext();
		const executorSelector = "provider-a/original-executor:low";
		settings.set("task.agentModelOverrides", { executor: executorSelector });
		session.setActiveModelProfile("missing-profile");
		const scopedAssignments: Array<Map<string, unknown>> = [];
		(
			session as unknown as {
				isSessionScopedModelProfileSelection: () => boolean;
				setSessionModelRoleAssignments: (assignments: Map<string, unknown>) => boolean;
			}
		).isSessionScopedModelProfileSelection = () => true;
		(
			session as unknown as {
				setSessionModelRoleAssignments: (assignments: Map<string, unknown>) => boolean;
			}
		).setSessionModelRoleAssignments = assignments => {
			scopedAssignments.push(assignments);
			return true;
		};
		const selector = await openReadySelector(ctx);
		selectRoleRow(selector, "EXECUTOR");
		selector.handleInput(UI_KEY.backspace);
		selector.handleInput(UI_KEY.backspace);
		await settleSelectorInput();
		await settleSelectorInput();
		expect(scopedAssignments.length).toBeGreaterThan(0);
		expect(scopedAssignments[0]?.has("executor")).toBe(true);
		expect(settings.getGlobal("task.agentModelOverrides")?.executor).toBe(executorSelector);
		expect(settings.get("task.agentModelOverrides")?.executor).toBe(executorSelector);
	});
});
