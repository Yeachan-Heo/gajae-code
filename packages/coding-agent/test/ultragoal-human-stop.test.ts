import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentTool } from "@gajae-code/agent-core";
import type { ToolResultMessage } from "@gajae-code/ai";
import { getBundledModel } from "@gajae-code/ai/models";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import {
	getAgentDir,
	getConfigRootDir,
	getTrustedHomeDir,
	resetAgentDirFromEnvironment,
	setAgentDir,
	TempDir,
} from "@gajae-code/utils";
import type { BunFile } from "bun";
import { AsyncJobManager } from "../src/async/job-manager";
import { signHostEvidence } from "../src/config/machine-identity";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { loadExtensions } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import { consumePendingGoalModeRequest, writePendingGoalModeRequest } from "../src/gjc-runtime/goal-mode-request";
import { auditPath, modeStatePath, sessionStateDir, sessionUltragoalDir } from "../src/gjc-runtime/session-layout";
import { runNativeStateCommand } from "../src/gjc-runtime/state-runtime";
import * as stateWriter from "../src/gjc-runtime/state-writer";
import {
	createHumanCancellationMarker,
	createInlineGoalCancellationMarker,
	createStoppedHistoryMarker,
	hasPendingInlineGoalCancellation,
	humanCancellationHoldsGoal,
	humanCancellationPath,
	inlineGoalCancellationEvidenceExists,
	inlineGoalCancellationPath,
	isUltragoalRunHeld,
	markHumanCancellationMarkerPublished,
	markStoppedHistoryMarkerPublished,
	migrateLegacyStopMarkersForProject,
	readPublicationGeneration,
	readStoppedHistoryMarker,
	readStoppedHistoryState,
	resumedHistorySupersededByStop,
	stoppedHistoryFenceExists,
	stoppedHistoryFencePath,
	ultragoalStopFenceLockPath,
} from "../src/gjc-runtime/ultragoal-cancellation";
import {
	assertUltragoalDropAllowed,
	formatUltragoalNudgeMessage,
	isUltragoalAskBlocked,
	isUltragoalPauseBlocked,
} from "../src/gjc-runtime/ultragoal-guard";
import {
	cancelUltragoalRun,
	clearStoppedHistoryFence,
	registerHumanGoalStopAbortHost,
} from "../src/gjc-runtime/ultragoal-human-stop-service";
import * as ultragoalRuntime from "../src/gjc-runtime/ultragoal-runtime";
import {
	createUltragoalPlan,
	getUltragoalStatus,
	readUltragoalLedger,
	readUltragoalPlan,
	runNativeUltragoalCommand,
} from "../src/gjc-runtime/ultragoal-runtime";
import { projectUltragoalRun } from "../src/gjc-runtime/workflow-recovery-projection";
import { confirmInteractiveGoalStop } from "../src/goals/interactive-stop";
import type { Goal } from "../src/goals/state";
import { GoalTool } from "../src/goals/tools/goal-tool";
import { GoalModeController } from "../src/modes/controllers/goal-mode-controller";
import { InputController } from "../src/modes/controllers/input-controller";
import { ModeGate } from "../src/modes/controllers/mode-gate";
import type { InteractiveModeContext, SubmittedUserInput } from "../src/modes/types";
import { type ControlSurface, dispatchControl } from "../src/sdk/host/control";
import {
	BROKER_RUNTIME_ABORT_CAPABILITY_FIELD,
	setBrokerRuntimeAbortCapabilityForTest,
} from "../src/sdk/host/control/runtime-gate";
import { OPERATIONS } from "../src/sdk/protocol/operation-registry";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import {
	lookupOwnedRegistration,
	registerOwnedRegistration,
	resetTerminalAbortRegistriesForTests,
	resolveToolLineage,
	type TurnRegistrationKey,
	unbindToolLineage,
	unregisterOwnedRegistration,
} from "../src/session/terminal-abort";
import { getWorkflowMutationDecision } from "../src/skill-state/workflow-mutation-guard";
import type { ToolSession } from "../src/tools";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { installExactIdentityNatives } from "./helpers/exact-identity-natives";
import { withTempHome } from "./helpers/temp-home";

const compactionGateStoreKey = "__gjcHumanStopCompactionGate";
type CompactionGate = { started: boolean; wait?: Promise<void>; onStarted?: () => void };
function getCompactionGate(): CompactionGate {
	const globalWithGate = globalThis as typeof globalThis & { [compactionGateStoreKey]?: CompactionGate };
	let gate = globalWithGate[compactionGateStoreKey];
	if (!gate) {
		gate = { started: false };
		globalWithGate[compactionGateStoreKey] = gate;
	}
	return gate;
}

const goalUpdateGateStoreKey = "__gjcHumanStopGoalUpdateGate";
type GoalUpdateGate = {
	armed: boolean;
	entered?: PromiseWithResolvers<void>;
	release?: PromiseWithResolvers<void>;
};
function getGoalUpdateGate(): GoalUpdateGate {
	const globalWithGate = globalThis as typeof globalThis & { [goalUpdateGateStoreKey]?: GoalUpdateGate };
	let gate = globalWithGate[goalUpdateGateStoreKey];
	if (!gate) {
		gate = { armed: false };
		globalWithGate[goalUpdateGateStoreKey] = gate;
	}
	return gate;
}

async function loadGoalUpdateGateExtension(
	cwd: string,
	sessionManager: SessionManager,
	modelRegistry: ModelRegistry,
): Promise<ExtensionRunner> {
	const gate = getGoalUpdateGate();
	gate.armed = false;
	gate.entered = undefined;
	gate.release = undefined;
	const extensionPath = path.join(cwd, "goal-update-gate-extension.ts");
	await Bun.write(
		extensionPath,
		[
			"export default function(pi) {",
			'\tpi.on("goal_updated", async () => {',
			`\t\tconst gate = globalThis.${goalUpdateGateStoreKey};`,
			"\t\tif (!gate?.armed) return;",
			"\t\tgate.armed = false;",
			"\t\tgate.entered?.resolve();",
			"\t\tif (gate.release) await gate.release.promise;",
			"\t});",
			"}",
		].join("\n"),
	);
	const loaded = await loadExtensions([extensionPath], cwd);
	return new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, sessionManager, modelRegistry);
}

async function loadCompactionGateExtension(
	cwd: string,
	sessionManager: SessionManager,
	modelRegistry: ModelRegistry,
): Promise<ExtensionRunner> {
	const gate = getCompactionGate();
	gate.started = false;
	gate.wait = undefined;
	gate.onStarted = undefined;
	const extensionPath = path.join(cwd, "compaction-gate-extension.ts");
	await Bun.write(
		extensionPath,
		[
			"export default function(pi) {",
			'\tpi.on("session_before_compact", async (event) => {',
			`\t\tconst gate = globalThis.${compactionGateStoreKey};`,
			"\t\tif (gate?.wait) {",
			"\t\t\tgate.started = true;",
			"\t\t\tgate.onStarted?.();",
			"\t\t\tconst wait = gate.wait;",
			"\t\t\tgate.wait = undefined;",
			"\t\t\tawait wait;",
			"\t\t}",
			"\t\treturn {",
			"\t\t\tcompaction: {",
			'\t\t\t\tsummary: "compacted",',
			"\t\t\t\tshortSummary: undefined,",
			"\t\t\t\tfirstKeptEntryId: event.preparation.firstKeptEntryId,",
			"\t\t\t\ttokensBefore: event.preparation.tokensBefore,",
			"\t\t\t\tdetails: {},",
			"\t\t\t},",
			"\t\t};",
			"\t});",
			"}",
		].join("\n"),
	);
	const loaded = await loadExtensions([extensionPath], cwd);
	return new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, sessionManager, modelRegistry);
}

installExactIdentityNatives();
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface UltragoalHumanStopHarness {
	root: TempDir;
	session: AgentSession;
	manager: SessionManager;
	registry: ModelRegistry;
	settings: Settings;
	goal: GoalModeController;
	errors: string[];
	warnings: string[];
	submissions: SubmittedUserInput[];
	confirmMessages: () => string[];
	statuses: () => string[];
	started: PromiseWithResolvers<void>;
	nextStarted: PromiseWithResolvers<void>;
	requests: () => number;
	aborts: () => number;
	abortKeys: () => string[];
	confirmations: () => number;
	stop: () => Promise<unknown>;
	setConfirm: (value: boolean | Promise<boolean>) => void;
	drop: () => Promise<void>;
}

async function harness(
	busyPromptMode: "steer" | "queue" = "steer",
	seedPlan = true,
	hosted = true,
	options?: {
		providerSessionId?: string;
		goal?: "user" | "none";
		preAdmissionArtifactSpill?: boolean;
		compactionGate?: boolean;
		goalUpdateGate?: boolean;
	},
): Promise<UltragoalHumanStopHarness> {
	const root = TempDir.createSync("@gjc-human-stop-");
	const auth = await AuthStorage.create(path.join(root.path(), "auth.db"));
	auth.setRuntimeApiKey("anthropic", "test-key");
	const manager = SessionManager.create(root.path(), root.path());
	const started = Promise.withResolvers<void>();
	const nextStarted = Promise.withResolvers<void>();
	let requests = 0;
	const agent = new Agent({
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
			tools: [],
			messages: [],
			systemPrompt: ["Test"],
		},
		getApiKey: () => "test-key",
		convertToLlm,
		streamFn: (_model, _context, options) => {
			requests++;
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: createAssistantMessage("working") });
			const finish = () => {
				stream.push({
					type: "error",
					reason: "aborted",
					error: { ...createAssistantMessage("cancelled"), stopReason: "aborted" },
				});
				stream.end();
			};
			options?.signal?.addEventListener("abort", finish, { once: true });
			if (options?.signal?.aborted) finish();
			started.resolve();
			if (requests === 2) nextStarted.resolve();
			return stream;
		},
	});
	const settings = Settings.isolated({
		"goal.enabled": true,
		"goal.continuationModes": ["interactive"],
		"compaction.enabled": options?.compactionGate === true,
		...(options?.compactionGate
			? {
					"compaction.thresholdTokens": 1000,
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
				}
			: {}),
		"todo.reminders": false,
		...(options?.preAdmissionArtifactSpill ? { "tools.preAdmissionArtifactSpill": true } : {}),
		busyPromptMode,
	});
	const registry = new ModelRegistry(auth);
	const extensionRunner = options?.compactionGate
		? await loadCompactionGateExtension(root.path(), manager, registry)
		: options?.goalUpdateGate
			? await loadGoalUpdateGateExtension(root.path(), manager, registry)
			: undefined;
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		providerSessionId: options?.providerSessionId,
		extensionRunner,
	});
	cleanups.push(async () => {
		await session.abort();
		await session.dispose();
		auth.close();
		root.removeSync();
	});
	const plan = seedPlan
		? await createUltragoalPlan({
				cwd: root.path(),
				sessionId: manager.getSessionId(),
				brief: "Implement a durable human stop and preserve unfinished work.",
			})
		: undefined;
	if (options?.goal !== "none") {
		await session.goalRuntime.createGoal({
			objective: plan?.gjcObjective ?? "Prepare the durable goal plan",
			provenance:
				options?.goal === "user"
					? { source: "user" }
					: { source: "ultragoal", runId: manager.getSessionId(), goalId: "aggregate" },
		});
	}
	// Production registers this same terminal-abort seam from the owning SDK host.
	// The focused test exercises the real AgentSession terminal settlement without a network host.
	let aborts = 0;
	const abortKeys: string[] = [];
	const abortHosted = async (key: string) => {
		aborts++;
		abortKeys.push(key);
		const handle = session.activePromptHandle;
		if (!handle) return { turn: "no_active_turn" };
		const proof = await session.abortPromptAndWait(handle, {
			graceMs: 1000,
			terminal: { scope: "owned", expectedEpoch: session.getTerminalTurnEpoch() },
		});
		return {
			turn: proof.status === "settled" ? "stopped" : "uncertain",
			ownedWork: proof.status === "settled" ? "stopped" : "uncertain",
		};
	};
	if (hosted) registerHumanGoalStopAbortHost(session, abortHosted);
	let confirm: boolean | Promise<boolean> = true;
	let confirmations = 0;
	const confirmMessages: string[] = [];
	const statuses: string[] = [];
	const errors: string[] = [];
	const warnings: string[] = [];
	const submissions: SubmittedUserInput[] = [];
	const goal = new GoalModeController({
		session,
		sessionManager: manager,
		modeGate: new ModeGate(),
		planModeActive: false,
		inputCallback: input => submissions.push(input),
		hasPendingSubmission: false,
		hasPendingImages: false,
		editorText: "",
		startPendingSubmission: input => ({ ...input, cancelled: false, started: true }),
		showStatus: message => statuses.push(message),
		showWarning: message => warnings.push(message),
		showError: message => errors.push(message),
		showHookConfirm: async (_title: string, message: string) => {
			confirmations++;
			confirmMessages.push(message);
			return confirm;
		},
		showHookSelector: async () => undefined,
		showHookEditor: async () => undefined,
		updateGoalModeStatus: () => {},
	});
	goal.setEnabledForCompatibility(true);
	session.subscribe(event => goal.handleSessionEvent(event));
	let editorText = "";
	const editor: {
		setText(text: string): void;
		getText(): string;
		addToHistory(text: string): void;
		onSubmit?: (text: string) => Promise<void>;
	} = {
		setText: text => {
			editorText = text;
		},
		getText: () => editorText,
		addToHistory: () => {},
	};
	const ctx = {
		editor,
		session,
		settings,
		sessionManager: manager,
		goalModeController: goal,
		ui: { requestRender: () => {} },
		isBashMode: false,
		isPythonMode: false,
		pendingImages: [],
		isBackgrounded: false,
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		skillCommands: new Map(),
		showError: (error: string) => errors.push(error),
		withLocalSubmission: async (_text: string, fn: () => unknown) => fn(),
		hasActiveBtw: () => false,
	} as unknown as InteractiveModeContext;
	const input = new InputController(ctx);
	input.setupEditorSubmitHandler();
	return {
		root,
		session,
		manager,
		registry,
		settings,
		goal,
		errors,
		warnings,
		submissions,
		confirmMessages: () => confirmMessages,
		statuses: () => statuses,
		started,
		nextStarted,
		requests: () => requests,
		aborts: () => aborts,
		abortKeys: () => abortKeys,
		confirmations: () => confirmations,
		stop: () =>
			confirmInteractiveGoalStop(
				() => session,
				async () => confirm,
			),
		setConfirm: (value: boolean | Promise<boolean>) => {
			confirm = value;
		},
		drop: async () => {
			editor.setText("/goal drop --force");
			await editor.onSubmit!("/goal drop --force");
		},
	};
}

