import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@gajae-code/agent-core";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { resetSettingsForTest, Settings } from "@gajae-code/coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@gajae-code/coding-agent/internal-urls";
import { initTheme } from "@gajae-code/coding-agent/modes/theme/theme";
import { TempDir } from "@gajae-code/utils";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { ModelRegistry } from "../src/config/model-registry";
import type { ExtensionCommandContextActions } from "../src/extensibility/extensions";
import { runFreshAudit } from "../src/fresh-audit/audit";
import { sessionStateDir } from "../src/gjc-runtime/session-layout";
import { loadHindsightConfig } from "../src/hindsight/config";
import { HindsightSessionState } from "../src/hindsight/state";
import { planSnapshotHash } from "../src/modes/components/plan-preview-overlay";
import { BtwController } from "../src/modes/controllers/btw-controller";
import { CommandController } from "../src/modes/controllers/command-controller";
import { ExtensionUiController } from "../src/modes/controllers/extension-ui-controller";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import { InteractiveMode } from "../src/modes/interactive-mode";
import type { InteractiveModeContext } from "../src/modes/types";
import { attachExactMcpControls } from "../src/runtime-mcp/redaction";
import { createAgentSession, restartFromAuditArtifact } from "../src/sdk";
import { SDK_BROKER_AUTOSTART_ENV } from "../src/sdk/broker/ensure";
import { AgentSession } from "../src/session/agent-session";
import { ArtifactManager } from "../src/session/artifacts";
import { AuthStorage } from "../src/session/auth-storage";
import { ManagedSessionDescendantStore } from "../src/session/internal/managed-session-storage";
import { SessionManager } from "../src/session/session-manager";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import * as executorModule from "../src/task/executor";

// Sessions here start SDK hosts that register with the broker for their agent
// dir, which autostarts a detached broker that outlives this file. No test here
// depends on an autostarted broker, so run in attach-only mode where that
// registration is a logged no-op.
const previousBrokerAutostart = process.env[SDK_BROKER_AUTOSTART_ENV];
beforeAll(() => {
	process.env[SDK_BROKER_AUTOSTART_ENV] = "0";
});
afterAll(() => {
	if (previousBrokerAutostart === undefined) delete process.env[SDK_BROKER_AUTOSTART_ENV];
	else process.env[SDK_BROKER_AUTOSTART_ENV] = previousBrokerAutostart;
});

describe("Issue #2261 InteractiveMode session-switch preparation", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-issue-2261-");
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "starReminder.enabled": false } });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		mode = new InteractiveMode(session, "test");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	async function renderPlanReview(): Promise<void> {
		const planFilePath = "local://PLAN.md";
		const resolvedPath = resolveLocalUrlToPath(planFilePath, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		await Bun.write(resolvedPath, "# Plan\n\nKeep this review open.");
		mode.planModeController.setEnabledForCompatibility(true);
		mode.planModeController.setPlanFilePathForCompatibility(planFilePath);
		vi.spyOn(SelectorController.prototype, "showPlanPreview").mockResolvedValue({
			action: "Refine plan",
			comments: [],
			notes: "",
			snapshotHash: planSnapshotHash("# Plan\n\nKeep this review open."),
		});
		vi.spyOn(session, "abort").mockResolvedValue(undefined);
		await mode.planModeController.handleApproval({
			planFilePath,
			planExists: true,
			title: "PLAN",
			finalPlanFilePath: planFilePath,
		});
	}

	function recoveryPublications(active: AgentSession, requestEntryId: string, sourceEntryId: string) {
		return {
			custom: () => active.appendCustomEntryForSession("recovery-custom", { marker: "custom publication" }),
			backgroundCustom: () =>
				active.appendCustomEntryInBackground("recovery-background", { marker: "background publication" }),
			mode: () => active.appendModeChangeInBackground("none", { marker: "mode publication" }),
			label: () => active.appendLabelChangeInBackground(requestEntryId, "label publication"),
			recap: () =>
				active.appendSessionRecapForSession({
					text: "recap publication",
					requestEntryId,
					sourceEntryId,
					model: { provider: "mock", id: "mock-model" },
					generatedAt: new Date().toISOString(),
				}),
		};
	}

	async function expectBlockedRecoveryPublications(active: AgentSession): Promise<void> {
		const manager = active.sessionManager;
		const leaf = manager.getLeafId();
		if (!leaf) throw new Error("Expected a leaf in the quarantined transcript");
		const thinking = active.thinkingLevel;
		if (thinking === undefined) throw new Error("Fixture did not initialize a thinking level");
		const tier = active.serviceTier;
		const changedTier = tier === "priority" ? undefined : "priority";
		const writes = {
			...recoveryPublications(active, leaf, "unavailable-turn"),
			thinkingControl: () => active.setThinkingLevelForControl(thinking, false),
			thinkingLegacy: () => active.setThinkingLevel(undefined),
			thinkingSession: () => active.setThinkingLevelForSession(undefined),
			serviceTier: () => active.setServiceTier(changedTier),
			fastMode: () => active.setFastMode(true),
			toggleFastMode: () => active.toggleFastMode(),
			rename: () => active.setSessionName("Quarantined session", "user"),
			modelChain: () => active.setConfiguredModelChain("default", [], "test"),
			resumeModel: () => active.recordResumeDefaultModel(undefined),
			credentialAuto: () => active.setCredentialAuto("anthropic"),
			activeTools: () => active.setActiveToolsByName([]),
			modelRollback: () => active.restoreModelSelectionForRollback(active.model, thinking),
		};
		const outcomes = await Promise.allSettled(Object.values(writes).map(async publish => publish()));
		const codes = outcomes.map(outcome => (outcome.status === "rejected" ? outcome.reason?.code : "fulfilled"));
		expect(Object.fromEntries(Object.keys(writes).map((name, index) => [name, codes[index]]))).toEqual(
			Object.fromEntries(Object.keys(writes).map(name => [name, "busy"])),
		);
		expect(active.thinkingLevel).toBe(thinking);
		expect(active.serviceTier).toBe(tier);
		expect(manager.getLeafId()).toBe(leaf);
	}

	it("removes /mcp metadata after a new session retires exact controls", async () => {
		attachExactMcpControls(session, {
			grantSource: "root-interactive-exact-config",
			configPath: path.join(tempDir.path(), "mcp.json"),
		});
		await mode.init();
		expect(mode.getSlashCommands().some(command => command.name === "mcp")).toBe(true);

		expect(await mode.handleClearCommand()).toBe(true);
		expect(mode.getSlashCommands().some(command => command.name === "mcp")).toBe(false);
	});

	for (const [command, method] of [
		["/new", "handleClearCommand"],
		["/drop", "handleDropCommand"],
	] as const) {
		it(`keeps BTW, extension terminal listeners, and the rendered plan review alive when ${command} is cancelled`, async () => {
			const commandResult = vi.spyOn(CommandController.prototype, method).mockResolvedValue(false);
			const disposeBtw = vi.spyOn(BtwController.prototype, "dispose");
			const cleanupPreviousSessionUi = vi.fn();
			const captureSessionUiCleanup = vi
				.spyOn(ExtensionUiController.prototype, "captureSessionUiCleanup")
				.mockReturnValue(cleanupPreviousSessionUi);
			await renderPlanReview();
			const review = mode.chatContainer.children.at(-1);

			const handled = await executeBuiltinSlashCommand(command, {
				ctx: mode as never,
				handleBackgroundCommand: () => {},
			});
			expect(handled).toBe(true);

			expect(commandResult).toHaveBeenCalledTimes(1);
			expect(disposeBtw).not.toHaveBeenCalled();
			expect(captureSessionUiCleanup).toHaveBeenCalledTimes(1);
			expect(cleanupPreviousSessionUi).not.toHaveBeenCalled();
			expect(mode.chatContainer.children.at(-1)).toBe(review);
		});

		it(`prepares the session switch exactly once after ${command} succeeds`, async () => {
			const commandResult = vi.spyOn(CommandController.prototype, method).mockResolvedValue(true);
			const disposeBtw = vi.spyOn(BtwController.prototype, "dispose");
			const cleanupPreviousSessionUi = vi.fn();
			const captureSessionUiCleanup = vi
				.spyOn(ExtensionUiController.prototype, "captureSessionUiCleanup")
				.mockReturnValue(cleanupPreviousSessionUi);

			const handled = await executeBuiltinSlashCommand(command, {
				ctx: mode as never,
				handleBackgroundCommand: () => {},
			});
			expect(handled).toBe(true);

			expect(commandResult).toHaveBeenCalledTimes(1);
			expect(disposeBtw).toHaveBeenCalledTimes(1);
			expect(captureSessionUiCleanup).toHaveBeenCalledTimes(1);
			expect(cleanupPreviousSessionUi).toHaveBeenCalledTimes(1);
		});
	}

	it.each([
		"success",
		"veto",
		"explicit veto",
		"explicit cold source stays usable when restart is unavailable",
		"explicit before-new append and veto",
		"explicit before-new replace then append and veto",
		"explicit before-new append and recover",
		"managed manager rotates before new",
		"managed manager rotates before new and vetoes",
		"explicit manager rotates before new",
		"explicit manager rotates before new and vetoes",
		"rollback",
		"rollback restores successor",
		"rollback source cleanup fails",
		"rollback source workflow gate store is malformed",
		"rollback restoration fails",
		"rollback restoration rejected before adoption",
		"rollback veto",
		"rollback hosted veto",
		"rollback hosted replacement failure",
		"hosted provenance failure",
		"hosted missing switch",
		"notifications success",
		"notifications hosted missing switch",
		"rollback veto after initial cleanup fails",
		"rollback manager rotates before resume",
		"rollback manager rotates before resume and vetoes",
		"rollback source missing",
		"rollback source replaced",
		"rollback source replaced with same id before load",
		"rollback source disappears during lookup",
		"rollback source is replaced during lookup",
		"rollback source rewritten with same id during lookup",
		"rollback explicit source replaced before new",
		"rollback explicit source replaced in selector",
		"rollback explicit source unchanged",
		"rollback manager rotates",
		"manager rotates during successor seed allocation",
		"manager rotates during committed new hook",
		"manager rotates during committed switch listener",
		"manager rotates during successor identity notification",
		"rollback manager rotates during source identity notification",
		"provenance failure",
	] as const)("retires only predecessor extension UI on /fresh-audit restart: %s", async scenario => {
		const notifications = scenario.startsWith("notifications ");
		const outcome = scenario.replace(/^notifications /, "");
		const cwd = tempDir.path();
		const appendAfterReplacement = outcome === "explicit before-new replace then append and veto";
		const explicitReplaced = outcome === "rollback explicit source replaced before new" || appendAfterReplacement;
		const explicitReplacedInSelector = outcome === "rollback explicit source replaced in selector";
		const explicitDisplaced = explicitReplaced || explicitReplacedInSelector;
		const explicitControl = outcome === "rollback explicit source unchanged";
		const explicitCold = outcome === "explicit cold source stays usable when restart is unavailable";
		const appendBeforeNew = outcome.startsWith("explicit before-new append");
		const appendTwiceBeforeNew = outcome === "explicit before-new append and recover";
		const initialVeto =
			outcome === "veto" ||
			outcome === "explicit veto" ||
			outcome === "explicit before-new append and veto" ||
			appendAfterReplacement;
		const rotatesBeforeNew = outcome.includes("manager rotates before new");
		const explicit = explicitDisplaced || explicitControl || outcome.startsWith("explicit ");
		const destination = explicit
			? SessionManager.explicitDestination(path.join(cwd, "explicit-sessions"))
			: SessionManager.managedDestination(cwd, cwd);
		const initialManager = SessionManager.create(cwd, destination);
		let manager = initialManager;
		if (explicit) {
			await initialManager.ensureOnDisk();
			const file = initialManager.getSessionFile();
			if (!file) throw new Error("Fixture did not create an explicit transcript");
			await initialManager.close();
			manager = await SessionManager.open(file);
			expect(manager.isManagedDestination()).toBe(false);
		}
		const oldInput = vi.fn(() => undefined);
		const newInput = vi.fn(() => undefined);
		const sharedInput = vi.fn(() => undefined);
		const lateInput = vi.fn(() => undefined);
		const beforeSwitch = vi.fn(() =>
			initialVeto || (rotatesBeforeNew && outcome.endsWith("and vetoes")) ? { cancel: true as const } : undefined,
		);
		const sourceChanged = outcome === "rollback source missing" || outcome === "rollback source replaced";
		const sameIdBeforeLoad = outcome === "rollback source replaced with same id before load";
		const sameIdDuringLookup = outcome === "rollback source rewritten with same id during lookup";
		const sourceChangesDuringLookup =
			outcome === "rollback source disappears during lookup" ||
			outcome === "rollback source is replaced during lookup" ||
			sameIdDuringLookup;
		const managerRotates = outcome === "rollback manager rotates";
		const rotatesDuringSeedAllocation = outcome === "manager rotates during successor seed allocation";
		const rotatesDuringNewHook = outcome === "manager rotates during committed new hook";
		const rotatesDuringSwitchListener = outcome === "manager rotates during committed switch listener";
		const rotatesDuringSuccessorNotification = outcome === "manager rotates during successor identity notification";
		const rotatesDuringSourceNotification =
			outcome === "rollback manager rotates during source identity notification";
		const rotatesAfterAdoption =
			rotatesDuringSeedAllocation ||
			rotatesDuringNewHook ||
			rotatesDuringSwitchListener ||
			rotatesDuringSuccessorNotification ||
			rotatesDuringSourceNotification;
		const initialCleanupFails = outcome === "rollback veto after initial cleanup fails";
		const sourceGateMalformed = outcome === "rollback source workflow gate store is malformed";
		const hosted = outcome.includes("hosted");
		const vetoesResume = outcome === "rollback veto" || outcome === "rollback hosted veto" || initialCleanupFails;
		const rotatesBeforeResume =
			outcome === "rollback manager rotates before resume" ||
			outcome === "rollback manager rotates before resume and vetoes";
		const restoreRejected = outcome === "rollback restoration rejected before adoption";
		let mutateRollbackSource: (() => Promise<void>) | undefined;
		let mutateBeforeNew: (() => Promise<void>) | undefined;
		let mutateAfterNew: (() => Promise<void>) | undefined;
		let displacedAppendError: unknown;
		if (
			sourceChanged ||
			sameIdBeforeLoad ||
			sourceChangesDuringLookup ||
			managerRotates ||
			rotatesAfterAdoption ||
			rotatesBeforeResume ||
			rotatesBeforeNew ||
			initialVeto ||
			hosted ||
			outcome === "success" ||
			vetoesResume ||
			explicit ||
			outcome === "rollback restores successor" ||
			outcome === "rollback" ||
			sourceGateMalformed ||
			outcome === "rollback source cleanup fails"
		) {
			authStorage.setRuntimeApiKey("anthropic", "fixture-only");
		}
		const hostFactory = notifications
			? vi.spyOn(await import("../src/sdk/bus"), "createNotificationsExtension")
			: vi.spyOn(await import("../src/sdk/host/session-runtime"), "createSdkSessionRuntimeExtension");
		const start = () =>
			createAgentSession({
				cwd,
				agentDir: cwd,
				profileAuthority: "custom",
				authStorage,
				modelRegistry: session.modelRegistry,
				model: session.model,
				sessionManager: manager,
				providerSessionId:
					outcome === "hosted missing switch" || outcome === "success" ? "distinct-provider-cache" : undefined,
				notificationHostModeSupported: notifications,
				sdkHostModeSupported:
					hosted || outcome === "success" || outcome === "rollback" || outcome === "rollback source cleanup fails",
				settings: Settings.isolated({ "startup.networkPrewarm": false }),
				disableExtensionDiscovery: true,
				enableLsp: false,
				enableMCP: false,
				skipPythonPreflight: true,
				extensions: [
					api => {
						api.on("session_start", (_event, ctx) => {
							ctx.ui.onTerminalInput(oldInput);
							ctx.ui.onTerminalInput(sharedInput);
							ctx.ui.setWidget("source-only", ["Source-only widget"]);
							ctx.ui.setWidget("shared", ["Source shared widget"]);
						});
						api.on("session_before_switch", async (event, ctx) => {
							ctx.ui.onTerminalInput(lateInput);
							if (event.reason === "resume") {
								ctx.ui.setWidget("before-resume", ["Successor before-resume widget"]);
								if (vetoesResume) return { cancel: true };
								await mutateRollbackSource?.();
								if (outcome === "rollback manager rotates before resume and vetoes") return { cancel: true };
							} else if (event.reason === "new") {
								if (appendBeforeNew) api.appendEntry("explicit-before-new-checkpoint", { saved: true });
								if (appendTwiceBeforeNew) {
									api.appendEntry("explicit-before-new-second-checkpoint", { saved: true });
								}
								await mutateBeforeNew?.();
								if (appendAfterReplacement) {
									try {
										api.appendEntry("explicit-before-new-checkpoint", { saved: true });
									} catch (error) {
										displacedAppendError = error;
									}
								}
							}
							return beforeSwitch();
						});
						api.on("session_switch", async (event, ctx) => {
							if (event.reason === "resume" && outcome === "rollback") {
								api.appendEntry("committed-recovery-hook", { published: true });
							}
							if (event.reason === "new") await mutateAfterNew?.();
							ctx.ui.onTerminalInput(newInput);
							ctx.ui.onTerminalInput(sharedInput);
							ctx.ui.setWidget("shared", ["Successor shared widget"]);
						});
					},
				],
			});
		const { withFixtureBrokerEnvironment } = await import("./helpers/fixture-broker-cleanup");
		const created =
			hosted || outcome === "success"
				? await withFixtureBrokerEnvironment(async () => {
						const prior = process.env.GJC_NOTIFICATIONS;
						try {
							process.env.GJC_NOTIFICATIONS = notifications ? "1" : "0";
							return await start();
						} finally {
							if (prior === undefined) delete process.env.GJC_NOTIFICATIONS;
							else process.env.GJC_NOTIFICATIONS = prior;
						}
					})
				: await start();
		const auditMode = new InteractiveMode(created.session, "test", undefined, created.setToolUIContext);
		const sourceEmitter = created.session.getWorkflowGateEmitter();
		const terminal = new VirtualTerminal();
		auditMode.ui.terminal = terminal;
		try {
			const request = "Keep the chart labels visible";
			if (hosted || outcome === "success") expect(hostFactory).toHaveBeenCalledTimes(1);
			if (explicitCold) {
				const payload = "x".repeat(512);
				for (let index = 0; index < 2_000; index++)
					manager.appendCustomEntry("retired-history", { index, payload });
			}
			const requestEntry = manager.appendMessage({ role: "user", content: request, timestamp: Date.now() });
			if (explicitCold) manager.appendCompaction("Earlier transcript summary", undefined, requestEntry, 2_000);
			await manager.ensureOnDisk();
			if (explicitCold) {
				// Enable the real sidecar after audit publication so an append that
				// promotes a cold tail cannot turn this into a warm-source test.
				const append = manager.appendCustomEntry.bind(manager);
				vi.spyOn(manager, "appendCustomEntry").mockImplementation((type, data) => {
					const id = append(type, data);
					if (type === "fresh-audit") manager.setSessionMemoryMode("enabled");
					return id;
				});
			}
			const sourceId = manager.getSessionId();
			const sourceGeneration = manager.getSessionIdentityGeneration();
			const sourceFile = manager.getSessionFile();
			if (!sourceFile) throw new Error("Fixture did not save the audit source");
			const prepareSuccessor = appendAfterReplacement ? vi.spyOn(manager, "prepareNewSession") : undefined;
			const originalSourceFile = `${sourceFile}.original`;
			let originalTranscript: string | undefined;
			let replacementTranscript: string | undefined;
			let rotated:
				| { id: string; file: string; generation: number; transcript: string; sourceWasLive: boolean }
				| undefined;
			const newerRequest = "An unrelated session request";
			const rotateManager = async () => {
				const sourceWasLive = JSON.stringify(created.session.agent.state.messages).includes(request);
				originalTranscript = await Bun.file(sourceFile).text();
				const file = await manager.newSession();
				if (!file) throw new Error("Fixture did not allocate a newer session");
				manager.appendMessage({ role: "user", content: newerRequest, timestamp: Date.now() });
				await manager.ensureOnDisk();
				rotated = {
					id: manager.getSessionId(),
					file,
					generation: manager.getSessionIdentityGeneration(),
					transcript: await Bun.file(file).text(),
					sourceWasLive,
				};
			};
			if (rotatesBeforeResume) mutateRollbackSource = rotateManager;
			const failedReplacement = vi.fn(async () => {
				throw new Error("fixture: SDK resume startup failed");
			});
			if (outcome === "rollback hosted replacement failure")
				mutateRollbackSource = async () => {
					const transport = await import("../src/sdk/host/websocket-transport");
					vi.spyOn(transport, "createSdkWebSocketTransport").mockImplementationOnce(failedReplacement);
				};
			if (rotatesBeforeNew) mutateBeforeNew = rotateManager;
			if (rotatesDuringNewHook) mutateAfterNew = rotateManager;
			if (rotatesDuringSwitchListener) {
				created.session.subscribeCommittedSessionSwitch(async () => {
					if (!rotated) await rotateManager();
				});
			}
			const laterIdentityListener = vi.fn();
			if (rotatesDuringSuccessorNotification || rotatesDuringSourceNotification) {
				created.session.subscribeSessionIdentityChanges(async () => {
					if (!rotated && (manager.getSessionId() === sourceId) === rotatesDuringSourceNotification) {
						await rotateManager();
					}
				});
				created.session.subscribeSessionIdentityChanges(() => laterIdentityListener(manager.getSessionId()));
			}
			const moveSource = async () => {
				originalTranscript = await Bun.file(sourceFile).text();
				if (sameIdDuringLookup || explicitDisplaced) await Bun.write(originalSourceFile, originalTranscript);
				else await fs.rename(sourceFile, originalSourceFile);
				if (sameIdBeforeLoad || sameIdDuringLookup || explicitDisplaced) {
					replacementTranscript = originalTranscript.replace(request, newerRequest);
					// Overwrites keep the header and inode, isolating content identity from writer teardown.
					await fs.writeFile(sourceFile, replacementTranscript);
				} else if (
					outcome === "rollback source replaced" ||
					outcome === "rollback source is replaced during lookup"
				) {
					replacementTranscript = originalTranscript
						.replace(sourceId, Bun.randomUUIDv7())
						.replace(request, newerRequest);
					await Bun.write(sourceFile, replacementTranscript);
				}
			};
			// Change the real on-disk candidate after resume admission, but before load.
			if (sourceChanged || sameIdBeforeLoad) mutateRollbackSource = moveSource;
			if (explicitReplaced) mutateBeforeNew = moveSource;
			const sourceGateFile = path.join(sessionStateDir(cwd, sourceId), "workflow-gates.json");
			const malformedGateContents = "{malformed-workflow-state";
			if (sourceGateMalformed) {
				mutateRollbackSource = async () => {
					await fs.mkdir(path.dirname(sourceGateFile), { recursive: true });
					await Bun.write(sourceGateFile, malformedGateContents);
				};
			}
			let failedSuccessor: { id: string; file: string | undefined; generation: number } | undefined;
			let predecessorMemory: HindsightSessionState | undefined;
			if (initialCleanupFails) {
				created.session.setActiveModelProfile("predecessor-only", true);
				created.session.settings.override("memory.backend", "hindsight");
				predecessorMemory = new HindsightSessionState({
					sessionId: sourceId,
					client: {} as never,
					bankId: "predecessor-bank",
					config: {
						...loadHindsightConfig(created.session.settings, {}),
						autoRecall: false,
						autoRetain: false,
						mentalModelsEnabled: false,
					},
					session: created.session,
					missionsSet: new Set(),
				});
				created.session.setHindsightSessionState(predecessorMemory);
				const unregister = created.session.registerToolSessionTransitionCleanup(() => {
					unregister();
					failedSuccessor = {
						id: manager.getSessionId(),
						file: manager.getSessionFile(),
						generation: manager.getSessionIdentityGeneration(),
					};
					throw new Error("fixture: initial tool cleanup failed");
				});
			}
			let rejectedRestore: { source: string; successor: string | undefined } | undefined;
			let restoreCredentials: (() => void) | undefined;
			const pauseLookup =
				outcome === "rollback restores successor" || sourceChangesDuringLookup || outcome === "rollback";
			const lookupEntered = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			if (outcome.startsWith("rollback") || rotatesDuringSeedAllocation || (appendBeforeNew && !initialVeto)) {
				const allocate = ArtifactManager.prototype.allocatePath;
				vi.spyOn(ArtifactManager.prototype, "allocatePath").mockImplementation(async function (
					this: ArtifactManager,
					type,
				) {
					if (!failedSuccessor && type === "fresh-audit" && manager.getSessionId() !== sourceId) {
						failedSuccessor = {
							id: manager.getSessionId(),
							file: manager.getSessionFile(),
							generation: manager.getSessionIdentityGeneration(),
						};
						if (rotatesDuringSeedAllocation) {
							await rotateManager();
							return allocate.call(this, type);
						}
						if (outcome === "rollback source cleanup fails") {
							const unregister = created.session.registerToolSessionTransitionCleanup(() => {
								unregister();
								throw new Error("fixture: post-commit source cleanup failed");
							});
						} else if (managerRotates) {
							vi.spyOn(session.modelRegistry, "getApiKey").mockImplementation(async () => {
								// Resume is awaiting model auth with the source history installed in the Agent.
								if (!rotated && manager.getSessionFile() === sourceFile) await rotateManager();
								return "fixture-only";
							});
						} else if (pauseLookup || outcome === "rollback restoration fails" || restoreRejected) {
							// Keep ambient credentials from turning the real resume into a successful switch.
							const unavailable = pauseLookup
								? vi.spyOn(session.modelRegistry, "getApiKey").mockImplementation(async () => {
										if (manager.getSessionFile() === sourceFile) {
											lookupEntered.resolve();
											await releaseLookup.promise;
										}
										return outcome === "rollback restores successor" ? undefined : "fixture-only";
									})
								: vi.spyOn(authStorage, "getApiKey").mockResolvedValue(undefined);
							restoreCredentials = () => unavailable.mockRestore();
						}
						throw new Error("fixture: successor artifact allocation failed");
					}
					return allocate.call(this, type);
				});
			}
			if (outcome === "rollback restoration fails") {
				const restore = manager.restoreRollbackState;
				vi.spyOn(manager, "restoreRollbackState").mockImplementationOnce(async function (
					this: SessionManager,
					...args
				) {
					await restore.apply(this, args);
					throw new Error("fixture: restored manager did not finish restoration");
				});
			} else if (restoreRejected) {
				vi.spyOn(manager, "restoreRollbackState").mockImplementationOnce(async () => {
					if (manager.getSessionId() !== sourceId || manager.getSessionFile() !== sourceFile)
						throw new Error("Fixture did not stage the source before rejecting restoration");
					const successorFile = failedSuccessor?.file;
					if (!successorFile) throw new Error("Fixture did not allocate the failed successor");
					const successor = Bun.file(successorFile);
					rejectedRestore = {
						source: await Bun.file(sourceFile).text(),
						successor: (await successor.exists()) ? await successor.text() : undefined,
					};
					throw new Error("fixture: restore refused before adopting the successor");
				});
			}
			const runCritic = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => ({
				index: options.index,
				id: options.id,
				agent: options.agent.name,
				agentSource: options.agent.source,
				task: options.task,
				exitCode: 0,
				output: JSON.stringify({
					verdict: "OKAY",
					goal: request,
					premise_assessment: "The request is clear.",
					hidden_assumptions: [],
					goal_mismatches: [],
					alternative_strategy: "",
					repeats_prior_audit: false,
					evidence_refs: [request],
				}),
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				effectiveModel: "anthropic/claude-sonnet-4-5",
			}));
			if (outcome === "provenance failure" || outcome === "hosted provenance failure") {
				const publish = ManagedSessionDescendantStore.prototype.publishNoReplaceSync;
				vi.spyOn(ManagedSessionDescendantStore.prototype, "publishNoReplaceSync").mockImplementation(function (
					this: ManagedSessionDescendantStore,
					...args
				) {
					if (/^[0-9a-f-]{36}\.json$/.test(args[0])) throw new Error("fixture: provenance write failed");
					return publish.apply(this, args);
				});
			}
			const selector = vi
				.spyOn(auditMode, "showHookSelector")
				.mockResolvedValue("Restart from audit (new clean session)");
			if (explicitCold) selector.mockResolvedValueOnce("Continue without sharing");
			if (explicitReplacedInSelector) {
				selector.mockImplementationOnce(async () => {
					await moveSource();
					return "Restart from audit (new clean session)";
				});
			}
			const showError = vi.spyOn(auditMode, "showError");
			if (outcome === "hosted missing switch") {
				const runner = created.session.extensionRunner;
				if (!runner) throw new Error("No host runner");
				const emit = runner.emit.bind(runner);
				vi.spyOn(runner, "emit").mockImplementation((event, ...rest) =>
					event.type === "session_switch" ? Promise.resolve(undefined as never) : emit(event, ...rest),
				);
			}
			const warning = vi.spyOn(auditMode, "showWarning");
			const rebuild = vi.spyOn(auditMode, "rebuildChatFromMessages");
			const auditAgain = async (expectedCalls: number) => {
				selector.mockResolvedValue("Continue without sharing");
				const artifactFiles = async () => {
					const dir = manager.getArtifactsDir();
					try {
						return dir ? (await fs.readdir(dir)).sort() : [];
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
						throw error;
					}
				};
				const before = await artifactFiles();
				showError.mockClear();
				expect(
					await executeBuiltinSlashCommand("/fresh-audit", {
						ctx: auditMode as never,
						handleBackgroundCommand: () => {},
					}),
				).toBe(true);
				expect(runCritic).toHaveBeenCalledTimes(expectedCalls);
				if (expectedCalls === 1) {
					expect(showError).toHaveBeenLastCalledWith(expect.stringContaining("Fresh audit failed"));
					expect(await artifactFiles()).toEqual(before);
				} else {
					expect(showError).not.toHaveBeenCalled();
					expect((await artifactFiles()).length).toBeGreaterThan(before.length);
					expect(
						manager
							.getBranchForFidelity()
							.filter(entry => entry.type === "custom" && entry.customType === "fresh-audit"),
					).toHaveLength(1);
				}
			};
			auditMode.ui.start();
			await auditMode.initHooksAndCustomTools();
			await auditMode.planModeController.enter();
			expect(auditMode.planModeController.enabled).toBe(true);
			const widgets = () => auditMode.hookWidgetContainerAbove.render(80).join("\n");
			expect(widgets()).toContain("Source-only widget");
			terminal.sendInput("a");
			expect(oldInput).toHaveBeenCalledWith("a");
			oldInput.mockClear();
			sharedInput.mockClear();

			const restart = executeBuiltinSlashCommand("/fresh-audit", {
				ctx: auditMode as never,
				handleBackgroundCommand: () => {},
			});
			let stagedSourceBytes: string | undefined;
			try {
				if (pauseLookup) {
					const paused = await Promise.race([lookupEntered.promise.then(() => true), restart.then(() => false)]);
					if (!paused) throw new Error("Fixture did not pause source model lookup");
					expect(manager.getSessionId()).toBe(sourceId);
					expect(JSON.stringify(created.session.agent.state.messages)).toContain(request);
					stagedSourceBytes = await Bun.file(sourceFile).text();
					if (sourceChangesDuringLookup) await moveSource();
				}
				if (outcome === "rollback restores successor") {
					const active = created.session;
					const leaf = manager.getLeafId();
					const thinking = active.thinkingLevel;
					const tier = active.serviceTier;
					if (!leaf || thinking === undefined) throw new Error("Missing staged source state");
					const writes = {
						...recoveryPublications(active, leaf, "unavailable-turn"),
						message: () =>
							active.appendMessageForSession({ role: "user", content: "Staged write", timestamp: Date.now() }),
						background: () =>
							active.appendMessageInBackground({
								role: "user",
								content: "Staged background write",
								timestamp: Date.now(),
							}),
						thinking: () => active.setThinkingLevelForControl(thinking, false),
						tier: () => active.setServiceTier("priority"),
						audit: () => runFreshAudit(active),
					};
					const refusals = await Promise.all(
						Object.entries(writes).map(async ([name, write]) => {
							try {
								await write();
								return [name, "fulfilled"];
							} catch (error) {
								return [name, (error as { code?: string }).code];
							}
						}),
					);
					expect(Object.fromEntries(refusals)).toEqual(
						Object.fromEntries(Object.keys(writes).map(name => [name, "busy"])),
					);
					expect(manager.getLeafId()).toBe(leaf);
					expect(active.thinkingLevel).toBe(thinking);
					expect(active.serviceTier).toBe(tier);
					expect(runCritic).toHaveBeenCalledTimes(1);
				}
			} finally {
				releaseLookup.resolve();
				expect(await restart).toBe(true);
			}
			if (hosted) {
				if (outcome === "rollback hosted replacement failure") {
					expect(failedReplacement).toHaveBeenCalledTimes(1);
					expect(manager.getSessionId()).toBe(sourceId);
				} else expect(manager.getSessionId()).not.toBe(sourceId);
				const before = await Bun.file(sourceFile).text();
				const mock = createMockModel({ handler: { content: ["Must not execute"] } });
				created.session.agent.streamFn = mock.stream;
				await expect(created.session.prompt("Follow-up without SDK ownership")).rejects.toMatchObject({
					code: "busy",
				});
				expect(mock.calls).toHaveLength(0);
				expect(await Bun.file(sourceFile).text()).toBe(before);
				expect(outcome === "rollback hosted replacement failure" ? warning : showError).toHaveBeenCalledWith(
					expect.stringContaining("Start a new GJC process"),
				);
				return;
			}
			if (explicitCold) {
				expect(runCritic).toHaveBeenCalledTimes(1);
				expect(manager.getSessionMemoryStats().coldRetirementActive).toBe(true);
				const before = await Bun.file(sourceFile).text();
				const refusal: unknown = await restartFromAuditArtifact(created.session).catch((error: unknown) => error);
				expect(await Bun.file(sourceFile).text()).toBe(before);
				expect(manager.getSessionId()).toBe(sourceId);
				expect(manager.getSessionFile()).toBe(sourceFile);
				expect(manager.getSessionIdentityGeneration()).toBe(sourceGeneration);
				expect(beforeSwitch).not.toHaveBeenCalled();
				const followUp = "Continue in the cold explicit source";
				const reply = "Reply in the cold explicit source";
				const mock = createMockModel({ handler: { content: [reply] } });
				created.session.agent.streamFn = mock.stream;
				await created.session.prompt(followUp);
				await created.session.awaitSessionSettlement();
				expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(followUp))).toBe(true);
				const transcript = await Bun.file(sourceFile).text();
				expect(transcript.startsWith(before)).toBe(true);
				expect(transcript).toContain(followUp);
				expect(transcript).toContain(reply);
				expect(refusal).toBeInstanceOf(Error);
				expect((refusal as Error).message).toContain(
					"Restart from audit is unavailable for this explicit transcript",
				);
				expect(selector).toHaveBeenCalledWith(expect.stringContaining("OKAY"), [
					"Share the audit and continue here",
					"Continue without sharing",
				]);
				return;
			}
			expect(selector).toHaveBeenCalledWith(
				expect.stringContaining("OKAY"),
				expect.arrayContaining(["Restart from audit (new clean session)"]),
			);
			if (restoreRejected || managerRotates || rotatesBeforeResume || outcome === "rollback restoration fails") {
				await expect(created.session.switchSession(sourceFile)).rejects.toMatchObject({ code: "busy" });
				expect(warning).toHaveBeenCalledWith(expect.stringContaining("Start a new GJC process"));
			}
			if (restoreRejected) {
				if (!rejectedRestore || !failedSuccessor?.file)
					throw new Error("Fixture did not reject the staged restore");
				expect(warning).toHaveBeenCalledWith(expect.stringContaining("Session switch rollback failed"));
				expect(manager.getSessionId()).toBe(sourceId);
				expect(manager.getSessionFile()).toBe(sourceFile);
				authStorage.setRuntimeApiKey("anthropic", "fixture-only");
				restoreCredentials?.();
				const mock = createMockModel({ handler: { content: ["Unexpected reply"] } });
				created.session.agent.streamFn = mock.stream;
				await expect(created.session.prompt("Continue editing the chart")).rejects.toMatchObject({ code: "busy" });
				await expect(
					created.session.appendMessageForSession({
						role: "user",
						content: "Direct write",
						timestamp: Date.now(),
					}),
				).rejects.toMatchObject({ code: "busy" });
				await expectBlockedRecoveryPublications(created.session);
				await auditAgain(1);
				await created.session.awaitSessionSettlement();
				expect(mock.calls).toEqual([]);
				expect(await Bun.file(sourceFile).text()).toBe(rejectedRestore.source);
				const successor = Bun.file(failedSuccessor.file);
				expect((await successor.exists()) ? await successor.text() : undefined).toBe(rejectedRestore.successor);
				return;
			}
			if (managerRotates || rotatesBeforeResume || rotatesBeforeNew || rotatesAfterAdoption) {
				if (!rotated) throw new Error("Fixture did not rotate the manager during recovery");
				if (!originalTranscript) throw new Error("Missing source transcript before manager rotation");
				if (!rotatesAfterAdoption) expect(rotated.sourceWasLive).toBe(managerRotates);
				expect(manager.getSessionId()).toBe(rotated.id);
				expect(manager.getSessionFile()).toBe(rotated.file);
				expect(manager.getSessionIdentityGeneration()).toBe(rotated.generation);
				expect(rotated.transcript).toContain(newerRequest);
				expect(rotated.transcript).not.toContain(request);
				const mock = createMockModel({ handler: { content: ["Unexpected reply"] } });
				created.session.agent.streamFn = mock.stream;
				if (rotatesAfterAdoption) {
					expect(laterIdentityListener).not.toHaveBeenCalledWith(rotated.id);
					await expect(created.session.appendCustomEntryForSession("stale-runtime-write")).rejects.toMatchObject({
						code: "busy",
					});
				}
				await expect(created.session.prompt("Continue editing the chart")).rejects.toMatchObject({ code: "busy" });
				await expect(
					created.session.appendMessageForSession({
						role: "user",
						content: "Direct write",
						timestamp: Date.now(),
					}),
				).rejects.toMatchObject({ code: "busy" });
				await expect(
					Promise.resolve().then(() =>
						created.session.appendMessageInBackground({
							role: "user",
							content: "Background write",
							timestamp: Date.now(),
						}),
					),
				).rejects.toMatchObject({ code: "busy" });
				await expectBlockedRecoveryPublications(created.session);
				await auditAgain(1);
				await created.session.awaitSessionSettlement();
				expect(mock.calls).toEqual([]);
				if (rotatesBeforeNew) {
					expect(beforeSwitch).toHaveBeenCalledTimes(1);
					expect(warning).toHaveBeenCalledWith(expect.stringContaining("Start a new GJC process"));
				} else if (!rotatesAfterAdoption) {
					expect(warning).toHaveBeenCalledWith(
						expect.stringContaining(
							managerRotates ? "The staged source session changed" : "The active session changed",
						),
					);
				}
				expect(await Bun.file(rotated.file).text()).toBe(rotated.transcript);
				expect(await Bun.file(sourceFile).text()).toBe(originalTranscript);
				return;
			}
			if (explicitDisplaced) {
				if (!originalTranscript || !replacementTranscript) throw new Error("Missing explicit transcript snapshots");
				expect(beforeSwitch).toHaveBeenCalledTimes(explicitReplaced ? 1 : 0);
				expect(manager.getSessionId()).toBe(sourceId);
				expect(manager.getSessionIdentityGeneration()).toBe(sourceGeneration);
				expect(manager.getSessionFile()).toBe(sourceFile);
				expect(failedSuccessor).toBeUndefined();
				expect(showError).toHaveBeenCalledWith(expect.stringContaining("expected existing transcript"));
				expect(originalTranscript).toContain(request);
				expect(replacementTranscript).toContain(`"id":"${sourceId}"`);
				expect(replacementTranscript).toContain(newerRequest);
				if (appendAfterReplacement) {
					expect(await fs.readFile(sourceFile)).toEqual(Buffer.from(replacementTranscript));
					expect(displacedAppendError).toMatchObject({ code: "busy" });
					expect(prepareSuccessor).not.toHaveBeenCalled();
				}
				const mock = createMockModel({ handler: { content: ["Unexpected reply"] } });
				created.session.agent.streamFn = mock.stream;
				await expect(created.session.prompt("Continue after external replacement")).rejects.toMatchObject({
					code: "busy",
				});
				await expectBlockedRecoveryPublications(created.session);
				await created.session.awaitSessionSettlement();
				expect(mock.calls).toEqual([]);
				expect(showError).toHaveBeenCalledWith(expect.stringContaining("Start a new GJC process"));
				expect(await Bun.file(originalSourceFile).text()).toBe(originalTranscript);
				expect(await Bun.file(sourceFile).text()).toBe(replacementTranscript);
				return;
			}
			if (sourceGateMalformed) {
				if (!failedSuccessor?.file)
					throw new Error("Fixture did not attempt recovery after the allocation failure");
				expect(manager.getSessionId()).toBe(sourceId);
				expect(manager.getSessionFile()).toBe(sourceFile);
				expect(created.session.getWorkflowGateEmitter()).toBeUndefined();
				const sourceBefore = await Bun.file(sourceFile).text();
				const successor = Bun.file(failedSuccessor.file);
				const successorBefore = (await successor.exists()) ? await successor.text() : undefined;
				const mock = createMockModel({ handler: { content: ["Unexpected reply"] } });
				created.session.agent.streamFn = mock.stream;
				await expect(created.session.prompt("Continue with a malformed gate store")).rejects.toMatchObject({
					code: "busy",
				});
				await expectBlockedRecoveryPublications(created.session);
				await created.session.awaitSessionSettlement();
				expect(mock.calls).toEqual([]);
				expect(await Bun.file(sourceFile).text()).toBe(sourceBefore);
				expect((await successor.exists()) ? await successor.text() : undefined).toBe(successorBefore);
				const quarantinedGate = (await fs.readdir(path.dirname(sourceGateFile))).find(name =>
					name.startsWith("workflow-gates.json.corrupt-"),
				);
				if (!quarantinedGate) throw new Error("Malformed gate store was not quarantined");
				expect(await Bun.file(path.join(path.dirname(sourceGateFile), quarantinedGate)).text()).toBe(
					malformedGateContents,
				);
				expect(warning).toHaveBeenCalledWith(expect.stringContaining("corrupt gate store"));
				expect(warning).toHaveBeenCalledWith(expect.stringContaining("Start a new GJC process"));
				return;
			}
			if (sourceChangesDuringLookup || sameIdBeforeLoad) {
				if (!failedSuccessor?.file || !originalTranscript) throw new Error("Missing source replacement fixture");
				expect(showError).toHaveBeenCalledWith(expect.stringContaining("the new session was restored"));
				expect(manager.getSessionId()).toBe(failedSuccessor.id);
				expect(manager.getSessionFile()).toBe(failedSuccessor.file);
				if (sameIdBeforeLoad) expect(manager.getSessionIdentityGeneration()).toBe(failedSuccessor.generation);
				if (sameIdBeforeLoad || sameIdDuringLookup) {
					expect(replacementTranscript).toContain(`"id":"${sourceId}"`);
					expect(replacementTranscript).toContain(newerRequest);
				}
				restoreCredentials?.();
				const followUp = "Continue in the successor after the source moved";
				const reply = "Reply after the source moved";
				const mock = createMockModel({ handler: { content: [reply] } });
				created.session.agent.streamFn = mock.stream;
				await created.session.prompt(followUp);
				await created.session.awaitSessionSettlement();
				const wire = JSON.stringify(mock.calls.map(call => call.context.messages));
				expect(wire).toContain(followUp);
				expect(wire).not.toContain(request);
				expect(wire).not.toContain(newerRequest);
				const successor = await Bun.file(failedSuccessor.file).text();
				expect(successor).toContain(followUp);
				expect(successor).toContain(reply);
				expect(await Bun.file(originalSourceFile).text()).toBe(originalTranscript);
				const source = Bun.file(sourceFile);
				expect((await source.exists()) ? await source.text() : undefined).toBe(replacementTranscript);
				return;
			}
			if (
				sourceChanged ||
				outcome === "rollback restores successor" ||
				outcome === "rollback restoration fails" ||
				vetoesResume
			) {
				if (!failedSuccessor) throw new Error("Fixture did not fail successor artifact allocation");
				expect(created.session.sessionManager).toBe(manager);
				expect(manager.getSessionId()).toBe(failedSuccessor.id);
				expect(manager.getSessionFile()).toBe(failedSuccessor.file);
				if (sourceChanged) {
					expect(manager.getSessionIdentityGeneration()).toBe(failedSuccessor.generation);
					if (originalTranscript === undefined) throw new Error("Fixture did not move the audit source");
					expect(originalTranscript).toContain(request);
					expect(await Bun.file(originalSourceFile).text()).toBe(originalTranscript);
					if (outcome === "rollback source replaced") {
						if (replacementTranscript === undefined) throw new Error("Fixture did not replace the audit source");
						expect(replacementTranscript).toContain("An unrelated session request");
						expect(replacementTranscript).not.toContain(`"id":"${sourceId}"`);
						expect(await Bun.file(sourceFile).text()).toBe(replacementTranscript);
					} else {
						expect(await Bun.file(sourceFile).exists()).toBe(false);
					}
					expect(rebuild).toHaveBeenCalledWith("replace-identity");
					expect(showError).toHaveBeenCalledWith(expect.stringContaining("the new session was restored"));
				} else if (vetoesResume) {
					if (!initialCleanupFails) {
						expect(showError).toHaveBeenCalledWith(
							expect.stringContaining("Returning to the previous session was cancelled"),
						);
					}
					expect(manager.getSessionIdentityGeneration()).toBe(failedSuccessor.generation);
					if (initialCleanupFails) {
						const emitter = created.session.getWorkflowGateEmitter();
						if (!emitter) throw new Error("Fixture did not acquire the successor emitter");
						const cancel = new AbortController();
						const gate = emitter
							.emitGate(
								{ stage: "ralplan", kind: "approval", schema: { type: "string" } },
								{ signal: cancel.signal },
							)
							.catch(() => {});
						try {
							const successorGate = path.join(sessionStateDir(cwd, failedSuccessor.id), "workflow-gates.json");
							const sourceGate = path.join(sessionStateDir(cwd, sourceId), "workflow-gates.json");
							expect(await Bun.file(successorGate).exists()).toBe(true);
							expect(await Bun.file(sourceGate).exists()).toBe(false);
							expect(emitter).not.toBe(sourceEmitter);
						} finally {
							cancel.abort();
							await gate;
						}
					}
				} else {
					expect(manager.getSessionIdentityGeneration()).toBeGreaterThan(failedSuccessor.generation);
				}
				terminal.sendInput("b");
				expect(newInput).not.toHaveBeenCalled();
				expect(widgets()).toContain("Successor before-resume widget");
				expect(oldInput).not.toHaveBeenCalled();
				expect(lateInput).toHaveBeenCalledTimes(1);
				expect(widgets()).not.toContain("Source-only widget");
				if (outcome === "rollback restoration fails") {
					expect(warning).toHaveBeenCalledWith(expect.stringContaining("Session switch rollback failed"));
				} else if (initialCleanupFails) {
					if (!failedSuccessor.file) throw new Error("Fixture did not allocate the uninitialized successor");
					expect(created.session.getActiveModelProfile()).toBe("predecessor-only");
					expect(predecessorMemory?.sessionId).toBe(sourceId);
					const source = await Bun.file(sourceFile).text();
					const successor = Bun.file(failedSuccessor.file);
					const successorBefore = (await successor.exists()) ? await successor.text() : undefined;
					const mock = createMockModel({ handler: { content: ["Unexpected reply"] } });
					created.session.agent.streamFn = mock.stream;
					await expect(created.session.prompt("Continue after failed initialization")).rejects.toMatchObject({
						code: "busy",
					});
					await expect(
						created.session.appendCustomEntryForSession("after-failed-initialization"),
					).rejects.toMatchObject({ code: "busy" });
					await created.session.awaitSessionSettlement();
					expect(mock.calls).toEqual([]);
					expect(await Bun.file(sourceFile).text()).toBe(source);
					expect((await successor.exists()) ? await successor.text() : undefined).toBe(successorBefore);
					expect(showError).toHaveBeenCalledWith(expect.stringContaining("Start a new GJC process"));
				} else if (outcome === "rollback veto") {
					if (!failedSuccessor.file) throw new Error("Fixture did not allocate the vetoed successor");
					const sourceBeforeTurn = await Bun.file(sourceFile).text();
					const followUp = "Continue after the resume veto";
					const reply = "Reply after the resume veto";
					const mock = createMockModel({ handler: { content: [reply] } });
					created.session.agent.streamFn = mock.stream;
					await created.session.prompt(followUp);
					await created.session.awaitSessionSettlement();
					const wire = JSON.stringify(mock.calls.map(call => call.context.messages));
					expect(wire).toContain(followUp);
					expect(wire).not.toContain(request);
					const transcript = await Bun.file(failedSuccessor.file).text();
					expect(transcript).toContain(followUp);
					expect(transcript).toContain(reply);
					expect(await Bun.file(sourceFile).text()).toBe(sourceBeforeTurn);
				} else if (outcome === "rollback restores successor") {
					expect(showError).toHaveBeenCalledWith(expect.stringContaining("the new session was restored"));
					if (!failedSuccessor.file) throw new Error("Fixture did not allocate the restored successor");
					const sourceBeforeTurn = await Bun.file(sourceFile).text();
					if (!stagedSourceBytes) throw new Error("Missing staged source snapshot");
					expect(sourceBeforeTurn).toBe(stagedSourceBytes);
					authStorage.setRuntimeApiKey("anthropic", "fixture-only");
					restoreCredentials?.();
					const followUp = "Continue in the restored successor";
					const reply = "Reply for the restored successor";
					const mock = createMockModel({ handler: { content: [reply] } });
					created.session.agent.streamFn = mock.stream;
					await created.session.prompt(followUp);
					await created.session.awaitSessionSettlement();
					const branch = manager.getBranchForFidelity();
					const userEntry = branch.find(entry => entry.type === "message" && entry.message.role === "user");
					const assistantEntry = branch.findLast(
						entry => entry.type === "message" && entry.message.role === "assistant",
					);
					if (!userEntry || !assistantEntry)
						throw new Error("Fixture did not complete the restored successor turn");
					const publications = recoveryPublications(created.session, userEntry.id, assistantEntry.id);
					await publications.custom();
					await publications.backgroundCustom();
					await publications.mode();
					await publications.label();
					expect(await publications.recap()).toMatchObject({ status: "appended" });
					const thinking = created.session.thinkingLevel;
					if (thinking === undefined) throw new Error("Fixture did not restore a thinking level");
					await created.session.setThinkingLevelForControl(thinking, false);
					expect(manager.getLeafEntry()).toMatchObject({ type: "thinking_level_change", thinkingLevel: thinking });
					await created.session.setServiceTier("priority");
					expect(manager.getLeafEntry()).toMatchObject({ type: "service_tier_change", serviceTier: "priority" });
					await created.session.setFastMode(false);
					expect(created.session.serviceTier).toBeUndefined();
					expect(await created.session.setSessionName("Restored successor", "user")).toBe(true);
					await auditAgain(2);
					await manager.flush();
					const wire = JSON.stringify(mock.calls.map(call => call.context.messages));
					expect(wire).toContain(followUp);
					expect(wire).not.toContain(request);
					const successorTranscript = await Bun.file(failedSuccessor.file).text();
					expect(successorTranscript).toContain('"title":"Restored successor"');
					expect(successorTranscript).toContain(followUp);
					expect(successorTranscript).toContain(reply);
					for (const marker of ["custom", "background", "mode", "label", "recap"])
						expect(successorTranscript).toContain(`"${marker} publication"`);
					expect(await Bun.file(sourceFile).text()).toBe(sourceBeforeTurn);
				}
				return;
			}
			if (
				outcome === "rollback" ||
				outcome === "rollback source cleanup fails" ||
				explicitControl ||
				(appendBeforeNew && !initialVeto)
			) {
				restoreCredentials?.();
				expect(warning).toHaveBeenCalledWith(expect.stringContaining("Returned to the previous session"));
				expect(created.session.sessionManager.getSessionId()).toBe(sourceId);
				expect(created.session.sessionManager.getSessionFile()).toBe(sourceFile);
				expect(await Bun.file(sourceFile).text()).toContain(request);
				if (outcome === "rollback") expect(stagedSourceBytes).toContain(request);
				terminal.sendInput("b");
				expect(lateInput).not.toHaveBeenCalled();
				expect(oldInput).not.toHaveBeenCalled();
				expect(widgets()).not.toContain("Source-only widget");
				expect(widgets()).not.toContain("Successor before-resume widget");
				if (outcome === "rollback source cleanup fails") {
					expect(warning).toHaveBeenCalledWith(expect.stringContaining("Tool session transition cleanup failed"));
					expect(newInput).not.toHaveBeenCalled();
					expect(sharedInput).not.toHaveBeenCalled();
					expect(widgets()).not.toContain("Source shared widget");
				} else {
					expect(newInput).toHaveBeenCalledTimes(1);
					expect(sharedInput).toHaveBeenCalledTimes(1);
					expect(newInput).toHaveBeenCalledWith("b");
					expect(widgets()).toContain("Successor shared widget");
				}

				const followUp = "Continue editing the chart";
				const reply = "The chart labels are still visible.";
				const mock = createMockModel({ handler: { content: [reply] } });
				created.session.agent.streamFn = mock.stream;
				const completedRoles: string[] = [];
				const unsubscribe = created.session.subscribe(event => {
					if (
						event.type === "message_end" &&
						(event.message.role === "user" || event.message.role === "assistant")
					)
						completedRoles.push(event.message.role);
				});
				try {
					await created.session.prompt(followUp);
					await created.session.awaitSessionSettlement();
				} finally {
					unsubscribe();
				}
				expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(followUp))).toBe(true);
				const reopened = await SessionManager.open(sourceFile, destination);
				try {
					expect(reopened.getSessionId()).toBe(sourceId);
					if (appendBeforeNew) {
						const checkpoints = reopened
							.getBranch()
							.flatMap(entry =>
								entry.type === "custom" && entry.customType.startsWith("explicit-before-new-")
									? [{ customType: entry.customType, data: entry.data }]
									: [],
							);
						expect(checkpoints).toEqual([
							{ customType: "explicit-before-new-checkpoint", data: { saved: true } },
							{ customType: "explicit-before-new-second-checkpoint", data: { saved: true } },
						]);
					}
					expect(
						reopened
							.getBranch()
							.some(entry => entry.type === "custom" && entry.customType === "committed-recovery-hook"),
					).toBe(outcome === "rollback");
					const messages = reopened.getBranchForFidelity().flatMap(entry => {
						if (entry.type !== "message" || (entry.message.role !== "user" && entry.message.role !== "assistant"))
							return [];
						const { role, content } = entry.message;
						return [{ role, content }];
					});
					// Plan mode may run a reminder turn after the follow-up response.
					expect({ completedRoles: completedRoles.slice(0, 2), messages: messages.slice(0, 3) }).toEqual({
						completedRoles: ["user", "assistant"],
						messages: [
							{ role: "user", content: request },
							{ role: "user", content: [{ type: "text", text: followUp }] },
							{ role: "assistant", content: [{ type: "text", text: reply }] },
						],
					});
				} finally {
					await reopened.close();
				}
				expect(created.session.getWorkflowGateEmitter()).toBeDefined();
				return;
			}
			expect(beforeSwitch).toHaveBeenCalledTimes(1);
			expect(auditMode.planModeController.enabled).toBe(initialVeto);
			terminal.sendInput("b");
			expect(sharedInput).toHaveBeenCalledTimes(outcome === "provenance failure" ? 0 : 1);
			expect(lateInput).toHaveBeenCalledTimes(initialVeto ? 1 : 0);
			if (initialVeto) {
				expect(manager.getSessionId()).toBe(sourceId);
				expect(manager.getSessionFile()).toBe(sourceFile);
				expect(manager.getSessionIdentityGeneration()).toBe(sourceGeneration);
				expect(oldInput).toHaveBeenCalledWith("b");
				expect(widgets()).toContain("Source-only widget");
				const followUp = "Continue after the initial veto";
				const reply = "Reply in the original session";
				const mock = createMockModel({ handler: { content: [reply] } });
				created.session.agent.streamFn = mock.stream;
				await created.session.prompt(followUp);
				await created.session.awaitSessionSettlement();
				expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(followUp))).toBe(true);
				const transcript = await Bun.file(sourceFile).text();
				if (appendBeforeNew) expect(transcript).toContain('"customType":"explicit-before-new-checkpoint"');
				expect(transcript).toContain(request);
				expect(transcript).toContain(followUp);
				expect(transcript).toContain(reply);
			} else {
				expect(manager.getSessionId()).not.toBe(sourceId);
				expect(oldInput).not.toHaveBeenCalled();
				expect(widgets()).not.toContain("Source-only widget");
				expect(widgets()).not.toContain("Source shared widget");
			}
			if (outcome === "success") {
				expect(newInput).toHaveBeenCalledWith("b");
				expect(widgets()).toContain("Successor shared widget");
				await auditMode.goalModeController.enter({ objective: "successor objective", silent: true });
				expect(auditMode.goalModeController.enabled).toBe(true);
				const { auditSdkHosts } = await import("../src/fresh-audit/seed-transition");
				const host = auditSdkHosts.get(created.session);
				expect(host?.sessionId).toBe(manager.getSessionId());
				expect(host?.sessionFile).toBe(manager.getSessionFile());
				expect(host?.isActive()).toBe(true);
				const unregister = created.session.registerToolSessionTransitionCleanup(() => {
					throw new Error("fixture cross-file cleanup");
				});
				try {
					await expect(created.session.switchSession(sourceFile)).rejects.toThrow(/cleanup/i);
					expect(manager.getSessionId()).toBe(sourceId);
					await expect(created.session.prompt("No turn on a mismatched host")).rejects.toMatchObject({
						code: "busy",
					});
				} finally {
					unregister();
				}
			} else {
				expect(newInput).not.toHaveBeenCalled();
			}
			if (outcome === "provenance failure") {
				expect(showError).toHaveBeenCalledWith(expect.stringContaining("fixture: provenance write failed"));
			} else {
				expect(showError).not.toHaveBeenCalled();
			}
		} finally {
			auditMode.stop();
			await created.session.dispose();
		}
	}, 30_000);

	it("keeps /context clear eagerly prepared on its separate session contract", async () => {
		const contextClear = vi
			.spyOn(CommandController.prototype, "handleContextClearCommand")
			.mockResolvedValue(undefined);
		const disposeBtw = vi.spyOn(BtwController.prototype, "dispose");
		const clearExtensionListeners = vi.spyOn(ExtensionUiController.prototype, "clearExtensionTerminalInputListeners");

		await mode.handleContextClearCommand();

		expect(contextClear).toHaveBeenCalledTimes(1);
		expect(disposeBtw).toHaveBeenCalledTimes(1);
		expect(clearExtensionListeners).toHaveBeenCalledTimes(1);
	});
});