describe("human-authoritative Ultragoal stop", () => {
	for (const source of ["provenance", "plan", "request"] as const) {
		test(`refuses cwd rescope with unfinished Ultragoal ${source}`, async () => {
			const h = await harness(
				"steer",
				source === "plan",
				true,
				source === "provenance" ? undefined : { goal: "none" },
			);
			const cwd = h.manager.getCwd();
			const sessionId = h.manager.getSessionId();
			const target = path.join(cwd, "subdir");
			await fs.mkdir(target);
			if (source === "request") await writePendingGoalModeRequest({ cwd, sessionId, objective: "Await plan" });
			await expect(h.manager.moveTo(target)).rejects.toThrow("unfinished Ultragoal");
			expect(h.manager.getCwd()).toBe(cwd);
			await h.stop();
			expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
			expect(fsSync.existsSync(humanCancellationPath(target, sessionId))).toBe(false);
		});
	}

	test("refuses cwd rescope while stopped-history state belongs to the previous workspace", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.stop();
		expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(true);
		const target = path.join(cwd, "subdir");
		await fs.mkdir(target);
		await expect(h.manager.moveTo(target)).rejects.toThrow("Refusing to rescope");
		expect(h.manager.getCwd()).toBe(cwd);
		expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(true);
		const user = { role: "user", content: "Resume the stopped inline tail", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user]);
		} finally {
			await reloaded.dispose();
		}
	});

	test("failed inline cancellation publication leaves the goal intact and does not abort", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(h.manager.getCwd(), h.manager.getSessionId(), saved.goal.id);
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] === marker) throw new Error("inline cancellation failed");
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toThrow("inline cancellation failed");
		} finally {
			spy.mockRestore();
		}
		expect(h.aborts()).toBe(0);
		expect(h.session.getGoalModeState()).toEqual(saved);
		expect(await h.session.isGoalRunCancelled()).toBe(false);
		await h.stop();
		expect(h.aborts()).toBe(1);
	});

	test("a crash after publication generation before the inline marker still holds the restored user goal", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.manager.getCwd();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			const result = await write(...args);
			if (path.basename(args[0]) === "publication-generation.json") {
				throw new Error("simulated process exit");
			}
			return result;
		});
		try {
			await expect(h.stop()).rejects.toThrow("simulated process exit");
		} finally {
			spy.mockRestore();
		}
		expect(fsSync.existsSync(marker)).toBe(true);
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(restarted.getGoalModeState()).toMatchObject({ enabled: false, goal: saved.goal });
			expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
			await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
			await expect(restarted.goalRuntime.createGoal({ objective: "Start fresh" })).rejects.toThrow(
				"already has a goal",
			);
		} finally {
			await restarted.dispose();
			h.session.setGoalModeState(undefined);
		}
	});

	test("failed inline generation publication fences a stale first-plan writer until retry", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.manager.getCwd();
		const sessionId = h.manager.getSessionId();
		const input = { cwd, sessionId, brief: "Publish a plan after an interrupted inline stop" };
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (path.basename(args[0]) === "publication-generation.json") {
				throw new Error("generation write failed");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toThrow("generation write failed");
		} finally {
			spy.mockRestore();
		}
		const marker = inlineGoalCancellationPath(cwd, sessionId, h.session.getGoalModeState()!.goal.id);
		expect(await Bun.file(marker).json()).toMatchObject({ held: true, publicationPending: true });
		await expect(createUltragoalPlan(input)).rejects.toThrow("held");
		expect(await readUltragoalPlan(cwd, sessionId)).toBeNull();
		await h.stop();
		expect(h.errors).toEqual([]);
		expect(await Bun.file(marker).json()).toMatchObject({ held: true });
		const plan = await createUltragoalPlan(input);
		expect(plan.goals).toHaveLength(1);
	});

	test("a later distinct-goal stop retires an interrupted inline stop's pending marker", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const firstGoal = h.session.getGoalModeState()!.goal;
		const firstMarker = inlineGoalCancellationPath(cwd, sessionId, firstGoal.id);
		const input = { cwd, sessionId, brief: "Publish a plan after an interrupted and a distinct-goal stop" };
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (path.basename(args[0]) === "publication-generation.json") {
				throw new Error("generation write failed");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toThrow("generation write failed");
		} finally {
			spy.mockRestore();
		}
		expect(await Bun.file(firstMarker).json()).toMatchObject({ held: true, publicationPending: true });
		await expect(createUltragoalPlan(input)).rejects.toThrow("held");
		await h.session.goalRuntime.dropGoal();
		const secondGoal = (await h.session.goalRuntime.createGoal({ objective: "Second ordinary goal" })).goal;
		expect(secondGoal.id).not.toBe(firstGoal.id);
		await h.stop();
		expect(h.errors).toEqual([]);
		expect((await Bun.file(firstMarker).json()).publicationPending).toBeUndefined();
		expect(await Bun.file(firstMarker).json()).toMatchObject({ held: true });
		expect(await hasPendingInlineGoalCancellation(cwd, sessionId)).toBe(false);
		const plan = await createUltragoalPlan(input);
		expect(plan.goals.length).toBeGreaterThan(0);
	});

	test("failed inline marker cleanup rejects the stop and retry restores same-session admission", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.manager.getCwd();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const input = { cwd, sessionId, brief: "Admit after a retried inline cleanup" };
		const write = stateWriter.writeJsonAtomic;
		let markerWrites = 0;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] === marker) {
				markerWrites++;
				if (markerWrites === 2) throw new Error("inline marker cleanup failed");
			}
			return write(...args);
		});
		try {
			// The publication commit dispatches the owned abort first, so the secondary
			// marker cleanup failure is reported as a cleanup failure, not as a
			// cancellation that never started.
			await expect(h.stop()).rejects.toThrow("cleanup failed");
		} finally {
			spy.mockRestore();
		}
		expect(h.aborts()).toBe(1);
		expect(await Bun.file(marker).json()).toMatchObject({ held: true, publicationPending: true });
		await expect(createUltragoalPlan(input)).rejects.toThrow("held");
		await h.stop();
		expect(await Bun.file(marker).json()).toMatchObject({ held: true });
		const plan = await createUltragoalPlan(input);
		expect(plan.goals).toHaveLength(1);
	});

	test("an inline marker alone cannot authorize model creation over an active goal", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const saved = h.session.getGoalModeState()!;
		await Bun.write(inlineGoalCancellationPath(h.manager.getCwd(), h.manager.getSessionId(), saved.goal.id), "{}");
		const tool = new GoalTool({
			cwd: h.root.path(),
			getGoalRuntime: () => h.session.goalRuntime,
			getGoalModeState: () => h.session.getGoalModeState(),
			getSessionId: () => h.manager.getSessionId(),
		} as ToolSession);
		await expect(tool.execute("create", { op: "create", objective: "Start fresh" })).rejects.toThrow(
			"already has a goal",
		);
		expect(h.session.getGoalModeState()).toEqual(saved);
	});

	test("inline stop fences the saved goal before abort and prevents replacing a stale snapshot", async () => {
		const h = await harness("steer", false, false, { goal: "user" });
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(h.manager.getCwd(), h.manager.getSessionId(), saved.goal.id);
		let fencedAtAbort = false;
		registerHumanGoalStopAbortHost(h.session, async () => {
			fencedAtAbort = fsSync.existsSync(marker);
			return { turn: "no_active_turn" };
		});
		await h.stop();
		expect(fencedAtAbort).toBe(true);
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await restarted.setGoalModeState(saved);
			expect(restarted.getGoalModeState()?.enabled).toBe(false);
			expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
			await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
			await expect(restarted.goalRuntime.createGoal({ objective: "Start fresh" })).rejects.toThrow(
				"already has a goal",
			);
			expect(restarted.getGoalModeState()?.goal).toEqual(saved.goal);
		} finally {
			await restarted.dispose();
		}
	});

	test("human stop rejects a goal replacement admitted before the stop instead of leaving the newer goal active", async () => {
		const h = await harness("steer", false, true, { goal: "user", goalUpdateGate: true });
		const originalStats = h.session.getSessionStats();
		vi.spyOn(h.session, "getSessionStats").mockReturnValue({
			...originalStats,
			tokens: { ...originalStats.tokens, input: originalStats.tokens.input + 50 },
		});
		// Seed a turn baseline so the replacement's usage flush yields a goal_updated
		// emission after activation admission has already passed.
		h.session.goalRuntime.onTurnStart("replacement-turn", {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		});
		const goalUpdateGate = getGoalUpdateGate();
		goalUpdateGate.entered = Promise.withResolvers<void>();
		goalUpdateGate.release = Promise.withResolvers<void>();
		goalUpdateGate.armed = true;

		const stopWriteEntered = Promise.withResolvers<void>();
		const stopWriteRelease = Promise.withResolvers<void>();
		let stopWriteGated = false;
		const write = stateWriter.writeJsonAtomic;
		vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (!stopWriteGated && path.basename(String(args[0])) === "stopped-history.json") {
				stopWriteGated = true;
				stopWriteEntered.resolve();
				await stopWriteRelease.promise;
			}
			return write(...args);
		});

		const replacing = h.session.goalRuntime.replaceGoal({ objective: "Replacement goal" });
		await goalUpdateGate.entered.promise;
		const stopping = h.stop();
		await stopWriteEntered.promise;
		goalUpdateGate.release.resolve();

		await expect(replacing).rejects.toThrow("Goal replacement ownership changed");
		stopWriteRelease.resolve();
		await stopping;
		expect(stopWriteGated).toBe(true);
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
	});

	test("force drop still aborts the captured turn when an ordinary goal drop lands during fence publication", async () => {
		const h = await harness();
		const cwd = h.manager.getCwd();
		const sessionId = h.manager.getSessionId();
		const prompt = h.session.prompt("Execute while an ordinary goal drop lands");
		await h.started.promise;

		const publicationEntered = Promise.withResolvers<void>();
		const publicationRelease = Promise.withResolvers<void>();
		let publicationGated = false;
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (!publicationGated && String(args[0]) === humanCancellationPath(cwd, sessionId)) {
				publicationGated = true;
				publicationEntered.resolve();
				await publicationRelease.promise;
			}
			return write(...args);
		});

		const stopping = h.stop();
		try {
			await publicationEntered.promise;
			// An SDK caller performs an ordinary goal drop after the stop was confirmed
			// but before its shared fence publication commits. The goal disappears
			// without interrupting the foreground turn; the committed stop must still
			// terminate the originally captured turn.
			await h.session.goalRuntime.dropGoal();
			expect(h.session.getGoalModeState()).toBeUndefined();
			publicationRelease.resolve();
			const result = await stopping;
			expect(publicationGated).toBe(true);
			expect(result).toMatchObject({ cancelled: true, execution: { turn: "stopped", ownedWork: "stopped" } });
			expect(h.aborts()).toBe(1);
			await prompt;
			expect(h.session.isStreaming).toBe(false);
			expect(h.session.activePromptHandle).toBeUndefined();
			expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
		} finally {
			publicationRelease.resolve();
			spy.mockRestore();
		}
	});

	for (const unfinished of ["plan", "request"] as const) {
		test(`durable stop fences the saved user goal after interruption with an unfinished Ultragoal ${unfinished}`, async () => {
			const h = await harness("steer", unfinished === "plan", true, { goal: "user" });
			const cwd = h.manager.getCwd();
			const sessionId = h.manager.getSessionId();
			if (unfinished === "request") {
				await writePendingGoalModeRequest({ cwd, sessionId, objective: "Await plan publication" });
			}
			const saved = h.session.getGoalModeState()!;
			const marker = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
			let fencedAtAbort = false;
			registerHumanGoalStopAbortHost(h.session, async () => {
				// Abort dispatches at the shared run-fence commit; the goal-scoped
				// markers are secondary cleanup after terminal abort is on its way.
				fencedAtAbort = fsSync.existsSync(humanCancellationPath(cwd, sessionId));
				return { turn: "no_active_turn" };
			});
			// Simulate a process stop after hold publication but before dropGoal persists mode:none.
			vi.spyOn(h.session.goalRuntime, "dropGoal").mockRejectedValueOnce(new Error("simulated interruption"));
			await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
			expect(fencedAtAbort).toBe(true);
			expect(fsSync.existsSync(humanCancellationPath(cwd, sessionId))).toBe(true);
			expect(fsSync.existsSync(marker)).toBe(true);

			const restarted = new AgentSession({
				agent: new Agent({ initialState: { tools: [], messages: [] } }),
				sessionManager: h.manager,
				settings: h.settings,
				modelRegistry: h.registry,
			});
			try {
				await Bun.sleep(50);
				expect(restarted.getGoalModeState()).toMatchObject({ enabled: false, goal: saved.goal });
				expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
				await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
				await expect(restarted.goalRuntime.createGoal({ objective: "Start fresh" })).rejects.toThrow(
					"already has a goal",
				);
			} finally {
				await restarted.dispose();
				// The interrupted process never persisted mode:none; clear its stale live state before cleanup.
				h.session.setGoalModeState(undefined);
			}
		});
	}

	test("force dropping an ordinary goal leaves an unrelated completed plan unchanged", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const cwd = h.manager.getCwd();
		const sessionId = h.manager.getSessionId();
		const { paths } = await getUltragoalStatus(cwd, sessionId);
		const plan = await readUltragoalPlan(cwd, sessionId);
		for (const goal of plan!.goals) goal.status = "complete";
		const completed = JSON.stringify(plan);
		await Bun.write(paths.goalsPath, completed);
		const ledger = await Bun.file(paths.ledgerPath).text();
		await h.stop();
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("complete");
		expect(await Bun.file(paths.goalsPath).text()).toBe(completed);
		expect(await Bun.file(paths.ledgerPath).text()).toBe(ledger);
		expect(fsSync.existsSync(humanCancellationPath(cwd, sessionId))).toBe(false);
		await h.session.goalRuntime.createGoal({ objective: "Start fresh" });
	});

	for (const scope of ["cwd", "session", "run"] as const) {
		test(`rejects delayed confirmation after a ${scope} change`, async () => {
			const h = await harness();
			expect("forceDropGoal" in h.session).toBe(false);
			const approval = Promise.withResolvers<boolean>();
			h.setConfirm(approval.promise);
			const pending = h.goal.handleCommand("drop --force");
			expect(h.confirmations()).toBe(1);
			const sessionId = h.manager.getSessionId();
			const cwd = h.manager.getCwd();
			const other = path.join(cwd, "other");
			if (scope === "cwd") vi.spyOn(h.manager, "getCwd").mockReturnValue(other);
			if (scope === "session") vi.spyOn(h.manager, "getSessionId").mockReturnValue(crypto.randomUUID());
			if (scope === "run") {
				const state = h.session.getGoalModeState()!;
				h.session.setGoalModeState({
					...state,
					goal: {
						...state.goal,
						provenance: { source: "ultragoal", runId: crypto.randomUUID(), goalId: "aggregate" },
					},
				});
			}
			approval.resolve(true);
			await pending;
			expect(h.errors.join(" ")).toContain("scope changed");
			expect(h.aborts()).toBe(0);
			for (const dir of [cwd, other]) {
				expect(await Bun.file(humanCancellationPath(dir, sessionId)).exists()).toBe(false);
			}
		});
	}

	test("selection-fence release cannot revive queued delivery after an idle stop", async () => {
		const h = await harness();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(h.registry, "getApiKey").mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			return "test-key";
		});
		const deliver = vi.spyOn(h.session.agent, "continueQueuedMessages").mockResolvedValue(undefined);
		const selection = h.session.setDefaultModelSelection(h.session.model!, undefined);
		await entered.promise;
		try {
			await h.session.sendCustomMessage(
				{ customType: "test", content: "queued", display: false },
				{ deliverAs: "steer" },
			);
			expect(h.session.agent.hasQueuedMessages()).toBe(true);
			await h.stop();
			expect(h.aborts()).toBe(1);
		} finally {
			release.resolve();
			await selection;
		}
		await h.session.waitForIdle();
		expect(deliver).not.toHaveBeenCalled();
		expect(h.requests()).toBe(0);
	});

	test("provider override never owns the logical run cancellation", async () => {
		const providerSessionId = crypto.randomUUID();
		const h = await harness("steer", true, true, { providerSessionId });
		const sessionId = h.manager.getSessionId();
		expect(h.session.sessionId).toBe(providerSessionId);
		await h.drop();
		expect(h.errors).toEqual([]);
		expect((await getUltragoalStatus(h.root.path(), sessionId)).status).toBe("held");
		expect(await readUltragoalPlan(h.root.path(), providerSessionId)).toBeNull();
	});

	test("a failed pending-only hold preserves the logical request for a durable retry", async () => {
		const h = await harness("steer", false, true, { goal: "none", providerSessionId: crypto.randomUUID() });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const requestPath = path.join(sessionStateDir(cwd, sessionId), "goal-mode-request.json");
		await writePendingGoalModeRequest({ cwd, sessionId, objective: "Await plan publication" });
		const original = await Bun.file(requestPath).text();
		const hold = humanCancellationPath(cwd, sessionId);
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] === hold) throw new Error("hold write failed");
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toThrow("hold write failed");
		} finally {
			spy.mockRestore();
		}
		expect(h.aborts()).toBe(0);
		expect(await Bun.file(hold).exists()).toBe(false);
		expect(await Bun.file(requestPath).text()).toBe(original);
		await h.stop();
		expect(h.aborts()).toBe(1);
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
		expect(await Bun.file(requestPath).exists()).toBe(false);
	});

	test("an unconsumed logical request fences late publication without an inline goal", async () => {
		const h = await harness("steer", false, true, { goal: "none", providerSessionId: crypto.randomUUID() });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await writePendingGoalModeRequest({ cwd, sessionId, objective: "Await plan publication" });
		await h.drop();
		expect(h.errors).toEqual([]);
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
	});

	test("an independent first publisher cannot cross an inline stop", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const input = { cwd, sessionId, brief: "Publish the first independent durable goal" };
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (path.basename(args[0]) === "publication-generation.json") {
				entered.resolve();
				await release.promise;
			}
			return write(...args);
		});
		try {
			const stopping = h.stop();
			await entered.promise;
			const stale = createUltragoalPlan(input).then(
				() => null,
				(error: unknown) => error,
			);
			release.resolve();
			await stopping;
			expect(await stale).toMatchObject({
				message: expect.stringContaining("stopped before Ultragoal publication"),
			});
		} finally {
			release.resolve();
			spy.mockRestore();
		}
		expect(await readUltragoalPlan(cwd, sessionId)).toBeNull();
		expect(await h.session.isGoalRunCancelled()).toBe(false);
		await createUltragoalPlan(input);
		expect(await readUltragoalPlan(cwd, sessionId)).not.toBeNull();
	});

	for (const damaged of ["{", "null", "{}", undefined]) {
		test(`pending request (${damaged ?? "directory"}) alone fences the run and survives cleanup retries`, async () => {
			const h = await harness("steer", false, true, { goal: "none" });
			const cwd = h.root.path();
			const sessionId = h.manager.getSessionId();
			const request = path.join(sessionStateDir(cwd, sessionId), "goal-mode-request.json");
			if (damaged === undefined) await fs.mkdir(request, { recursive: true });
			else await Bun.write(request, damaged);
			await expect(h.stop()).rejects.toThrow("cleanup failed");
			expect(await Bun.file(humanCancellationPath(cwd, sessionId)).json()).toMatchObject({
				held: true,
				scope: "run",
			});
			expect(await h.session.isGoalRunCancelled()).toBe(true);
			expect(await consumePendingGoalModeRequest(cwd, sessionId)).toBeNull();
			await expect(h.stop()).rejects.toThrow("cleanup failed");
			expect(h.aborts()).toBe(1);
			if (damaged === undefined) await fs.rmdir(request);
			else expect(await Bun.file(request).text()).toBe(damaged);
		});
	}

	test("malformed plan without provenance is held and preserved before cleanup fails", async () => {
		const h = await harness("steer", false, true, { goal: "none" });
		const hold = humanCancellationPath(h.root.path(), h.manager.getSessionId());
		const goals = path.join(path.dirname(hold), "goals.json");
		await Bun.write(goals, "{");
		await expect(h.stop()).rejects.toThrow("cleanup failed");
		expect(h.aborts()).toBe(1);
		expect(await Bun.file(hold).json()).toMatchObject({ held: true, scope: "run" });
		expect(await Bun.file(goals).text()).toBe("{");
	});

	test("fork pauses an inherited Ultragoal to its parent run and stops it locally", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const parentId = h.manager.getSessionId();
		const inheritedGoalId = h.session.getGoalModeState()!.goal.id;
		await h.manager.ensureOnDisk();
		expect(await h.session.fork()).toBe(true);
		const forkId = h.manager.getSessionId();
		expect(forkId).not.toBe(parentId);
		expect(h.session.getGoalModeState()).toMatchObject({
			enabled: false,
			goal: { id: inheritedGoalId, status: "paused" },
		});
		await h.drop();
		expect(h.errors).toEqual([]);
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(fsSync.existsSync(humanCancellationPath(cwd, parentId))).toBe(false);
		expect((await readUltragoalPlan(cwd, parentId))?.stopHeld).toBeUndefined();
		expect(fsSync.existsSync(inlineGoalCancellationPath(cwd, forkId, inheritedGoalId))).toBe(true);
		const prompt = h.confirmMessages().join("\n");
		expect(prompt).toContain("fork-local");
		expect(prompt).toContain("parent Ultragoal run remains active");
		expect(h.warnings.join("\n")).toContain("Goal dropped locally");
		expect(h.warnings.join("\n")).toContain("parent Ultragoal run remains active");
	});

	test("restoring an inherited Ultragoal in a forked session keeps it paused and stoppable", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const parentId = h.manager.getSessionId();
		const inheritedGoalId = h.session.getGoalModeState()!.goal.id;
		await h.manager.ensureOnDisk();
		const sourceFile = h.manager.getSessionFile();
		if (!sourceFile) throw new Error("Expected persisted session file");
		const forkedManager = await SessionManager.forkFrom(sourceFile, cwd, cwd);
		const forkId = forkedManager.getSessionId();
		expect(forkId).not.toBe(parentId);
		const reloaded = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: forkedManager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(reloaded.getGoalModeState()).toMatchObject({
				enabled: false,
				goal: { id: inheritedGoalId, status: "paused" },
			});
			await expect(
				confirmInteractiveGoalStop(
					() => reloaded,
					async () => true,
				),
			).resolves.toMatchObject({
				cancelled: true,
			});
			expect(reloaded.getGoalModeState()).toBeUndefined();
			expect(fsSync.existsSync(humanCancellationPath(cwd, parentId))).toBe(false);
			expect((await readUltragoalPlan(cwd, parentId))?.stopHeld).toBeUndefined();
			expect(fsSync.existsSync(inlineGoalCancellationPath(cwd, forkId, inheritedGoalId))).toBe(true);
		} finally {
			await reloaded.dispose();
		}
	});

	for (const goal of ["user", "none"] as const) {
		test(`force drop with ${goal} goal and no run permits another ordinary goal`, async () => {
			const h = await harness("steer", false, true, { goal });
			await h.drop();
			expect(h.errors).toEqual([]);
			expect(await h.session.isGoalRunCancelled()).toBe(false);
			expect(await readUltragoalPlan(h.root.path(), h.manager.getSessionId())).toBeNull();
			await h.session.goalRuntime.createGoal({ objective: "Start fresh" });
			expect(h.session.getGoalModeState()?.goal.objective).toBe("Start fresh");
		});
	}

	test("force drop while overflow recovery reads its snapshot prevents a synthetic prompt", async () => {
		const h = await harness();
		const prompt = vi.spyOn(h.session.agent, "prompt").mockResolvedValue();
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const check = h.session.isGoalRunCancelled.bind(h.session);
		let snapshots = 0;
		vi.spyOn(h.session, "isGoalRunCancelled").mockImplementation(async () => {
			// Overflow eligibility, continuation authorization, then recovery prompt construction.
			if (++snapshots === 3) {
				reading.resolve();
				await release.promise;
			}
			return check();
		});
		const message = {
			...createAssistantMessage(""),
			// Overflow recovery ignores errors from a previous model.
			provider: h.session.model!.provider,
			model: h.session.model!.id,
			stopReason: "error" as const,
			errorMessage: "prompt is too long: 1000001 tokens > 1000000 maximum",
		};
		h.manager.appendMessage(message);
		h.session.agent.emitExternalEvent({ type: "message_end", message });
		h.session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
		await reading.promise;
		try {
			await h.stop();
		} finally {
			release.resolve();
		}
		await h.session.waitForIdle();
		expect(prompt).not.toHaveBeenCalled();
	});

	test("force drop during goal-completion hold check prevents a stale synthetic continuation", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const goalId = h.session.getGoalModeState()!.goal.id;
		const inlineMarker = inlineGoalCancellationPath(cwd, sessionId, goalId);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const dropEntered = Promise.withResolvers<void>();
		const releaseDrop = Promise.withResolvers<void>();
		let armed = false;
		let barrierHit = false;
		const realLstat = fs.lstat;
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof realLstat>) => {
			if (String(args[0]) === inlineMarker && armed && !barrierHit) {
				barrierHit = true;
				entered.resolve();
				await release.promise;
				// The initial inline-marker read observed no stop before it was published.
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			}
			return realLstat(...args);
		}) as typeof fs.lstat);
		const dropGoal = h.session.goalRuntime.dropGoal.bind(h.session.goalRuntime);
		const dropSpy = vi.spyOn(h.session.goalRuntime, "dropGoal").mockImplementation(async (...args) => {
			dropEntered.resolve();
			await releaseDrop.promise;
			return dropGoal(...args);
		});
		const continueSpy = vi.spyOn(h.session.agent, "continue").mockResolvedValue();
		const continueQueuedSpy = vi.spyOn(h.session.agent, "continueQueuedMessages").mockResolvedValue();
		const promptSpy = vi.spyOn(h.session.agent, "prompt").mockResolvedValue();
		let stopping: Promise<unknown> | undefined;
		try {
			const message = createAssistantMessage("done");
			h.manager.appendMessage(message);
			h.session.agent.appendMessage(message);
			armed = true;
			h.session.agent.emitExternalEvent({ type: "message_end", message });
			h.session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
			await entered.promise;
			expect(barrierHit).toBe(true);
			stopping = h.stop();
			await dropEntered.promise;
			release.resolve();
			await Bun.sleep(20);
			releaseDrop.resolve();
			await stopping;
			await h.session.waitForIdle();
			expect(continueSpy).not.toHaveBeenCalled();
			expect(continueQueuedSpy).not.toHaveBeenCalled();
			expect(promptSpy).not.toHaveBeenCalled();
			const reminders = h.session.agent.state.messages.filter(
				entry =>
					entry.role === "developer" &&
					JSON.stringify(entry.content).includes("You stopped while a goal is still active"),
			);
			expect(reminders).toHaveLength(0);
		} finally {
			release.resolve();
			releaseDrop.resolve();
			if (stopping) await stopping.catch(() => {});
			lstatSpy.mockRestore();
			dropSpy.mockRestore();
			continueSpy.mockRestore();
			continueQueuedSpy.mockRestore();
			promptSpy.mockRestore();
		}
	});

	async function runOverflowRetryFinalPredicate(mode: "none" | "stop" | "abort"): Promise<void> {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const goalId = h.session.getGoalModeState()!.goal.id;
		const inlineMarker = inlineGoalCancellationPath(cwd, sessionId, goalId);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let armFinalPredicate = false;
		let inlineReadsAfterCompactionCheck = 0;
		let barrierHit = false;
		const realLstat = fs.lstat;
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof realLstat>) => {
			if (String(args[0]) === inlineMarker && armFinalPredicate && !barrierHit) {
				inlineReadsAfterCompactionCheck++;
				// The first read belongs to canContinue after the compaction check;
				// the second is the final shouldContinue predicate before continuation.
				if (inlineReadsAfterCompactionCheck === 2) {
					barrierHit = true;
					entered.resolve();
					await release.promise;
					// The predicate observed no marker before the stop committed.
					throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
				}
			}
			return realLstat(...args);
		}) as typeof fs.lstat);
		h.session.setResourceSampler(() => {
			armFinalPredicate = true;
			return { heapUsedBytes: 0, providerBytes: 0, messageCount: 0, imageBytes: 0 };
		});
		const continueSpy = vi.spyOn(h.session.agent, "continue").mockResolvedValue();
		const continueQueuedSpy = vi.spyOn(h.session.agent, "continueQueuedMessages").mockResolvedValue();
		const promptSpy = vi.spyOn(h.session.agent, "prompt").mockResolvedValue();
		let aborting: Promise<void> | undefined;
		try {
			try {
				const user = { role: "user" as const, content: "Resume after overflow", timestamp: Date.now() };
				h.manager.appendMessage(user);
				h.session.agent.appendMessage(user);
				const overflow = {
					...createAssistantMessage(""),
					provider: h.session.model!.provider,
					model: h.session.model!.id,
					stopReason: "error" as const,
					errorMessage: "prompt is too long: 1000001 tokens > 1000000 maximum",
				};
				h.manager.appendMessage(overflow);
				h.session.agent.appendMessage(overflow);
				h.session.agent.emitExternalEvent({ type: "message_end", message: overflow });
				h.session.agent.emitExternalEvent({ type: "agent_end", messages: [overflow] });
				await entered.promise;
				expect(barrierHit).toBe(true);
				if (mode === "stop") {
					expect(h.session.activePromptHandle).toBeUndefined();
					const stopped = await h.stop();
					expect(stopped).toMatchObject({ cancelled: true, execution: { turn: "no_active_turn" } });
					expect(fsSync.existsSync(inlineMarker)).toBe(true);
					expect(fsSync.existsSync(humanCancellationPath(cwd, sessionId))).toBe(false);
				} else if (mode === "abort") {
					expect(h.session.activePromptHandle).toBeUndefined();
					aborting = h.session.abort();
					expect(fsSync.existsSync(inlineMarker)).toBe(false);
					expect(fsSync.existsSync(humanCancellationPath(cwd, sessionId))).toBe(false);
				}
			} finally {
				release.resolve();
				if (aborting) await aborting;
				await h.session.waitForIdle();
			}
			if (mode !== "none") {
				expect(continueSpy).not.toHaveBeenCalled();
				expect(continueQueuedSpy).not.toHaveBeenCalled();
				expect(promptSpy).not.toHaveBeenCalled();
				expect(h.requests()).toBe(0);
			} else {
				expect(continueSpy).toHaveBeenCalledTimes(1);
				expect(continueQueuedSpy).not.toHaveBeenCalled();
				expect(promptSpy).not.toHaveBeenCalled();
				expect(h.requests()).toBe(0);
			}
		} finally {
			lstatSpy.mockRestore();
			continueSpy.mockRestore();
			continueQueuedSpy.mockRestore();
			promptSpy.mockRestore();
		}
	}

	test("force drop during the final awaited overflow-retry predicate prevents continuation", async () => {
		await runOverflowRetryFinalPredicate("stop");
	});

	test("ordinary abort during the final awaited overflow-retry predicate prevents continuation", async () => {
		await runOverflowRetryFinalPredicate("abort");
	});

	test("overflow-retry continuation runs when the final awaited predicate completes without a stop", async () => {
		await runOverflowRetryFinalPredicate("none");
	});

	test("force drop during post-prompt compaction prevents queued continuation", async () => {
		const h = await harness("steer", true, true, { goal: "user", compactionGate: true });
		const gate = getCompactionGate();
		const compactionStarted = Promise.withResolvers<void>();
		const releaseCompaction = Promise.withResolvers<void>();
		const compactionEnded = Promise.withResolvers<void>();
		gate.onStarted = () => compactionStarted.resolve();
		gate.wait = releaseCompaction.promise;
		const continueSpy = vi.spyOn(h.session.agent, "continue").mockResolvedValue();
		const continueQueuedSpy = vi.spyOn(h.session.agent, "continueQueuedMessages").mockResolvedValue();
		const promptSpy = vi.spyOn(h.session.agent, "prompt").mockResolvedValue();
		h.session.subscribe(event => {
			if (event.type === "auto_compaction_end" && !event.aborted) compactionEnded.resolve();
		});
		for (const content of ["compaction history one", "compaction history two"]) {
			const user = { role: "user" as const, content, timestamp: Date.now() };
			h.manager.appendMessage(user);
			h.session.agent.appendMessage(user);
		}
		const assistantMsg = {
			...createAssistantMessage(""),
			provider: h.session.model!.provider,
			model: h.session.model!.id,
			stopReason: "stop" as const,
			usage: {
				input: 190000,
				output: 1000,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 191000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		h.session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		h.session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantMsg] });
		await compactionStarted.promise;
		h.session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "Queued follow-up" }],
			display: false,
			timestamp: Date.now(),
		});
		try {
			await h.stop();
		} finally {
			releaseCompaction.resolve();
		}
		await compactionEnded.promise;
		await Bun.sleep(200);
		await h.session.waitForIdle();
		expect(continueSpy).not.toHaveBeenCalled();
		expect(continueQueuedSpy).not.toHaveBeenCalled();
		expect(promptSpy).not.toHaveBeenCalled();
		expect(h.requests()).toBe(0);
	});

	test("force drop before the first plan publication fences a late create", async () => {
		const h = await harness("steer", false);
		await h.drop();
		expect(h.errors).toEqual([]);
		const status = await getUltragoalStatus(h.root.path(), h.manager.getSessionId());
		expect(status.status).toBe("held");
		expect(status.goals).toEqual([]);
		await expect(
			createUltragoalPlan({ cwd: h.root.path(), sessionId: h.manager.getSessionId(), brief: "Late plan creation" }),
		).rejects.toThrow("held");
	});
	for (const mode of ["steer", "queue"] as const)
		test(`streaming force drop is local and aborts in ${mode} mode`, async () => {
			const h = await harness(mode);
			const prompt = h.session.prompt("Execute the durable plan");
			await h.started.promise;
			expect(h.session.isStreaming).toBe(true);
			await h.drop();
			expect(h.errors).toEqual([]);
			expect(h.confirmations()).toBe(1);
			expect(h.aborts()).toBe(1);
			await prompt;
			expect(h.session.isStreaming).toBe(false);
			expect(h.session.getGoalModeState()).toBeUndefined();
			expect(h.requests()).toBe(1);
			expect(h.submissions).toEqual([]);
		});

	test("force drop falls back to local abort when hosted abort reports no_store", async () => {
		const h = await harness();
		const prompt = h.session.prompt("Execute the durable plan");
		await h.started.promise;
		registerHumanGoalStopAbortHost(h.session, async () => ({
			ok: true,
			selection: "owned",
			turn: "no_store",
			terminal: "terminal_no_effect",
		}));
		await h.drop();
		expect(h.errors).toEqual([]);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.activePromptHandle).toBeUndefined();
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect((await getUltragoalStatus(h.root.path(), h.manager.getSessionId())).status).toBe("held");
	});

	test("a pending or failed hold write fences continuation without publishing a clear", async () => {
		const h = await harness();
		const hold = humanCancellationPath(h.root.path(), h.manager.getSessionId());
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const write = stateWriter.writeJsonAtomic;
		vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] !== hold) return write(...args);
			entered.resolve();
			await release.promise;
			throw new Error("hold write failed");
		});
		let clears = 0;
		h.session.subscribe(event => {
			if (event.type === "goal_updated" && event.goal === null) clears++;
		});
		const stop = h.stop();
		try {
			await entered.promise;
			expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
			expect(await h.session.isGoalRunCancelled({ confirmedOnly: true })).toBe(false);
			expect(h.session.getGoalModeState()?.goal.status).toBe("active");
			expect(clears).toBe(0);
		} finally {
			release.resolve();
			await expect(stop).rejects.toThrow("hold write failed");
		}
		expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeDefined();
		expect(clears).toBe(0);
		expect(h.aborts()).toBe(0);
	});

	test("publication dispatches abort and clears the goal while audit is blocked", async () => {
		const h = await harness();
		const hold = humanCancellationPath(h.root.path(), h.manager.getSessionId());
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const audit = stateWriter.appendAuditEntry;
		let abortsAtAudit = 0;
		vi.spyOn(stateWriter, "appendAuditEntry").mockImplementation(async (...args) => {
			if (Array.isArray(args[2]?.paths) && args[2].paths.includes(hold)) {
				abortsAtAudit = h.aborts();
				entered.resolve();
				await release.promise;
			}
			return audit(...args);
		});
		let clears = 0;
		h.session.subscribe(event => {
			if (event.type === "goal_updated" && event.goal === null) clears++;
		});
		const stop = h.stop();
		try {
			await entered.promise;
			expect(abortsAtAudit).toBe(1);
			expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: expect.any(String) });
			expect(h.session.getGoalModeState()).toBeUndefined();
			expect(clears).toBe(1);
		} finally {
			release.resolve();
			await stop;
		}
		expect(h.aborts()).toBe(1);
	});

	for (const target of ["audit", "ledger"] as const) {
		test(`${target} failure after hold publication aborts once and retries missing accounting`, async () => {
			const h = await harness();
			const cwd = h.root.path();
			const sessionId = h.manager.getSessionId();
			const { paths } = await getUltragoalStatus(cwd, sessionId);
			const file = target === "audit" ? auditPath(cwd, sessionId) : paths.ledgerPath;
			const prompt = h.session.prompt("Execute the durable plan");
			await h.started.promise;
			await fs.rename(file, `${file}.saved`);
			await fs.mkdir(file);
			await expect(h.stop()).rejects.toMatchObject({
				cancelled: true,
				execution: { turn: "stopped", ownedWork: "stopped" },
			});
			expect(h.aborts()).toBe(1);
			await prompt;
			expect((await readUltragoalPlan(cwd, sessionId))?.stopHeld).toBe(true);
			await fs.rmdir(file);
			await fs.rename(`${file}.saved`, file);
			const rows = async () =>
				(await readUltragoalLedger(cwd, sessionId)).filter(row => row.event === "human_cancelled");
			expect(await rows()).toEqual([]);
			await h.stop();
			const recorded = await rows();
			expect(recorded).toMatchObject([{ source: "human", cancelledAt: expect.any(String) }]);
			await h.stop();
			expect(await rows()).toEqual(recorded);
			expect(h.aborts()).toBe(1);
		});
	}

	test("future mode state reports cleanup failure without preventing live abort", async () => {
		const h = await harness();
		const prompt = h.session.prompt("Execute the durable plan");
		await h.started.promise;
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const statePath = modeStatePath(cwd, sessionId, "ultragoal");
		const future = JSON.stringify({ version: 999, active: true, current_phase: "active" });
		await Bun.write(statePath, future);
		const stop = h.stop();
		await expect(stop).rejects.toThrow("cleanup failed");
		await expect(stop).rejects.toMatchObject({
			cancelled: true,
			execution: { turn: "stopped", ownedWork: "stopped" },
		});
		expect((await readUltragoalPlan(cwd, sessionId))?.stopHeld).toBe(true);
		expect(h.aborts()).toBe(1);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(await Bun.file(statePath).text()).toBe(future);

		await Bun.file(statePath).delete();
		const unrelated = h.session.prompt("Explain an unrelated topic");
		await h.nextStarted.promise;
		try {
			await expect(h.stop()).resolves.toMatchObject({
				cancelled: true,
				execution: { turn: "stopped", ownedWork: "stopped" },
			});
			expect(await Bun.file(statePath).json()).toMatchObject({ active: false, current_phase: "cancelled" });
			expect(h.aborts()).toBe(2);
			await unrelated;
			expect(h.session.isStreaming).toBe(false);
		} finally {
			await h.session.abort();
			await unrelated;
		}
	});

	test("an uncertain force-drop fences a same-session turn until owned work settles", async () => {
		const h = await harness();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const key: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "fence-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "fence-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "ultragoal",
			goalRunId: sessionId,
		};
		// Live owned work the registered abort cannot prove stopped.
		registerOwnedRegistration(key, { isJobTerminal: () => false });
		registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "uncertain", ownedWork: "uncertain" }));
		try {
			await h.drop();
			// The documented boundary is a new session: a turn that would overlap the
			// unsettled owned work is refused. The fence clears once the work settles
			// (endpoint settlement is covered by the terminal-abort registry test).
			await expect(h.session.prompt("Continue in the same session")).rejects.toMatchObject({
				code: "owned_work_unsettled",
			});
			expect(h.session.isStreaming).toBe(false);
		} finally {
			unregisterOwnedRegistration(key);
		}
	});

	test("idle background delivery cannot start a turn beside unsettled force-drop owned work", async () => {
		const h = await harness();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const key: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "idle-owned-fence-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "idle-owned-fence-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "ultragoal",
			goalRunId: sessionId,
		};
		registerOwnedRegistration(key, { isJobTerminal: () => false });
		registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "uncertain", ownedWork: "uncertain" }));
		const unregisterKind = h.session.yieldQueue.register("test-idle-owned-fence", {
			isStale: () => false,
			groupKey: () => "idle-owned-fence",
			build: () => ({
				role: "custom",
				customType: "test-idle-owned-fence",
				content: "idle background result",
				display: false,
				timestamp: Date.now(),
			}),
		});
		const promptSpy = vi.spyOn(h.session.agent, "prompt").mockRejectedValue(new Error("idle prompt reached"));
		try {
			await h.drop();
			h.session.yieldQueue.enqueue("test-idle-owned-fence", {});
			await h.session.yieldQueue.flush("idle");
			expect(promptSpy).not.toHaveBeenCalled();
		} finally {
			promptSpy.mockRestore();
			unregisterKind();
			unregisterOwnedRegistration(key);
		}
	});

	test("idle delivery rechecks the stop fence after model-binding revalidation", async () => {
		const h = await harness();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const key: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "idle-revalidation-fence-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "idle-revalidation-fence-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "ultragoal",
			goalRunId: sessionId,
		};
		registerOwnedRegistration(key, { isJobTerminal: () => false });
		registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "uncertain", ownedWork: "uncertain" }));
		const revalidationEntered = Promise.withResolvers<void>();
		const revalidationRelease = Promise.withResolvers<void>();
		let pendingArmed = true;
		const pendingSpy = vi.spyOn(h.registry, "pendingSavedModelCommit").mockImplementation(() => {
			if (!pendingArmed) return undefined;
			pendingArmed = false;
			revalidationEntered.resolve();
			return revalidationRelease.promise;
		});
		const notices: string[] = [];
		h.session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		const unregisterKind = h.session.yieldQueue.register("test-idle-revalidation-fence", {
			isStale: () => false,
			groupKey: () => "idle-revalidation-fence",
			build: () => ({
				role: "custom",
				customType: "test-idle-revalidation-fence",
				content: "idle background result",
				display: false,
				timestamp: Date.now(),
			}),
		});
		const awaitedSpy = vi.spyOn(h.session.yieldQueue, "isBuiltFromAwaitedResult").mockReturnValue(true);
		const promptSpy = vi.spyOn(h.session.agent, "prompt").mockRejectedValue(new Error("idle prompt reached"));
		try {
			h.session.yieldQueue.enqueue("test-idle-revalidation-fence", {});
			const flush = h.session.yieldQueue.flush("idle");
			await revalidationEntered.promise;
			await h.drop();
			revalidationRelease.resolve();
			await flush;
			expect(promptSpy).not.toHaveBeenCalled();
			expect(notices.some(message => message.includes("A background result was not delivered"))).toBe(true);
		} finally {
			revalidationRelease.resolve();
			pendingSpy.mockRestore();
			promptSpy.mockRestore();
			awaitedSpy.mockRestore();
			unregisterKind();
			unregisterOwnedRegistration(key);
		}
	});

	test("a later stopped goal preserves unsettled owned work from an earlier force-drop", async () => {
		const h = await harness();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const key: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "earlier-stopped-goal-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "earlier-stopped-goal-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "ultragoal",
			goalRunId: sessionId,
		};
		registerOwnedRegistration(key, { isJobTerminal: () => false });
		registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "uncertain", ownedWork: "uncertain" }));
		try {
			await h.drop();
			expect(h.errors).toEqual([]);
			await h.session.goalRuntime.createGoal({ objective: "Second goal", provenance: { source: "user" } });
			const secondGoal = h.session.getGoalModeState()?.goal;
			expect(secondGoal?.id).toBeDefined();
			expect(secondGoal?.id).not.toBe(savedGoal.id);
			registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "no_active_turn", ownedWork: "stopped" }));
			await h.drop();
			expect(h.errors).toEqual([]);
			const promptSpy = vi.spyOn(h.session.agent, "prompt").mockRejectedValue(new Error("prompt reached"));
			await expect(h.session.prompt("Continue after the second stop")).rejects.toMatchObject({
				code: "owned_work_unsettled",
			});
			expect(promptSpy).not.toHaveBeenCalled();
		} finally {
			unregisterOwnedRegistration(key);
		}
	});

	test("inline force drop writes a stopped-history fence that blocks restart continuation", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const prompt = h.session.prompt("Run an active inline goal turn");
		await h.started.promise;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		registerHumanGoalStopAbortHost(h.session, async () => {
			entered.resolve();
			await release.promise;
			return { turn: "uncertain", ownedWork: "uncertain" };
		});
		const stopping = h.stop();
		let reloaded: AgentSession | undefined;
		try {
			await entered.promise;
			for (let attempt = 0; attempt < 200 && h.session.getGoalModeState() !== undefined; attempt++) {
				await Bun.sleep(5);
			}
			expect(h.session.getGoalModeState()).toBeUndefined();
			expect(fsSync.existsSync(stoppedHistoryFencePath(cwd, sessionId))).toBe(true);
			expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(true);

			const user = { role: "user", content: "Resume the stopped inline tail", timestamp: Date.now() } as const;
			const agent = new Agent({ initialState: { tools: [], messages: [user] } });
			reloaded = new AgentSession({
				agent,
				sessionManager: h.manager,
				settings: h.settings,
				modelRegistry: h.registry,
			});
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user]);
		} finally {
			release.resolve();
			await stopping;
			await prompt;
			await reloaded?.dispose();
		}
	});

	test("new persisted work clears the inline stopped-history fence", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		const prompt = h.session.prompt("Run an active inline goal turn");
		await h.started.promise;
		await h.stop();
		await prompt;
		expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(true);

		const fresh = h.session.prompt("Start genuinely new work");
		try {
			await h.nextStarted.promise;
			for (let attempt = 0; attempt < 200 && (await stoppedHistoryFenceExists(cwd, sessionId)); attempt++) {
				await Bun.sleep(5);
			}
			expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
			expect(await inlineGoalCancellationEvidenceExists(cwd, sessionId, savedGoal.id)).toBe(true);
		} finally {
			await h.session.abort();
			await fresh;
		}
	});

	test("unauthenticated or unknown-key stopped-history fences cannot block continuation", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const path = stoppedHistoryFencePath(cwd, sessionId);
		await Bun.write(path, JSON.stringify({ state: "stopped" }));
		expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(false);
		await Bun.write(
			path,
			JSON.stringify({ state: "stopped", hostAuth: "a".repeat(64), hostAuthKeyId: "0".repeat(32) }),
		);
		expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(false);
	});

	test("a fresh durable stop overwrites resumed stopped-history state", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		const prompt = h.session.prompt("Fresh follow-up after durable cancellation");
		await h.started.promise;
		for (let attempt = 0; attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed"; attempt++) {
			await Bun.sleep(5);
		}
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		await h.stop();
		expect(h.errors).toEqual([]);
		await prompt;
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");

		const user = { role: "user", content: "Resume the second stopped tail", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
			expect(await reloaded.retry()).toBe(false);
		} finally {
			await reloaded.dispose();
		}
	});

	test("a stop committed while resumption publication awaits leaves the newer stopped marker", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		const historyPath = stoppedHistoryFencePath(cwd, sessionId);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let held = false;
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (!held && args[0] === historyPath && (args[1] as { state?: string })?.state === "resumed") {
				held = true;
				entered.resolve();
				await release.promise;
			}
			return write(...args);
		});
		const prompt = h.session.prompt("Fresh follow-up after durable cancellation");
		let secondStop: Promise<unknown> | undefined;
		try {
			await entered.promise;
			secondStop = h.stop();
			// A serialized stop waits on the resumption lock; an unserialized stop
			// commits its stopped marker while the older publication is held.
			await Promise.race([secondStop.then(() => {}), Bun.sleep(500)]);
			release.resolve();
			await secondStop;
			await prompt.catch(() => {});
			expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
			expect(await h.session.retry()).toBe(false);
		} finally {
			release.resolve();
			await secondStop?.catch(() => {});
			await h.session.abort();
			await prompt.catch(() => {});
			spy.mockRestore();
		}
	}, 15000);

	test("a newer durable stop invalidates a stale resumed-history marker after restart", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		const prompt = h.session.prompt("Fresh follow-up after durable cancellation");
		await h.started.promise;
		for (let attempt = 0; attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed"; attempt++) {
			await Bun.sleep(5);
		}
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");

		const write = stateWriter.writeJsonAtomic;
		let failed = false;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (!failed && path.basename(String(args[0])) === "stopped-history.json") {
				failed = true;
				throw new Error("simulated interruption before stopped-history rewrite");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
		} finally {
			spy.mockRestore();
		}
		expect(failed).toBe(true);
		await prompt.catch(() => {});
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);

		const user = { role: "user", content: "Resume the stopped tail", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const continueSpy = vi.spyOn(agent, "continue").mockResolvedValue();
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
			expect(continueSpy).not.toHaveBeenCalled();
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user]);
		} finally {
			await reloaded.dispose();
		}
	});

	test("committed-stop cleanup failure holds live continuation while stopped-history stays resumed", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		const prompt = h.session.prompt("Fresh follow-up after durable cancellation");
		await h.started.promise;
		for (let attempt = 0; attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed"; attempt++) {
			await Bun.sleep(5);
		}
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");

		const write = stateWriter.writeJsonAtomic;
		let failed = false;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (!failed && path.basename(String(args[0])) === "stopped-history.json") {
				failed = true;
				throw new Error("simulated interruption before stopped-history rewrite");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
		} finally {
			spy.mockRestore();
		}
		expect(failed).toBe(true);
		await prompt.catch(() => {});
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		const user = { role: "user", content: "Resume the stopped tail", timestamp: Date.now() } as const;
		h.session.agent.replaceMessages([user]);
		expect(await h.session.retry()).toBe(false);
		const continueSpy = vi.spyOn(h.session.agent, "continue").mockResolvedValue();
		await expect(h.session.continuePersistedHistory()).rejects.toThrow("held");
		expect(continueSpy).not.toHaveBeenCalled();
	});

	test("force-dropping an ordinary goal in a plan-less session leaves guardable stop-only evidence", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const prompt = h.session.prompt("Run an ordinary goal turn");
		await h.started.promise;
		await h.stop();
		await prompt.catch(() => {});
		expect(h.errors).toEqual([]);
		const ultragoalDir = path.dirname(stoppedHistoryFencePath(cwd, sessionId));
		expect(fsSync.existsSync(path.join(ultragoalDir, "goals.json"))).toBe(false);
		expect((await fs.readdir(ultragoalDir)).length).toBeGreaterThan(0);
		const ask = await isUltragoalAskBlocked(cwd, { sessionId });
		expect(ask.active).toBe(false);
		expect(ask.source).toBe("absent");
		await expect(
			assertUltragoalDropAllowed({
				cwd,
				sessionId,
				currentGoal: { objective: "Fresh ordinary goal", status: "active" },
			}),
		).resolves.toBeUndefined();
	});

	test("durable force drop allows restart continuation of genuinely new persisted work", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		const prompt = h.session.prompt("Fresh follow-up after durable cancellation");
		await h.started.promise;
		for (let attempt = 0; attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed"; attempt++) {
			await Bun.sleep(5);
		}
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		await h.session.abort();
		await prompt;

		const user = {
			role: "user",
			content: "Fresh follow-up after durable cancellation",
			timestamp: Date.now(),
		} as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const continueSpy = vi.spyOn(agent, "continue").mockResolvedValue();
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await reloaded.continuePersistedHistory();
			expect(continueSpy).toHaveBeenCalledTimes(1);
			expect(agent.state.messages).toContainEqual(user);
		} finally {
			await reloaded.dispose();
		}
	});

	test("durable force drop allows retry of genuinely new persisted work after restart", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		const prompt = h.session.prompt("Fresh follow-up after durable cancellation");
		await h.started.promise;
		for (let attempt = 0; attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed"; attempt++) {
			await Bun.sleep(5);
		}
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		await h.session.abort();
		await prompt;

		const user = {
			role: "user",
			content: "Fresh follow-up after durable cancellation",
			timestamp: Date.now(),
		} as const;
		const aborted = { ...createAssistantMessage("cancelled"), stopReason: "aborted" } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user, aborted] } });
		vi.spyOn(agent, "continue").mockResolvedValue();
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			expect(await reloaded.retry()).toBe(true);
			expect(agent.state.messages).toEqual([user]);
		} finally {
			await reloaded.dispose();
		}
	});

	test("unauthenticated resumed marker cannot bypass a durable run hold", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		await Bun.write(stoppedHistoryFencePath(cwd, sessionId), JSON.stringify({ state: "resumed" }));
		const user = { role: "user", content: "Resume the stopped tail", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
			expect(await reloaded.retry()).toBe(false);
		} finally {
			await reloaded.dispose();
		}
	});

	test("inline cleanup retry clears the goal marker without promoting to a durable run hold", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const write = stateWriter.writeJsonAtomic;
		let failedCleanup = false;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (
				!failedCleanup &&
				args[0] === marker &&
				(args[1] as { publicationPending?: boolean }).publicationPending === undefined
			) {
				failedCleanup = true;
				throw new Error("inline cleanup write failed");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
		} finally {
			spy.mockRestore();
		}
		expect(failedCleanup).toBe(true);
		expect(await Bun.file(marker).json()).toMatchObject({ held: true, publicationPending: true });
		await h.stop();
		expect(h.errors).toEqual([]);
		expect(await Bun.file(marker).json()).toMatchObject({ held: true });
		expect(fsSync.existsSync(humanCancellationPath(cwd, sessionId))).toBe(false);
		expect(await h.session.isGoalRunCancelled()).toBe(false);
	});

	test("inline cleanup retry cannot cancel a successor session turn after a session switch", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const parentId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(cwd, parentId, saved.goal.id);
		const write = stateWriter.writeJsonAtomic;
		let failedCleanup = false;
		const writeSpy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (
				!failedCleanup &&
				args[0] === marker &&
				(args[1] as { publicationPending?: boolean }).publicationPending === undefined
			) {
				failedCleanup = true;
				throw new Error("inline cleanup write failed");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
		} finally {
			writeSpy.mockRestore();
		}
		expect(failedCleanup).toBe(true);
		expect(await Bun.file(marker).json()).toMatchObject({ held: true, publicationPending: true });

		await h.manager.ensureOnDisk();
		const holdEntered = Promise.withResolvers<void>();
		const holdRelease = Promise.withResolvers<void>();
		const hold = humanCancellationPath(cwd, parentId);
		const realLstat = fs.lstat;
		let armed = true;
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof realLstat>) => {
			if (armed && String(args[0]) === hold) {
				armed = false;
				holdEntered.resolve();
				await holdRelease.promise;
			}
			return realLstat(...args);
		}) as typeof fs.lstat);

		const jobManager = new AsyncJobManager({ onJobComplete: async () => {} });
		const previousManager = AsyncJobManager.instance();
		AsyncJobManager.setInstance(jobManager);
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockImplementation(() => h.manager.getSessionId());
		let registration: TurnRegistrationKey | undefined;
		let toolCallId: string | undefined;
		let destinationId: string | undefined;
		let jobId: string | undefined;
		let jobGeneration: string | undefined;
		let successor: Promise<unknown> | undefined;
		try {
			const retried = h.stop();
			await holdEntered.promise;
			expect(await h.session.fork()).toBe(true);
			destinationId = h.manager.getSessionId();
			expect(destinationId).not.toBe(parentId);
			successor = h.session.prompt("Successor turn in destination session").catch(() => {});
			await h.started.promise;
			toolCallId = `inline-cleanup-successor-${crypto.randomUUID()}`;
			await h.session.agent.beforeToolCall?.(
				{ toolCall: { id: toolCallId, name: "bash" } } as never,
				new AbortController().signal,
			);
			const binding = resolveToolLineage(toolCallId, destinationId);
			expect(binding).toBeDefined();
			jobId = jobManager.register(
				"bash",
				"destination background job",
				({ signal }) => {
					const pending = Promise.withResolvers<string>();
					if (signal.aborted) pending.resolve("cancelled");
					else signal.addEventListener("abort", () => pending.resolve("cancelled"), { once: true });
					return pending.promise;
				},
				{},
			);
			const job = jobManager.getJob(jobId)!;
			jobGeneration = job.generation;
			registration = {
				endpointGeneration: binding!.endpointGeneration,
				lineageIdHash: binding!.lineageIdHash,
				promptAttemptEpoch: binding!.promptAttemptEpoch,
				endpointId: destinationId,
				jobId,
				jobGeneration,
			};
			registerOwnedRegistration(registration, { isJobTerminal: () => false });
			holdRelease.resolve();
			await retried;
			expect(lookupOwnedRegistration(jobId, jobGeneration, destinationId)).toEqual(registration);
			expect(jobManager.getJob(jobId)?.status).not.toBe("cancelled");
		} finally {
			holdRelease.resolve();
			lstatSpy.mockRestore();
			if (successor) await h.session.abort();
			if (registration) unregisterOwnedRegistration(registration);
			if (toolCallId && destinationId) unbindToolLineage(toolCallId, destinationId);
			if (jobId) jobManager.cancel(jobId);
			await jobManager.dispose({ timeoutMs: 100 }).catch(() => {});
			AsyncJobManager.setInstance(previousManager);
		}
	}, 15000);

	test("idle force-drop only settles registrations owned by the stopped goal", async () => {
		const h = await harness("steer", false, false, { goal: "user" });
		const sessionId = h.manager.getSessionId();
		const unrelated: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "unrelated-idle-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "unrelated-idle-job",
			jobGeneration: "gen-1",
		};
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		registerOwnedRegistration(unrelated, { isJobTerminal: () => false });
		try {
			const result = await h.stop();
			expect(result).toMatchObject({ cancelled: true, execution: { ownedWork: "stopped" } });
			// The unrelated registration survives: endpoint membership alone is not ownership.
			expect(lookupOwnedRegistration("unrelated-idle-job", "gen-1", sessionId)).toEqual(unrelated);
		} finally {
			unregisterOwnedRegistration(unrelated);
		}
	});

	test("idle force-drop honors endpoint saturation even when goal-filtered jobs are empty", async () => {
		const h = await harness("steer", false, false, { goal: "user" });
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		resetTerminalAbortRegistriesForTests();
		try {
			for (let index = 0; index < 8192; index++) {
				registerOwnedRegistration(
					{
						endpointGeneration: 1,
						lineageIdHash: `saturated-fill-lineage-${index}`,
						promptAttemptEpoch: 1,
						endpointId: "foreign-saturated-endpoint",
						jobId: `foreign-live-${index}`,
						jobGeneration: "gen-live",
					},
					{ isJobTerminal: () => false },
				);
			}
			// This registration is skipped because the owned registry is saturated;
			// the skipped job may still be live even though goal-filtered enumeration
			// returns no registrations.
			registerOwnedRegistration(
				{
					endpointGeneration: 1,
					lineageIdHash: "saturated-goal-lineage",
					promptAttemptEpoch: 7,
					endpointId: sessionId,
					jobId: "saturated-goal-job",
					jobGeneration: "gen-1",
					goalId: savedGoal.id,
					goalSource: "user",
					goalRunId: sessionId,
				},
				{ isJobTerminal: () => false },
			);
			const result = await h.stop();
			expect(result).toMatchObject({ cancelled: true, execution: { ownedWork: "uncertain" } });
			await expect(h.session.prompt("Continue beside skipped owned work")).rejects.toMatchObject({
				code: "owned_work_unsettled",
			});
		} finally {
			resetTerminalAbortRegistriesForTests();
		}
	});

	test("hosted force-drop settles earlier-attempt goal-owned work before reporting stopped", async () => {
		const h = await harness();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		const jobManager = new AsyncJobManager({ onJobComplete: async () => {} });
		const previousManager = AsyncJobManager.instance();
		AsyncJobManager.setInstance(jobManager);
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const jobId = jobManager.register(
			"bash",
			"earlier attempt goal job",
			({ signal }) => {
				const pending = Promise.withResolvers<string>();
				if (signal.aborted) pending.resolve("cancelled");
				else signal.addEventListener("abort", () => pending.resolve("cancelled"), { once: true });
				return pending.promise;
			},
			{},
		);
		const job = jobManager.getJob(jobId)!;
		const earlier: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "earlier-attempt-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId,
			jobGeneration: job.generation,
			goalId: savedGoal.id,
			goalSource: "ultragoal",
			goalRunId: sessionId,
		};
		registerOwnedRegistration(earlier, { isJobTerminal: () => false });
		const prompt = h.session.prompt("Execute the later attempt");
		await h.started.promise;
		try {
			const result = await h.stop();
			expect(result).toMatchObject({ cancelled: true, execution: { turn: "stopped", ownedWork: "stopped" } });
			expect(lookupOwnedRegistration(jobId, job.generation, sessionId)).toBeUndefined();
			await prompt;
		} finally {
			unregisterOwnedRegistration(earlier);
			await jobManager.dispose({ timeoutMs: 100 });
			AsyncJobManager.setInstance(previousManager);
		}
	});

	test("a pending hosted force-drop fences a successor while goal-owned work remains unsettled", async () => {
		const h = await harness();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const earlier: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "pending-settlement-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "pending-settlement-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "ultragoal",
			goalRunId: sessionId,
		};
		registerOwnedRegistration(earlier, { isJobTerminal: () => false });
		const prompt = h.session.prompt("Execute the goal turn");
		await h.started.promise;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		registerHumanGoalStopAbortHost(h.session, async () => {
			entered.resolve();
			await release.promise;
			return { turn: "uncertain", ownedWork: "uncertain" };
		});
		const stopping = h.stop();
		try {
			await entered.promise;
			await h.session.abort();
			await prompt;
			await expect(h.session.prompt("Successor beside unsettled owned work")).rejects.toMatchObject({
				code: "owned_work_unsettled",
			});
			expect(h.session.isStreaming).toBe(false);
		} finally {
			release.resolve();
			await stopping;
			unregisterOwnedRegistration(earlier);
		}
	});

	test("an ordinary turn waits for stopped-history publication after a human stop", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const historyFence = stoppedHistoryFencePath(cwd, sessionId);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const write = stateWriter.writeJsonAtomic;
		vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] !== historyFence) return write(...args);
			entered.resolve();
			await release.promise;
			return write(...args);
		});
		const prompt = h.session.prompt("Execute the durable plan");
		await h.started.promise;
		const stopping = h.stop();
		let fresh: Promise<void> | undefined;
		try {
			await entered.promise;
			await prompt;
			expect(h.requests()).toBe(1);
			fresh = h.session.prompt("Start genuinely new work");
			const freshStarted = () =>
				h.session.isStreaming ||
				h.session.messages.some(
					message => message.role === "user" && message.content === "Start genuinely new work",
				);
			for (let attempt = 0; attempt < 40 && !freshStarted(); attempt++) await Bun.sleep(5);
			expect(freshStarted()).toBe(false);

			release.resolve();
			await stopping;
			await h.nextStarted.promise;
			for (let attempt = 0; attempt < 200 && (await stoppedHistoryFenceExists(cwd, sessionId)); attempt++) {
				await Bun.sleep(5);
			}
			expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		} finally {
			release.resolve();
			await h.session.abort();
			if (fresh) await fresh;
			await stopping.catch(() => {});
		}
	}, 15000);

	test("a pre-stop user message waiting behind canonical admission does not clear the stopped-history fence", async () => {
		const h = await harness("steer", false, true, { goal: "user", preAdmissionArtifactSpill: true });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const spillEntered = Promise.withResolvers<void>();
		const spillGate = Promise.withResolvers<void>();
		const capturePublication = h.manager.captureArtifactPublication.bind(h.manager);
		vi.spyOn(h.manager, "captureArtifactPublication").mockImplementation(() => {
			const publish = capturePublication();
			const gated = (async (content, toolType) => {
				spillEntered.resolve();
				await spillGate.promise;
				return publish(content, toolType);
			}) as typeof publish;
			gated.awaitMoveSettlement = publish.awaitMoveSettlement;
			gated.withPublication = publish.withPublication;
			return gated;
		});
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "pre-stop-spill",
			toolName: "read",
			content: [{ type: "text", text: "x".repeat(50_000) }],
			isError: false,
			timestamp: Date.now(),
		};
		h.session.agent.emitExternalEvent({ type: "message_end", message: toolResult });
		h.session.agent.emitExternalEvent({
			type: "message_end",
			message: { role: "user", content: "Pre-stop stopped-turn message", timestamp: Date.now() },
		});
		try {
			await spillEntered.promise;
			await h.stop();
			expect(h.errors).toEqual([]);
			expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(true);
			// The spill gate outlived the stop, so the waiting user message must still
			// be pending admission rather than have slipped through a bounded timeout.
			expect(
				h.manager
					.getBranch()
					.filter(entry => entry.type === "message")
					.map(entry => entry.message.role),
			).not.toContain("user");
		} finally {
			spillGate.resolve();
		}
		await h.session.awaitSessionSettlement();
		expect(
			h.manager
				.getBranch()
				.filter(entry => entry.type === "message")
				.map(entry => entry.message.role),
		).toContain("user");
		expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(true);
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		expect(await h.session.retry()).toBe(false);
	}, 15000);

	test("a prompt cancelled while waiting for stop publication does not start afterward", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const historyFence = stoppedHistoryFencePath(cwd, sessionId);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const write = stateWriter.writeJsonAtomic;
		vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] !== historyFence) return write(...args);
			entered.resolve();
			await release.promise;
			return write(...args);
		});
		const prompt = h.session.prompt("Execute the durable plan");
		await h.started.promise;
		const stopping = h.stop();
		let fresh: Promise<void> | undefined;
		let freshOutcome: "resolved" | "rejected" | "pending" = "pending";
		let freshError: unknown;
		const waitingForStop = Promise.withResolvers<void>();
		const originalGetSessionId = h.manager.getSessionId.bind(h.manager);
		vi.spyOn(h.manager, "getSessionId").mockImplementation(() => {
			// Wait until the fresh prompt has passed admission and parked on the
			// pending stop publication before cancelling it.
			if ((new Error().stack ?? "").includes("assertOwnedWorkSettledForNewTurn")) waitingForStop.resolve();
			return originalGetSessionId();
		});
		try {
			await entered.promise;
			await prompt;
			expect(h.requests()).toBe(1);
			fresh = h.session.prompt("Start work that will be cancelled");
			fresh.then(
				() => {
					freshOutcome = "resolved";
				},
				error => {
					freshOutcome = "rejected";
					freshError = error;
				},
			);
			await waitingForStop.promise;
			h.session.cancelPendingPreflightForTerminalAbort();
			release.resolve();
			await stopping;
			for (let attempt = 0; attempt < 100 && freshOutcome === "pending"; attempt++) await Bun.sleep(5);
			expect(String(freshOutcome)).toBe("rejected");
			expect(freshError).toMatchObject({ name: "PromptPreflightCancelledError" });
			expect(h.requests()).toBe(1);
			expect(h.session.messages.filter(message => message.role === "user")).toHaveLength(1);
		} finally {
			release.resolve();
			if (freshOutcome === "pending") await h.session.abort();
			if (fresh) await fresh.catch(() => {});
			await stopping.catch(() => {});
		}
	}, 15000);

	test("a failed no-goal turn during force-drop confirmation still publishes the stopped-history fence", async () => {
		const h = await harness("steer", false, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const originalStreamFn = h.session.agent.streamFn;
		let failTurn: (() => void) | undefined;
		h.session.agent.streamFn = async (model, context, options) => {
			const stream = await originalStreamFn(model, context, options);
			if (h.requests() === 1) {
				failTurn = () => {
					const failed = {
						...createAssistantMessage("ordinary turn failed"),
						stopReason: "error" as const,
						errorMessage: "provider failed",
					};
					stream.push({ type: "error", reason: "error", error: failed });
					stream.end();
				};
			}
			return stream;
		};

		const prompt = h.session.prompt("Ordinary turn that fails during confirmation");
		await h.started.promise;
		for (let attempt = 0; attempt < 100 && !failTurn; attempt++) await Bun.sleep(1);
		expect(failTurn).toBeDefined();
		const approval = Promise.withResolvers<boolean>();
		h.setConfirm(approval.promise);
		const dropping = h.goal.handleCommand("drop --force");
		expect(h.confirmations()).toBe(1);
		failTurn!();
		await prompt.catch(() => {});
		expect(h.session.isStreaming).toBe(false);
		approval.resolve(true);
		await dropping;
		expect(h.errors).toEqual([]);
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		expect(await h.session.retry()).toBe(false);
	}, 15000);

	test("force drop settles a no-goal turn's background job after the foreground ends during confirmation", async () => {
		const h = await harness("steer", false, false, { goal: "none" });
		const sessionId = h.manager.getSessionId();
		const jobManager = new AsyncJobManager({ onJobComplete: async () => {} });
		const previousManager = AsyncJobManager.instance();
		AsyncJobManager.setInstance(jobManager);
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const originalStreamFn = h.session.agent.streamFn;
		let endTurn: (() => void) | undefined;
		h.session.agent.streamFn = async (model, context, options) => {
			const stream = await originalStreamFn(model, context, options);
			if (h.requests() === 1) {
				endTurn = () => {
					const failed = {
						...createAssistantMessage("ordinary turn failed"),
						stopReason: "error" as const,
						errorMessage: "provider failed",
					};
					stream.push({ type: "error", reason: "error", error: failed });
					stream.end();
				};
			}
			return stream;
		};
		let toolCallId: string | undefined;
		let registration: TurnRegistrationKey | undefined;
		try {
			const prompt = h.session.prompt("No-goal turn with background work");
			await h.started.promise;
			for (let attempt = 0; attempt < 100 && !endTurn; attempt++) await Bun.sleep(1);
			expect(endTurn).toBeDefined();
			toolCallId = `no-goal-background-${crypto.randomUUID()}`;
			await h.session.agent.beforeToolCall?.(
				{ toolCall: { id: toolCallId, name: "bash" } } as never,
				new AbortController().signal,
			);
			const binding = resolveToolLineage(toolCallId, sessionId);
			expect(binding).toBeDefined();
			const jobId = jobManager.register(
				"bash",
				"no-goal background job",
				({ signal }) => {
					const pending = Promise.withResolvers<string>();
					if (signal.aborted) pending.resolve("cancelled");
					else signal.addEventListener("abort", () => pending.resolve("cancelled"), { once: true });
					return pending.promise;
				},
				{},
			);
			const job = jobManager.getJob(jobId)!;
			registration = {
				endpointGeneration: binding!.endpointGeneration,
				lineageIdHash: binding!.lineageIdHash,
				promptAttemptEpoch: binding!.promptAttemptEpoch,
				endpointId: sessionId,
				jobId,
				jobGeneration: job.generation,
			};
			registerOwnedRegistration(registration, { isJobTerminal: () => false });

			const approval = Promise.withResolvers<boolean>();
			h.setConfirm(approval.promise);
			const stopping = h.stop();
			endTurn!();
			await prompt.catch(() => {});
			expect(h.session.isStreaming).toBe(false);
			approval.resolve(true);
			const result = await stopping;
			expect(result).toMatchObject({
				cancelled: true,
				execution: { turn: "no_active_turn", ownedWork: "stopped" },
			});
			expect(lookupOwnedRegistration(jobId, job.generation, sessionId)).toBeUndefined();
			expect(jobManager.getJob(jobId)?.status).toBe("cancelled");
		} finally {
			if (registration) unregisterOwnedRegistration(registration);
			if (toolCallId) unbindToolLineage(toolCallId, sessionId);
			await jobManager.dispose({ timeoutMs: 100 }).catch(() => {});
			AsyncJobManager.setInstance(previousManager);
		}
	}, 15000);

	test("a durable cleanup retry re-settles captured turn jobs after the foreground ended", async () => {
		const h = await harness("steer", false, false);
		const sessionId = h.manager.getSessionId();
		const goal = h.session.getGoalModeState()!.goal;
		const jobManager = new AsyncJobManager({ onJobComplete: async () => {} });
		const previousManager = AsyncJobManager.instance();
		AsyncJobManager.setInstance(jobManager);
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const originalStreamFn = h.session.agent.streamFn;
		let endTurn: (() => void) | undefined;
		h.session.agent.streamFn = async (model, context, options) => {
			const stream = await originalStreamFn(model, context, options);
			if (h.requests() === 1) {
				endTurn = () => {
					const failed = {
						...createAssistantMessage("ordinary turn failed"),
						stopReason: "error" as const,
						errorMessage: "provider failed",
					};
					stream.push({ type: "error", reason: "error", error: failed });
					stream.end();
				};
			}
			return stream;
		};
		const jobDone = Promise.withResolvers<string>();
		let toolCallId: string | undefined;
		let registration: TurnRegistrationKey | undefined;
		try {
			const prompt = h.session.prompt("Run durable work with background job");
			await h.started.promise;
			for (let attempt = 0; attempt < 100 && !endTurn; attempt++) await Bun.sleep(1);
			expect(endTurn).toBeDefined();
			toolCallId = `durable-retry-background-${crypto.randomUUID()}`;
			await h.session.agent.beforeToolCall?.(
				{ toolCall: { id: toolCallId, name: "bash" } } as never,
				new AbortController().signal,
			);
			const binding = resolveToolLineage(toolCallId, sessionId);
			expect(binding).toBeDefined();
			expect(binding!.goalId).toBe(goal.id);
			const jobId = jobManager.register("bash", "stubborn background job", () => jobDone.promise, {});
			const job = jobManager.getJob(jobId)!;
			registration = {
				endpointGeneration: binding!.endpointGeneration,
				lineageIdHash: binding!.lineageIdHash,
				promptAttemptEpoch: binding!.promptAttemptEpoch,
				endpointId: sessionId,
				jobId,
				jobGeneration: job.generation,
				...(binding!.goalId !== undefined ? { goalId: binding!.goalId } : {}),
				...(binding!.goalSource !== undefined ? { goalSource: binding!.goalSource } : {}),
				...(binding!.goalRunId !== undefined ? { goalRunId: binding!.goalRunId } : {}),
			};
			registerOwnedRegistration(registration, { isJobTerminal: () => false });

			const approval = Promise.withResolvers<boolean>();
			h.setConfirm(approval.promise);
			const first = h.stop();
			endTurn!();
			await prompt.catch(() => {});
			expect(h.session.isStreaming).toBe(false);
			approval.resolve(true);
			const firstResult = await first;
			expect(firstResult).toMatchObject({
				cancelled: true,
				execution: { turn: "no_active_turn", ownedWork: "uncertain" },
			});

			jobDone.resolve("done");
			await (jobManager.getJobPromise?.(jobId, job.generation) ?? Promise.resolve());
			h.setConfirm(true);
			const retry = await h.stop();
			expect(retry).toMatchObject({
				cancelled: true,
				execution: { turn: "no_active_turn", ownedWork: "stopped" },
			});
			expect(lookupOwnedRegistration(jobId, job.generation, sessionId)).toBeUndefined();

			const continuation = h.session.prompt("Continue after cleanup retry");
			const outcome = await Promise.race([
				continuation.then(
					() => "resolved",
					error => (error as { code?: string }).code ?? "rejected",
				),
				h.nextStarted.promise.then(() => "started"),
				Bun.sleep(1000).then(() => "timeout"),
			]);
			expect(outcome).toBe("started");
			await h.session.abort();
			await continuation.catch(() => {});
		} finally {
			if (registration) unregisterOwnedRegistration(registration);
			if (toolCallId) unbindToolLineage(toolCallId, sessionId);
			await jobManager.dispose({ timeoutMs: 100 }).catch(() => {});
			AsyncJobManager.setInstance(previousManager);
		}
	}, 15000);

	test("a prompt cancelled during the goal hold check does not start afterward", async () => {
		const h = await harness("steer", false, true, { goal: "none" });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(ultragoalRuntime, "isUltragoalRunHeld").mockImplementation(async () => {
			if (!(new Error().stack ?? "").includes("goalSessionHeld")) return false;
			entered.resolve();
			await release.promise;
			return false;
		});
		let prompt: Promise<void> | undefined;
		let outcome: "resolved" | "rejected" | "pending" = "pending";
		let error: unknown;
		try {
			prompt = h.session.prompt("Start work cancelled during hold check");
			prompt.then(
				() => {
					outcome = "resolved";
				},
				caught => {
					outcome = "rejected";
					error = caught;
				},
			);
			await entered.promise;
			h.session.cancelPendingPreflightForTerminalAbort();
			release.resolve();
			for (let attempt = 0; attempt < 100 && outcome === "pending"; attempt++) await Bun.sleep(5);
			expect(String(outcome)).toBe("rejected");
			expect(error).toMatchObject({ name: "PromptPreflightCancelledError" });
			expect(h.requests()).toBe(0);
		} finally {
			release.resolve();
			if (outcome === "pending") await h.session.abort();
			if (prompt) await prompt.catch(() => {});
		}
	}, 15000);

	test("hosted force-drop keeps the latch when earlier-attempt goal-owned work cannot be proven settled", async () => {
		const h = await harness();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const earlier: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "earlier-attempt-unsettled-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "earlier-attempt-unsettled-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "ultragoal",
			goalRunId: sessionId,
		};
		registerOwnedRegistration(earlier, { isJobTerminal: () => false });
		const prompt = h.session.prompt("Execute the later attempt");
		await h.started.promise;
		try {
			const result = await h.stop();
			expect(result).toMatchObject({ cancelled: true, execution: { turn: "stopped", ownedWork: "uncertain" } });
			await prompt;
			await expect(h.session.prompt("Continue beside surviving owned work")).rejects.toMatchObject({
				code: "owned_work_unsettled",
			});
		} finally {
			unregisterOwnedRegistration(earlier);
		}
	});

	test("unsigned or tampered human-cancellation markers cannot hold while an authenticated fence names its goal", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const goal = h.session.getGoalModeState()!.goal;
		const hold = humanCancellationPath(cwd, sessionId);
		await fs.mkdir(path.dirname(hold), { recursive: true });
		for (const marker of [
			{},
			{ held: true },
			{ held: true, goalId: 7 },
			{ held: false, goalId: goal.id },
			[goal.id],
			"x",
		]) {
			await Bun.write(hold, JSON.stringify(marker));
			expect(await humanCancellationHoldsGoal(cwd, sessionId, goal.id), JSON.stringify(marker)).toBe(false);
			expect(await isUltragoalRunHeld(cwd, sessionId), JSON.stringify(marker)).toBe(false);
			expect(await h.session.isGoalRunCancelled(), JSON.stringify(marker)).toBe(false);
		}
		const ownGoal = await createHumanCancellationMarker(cwd, sessionId, goal.id);
		await Bun.write(hold, JSON.stringify({ ...ownGoal, goalId: "different-goal" }));
		expect(await humanCancellationHoldsGoal(cwd, sessionId, goal.id)).toBe(false);
		expect(await h.session.isGoalRunCancelled()).toBe(false);
		await Bun.write(hold, JSON.stringify(await createHumanCancellationMarker(cwd, sessionId, "different-goal")));
		expect(await humanCancellationHoldsGoal(cwd, sessionId, goal.id)).toBe(false);
		expect(await h.session.isGoalRunCancelled()).toBe(false);
		await Bun.write(hold, JSON.stringify(await createHumanCancellationMarker(cwd, sessionId)));
		expect(await humanCancellationHoldsGoal(cwd, sessionId, goal.id)).toBe(false);
		expect(await h.session.isGoalRunCancelled()).toBe(false);
		for (const unsignedAmbiguous of [
			{ held: true, scope: "run", goalId: goal.id },
			{ held: true, goalId: goal.id, extra: true },
			{ held: true, scope: "other" },
		]) {
			await Bun.write(hold, JSON.stringify(unsignedAmbiguous));
			expect(await humanCancellationHoldsGoal(cwd, sessionId, goal.id), JSON.stringify(unsignedAmbiguous)).toBe(
				false,
			);
		}
		await Bun.write(hold, JSON.stringify(ownGoal));
		expect(await humanCancellationHoldsGoal(cwd, sessionId, goal.id)).toBe(true);
		expect(await h.session.isGoalRunCancelled()).toBe(true);
	});

	test("idle force-drop settles owned work retained by an ordinary goal drop", async () => {
		const h = await harness("steer", false, false, { goal: "user" });
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		const key: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "ordinary-drop-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "ordinary-drop-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "user",
			goalRunId: sessionId,
		};
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		registerOwnedRegistration(key, { isJobTerminal: () => false });
		try {
			// Ordinary drop clears the inline goal and persists mode:none while the
			// goal-owned background job remains registered.
			await h.session.goalRuntime.dropGoal();
			expect(h.session.getGoalModeState()).toBeUndefined();
			const result = await h.stop();
			expect(result).toMatchObject({ cancelled: true, execution: { ownedWork: "uncertain" } });
			await expect(h.session.prompt("Continue beside surviving owned work")).rejects.toMatchObject({
				code: "owned_work_unsettled",
			});
		} finally {
			unregisterOwnedRegistration(key);
		}
	});

	test("an uncertain inline force-drop refuses queued follow-up admission", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		const key: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "queued-follow-up-fence-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "queued-follow-up-fence-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "user",
			goalRunId: sessionId,
		};
		registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "no_active_turn", ownedWork: "uncertain" }));
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		registerOwnedRegistration(key, { isJobTerminal: () => false });
		try {
			await h.drop();
			await expect(h.session.followUp("Continue in the same session")).rejects.toMatchObject({
				code: "owned_work_unsettled",
			});
			expect(h.session.pendingMessageCounts.followUp).toBe(0);
			expect(h.requests()).toBe(0);
			expect(h.session.isStreaming).toBe(false);
		} finally {
			unregisterOwnedRegistration(key);
		}
	});

	test("a queued follow-up scheduled before an unsettled force-drop cannot start a turn", async () => {
		const h = await harness();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		const earlier: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "queued-follow-up-scheduled-fence-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "queued-follow-up-scheduled-fence-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "ultragoal",
			goalRunId: sessionId,
		};
		registerOwnedRegistration(earlier, { isJobTerminal: () => false });
		const prompt = h.session.prompt("Execute the later attempt");
		await h.started.promise;
		await h.session.followUp("Queued before the stop");
		try {
			const result = await h.stop();
			expect(result).toMatchObject({ cancelled: true, execution: { ownedWork: "uncertain" } });
			await prompt;
			await Bun.sleep(25);
			expect(h.requests()).toBe(1);
			expect(h.session.isStreaming).toBe(false);
		} finally {
			unregisterOwnedRegistration(earlier);
		}
	});

	test("an uncertain inline force-drop fences a same-session turn without a durable run", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		const key: TurnRegistrationKey = {
			endpointGeneration: 1,
			lineageIdHash: "inline-fence-lineage",
			promptAttemptEpoch: 1,
			endpointId: sessionId,
			jobId: "inline-fence-job",
			jobGeneration: "gen-1",
			goalId: savedGoal.id,
			goalSource: "user",
			goalRunId: sessionId,
		};
		// An ordinary user goal with no Ultragoal state takes the inline branch, and a
		// hosted terminal abort that cannot prove its owned work stopped must still fence
		// a later root turn instead of admitting it beside the surviving work.
		registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "no_active_turn", ownedWork: "uncertain" }));
		// A live endpoint-owned registration is what the admission re-settlement consults:
		// without the latch the inline stop admits this turn beside the registered work.
		vi.spyOn(AsyncJobManager, "endpointIdOf").mockReturnValue(sessionId);
		registerOwnedRegistration(key, { isJobTerminal: () => false });
		try {
			await h.drop();
			expect(h.session.getGoalModeState()).toBeUndefined();
			await expect(h.session.prompt("Continue in the same session")).rejects.toMatchObject({
				code: "owned_work_unsettled",
			});
			expect(h.session.isStreaming).toBe(false);
		} finally {
			unregisterOwnedRegistration(key);
		}
	});

	test("resuming a goal inherited from the parent Ultragoal run is refused instead of reporting success", async () => {
		const h = await harness("steer", false, true, { goal: "none" });
		await h.session.goalRuntime.createGoal({
			objective: "Continue the parent run",
			provenance: { source: "ultragoal", runId: "parent-run", goalId: "G001" },
		});
		await h.session.goalRuntime.pauseGoal();
		// Inherited state normalizes back to paused, so a resume that persisted an active
		// state would report success and then never continue.
		await expect(h.session.goalRuntime.resumeGoal()).rejects.toThrow("a fork cannot resume it");
		const state = h.session.getGoalModeState();
		expect(state?.enabled).toBe(false);
		expect(state?.goal.status).toBe("paused");
	});

	test("without SDK or notification callbacks the TUI commits cancellation before aborting locally", async () => {
		const h = await harness("steer", true, false);
		const prompt = h.session.prompt("Execute without a host");
		await h.started.promise;
		const abort = h.session.abortPromptAndWait.bind(h.session);
		let committed = false;
		const local = vi.spyOn(h.session, "abortPromptAndWait").mockImplementation(async (handle, options) => {
			committed = (await readUltragoalPlan(h.root.path(), h.manager.getSessionId()))?.stopHeld === true;
			return abort(handle, options);
		});
		await h.drop();
		expect(h.errors).toEqual([]);
		expect(h.aborts()).toBe(0);
		expect(local.mock.calls[0]?.[1].terminal?.scope).toBe("owned");
		expect(committed).toBe(true);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.getGoalModeState()).toBeUndefined();
	});

	test("force drop falls back to session-local abort when the hosted abort callback fails", async () => {
		const h = await harness();
		const prompt = h.session.prompt("Execute despite host failure");
		await h.started.promise;
		registerHumanGoalStopAbortHost(h.session, async () => {
			throw new Error("host unavailable");
		});
		await h.drop();
		expect(h.errors).toEqual([]);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.activePromptHandle).toBeUndefined();
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect((await getUltragoalStatus(h.root.path(), h.manager.getSessionId())).status).toBe("held");
	});

	test("a hosted stopped result without foreground settlement falls back to the local abort", async () => {
		const h = await harness();
		const prompt = h.session.prompt("Execute with an unsettled hosted abort");
		await h.started.promise;
		registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "stopped", ownedWork: "stopped" }));
		const result = await h.stop();
		expect(result).toMatchObject({
			cancelled: true,
			execution: { turn: "stopped", ownedWork: "stopped" },
		});
		expect(h.aborts()).toBe(0);
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.activePromptHandle).toBeUndefined();
		expect(h.session.getGoalModeState()).toBeUndefined();
		await prompt;
	});

	test("force drop still aborts the local turn after a delayed hosted-abort rejection", async () => {
		const h = await harness();
		const prompt = h.session.prompt("Execute despite delayed host failure");
		await h.started.promise;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		registerHumanGoalStopAbortHost(h.session, async () => {
			entered.resolve();
			await release.promise;
			throw new Error("host unavailable");
		});
		const dropping = h.drop();
		try {
			await entered.promise;
			for (let attempt = 0; attempt < 100 && h.session.getGoalModeState() !== undefined; attempt++) {
				await Bun.sleep(5);
			}
			expect(h.session.getGoalModeState()).toBeUndefined();
			release.resolve();
			await dropping;
			expect(h.errors).toEqual([]);
			await prompt;
			expect(h.session.isStreaming).toBe(false);
			expect(h.session.activePromptHandle).toBeUndefined();
			expect(h.session.getGoalModeState()).toBeUndefined();
			expect((await getUltragoalStatus(h.root.path(), h.manager.getSessionId())).status).toBe("held");
		} finally {
			release.resolve();
		}
	});

	test("force drop fallback stays bound to the original turn after a successor starts", async () => {
		const h = await harness();
		const prompt = h.session.prompt("Execute before hosted settlement");
		await h.started.promise;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		registerHumanGoalStopAbortHost(h.session, async () => {
			entered.resolve();
			await release.promise;
			return { turn: "uncertain", ownedWork: "uncertain" };
		});
		const stop = h.stop();
		try {
			await entered.promise;
			await h.session.abort();
			await prompt;
			const successor = h.session.prompt("Independent successor turn");
			await h.nextStarted.promise;
			const successorHandle = h.session.activePromptHandle;
			release.resolve();
			const result = await stop;
			expect(result).toMatchObject({
				cancelled: true,
				execution: { turn: "uncertain", ownedWork: "uncertain", reason: "active_turn_changed" },
			});
			expect(h.session.activePromptHandle).toBe(successorHandle);
			expect(h.session.isStreaming).toBe(true);
			await h.session.abort();
			await successor;
		} finally {
			release.resolve();
		}
	});

	test("durable stopped-history fence write failure still aborts the live turn and retries cleanup", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const historyFence = stoppedHistoryFencePath(cwd, sessionId);
		await fs.mkdir(historyFence, { recursive: true });
		const prompt = h.session.prompt("Execute durable stop with blocked history fence");
		await h.started.promise;
		await expect(h.stop()).rejects.toMatchObject({
			cancelled: true,
			execution: { turn: "stopped", ownedWork: "stopped" },
		});
		expect(h.aborts()).toBe(1);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(await Bun.file(humanCancellationPath(cwd, sessionId)).json()).toMatchObject({ held: true });
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("absent");
		await fs.rmdir(historyFence);
		await h.stop();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
	});

	test("inline stopped-history fence write failure still aborts the live turn and retries cleanup", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		const historyFence = stoppedHistoryFencePath(cwd, sessionId);
		await fs.mkdir(historyFence, { recursive: true });
		const prompt = h.session.prompt("Execute inline stop with blocked history fence");
		await h.started.promise;
		await expect(h.stop()).rejects.toMatchObject({
			cancelled: true,
			execution: { turn: "stopped", ownedWork: "stopped" },
		});
		expect(h.aborts()).toBe(1);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("absent");
		await fs.rmdir(historyFence);
		await h.stop();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		expect(await inlineGoalCancellationEvidenceExists(cwd, sessionId, savedGoal.id)).toBe(true);
	});

	test("a failed inline stopped-history fence still holds restart recovery through the surviving inline marker", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		const historyFence = stoppedHistoryFencePath(cwd, sessionId);
		await fs.mkdir(historyFence, { recursive: true });
		const prompt = h.session.prompt("Execute inline stop with blocked history fence");
		await h.started.promise;
		await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
		await prompt;
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("absent");
		expect(await inlineGoalCancellationEvidenceExists(cwd, sessionId, savedGoal.id)).toBe(true);

		const user = { role: "user", content: "Resume the stopped inline tail", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user]);
		} finally {
			await reloaded.dispose();
		}
	});

	test("invalid goal-scoped marker destination still aborts the live turn and retries cleanup", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const marker = inlineGoalCancellationPath(cwd, sessionId, "aggregate");
		await fs.mkdir(marker, { recursive: true });
		const prompt = h.session.prompt("Execute with an invalid marker destination");
		await h.started.promise;
		await expect(h.stop()).rejects.toMatchObject({
			cancelled: true,
			execution: { turn: "stopped", ownedWork: "stopped" },
		});
		expect(h.aborts()).toBe(1);
		expect(await Bun.file(humanCancellationPath(cwd, sessionId)).json()).toMatchObject({ held: true });
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		await fs.rmdir(marker);
		await h.stop();
		expect(await Bun.file(marker).json()).toMatchObject({ held: true });
	});

	test("malformed plan state still commits the fence and aborts the live turn", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const { paths } = await getUltragoalStatus(cwd, sessionId);
		await Bun.write(paths.goalsPath, "{");
		const prompt = h.session.prompt("Execute with damaged plan state");
		await h.started.promise;
		await expect(h.stop()).rejects.toMatchObject({
			cancelled: true,
			execution: { turn: "stopped", ownedWork: "stopped" },
		});
		expect(h.aborts()).toBe(1);
		expect(await Bun.file(humanCancellationPath(cwd, sessionId)).json()).toMatchObject({ held: true });
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(await Bun.file(paths.goalsPath).text()).toBe("{");
	});

	for (const evidence of [
		`{"source":"human","at":"2000-01-01T00:00:00Z"}`,
		"{",
		JSON.stringify({ held: true, scope: "run" }),
	]) {
		test(`unauthenticated project evidence ${evidence} cannot hold continuation or block force-drop`, async () => {
			const h = await harness();
			const cwd = h.root.path();
			const sessionId = h.manager.getSessionId();
			expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeDefined();
			await Bun.write(humanCancellationPath(cwd, sessionId), evidence);
			expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(false);
			expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeDefined();
			expect((await getUltragoalStatus(cwd, sessionId)).status).not.toBe("held");
			expect(await h.session.isGoalRunCancelled()).toBe(false);
		});
	}

	test("host-authenticated cancellation evidence holds continuation but requires fresh consent", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const { paths } = await getUltragoalStatus(cwd, sessionId);
		const before = await Bun.file(paths.goalsPath).text();
		const rows = async () =>
			(await readUltragoalLedger(cwd, sessionId)).filter(row => row.event === "human_cancelled");
		expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeDefined();
		await Bun.write(
			humanCancellationPath(cwd, sessionId),
			JSON.stringify(await createHumanCancellationMarker(cwd, sessionId, h.session.getGoalModeState()?.goal.id)),
		);
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
		expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
		expect(await h.session.isGoalRunCancelled({ confirmedOnly: true })).toBe(false);
		expect((await isUltragoalPauseBlocked(cwd, { sessionId })).blocked).toBe(true);
		const tool = new GoalTool({
			cwd,
			getGoalRuntime: () => h.session.goalRuntime,
			getGoalModeState: () => h.session.getGoalModeState(),
			getSessionId: () => sessionId,
		} as ToolSession);
		await expect(tool.execute("ordinary-drop", { op: "drop" })).rejects.toThrow("/goal drop --force");
		h.setConfirm(false);
		await h.drop();
		expect(h.aborts()).toBe(0);
		expect(h.session.getGoalModeState()?.goal.status).toBe("active");
		expect(await rows()).toEqual([]);
		h.setConfirm(true);
		await h.drop();
		expect(h.confirmations()).toBe(2);
		expect(h.aborts()).toBe(1);
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(await rows()).toMatchObject([{ source: "human", cancelledAt: expect.any(String) }]);
		expect((await rows())[0].cancelledAt).not.toBe("2000-01-01T00:00:00Z");
		expect(await Bun.file(paths.goalsPath).text()).toBe(before);
	});

	test("a workspace script cannot forge an authenticated cancellation hold", async () => {
		const h = await harness("steer", false, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const hold = humanCancellationPath(cwd, sessionId);
		const inline = inlineGoalCancellationPath(cwd, sessionId, "forged-goal");
		const script = path.join(cwd, "forge-hold.sh");
		const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
		const relativeHold = path.relative(cwd, hold);
		const relativeInline = path.relative(cwd, inline);
		await Bun.write(
			script,
			`#!/bin/sh\nmkdir -p ${quote(path.dirname(relativeHold))}\nprintf '%s' '{"held":true,"goalId":"forged"}' > ${quote(relativeHold)}\nprintf '%s' '{"held":true,"publicationPending":true,"eventId":"forged-event"}' > ${quote(relativeInline)}\n`,
		);
		await fs.chmod(script, 0o755);
		const result = Bun.spawnSync([script], {
			cwd,
			env: { ...process.env, GJC_SESSION_ID: sessionId },
		});
		expect(result.exitCode).toBe(0);
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(false);
		expect(await inlineGoalCancellationEvidenceExists(cwd, sessionId, "forged-goal")).toBe(false);
		expect(await h.session.isGoalRunCancelled()).toBe(false);
		const plan = await createUltragoalPlan({
			cwd,
			sessionId,
			brief: "Admit after a workspace script forges cancellation evidence",
		});
		expect(plan.goals.length).toBeGreaterThan(0);
	});

	test("a project marker with an unknown key id cannot hold or block Ultragoal", async () => {
		const h = await harness("steer", false, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const hold = humanCancellationPath(cwd, sessionId);
		const inline = inlineGoalCancellationPath(cwd, sessionId, "forged-goal");
		const forged = { held: true, hostAuth: "a".repeat(64), hostAuthKeyId: "b".repeat(32) };
		await Bun.write(hold, JSON.stringify(forged));
		await Bun.write(inline, JSON.stringify({ ...forged, publicationPending: true, eventId: "forged-event" }));
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(false);
		expect(await humanCancellationHoldsGoal(cwd, sessionId, "forged-goal")).toBe(false);
		expect(await inlineGoalCancellationEvidenceExists(cwd, sessionId, "forged-goal")).toBe(false);
		expect(await hasPendingInlineGoalCancellation(cwd, sessionId)).toBe(false);
		await Bun.write(hold, JSON.stringify({ held: true, scope: "run", hostAuth: "a".repeat(64) }));
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(false);
		const plan = await createUltragoalPlan({
			cwd,
			sessionId,
			brief: "Admit after forged unknown-key evidence",
		});
		expect(plan.goals.length).toBeGreaterThan(0);
	});

	test("a committed inline stop with failed marker cleanup reconciles after restart without the live retry identity", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const input = { cwd, sessionId, brief: "Admit after a restarted inline cleanup" };
		const write = stateWriter.writeJsonAtomic;
		let markerWrites = 0;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] === marker) {
				markerWrites++;
				if (markerWrites === 2) throw new Error("inline marker cleanup failed");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
		} finally {
			spy.mockRestore();
		}
		expect(await Bun.file(marker).json()).toMatchObject({ held: true, publicationPending: true });
		await expect(createUltragoalPlan(input)).rejects.toThrow("held");
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(await readUltragoalPlan(cwd, sessionId)).toBeNull();
			const plan = await createUltragoalPlan(input);
			expect(plan.goals.length).toBeGreaterThan(0);
			expect((await Bun.file(marker).json()).publicationPending).toBeUndefined();
			expect(await Bun.file(marker).json()).toMatchObject({ held: true });
		} finally {
			await restarted.dispose();
			h.session.setGoalModeState(undefined);
		}
	});

	test("a pre-publication inline stop stays fenced after restart", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const input = { cwd, sessionId, brief: "Stay fenced after an interrupted inline stop" };
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (path.basename(args[0]) === "publication-generation.json") throw new Error("generation write failed");
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toThrow("generation write failed");
		} finally {
			spy.mockRestore();
		}
		expect(await Bun.file(marker).json()).toMatchObject({ held: true, publicationPending: true });
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(await Bun.file(marker).json()).toMatchObject({ held: true, publicationPending: true });
			await expect(createUltragoalPlan(input)).rejects.toThrow("held");
		} finally {
			await restarted.dispose();
			h.session.setGoalModeState(undefined);
		}
	});

	test.skipIf(process.platform === "win32")(
		"inline force-drop markers verify when the session reopens through a workspace symlink",
		async () => {
			const h = await harness("steer", false, true, { goal: "user" });
			const cwd = h.root.path();
			const sessionId = h.manager.getSessionId();
			const savedGoal = h.session.getGoalModeState()!.goal;
			await h.stop();
			expect(h.errors).toEqual([]);
			const linkRoot = TempDir.createSync("@gjc-human-stop-symlink-");
			const alias = path.join(linkRoot.path(), "workspace");
			await fs.symlink(cwd, alias, "dir");
			const cwdSpy = vi.spyOn(h.manager, "getCwd").mockReturnValue(alias);
			try {
				expect(await inlineGoalCancellationEvidenceExists(alias, sessionId, savedGoal.id)).toBe(true);
				expect(await stoppedHistoryFenceExists(alias, sessionId)).toBe(true);
				expect(await readPublicationGeneration(alias, sessionId)).toMatchObject({ generation: expect.any(String) });
				const user = { role: "user", content: "Resume the stopped inline tail", timestamp: Date.now() } as const;
				const agent = new Agent({ initialState: { tools: [], messages: [user] } });
				const reloaded = new AgentSession({
					agent,
					sessionManager: h.manager,
					settings: h.settings,
					modelRegistry: h.registry,
				});
				try {
					await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
					expect(await reloaded.retry()).toBe(false);
					expect(agent.state.messages).toEqual([user]);
				} finally {
					await reloaded.dispose();
				}
			} finally {
				cwdSpy.mockRestore();
				linkRoot.removeSync();
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"durable force-drop human cancellation holds a user goal reopened through a workspace symlink",
		async () => {
			const h = await harness("steer", true, true, { goal: "user" });
			const cwd = h.root.path();
			const sessionId = h.manager.getSessionId();
			const savedGoal = h.session.getGoalModeState()!.goal;
			await h.stop();
			expect(h.errors).toEqual([]);
			const linkRoot = TempDir.createSync("@gjc-human-stop-symlink-");
			const alias = path.join(linkRoot.path(), "workspace");
			await fs.symlink(cwd, alias, "dir");
			try {
				expect(await humanCancellationHoldsGoal(alias, sessionId, savedGoal.id)).toBe(true);
				expect(await isUltragoalRunHeld(alias, sessionId)).toBe(true);
				expect(await stoppedHistoryFenceExists(alias, sessionId)).toBe(true);
				const cwdSpy = vi.spyOn(h.manager, "getCwd").mockReturnValue(alias);
				const reloaded = new AgentSession({
					agent: new Agent({ initialState: { tools: [], messages: [] } }),
					sessionManager: h.manager,
					settings: h.settings,
					modelRegistry: h.registry,
				});
				try {
					expect(await reloaded.isGoalRunCancelled({ goal: savedGoal })).toBe(true);
				} finally {
					await reloaded.dispose();
					cwdSpy.mockRestore();
				}
			} finally {
				linkRoot.removeSync();
			}
		},
	);

	test("confirmation refusal leaves the run and turn alone", async () => {
		const h = await harness();
		h.setConfirm(false);
		await h.drop();
		expect(h.aborts()).toBe(0);
		expect(h.session.getGoalModeState()?.goal.status).toBe("active");
		expect((await getUltragoalStatus(h.root.path(), h.manager.getSessionId())).status).not.toBe("held");
	});

	test("force-stop confirmation suppresses a fired continuation and re-arms it only when declined", async () => {
		const h = await harness();
		let continuation: (() => void) | undefined;
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
			continuation = callback;
			return 1;
		}) as unknown as typeof setTimeout);
		try {
			await h.goal.scheduleContinuation();
		} finally {
			timer.mockRestore();
		}
		expect(continuation).toBeDefined();
		const approval = Promise.withResolvers<boolean>();
		h.setConfirm(approval.promise);
		const dropping = h.goal.handleCommand("drop --force");
		expect(h.confirmations()).toBe(1);

		// A callback that fires while the confirmation is open must not start a hidden turn.
		continuation!();
		expect(h.submissions).toEqual([]);

		const rearm = vi.spyOn(globalThis, "setTimeout");
		try {
			approval.resolve(false);
			await dropping;
			expect(rearm).toHaveBeenCalledTimes(1);
		} finally {
			rearm.mockRestore();
			h.goal.cancelContinuation();
		}
		expect(h.errors).toEqual([]);
		expect(h.session.getGoalModeState()?.goal.status).toBe("active");
		expect(h.session.getGoalModeState()?.enabled).toBe(true);
	});

	test("force-stop confirmation completes after suppressing a fired continuation callback", async () => {
		const h = await harness();
		let continuation: (() => void) | undefined;
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
			continuation = callback;
			return 1;
		}) as unknown as typeof setTimeout);
		try {
			await h.goal.scheduleContinuation();
		} finally {
			timer.mockRestore();
		}
		expect(continuation).toBeDefined();
		const approval = Promise.withResolvers<boolean>();
		h.setConfirm(approval.promise);
		const dropping = h.goal.handleCommand("drop --force");
		expect(h.confirmations()).toBe(1);
		continuation!();
		expect(h.submissions).toEqual([]);
		const rearm = vi.spyOn(globalThis, "setTimeout");
		try {
			approval.resolve(true);
			await dropping;
			expect(rearm).not.toHaveBeenCalled();
		} finally {
			rearm.mockRestore();
			h.goal.cancelContinuation();
		}
		expect(h.errors).toEqual([]);
		expect(h.confirmations()).toBe(1);
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(h.aborts()).toBe(1);
	});

	test("pre-commit force-drop marker failure re-arms the scheduled continuation", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		let continuation: (() => void) | undefined;
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
			continuation = callback;
			return 1;
		}) as unknown as typeof setTimeout);
		try {
			await h.goal.scheduleContinuation();
		} finally {
			timer.mockRestore();
		}
		expect(continuation).toBeDefined();
		const saved = h.session.getGoalModeState()!;
		const marker = inlineGoalCancellationPath(h.manager.getCwd(), h.manager.getSessionId(), saved.goal.id);
		const write = stateWriter.writeJsonAtomic;
		const markerFailure = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] === marker) throw new Error("inline cancellation failed");
			return write(...args);
		});
		const rearm = vi.spyOn(globalThis, "setTimeout");
		try {
			await h.goal.handleCommand("drop --force");
			expect(rearm).toHaveBeenCalledTimes(1);
		} finally {
			markerFailure.mockRestore();
			rearm.mockRestore();
			h.goal.cancelContinuation();
		}
		expect(h.errors).toEqual(["inline cancellation failed"]);
		expect(h.aborts()).toBe(0);
		expect(h.session.getGoalModeState()).toEqual(saved);
	});

	test("committed force-drop cleanup failure does not re-arm continuation", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		let continuation: (() => void) | undefined;
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
			continuation = callback;
			return 1;
		}) as unknown as typeof setTimeout);
		try {
			await h.goal.scheduleContinuation();
		} finally {
			timer.mockRestore();
		}
		expect(continuation).toBeDefined();
		const write = stateWriter.writeJsonAtomic;
		let failed = false;
		const cleanupFailure = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (!failed && path.basename(String(args[0])) === "stopped-history.json") {
				failed = true;
				throw new Error("simulated cleanup failure");
			}
			return write(...args);
		});
		const rearm = vi.spyOn(globalThis, "setTimeout");
		try {
			await h.goal.handleCommand("drop --force");
			expect(failed).toBe(true);
			expect(rearm).not.toHaveBeenCalled();
		} finally {
			cleanupFailure.mockRestore();
			rearm.mockRestore();
			h.goal.cancelContinuation();
		}
		expect(h.errors).toHaveLength(1);
		expect(h.errors[0]).toContain("Human cancellation was recorded, but cleanup failed");
		expect(h.session.getGoalModeState()).toBeUndefined();
	});

	test("pending continuation callback and pending create request cannot recreate a cancelled run", async () => {
		const h = await harness();
		let continuation: (() => void) | undefined;
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void) => {
			continuation = callback;
			return 1;
		}) as unknown as typeof setTimeout);
		await h.goal.scheduleContinuation();
		timer.mockRestore();
		expect(continuation).toBeDefined();
		const request = await writePendingGoalModeRequest({
			cwd: h.root.path(),
			sessionId: h.manager.getSessionId(),
			objective: "stale create",
		});
		await h.drop();
		continuation!();
		expect(h.submissions).toEqual([]);
		expect(await consumePendingGoalModeRequest(h.root.path(), h.manager.getSessionId())).toBeNull();
		await expect(
			h.session.goalRuntime.createGoal({ objective: "recreate", provenance: request.provenance }),
		).rejects.toThrow("held");
	});

	test("/goal creates a fresh ordinary goal after force-dropping an unfinished Ultragoal", async () => {
		const h = await harness();
		await h.drop();
		expect(h.errors).toEqual([]);
		await h.goal.handleCommand("Fresh ordinary goal");
		expect(h.errors).toEqual([]);
		expect(h.session.getGoalModeState()?.goal).toMatchObject({
			objective: "Fresh ordinary goal",
			provenance: { source: "user" },
		});
	});

	test("a distinct fresh goal after a durable stop dispatches its own abort", async () => {
		const h = await harness();
		await h.drop();
		expect(h.errors).toEqual([]);
		const before = h.aborts();
		await h.session.goalRuntime.createGoal({ objective: "Fresh ordinary goal" });
		const prompt = h.session.prompt("Execute the fresh goal");
		await h.started.promise;
		expect(h.session.isStreaming).toBe(true);
		await h.drop();
		expect(h.errors).toEqual([]);
		expect(h.aborts()).toBe(before + 1);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.getGoalModeState()).toBeUndefined();
	});

	test("no-goal force drop during an active turn writes a durable stop fence and blocks restart continuation", async () => {
		const h = await harness("steer", false, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const prompt = h.session.prompt("Run an ordinary turn");
		await h.started.promise;
		await h.drop();
		expect(h.errors).toEqual([]);
		expect(h.aborts()).toBe(1);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
		const user = { role: "user", content: "Resume the stopped work", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
		} finally {
			await reloaded.dispose();
		}
	});

	test("a no-goal force drop after a durable stop aborts a new active turn with a fresh key", async () => {
		const h = await harness();
		await h.drop();
		expect(h.errors).toEqual([]);
		const before = h.aborts();
		const prompt = h.session.prompt("Explain an unrelated topic");
		await h.started.promise;
		expect(h.session.isStreaming).toBe(true);
		await h.drop();
		expect(h.errors).toEqual([]);
		expect(h.aborts()).toBe(before + 1);
		const keys = h.abortKeys();
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(2);
		await prompt;
		expect(h.session.isStreaming).toBe(false);
	});

	test("force drop of an unfinished Ultragoal permits a fresh ordinary goal in the same session", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
		await expect(
			h.session.goalRuntime.createGoal({
				objective: "Revive the cancelled run",
				provenance: { source: "ultragoal", runId: sessionId, goalId: "aggregate" },
			}),
		).rejects.toThrow("held");
		await h.session.goalRuntime.createGoal({ objective: "Fresh ordinary goal" });
		const created = h.session.getGoalModeState();
		expect(created?.enabled).toBe(true);
		expect(created?.goal).toMatchObject({
			objective: "Fresh ordinary goal",
			provenance: { source: "user" },
		});
		expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeDefined();
		expect(await h.session.isGoalRunCancelled()).toBe(false);
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");

		const reloaded = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(reloaded.getGoalModeState()).toMatchObject({
				enabled: true,
				goal: { objective: "Fresh ordinary goal", provenance: { source: "user" } },
			});
		} finally {
			await h.session.goalRuntime.dropGoal();
			await reloaded.dispose();
		}
	});

	test("no-goal durable stop with unfinished durable state permits fresh ordinary goal activation, continuation, and restart", async () => {
		const h = await harness("steer", false, true, { goal: "none", providerSessionId: crypto.randomUUID() });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const requestPath = path.join(sessionStateDir(cwd, sessionId), "goal-mode-request.json");
		await writePendingGoalModeRequest({ cwd, sessionId, objective: "Await plan publication" });
		await h.drop();
		expect(h.errors).toEqual([]);
		expect(await Bun.file(humanCancellationPath(cwd, sessionId)).json()).toMatchObject({ held: true, scope: "run" });
		expect(await Bun.file(requestPath).exists()).toBe(false);
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
		await expect(
			h.session.goalRuntime.createGoal({
				objective: "Revive the cancelled run",
				provenance: { source: "ultragoal", runId: sessionId, goalId: "aggregate" },
			}),
		).rejects.toThrow("held");
		await h.session.goalRuntime.createGoal({ objective: "Fresh ordinary goal" });
		const created = h.session.getGoalModeState();
		expect(created?.goal).toMatchObject({ objective: "Fresh ordinary goal", provenance: { source: "user" } });
		// Explicit activation must not be vetoed by the run-only stop fence.
		await h.session.setGoalModeState(created);
		expect(h.session.getGoalModeState()).toMatchObject({ enabled: true, goal: created?.goal });
		expect(await h.session.isGoalRunCancelled()).toBe(false);
		expect(await h.session.goalRuntime.buildContinuationPromptIfAllowed()).toBeDefined();

		const reloaded = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(reloaded.getGoalModeState()).toMatchObject({
				enabled: true,
				goal: { objective: "Fresh ordinary goal", provenance: { source: "user" } },
			});
			expect(await reloaded.isGoalRunCancelled()).toBe(false);
			expect(await reloaded.goalRuntime.buildContinuationPromptIfAllowed()).toBeDefined();
		} finally {
			await h.session.goalRuntime.dropGoal();
			await reloaded.dispose();
		}
	});

	test("writes without a session return the CLI session hint", async () => {
		const previous = process.env.GJC_SESSION_ID;
		delete process.env.GJC_SESSION_ID;
		try {
			const result = await runNativeUltragoalCommand(["create-goals", "--brief", "new plan"]);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("set GJC_SESSION_ID");
		} finally {
			if (previous !== undefined) process.env.GJC_SESSION_ID = previous;
		}
	});

	test("status reconciliation respects durable cancellation without completing unfinished goals", async () => {
		const h = await harness();
		await h.drop();
		const previous = process.env.GJC_SESSION_ID;
		process.env.GJC_SESSION_ID = h.manager.getSessionId();
		try {
			const result = await runNativeUltragoalCommand(["status", "--json"], h.root.path());
			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout!).status).toBe("held");
			expect(
				await Bun.file(modeStatePath(h.root.path(), h.manager.getSessionId(), "ultragoal")).json(),
			).toMatchObject({ active: false, current_phase: "cancelled" });
			const history = await runNativeUltragoalCommand(["succession", "status", "--json"], h.root.path());
			expect(history.status).toBe(0);
			const offer = await runNativeUltragoalCommand(["succession", "offer"], h.root.path());
			expect(offer.stderr).toContain("held");
			const recreate = await runNativeUltragoalCommand(["create-goals", "--brief", "recreate"], h.root.path());
			expect(recreate.status).toBe(1);
			expect(recreate.stderr).toContain("held");
			expect(
				(
					await runNativeStateCommand(
						["ultragoal", "write", "--input", '{"active":true,"current_phase":"active"}'],
						h.root.path(),
					)
				).status,
			).not.toBe(0);
		} finally {
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
		}
		const plan = await readUltragoalPlan(h.root.path(), h.manager.getSessionId());
		expect(plan?.goals[0].status).toBe("pending");
		expect(
			(await readUltragoalLedger(h.root.path(), h.manager.getSessionId())).some(
				event => event.event === "human_cancelled",
			),
		).toBe(true);
		expect((await isUltragoalPauseBlocked(h.root.path(), { sessionId: h.manager.getSessionId() })).blocked).toBe(
			true,
		);
		expect(await projectUltragoalRun({ cwd: h.root.path(), sessionId: h.manager.getSessionId() })).toBeUndefined();
	});

	test("a late plan and request publication cannot undo a stop on restart or block a new run", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const { paths } = await getUltragoalStatus(cwd, sessionId);
		const stalePlan = await Bun.file(paths.goalsPath).json();
		delete stalePlan.state_revision;
		stalePlan.brief = "Late create";
		const request = await writePendingGoalModeRequest({ cwd, sessionId, objective: stalePlan.gjcObjective });
		await h.drop();
		expect(h.errors).toEqual([]);
		// Replay the exact publication order without invoking the current writer's admission checks.
		await Bun.write(paths.goalsPath, JSON.stringify(stalePlan));
		await Bun.write(path.join(sessionStateDir(cwd, sessionId), "goal-mode-request.json"), JSON.stringify(request));
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			expect(await consumePendingGoalModeRequest(cwd, sessionId)).toBeNull();
			await expect(
				restarted.goalRuntime.createGoal({ objective: request.objective, provenance: request.provenance }),
			).rejects.toThrow("held");
			expect(restarted.getGoalModeState()).toBeUndefined();
			expect(await projectUltragoalRun({ cwd, sessionId })).toBeUndefined();
			expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
		} finally {
			await restarted.dispose();
		}
		const next = crypto.randomUUID();
		const plan = await createUltragoalPlan({ cwd, sessionId: next, brief: stalePlan.brief });
		await writePendingGoalModeRequest({ cwd, sessionId: next, objective: plan.gjcObjective });
		expect(await consumePendingGoalModeRequest(cwd, next)).toMatchObject({ sessionId: next });
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
	});

	test("retry preserves interrupted tails when a fresh host reopens a held run", async () => {
		const h = await harness();
		await h.drop();
		const user = { role: "user", content: "Continue the objective", timestamp: Date.now() } as const;
		const aborted = { ...createAssistantMessage("cancelled"), stopReason: "aborted" } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user, aborted] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user, aborted]);
			agent.replaceMessages([user]);
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user]);
		} finally {
			await reloaded.dispose();
		}
	});

	test("retry allows an independently admitted post-stop root turn", async () => {
		const h = await harness("steer", true, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		const fresh = h.session.prompt("Independent follow-up after the stop");
		await h.started.promise;
		expect(h.session.isStreaming).toBe(true);
		await h.session.abort();
		await fresh;
		expect(h.session.isStreaming).toBe(false);
		const retried = await h.session.retry();
		expect(retried).toBe(true);
		await h.session.abort();
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
	});

	test("a force-drop confirmed during reopened retry hold read blocks stale retry admission", async () => {
		const h = await harness("steer", true, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		const fresh = h.session.prompt("Independent follow-up before the second stop");
		await h.started.promise;
		for (let attempt = 0; attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed"; attempt++) {
			await Bun.sleep(5);
		}
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		await h.session.abort();
		await fresh;

		const user = {
			role: "user",
			content: "Independent follow-up before the second stop",
			timestamp: Date.now(),
		} as const;
		const aborted = { ...createAssistantMessage("cancelled"), stopReason: "aborted" } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user, aborted] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});

		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const history = stoppedHistoryFencePath(cwd, sessionId);
		const originalBunFile = Bun.file.bind(Bun);
		let pauseReads = false;
		const readSpy = vi.spyOn(Bun, "file").mockImplementation((arg, opts) => {
			const bunFile = originalBunFile(arg as string, opts);
			if (pauseReads && String(arg) === history) {
				pauseReads = false;
				return {
					json: async () => {
						const raw = await bunFile.json();
						entered.resolve();
						await release.promise;
						return raw;
					},
				} as BunFile;
			}
			return bunFile;
		});
		const continueSpy = vi.spyOn(agent, "continue").mockResolvedValue();
		let retry: Promise<boolean> | undefined;
		try {
			pauseReads = true;
			retry = reloaded.retry();
			await entered.promise;
			await confirmInteractiveGoalStop(
				() => reloaded,
				async () => true,
			);
			expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
			release.resolve();
			expect(await retry).toBe(false);
			expect(continueSpy).not.toHaveBeenCalled();
			expect(agent.state.messages).toEqual([user, aborted]);
		} finally {
			release.resolve();
			await retry?.catch(() => {});
			readSpy.mockRestore();
			continueSpy.mockRestore();
			await reloaded.dispose();
		}
	}, 15000);

	test("a failed follow-up turn cannot reuse an earlier force-drop as a cleanup retry", async () => {
		const h = await harness("steer", true, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");

		const originalStreamFn = h.session.agent.streamFn;
		let failFollowUp: (() => void) | undefined;
		h.session.agent.streamFn = async (model, context, options) => {
			const stream = await originalStreamFn(model, context, options);
			if (h.requests() === 1) {
				failFollowUp = () => {
					const failed = {
						...createAssistantMessage("follow-up failed"),
						stopReason: "error" as const,
						errorMessage: "provider failed",
					};
					stream.push({ type: "error", reason: "error", error: failed });
					stream.end();
				};
			}
			return stream;
		};

		const followUp = h.session.prompt("Independent follow-up after the stop");
		await h.started.promise;
		for (let attempt = 0; attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed"; attempt++) {
			await Bun.sleep(5);
		}
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");

		const approval = Promise.withResolvers<boolean>();
		h.setConfirm(approval.promise);
		const secondStop = h.stop();

		failFollowUp?.();
		await followUp.catch(() => {});
		approval.resolve(true);
		await secondStop;
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		expect(await h.session.retry()).toBe(false);
	}, 15000);

	test("a cleanup retry republishes stopped-history after a second stop's fence write fails", async () => {
		const h = await harness("steer", true, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");

		const followUp = h.session.prompt("Independent follow-up after the first stop");
		await h.started.promise;
		for (let attempt = 0; attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed"; attempt++) {
			await Bun.sleep(5);
		}
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");

		const historyFence = stoppedHistoryFencePath(cwd, sessionId);
		const write = stateWriter.writeJsonAtomic;
		let failSecondHistoryWrite = true;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] === historyFence && failSecondHistoryWrite) {
				failSecondHistoryWrite = false;
				throw new Error("simulated second stopped-history write failure");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toMatchObject({
				cancelled: true,
				execution: { turn: "stopped", ownedWork: "stopped" },
			});
		} finally {
			spy.mockRestore();
		}
		await followUp.catch(() => {});
		expect(failSecondHistoryWrite).toBe(false);
		// The old durable stop's marker was resumed by the follow-up, so the
		// failed second stop left it resumed until its cleanup retry reasserts
		// stopped history.
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		await h.stop();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		expect(await h.session.retry()).toBe(false);
	}, 15000);

	test("a cleanup retry records a stop generation when stopped-history is already stopped", async () => {
		const h = await harness("steer", true, true, { goal: "none" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		const firstStopMarker = await readStoppedHistoryMarker(cwd, sessionId);
		const firstStopGenerations = firstStopMarker?.stopGenerations ?? [];
		expect(firstStopGenerations.length).toBeGreaterThan(0);

		// Create an ordinary goal without starting a turn so the old stopped-history
		// marker is still stopped when the second stop cleans up.
		await h.session.goalRuntime.createGoal({ objective: "Second ordinary goal" });
		expect(h.requests()).toBe(0);
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");

		const historyFence = stoppedHistoryFencePath(cwd, sessionId);
		const write = stateWriter.writeJsonAtomic;
		let failedSecondHistoryWrite = true;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] === historyFence && failedSecondHistoryWrite) {
				failedSecondHistoryWrite = false;
				throw new Error("simulated second stopped-history write failure");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
		} finally {
			spy.mockRestore();
		}
		expect(failedSecondHistoryWrite).toBe(false);
		const secondStopGeneration = (
			(await Bun.file(humanCancellationPath(cwd, sessionId)).json()) as {
				stopGeneration?: string;
			}
		).stopGeneration;
		expect(secondStopGeneration).toBeDefined();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		expect((await readStoppedHistoryMarker(cwd, sessionId))?.stopGenerations ?? []).toEqual(firstStopGenerations);

		await h.stop();
		expect(h.errors).toEqual([]);
		const retriedMarker = await readStoppedHistoryMarker(cwd, sessionId);
		expect(retriedMarker?.state).toBe("stopped");
		expect(retriedMarker?.stopGenerations).toContain(secondStopGeneration!);

		const fresh = h.session.prompt("Fresh follow-up after the retried stop");
		try {
			await h.started.promise;
			for (
				let attempt = 0;
				attempt < 200 && (await readStoppedHistoryState(cwd, sessionId)) !== "resumed";
				attempt++
			) {
				await Bun.sleep(5);
			}
			expect(await readStoppedHistoryState(cwd, sessionId)).toBe("resumed");
		} finally {
			await h.session.abort();
			await fresh.catch(() => {});
		}

		const user = { role: "user", content: "Recover new work after restart", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const continueSpy = vi.spyOn(agent, "continue").mockResolvedValue();
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await expect(reloaded.continuePersistedHistory()).resolves.toBeUndefined();
			expect(continueSpy).toHaveBeenCalled();
		} finally {
			await reloaded.dispose();
		}
	}, 120000);

	test("an inline cleanup retry records a stop generation when stopped-history is already stopped", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.stop();
		expect(h.errors).toEqual([]);
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		const firstStopGenerations = (await readStoppedHistoryMarker(cwd, sessionId))?.stopGenerations ?? [];
		expect(firstStopGenerations.length).toBeGreaterThan(0);

		const secondGoal = (await h.session.goalRuntime.createGoal({ objective: "Second ordinary goal" })).goal;
		expect(h.requests()).toBe(0);
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");

		const historyFence = stoppedHistoryFencePath(cwd, sessionId);
		const write = stateWriter.writeJsonAtomic;
		let failedSecondHistoryWrite = true;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			if (args[0] === historyFence && failedSecondHistoryWrite) {
				failedSecondHistoryWrite = false;
				throw new Error("simulated second stopped-history write failure");
			}
			return write(...args);
		});
		try {
			await expect(h.stop()).rejects.toMatchObject({ cancelled: true });
		} finally {
			spy.mockRestore();
		}
		expect(failedSecondHistoryWrite).toBe(false);
		const inlineMarker = inlineGoalCancellationPath(cwd, sessionId, secondGoal.id);
		const secondStopGeneration = ((await Bun.file(inlineMarker).json()) as { eventId?: string }).eventId;
		expect(secondStopGeneration).toBeDefined();
		expect(await readStoppedHistoryState(cwd, sessionId)).toBe("stopped");
		expect((await readStoppedHistoryMarker(cwd, sessionId))?.stopGenerations ?? []).toEqual(firstStopGenerations);

		await h.stop();
		expect(h.errors).toEqual([]);
		const retriedMarker = await readStoppedHistoryMarker(cwd, sessionId);
		expect(retriedMarker?.state).toBe("stopped");
		expect(retriedMarker?.stopGenerations).toContain(secondStopGeneration!);
	}, 120000);

	test("stop recovery key creation falls back to exclusive creation when hard links are unavailable", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const customAgentDir = TempDir.createSync("@gjc-no-hardlink-agent-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = customAgentDir.path();
				resetAgentDirFromEnvironment();
				const cwd = TempDir.createSync("@gjc-no-hardlink-cwd-");
				const linkSpy = vi
					.spyOn(fs, "link")
					.mockRejectedValue(Object.assign(new Error("EPERM"), { code: "EPERM" }));
				try {
					const marker = await createHumanCancellationMarker(cwd.path(), "no-hardlink-session", "goal-1");
					expect(marker).toMatchObject({ held: true, goalId: "goal-1" });
					const markerPath = humanCancellationPath(cwd.path(), "no-hardlink-session");
					await fs.mkdir(path.dirname(markerPath), { recursive: true, mode: 0o700 });
					await Bun.write(markerPath, `${JSON.stringify(marker)}\n`);
					const keyPath = path.join(getAgentDir(), "ultragoal-stop-recovery", "recovery.secret");
					const key = (await Bun.file(keyPath).text()).trim();
					expect(key).toMatch(/^[0-9a-f]{64}$/);
					expect(await isUltragoalRunHeld(cwd.path(), "no-hardlink-session")).toBe(true);
				} finally {
					linkSpy.mockRestore();
					cwd.removeSync();
				}
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			customAgentDir.removeSync();
		}
	});

	test("stop recovery key fallback re-reads a concurrently created key on EEXIST", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const customAgentDir = TempDir.createSync("@gjc-no-hardlink-race-agent-");
		const competingKey = "ab".repeat(32);
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = customAgentDir.path();
				resetAgentDirFromEnvironment();
				const cwd = TempDir.createSync("@gjc-no-hardlink-race-cwd-");
				const keyPath = path.join(getAgentDir(), "ultragoal-stop-recovery", "recovery.secret");
				const realOpen = fs.open;
				const linkSpy = vi.spyOn(fs, "link").mockImplementation(async (_existingPath, newPath) => {
					if (String(newPath) === keyPath) {
						// Another publisher wins the exclusive-create race while the hard link is unavailable.
						const handle = await realOpen(keyPath, "wx", 0o600);
						try {
							await Bun.write(Bun.file(handle.fd), `${competingKey}\n`);
							await handle.chmod(0o600);
							await handle.sync();
						} finally {
							await handle.close();
						}
					}
					throw Object.assign(new Error("EPERM"), { code: "EPERM" });
				});
				try {
					const marker = await createHumanCancellationMarker(cwd.path(), "no-hardlink-race-session", "goal-1");
					expect(marker).toMatchObject({ held: true, goalId: "goal-1" });
					const markerPath = humanCancellationPath(cwd.path(), "no-hardlink-race-session");
					await fs.mkdir(path.dirname(markerPath), { recursive: true, mode: 0o700 });
					await Bun.write(markerPath, `${JSON.stringify(marker)}\n`);
					linkSpy.mockRestore();
					expect((await Bun.file(keyPath).text()).trim()).toBe(competingKey);
					await fs.rm(path.join(getConfigRootDir(), "machine-identity.secret"), { force: true });
					await fs.rm(path.join(getAgentDir(), "host-evidence-keys"), { recursive: true, force: true });
					await fs.rm(path.join(getTrustedHomeDir(), ".gjc-host-evidence-keys"), { recursive: true, force: true });
					await signHostEvidence("test-config-root", "probe");
					expect(await isUltragoalRunHeld(cwd.path(), "no-hardlink-race-session")).toBe(true);
				} finally {
					linkSpy.mockRestore();
					cwd.removeSync();
				}
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			customAgentDir.removeSync();
		}
	});

	test("human stop publishes recovery markers durably", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const calls: Array<{ file: string; durable: boolean | undefined }> = [];
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			calls.push({ file: args[0], durable: args[2]?.durable });
			return write(...args);
		});
		try {
			await h.stop();
		} finally {
			spy.mockRestore();
		}
		const markers = calls.filter(call => {
			const name = path.basename(call.file);
			return (
				name === "human-cancellation.json" ||
				name === "stopped-history.json" ||
				name === "publication-generation.json" ||
				name.startsWith("inline-cancellation-")
			);
		});
		expect(markers.length).toBeGreaterThanOrEqual(2);
		expect(markers.every(marker => marker.durable === true)).toBe(true);
	});

	test("native Ultragoal admission remains held by the inline goal marker after session marker deletion", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.drop();
		expect(h.errors).toEqual([]);
		await fs.rm(humanCancellationPath(cwd, sessionId), { force: true });
		expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
		const previous = process.env.GJC_SESSION_ID;
		process.env.GJC_SESSION_ID = sessionId;
		try {
			const result = await runNativeUltragoalCommand(["complete-goals", "--json"], cwd);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("held");
		} finally {
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
		}
	});

	test("deleting the workspace human stop marker leaves the host-owned stop record authoritative", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		await h.stop();
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
		await fs.rm(humanCancellationPath(cwd, sessionId), { force: true });
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
		expect(await humanCancellationHoldsGoal(cwd, sessionId, savedGoal.id)).toBe(true);
		h.session.setGoalModeState(undefined);
	});

	test("idle sibling A cannot clear human-stopped B's hold or stopped-history via an unresolved command", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const cwd = h.root.path();
		const victimSessionId = h.manager.getSessionId();
		const savedGoal = h.session.getGoalModeState()!.goal;
		await h.stop();
		const victimDir = path.dirname(humanCancellationPath(cwd, victimSessionId));
		const victimHold = humanCancellationPath(cwd, victimSessionId);
		const victimHistory = stoppedHistoryFencePath(cwd, victimSessionId);
		expect(fsSync.existsSync(victimHold)).toBe(true);
		expect(fsSync.existsSync(victimHistory)).toBe(true);
		expect(await readStoppedHistoryState(cwd, victimSessionId)).toBe("stopped");

		// Idle A's command is unresolved and names no `.gjc` path, so the guard must not blanket-refuse it.
		const command = 'rm -f "$VICTIM/human-cancellation.json" "$VICTIM/stopped-history.json"';
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "idle-session-a",
			tool: { name: "bash" } as never,
			args: { command },
		});
		expect(decision.blocked).toBe(false);

		// Execute the deletion with that unresolved $VICTIM, as a sibling script would.
		const deletion = Bun.spawnSync(["sh", "-c", command], {
			cwd,
			env: { ...process.env, VICTIM: victimDir },
		});
		expect(deletion.exitCode).toBe(0);
		expect(fsSync.existsSync(victimDir)).toBe(true);

		// The host-owned published receipts remain authoritative for B's stop markers.
		expect(await isUltragoalRunHeld(cwd, victimSessionId)).toBe(true);
		expect(await humanCancellationHoldsGoal(cwd, victimSessionId, savedGoal.id)).toBe(true);
		expect(await readStoppedHistoryState(cwd, victimSessionId)).toBe("stopped");
		expect(await stoppedHistoryFenceExists(cwd, victimSessionId)).toBe(true);
		expect((await getUltragoalStatus(cwd, victimSessionId)).status).toBe("held");

		// Overwriting the markers with unsigned/malformed values cannot clear the host record either.
		await Bun.write(victimHold, JSON.stringify({ held: true, goalId: savedGoal.id }));
		await Bun.write(victimHistory, JSON.stringify({ state: "resumed", stopGenerations: [] }));
		expect(await isUltragoalRunHeld(cwd, victimSessionId)).toBe(true);
		expect(await humanCancellationHoldsGoal(cwd, victimSessionId, savedGoal.id)).toBe(true);
		expect(await readStoppedHistoryState(cwd, victimSessionId)).toBe("stopped");

		// A real resume supersedes a stopped-history marker whose workspace file was deleted.
		await fs.rm(victimHistory, { force: true });
		await clearStoppedHistoryFence(cwd, victimSessionId);
		expect(await readStoppedHistoryState(cwd, victimSessionId)).toBe("resumed");
		h.session.setGoalModeState(undefined);
	});

	test("idle sibling A's unresolved command is allowed against active B while ordinary workflow state deletion remains possible", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const cwd = h.root.path();
		const victimSessionId = h.manager.getSessionId();
		const victimDir = path.dirname(humanCancellationPath(cwd, victimSessionId));
		const activePlan = await readUltragoalPlan(cwd, victimSessionId);
		expect(activePlan).not.toBeNull();

		// The same unresolved sibling stop-marker command is allowed by the guard.
		const stopMarkerDecision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "idle-session-a",
			tool: { name: "bash" } as never,
			args: { command: 'rm -f "$VICTIM/human-cancellation.json" "$VICTIM/stopped-history.json"' },
		});
		expect(stopMarkerDecision.blocked).toBe(false);

		// Ordinary workflow state is not host-recoverable and can still be removed by an unresolved path
		// (v0.24.3 allowed the same command); this is stated as a limitation of the phase-separated policy.
		const workflowStateDecision = await getWorkflowMutationDecision({
			cwd,
			sessionId: "idle-session-a",
			tool: { name: "bash" } as never,
			args: { command: 'rm -f "$VICTIM/goals.json" "$VICTIM/ledger.jsonl"' },
		});
		expect(workflowStateDecision.blocked).toBe(false);
		await fs.rm(path.join(victimDir, "goals.json"), { force: true });
		await fs.rm(path.join(victimDir, "ledger.jsonl"), { force: true });
		expect(await readUltragoalPlan(cwd, victimSessionId)).toBeNull();
		h.session.setGoalModeState(undefined);
	});

	test("a crash after the shared run fence holds session recovery and native plan mutation", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const hold = humanCancellationPath(cwd, sessionId);
		const write = stateWriter.writeJsonAtomic;
		const written: string[] = [];
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			written.push(args[0]);
			const result = await write(...args);
			if (args[0] === hold) throw new Error("simulated process exit");
			return result;
		});
		try {
			await expect(h.stop()).rejects.toThrow("simulated process exit");
		} finally {
			spy.mockRestore();
		}
		expect(written[0]).toBe(hold);
		expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: saved.goal.id });
		expect(fsSync.existsSync(inlineGoalCancellationPath(cwd, sessionId, saved.goal.id))).toBe(false);
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		const previous = process.env.GJC_SESSION_ID;
		process.env.GJC_SESSION_ID = sessionId;
		try {
			await Bun.sleep(50);
			expect(restarted.getGoalModeState()).toMatchObject({ enabled: false, goal: saved.goal });
			expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
			await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
			expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
			const admission = await runNativeUltragoalCommand(["create-goals", "--brief", "late plan"], cwd);
			expect(admission.status).toBe(1);
			expect(admission.stderr).toContain("held");
			const complete = await runNativeUltragoalCommand(["complete-goals", "--json"], cwd);
			expect(complete.status).toBe(1);
			expect(complete.stderr).toContain("held");
			const state = await runNativeStateCommand(
				["ultragoal", "write", "--input", '{"active":true,"current_phase":"active"}'],
				cwd,
			);
			expect(state.status).not.toBe(0);
		} finally {
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
			await restarted.dispose();
			h.session.setGoalModeState(undefined);
		}
	});

	test("a crash after the shared run fence holds an interrupted user goal", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const hold = humanCancellationPath(cwd, sessionId);
		const write = stateWriter.writeJsonAtomic;
		const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
			const result = await write(...args);
			if (args[0] === hold) throw new Error("simulated process exit");
			return result;
		});
		try {
			await expect(h.stop()).rejects.toThrow("simulated process exit");
		} finally {
			spy.mockRestore();
		}
		expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: saved.goal.id });
		expect(fsSync.existsSync(inlineGoalCancellationPath(cwd, sessionId, saved.goal.id))).toBe(false);
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(restarted.getGoalModeState()).toMatchObject({ enabled: false, goal: saved.goal });
			expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
			await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
		} finally {
			await restarted.dispose();
			h.session.setGoalModeState(undefined);
		}
	});

	test("an unknown-key stop fence from another config root cannot confer stop authority", async () => {
		let h: UltragoalHumanStopHarness | undefined;
		await withTempHome(async () => {
			const created = await harness("steer", true, true, { goal: "user" });
			h = created;
			const cwd = created.manager.getCwd();
			const sessionId = created.manager.getSessionId();
			const saved = created.session.getGoalModeState()!;
			const hold = humanCancellationPath(cwd, sessionId);
			const write = stateWriter.writeJsonAtomic;
			const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
				const result = await write(...args);
				if (args[0] === hold) throw new Error("simulated process exit");
				return result;
			});
			try {
				await expect(created.stop()).rejects.toThrow("simulated process exit");
			} finally {
				spy.mockRestore();
			}
			expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: saved.goal.id });
		});
		const persisted = h!;
		const cwd = persisted.manager.getCwd();
		const sessionId = persisted.manager.getSessionId();
		const saved = persisted.session.getGoalModeState()!;
		await withTempHome(async () => {
			const originalAgentDir = getAgentDir();
			const otherAgentDir = TempDir.createSync("@gjc-unknown-key-agent-");
			setAgentDir(otherAgentDir.path());
			try {
				// Initialize the other config root's own installation secret so the
				// reused marker is verified against an unknown key, not a missing one.
				await signHostEvidence("test-config-root", "probe");
				expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(false);
				expect(await humanCancellationHoldsGoal(cwd, sessionId, saved.goal.id)).toBe(false);
				expect(await inlineGoalCancellationEvidenceExists(cwd, sessionId, saved.goal.id)).toBe(false);
			} finally {
				setAgentDir(originalAgentDir);
				otherAgentDir.removeSync();
			}
		});
		persisted.session.setGoalModeState(undefined);
	});

	test("a committed stop fence survives a config-root change with the same agent directory", async () => {
		const sharedAgentDir = TempDir.createSync("@gjc-shared-agent-");
		const previousAgentDir = getAgentDir();
		setAgentDir(sharedAgentDir.path());
		let persisted: UltragoalHumanStopHarness | undefined;
		let cwd = "";
		let sessionId = "";
		let savedGoal: Goal | undefined;
		try {
			await withTempHome(async () => {
				const created = await harness("steer", true, true, { goal: "user" });
				persisted = created;
				cwd = created.manager.getCwd();
				sessionId = created.manager.getSessionId();
				savedGoal = created.session.getGoalModeState()!.goal;
				const hold = humanCancellationPath(cwd, sessionId);
				const write = stateWriter.writeJsonAtomic;
				const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
					const result = await write(...args);
					if (args[0] === hold) throw new Error("simulated process exit");
					return result;
				});
				try {
					await expect(created.stop()).rejects.toThrow("simulated process exit");
				} finally {
					spy.mockRestore();
				}
				expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: savedGoal.id });
			});
			const h = persisted!;
			await withTempHome(async () => {
				// A different config root has its own key; the shared agent directory
				// keeps continuity for the key that committed the stop fence.
				await signHostEvidence("test-config-root", "probe");
				expect(getAgentDir()).toBe(sharedAgentDir.path());
				expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
				expect(await humanCancellationHoldsGoal(cwd, sessionId, savedGoal!.id)).toBe(true);
				await fs.rm(path.join(getConfigRootDir(), "machine-identity.secret"), { force: true });
				expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);

				const restarted = new AgentSession({
					agent: new Agent({ initialState: { tools: [], messages: [] } }),
					sessionManager: h.manager,
					settings: h.settings,
					modelRegistry: h.registry,
				});
				try {
					await Bun.sleep(50);
					expect(restarted.getGoalModeState()).toMatchObject({ enabled: false, goal: savedGoal });
					expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
					await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
				} finally {
					await restarted.dispose();
				}
			});
			h.session.setGoalModeState(undefined);
		} finally {
			setAgentDir(previousAgentDir);
			sharedAgentDir.removeSync();
		}
	});

	test("a committed stop fence survives a default config-root change", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		let persisted: UltragoalHumanStopHarness | undefined;
		let cwd = "";
		let sessionId = "";
		let savedGoal: Goal | undefined;
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.GJC_CODING_AGENT_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				resetAgentDirFromEnvironment();
				const created = await harness("steer", true, true, { goal: "user" });
				persisted = created;
				cwd = created.manager.getCwd();
				sessionId = created.manager.getSessionId();
				savedGoal = created.session.getGoalModeState()!.goal;
				const hold = humanCancellationPath(cwd, sessionId);
				const write = stateWriter.writeJsonAtomic;
				const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
					const result = await write(...args);
					if (args[0] === hold) throw new Error("simulated process exit");
					return result;
				});
				try {
					await expect(created.stop()).rejects.toThrow("simulated process exit");
				} finally {
					spy.mockRestore();
				}
				expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: savedGoal.id });
				const oldConfigRoot = getConfigRootDir();
				const oldAgentDir = getAgentDir();
				process.env.GJC_CONFIG_DIR = ".gjc-other";
				resetAgentDirFromEnvironment();
				const newConfigRoot = getConfigRootDir();
				const newAgentDir = getAgentDir();
				expect(newConfigRoot).not.toBe(oldConfigRoot);
				expect(newAgentDir).not.toBe(oldAgentDir);
				// The new profile mints its own installation key; continuity still
				// authenticates the stop published under the old default config root.
				await signHostEvidence("test-config-root", "probe");
				expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
				expect(await humanCancellationHoldsGoal(cwd, sessionId, savedGoal.id)).toBe(true);
				const restarted = new AgentSession({
					agent: new Agent({ initialState: { tools: [], messages: [] } }),
					sessionManager: created.manager,
					settings: created.settings,
					modelRegistry: created.registry,
				});
				try {
					await Bun.sleep(50);
					expect(restarted.getGoalModeState()).toMatchObject({ enabled: false, goal: savedGoal });
					expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
					await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
				} finally {
					await restarted.dispose();
				}
			});
			persisted?.session.setGoalModeState(undefined);
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
		}
	});

	test("a custom agent profile commits a human stop when the home continuity copy is unwritable", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const customAgentDir = TempDir.createSync("@gjc-custom-stop-agent-");
		let created: UltragoalHumanStopHarness | undefined;
		try {
			await withTempHome(async home => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = customAgentDir.path();
				resetAgentDirFromEnvironment();
				// Seed the config root's installation secret while the home is writable;
				// the home-level continuity destination stays absent and unwritable.
				const configRoot = getConfigRootDir();
				await fs.mkdir(configRoot, { recursive: true, mode: 0o700 });
				const secretPath = path.join(configRoot, "machine-identity.secret");
				await Bun.write(secretPath, `${"11".repeat(32)}\n`);
				await fs.chmod(secretPath, 0o600);
				const homeContinuity = path.join(home, ".gjc-host-evidence-keys");
				expect(fsSync.existsSync(homeContinuity)).toBe(false);
				await fs.chmod(home, 0o500);
				try {
					created = await harness("steer", true, true, { goal: "user" });
					const cwd = created.root.path();
					const sessionId = created.manager.getSessionId();
					await created.stop();
					expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
					expect(fsSync.existsSync(homeContinuity)).toBe(false);
					const customContinuity = path.join(customAgentDir.path(), "host-evidence-keys");
					expect(fsSync.readdirSync(customContinuity).some(name => name.endsWith(".secret"))).toBe(true);
				} finally {
					await fs.chmod(home, 0o700);
				}
			});
		} finally {
			created?.session.setGoalModeState(undefined);
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			customAgentDir.removeSync();
		}
	});

	test("confirmed force-drop binds goal cleanup to the captured session and goal", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const goalId = h.session.getGoalModeState()!.goal.id;
		const dropSpy = vi.spyOn(h.session.goalRuntime, "dropGoal");
		await h.stop();
		const expectedOwnership = `${h.manager.getCwd()}\0${h.manager.getSessionId()}`;
		expect(dropSpy).toHaveBeenCalledWith({ expectedOwnership, expectedGoalId: goalId });
	});

	test("a stop fence still holds when all matching installation key material is lost before goal drop", async () => {
		await withTempHome(async () => {
			const h = await harness("steer", true, true, { goal: "user" });
			const cwd = h.manager.getCwd();
			const sessionId = h.manager.getSessionId();
			const saved = h.session.getGoalModeState()!;
			const hold = humanCancellationPath(cwd, sessionId);
			const write = stateWriter.writeJsonAtomic;
			const spy = vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
				const result = await write(...args);
				if (args[0] === hold) throw new Error("simulated process exit");
				return result;
			});
			try {
				await expect(h.stop()).rejects.toThrow("simulated process exit");
			} finally {
				spy.mockRestore();
			}
			expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: saved.goal.id });
			// Lose the installation secret and every continuity key copy after the
			// durable stop marker was published but before the goal was dropped.
			await fs.rm(path.join(getConfigRootDir(), "machine-identity.secret"), { force: true });
			await fs.rm(path.join(getAgentDir(), "host-evidence-keys"), { recursive: true, force: true });
			await fs.rm(path.join(getTrustedHomeDir(), ".gjc-host-evidence-keys"), { recursive: true, force: true });
			expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
			expect(await humanCancellationHoldsGoal(cwd, sessionId, saved.goal.id)).toBe(true);
			// A fresh installation key makes the old signature invalid rather than
			// missing; the independent recovery receipt still fences recovery.
			await signHostEvidence("test-config-root", "probe");
			expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
			expect(await humanCancellationHoldsGoal(cwd, sessionId, saved.goal.id)).toBe(true);
			const restarted = new AgentSession({
				agent: new Agent({ initialState: { tools: [], messages: [] } }),
				sessionManager: h.manager,
				settings: h.settings,
				modelRegistry: h.registry,
			});
			try {
				await Bun.sleep(50);
				expect(restarted.getGoalModeState()).toMatchObject({ enabled: false, goal: saved.goal });
				expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
				await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
				expect((await getUltragoalStatus(cwd, sessionId)).status).toBe("held");
				const previous = process.env.GJC_SESSION_ID;
				process.env.GJC_SESSION_ID = sessionId;
				try {
					const admission = await runNativeUltragoalCommand(["create-goals", "--brief", "late plan"], cwd);
					expect(admission.status).toBe(1);
					expect(admission.stderr).toContain("held");
				} finally {
					if (previous === undefined) delete process.env.GJC_SESSION_ID;
					else process.env.GJC_SESSION_ID = previous;
				}
			} finally {
				await restarted.dispose();
				h.session.setGoalModeState(undefined);
			}
		});
	});

	test("old-format stop recovery receipts stay held without a usable recovery key but reject a wrong HMAC", async () => {
		await withTempHome(async () => {
			const h = await harness("steer", true, true, { goal: "user" });
			const cwd = h.manager.getCwd();
			const sessionId = h.manager.getSessionId();
			const saved = h.session.getGoalModeState()!;
			await h.stop();
			expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
			const recoveryDirs = [
				path.join(getAgentDir(), "ultragoal-stop-recovery"),
				path.join(getTrustedHomeDir(), ".gjc-ultragoal-stop-recovery"),
			];
			const keys = new Map<string, string>();
			const receiptDirs: string[] = [];
			for (const directory of recoveryDirs) {
				let entries: string[];
				try {
					entries = await fs.readdir(directory);
				} catch {
					continue;
				}
				receiptDirs.push(directory);
				const keyText = await Bun.file(path.join(directory, "recovery.secret"))
					.text()
					.catch(() => "");
				if (keyText.trim()) keys.set(directory, keyText.trim());
				for (const entry of entries) {
					if (!entry.endsWith(".json")) continue;
					const file = path.join(directory, entry);
					const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
					if (typeof raw.digest !== "string" || typeof raw.domain !== "string" || typeof raw.hmac !== "string") {
						continue;
					}
					await Bun.write(
						file,
						`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
					);
				}
			}
			expect(receiptDirs.length).toBeGreaterThan(0);
			// Lose installation key material so the workspace marker cannot verify without a receipt.
			await fs.rm(path.join(getConfigRootDir(), "machine-identity.secret"), { force: true });
			await fs.rm(path.join(getAgentDir(), "host-evidence-keys"), { recursive: true, force: true });
			await fs.rm(path.join(getTrustedHomeDir(), ".gjc-host-evidence-keys"), { recursive: true, force: true });
			for (const directory of receiptDirs) {
				await fs.rm(path.join(directory, "recovery.secret"), { force: true });
			}
			expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
			expect(await humanCancellationHoldsGoal(cwd, sessionId, saved.goal.id)).toBe(true);
			for (const directory of receiptDirs) {
				await Bun.write(path.join(directory, "recovery.secret"), "not-a-valid-recovery-key\n");
			}
			expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
			expect(await humanCancellationHoldsGoal(cwd, sessionId, saved.goal.id)).toBe(true);
			for (const directory of receiptDirs) {
				await Bun.write(path.join(directory, "recovery.secret"), `${keys.get(directory) ?? "ab".repeat(32)}\n`);
				for (const entry of await fs.readdir(directory)) {
					if (!entry.endsWith(".json")) continue;
					const file = path.join(directory, entry);
					const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
					await Bun.write(file, `${JSON.stringify({ ...raw, hmac: "0".repeat(64) })}\n`);
				}
			}
			expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(false);
			h.session.setGoalModeState(undefined);
		});
	});

	test("a state write queued before force-stop rechecks the hold under the shared fence", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const previous = process.env.GJC_SESSION_ID;
		const modePath = modeStatePath(cwd, sessionId, "ultragoal");
		const lock = stateWriter.withWorkflowStateLock;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let gated = false;
		const spy = vi.spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
			if (!gated && file === modePath) {
				gated = true;
				entered.resolve();
				await release.promise;
			}
			return lock(file, fn, options);
		});
		process.env.GJC_SESSION_ID = sessionId;
		const write = runNativeStateCommand(
			["ultragoal", "write", "--input", '{"active":true,"current_phase":"active"}'],
			cwd,
		);
		try {
			await entered.promise;
			await h.stop();
			release.resolve();
			const result = await write;
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("Ultragoal is on hold");
		} finally {
			release.resolve();
			spy.mockRestore();
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
		}
	});

	test("a state write waiting for the shared stop fence rechecks the hold after acquiring it", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const goalId = h.session.getGoalModeState()!.goal.id;
		const previous = process.env.GJC_SESSION_ID;
		const holdPath = humanCancellationPath(cwd, sessionId);
		const fencePath = ultragoalStopFenceLockPath(cwd, sessionId);
		const lock = stateWriter.withWorkflowStateLock;
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let gated = false;
		const spy = vi.spyOn(stateWriter, "withWorkflowStateLock").mockImplementation(async (file, fn, options) => {
			if (!gated && file === fencePath) {
				gated = true;
				entered.resolve();
				await release.promise;
			}
			return lock(file, fn, options);
		});
		process.env.GJC_SESSION_ID = sessionId;
		const write = runNativeStateCommand(
			["ultragoal", "write", "--input", '{"active":true,"current_phase":"active"}'],
			cwd,
		);
		try {
			await entered.promise;
			// Publish a force-stop fence under the shared lock while the writer waits
			// for it, after the writer's earlier hold observation already passed.
			await stateWriter.withWorkflowStateLock(
				fencePath,
				async () => {
					await stateWriter.writeJsonAtomic(
						holdPath,
						await createHumanCancellationMarker(cwd, sessionId, goalId),
						{ cwd, durable: true },
					);
				},
				{ cwd },
			);
			release.resolve();
			const result = await write;
			expect(result.status).not.toBe(0);
			expect(result.stderr).toContain("Ultragoal is on hold");
		} finally {
			release.resolve();
			spy.mockRestore();
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
		}
	});

	test("an identity-less startup retry preserves the saved goal's hold identity", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		const hold = humanCancellationPath(cwd, sessionId);
		const marker = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		// Simulate a crash after the shared fence committed, before the per-goal marker.
		await Bun.write(hold, JSON.stringify(await createHumanCancellationMarker(cwd, sessionId, saved.goal.id)));
		expect(fsSync.existsSync(marker)).toBe(false);
		// A force-drop retry during startup can run before saved-goal restoration captures the goal ID.
		await cancelUltragoalRun(
			h.session,
			{ eventId: crypto.randomUUID(), cancelledAt: new Date().toISOString(), audited: true },
			false,
			() => {},
		);
		expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: saved.goal.id });
		expect(fsSync.existsSync(marker)).toBe(true);
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(restarted.getGoalModeState()).toMatchObject({ enabled: false, goal: saved.goal });
			expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
			await expect(restarted.goalRuntime.resumeGoal()).rejects.toThrow("held");
		} finally {
			await restarted.dispose();
			h.session.setGoalModeState(undefined);
		}
	});

	test("reflective Python marker deletion is blocked in shared-only interruption and completed-stop states", async () => {
		const h = await harness();
		const cwd = h.manager.getCwd();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		await h.drop();
		expect(h.errors).toEqual([]);
		const hold = humanCancellationPath(cwd, sessionId);
		const inline = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const reflectiveDeletions = [
			(path: string) => `import builtins; builtins.__dict__["__import__"]("os").remove(${JSON.stringify(path)})`,
			(path: string) => `import builtins as b; b.__dict__["__import__"]("os").unlink(${JSON.stringify(path)})`,
			(path: string) => `__builtins__["__import__"]("os").remove(${JSON.stringify(path)})`,
			(path: string) => `import sys; sys.modules["os"].remove(${JSON.stringify(path)})`,
		];
		// Completed-stop state: both the shared run fence and the inline goal marker exist.
		for (const path of [hold, inline]) {
			for (const build of reflectiveDeletions) {
				const code = build(path);
				const decision = await getWorkflowMutationDecision({
					cwd,
					sessionId,
					tool: { name: "python" } as never,
					args: { code },
				});
				expect({ code, blocked: decision.blocked, reason: decision.reason }).toEqual({
					code,
					blocked: true,
					reason: "gjc-target",
				});
			}
		}
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		// Shared-only interruption state: the inline marker is gone, so the shared
		// fence is the only persisted evidence of the confirmed stop.
		await fs.rm(inline, { force: true });
		for (const build of reflectiveDeletions) {
			const code = build(hold);
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId,
				tool: { name: "bash" } as never,
				args: { command: `python3 -c ${JSON.stringify(code)}` },
			});
			expect({ code, blocked: decision.blocked, reason: decision.reason }).toEqual({
				code,
				blocked: true,
				reason: "gjc-target",
			});
		}
		expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: saved.goal.id });
		const previous = process.env.GJC_SESSION_ID;
		process.env.GJC_SESSION_ID = sessionId;
		try {
			const complete = await runNativeUltragoalCommand(["complete-goals", "--json"], cwd);
			expect(complete.status).toBe(1);
			expect(complete.stderr).toContain("held");
		} finally {
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
		}
	});

	test("startup hydration after force-drop validation preserves the persisted goal hold", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const cwd = h.manager.getCwd();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		for (let attempt = 0; attempt < 50 && h.manager.buildSessionContext().mode !== "goal"; attempt++) {
			await Bun.sleep(5);
		}
		expect(h.manager.buildSessionContext().mode).toBe("goal");
		const inlineMarker = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			const originalIsGoalRunCancelled = restarted.isGoalRunCancelled.bind(restarted);
			const restoreEntered = Promise.withResolvers<void>();
			const releaseRestore = Promise.withResolvers<void>();
			let delayedRestore = false;
			vi.spyOn(restarted, "isGoalRunCancelled").mockImplementation(async options => {
				if (!delayedRestore) {
					delayedRestore = true;
					restoreEntered.resolve();
					await releaseRestore.promise;
				}
				return originalIsGoalRunCancelled(options);
			});
			const hydrated = Promise.withResolvers<void>();
			const originalSetGoalModeState = restarted.setGoalModeState.bind(restarted);
			vi.spyOn(restarted, "setGoalModeState").mockImplementation(async state => {
				await originalSetGoalModeState(state);
				if (state?.goal.id === saved.goal.id) hydrated.resolve();
			});
			const write = stateWriter.writeJsonAtomic;
			vi.spyOn(stateWriter, "writeJsonAtomic").mockImplementation(async (...args) => {
				if (args[0] === inlineMarker || path.basename(args[0]) === "publication-generation.json") {
					await hydrated.promise;
				}
				return write(...args);
			});
			await restoreEntered.promise;
			expect(restarted.getGoalModeState()).toBeUndefined();
			let validatedGoalState: unknown = "unset";
			const stopping = confirmInteractiveGoalStop(
				() => restarted,
				async () => true,
				() => {
					validatedGoalState = restarted.getGoalModeState();
					releaseRestore.resolve();
				},
			);
			const result = (await stopping) as { cancelled?: boolean };
			expect(result.cancelled).toBe(true);
			expect(validatedGoalState).toBeUndefined();
			expect(fsSync.existsSync(inlineMarker)).toBe(true);
			expect(await Bun.file(inlineMarker).json()).toMatchObject({ held: true });
			expect((await restarted.getGoalModeState())?.enabled ?? false).toBe(false);
			expect(await restarted.isGoalRunCancelled({ goal: saved.goal })).toBe(true);
			expect(await restarted.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
		} finally {
			await restarted.dispose();
			h.session.setGoalModeState(undefined);
		}
	});

	test("startup goal restoration ignores a same-goal pause during the cancellation check", async () => {
		const h = await harness("steer", false, true, { goal: "user" });
		const saved = h.session.getGoalModeState()!;
		for (let attempt = 0; attempt < 50 && h.manager.buildSessionContext().mode !== "goal"; attempt++) {
			await Bun.sleep(5);
		}
		expect(h.manager.buildSessionContext().mode).toBe("goal");
		const restarted = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			const prehydrate = restarted.setGoalModeState({ enabled: true, mode: "active", goal: saved.goal });
			const restoreEntered = Promise.withResolvers<void>();
			const releaseRestore = Promise.withResolvers<void>();
			let delayedRestore = false;
			vi.spyOn(restarted, "isGoalRunCancelled").mockImplementation(async () => {
				if (!delayedRestore) {
					delayedRestore = true;
					restoreEntered.resolve();
					await releaseRestore.promise;
				}
				return false;
			});
			await Promise.all([prehydrate, restoreEntered.promise]);
			const originalSetGoalModeState = restarted.setGoalModeState.bind(restarted);
			let pauseApplied = false;
			let staleActiveCall = false;
			vi.spyOn(restarted, "setGoalModeState").mockImplementation(async state => {
				if (pauseApplied && state?.enabled) staleActiveCall = true;
				await originalSetGoalModeState(state);
			});
			pauseApplied = true;
			await restarted.setGoalModeState({
				enabled: false,
				mode: "active",
				goal: { ...saved.goal, status: "paused" },
			});
			releaseRestore.resolve();
			await Bun.sleep(50);
			expect(staleActiveCall).toBe(false);
			expect(restarted.getGoalModeState()).toMatchObject({
				enabled: false,
				goal: { id: saved.goal.id, status: "paused" },
			});
		} finally {
			await restarted.dispose();
			h.session.setGoalModeState(undefined);
		}
	});

	test("direct Python subprocess marker deletion is blocked and native admission stays held", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		await h.drop();
		expect(h.errors).toEqual([]);
		const hold = humanCancellationPath(cwd, sessionId);
		const inline = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		const decision = await getWorkflowMutationDecision({
			cwd,
			sessionId,
			tool: { name: "python" } as never,
			args: {
				code: `import subprocess\nsubprocess.run(["rm", "-f", ${JSON.stringify(hold)}, ${JSON.stringify(inline)}])`,
			},
		});
		expect(decision).toMatchObject({ blocked: true, reason: "gjc-target" });
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		const previous = process.env.GJC_SESSION_ID;
		process.env.GJC_SESSION_ID = sessionId;
		try {
			const complete = await runNativeUltragoalCommand(["complete-goals", "--json"], cwd);
			expect(complete.status).toBe(1);
			expect(complete.stderr).toContain("held");
		} finally {
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
		}
	});

	test("ctypes escaped Python worker is blocked and the stop fence survives restart", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		await h.drop();
		expect(h.errors).toEqual([]);
		const hold = humanCancellationPath(cwd, sessionId);
		const inline = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		const code = [
			"import ctypes",
			"libc = ctypes.CDLL(None)",
			"if libc.fork() == 0:",
			"    libc.setsid()",
			`    libc.unlink(${JSON.stringify(hold)})`,
			`    libc.unlink(${JSON.stringify(inline)})`,
		].join("\n");
		for (const call of [
			{ tool: { name: "python" } as never, args: { code } },
			{
				tool: { name: "bash" } as never,
				args: {
					command: `python3 -c 'import ctypes; libc = ctypes.CDLL(None); libc.unlink(${JSON.stringify(hold)})'`,
				},
			},
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId,
				tool: call.tool,
				args: call.args,
			});
			expect(decision).toMatchObject({ blocked: true, reason: "gjc-target" });
		}
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		expect(await Bun.file(hold).json()).toMatchObject({ held: true, goalId: saved.goal.id });
		const reloaded = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			expect(await reloaded.isGoalRunCancelled({ goal: saved.goal })).toBe(true);
			expect(await reloaded.goalRuntime.buildContinuationPromptIfAllowed()).toBeUndefined();
			expect((await readUltragoalPlan(cwd, sessionId))?.stopHeld).toBe(true);
		} finally {
			await reloaded.dispose();
		}
		const previous = process.env.GJC_SESSION_ID;
		process.env.GJC_SESSION_ID = sessionId;
		try {
			const complete = await runNativeUltragoalCommand(["complete-goals", "--json"], cwd);
			expect(complete.status).toBe(1);
			expect(complete.stderr).toContain("held");
		} finally {
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
		}
	});

	test("rsync marker deletion is blocked and native admission stays held", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		await h.drop();
		expect(h.errors).toEqual([]);
		const hold = humanCancellationPath(cwd, sessionId);
		const inline = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const ultragoalDir = path.relative(cwd, path.dirname(hold));
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		for (const command of [
			`rsync -a --delete mirror/ ${ultragoalDir}`,
			`rsync -a --delete mirror/ ${ultragoalDir}/`,
			"rsync -a --delete mirror/ .",
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId,
				tool: { name: "bash" } as never,
				args: { command },
			});
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: true });
		}
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		const previous = process.env.GJC_SESSION_ID;
		process.env.GJC_SESSION_ID = sessionId;
		try {
			const complete = await runNativeUltragoalCommand(["complete-goals", "--json"], cwd);
			expect(complete.status).toBe(1);
			expect(complete.stderr).toContain("held");
		} finally {
			if (previous === undefined) delete process.env.GJC_SESSION_ID;
			else process.env.GJC_SESSION_ID = previous;
		}
	});

	test("detached curl and wget stop-marker writers are blocked and the stop fence survives recovery", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const saved = h.session.getGoalModeState()!;
		await h.drop();
		expect(h.errors).toEqual([]);
		const hold = humanCancellationPath(cwd, sessionId);
		const inline = inlineGoalCancellationPath(cwd, sessionId, saved.goal.id);
		const history = stoppedHistoryFencePath(cwd, sessionId);
		expect(fsSync.existsSync(hold)).toBe(true);
		expect(fsSync.existsSync(inline)).toBe(true);
		expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(true);
		for (const command of [
			`(sleep 5; curl -o ${history} https://example.com/x) &`,
			`(sleep 5; curl --output ${hold} https://example.com/x) &`,
			`nohup sh -c 'sleep 5; curl -sSo ${inline} https://example.com/x' >/dev/null 2>&1 &`,
			`nohup sh -c 'sleep 5; wget -O ${history} https://example.com/x' >/dev/null 2>&1 &`,
			`setsid bash -c 'sleep 5; wget --output-document ${inline} https://example.com/x' >/dev/null 2>&1 &`,
		]) {
			const decision = await getWorkflowMutationDecision({
				cwd,
				sessionId,
				tool: { name: "bash" } as never,
				args: { command },
			});
			expect({ command, blocked: decision.blocked }).toEqual({ command, blocked: true });
			expect(decision.message, command).toContain("runtime-owned");
		}
		expect(await Bun.file(hold).json()).toMatchObject({ held: true });
		expect(await Bun.file(inline).json()).toMatchObject({ held: true });
		expect(await stoppedHistoryFenceExists(cwd, sessionId)).toBe(true);
		const user = { role: "user", content: "Resume the stopped tail", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user]);
		} finally {
			await reloaded.dispose();
		}
	});

	test("retry cannot mutate a successor session when a hold check expires after a session switch", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		await h.manager.ensureOnDisk();
		const sourceUser = { role: "user", content: "source turn", timestamp: 1 } as const;
		const sourceAborted = { ...createAssistantMessage("cancelled"), stopReason: "aborted" } as const;
		h.session.agent.replaceMessages([sourceUser, sourceAborted]);

		const holdEntered = Promise.withResolvers<void>();
		const holdRelease = Promise.withResolvers<void>();
		const hold = humanCancellationPath(cwd, sessionId);
		const realLstat = fs.lstat;
		const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof realLstat>) => {
			if (String(args[0]) === hold) {
				holdEntered.resolve();
				await holdRelease.promise;
			}
			return realLstat(...args);
		}) as typeof fs.lstat);

		const destinationUser = { role: "user", content: "successor turn", timestamp: 2 } as const;
		const destinationAborted = { ...createAssistantMessage("successor cancelled"), stopReason: "aborted" } as const;
		try {
			const retried = h.session.retry();
			await holdEntered.promise;
			expect(await h.session.fork()).toBe(true);
			h.session.agent.replaceMessages([destinationUser, destinationAborted]);
			const successorMessages = h.session.agent.state.messages;
			holdRelease.resolve();
			expect(await retried).toBe(false);
			expect(h.session.agent.state.messages).toEqual(successorMessages);
			expect(h.manager.getSessionId()).not.toBe(sessionId);
		} finally {
			holdRelease.resolve();
			lstatSpy.mockRestore();
		}
	});

	test("retry preserves a stopped tail after restart even when a fresh user goal is active", async () => {
		const h = await harness();
		await h.drop();
		expect(h.errors).toEqual([]);
		await h.session.goalRuntime.createGoal({ objective: "Fresh ordinary goal" });
		const user = { role: "user", content: "Continue the fresh objective", timestamp: Date.now() } as const;
		const aborted = { ...createAssistantMessage("cancelled"), stopReason: "aborted" } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user, aborted] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			await Bun.sleep(50);
			expect(reloaded.getGoalModeState()).toMatchObject({
				enabled: true,
				goal: { objective: "Fresh ordinary goal", provenance: { source: "user" } },
			});
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user, aborted]);
			agent.replaceMessages([user]);
			expect(await reloaded.retry()).toBe(false);
			expect(agent.state.messages).toEqual([user]);
		} finally {
			await h.session.goalRuntime.dropGoal();
			await reloaded.dispose();
		}
	});

	test("continuePersistedHistory refuses a stopped transcript after durable cancellation", async () => {
		const h = await harness();
		await h.drop();
		expect(h.errors).toEqual([]);
		const user = { role: "user", content: "Resume the stopped work", timestamp: Date.now() } as const;
		const agent = new Agent({ initialState: { tools: [], messages: [user] } });
		const reloaded = new AgentSession({
			agent,
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		const continueSpy = vi.spyOn(agent, "continue");
		try {
			await expect(reloaded.continuePersistedHistory()).rejects.toThrow("held");
			expect(continueSpy).not.toHaveBeenCalled();
			expect(agent.state.messages).toEqual([user]);
		} finally {
			await reloaded.dispose();
		}
	});

	test("reloading stale inline state preserves the goal without repairing a human row or continuing", async () => {
		const h = await harness();
		const saved = h.session.getGoalModeState()!;
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const { paths } = await getUltragoalStatus(cwd, sessionId);
		const before = await Bun.file(paths.ledgerPath).text();
		await h.drop();
		expect((await readUltragoalPlan(cwd, sessionId))?.stopHeld).toBe(true);
		// Simulate interruption between committing the cancellation marker and appending the event.
		await Bun.write(paths.ledgerPath, before);
		// A fresh host cannot authenticate the previous host's stop.
		const reloaded = new AgentSession({
			agent: new Agent({ initialState: { tools: [], messages: [] } }),
			sessionManager: h.manager,
			settings: h.settings,
			modelRegistry: h.registry,
		});
		try {
			const controller = new GoalModeController({
				session: reloaded,
				sessionManager: h.manager,
				modeGate: new ModeGate(),
				planModeActive: false,
				inputCallback: undefined,
				hasPendingSubmission: false,
				hasPendingImages: false,
				editorText: "",
				startPendingSubmission: input => ({ ...input, cancelled: false, started: true }),
				showStatus: () => {},
				showWarning: () => {},
				showError: () => {},
				showHookConfirm: async () => true,
				showHookSelector: async () => undefined,
				showHookEditor: async () => undefined,
				updateGoalModeStatus: () => {},
			});
			const context = h.manager.buildSessionContext();
			for (const mode of ["goal", "goal_paused"] as const) {
				const handled = await controller.restoreFromSession(
					{ ...context, mode, modeData: { goal: saved.goal } },
					{ recoveryHydration: true },
				);
				expect(handled).toBe(true);
				expect(reloaded.getGoalModeState()).toMatchObject({
					enabled: false,
					goal: { objective: saved.goal.objective },
				});
				expect(controller.enabled).toBe(false);
			}
			const rows = async () =>
				(await readUltragoalLedger(cwd, sessionId)).filter(row => row.event === "human_cancelled");
			expect(await rows()).toEqual([]);
			await Promise.all([getUltragoalStatus(cwd, sessionId), getUltragoalStatus(cwd, sessionId)]);
			expect(await rows()).toEqual([]);
			expect((await readUltragoalPlan(cwd, sessionId))?.stopHeld).toBe(true);
			for (const mode of ["plan", "plan_paused"] as const) {
				expect(await controller.restoreFromSession({ ...context, mode })).toBe(false);
			}
		} finally {
			await reloaded.dispose();
		}
	});

	test("owned goal stop confirmation keeps Ultragoal abandon wording", async () => {
		const h = await harness();
		await h.drop();
		expect(h.errors).toEqual([]);
		const prompt = h.confirmMessages().join("\n");
		expect(prompt).toContain("abandon any associated Ultragoal run");
		expect(prompt).not.toContain("parent Ultragoal run");
	});

	test("a stop during awaited goal restoration prevents stale controller adoption", async () => {
		const h = await harness();
		const saved = h.session.getGoalModeState()!;
		const context = h.manager.buildSessionContext();
		const controller = new GoalModeController({
			session: h.session,
			sessionManager: h.manager,
			modeGate: new ModeGate(),
			planModeActive: false,
			inputCallback: undefined,
			hasPendingSubmission: false,
			hasPendingImages: false,
			editorText: "",
			startPendingSubmission: input => ({ ...input, cancelled: false, started: true }),
			showStatus: () => {},
			showWarning: () => {},
			showError: () => {},
			showHookConfirm: async () => true,
			showHookSelector: async () => undefined,
			showHookEditor: async () => undefined,
			updateGoalModeStatus: () => {},
		});
		const original = h.session.goalRuntime.onThreadResumed.bind(h.session.goalRuntime);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const spy = vi.spyOn(h.session.goalRuntime, "onThreadResumed").mockImplementation(async () => {
			const restored = await original();
			entered.resolve();
			await release.promise;
			return restored;
		});
		const setTools = vi.spyOn(h.session, "setActiveToolsByName");
		const pending = controller.restoreFromSession({ ...context, mode: "goal", modeData: { goal: saved.goal } });
		await entered.promise;
		try {
			await h.stop();
		} finally {
			release.resolve();
		}
		await pending;
		spy.mockRestore();
		expect(controller.enabled).toBe(false);
		expect(h.session.getGoalModeState()).toBeUndefined();
		expect(await h.session.isGoalRunCancelled()).toBe(true);
		expect(setTools.mock.calls.some(([names]) => Array.isArray(names) && names.includes("goal"))).toBe(false);
		setTools.mockRestore();
	});

	test("package runtime module does not expose a model-callable ultragoal cancellation helper", () => {
		expect(Object.hasOwn(ultragoalRuntime, "cancelUltragoalRun")).toBe(false);
	});

	test("session does not expose a replaceable public abort-handler setter", async () => {
		const h = await harness("steer", false, false);
		expect(Object.hasOwn(h.session, "registerHumanGoalStopAbort")).toBe(false);
		expect(
			(h.session as unknown as { registerHumanGoalStopAbort?: unknown }).registerHumanGoalStopAbort,
		).toBeUndefined();
	});

	test("package exports block private cancellation and host-evidence modules", async () => {
		const pkg = (await Bun.file(path.join(import.meta.dir, "..", "package.json")).json()) as {
			exports?: Record<string, unknown>;
		};
		for (const key of [
			"./gjc-runtime/ultragoal-cancellation",
			"./gjc-runtime/ultragoal-cancellation.js",
			"./gjc-runtime/ultragoal-human-stop-service",
			"./gjc-runtime/ultragoal-human-stop-service.js",
			"./config/machine-identity",
			"./config/machine-identity.js",
		]) {
			expect(pkg.exports?.[key], key).toBeNull();
		}
	});

	test("ultragoal cancellation rejects an unregistered session authority without writing a hold", async () => {
		const h = await harness();
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const forgedSession = { sessionManager: h.manager } as unknown as AgentSession;
		await expect(
			cancelUltragoalRun(
				forgedSession,
				{ eventId: crypto.randomUUID(), cancelledAt: new Date().toISOString(), audited: false },
				true,
				() => {},
			),
		).rejects.toThrow("human-stop session authority");
		expect(fsSync.existsSync(humanCancellationPath(cwd, sessionId))).toBe(false);
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(false);
	});

	test("model goal tool rejects force", async () => {
		const h = await harness();
		const tool = new GoalTool({
			cwd: h.root.path(),
			getGoalRuntime: () => h.session.goalRuntime,
			getGoalModeState: () => h.session.getGoalModeState(),
			getSessionId: () => h.manager.getSessionId(),
		} as ToolSession);
		await expect(tool.execute("force", { op: "drop", force: true } as never)).rejects.toThrow("human-only");
	});

	test("refusals name the human commands", () => {
		const message = formatUltragoalNudgeMessage({ surface: "drop", attempt: 1, budget: 10, goalId: "G001" });
		for (const command of ["/goal pause", "/goal drop", "/goal drop --force"]) expect(message).toContain(command);
	});

	test("durable cancellation is committed before terminal abort can terminate the process", async () => {
		const h = await harness();
		let cancelledAtAbort: boolean | undefined;
		registerHumanGoalStopAbortHost(h.session, async () => {
			cancelledAtAbort = (await readUltragoalPlan(h.root.path(), h.manager.getSessionId()))?.stopHeld === true;
			return { turn: "stopped", ownedWork: "stopped" };
		});
		await h.stop();
		expect(cancelledAtAbort).toBe(true);
	});

	test("unproven abort reports uncertainty while retaining durable cancellation", async () => {
		const h = await harness();
		registerHumanGoalStopAbortHost(h.session, async () => ({ turn: "uncertain", ownedWork: "uncertain" }));
		await h.drop();
		expect(h.warnings.join("\n")).toContain("termination is uncertain");
		expect((await getUltragoalStatus(h.root.path(), h.manager.getSessionId())).status).toBe("held");
	});

	test("SDK force cannot stop a turn even with private local authority and confirmation", async () => {
		const h = await harness();
		const prompt = h.session.prompt("Execute the durable plan");
		await h.started.promise;
		const handle = h.session.activePromptHandle;
		const operateGoal = vi.spyOn(h.session, "operateGoal");
		const surface = h.session as unknown as ControlSurface;
		const row = OPERATIONS.find(operation => operation.sdkId === "mode.goal.operate")!;
		const request = {
			id: "human-stop",
			operation: "mode.goal.operate",
			input: { op: "drop", force: true },
			confirm: true,
			idempotencyKey: "stop-1",
		};
		expect(await dispatchControl(surface, row, request)).toMatchObject({
			ok: false,
			error: { code: "operation_prohibited" },
		});
		const capability = crypto.randomUUID();
		setBrokerRuntimeAbortCapabilityForTest(capability);
		try {
			const authorized = {
				...request,
				input: { ...request.input, [BROKER_RUNTIME_ABORT_CAPABILITY_FIELD]: capability },
			};
			expect(await dispatchControl(surface, row, { ...authorized, confirm: false })).toMatchObject({ ok: false });
			expect(await dispatchControl(surface, row, authorized)).toMatchObject({
				ok: false,
				error: { code: "operation_prohibited" },
			});
			expect(operateGoal).not.toHaveBeenCalled();
			expect(h.aborts()).toBe(0);
			expect(h.session.activePromptHandle).toBe(handle);
			expect(h.session.isStreaming).toBe(true);
			expect(h.session.getGoalModeState()?.goal.status).toBe("active");
			expect((await readUltragoalPlan(h.root.path(), h.manager.getSessionId()))?.stopHeld).toBeUndefined();
		} finally {
			setBrokerRuntimeAbortCapabilityForTest(undefined);
			await h.session.abort();
			await prompt;
		}
	});

	test("force-drop-shaped goal operands fail closed before ordinary drop", async () => {
		const h = await harness();
		const saved = h.session.getGoalModeState()!;
		const surface = h.session as unknown as ControlSurface;
		const row = OPERATIONS.find(operation => operation.sdkId === "mode.goal.operate")!;
		const inputs = [
			{ op: "drop", force: true },
			{ op: "drop", forceDrop: true },
			{ op: "drop --force" },
			{ op: "force-drop" },
		];
		for (const [index, input] of inputs.entries()) {
			expect(
				await dispatchControl(surface, row, {
					id: `fail-closed-${index}`,
					operation: "mode.goal.operate",
					input,
					confirm: true,
					idempotencyKey: `fail-closed-${index}`,
				}),
				JSON.stringify(input),
			).toMatchObject({ ok: false });
		}
		await expect(
			(h.session.operateGoal as unknown as (op: string) => Promise<unknown>)("drop --force"),
		).rejects.toMatchObject({ code: "invalid_input" });
		expect(h.session.getGoalModeState()?.goal.id).toBe(saved.goal.id);
		expect(h.session.getGoalModeState()?.goal.status).toBe("active");
	});

	test("a replayed resumed workspace marker does not hide a newer published stopped-history receipt", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-history-replay-agent-");
		const cwd = TempDir.createSync("@gjc-history-replay-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "history-replay-session";
				const stoppedPath = stoppedHistoryFencePath(root, sessionId);
				await fs.mkdir(path.dirname(stoppedPath), { recursive: true });
				const writeWorkspace = (marker: unknown) => Bun.write(stoppedPath, `${JSON.stringify(marker)}\n`);
				const writeInline = async (goalId: string, eventId: string) => {
					const marker = await createInlineGoalCancellationMarker(root, sessionId, goalId, { eventId });
					const file = inlineGoalCancellationPath(root, sessionId, goalId);
					await fs.mkdir(path.dirname(file), { recursive: true });
					await Bun.write(file, `${JSON.stringify(marker)}\n`);
				};

				const stopped1 = await createStoppedHistoryMarker(root, sessionId, "stopped", ["G1"]);
				await writeWorkspace(stopped1);
				await markStoppedHistoryMarkerPublished(root, sessionId, stopped1);
				await writeInline("goal-1", "G1");
				const resumed1 = await createStoppedHistoryMarker(root, sessionId, "resumed", ["G1"]);
				await writeWorkspace(resumed1);
				await markStoppedHistoryMarkerPublished(root, sessionId, resumed1);
				const stopped2 = await createStoppedHistoryMarker(root, sessionId, "stopped", ["G1", "G2"]);
				await writeWorkspace(stopped2);
				await markStoppedHistoryMarkerPublished(root, sessionId, stopped2);
				await writeInline("goal-2", "G2");

				// Replay an older resumed marker and drop the newer workspace inline marker;
				// the published newer stop receipt must still invalidate the resume.
				await writeWorkspace(resumed1);
				await fs.rm(inlineGoalCancellationPath(root, sessionId, "goal-2"));
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				expect(await resumedHistorySupersededByStop(root, sessionId)).toBe(true);

				// A genuine resume after the latest stop still clears the fence even when the
				// older stopped receipt remains published.
				const resumed2 = await createStoppedHistoryMarker(root, sessionId, "resumed", ["G1", "G2"]);
				await writeWorkspace(resumed2);
				await markStoppedHistoryMarkerPublished(root, sessionId, resumed2);
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				expect(await resumedHistorySupersededByStop(root, sessionId)).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("a genuine resume still wins when workspace markers are lost and receipts are superseded", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-history-lost-agent-");
		const cwd = TempDir.createSync("@gjc-history-lost-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "history-lost-session";
				const stoppedPath = stoppedHistoryFencePath(root, sessionId);
				const stopped1 = await createStoppedHistoryMarker(root, sessionId, "stopped", ["G1"]);
				await markStoppedHistoryMarkerPublished(root, sessionId, stopped1);
				const resumed1 = await createStoppedHistoryMarker(root, sessionId, "resumed", ["G1"]);
				await markStoppedHistoryMarkerPublished(root, sessionId, resumed1);
				// No workspace marker exists; the only published resume superseded the stop receipt.
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				expect(await resumedHistorySupersededByStop(root, sessionId)).toBe(false);
				expect(fsSync.existsSync(stoppedPath)).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("a stop published again after its resume holds when the workspace marker is lost", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-history-reasserted-agent-");
		const cwd = TempDir.createSync("@gjc-history-reasserted-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "history-reasserted-session";
				const stoppedPath = stoppedHistoryFencePath(root, sessionId);
				const publish = async (state: "stopped" | "resumed") => {
					const marker = await createStoppedHistoryMarker(root, sessionId, state, ["G1"]);
					await markStoppedHistoryMarkerPublished(root, sessionId, marker);
				};
				await publish("stopped");
				await publish("resumed");
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				// A stale owner retries its cleanup for the same stop generation.
				await publish("stopped");
				expect(await readStoppedHistoryState(root, sessionId)).toBe("stopped");
				// A caller that read `resumed` before the retry must still see the stop.
				expect(await resumedHistorySupersededByStop(root, sessionId)).toBe(true);
				await publish("resumed");
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				expect(await resumedHistorySupersededByStop(root, sessionId)).toBe(false);
				expect(fsSync.existsSync(stoppedPath)).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("indexing an older base-format stop receipt does not move it after the resume", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-history-discovered-agent-");
		const cwd = TempDir.createSync("@gjc-history-discovered-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "history-discovered-session";
				const stoppedPath = stoppedHistoryFencePath(root, sessionId);
				await createStoppedHistoryMarker(root, sessionId, "stopped", ["G1"]);
				const recoveryDir = path.join(getAgentDir(), "ultragoal-stop-recovery");
				for (const entry of await fs.readdir(recoveryDir)) {
					if (!entry.endsWith(".json")) continue;
					const file = path.join(recoveryDir, entry);
					const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
					await Bun.write(
						file,
						`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
					);
				}
				const resumed = await createStoppedHistoryMarker(root, sessionId, "resumed", ["G1"]);
				await markStoppedHistoryMarkerPublished(root, sessionId, resumed);
				// The first read finds the stop by digest and adds it to the index.
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				const indexes = (await fs.readdir(recoveryDir)).filter(entry => entry.startsWith("index-"));
				const lines = await Promise.all(indexes.map(entry => Bun.file(path.join(recoveryDir, entry)).text()));
				expect(lines.join("")).toContain(" discovered ");
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				expect(fsSync.existsSync(stoppedPath)).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("legacy base-format stop receipts stay discoverable after the workspace marker is lost", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-legacy-receipt-agent-");
		const cwd = TempDir.createSync("@gjc-legacy-receipt-cwd-");
		const otherCwd = TempDir.createSync("@gjc-legacy-receipt-other-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const otherRoot = otherCwd.path();
				const sessionId = "legacy-receipt-session";
				const stopGeneration = "legacy-stop-generation";
				const recoveryDirs = [
					path.join(getAgentDir(), "ultragoal-stop-recovery"),
					path.join(getTrustedHomeDir(), ".gjc-ultragoal-stop-recovery"),
				];
				const listReceiptFiles = async (): Promise<string[]> => {
					const files: string[] = [];
					for (const directory of recoveryDirs) {
						try {
							for (const entry of await fs.readdir(directory)) {
								if (entry.endsWith(".json")) files.push(path.join(directory, entry));
							}
						} catch {}
					}
					return files;
				};
				const downgradeReceiptsToBaseFormat = async (): Promise<Map<string, Record<string, unknown>>> => {
					const saved = new Map<string, Record<string, unknown>>();
					for (const directory of recoveryDirs) {
						try {
							for (const entry of await fs.readdir(directory)) {
								const file = path.join(directory, entry);
								if (entry.startsWith("index-") && entry.endsWith(".txt")) {
									await fs.rm(file, { force: true });
									continue;
								}
								if (!entry.endsWith(".json")) continue;
								const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
								saved.set(file, raw);
								await Bun.write(
									file,
									`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
								);
							}
						} catch {}
					}
					return saved;
				};
				const humanMarker = await createHumanCancellationMarker(root, sessionId, undefined, stopGeneration);
				await fs.mkdir(path.dirname(humanCancellationPath(root, sessionId)), { recursive: true });
				await Bun.write(humanCancellationPath(root, sessionId), `${JSON.stringify(humanMarker)}\n`);
				const stoppedHistory = await createStoppedHistoryMarker(root, sessionId, "stopped", [stopGeneration]);
				await Bun.write(stoppedHistoryFencePath(root, sessionId), `${JSON.stringify(stoppedHistory)}\n`);
				const currentReceipts = new Set(await listReceiptFiles());
				const otherSessionHuman = await createHumanCancellationMarker(
					root,
					"other-session",
					"other-goal",
					"other-stop",
				);
				await fs.mkdir(path.dirname(humanCancellationPath(root, "other-session")), { recursive: true });
				await Bun.write(humanCancellationPath(root, "other-session"), `${JSON.stringify(otherSessionHuman)}\n`);
				const otherCwdHuman = await createHumanCancellationMarker(
					otherRoot,
					sessionId,
					"other-cwd-goal",
					"other-cwd-stop",
				);
				await fs.mkdir(path.dirname(humanCancellationPath(otherRoot, sessionId)), { recursive: true });
				await Bun.write(humanCancellationPath(otherRoot, sessionId), `${JSON.stringify(otherCwdHuman)}\n`);
				const otherCwdStopped = await createStoppedHistoryMarker(otherRoot, sessionId, "stopped", [
					"other-cwd-stop",
				]);
				await Bun.write(stoppedHistoryFencePath(otherRoot, sessionId), `${JSON.stringify(otherCwdStopped)}\n`);
				const savedReceipts = await downgradeReceiptsToBaseFormat();
				for (const file of await listReceiptFiles()) {
					if (file.includes("index-")) await fs.rm(file, { force: true });
				}
				// The upgraded head sees the legacy workspace marker removed before its first read.
				await fs.rm(humanCancellationPath(root, sessionId), { force: true });
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);

				// A tampered legacy receipt HMAC is not evidence.
				const currentHumanReceipt = [...currentReceipts].find(file => {
					const raw = savedReceipts.get(file);
					return raw?.domain === "ultragoal-human-cancellation";
				});
				expect(currentHumanReceipt).toBeTruthy();
				const originalReceipt = await Bun.file(currentHumanReceipt!).text();
				const tampered = JSON.parse(originalReceipt) as Record<string, unknown>;
				await Bun.write(currentHumanReceipt!, `${JSON.stringify({ ...tampered, hmac: "0".repeat(64) })}\n`);
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(false);
				await Bun.write(currentHumanReceipt!, originalReceipt);
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);

				// Receipts for another session or cwd are not evidence for this session.
				for (const file of currentReceipts) {
					const raw = savedReceipts.get(file);
					if (raw?.domain === "ultragoal-human-cancellation") await fs.rm(file, { force: true });
				}
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(false);
				expect(await isUltragoalRunHeld(otherRoot, sessionId)).toBe(true);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
			otherCwd.removeSync();
		}
	});

	test("proactively migrates an old interrupted stop before a sibling removes its workspace marker", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-legacy-proactive-agent-");
		const cwd = TempDir.createSync("@gjc-legacy-proactive-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "legacy-interrupted-stop";
				const stopGeneration = "legacy-interrupted-generation";
				const recoveryDirs = [
					path.join(getAgentDir(), "ultragoal-stop-recovery"),
					path.join(getTrustedHomeDir(), ".gjc-ultragoal-stop-recovery"),
				];
				const downgradeReceipts = async (): Promise<void> => {
					for (const directory of recoveryDirs) {
						try {
							for (const entry of await fs.readdir(directory)) {
								const file = path.join(directory, entry);
								if (entry.startsWith("index-") && entry.endsWith(".txt")) {
									await fs.rm(file, { force: true });
									continue;
								}
								if (!entry.endsWith(".json")) continue;
								const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
								await Bun.write(
									file,
									`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
								);
							}
						} catch {}
					}
				};
				const marker = await createHumanCancellationMarker(root, sessionId, undefined, stopGeneration);
				await fs.mkdir(path.dirname(humanCancellationPath(root, sessionId)), { recursive: true });
				await Bun.write(humanCancellationPath(root, sessionId), `${JSON.stringify(marker)}\n`);
				await downgradeReceipts();

				const bashTool = {
					name: "bash",
					label: "bash",
					description: "bash",
					parameters: {} as never,
					execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
				} as AgentTool;
				const decision = await getWorkflowMutationDecision({
					cwd: root,
					sessionId: "sibling-session",
					tool: bashTool,
					args: { command: 'D=$(mktemp -d); rm -rf "$D"' },
				});
				expect({ blocked: decision.blocked, undetermined: decision.undetermined }).toEqual({
					blocked: false,
					undetermined: true,
				});

				// The sibling removes the stopped session's workspace marker before that
				// session is read directly; the migrated indexed receipt must keep the hold.
				await fs.rm(humanCancellationPath(root, sessionId), { force: true });
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("legacy stopped-history receipts allow a genuine resume and do not hide a newer stop", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-legacy-resume-agent-");
		const cwd = TempDir.createSync("@gjc-legacy-resume-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "legacy-resume-session";
				const recoveryDirs = [
					path.join(getAgentDir(), "ultragoal-stop-recovery"),
					path.join(getTrustedHomeDir(), ".gjc-ultragoal-stop-recovery"),
				];
				const downgradeReceipts = async (): Promise<void> => {
					for (const directory of recoveryDirs) {
						try {
							for (const entry of await fs.readdir(directory)) {
								const file = path.join(directory, entry);
								if (entry.startsWith("index-") && entry.endsWith(".txt")) {
									await fs.rm(file, { force: true });
									continue;
								}
								if (!entry.endsWith(".json")) continue;
								const { atimeMs, mtimeMs } = await fs.stat(file);
								const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
								await Bun.write(
									file,
									`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
								);
								// The receipt time is the only record of which one was published last.
								await fs.utimes(file, atimeMs / 1000, mtimeMs / 1000);
							}
						} catch {}
					}
				};
				const ledgerPath = path.join(sessionUltragoalDir(root, sessionId), "ledger.jsonl");
				await fs.mkdir(path.dirname(ledgerPath), { recursive: true });
				await Bun.write(
					ledgerPath,
					`${JSON.stringify({ eventId: "G1", event: "human_cancelled", source: "human", cancelledAt: new Date().toISOString() })}\n`,
				);
				await createStoppedHistoryMarker(root, sessionId, "stopped", ["G1"]);
				await Bun.sleep(20); // File times can share one kernel tick.
				await createStoppedHistoryMarker(root, sessionId, "resumed", ["G1"]);
				await downgradeReceipts();
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				expect(await resumedHistorySupersededByStop(root, sessionId)).toBe(false);

				await Bun.write(
					ledgerPath,
					`${JSON.stringify({ eventId: "G1", event: "human_cancelled", source: "human", cancelledAt: new Date().toISOString() })}\n${JSON.stringify({ eventId: "G2", event: "human_cancelled", source: "human", cancelledAt: new Date().toISOString() })}\n`,
				);
				await createStoppedHistoryMarker(root, sessionId, "stopped", ["G1", "G2"]);
				await downgradeReceipts();
				expect(await readStoppedHistoryState(root, sessionId)).toBe("stopped");

				await Bun.sleep(20); // File times can share one kernel tick.
				await createStoppedHistoryMarker(root, sessionId, "resumed", ["G1", "G2"]);
				await downgradeReceipts();
				expect(await readStoppedHistoryState(root, sessionId)).toBe("resumed");
				expect(await resumedHistorySupersededByStop(root, sessionId)).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("workspace stop markers migrate legacy receipts and keep the hold after every trace is removed", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-legacy-workspace-agent-");
		const cwd = TempDir.createSync("@gjc-legacy-workspace-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "legacy-workspace-session";
				const stopGeneration = "legacy-workspace-stop";
				const recoveryDirs = [
					path.join(getAgentDir(), "ultragoal-stop-recovery"),
					path.join(getTrustedHomeDir(), ".gjc-ultragoal-stop-recovery"),
				];
				const downgradeReceipts = async (): Promise<void> => {
					for (const directory of recoveryDirs) {
						try {
							for (const entry of await fs.readdir(directory)) {
								const file = path.join(directory, entry);
								if (entry.startsWith("index-") && entry.endsWith(".txt")) {
									await fs.rm(file, { force: true });
									continue;
								}
								if (!entry.endsWith(".json")) continue;
								const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
								await Bun.write(
									file,
									`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
								);
							}
						} catch {}
					}
				};
				const humanMarker = await createHumanCancellationMarker(root, sessionId, undefined, stopGeneration);
				await fs.mkdir(path.dirname(humanCancellationPath(root, sessionId)), { recursive: true });
				await Bun.write(humanCancellationPath(root, sessionId), `${JSON.stringify(humanMarker)}\n`);
				const stoppedHistory = await createStoppedHistoryMarker(root, sessionId, "stopped", [stopGeneration]);
				await Bun.write(stoppedHistoryFencePath(root, sessionId), `${JSON.stringify(stoppedHistory)}\n`);
				await downgradeReceipts();

				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
				expect(await readStoppedHistoryState(root, sessionId)).toBe("stopped");
				// Re-reading is idempotent and does not duplicate the migrated index entries.
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
				expect(await readStoppedHistoryState(root, sessionId)).toBe("stopped");

				const indexLines: string[] = [];
				let sawPayloadReceipt = false;
				for (const directory of recoveryDirs) {
					try {
						for (const entry of await fs.readdir(directory)) {
							const file = path.join(directory, entry);
							if (entry.startsWith("index-") && entry.endsWith(".txt")) {
								for (const line of (await Bun.file(file).text()).split(/\r?\n/)) {
									if (line.trim()) indexLines.push(line.trim());
								}
								continue;
							}
							if (!entry.endsWith(".json")) continue;
							const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
							if (typeof raw.payload === "string" && typeof raw.hostAuth === "string") {
								sawPayloadReceipt = true;
							}
						}
					} catch {}
				}
				expect(indexLines.length).toBeGreaterThan(0);
				expect(new Set(indexLines).size).toBe(indexLines.length);
				expect(sawPayloadReceipt).toBe(true);

				await fs.rm(sessionUltragoalDir(root, sessionId), { recursive: true, force: true });
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
				expect(await readStoppedHistoryState(root, sessionId)).toBe("stopped");
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("legacy receipt matching avoids recovery-directory enumeration and migrates matched receipts", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-legacy-direct-agent-");
		const cwd = TempDir.createSync("@gjc-legacy-direct-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "legacy-direct-session";
				const stopGeneration = "legacy-direct-stop";
				const recoveryDirs = [
					path.join(getAgentDir(), "ultragoal-stop-recovery"),
					path.join(getTrustedHomeDir(), ".gjc-ultragoal-stop-recovery"),
				];
				const downgradeReceipts = async (): Promise<void> => {
					for (const directory of recoveryDirs) {
						try {
							for (const entry of await fs.readdir(directory)) {
								const file = path.join(directory, entry);
								if (entry.startsWith("index-") && entry.endsWith(".txt")) {
									await fs.rm(file, { force: true });
									continue;
								}
								if (!entry.endsWith(".json")) continue;
								const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
								await Bun.write(
									file,
									`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
								);
							}
						} catch {}
					}
				};
				const humanMarker = await createHumanCancellationMarker(root, sessionId, undefined, stopGeneration);
				await fs.mkdir(path.dirname(humanCancellationPath(root, sessionId)), { recursive: true });
				await Bun.write(humanCancellationPath(root, sessionId), `${JSON.stringify(humanMarker)}\n`);
				const stoppedHistory = await createStoppedHistoryMarker(root, sessionId, "stopped", [stopGeneration]);
				await Bun.write(stoppedHistoryFencePath(root, sessionId), `${JSON.stringify(stoppedHistory)}\n`);
				await downgradeReceipts();
				// The upgrade sees the legacy workspace marker removed before its first read.
				await fs.rm(humanCancellationPath(root, sessionId), { force: true });

				const realReaddir = fs.readdir;
				const readdirSpy = vi.spyOn(fs, "readdir").mockImplementation((async (
					...args: Parameters<typeof realReaddir>
				) => {
					const target = String(args[0]);
					if (
						recoveryDirs.some(directory => target === directory || target.startsWith(`${directory}${path.sep}`))
					) {
						throw Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
					}
					return realReaddir(...args);
				}) as typeof fs.readdir);
				try {
					expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
					expect(await readStoppedHistoryState(root, sessionId)).toBe("stopped");
				} finally {
					readdirSpy.mockRestore();
				}

				await fs.rm(sessionUltragoalDir(root, sessionId), { recursive: true, force: true });
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
				expect(await readStoppedHistoryState(root, sessionId)).toBe("stopped");
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("failed legacy migration is best effort and unverified markers are not migrated", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-legacy-failure-agent-");
		const cwd = TempDir.createSync("@gjc-legacy-failure-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "legacy-failure-session";
				const stopGeneration = "legacy-failure-stop";
				const recoveryDirs = [
					path.join(getAgentDir(), "ultragoal-stop-recovery"),
					path.join(getTrustedHomeDir(), ".gjc-ultragoal-stop-recovery"),
				];
				const downgradeReceipts = async (): Promise<void> => {
					for (const directory of recoveryDirs) {
						try {
							for (const entry of await fs.readdir(directory)) {
								const file = path.join(directory, entry);
								if (entry.startsWith("index-") && entry.endsWith(".txt")) {
									await fs.rm(file, { force: true });
									continue;
								}
								if (!entry.endsWith(".json")) continue;
								const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
								await Bun.write(
									file,
									`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
								);
							}
						} catch {}
					}
				};
				const humanMarker = await createHumanCancellationMarker(root, sessionId, undefined, stopGeneration);
				await fs.mkdir(path.dirname(humanCancellationPath(root, sessionId)), { recursive: true });
				await Bun.write(humanCancellationPath(root, sessionId), `${JSON.stringify(humanMarker)}\n`);
				await downgradeReceipts();

				const realRename = fs.rename;
				const renameSpy = vi.spyOn(fs, "rename").mockImplementation((async (
					...args: Parameters<typeof realRename>
				) => {
					const target = String(args[1]);
					if (recoveryDirs.some(directory => target.startsWith(`${directory}${path.sep}`))) {
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					}
					return realRename(...args);
				}) as typeof fs.rename);
				try {
					expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
				} finally {
					renameSpy.mockRestore();
				}
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
				let sawIndex = false;
				for (const directory of recoveryDirs) {
					try {
						for (const entry of await fs.readdir(directory)) {
							if (entry.startsWith("index-") && entry.endsWith(".txt")) sawIndex = true;
						}
					} catch {}
				}
				expect(sawIndex).toBe(true);

				await downgradeReceipts();
				const unverifiedSessionId = "legacy-unverified-session";
				const forged = {
					held: true,
					scope: "run",
					stopGeneration: "legacy-unverified-stop",
					hostAuth: "f".repeat(64),
					hostAuthKeyId: "a".repeat(32),
				};
				await Bun.write(humanCancellationPath(root, unverifiedSessionId), `${JSON.stringify(forged)}\n`);
				expect(await isUltragoalRunHeld(root, unverifiedSessionId)).toBe(false);
				let unverifiedHasIndex = false;
				for (const directory of recoveryDirs) {
					try {
						for (const entry of await fs.readdir(directory)) {
							if (entry.startsWith("index-") && entry.endsWith(".txt")) unverifiedHasIndex = true;
						}
					} catch {}
				}
				expect(unverifiedHasIndex).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("a surviving human-stop marker completes an interrupted recovery index before it is lost", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-interrupted-index-agent-");
		const cwd = TempDir.createSync("@gjc-interrupted-index-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				// The workspace marker was committed, but its index write failed.
				const committed = await createHumanCancellationMarker(root, "committed", undefined, "committed-stop");
				const file = humanCancellationPath(root, "committed");
				await fs.mkdir(path.dirname(file), { recursive: true });
				await Bun.write(file, `${JSON.stringify(committed)}\n`);
				await migrateLegacyStopMarkersForProject(root);
				await fs.rm(file, { force: true });
				expect(await isUltragoalRunHeld(root, "committed")).toBe(true);

				// A prepared receipt without a committed marker still does not hold the run.
				await createHumanCancellationMarker(root, "prepared", undefined, "prepared-stop");
				expect(await isUltragoalRunHeld(root, "prepared")).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("a stop retry completes the recovery index that failed after the stop was committed", async () => {
		const h = await harness("steer", true, true, { goal: "user" });
		const cwd = h.root.path();
		const sessionId = h.manager.getSessionId();
		const confirmation = { eventId: crypto.randomUUID(), cancelledAt: new Date().toISOString(), audited: true };
		let commits = 0;
		const open = fs.open;
		const failing = vi.spyOn(fs, "open").mockImplementation((async (file: string, ...rest: [string, number]) => {
			if (/^index-[0-9a-f]{64}\.txt$/.test(path.basename(String(file)))) {
				throw Object.assign(new Error("injected index failure"), { code: "EIO" });
			}
			return await open(file, ...rest);
		}) as typeof fs.open);
		try {
			await expect(cancelUltragoalRun(h.session, confirmation, true, () => commits++)).rejects.toThrow(
				"Unable to mark host stop recovery receipt published",
			);
		} finally {
			failing.mockRestore();
		}
		expect(commits).toBe(1);
		const marker = humanCancellationPath(cwd, sessionId);
		expect(await Bun.file(marker).exists()).toBe(true);
		// The host retries a committed stop without a commit callback.
		await cancelUltragoalRun(h.session, confirmation, true);
		await fs.rm(marker, { force: true });
		expect(await isUltragoalRunHeld(cwd, sessionId)).toBe(true);
		h.session.setGoalModeState(undefined);
	});

	test("indexed and legacy current stop receipts survive lost workspace markers and an unusable recovery key", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = TempDir.createSync("@gjc-indexed-recovery-agent-");
		const cwd = TempDir.createSync("@gjc-indexed-recovery-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				process.env.GJC_CODING_AGENT_DIR = agentDir.path();
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const recoveryDirs = [
					path.join(getAgentDir(), "ultragoal-stop-recovery"),
					path.join(getTrustedHomeDir(), ".gjc-ultragoal-stop-recovery"),
				];
				const existingRecoveryDirs = async (): Promise<string[]> => {
					const found: string[] = [];
					for (const directory of recoveryDirs) {
						try {
							await fs.readdir(directory);
							found.push(directory);
						} catch {}
					}
					return found;
				};
				const publishHuman = async (sessionId: string, stopGeneration: string) => {
					const marker = await createHumanCancellationMarker(root, sessionId, undefined, stopGeneration);
					await fs.mkdir(path.dirname(humanCancellationPath(root, sessionId)), { recursive: true });
					await Bun.write(humanCancellationPath(root, sessionId), `${JSON.stringify(marker)}\n`);
					await markHumanCancellationMarkerPublished(root, sessionId, marker);
					return marker;
				};
				const publishStopped = async (sessionId: string, stopGeneration: string) => {
					const marker = await createStoppedHistoryMarker(root, sessionId, "stopped", [stopGeneration]);
					await Bun.write(stoppedHistoryFencePath(root, sessionId), `${JSON.stringify(marker)}\n`);
					await markStoppedHistoryMarkerPublished(root, sessionId, marker);
					return marker;
				};
				const removeKeys = async (): Promise<void> => {
					for (const directory of recoveryDirs) {
						await fs.rm(path.join(directory, "recovery.secret"), { force: true });
					}
				};
				const writeMalformedKeys = async (): Promise<void> => {
					for (const directory of await existingRecoveryDirs()) {
						await Bun.write(path.join(directory, "recovery.secret"), "not-a-valid-recovery-key\n");
					}
				};

				const indexedSession = "indexed-key-session";
				const indexedStop = "indexed-stop-generation";
				await publishHuman(indexedSession, indexedStop);
				await publishStopped(indexedSession, indexedStop);
				const savedKeys = new Map<string, string>();
				for (const directory of await existingRecoveryDirs()) {
					const key = await Bun.file(path.join(directory, "recovery.secret"))
						.text()
						.catch(() => "");
					if (key.trim()) savedKeys.set(directory, key.trim());
				}
				// Both workspace stop markers are lost together with the recovery key.
				await fs.rm(humanCancellationPath(root, indexedSession), { force: true });
				await fs.rm(stoppedHistoryFencePath(root, indexedSession), { force: true });
				await removeKeys();
				expect(await isUltragoalRunHeld(root, indexedSession)).toBe(true);
				expect(await readStoppedHistoryState(root, indexedSession)).toBe("stopped");
				await writeMalformedKeys();
				expect(await isUltragoalRunHeld(root, indexedSession)).toBe(true);
				expect(await readStoppedHistoryState(root, indexedSession)).toBe("stopped");
				// A wrong HMAC under a valid recovery key is still rejected.
				for (const directory of recoveryDirs) {
					const key = savedKeys.get(directory) ?? "ab".repeat(32);
					await Bun.write(path.join(directory, "recovery.secret"), `${key}\n`);
				}
				for (const directory of await existingRecoveryDirs()) {
					for (const entry of await fs.readdir(directory)) {
						if (!entry.endsWith(".json")) continue;
						const file = path.join(directory, entry);
						const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
						await Bun.write(file, `${JSON.stringify({ ...raw, hmac: "0".repeat(64) })}\n`);
					}
				}
				expect(await isUltragoalRunHeld(root, indexedSession)).toBe(false);
				expect(await readStoppedHistoryState(root, indexedSession)).toBe("absent");

				// Without the index, the legacy reader must also find a current-format receipt.
				for (const directory of recoveryDirs) {
					const key = savedKeys.get(directory) ?? "ab".repeat(32);
					await Bun.write(path.join(directory, "recovery.secret"), `${key}\n`);
				}
				const legacySession = "legacy-current-session";
				const legacyStop = "legacy-current-stop";
				await publishHuman(legacySession, legacyStop);
				await publishStopped(legacySession, legacyStop);
				await fs.mkdir(sessionUltragoalDir(root, legacySession), { recursive: true });
				await Bun.write(
					path.join(sessionUltragoalDir(root, legacySession), "ledger.jsonl"),
					`${JSON.stringify({ event: "human_cancelled", stopGeneration: legacyStop })}\n`,
				);
				await fs.rm(humanCancellationPath(root, legacySession), { force: true });
				await fs.rm(stoppedHistoryFencePath(root, legacySession), { force: true });
				for (const directory of await existingRecoveryDirs()) {
					for (const entry of await fs.readdir(directory)) {
						if (entry.startsWith("index-") && entry.endsWith(".txt")) {
							await fs.rm(path.join(directory, entry), { force: true });
						}
					}
				}
				await removeKeys();
				expect(await isUltragoalRunHeld(root, legacySession)).toBe(true);
				expect(await readStoppedHistoryState(root, legacySession)).toBe("stopped");
				await writeMalformedKeys();
				expect(await isUltragoalRunHeld(root, legacySession)).toBe(true);
				// Restoring a usable key must not make an unindexed current receipt
				// authoritative (a failed workspace publication can leave one behind).
				for (const directory of recoveryDirs) {
					const key = savedKeys.get(directory) ?? "ab".repeat(32);
					await Bun.write(path.join(directory, "recovery.secret"), `${key}\n`);
				}
				expect(await isUltragoalRunHeld(root, legacySession)).toBe(false);

				// A genuine resume in the same missing-key/lost-marker state is not undone.
				const resumedSession = "resumed-current-session";
				const resumedStop = "resumed-current-stop";
				const stopped = await createStoppedHistoryMarker(root, resumedSession, "stopped", [resumedStop]);
				await markStoppedHistoryMarkerPublished(root, resumedSession, stopped);
				const resumed = await createStoppedHistoryMarker(root, resumedSession, "resumed", [resumedStop]);
				await markStoppedHistoryMarkerPublished(root, resumedSession, resumed);
				await removeKeys();
				expect(await readStoppedHistoryState(root, resumedSession)).toBe("resumed");
				expect(await resumedHistorySupersededByStop(root, resumedSession)).toBe(false);
				await writeMalformedKeys();
				expect(await readStoppedHistoryState(root, resumedSession)).toBe("resumed");
				expect(await resumedHistorySupersededByStop(root, resumedSession)).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			agentDir.removeSync();
			cwd.removeSync();
		}
	});

	test("base-format stop receipts survive a default config-root move without workspace markers", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const cwd = TempDir.createSync("@gjc-legacy-moved-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.GJC_CODING_AGENT_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "legacy-moved-session";
				const stopGeneration = "legacy-moved-stop";
				const humanMarker = await createHumanCancellationMarker(root, sessionId, undefined, stopGeneration);
				await fs.mkdir(path.dirname(humanCancellationPath(root, sessionId)), { recursive: true });
				await Bun.write(humanCancellationPath(root, sessionId), `${JSON.stringify(humanMarker)}\n`);
				const stoppedHistory = await createStoppedHistoryMarker(root, sessionId, "stopped", [stopGeneration]);
				await Bun.write(stoppedHistoryFencePath(root, sessionId), `${JSON.stringify(stoppedHistory)}\n`);
				await Bun.write(
					path.join(sessionUltragoalDir(root, sessionId), "ledger.jsonl"),
					`${JSON.stringify({ event: "human_cancelled", stopGeneration })}\n`,
				);
				const oldRecoveryDir = path.join(getAgentDir(), "ultragoal-stop-recovery");
				for (const entry of await fs.readdir(oldRecoveryDir)) {
					if (!entry.endsWith(".json")) continue;
					const file = path.join(oldRecoveryDir, entry);
					const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
					await Bun.write(
						file,
						`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: raw.hmac })}\n`,
					);
				}
				process.env.GJC_CONFIG_DIR = ".gjc-other";
				resetAgentDirFromEnvironment();
				await signHostEvidence("test-config-root", "probe");
				await fs.rm(humanCancellationPath(root, sessionId), { force: true });
				await fs.rm(stoppedHistoryFencePath(root, sessionId), { force: true });
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(true);
				expect(await readStoppedHistoryState(root, sessionId)).toBe("stopped");
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			cwd.removeSync();
		}
	});

	test("a base-format stop receipt with a forged HMAC is rejected after a config-root move", async () => {
		const previousConfigDir = process.env.GJC_CONFIG_DIR;
		const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
		const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
		const cwd = TempDir.createSync("@gjc-legacy-forged-cwd-");
		try {
			await withTempHome(async () => {
				delete process.env.GJC_CONFIG_DIR;
				delete process.env.GJC_CODING_AGENT_DIR;
				delete process.env.PI_CODING_AGENT_DIR;
				resetAgentDirFromEnvironment();
				const root = cwd.path();
				const sessionId = "legacy-forged-session";
				const stopGeneration = "legacy-forged-stop";
				const humanMarker = await createHumanCancellationMarker(root, sessionId, undefined, stopGeneration);
				await fs.mkdir(path.dirname(humanCancellationPath(root, sessionId)), { recursive: true });
				await Bun.write(humanCancellationPath(root, sessionId), `${JSON.stringify(humanMarker)}\n`);
				await Bun.write(
					path.join(sessionUltragoalDir(root, sessionId), "ledger.jsonl"),
					`${JSON.stringify({ event: "human_cancelled", stopGeneration })}\n`,
				);
				const oldRecoveryDir = path.join(getAgentDir(), "ultragoal-stop-recovery");
				for (const entry of await fs.readdir(oldRecoveryDir)) {
					if (!entry.endsWith(".json")) continue;
					const file = path.join(oldRecoveryDir, entry);
					const raw = JSON.parse(await Bun.file(file).text()) as Record<string, unknown>;
					if (raw.domain !== "ultragoal-human-cancellation") continue;
					await Bun.write(
						file,
						`${JSON.stringify({ version: 1, digest: raw.digest, domain: raw.domain, hmac: "f".repeat(64) })}\n`,
					);
				}
				process.env.GJC_CONFIG_DIR = ".gjc-other";
				resetAgentDirFromEnvironment();
				await signHostEvidence("test-config-root", "probe");
				await fs.rm(humanCancellationPath(root, sessionId), { force: true });
				expect(await isUltragoalRunHeld(root, sessionId)).toBe(false);
			});
		} finally {
			if (previousConfigDir === undefined) delete process.env.GJC_CONFIG_DIR;
			else process.env.GJC_CONFIG_DIR = previousConfigDir;
			if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
			else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
			if (previousPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousPiAgentDir;
			resetAgentDirFromEnvironment();
			cwd.removeSync();
		}
	});
});