let commandActions: ExtensionCommandContextActions | undefined;

function createExtensionContext(success: boolean): {
	context: InteractiveModeContext;
	unsubscribePreviousListener: ReturnType<typeof vi.fn>;
	unsubscribeSuccessorListener: ReturnType<typeof vi.fn>;
} {
	const unsubscribePreviousListener = vi.fn();
	const unsubscribeSuccessorListener = vi.fn();
	const context = {
		session: {
			newSession: vi.fn(async () => success),
			agent: { waitForIdle: vi.fn() },
			extensionRunner: {
				hasHandlers: () => false,
				initialize: (_actions: unknown, _context: unknown, commands: ExtensionCommandContextActions) => {
					commandActions = commands;
				},
			},
		},
		loadingAnimation: { stop: vi.fn() },
		statusContainer: { clear: vi.fn() },
		resetIrcSession: vi.fn(),
		statusLine: { invalidate: vi.fn(), setSessionStartTime: vi.fn() },
		updateEditorTopBorder: vi.fn(),
		ui: {
			requestRender: vi.fn(),
			resetViewportAnchorIntent: vi.fn(),
			addInputListener: vi
				.fn()
				.mockReturnValueOnce(unsubscribePreviousListener)
				.mockReturnValue(unsubscribeSuccessorListener),
		},
		chatContainer: { clear: vi.fn(), addChild: vi.fn() },
		pendingMessagesContainer: { clear: vi.fn() },
		compactionQueuedMessages: [{ text: "queued", mode: "followUp" }],
		pendingTools: new Map([["old-tool", {}]]),
		reloadTodos: vi.fn(),
		sessionManager: { getSessionName: () => "old", getCwd: () => "/old" },
	} as unknown as InteractiveModeContext;
	return { context, unsubscribePreviousListener, unsubscribeSuccessorListener };
}

describe("Issue #2261 extension session.new", () => {
	afterEach(() => {
		commandActions = undefined;
	});

	it("rejects extension-owned replacement without tearing down session state", async () => {
		const { context, unsubscribePreviousListener, unsubscribeSuccessorListener } = createExtensionContext(false);
		const controller = new ExtensionUiController(context);
		const stopLoading = context.loadingAnimation?.stop;
		controller.initializeHookRunner({} as never, true);
		controller.addExtensionTerminalInputListener(() => undefined);
		if (!commandActions) throw new Error("Expected extension command actions");

		await expect(commandActions.newSession()).rejects.toMatchObject({ code: "operation_prohibited" });

		expect(context.session.newSession).not.toHaveBeenCalled();
		expect(unsubscribePreviousListener).not.toHaveBeenCalled();
		expect(unsubscribeSuccessorListener).not.toHaveBeenCalled();
		expect(stopLoading).not.toHaveBeenCalled();
		expect(context.statusContainer.clear).not.toHaveBeenCalled();
		expect(context.chatContainer.clear).not.toHaveBeenCalled();
		expect(context.pendingMessagesContainer.clear).not.toHaveBeenCalled();
		expect(context.compactionQueuedMessages).toEqual([{ text: "queued", mode: "followUp" }]);
		expect(context.pendingTools.has("old-tool")).toBe(true);
		expect(context.reloadTodos).not.toHaveBeenCalled();
	});
});
